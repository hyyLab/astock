// ============================================================
// 策略预计算运维 CLI（C2c；真机 PG 执行，本段不跑真机）。
//
//   bun scripts/strategy-cli.ts status
//   bun scripts/strategy-cli.ts reconcile [--slot reconcile-17|reconcile-21] [--date YYYY-MM-DD]
//   bun scripts/strategy-cli.ts reset-failed --job-id 123 [--force] [--fingerprint <sha256>]
//   bun scripts/strategy-cli.ts reset-failed --all [--force]
//   bun scripts/strategy-cli.ts --help
//
// 约束：只读/写 C1 三张运行时表；遇到 P3005 / 表缺失只报告并退出 2，
//      不 reset / 不 baseline / 不建表 / 不改业务行情表。
// ============================================================

export {};

import { prismaSqlRunner } from "../src/lib/services/strategySqlRunner";
import {
  runReconcile, runResetFailed, runStatus, type ResetOptions,
} from "../src/lib/services/strategyCliCore";
import { RECONCILE_SLOTS, type ReconcileSlot } from "../src/lib/time/bj";

const argv = process.argv.slice(2);
const cmd = argv[0] ?? "";

function arg(k: string, d?: string): string | undefined {
  const i = argv.indexOf(k);
  return i >= 0 ? argv[i + 1] : d;
}
function has(k: string): boolean { return argv.includes(k); }

function help(): void {
  console.log(`策略预计算运维 CLI（分支 feat/strategies-precompute / C2c）

  status
      三表行数 + 队列深度（PENDING/RUNNING/FAILED/DONE/SUPERSEDED）
      + fallbackRate（代理口径）+ 失败任务 + 阈值告警（ERROR 日志）

  reconcile [--slot reconcile-17|reconcile-21] [--date YYYY-MM-DD]
      手动触发对账两路（dirty 全表分批 100 + 最近 3 交易日兜底）。
      时间槽幂等：同一 <date>:<slot> 重复执行会被跳过。

  reset-failed --job-id N [--force] [--fingerprint <sha256>]
  reset-failed --all       [--force]
      条款 14：确定性失败不重置（--force 也不放行）；
      偶发失败回 PENDING 且保留 attempts；--force 才清零 attempts。

  --help / -h   本帮助

环境变量：DATABASE_URL（必填）。C1 三表需已落库；存量库若未做 Prisma
baseline（migrate deploy 报 P3005），本脚本只报告，不 reset / 不 baseline。
`);
}

if (cmd === "--help" || cmd === "-h" || cmd === "help" || cmd === "") {
  help();
  process.exit(0);
}

if (!process.env.DATABASE_URL) {
  console.error("[strategy-cli] 未设置 DATABASE_URL；本命令需要真机 PG。");
  console.error("[strategy-cli] 离线等价验收请跑：bun run strategies:test-c2c");
  process.exit(2);
}

const runner = prismaSqlRunner();

async function main(): Promise<void> {
  if (cmd === "status") {
    const r = await runStatus(runner);
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  if (cmd === "reconcile") {
    const raw = arg("--slot", "reconcile-17")!;
    if (!RECONCILE_SLOTS.includes(raw as ReconcileSlot)) {
      throw new Error(`--slot 只能是 ${RECONCILE_SLOTS.join(" / ")}（收到 ${raw}）`);
    }
    const date = arg("--date");
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("--date 需为 YYYY-MM-DD");
    const r = await runReconcile(runner, { slot: raw as ReconcileSlot, date });
    console.log(JSON.stringify({ ok: true, command: "reconcile", ...r }, null, 2));
    return;
  }

  if (cmd === "reset-failed") {
    const id = Number(arg("--job-id"));
    const opts: ResetOptions = {
      all: has("--all"),
      force: has("--force"),
      fingerprint: arg("--fingerprint"),
    };
    if (!opts.all && (!Number.isInteger(id) || id <= 0)) {
      throw new Error("需要 --job-id N 或 --all");
    }
    opts.jobId = Number.isInteger(id) && id > 0 ? id : undefined;
    const r = await runResetFailed(runner, opts);
    console.log(JSON.stringify({ ok: true, command: "reset-failed", ...opts, ...r }, null, 2));
    return;
  }

  help();
  process.exit(2);
}

try {
  await main();
} catch (e) {
  const msg = (e as Error).message;
  if (/P3005|_prisma_migrations|does not exist|relation/i.test(msg)) {
    console.error(`[strategy-cli] C1 三表 / Prisma 基线问题：${msg}`);
    console.error("[strategy-cli] 按派单要求停下报告主控，不自行 reset / baseline / 改库。");
  } else {
    console.error("[strategy-cli] 失败：", msg);
  }
  process.exit(2);
}
