// ============================================================
// C2c：修正脚本的统一失效钩子。
//
// 纳入判定（最终裁决条款 24）：按「是否参与 buildStrategyResponse 输入」。
//   ✅ float-cap / retag-flash-themes / import-daily-bars /
//      collect-daily-bars / collect-theme-membership
//   ❌ backfill-abbr（只改 nameAbbr 展示名）、aggregate-intraday-bars
//      （生成独立 CSV 报告，待确认是否被策略读取）→ 本段只留注释，不挂钩
//   ✅ seed-synthetic-db（开发环境）→ 不走标脏，直接全量失效
//
// 所有钩子「复用 C2b 的 markStrategyDataDirty 路径」。2026-12-03 起该路径不再向后展开 60 日：
// 快照是全历史统计、只按最新交易日读取，任何日期的修正都只让最新交易日 revision+1，
// 并在同一事务直接建一条 P0 任务（不等 17/21 点对账）。传入的日期仍用于日志与去重。
//
// 钩子失败一律内部 catch + ERROR 日志，绝不改变原脚本的 exitCode：修正脚本
// 的业务结果已经生效，预计算水位靠 17/21 点对账补偿即可。
// ============================================================

import { markStrategyDataDirty } from "@/lib/services/strategyDataRevision";
import {
  INVALIDATE_ALL_STATEMENTS, LIST_TRADE_DATES, LIST_TRADE_DATES_IN_RANGE,
} from "@/lib/services/strategyC2cSql";
import { prismaSqlRunner, type SqlRunner } from "@/lib/services/strategySqlRunner";
import { DATA_GATE } from "@/lib/services/strategyContract";

/** 没有明确受影响日期时（如重打全量快讯题材标签）的保守窗口，可用 env 放大。 */
const DEFAULT_RECENT_DAYS = 20;
const RECENT_DAYS_ENV = "STRATEGY_FIX_LOOKBACK_DAYS";

export function recentDaysWindow(): number {
  const n = Number(process.env[RECENT_DAYS_ENV]);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_RECENT_DAYS;
}

function logError(msg: string, e: unknown): void {
  console.error(`[strategy-fix-hook] ${msg}:`, e instanceof Error ? e.message : String(e));
}

/**
 * 脚本已知受影响日期时调用。空数组直接返回（不产生任何 SQL）。
 * dry-run 由调用方判断，本函数不猜脚本语义。
 */
export async function flagStrategyDirtyForDates(
  tradeDates: readonly string[], reason: string,
): Promise<void> {
  const dates = [...new Set(tradeDates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))];
  if (dates.length === 0) {
    console.info(`[strategy-fix-hook] ${reason}: 无有效交易日，跳过标脏`);
    return;
  }
  try {
    await markStrategyDataDirty({ tradeDates: dates, reason });
    console.info(`[strategy-fix-hook] ${reason}: ${dates.length} 个输入交易日 → 最新交易日 revision+1 并建任务`);
  } catch (e) {
    logError(`${reason} 标脏失败（对账会补偿）`, e);
  }
}

/** 取 DailyMarket 最近 N 个交易日并标脏（用于无明确日期来源的修正脚本）。 */
export async function flagStrategyDirtyRecentDays(reason: string, days = recentDaysWindow()): Promise<void> {
  try {
    const runner: SqlRunner = prismaSqlRunner();
    const rows = await runner.query<{ tradeDate: string }>(LIST_TRADE_DATES, [days]);
    await flagStrategyDirtyForDates(rows.map((r) => String(r.tradeDate)), reason);
  } catch (e) {
    logError(`${reason} 读取交易日历失败（对账会补偿）`, e);
  }
}

/** 区间型修正脚本（history / purge）用：按 DailyMarket 日历取真实交易日。 */
export async function flagStrategyDirtyForRange(
  start: string, end: string, reason: string,
): Promise<void> {
  try {
    const runner: SqlRunner = prismaSqlRunner();
    const rows = await runner.query<{ tradeDate: string }>(LIST_TRADE_DATES_IN_RANGE, [start, end]);
    await flagStrategyDirtyForDates(rows.map((r) => String(r.tradeDate)), reason);
  } catch (e) {
    logError(`${reason} 读取区间交易日历失败（对账会补偿）`, e);
  }
}

/** 全量交易日标脏。谨慎使用：会生成大量 dirty 行，由对账分批 100/轮收敛。 */
export async function flagStrategyDirtyAll(reason: string): Promise<void> {
  try {
    const runner: SqlRunner = prismaSqlRunner();
    const rows = await runner.query<{ tradeDate: string }>(LIST_TRADE_DATES, [100000]);
    await flagStrategyDirtyForDates(rows.map((r) => String(r.tradeDate)), reason);
  } catch (e) {
    logError(`${reason} 全量标脏失败（对账会补偿）`, e);
  }
}

/**
 * dev 环境全量失效（seed-synthetic-db 用）：清空 C1 三张运行时表。
 * 只 DELETE 这三张表，不动任何业务行情表；三表不存在时（P3005 存量库）
 * 只打 ERROR 并退出，不 reset / 不 baseline / 不建表。
 */
export async function invalidateAllStrategyState(reason: string): Promise<void> {
  try {
    const runner: SqlRunner = prismaSqlRunner();
    const deleted: number[] = [];
    for (const sql of INVALIDATE_ALL_STATEMENTS) deleted.push(await runner.execute(sql));
    console.info(`[strategy-fix-hook] ${reason}: 策略预计算全量失效，删除 snapshots/jobs/revisions = ${deleted.join("/")}`);
  } catch (e) {
    logError(`${reason} 全量失效失败（仅 dev 环境使用，不影响 seed 结果）`, e);
  }
}

/** 供脚本/文档打印当前向后传染窗口。 */
export function dirtyForwardDays(): number {
  const n = Number(process.env[DATA_GATE.DIRTY_LOOKAHEAD_ENV]);
  return Number.isInteger(n) && n > 0 ? n : DATA_GATE.DIRTY_FORWARD_TRADING_DAYS;
}
