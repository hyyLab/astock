// ============================================================
// 策略预计算 Worker（独立进程，不占 Next.js 事件循环）。
//
//   bun scripts/strategy-worker.ts --once       领完当前可领任务后退出（验收 / 外部 cron）
//   bun scripts/strategy-worker.ts              常驻：drain 一轮 → 空闲 5s → 下一轮
//   bun scripts/strategy-worker.ts --once --self-test
//                                              离线自测：不连 PG、不装 @prisma/client，
//                                              用内存 Fake DB 跑完整一轮后退出 0
//
// 部署建议（裁决 23）：单实例；计算高峰与 API 低峰对齐；
//   nice -n 10 env NODE_OPTIONS=--max-old-space-size=2048 bun scripts/strategy-worker.ts
// 跨进程锁属 P2，本段不做；FOR UPDATE SKIP LOCKED 已能容忍误起两个实例。
// ============================================================

export {}; // 顶层 await 需要本文件是 module（tsc TS1375）

import { runWorkerLoop, runWorkerOnce, type WorkerDeps } from "../src/lib/services/strategyWorker";

const argv = process.argv.slice(2);
const once = argv.includes("--once");
const selfTest = argv.includes("--self-test");

if (argv.includes("--help")) {
  console.log("usage: bun scripts/strategy-worker.ts [--once] [--self-test] [--help]");
  process.exit(0);
}

async function prodDeps(): Promise<WorkerDeps> {
  // 动态加载：--self-test 时完全不触碰 @prisma/client / 业务查询模块。
  const [{ prismaSqlRunner }, { buildStrategyResponse }, { READ_LATEST_TRADE_DATE }] = await Promise.all([
    import("../src/lib/services/strategySqlRunner"),
    import("../src/lib/services/strategyBuild"),
    import("../src/lib/services/strategyReadSql"),
  ]);
  const runner = prismaSqlRunner();
  return {
    runner,
    // 沿用既有日期来源（库内最新交易日），不按 job.tradeDate 回溯计算；
    // 因此非最新日的任务由 latestTradeDate 判 SUPERSEDED，不浪费一次全量构建。
    build: async () => buildStrategyResponse(),
    latestTradeDate: async () => {
      const [row] = await runner.query<{ tradeDate: string }>(READ_LATEST_TRADE_DATE);
      return row ? String(row.tradeDate) : null;
    },
  };
}

let stopping = false;
process.on("SIGINT", () => { stopping = true; });
process.on("SIGTERM", () => { stopping = true; });

const deps: WorkerDeps = selfTest
  ? (await import("./dev/fake-strategy-db")).createSelfTestDeps().deps
  : await prodDeps();
deps.shouldStop = () => stopping;

if (once || selfTest) {
  const report = await runWorkerOnce(deps, { drain: true });
  console.log("[worker] --once finished", JSON.stringify({
    processed: report.processed,
    outcomes: report.outcomes.map((o) => ({ kind: o.kind, jobId: o.jobId, tradeDate: o.tradeDate })),
    elapsedMs: report.elapsedMs,
  }));
  // 显式退出，保证 --once 进程真正结束且退出码可判定。
  await new Promise<void>((resolve) => setImmediate(resolve));
  process.exit(0);
}

await runWorkerLoop(deps);
