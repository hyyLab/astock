// ============================================================
// C2c 运维 CLI 的核心逻辑（与 argv 解析分离，便于 FakeStrategyDb 离线验收）。
//
//   status       PENDING/RUNNING/FAILED/DONE/SUPERSEDED + fallbackRate + 告警检查
//   reconcile    手动触发对账两路（时间槽幂等）
//   reset-failed 失败重置：确定性不重置 / 偶发保留 attempts / --force 清零
//
// 只读/写入全部走 SqlRunner 端口，不直接 import PrismaClient。
// ============================================================

import { ALERT, SQL } from "@/lib/services/strategyContract";
import type { SqlRunner } from "@/lib/services/strategySqlRunner";
import { reconcileSlotKey, bjDateStr, type ReconcileSlot } from "@/lib/time/bj";
import { createStrategyPrecompute } from "@/lib/services/strategyDataRevision";
import {
  classifyFailure, countFingerprints, isResettable, resetPlan,
} from "@/lib/services/strategyFailurePolicy";
import {
  evaluateGateSkipFromDb, evaluateQueueDepth, observabilitySnapshot,
} from "@/lib/services/strategyObservability";
import {
  COUNT_RECENT_JOBS_BY_REASON, LIST_FAILED_JOBS, LIST_GATE_SKIP_PENDING,
  TABLE_ROW_COUNTS,
} from "@/lib/services/strategyC2cSql";
import type { PrecomputeLogLevel } from "@/lib/services/strategyDataRevision";

interface QueueRow { status: string; n: number }
interface ReasonRow { reason: string; n: number }
interface TableRow { revisions: number; jobs: number; snapshots: number }
export interface FailedJobRow {
  id: number; tradeDate: string; strategyVersion: string; dataRevision: number;
  schemaVersion: number; status: string; attempts: number;
  lastError: string | null; updatedAt: unknown; reason: string | null;
}
interface GateSkipRow { id: number; tradeDate: string; lastError: string | null }

export interface CliLog { (level: PrecomputeLogLevel, msg: string, meta?: Record<string, unknown>): void }

export interface StatusResult {
  tables: TableRow;
  queueDepth: Record<string, number>;
  fallbackRate: {
    value: number;
    windowMin: number;
    threshold: number;
    basis: string;
    recentJobs: number;
    onDemandJobs: number;
  };
  pendingGateSkipRows: number;
  failedJobs: Array<{ id: number; tradeDate: string; attempts: number; lastError: string | null }>;
  observability: ReturnType<typeof observabilitySnapshot>;
}

/**
 * fallbackRate 的代理口径：C3 API 三级读取尚未接入，没有请求级埋点。
 * 用「最近 30min 内 reason 含 on-demand 的任务数 / 总任务数」作代理，
 * C3 接入后改用 STRATEGY_SOURCE.COMPUTED_ON_DEMAND 的实时打点替换。
 */
export async function runStatus(runner: SqlRunner): Promise<StatusResult> {
  const queues = await runner.query<QueueRow>(SQL.QUEUE_DEPTH);
  const queueDepth: Record<string, number> = {};
  for (const q of queues) queueDepth[q.status] = Number(q.n);

  const [tables] = await runner.query<TableRow>(TABLE_ROW_COUNTS);
  const reasons = await runner.query<ReasonRow>(COUNT_RECENT_JOBS_BY_REASON, [
    ALERT.FALLBACK_WINDOW_MIN,
  ]);
  const recentJobs = reasons.reduce((a, r) => a + Number(r.n), 0);
  const onDemandJobs = reasons
    .filter((r) => /on-demand|computed-on-demand|fallback/i.test(r.reason ?? ""))
    .reduce((a, r) => a + Number(r.n), 0);
  const rate = recentJobs > 0 ? onDemandJobs / recentJobs : 0;

  const failed = await runner.query<FailedJobRow>(LIST_FAILED_JOBS, [10]);
  const gateSkips = await runner.query<GateSkipRow>(LIST_GATE_SKIP_PENDING, [100]);

  // 条款 21：阈值先落地成 ERROR 日志（CLI 每次运行即评估一次 DB 快照）。
  evaluateQueueDepth(queueDepth.PENDING ?? 0);
  evaluateGateSkipFromDb(gateSkips.length);
  if (rate > ALERT.FALLBACK_RATE) {
    // 进程内滑窗由 C3 的 recordFallback() 持续喂；这里只做一次快照提示。
    console.error(
      `[strategy-alert] ERROR fallbackRate 代理值=${(rate * 100).toFixed(1)}% 超过 ${ALERT.FALLBACK_RATE * 100}%（需持续 ${ALERT.FALLBACK_WINDOW_MIN}min 才确认告警）`,
      { recentJobs, onDemandJobs, basis: "proxy" },
    );
  }

  return {
    tables: tables ?? { revisions: 0, jobs: 0, snapshots: 0 },
    queueDepth,
    fallbackRate: {
      value: Number(rate.toFixed(4)),
      windowMin: ALERT.FALLBACK_WINDOW_MIN,
      threshold: ALERT.FALLBACK_RATE,
      basis: "proxy: 最近窗口内 on-demand 任务占比（C3 接入后替换为请求级打点）",
      recentJobs,
      onDemandJobs,
    },
    pendingGateSkipRows: gateSkips.length,
    failedJobs: failed.map((j) => ({
      id: j.id, tradeDate: j.tradeDate, attempts: j.attempts, lastError: j.lastError,
    })),
    observability: observabilitySnapshot(),
  };
}

export interface ResetOptions {
  jobId?: number;
  all?: boolean;
  force?: boolean;
  fingerprint?: string;
}

export interface ResetRowResult {
  id: number;
  tradeDate: string;
  attemptsBefore: number;
  kind: string;
  reason: string;
  reset: boolean;
  sql: string | null;
  affected: number;
  message: string;
}

export interface ResetResult { rows: ResetRowResult[]; total: number; reset: number; blocked: number }

/** 条款 14：FAILED 重置。确定性失败即使 --force 也拒绝。 */
export async function runResetFailed(
  runner: SqlRunner, opts: ResetOptions,
): Promise<ResetResult> {
  const all = await runner.query<FailedJobRow>(LIST_FAILED_JOBS, [1000]);
  const targets = opts.all
    ? all
    : all.filter((j) => j.id === opts.jobId);
  if (targets.length === 0) {
    return { rows: [], total: 0, reset: 0, blocked: 0 };
  }

  const repeated = countFingerprints(all);
  const rows: ResetRowResult[] = [];
  for (const j of targets) {
    if (!isResettable(j.status)) continue;
    const verdict = classifyFailure({
      lastError: j.lastError,
      attempts: Number(j.attempts),
      fingerprint: opts.fingerprint,
      repeatedFingerprints: repeated,
    });
    const plan = resetPlan(verdict, !!opts.force);
    const affected = plan.allowed && plan.sql
      ? await runner.execute(plan.sql, [j.id])
      : 0;
    rows.push({
      id: j.id, tradeDate: j.tradeDate, attemptsBefore: Number(j.attempts),
      kind: verdict.kind, reason: verdict.reason,
      reset: plan.allowed && affected === 1,
      sql: plan.sql === SQL.FORCE_RESET_FAILED_JOB ? "FORCE_RESET_FAILED_JOB"
        : plan.sql === SQL.RESET_FAILED_JOB ? "RESET_FAILED_JOB" : null,
      affected, message: plan.message,
    });
  }
  return {
    rows, total: rows.length,
    reset: rows.filter((r) => r.reset).length,
    blocked: rows.filter((r) => !r.reset).length,
  };
}

export interface ReconcileOptions {
  slot?: ReconcileSlot;
  date?: string;
  log?: CliLog;
}

/** 手动触发对账（时间槽幂等，同日同槽重复执行会被 createStrategyPrecompute 跳过）。 */
export async function runReconcile(
  runner: SqlRunner, opts: ReconcileOptions = {},
): Promise<{ slot: ReconcileSlot; slotKey: string }> {
  const slot = opts.slot ?? "reconcile-17";
  const date = opts.date ?? bjDateStr();
  const slotKey = reconcileSlotKey(date, slot);
  const api = createStrategyPrecompute({
    runner,
    todayBj: () => date,
    log: opts.log ?? ((level, msg, meta) => {
      const line = `[strategy-precompute] ${msg}`;
      if (level === "error") console.error(line, meta ?? {});
      else if (level === "warn") console.warn(line, meta ?? {});
      else console.info(line, meta ?? {});
    }),
  });
  await api.reconcileStrategyJobs({ slot, slotKey });
  return { slot, slotKey };
}
