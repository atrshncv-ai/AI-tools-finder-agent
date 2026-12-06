import { afterEach, describe, expect, it, vi } from "vitest";
import { PUBMED_QUERIES, SCIENCE_FEEDS, TECH_BLOG_FEEDS } from "./collect-dual";
import { evaluate } from "./evaluate-news";
import { PUBLISH_SCORE_FLOOR } from "./pipeline-config";
import { sourceTier } from "./prefilter";

/**
 * Prod incident of 5–6 December: the judge approved 22 materials and only 4
 * were published. Every rejected row came from a science outlet that had no
 * entry in the tier tables, so its authority weight was 0 and its total score
 * (0–30) could never reach PUBLISH_SCORE_FLOOR (35). A Tier-2 source that did
 * get its authority award landed on exactly 30, because the AI-relevance
 * bonus only fired for materials routed to a science section.
 *
 * These tests are written against the real `evaluate` path, not a copy of the
 * arithmetic: the score they assert is what the pipeline actually writes.
 */

const FLOOR = PUBLISH_SCORE_FLOOR;

function stubSite(pageText: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.includes("hn.algolia.com")
        ? JSON.stringify({ hits: [] })
        : `<html><body><article>${pageText}</article></body></html>`;
      return {
        ok: true,
        status: 200,
        text: async () => body,
        json: async () => JSON.parse(body),
      } as unknown as Response;
    }),
  );
}

const AI_PAGE =
  "Artificial intelligence and machine learning are central to this study. " +
  "The neural network was trained on the researchers' own data and evaluated " +
  "against an independent baseline before publication.";

/** Same AI-signal article shape, one science outlet per case. */
const biorxivArticle = {
  id: 901,
  title:
    "Machine learning model separates tumor subtypes from single-cell data",
  lead:
    "The neural network reads gene expression profiles and outperforms the " +
    "standard clustering baseline in cross-validation.",
  originalUrl: "https://www.biorxiv.org/content/10.1101/2026.12.01.123456v1",
  source: "biorxiv",
  isScience: false,
  metrics: {},
};

const pubmedImagingArticle = {
  id: 902,
  title: "Deep learning detects pneumonia on chest radiographs",
  lead:
    "A convolutional neural network trained on hospital images matched " +
    "radiologists in a blinded reading study.",
  originalUrl: "https://pubmed.ncbi.nlm.nih.gov/39000001/",
  source: "pubmed-ai-imaging",
  isScience: false,
  metrics: {},
};

const techxploreArticle = {
  id: 903,
  title: "AI copilot cuts chip design time in half",
  lead:
    "The deep learning assistant proposes circuit layouts and the engineering " +
    "team reports shorter design iterations.",
  originalUrl: "https://techxplore.com/news/2026-12-ai-copilot-chip.html",
  source: "techxplore",
  isScience: false,
  metrics: {},
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("judge-approved science materials reach the publication floor", () => {
  it("gives a bioRxiv material with an AI signal at least the 35 floor", async () => {
    stubSite(AI_PAGE);

    const result = await evaluate(biorxivArticle);

    expect(result.score).toBeGreaterThanOrEqual(FLOOR);
    expect(result.breakdown).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ criterion: "tier2-source", points: 30 }),
      ]),
    );
  });

  it("gives a PubMed AI-imaging material with an AI signal at least the 35 floor", async () => {
    stubSite(AI_PAGE);

    const result = await evaluate(pubmedImagingArticle);

    expect(result.score).toBeGreaterThanOrEqual(FLOOR);
    expect(result.breakdown).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ criterion: "tier2-source", points: 30 }),
      ]),
    );
  });

  it("adds the explicit AI-signal bonus to a Tier-2 outlet not routed to science", async () => {
    stubSite(AI_PAGE);

    const result = await evaluate(techxploreArticle);

    // Prod: techxplore materials scored exactly 30 (authority alone) and were
    // thrown away by the 35 floor. Tier-2 (30) + AI signal (15) = 45.
    expect(result.breakdown).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ criterion: "tier2-source", points: 30 }),
        expect.objectContaining({ criterion: "science-ai-signal", points: 15 }),
      ]),
    );
    expect(result.score).toBeGreaterThanOrEqual(FLOOR);
  });

  it("still rejects a material without an AI signal below the floor", async () => {
    stubSite(
      "Materials researchers report a nickel-rich cathode that keeps its " +
        "capacity after a thousand charge cycles in the laboratory.",
    );

    const result = await evaluate({
      id: 904,
      title: "New electrode doubles battery charge cycles",
      lead: "The nickel-rich cathode keeps capacity after a thousand cycles.",
      originalUrl: "https://techxplore.com/news/2026-12-electrode-battery.html",
      source: "techxplore",
      isScience: false,
      metrics: {},
    });

    expect(result.score).toBeLessThan(FLOOR);
    expect(result.breakdown).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ criterion: "science-ai-signal" }),
      ]),
    );
  });
});

describe("collector sources are always tiered", () => {
  /**
   * Configured feeds and targeted PubMed searches are the science desks the
   * collector can emit; GitHub/Hacker News candidates are untiered on purpose
   * and take the tech branch. A missing name here silently scores 0 for
   * authority: that is the incident.
   */
  const configured = [
    ...TECH_BLOG_FEEDS.map((feed) => feed.name),
    ...SCIENCE_FEEDS.map((feed) => feed.name),
    ...PUBMED_QUERIES.map((query) => query.name),
  ];

  it("looks at every configured source exactly once", () => {
    expect(new Set(configured).size).toBe(configured.length);
    expect(configured.length).toBeGreaterThan(0);
  });

  it("leaves no configured source without an authority tier", () => {
    const untiered = configured.filter((name) => sourceTier(name) === null);
    expect(untiered).toEqual([]);
  });

  it("keeps the prod incident's sources on the agreed tiers", () => {
    const expected: Record<string, 1 | 2 | 3> = {
      // Nature / Cell journal family: peer-reviewed primary literature.
      "nature-biotechnology": 1,
      "nature-methods": 1,
      "nature-machine-intelligence": 1,
      "nature-chemistry": 1,
      "nature-materials": 1,
      "cell-systems": 1,
      patterns: 1,
      // Preprint servers and targeted PubMed searches.
      biorxiv: 2,
      medrxiv: 2,
      "pubmed-ai-imaging": 2,
      "pubmed-ai-genomics": 2,
      "pubmed-ai-drug-discovery": 2,
      // University/industry science desks.
      techxplore: 2,
      medicalxpress: 2,
      // Mass AI news stays at the lowest authority tier.
      "unite-ai": 3,
      "the-decoder": 3,
      "habr-ai": 3,
    };

    for (const [name, tier] of Object.entries(expected)) {
      expect(sourceTier(name), `tier of ${name}`).toBe(tier);
    }
  });
});

describe("the other scoring branches keep their own bonuses", () => {
  it("still scores a tech-branch candidate from social/trend signals", async () => {
    stubSite(AI_PAGE);

    const result = await evaluate({
      id: 905,
      title: "AI agent framework ships RAG support",
      lead: "The open-source agent framework adds retrieval-augmented generation.",
      originalUrl: "https://news.ycombinator.com/item?id=999999",
      source: "hackernews",
      isScience: false,
      metrics: { hnPoints: 150, origin: "hackernews" },
    });

    expect(result.breakdown).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          criterion: "social-traction-100",
          points: 30,
        }),
        expect.objectContaining({ criterion: "tech-trend-bonus", points: 15 }),
      ]),
    );
    expect(result.breakdown).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ criterion: "science-ai-signal" }),
      ]),
    );
    expect(result.score).toBeGreaterThanOrEqual(45);
  });

  it("still scores a description-only YouTube video from its channel tier", async () => {
    const result = await evaluate({
      id: 906,
      title: "New AI model predicts protein structures",
      lead:
        "The large language model reads amino-acid sequences and predicts " +
        "folding; researchers describe the neural network and its training data.",
      originalUrl: "https://www.youtube.com/watch?v=verified-demo",
      source: "youtube-statquest",
      isScience: false,
      metrics: { origin: "youtube-api", durationSeconds: 12 * 60 },
    });

    expect(result.breakdown).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          criterion: "youtube-curated-channel",
          points: 30,
        }),
        expect.objectContaining({ criterion: "youtube-ai-topic", points: 15 }),
      ]),
    );
    expect(result.breakdown).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ criterion: "science-ai-signal" }),
      ]),
    );
    expect(result.score).toBeGreaterThanOrEqual(FLOOR);
  });
});
