/**
 * content-quality.test.ts — the garbage gate for a headline vs a summary.
 *
 * Why: `save-summary` judged the Russian title with `isGarbageText`, whose
 * 40-character floor is a rule for extracted articles. A headline is normally
 * shorter than 40 characters («GraphRAG: за пределами поиска» is 29), so valid
 * cards were refused as «unusable summary» (110–119 refusals/day on 27–29 Nov).
 * A title is judged by presence: not empty, at least 5 characters, at least one
 * letter. The repeated-sentence rule stays on the summary only — a headline has
 * no sentences to repeat.
 */
import { describe, expect, it } from "vitest";
import { isGarbageText, isGarbageTitle, isUnusableExtractedContent } from "./content-quality";

describe("isGarbageTitle — a headline is judged by presence, not by the 40-char floor", () => {
  it("accepts a 29-character headline (the production title that was refused)", () => {
    const title = "GraphRAG: за пределами поиска";
    expect(title).toHaveLength(29);
    expect(isGarbageTitle(title)).toBe(false);
  });

  it("rejects an empty title", () => {
    expect(isGarbageTitle("")).toBe(true);
  });

  it("rejects a whitespace-only title", () => {
    expect(isGarbageTitle("   \n\t  ")).toBe(true);
  });

  it("rejects a title without a single letter", () => {
    expect(isGarbageTitle("12345 — 67890")).toBe(true);
  });

  it("rejects a title shorter than 5 characters and accepts exactly 5", () => {
    expect(isGarbageTitle("ИИИИ")).toBe(true);
    expect(isGarbageTitle("Тесла")).toBe(false);
  });

  it("does not apply the repeated-sentence rule to a headline", () => {
    const title = "Новости науки. ".repeat(4).trim();
    // The same text as a summary body is garbage; as a headline it is only noise.
    expect(isGarbageText(title)).toBe(true);
    expect(isGarbageTitle(title)).toBe(false);
  });
});

describe("isGarbageText — the summary floor and the repetition rule stay as they were", () => {
  it("still rejects a 39-character summary", () => {
    const summary = "Модель точнее угадывает укладку белков.";
    expect(summary).toHaveLength(39);
    expect(isGarbageText(summary)).toBe(true);
  });

  it("accepts a 40-character summary", () => {
    expect(isGarbageText("а".repeat(40))).toBe(false);
  });

  it("still rejects a summary that repeats one sentence four times", () => {
    expect(isGarbageText("Модель обучена на открытых данных. ".repeat(4).trim())).toBe(true);
  });

  it("accepts two dense sentences above the floor", () => {
    const summary =
      "Модель предсказывает укладку белков точнее прежних методов. " +
      "Она обучена на открытых структурах и работает без вычислительного кластера.";
    expect(isGarbageText(summary)).toBe(false);
  });
});

describe("isUnusableExtractedContent — extracted-article rules are untouched", () => {
  it("keeps the YouTube transcript exemption for spoken refrains", () => {
    const transcript = `${"Welcome back to the channel. ".repeat(5)}${"A".repeat(100)}`;
    expect(isUnusableExtractedContent(transcript, "youtube-transcript")).toBe(false);
  });

  it("keeps rejecting repetitive HTML extraction artifacts", () => {
    const article = `${"Cookie settings. ".repeat(5)}${"A".repeat(100)}`;
    expect(isUnusableExtractedContent(article, "web-article")).toBe(true);
  });
});
