// ============================================================
// C2a：数据就绪门禁（裁决 12）。
//
// 硬门禁 = 「数据批次完成」信号：DailyMarket + SentimentDaily 当日有行。
//   这两张表由采集事务无条件写入，缺行说明本批次尚未落定 → gate-fail。
// 软告警 = 行数异常：DailyBarAll 当日行数 < 近 20 交易日中位数 × 0.6。
//   只打 WARN，绝不阻止发布；冷启动不足 20 日用保底最小值（env 或 1000）。
//
// 重要：不检查 LimitUp / BrokenLimit / BoardHistory 的行数。极端行情下这些表
// 当日零行是合法的策略输入（例如没有涨停、没有炸板），不是「数据未就绪」。
// ============================================================

import { DATA_GATE } from "@/lib/services/strategyContract";
import { SQL } from "@/lib/services/strategyContract";
import type { SqlRunner } from "@/lib/services/strategySqlRunner";

export interface GateResult {
  ready: boolean;
  reason: string;
  hard: { dailyMarketRows: number; sentimentRows: number };
  soft: {
    barRowsToday: number;
    baselineDays: number;
    median: number | null;
    threshold: number;
    thresholdSource: "median" | "floor";
    anomaly: boolean;
  };
  /** 行数级指纹输入（发现不了「改值不改行数」，真正判定靠 revision）。 */
  rowCounts: Record<string, number>;
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

export async function checkDataGate(
  runner: SqlRunner,
  tradeDate: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<GateResult> {
  const [batchRows] = await runner.query<{ dailyMarketRows: number; sentimentRows: number }>(
    SQL.GATE_BATCH_READY, [tradeDate],
  );
  const dailyMarketRows = Number(batchRows?.dailyMarketRows ?? 0);
  const sentimentRows = Number(batchRows?.sentimentRows ?? 0);

  const baseline = await runner.query<{ tradeDate: string; n: number }>(
    SQL.GATE_BAR_ROW_BASELINE, [tradeDate, DATA_GATE.LOOKBACK_DAYS],
  );
  const [today] = await runner.query<{ n: number }>(SQL.GATE_BAR_ROWS_TODAY, [tradeDate]);
  const barRowsToday = Number(today?.n ?? 0);

  const baselineCounts = baseline.map((r) => Number(r.n));
  const enough = baselineCounts.length >= DATA_GATE.LOOKBACK_DAYS;
  const median = enough ? medianOf(baselineCounts) : null;
  const envFloor = Number(env[DATA_GATE.MIN_BAR_ROWS_ENV]);
  const floor = Number.isFinite(envFloor) && envFloor > 0 ? envFloor : DATA_GATE.MIN_BAR_ROWS_FLOOR;
  const threshold = enough ? Math.floor((median ?? 0) * DATA_GATE.RATIO) : floor;
  const anomaly = barRowsToday < threshold;

  const ready = dailyMarketRows > 0 && sentimentRows > 0;
  const reason = ready
    ? "batch-ready"
    : `batch-not-ready(DailyMarket=${dailyMarketRows},SentimentDaily=${sentimentRows})`;

  return {
    ready,
    reason,
    hard: { dailyMarketRows, sentimentRows },
    soft: {
      barRowsToday,
      baselineDays: baselineCounts.length,
      median,
      threshold,
      thresholdSource: enough ? "median" : "floor",
      anomaly,
    },
    rowCounts: {
      DailyBarAll: barRowsToday,
      DailyMarket: dailyMarketRows,
      SentimentDaily: sentimentRows,
    },
  };
}
