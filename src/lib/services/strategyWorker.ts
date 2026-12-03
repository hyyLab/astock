// ============================================================
// C2a：单 Worker 主循环。
//
// 全流程：
//   ① 租约恢复（先 FAILED>=5，再 PENDING<5，顺序固定）
//   ② TX1 领任务：CLAIM_JOB (FOR UPDATE SKIP LOCKED) + MARK_RUNNING，同一事务
//   ③ 事务外：数据就绪门禁（只读）→ build（重计算，不持锁）→ 每 2min 续租
//   ④ TX2 发布：revision 复查 → UPSERT_SNAPSHOT → PUBLISH_CAS_*
//                CAS 影响行数必须 === 1，否则抛错整体回滚（防旧盖新 / 双 Worker）
//   ⑤ 事务外：PRUNE_SNAPSHOTS（失败只告警）
//
// Snapshot 只存成功结果：构建失败 / 结构性序列化失败 / CAS 被拒 都「不碰」Snapshot，
// 旧的 READY 行原样保留。生命周期五态唯一归属 StrategyBuildJob。
// ============================================================

import { randomUUID } from "node:crypto";
import {
  ALERT, JOB_STATUS, PRUNE, SQL, WORKER,
} from "@/lib/services/strategyContract";
import {
  normalizeStrategyPayload, rowCountFingerprint,
} from "@/lib/services/strategyPayload";
import { checkDataGate, type GateResult } from "@/lib/services/strategyGate";
import type { SqlRunner } from "@/lib/services/strategySqlRunner";

export interface WorkerJobRow {
  id: number;
  tradeDate: string;
  strategyVersion: string;
  dataRevision: number;
  schemaVersion: number;
  attempts: number;
  /** CLAIM_JOB 是 SELECT *，生产环境一定有；测试桩可能缺省。 */
  createdAt?: string | number | Date | null;
}

/** 门禁连续不就绪超过这个时长就判 FAILED，不再每 2 分钟无限重排。 */
export const GATE_MAX_WAIT_MS = 24 * 60 * 60_000;

export type WorkerOutcomeKind =
  | "NO_JOB" | "DONE" | "SUPERSEDED" | "GATE_SKIP" | "FAILED" | "CAS_REJECTED";

export interface WorkerOutcome {
  kind: WorkerOutcomeKind;
  jobId?: number;
  tradeDate?: string;
  elapsedMs?: number;
  payloadBytes?: number;
  gate?: GateResult;
  error?: string;
}

export interface WorkerReport {
  outcomes: WorkerOutcome[];
  processed: number;
  elapsedMs: number;
}

export type WorkerLogLevel = "info" | "warn" | "error";
export type WorkerLog = (level: WorkerLogLevel, msg: string, meta?: Record<string, unknown>) => void;

export interface WorkerDeps {
  runner: SqlRunner;
  /** 生产 = buildStrategyResponse()；测试可注入 stub（含 NaN / 抛错）。 */
  build: (tradeDate: string) => Promise<unknown>;
  log?: WorkerLog;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** 续租周期，测试可缩到几十毫秒证明续租确实发生。 */
  renewMs?: number;
  shouldStop?: () => boolean;
  /**
   * 库内最新交易日。build() 不按 job.tradeDate 回溯、永远算最新日，所以非最新日的任务
   * 构建出来只是一份「挂在旧日期名下的最新结果」：直接 SUPERSEDED，不做构建。
   * 不注入时（离线测试）保持旧行为。
   */
  latestTradeDate?: () => Promise<string | null>;
}

const defaultLog: WorkerLog = (level, msg, meta) => {
  const line = `[strategy-worker] ${msg}`;
  if (level === "error") console.error(line, meta ?? {});
  else if (level === "warn") console.warn(line, meta ?? {});
  else console.info(line, meta ?? {});
};

function sleepDefault(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** CAS 影响行数 !== 1：必须抛错让 TX2 整体回滚，不能静默吞掉。 */
class CasRejectedError extends Error {
  constructor() {
    super("publish CAS rejected (lease lost or status changed)");
    this.name = "CasRejectedError";
  }
}

interface ClaimedJob {
  job: WorkerJobRow;
  leaseToken: string;
}

async function recoverExpiredLeases(runner: SqlRunner, log: WorkerLog): Promise<void> {
  await runner.transaction(async (tx) => {
    // 顺序固定：先 FAILED(attempts>=MAX) 再 PENDING(<MAX)，否则超次数的会被②回捞。
    const failed = await tx.execute(SQL.RECOVER_LEASE_MARK_FAILED, [WORKER.MAX_ATTEMPTS]);
    const requeued = await tx.execute(SQL.RECOVER_LEASE_REQUEUE, [WORKER.MAX_ATTEMPTS]);
    if (failed > 0 || requeued > 0) {
      log("warn", "expired leases recovered", { failed, requeued, maxAttempts: WORKER.MAX_ATTEMPTS });
    }
  });
}

async function claimJob(runner: SqlRunner, log: WorkerLog): Promise<ClaimedJob | null> {
  return await runner.transaction(async (tx) => {
    const rows = await tx.query<WorkerJobRow>(SQL.CLAIM_JOB);
    const job = rows[0];
    if (!job) return null;
    const leaseToken = randomUUID();
    const affected = await tx.execute(SQL.MARK_RUNNING, [job.id, leaseToken]);
    if (affected !== 1) {
      log("warn", "claim lost (MARK_RUNNING affected 0)", { jobId: job.id });
      return null;
    }
    log("info", "job claimed", {
      jobId: job.id, tradeDate: job.tradeDate, dataRevision: job.dataRevision,
      priority: (job as unknown as Record<string, unknown>).priority,
      leaseToken,
    });
    return { job, leaseToken };
  });
}

async function requeueOnGateFail(
  runner: SqlRunner, job: WorkerJobRow, leaseToken: string, reason: string,
): Promise<number> {
  return await runner.execute(SQL.GATE_FAIL_REQUEUE, [job.id, `gate-skip: ${reason}`, leaseToken]);
}

function jobAgeMs(job: WorkerJobRow, nowMs: number): number | null {
  if (job.createdAt === undefined || job.createdAt === null) return null;
  const c = job.createdAt;
  const t = c instanceof Date ? c.getTime() : typeof c === "number" ? c : Date.parse(String(c));
  return Number.isFinite(t) ? nowMs - t : null;
}

async function supersedeNonLatest(
  runner: SqlRunner, job: WorkerJobRow, leaseToken: string, latest: string,
): Promise<number> {
  return await runner.execute(SQL.PUBLISH_CAS_SUPERSEDED, [
    job.id, leaseToken, `superseded: tradeDate ${job.tradeDate} is not latest ${latest}`,
  ]);
}

async function markJobFailed(
  runner: SqlRunner, job: WorkerJobRow, leaseToken: string, message: string,
): Promise<number> {
  return await runner.execute(SQL.MARK_JOB_FAILED, [job.id, message, leaseToken]);
}

interface PublishArgs {
  runner: SqlRunner;
  job: WorkerJobRow;
  leaseToken: string;
  payloadJson: string;
  payloadBytes: number;
  fingerprint: string;
  buildMs: number;
}

type PublishResult = "DONE" | "SUPERSEDED" | "CAS_REJECTED";

async function publishSnapshot(a: PublishArgs): Promise<PublishResult> {
  try {
    return await a.runner.transaction(async (tx): Promise<PublishResult> => {
      const [rev] = await tx.query<{ revision: number }>(SQL.REVISION_CHECK, [a.job.tradeDate]);
      // DataRevision 行缺失视为「没有证据表明 revision 前进」，允许发布；
      // 存在且不一致才判 SUPERSEDED（防旧盖新）。
      if (rev && Number(rev.revision) !== a.job.dataRevision) {
        const n = await tx.execute(SQL.PUBLISH_CAS_SUPERSEDED, [
          a.job.id, a.leaseToken,
          `superseded: revision ${a.job.dataRevision} -> ${Number(rev.revision)}`,
        ]);
        if (n !== 1) throw new CasRejectedError();
        return "SUPERSEDED";
      }
      await tx.execute(SQL.UPSERT_SNAPSHOT, [
        a.job.tradeDate, a.job.strategyVersion, a.job.dataRevision, a.job.schemaVersion,
        a.payloadJson, a.fingerprint, a.buildMs, a.payloadBytes,
      ]);
      const n = await tx.execute(SQL.PUBLISH_CAS_DONE, [a.job.id, a.leaseToken]);
      if (n !== 1) throw new CasRejectedError();
      return "DONE";
    });
  } catch (e) {
    if (e instanceof CasRejectedError) return "CAS_REJECTED";
    throw e;
  }
}

async function processJob(deps: WorkerDeps, claimed: ClaimedJob): Promise<WorkerOutcome> {
  const { runner, log = defaultLog, now = Date.now } = deps;
  const { job, leaseToken } = claimed;
  const startedAt = now();
  const base: WorkerOutcome = { kind: "FAILED", jobId: job.id, tradeDate: job.tradeDate };

  // ---------- ③ 只为最新交易日构建 ----------
  if (deps.latestTradeDate) {
    let latest: string | null = null;
    try {
      latest = await deps.latestTradeDate();
    } catch (e) {
      log("warn", "latest trade date query failed (continue as before)", { jobId: job.id, error: (e as Error).message });
    }
    if (latest && job.tradeDate !== latest) {
      const n = await supersedeNonLatest(runner, job, leaseToken, latest);
      log("info", "non-latest job superseded without build", { jobId: job.id, tradeDate: job.tradeDate, latest, affected: n });
      return { ...base, kind: n === 1 ? "SUPERSEDED" : "CAS_REJECTED", elapsedMs: now() - startedAt };
    }
  }

  // ---------- ③ 门禁（事务外只读） ----------
  let gate: GateResult;
  try {
    gate = await checkDataGate(runner, job.tradeDate);
  } catch (e) {
    const msg = (e as Error).message;
    log("error", "gate query failed", { jobId: job.id, error: msg });
    await markJobFailed(runner, job, leaseToken, `gate query failed: ${msg}`);
    return { ...base, kind: "FAILED", error: msg, elapsedMs: now() - startedAt };
  }

  if (gate.soft.anomaly) {
    // 行数异常只是辅助告警，绝不阻止发布（零行是合法结果，不是未就绪）。
    log("warn", "row-count anomaly (soft, not blocking)", {
      jobId: job.id, tradeDate: job.tradeDate,
      barRowsToday: gate.soft.barRowsToday, baselineDays: gate.soft.baselineDays,
      median: gate.soft.median, threshold: gate.soft.threshold,
      thresholdSource: gate.soft.thresholdSource,
    });
  }
  if (!gate.ready) {
    const age = jobAgeMs(job, now());
    if (age !== null && age > GATE_MAX_WAIT_MS) {
      // GATE_FAIL_REQUEUE 每次把 attempts 退回 1，数据永远不齐的日期会无限重排；超时直接 FAILED。
      const msg = `gate-timeout: ${gate.reason} (waited ${Math.round(age / 60_000)}min)`;
      await markJobFailed(runner, job, leaseToken, msg);
      log("error", "gate timeout → FAILED", { jobId: job.id, tradeDate: job.tradeDate, reason: gate.reason });
      return { ...base, kind: "FAILED", gate, error: msg, elapsedMs: now() - startedAt };
    }
    const n = await requeueOnGateFail(runner, job, leaseToken, gate.reason);
    if (n !== 1) log("warn", "gate-fail requeue affected 0 (lease lost)", { jobId: job.id });
    log("warn", "gate skip", {
      jobId: job.id, tradeDate: job.tradeDate, reason: gate.reason,
      hard: gate.hard, backoffMs: WORKER.GATE_BACKOFF_MS,
    });
    return {
      ...base, kind: "GATE_SKIP", gate, error: gate.reason, elapsedMs: now() - startedAt,
    };
  }

  // ---------- ③ 续租（每 2min；影响行数 0 = 失去租约） ----------
  let leaseLost = false;
  const renewMs = deps.renewMs ?? WORKER.RENEW_MS;
  const renewTimer = setInterval(() => {
    void runner.execute(SQL.RENEW_LEASE, [job.id, leaseToken])
      .then((n) => {
        if (n !== 1) {
          leaseLost = true;
          log("warn", "lease renewal rejected (will CAS-reject publish)", { jobId: job.id });
        }
      })
      .catch((e) => log("warn", "lease renewal query failed", { jobId: job.id, error: (e as Error).message }));
  }, renewMs);

  try {
    // ---------- ③ 构建（不持锁） ----------
    let payload: unknown;
    try {
      payload = await deps.build(job.tradeDate);
    } catch (e) {
      const msg = (e as Error).message;
      log("error", "build failed (Snapshot untouched)", { jobId: job.id, error: msg });
      await markJobFailed(runner, job, leaseToken, `build failed: ${msg}`);
      return { ...base, kind: "FAILED", gate, error: msg, elapsedMs: now() - startedAt };
    }

    // 先递归扫原始 payload，再 stringify；NaN/Infinity → null 仍落库 + 告警。
    // 仅结构性失败（循环引用 / BigInt）才跳过落库。
    let normalized;
    try {
      normalized = normalizeStrategyPayload(payload);
    } catch (e) {
      const msg = (e as Error).message;
      log("error", "payload structural failure (Snapshot untouched)", { jobId: job.id, error: msg });
      await markJobFailed(runner, job, leaseToken, `payload structure: ${msg}`);
      return { ...base, kind: "FAILED", gate, error: msg, elapsedMs: now() - startedAt };
    }
    if (normalized.nullifiedPaths.length > 0) {
      log("warn", "payload non-finite nullified", {
        jobId: job.id, tradeDate: job.tradeDate,
        count: normalized.nullifiedPaths.length,
        paths: normalized.nullifiedPaths.slice(0, 20),
      });
    }
    if (normalized.droppedPaths.length > 0) {
      log("warn", "payload fields dropped (undefined/function/symbol)", {
        jobId: job.id, paths: normalized.droppedPaths.slice(0, 20),
      });
    }

    const fingerprint = rowCountFingerprint(gate.rowCounts);
    const buildMs = Math.max(0, now() - startedAt);

    // ---------- ④ TX2 原子发布 ----------
    const result = await publishSnapshot({
      runner, job, leaseToken,
      payloadJson: normalized.json,
      payloadBytes: normalized.bytes,
      fingerprint,
      buildMs,
    });
    if (result === "CAS_REJECTED") {
      log("warn", "publish rejected (no Snapshot written)", { jobId: job.id, result, leaseLost });
    } else if (leaseLost) {
      // 续租曾失败但发布 CAS 仍通过（租约未真正过期）：快照已写入，只告警。
      log("warn", "lease renewal failed earlier but publish CAS succeeded", { jobId: job.id, result });
    } else {
      log("info", "publish result", {
        jobId: job.id, tradeDate: job.tradeDate, result,
        payloadBytes: normalized.bytes, buildMs, fingerprint,
      });
    }

    // ---------- ⑤ prune（事务外，失败只告警） ----------
    if (result === "DONE") {
      try {
        const deleted = await runner.execute(SQL.PRUNE_SNAPSHOTS, [PRUNE.KEEP_REVISIONS, PRUNE.DAYS]);
        if (deleted > 0) log("info", "snapshots pruned", { deleted, keep: PRUNE.KEEP_REVISIONS, days: PRUNE.DAYS });
      } catch (e) {
        log("warn", "prune failed (ignored)", { jobId: job.id, error: (e as Error).message });
      }
    }

    const kind: WorkerOutcomeKind =
      result === "DONE" ? "DONE" : result === "SUPERSEDED" ? "SUPERSEDED" : "CAS_REJECTED";
    return {
      ...base, kind, gate, payloadBytes: normalized.bytes,
      elapsedMs: now() - startedAt,
      ...(result === "CAS_REJECTED" ? { error: "publish CAS rejected" } : {}),
    };
  } finally {
    clearInterval(renewTimer);
  }
}

/** --once：领完当前所有可领任务（或本就无任务）后返回，进程可据此退出。 */
export async function runWorkerOnce(
  deps: WorkerDeps,
  opts: { drain?: boolean; maxJobs?: number } = {},
): Promise<WorkerReport> {
  const { log = defaultLog, now = Date.now } = deps;
  const startedAt = now();
  const outcomes: WorkerOutcome[] = [];
  const maxJobs = opts.maxJobs ?? (opts.drain ? 200 : 1);

  await recoverExpiredLeases(deps.runner, log);

  for (let i = 0; i < maxJobs; i++) {
    if (deps.shouldStop?.()) break;
    const claimed = await claimJob(deps.runner, log);
    if (!claimed) break;
    outcomes.push(await processJob(deps, claimed));
    if (!opts.drain) break;
  }

  const report: WorkerReport = {
    outcomes,
    processed: outcomes.length,
    elapsedMs: now() - startedAt,
  };
  if (outcomes.length === 0) log("info", "no claimable job (once round finished)", { elapsedMs: report.elapsedMs });
  return report;
}

/** 常驻模式：drain 一轮 → 空闲 poll → 下一轮。SIGINT/SIGTERM 由 CLI 设置 shouldStop。 */
export async function runWorkerLoop(deps: WorkerDeps): Promise<void> {
  const { log = defaultLog, sleep = sleepDefault } = deps;
  log("info", "worker loop started", {
    pollIdleMs: WORKER.POLL_IDLE_MS, leaseMs: WORKER.LEASE_MS,
    renewMs: WORKER.RENEW_MS, maxAttempts: WORKER.MAX_ATTEMPTS,
    alertPendingMax: ALERT.PENDING_MAX, jobStatus: JOB_STATUS,
  });
  while (!deps.shouldStop?.()) {
    try {
      const report = await runWorkerOnce(deps, { drain: true });
      if (report.outcomes.length === 0) await sleep(WORKER.POLL_IDLE_MS);
    } catch (e) {
      log("error", "worker round failed", { error: (e as Error).message });
      await sleep(WORKER.POLL_IDLE_MS);
    }
  }
  log("info", "worker loop stopped");
}
