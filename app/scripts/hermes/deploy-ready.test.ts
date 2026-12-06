import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CATALOG_REFRESH_HOURS,
  catalogRefreshHours,
  shouldRefreshCatalog,
} from "./publish-budget";
import {
  deployCards,
  planPublication,
  refreshCatalogIfStale,
  runCli,
  type CatalogStore,
  type ReadyArticle,
} from "./deploy-ready";

/**
 * The catalog stamp is not the point of deploy-ready — the cards are.
 *
 * On prod (2026-11-30) every run executed `UPDATE invention_tools SET
 * "lastVerifiedAt" = now()` over the whole catalog. Two overlapping runs (the
 * loop and a manual one) meant one waited on the row locks of the other, the
 * loop hung for minutes and the log said "deploy-ready failed after #NNN".
 * These tests pin the fix: stamp at most once a day, bound the wait with a
 * statement-level `lock_timeout`, and never let the catalog stop publication.
 */

const NOW = new Date("2026-11-30T12:00:00Z");
const HOUR_MS = 3_600_000;

function ready(id: number, score = 60): ReadyArticle {
  return {
    id,
    title: `#${id}`,
    score,
    confidence: 0.8,
    publishedAt: "2026-11-30T10:00:00Z",
  };
}

function store(lastVerifiedAt: Date | null, touch = vi.fn(async () => {})): CatalogStore {
  return { lastVerifiedAt: async () => lastVerifiedAt, touch };
}

describe("CATALOG_REFRESH_HOURS: частота обновления каталога", () => {
  it("по умолчанию сутки", () => {
    expect(CATALOG_REFRESH_HOURS).toBe(24);
    expect(catalogRefreshHours(undefined)).toBe(24);
    expect(catalogRefreshHours("")).toBe(24);
    expect(catalogRefreshHours("   ")).toBe(24);
  });

  it("читает число из env, включая 0 (обновлять каждый запуск)", () => {
    expect(catalogRefreshHours("48")).toBe(48);
    expect(catalogRefreshHours("1")).toBe(1);
    expect(catalogRefreshHours(" 12 ")).toBe(12);
    expect(catalogRefreshHours("0")).toBe(0);
  });

  it("не падает на опечатке: настройка декоративная, публикация важнее", () => {
    // A config error here must never become a reason for deploy-ready to fail:
    // the stamp only says "checked recently" on the catalog cards.
    for (const raw of ["soon", "-5", "24h", "1.5"]) {
      expect(catalogRefreshHours(raw)).toBe(CATALOG_REFRESH_HOURS);
    }
  });
});

describe("shouldRefreshCatalog: свежесть по max(lastVerifiedAt)", () => {
  it("пустой каталог (null) обновляется", () => {
    expect(shouldRefreshCatalog({ lastVerifiedAt: null, now: NOW })).toBe(true);
  });

  it("метка младше суток — обновление не нужно", () => {
    expect(
      shouldRefreshCatalog({ lastVerifiedAt: new Date(NOW.getTime() - HOUR_MS), now: NOW }),
    ).toBe(false);
  });

  it("метка старше суток — обновление нужно", () => {
    expect(
      shouldRefreshCatalog({
        lastVerifiedAt: new Date(NOW.getTime() - 25 * HOUR_MS),
        now: NOW,
      }),
    ).toBe(true);
  });

  it("ровно сутки — уже можно обновлять (граница включительна)", () => {
    expect(
      shouldRefreshCatalog({
        lastVerifiedAt: new Date(NOW.getTime() - 24 * HOUR_MS),
        now: NOW,
      }),
    ).toBe(true);
  });

  it("будущая метка (часы сервера съехали) считается свежей", () => {
    // Otherwise a clock skew would re-stamp the catalog on every single run —
    // exactly the write that parked concurrent runs on a row lock.
    expect(
      shouldRefreshCatalog({
        lastVerifiedAt: new Date(NOW.getTime() + 2 * HOUR_MS),
        now: NOW,
      }),
    ).toBe(false);
  });

  it("уважает явный интервал", () => {
    const last = new Date(NOW.getTime() - 3 * HOUR_MS);
    expect(shouldRefreshCatalog({ lastVerifiedAt: last, now: NOW, hours: 2 })).toBe(true);
    expect(shouldRefreshCatalog({ lastVerifiedAt: last, now: NOW, hours: 24 })).toBe(false);
  });
});

describe("refreshCatalogIfStale: (а) свежий каталог не пишется", () => {
  it("при свежем lastVerifiedAt UPDATE не выполняется", async () => {
    const touch = vi.fn(async () => {});
    const outcome = await refreshCatalogIfStale({
      store: store(new Date(NOW.getTime() - 2 * HOUR_MS), touch),
      now: NOW,
      hours: 24,
    });

    expect(touch).not.toHaveBeenCalled();
    expect(outcome.status).toBe("fresh");
  });
});

describe("refreshCatalogIfStale: (б) старый каталог пишется один раз", () => {
  it("при старом lastVerifiedAt UPDATE выполняется", async () => {
    const touch = vi.fn(async () => {});
    const outcome = await refreshCatalogIfStale({
      store: store(new Date(NOW.getTime() - 30 * HOUR_MS), touch),
      now: NOW,
      hours: 24,
    });

    expect(touch).toHaveBeenCalledTimes(1);
    expect(touch).toHaveBeenCalledWith(NOW);
    expect(outcome.status).toBe("refreshed");
  });

  it("каталог без метки тоже пишется", async () => {
    const touch = vi.fn(async () => {});
    const outcome = await refreshCatalogIfStale({ store: store(null, touch), now: NOW });

    expect(touch).toHaveBeenCalledTimes(1);
    expect(outcome.status).toBe("refreshed");
  });
});

describe("refreshCatalogIfStale: (в) ошибка каталога — предупреждение, не падение", () => {
  it("таймаут блокировки не бросает исключение", async () => {
    const warn = vi.fn();
    const touch = vi.fn(async () => {
      throw new Error("canceling statement due to lock timeout");
    });

    const outcome = await refreshCatalogIfStale({
      store: store(null, touch),
      now: NOW,
      warn,
    });

    expect(outcome.status).toBe("failed");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("lock timeout");
    expect(warn.mock.calls[0][0]).not.toContain("\n");
  });

  it("падение чтения max(lastVerifiedAt) тоже не бросает", async () => {
    const warn = vi.fn();
    const outcome = await refreshCatalogIfStale({
      store: {
        lastVerifiedAt: async () => {
          throw new Error("relation \"invention_tools\" does not exist");
        },
        touch: vi.fn(async () => {}),
      },
      now: NOW,
      warn,
    });

    expect(outcome.status).toBe("failed");
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("deployCards: (в) карточки публикуются, даже если каталог занят", () => {
  it("таймаут UPDATE каталога не мешает публикации карточек", async () => {
    const publishOne = vi.fn(async () => {});
    const warn = vi.fn();
    const touch = vi.fn(async () => {
      throw new Error("canceling statement due to lock timeout");
    });

    const outcome = await deployCards({
      items: [ready(1), ready(2)],
      publishOne,
      now: NOW,
      catalog: store(null, touch),
      warn,
    });

    expect(publishOne).toHaveBeenCalledTimes(2);
    expect(outcome.deployed).toBe(2);
    expect(outcome.failed).toBe(0);
    expect(outcome.catalog?.status).toBe("failed");
    // One line, not a stack: the loop log must stay readable.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).not.toContain("\n");
  });

  it("ошибка чтения каталога не мешает публикации карточек", async () => {
    const publishOne = vi.fn(async () => {});
    const warn = vi.fn();

    const outcome = await deployCards({
      items: [ready(7)],
      publishOne,
      now: NOW,
      catalog: {
        lastVerifiedAt: async () => {
          throw new Error("connection terminated");
        },
        touch: vi.fn(async () => {}),
      },
      warn,
    });

    expect(publishOne).toHaveBeenCalledTimes(1);
    expect(outcome.deployed).toBe(1);
    expect(outcome.catalog?.status).toBe("failed");
  });

  it("ошибка публикации одной карточки не отменяет остальные", async () => {
    const publishOne = vi.fn(async (article: ReadyArticle) => {
      if (article.id === 2) throw new Error("deadlock detected");
    });
    const warn = vi.fn();

    const outcome = await deployCards({
      items: [ready(1), ready(2), ready(3)],
      publishOne,
      now: NOW,
      catalog: store(null),
      warn,
    });

    expect(publishOne).toHaveBeenCalledTimes(3);
    expect(outcome.deployed).toBe(2);
    expect(outcome.failed).toBe(1);
  });

  it("без каталога публикация работает как раньше", async () => {
    const publishOne = vi.fn(async () => {});
    const outcome = await deployCards({ items: [ready(1)], publishOne, now: NOW });

    expect(outcome.deployed).toBe(1);
    expect(outcome.catalog).toBeNull();
  });
});

describe("deployCards: (г) публикация по-прежнему ограничена дневным бюджетом", () => {
  it("при бюджете 2 из 5 готовых публикуются ровно 2 карточки", async () => {
    const plan = planPublication({
      ready: [ready(1), ready(2), ready(3), ready(4), ready(5)],
      budget: 2,
      publishedToday: 0,
    });
    expect(plan.allowed).toBe(true);
    expect(plan.items).toHaveLength(2);

    const publishOne = vi.fn(async () => {});
    const touch = vi.fn(async () => {});
    const outcome = await deployCards({
      items: plan.items,
      publishOne,
      now: NOW,
      catalog: store(NOW, touch),
    });

    expect(publishOne).toHaveBeenCalledTimes(2);
    expect(outcome.deployed).toBe(2);
    // The catalog was fresh, so the budget-limited run did not write to it.
    expect(touch).not.toHaveBeenCalled();
  });

  it("исчерпанный бюджет: ничего не публикуется и каталог не трогается", async () => {
    const plan = planPublication({
      ready: [ready(1)],
      budget: 8,
      publishedToday: 8,
    });
    expect(plan.allowed).toBe(false);

    const publishOne = vi.fn(async () => {});
    const touch = vi.fn(async () => {});
    const outcome = await deployCards({
      items: plan.items,
      publishOne,
      now: NOW,
      catalog: store(null, touch),
    });

    expect(publishOne).not.toHaveBeenCalled();
    expect(touch).not.toHaveBeenCalled();
    expect(outcome.catalog).toBeNull();
  });
});

describe("deploy-ready: источник — таймаут на уровне инструкции", () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, "deploy-ready.ts"), "utf-8");

  it("ставит SET LOCAL lock_timeout = '5s' перед UPDATE каталога", () => {
    // Row locks must never park the loop: a waiting UPDATE gets cancelled after
    // 5 s and the run continues with the publication it already made.
    expect(source).toMatch(/set local lock_timeout = '5s'/i);
  });

  it("сверяет свежесть каталога, а не пишет его безусловно", () => {
    expect(source).toContain("shouldRefreshCatalog");
  });

  it("не обновляет каталог при нуле опубликованных карточек", () => {
    expect(source).toContain("deployed > 0");
  });
});

/**
 * On prod (2026-12-06) deploy-ready.ts finished its SQL — `update
 * pipeline_state` was the last statement — and then stayed alive for minutes
 * holding a pooled connection. ralph-loop.sh waited for that process and the
 * cycle stopped: nothing published, nothing in the log.
 *
 * Two guarantees pin the fix: the loop bounds one pass with `timeout 90` and a
 * timeout is a WARN that lets the cycle continue, and the script exits
 * explicitly once its result is printed instead of waiting for idle handles.
 */
describe("ralph-loop: deploy-ready под жёстким таймаутом", () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, "ralph-loop.sh"), "utf-8");

  it("вызов обёрнут timeout с пределом 90 секунд", () => {
    expect(source).toMatch(
      /timeout\s+(90|"\$DEPLOY_TIMEOUT_SECS")\s+npx tsx scripts\/hermes\/deploy-ready\.ts/,
    );
    expect(source).toMatch(/DEPLOY_TIMEOUT_SECS=90\b/);
  });

  it("сработавший таймаут — WARN в лог, а не провал цикла", () => {
    expect(source).toMatch(/DEPLOY_CODE"?\s*-eq 124/);
    expect(source).toContain("WARN: deploy-ready timed out");
    // Returning non-zero would take the loop's error branch (ERROR + sleep +
    // continue); the pass is retried on the next cycle, the cycle goes on.
    expect(source).toMatch(/WARN: deploy-ready timed out[\s\S]{0,200}?return 0/);
  });
});

describe("deploy-ready: процесс завершается сам после печати результата", () => {
  const source = fs.readFileSync(path.resolve(import.meta.dirname, "deploy-ready.ts"), "utf-8");

  it("успешный проход: результат напечатан и вызван process.exit(0)", async () => {
    const run = vi.fn(async () => {});
    const exit = vi.fn();
    const flush = vi.fn(async () => {});

    await runCli({ run, exit, flush });

    expect(run).toHaveBeenCalledTimes(1);
    // Flushed before the exit: `$(...)` in the loop is a pipe, and an early
    // exit would hand ralph-loop.sh an empty JSON line.
    expect(flush).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("неуспешный проход: ошибка напечатана и вызван process.exit(1)", async () => {
    const run = vi.fn(async () => {
      throw new Error("connection terminated unexpectedly");
    });
    const exit = vi.fn();
    const flush = vi.fn(async () => {});
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await runCli({ run, exit, flush });

      expect(flush).toHaveBeenCalledTimes(1);
      expect(exit).toHaveBeenCalledWith(1);
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(String(errSpy.mock.calls[0][0])).toContain("Fatal error");
    } finally {
      errSpy.mockRestore();
    }
  });

  it("прямой запуск идёт через runCli, а не через голый main()", () => {
    expect(source).toMatch(/if \(invokedDirectly\) \{\s*void runCli\(\);/);
  });
});
