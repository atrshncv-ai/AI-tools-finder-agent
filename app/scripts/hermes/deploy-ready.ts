#!/usr/bin/env tsx
/**
 * deploy-ready.ts — Publishes summarized articles by setting status to 'published'.
 *
 * Usage:
 *   npx tsx scripts/hermes/deploy-ready.ts [--batch-size <n>]
 *
 * A card publishes as soon as it is summarized — a card ready at 17:00 is
 * published at 17:00, not once a day. The only cap is the day's budget: the
 * publication stage is the LAST place `DAILY_BUDGET` is enforced
 * (interfaces.md §1), because a manifest can be edited by hand and save-summary
 * can be called directly, so a publication that would exceed the budget is
 * refused with a reason instead of passing silently. The same is true of the
 * score: nothing below PUBLISH_SCORE_FLOOR is published, while a judge-approved
 * thematic material at 35..49 is not cut by the old 50-point gate.
 *
 * Output (one JSON line on stdout) is the loop's contract:
 *   { status, cycleId, budget, ready, publishedToday, planned, published,
 *     remainingBudget, reason, done }
 * `done` means "the day's budget is spent, nothing more can go out today"; the
 * loop still keeps cycling, and only the Telegram digest stays daily.
 *
 * The catalog stamp (`invention_tools.lastVerifiedAt`) is refreshed at most once
 * per `CATALOG_REFRESH_HOURS` (24 by default), after the cards are published,
 * inside a transaction whose `SET LOCAL lock_timeout = '5s'` bounds the wait for
 * a row lock. A catalog that is busy, missing or broken is one warning line and
 * never a failed run: cards must publish even when the catalog cannot be
 * stamped. `updatedAt` is deliberately not touched — it is the sort key of the
 * merged inventions list, and bumping it pushed all catalog cards above fresh
 * news; `lastVerifiedAt` alone says "checked recently".
 *
 * Exit codes: 0 = success or a documented refusal, 1 = error (including a bad
 * DAILY_BUDGET: a configuration error at start-up, not a silent default).
 */

import "dotenv/config";
import { getDb } from "../../api/queries/connection";
import { news, inventionTools } from "@db/schema";
import { eq, sql } from "drizzle-orm";
import {
  CYCLE_STAGE,
  catalogRefreshHours,
  cycleIdFor,
  countPublishedToday,
  dailyBudget,
  judgeConfidenceOf,
  publishScoreFloor,
  recordCycle,
  selectForPublication,
  shouldRefreshCatalog,
  type Candidate,
} from "./publish-budget";

export function parseArgs(argv: string[] = process.argv.slice(2)): { batchSize: number } {
  let batchSize = 50;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--batch-size" || argv[i] === "-b") {
      const parsed = Number.parseInt(argv[++i] || "", 10);
      if (Number.isFinite(parsed) && parsed > 0) batchSize = parsed;
    }
  }
  return { batchSize };
}

export interface ReadyArticle extends Candidate {
  title: string;
}

/** Why the publication stage did not publish. */
export type PublicationRefusal =
  | "budget-exhausted"
  | "no-ready-articles"
  | "below-publish-floor";

export interface PublicationPlan {
  allowed: boolean;
  reason: PublicationRefusal | null;
  items: ReadyArticle[];
  /** Budget left for today before this run, never negative. */
  remainingBudget: number;
}

/**
 * Pure decision for one publication call; the DB is read by `main()`.
 *
 * The daily budget is the only cap: `remaining = budget − publishedToday`, and
 * the best of the ready queue fills those remaining slots. There is no
 * "already released today" input any more — publication is immediate.
 */
export function planPublication(input: {
  ready: readonly ReadyArticle[];
  budget: number;
  publishedToday: number;
  batchSize?: number;
  /** Publication floor; the live release passes `PUBLISH_SCORE_FLOOR` (env). */
  scoreFloor?: number;
}): PublicationPlan {
  const budget = Number.isFinite(input.budget) ? Math.max(0, Math.floor(input.budget)) : 0;
  const publishedToday = Number.isFinite(input.publishedToday)
    ? Math.max(0, Math.floor(input.publishedToday))
    : 0;
  const remainingBudget = Math.max(0, budget - publishedToday);

  if (remainingBudget === 0) {
    return { allowed: false, reason: "budget-exhausted", items: [], remainingBudget };
  }
  if (input.ready.length === 0) {
    return { allowed: false, reason: "no-ready-articles", items: [], remainingBudget };
  }

  const batchSize =
    typeof input.batchSize === "number" && Number.isFinite(input.batchSize) && input.batchSize > 0
      ? Math.floor(input.batchSize)
      : Number.POSITIVE_INFINITY;
  const limit = Math.min(remainingBudget, batchSize);
  const floor =
    typeof input.scoreFloor === "number" && Number.isFinite(input.scoreFloor)
      ? input.scoreFloor
      : 0;
  const items = selectForPublication(input.ready, limit, { floor });
  if (items.length === 0) {
    // Everything ready is below the floor: not a publication, and the owner
    // report must see why the day's queue produced nothing.
    return { allowed: false, reason: "below-publish-floor", items: [], remainingBudget };
  }
  return { allowed: true, reason: null, items, remainingBudget };
}

/**
 * The catalog stamp as the publication stage needs it: the newest
 * `lastVerifiedAt`, and a write that cannot park the run.
 *
 * `touch` must bound its own wait for a row lock (the live store below uses a
 * statement-level `lock_timeout`): another run holding the catalog is normal,
 * and waiting on it is what hung the loop on prod.
 */
export interface CatalogStore {
  lastVerifiedAt(): Promise<Date | null>;
  touch(verifiedAt: Date): Promise<void>;
}

export type CatalogRefreshOutcome =
  | { status: "refreshed"; previous: Date | null }
  | { status: "fresh"; previous: Date }
  | { status: "failed"; reason: string };

/** One log line per failure: a stack trace in the loop log hides the reason. */
function oneLine(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/\s+/g, " ").trim() || "unknown error";
}

/**
 * Refresh the catalog stamp at most once per `hours`, and never throw.
 *
 * A busy catalog (lock timeout), a missing table or a dead connection is a
 * warning: the publication has already happened, and the catalog is not worth a
 * failed run.
 */
export async function refreshCatalogIfStale(input: {
  store: CatalogStore;
  now: Date;
  hours?: number;
  warn?: (line: string) => void;
}): Promise<CatalogRefreshOutcome> {
  const warn = input.warn ?? ((line: string) => console.error(line));
  try {
    const previous = await input.store.lastVerifiedAt();
    const valid = previous instanceof Date && !Number.isNaN(previous.getTime()) ? previous : null;
    const hours = input.hours ?? catalogRefreshHours();
    if (valid && !shouldRefreshCatalog({ lastVerifiedAt: valid, now: input.now, hours })) {
      return { status: "fresh", previous: valid };
    }
    await input.store.touch(input.now);
    return { status: "refreshed", previous: valid };
  } catch (err) {
    warn(`[deploy-ready] Catalog refresh skipped: ${oneLine(err)}`);
    return { status: "failed", reason: oneLine(err) };
  }
}

export interface DeployDeps {
  items: readonly ReadyArticle[];
  publishOne(item: ReadyArticle, at: Date): Promise<void>;
  /** Catalog stamp; null/omitted means "no catalog" (pure callers, dry runs). */
  catalog?: CatalogStore | null;
  now: Date;
  catalogHours?: number;
  warn?: (line: string) => void;
}

export interface DeployOutcome {
  deployed: number;
  failed: number;
  catalog: CatalogRefreshOutcome | null;
}

/**
 * Publish the planned cards, then (maybe) stamp the catalog.
 *
 * The order is the point: cards go out first, the catalog stamp comes after and
 * through `refreshCatalogIfStale`, which never throws. A catalog that is locked
 * by a concurrent run costs at most the lock timeout and a warning — never a
 * card that stays summarized.
 */
export async function deployCards(deps: DeployDeps): Promise<DeployOutcome> {
  const warn = deps.warn ?? ((line: string) => console.error(line));
  let deployed = 0;
  let failed = 0;
  for (const article of deps.items) {
    try {
      await deps.publishOne(article, deps.now);
      deployed++;
    } catch (err) {
      failed++;
      warn(`[deploy-ready] Failed to deploy article #${article.id}: ${oneLine(err)}`);
    }
  }

  // Only after the cards are out, and only when something actually published:
  // the stamp says "the catalog was checked on a day the pipeline produced".
  const catalog =
    deps.catalog && deployed > 0
      ? await refreshCatalogIfStale({
          store: deps.catalog,
          now: deps.now,
          hours: deps.catalogHours,
          warn,
        })
      : null;
  return { deployed, failed, catalog };
}

/** The live catalog store: newest stamp plus a lock-bounded full-table write. */
export function catalogStore(db: ReturnType<typeof getDb>): CatalogStore {
  return {
    async lastVerifiedAt() {
      const [row] = await db
        .select({
          lastVerifiedAt: sql<Date | string | null>`max(${inventionTools.lastVerifiedAt})`,
        })
        .from(inventionTools);
      const raw = row?.lastVerifiedAt ?? null;
      if (raw === null) return null;
      const parsed = raw instanceof Date ? raw : new Date(raw);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    },

    async touch(verifiedAt) {
      // Its own transaction: `SET LOCAL` only lives inside one, and the timeout
      // must not leak into the connection's next query. Five seconds is
      // generous for stamping ~42 rows; anything longer means another run holds
      // the catalog.
      await db.transaction(async (tx) => {
        await tx.execute(sql`set local lock_timeout = '5s'`);
        // WHERE 1=1 is the whole catalog on purpose — every card was checked
        // recently. The freshness check is what keeps this to once a day; the
        // lock_timeout is what keeps a second run from waiting on it.
        await tx.update(inventionTools).set({ lastVerifiedAt: verifiedAt }).where(sql`1=1`);
      });
    },
  };
}

async function loadReady(batchSize: number, budget: number): Promise<ReadyArticle[]> {
  const db = getDb();
  const rows = await db
    .select({
      id: news.id,
      title: news.title,
      score: news.score,
      metrics: news.metrics,
      publishedAt: news.publishedAt,
    })
    .from(news)
    .where(eq(news.status, "summarized"))
    // NULLS LAST: a summarized row without a score must not jump the queue.
    .orderBy(sql`${news.score} desc nulls last`, sql`${news.publishedAt} desc`)
    .limit(Math.max(batchSize, budget));

  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    score: row.score,
    confidence: judgeConfidenceOf(row.metrics),
    publishedAt: row.publishedAt,
  }));
}

async function main(): Promise<void> {
  const { batchSize } = parseArgs();
  const budget = dailyBudget();
  const now = new Date();
  const cycleId = cycleIdFor(now);

  const ready = await loadReady(batchSize, budget);
  const publishedToday = await countPublishedToday(now);

  const plan = planPublication({
    ready,
    budget,
    publishedToday,
    batchSize,
    // The live release always applies the floor; the pure helper keeps a
    // floorless default for callers that rank their own already-filtered rows.
    scoreFloor: publishScoreFloor(),
  });

  if (!plan.allowed) {
    console.log(
      JSON.stringify({
        status: "skipped",
        cycleId,
        budget,
        ready: ready.length,
        publishedToday,
        planned: 0,
        published: 0,
        remainingBudget: plan.remainingBudget,
        reason: plan.reason,
        done: plan.reason === "budget-exhausted",
      }),
    );
    console.error(
      `[deploy-ready] ${plan.reason}: ready=${ready.length} publishedToday=${publishedToday} budget=${budget}`,
    );
    await recordCycle(cycleId, {
      // Absolute, not additive: the ledger must agree with the news table.
      published: publishedToday,
      rejectedByReason: { [`publish:${plan.reason}`]: 1 },
    });
    return;
  }

  const db = getDb();
  const catalogHours = catalogRefreshHours();
  const outcome = await deployCards({
    items: plan.items,
    publishOne: async (article, at) => {
      await db
        .update(news)
        .set({ status: "published", updatedAt: at, platformPublishedAt: at })
        .where(eq(news.id, article.id));
    },
    catalog: catalogStore(db),
    now,
    catalogHours,
  });
  const { deployed, failed } = outcome;

  const publishedTotal = await countPublishedToday(now);
  const complete = failed === 0 && deployed === plan.items.length && deployed > 0;
  const reasons: Record<string, number> = {};
  if (failed > 0) reasons["publish:failed"] = failed;

  await recordCycle(
    cycleId,
    { published: publishedTotal, rejectedByReason: reasons },
    complete ? CYCLE_STAGE.published : undefined,
  );

  console.log(
    JSON.stringify({
      status: "ok",
      cycleId,
      budget,
      ready: ready.length,
      publishedToday: publishedTotal,
      planned: plan.items.length,
      published: deployed,
      remainingBudget: Math.max(0, budget - publishedTotal),
      reason: null,
      done: publishedTotal >= budget,
    }),
  );
  console.error(
    `[deploy-ready] Published ${deployed}/${plan.items.length} (today: ${publishedTotal}/${budget})`,
  );

  // The catalog stamp is advisory: say what happened in one line and move on.
  if (outcome.catalog?.status === "refreshed") {
    console.error("[deploy-ready] Refreshed lastVerifiedAt for all catalog tools");
  } else if (outcome.catalog?.status === "fresh") {
    console.error(
      `[deploy-ready] Catalog verified less than ${catalogHours}h ago — refresh skipped`,
    );
  }
}

/** Resolve once whatever was already written has reached the pipe or the file. */
function flushStream(stream: NodeJS.WriteStream): Promise<void> {
  // `$(...)` in ralph-loop.sh is a pipe, and a pipe buffers in user space:
  // exiting while `writableLength > 0` would cut the JSON line the loop parses.
  if (stream.writableLength === 0) return Promise.resolve();
  return new Promise((resolve) => {
    stream.write("", () => resolve());
  });
}

async function flushOutput(): Promise<void> {
  await flushStream(process.stdout);
  await flushStream(process.stderr);
}

/**
 * Run the publication, print the result and end the process explicitly.
 *
 * The pool keeps idle clients open, so a finished run would keep the event loop
 * alive until the sockets time out. On prod (2026-12-06) the process outlived
 * its last statement (`update pipeline_state`) by minutes while ralph-loop.sh
 * waited for it. `process.exitCode` does not help here — only an explicit exit
 * drops the handles — and stdout/stderr are flushed first, so the loop still
 * gets the JSON line.
 */
export async function runCli(
  deps: {
    run?: () => Promise<void>;
    exit?: (code: number) => void;
    flush?: () => Promise<void>;
  } = {},
): Promise<void> {
  const run = deps.run ?? main;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const flush = deps.flush ?? flushOutput;

  let code = 0;
  try {
    await run();
  } catch (err) {
    code = 1;
    console.error("[deploy-ready] Fatal error:", err);
  }

  try {
    await flush();
  } catch {
    // Output is already in the kernel's hands: a broken pipe must not stop the
    // exit that this whole path exists for.
  }
  exit(code);
}

// Only auto-run when executed directly (npx tsx .../deploy-ready.ts).
// Importing this module (e.g. from vitest) must not touch the DB.
const invokedDirectly = (process.argv[1] ?? "").endsWith("deploy-ready.ts");
if (invokedDirectly) {
  void runCli();
}
