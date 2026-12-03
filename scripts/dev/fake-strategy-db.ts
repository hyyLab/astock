// ============================================================
// C2a 离线测试替身：不连 PG、不改数据库，用内存状态精确模拟 C1 契约里的 SQL。
//
// · 分派用 SQL 常量「同一对象引用」比较（Worker 传的就是 SQL.XXX），不是模糊字符串匹配。
// · transaction 用 Promise 链串行化 + structuredClone 草稿，模拟 FOR UPDATE SKIP LOCKED
//   的行锁语义：两个 Worker 并发领同一个任务时只有一个能 MARK_RUNNING 成功。
// · 抛错丢弃草稿 = 事务回滚，因此发布 CAS 失败会撤销同一事务里的 Snapshot upsert。
// · 所有 SQL 调用记录到 this.calls，供测试断言续租 / gate-fail / CAS 确实发生。
//
// 这不是 PG 的替代品：真机复测请用 scripts/dev/fixtures-strategy-test.ts。
// ============================================================

import { PRUNE, SQL, WORKER } from "../../src/lib/services/strategyContract";
import {
  ENSURE_REVISION_ROWS, LIST_FAILED_JOBS, LIST_GATE_SKIP_PENDING,
  COUNT_RECENT_JOBS_BY_REASON, LIST_TRADE_DATES, LIST_TRADE_DATES_IN_RANGE,
  TABLE_ROW_COUNTS, INVALIDATE_ALL_STATEMENTS,
} from "../../src/lib/services/strategyC2cSql";
import { READ_LATEST_TRADE_DATE, READ_STALE_PREVIOUS_DATE } from "../../src/lib/services/strategyReadSql";
import type { SqlRunner } from "../../src/lib/services/strategySqlRunner";
import type { WorkerDeps, WorkerLogLevel } from "../../src/lib/services/strategyWorker";

export interface FakeJob {
  id: number;
  tradeDate: string;
  strategyVersion: string;
  dataRevision: number;
  schemaVersion: number;
  status: string;
  attempts: number;
  priority: number;
  leaseToken: string | null;
  leaseExpiresAt: number | null;
  notBeforeAt: number | null;
  lastError: string | null;
  reason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface FakeSnapshot {
  id: number;
  tradeDate: string;
  strategyVersion: string;
  dataRevision: number;
  schemaVersion: number;
  status: string;
  payload: string;
  rowCountFingerprint: string;
  buildMs: number;
  payloadBytes: number;
  builtAt: number;
}

export interface FakeRevision {
  tradeDate: string;
  revision: number;
  lastCollectLogId: number;
  dirty: boolean;
  dirtyReason: string | null;
  updatedAt: number;
}

export interface FakeCollectLog {
  id: number;
  tradeDates: string;
  status: string;
}

export interface FakeState {
  jobs: FakeJob[];
  snapshots: FakeSnapshot[];
  revisions: FakeRevision[];
  collectLogs: FakeCollectLog[];
  /** tradeDate -> 行数 */
  dailyMarket: Record<string, number>;
  sentimentDaily: Record<string, number>;
  dailyBarAll: Record<string, number>;
  nextJobId: number;
  nextSnapshotId: number;
  nowMs: number;
}

export interface SqlCall {
  sql: string;
  params: readonly unknown[];
  at: number;
}

export interface LogEntry {
  level: WorkerLogLevel;
  msg: string;
  meta?: Record<string, unknown>;
}

function emptyState(nowMs: number): FakeState {
  return {
    jobs: [], snapshots: [], revisions: [], collectLogs: [],
    dailyMarket: {}, sentimentDaily: {}, dailyBarAll: {},
    nextJobId: 1, nextSnapshotId: 1, nowMs,
  };
}

export class FakeStrategyDb {
  private state: FakeState;
  private chain: Promise<unknown> = Promise.resolve();
  readonly calls: SqlCall[] = [];
  readonly logs: LogEntry[] = [];

  constructor(nowMs = Date.now()) {
    this.state = emptyState(nowMs);
  }

  get now(): number { return this.state.nowMs; }
  set now(v: number) { this.state.nowMs = v; }
  advance(ms: number): void { this.state.nowMs += ms; }

  get jobs(): readonly FakeJob[] { return this.state.jobs; }
  get snapshots(): readonly FakeSnapshot[] { return this.state.snapshots; }
  get revisions(): readonly FakeRevision[] { return this.state.revisions; }
  get collectLogs(): readonly FakeCollectLog[] { return this.state.collectLogs; }

  /** 测试用：直接读状态（不产生 SQL 调用）。 */
  job(id: number): FakeJob | undefined { return this.state.jobs.find((j) => j.id === id); }

  seedJob(partial: Partial<FakeJob> = {}): FakeJob {
    const j: FakeJob = {
      id: this.state.nextJobId++,
      tradeDate: "2026-12-03",
      strategyVersion: "s1",
      dataRevision: 1,
      schemaVersion: 1,
      status: "PENDING",
      attempts: 0,
      priority: 0,
      leaseToken: null,
      leaseExpiresAt: null,
      notBeforeAt: null,
      lastError: null,
      reason: "test",
      createdAt: this.state.nowMs,
      updatedAt: this.state.nowMs,
      ...partial,
    };
    this.state.jobs.push(j);
    return j;
  }

  seedRevision(tradeDate: string, revision: number, extra: Partial<FakeRevision> = {}): FakeRevision {
    const r: FakeRevision = {
      tradeDate, revision, lastCollectLogId: 0,
      dirty: false, dirtyReason: null, updatedAt: this.state.nowMs, ...extra,
    };
    const i = this.state.revisions.findIndex((x) => x.tradeDate === tradeDate);
    if (i >= 0) this.state.revisions[i] = r;
    else this.state.revisions.push(r);
    return r;
  }

  seedCollectLog(id: number, tradeDates: string, status = "success"): FakeCollectLog {
    const c: FakeCollectLog = { id, tradeDates, status };
    const i = this.state.collectLogs.findIndex((x) => x.id === id);
    if (i >= 0) this.state.collectLogs[i] = c;
    else this.state.collectLogs.push(c);
    return c;
  }

  seedSnapshot(partial: Partial<FakeSnapshot> = {}): FakeSnapshot {
    const s: FakeSnapshot = {
      id: this.state.nextSnapshotId++, tradeDate: "2026-12-03",
      strategyVersion: "s1", dataRevision: 1, schemaVersion: 1, status: "READY",
      payload: "{}", rowCountFingerprint: "x", buildMs: 1, payloadBytes: 2,
      builtAt: this.state.nowMs, ...partial,
    };
    this.state.snapshots.push(s);
    return s;
  }

  setMarket(tradeDate: string, opts: { dailyMarket?: number; sentiment?: number; bars?: number }): void {
    if (opts.dailyMarket !== undefined) this.state.dailyMarket[tradeDate] = opts.dailyMarket;
    if (opts.sentiment !== undefined) this.state.sentimentDaily[tradeDate] = opts.sentiment;
    if (opts.bars !== undefined) this.state.dailyBarAll[tradeDate] = opts.bars;
  }

  /** 造近 N 个交易日的日 K 行数基线（日期字典序可比较）。 */
  setBarBaseline(dates: string[], rows: number): void {
    for (const d of dates) this.state.dailyBarAll[d] = rows;
  }

  makeRunner(): SqlRunner {
    return this.makeRunnerFor(this.state, false);
  }

  private async locked<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.chain.then(() => fn());
    this.chain = run.then(() => undefined, () => undefined);
    return await run;
  }

  private makeRunnerFor(state: FakeState, inTransaction: boolean): SqlRunner {
    const self = this;
    const run = <T>(fn: (s: FakeState) => T): Promise<T> =>
      inTransaction ? Promise.resolve(fn(state)) : self.locked(() => fn(self.state));

    return {
      query: async <R = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<R[]> => {
        return (await run((s) => {
          self.calls.push({ sql, params, at: s.nowMs });
          return self.dispatchQuery(s, sql, params);
        })) as R[];
      },
      execute: async (sql: string, params: readonly unknown[] = []): Promise<number> => {
        return await run((s) => {
          self.calls.push({ sql, params, at: s.nowMs });
          return self.dispatchExecute(s, sql, params);
        });
      },
      transaction: async <T>(fn: (tx: SqlRunner) => Promise<T>): Promise<T> => {
        if (inTransaction) throw new Error("fake-db: nested transaction not supported");
        return await self.locked(async () => {
          const draft = structuredClone(self.state);
          const child = self.makeRunnerFor(draft, true);
          const result = await fn(child);
          self.state = draft; // commit；抛错时不赋值 => 回滚
          return result;
        });
      },
    };
  }

  private dispatchQuery(s: FakeState, sql: string, p: readonly unknown[]): unknown[] {
    switch (sql) {
      case SQL.CLAIM_JOB: {
        const candidates = s.jobs
          .filter((j) => j.status === "PENDING" && (j.notBeforeAt === null || j.notBeforeAt <= s.nowMs))
          .sort((a, b) =>
            a.priority - b.priority ||
            b.tradeDate.localeCompare(a.tradeDate) ||
            a.createdAt - b.createdAt ||
            a.id - b.id,
          )
          .slice(0, 1)
          .map((j) => ({ ...j }));
        return candidates;
      }
      case SQL.REVISION_CHECK:
        return s.revisions.filter((r) => r.tradeDate === String(p[0]))
          .map((r) => ({ revision: r.revision }));
      case SQL.GATE_BATCH_READY: {
        const d = String(p[0]);
        return [{ dailyMarketRows: s.dailyMarket[d] ?? 0, sentimentRows: s.sentimentDaily[d] ?? 0 }];
      }
      case SQL.GATE_BAR_ROW_BASELINE: {
        const td = String(p[0]), limit = Number(p[1]);
        return Object.keys(s.dailyBarAll)
          .filter((d) => d <= td)
          .sort((a, b) => b.localeCompare(a))
          .slice(0, limit)
          .map((tradeDate) => ({ tradeDate, n: s.dailyBarAll[tradeDate] }));
      }
      case SQL.GATE_BAR_ROWS_TODAY:
        return [{ n: s.dailyBarAll[String(p[0])] ?? 0 }];
      case SQL.QUEUE_DEPTH: {
        const counts: Record<string, number> = {};
        for (const j of s.jobs) counts[j.status] = (counts[j.status] ?? 0) + 1;
        return Object.entries(counts).map(([status, n]) => ({ status, n }));
      }

      // ---- C2b：采集钩子 / 对账 / 标脏 ----
      case SQL.COLLECT_LOG_BATCH_CHECK: {
        // 只认本批次 id，绝不模拟全局 MAX(id)。
        return s.collectLogs.filter((c) => c.id === Number(p[0]))
          .map((c) => ({ id: c.id, tradeDates: c.tradeDates, status: c.status }));
      }
      case SQL.RECONCILE_DIRTY_SCAN: {
        const limit = Number(p[0]);
        return s.revisions
          .filter((r) => r.dirty)
          .sort((a, b) => b.tradeDate.localeCompare(a.tradeDate))
          .slice(0, limit)
          .map((r) => ({ tradeDate: r.tradeDate, revision: r.revision, dirtyReason: r.dirtyReason }));
      }
      case SQL.RECONCILE_GAP_SCAN: {
        // 最近 N 交易日 + 「有 DailyMarket 行但无当前版本 READY」，不用全局 MAX(CollectLog.id)。
        const limit = Number(p[0]), sv = String(p[1]), schema = Number(p[2]);
        const recent = Object.keys(s.dailyMarket)
          .sort((a, b) => b.localeCompare(a))
          .slice(0, limit);
        return recent.map((tradeDate) => {
          const rev = s.revisions.find((r) => r.tradeDate === tradeDate)?.revision ?? 0;
          return { tradeDate, revision: rev };
        }).filter((d) => !s.snapshots.some((x) =>
          x.tradeDate === d.tradeDate && x.strategyVersion === sv &&
          x.schemaVersion === schema && x.dataRevision === d.revision && x.status === "READY",
        ));
      }
      case SQL.FORWARD_TRADING_DATES: {
        const after = String(p[0]), limit = Number(p[1]);
        return Object.keys(s.dailyMarket)
          .filter((d) => d > after)
          .sort((a, b) => a.localeCompare(b))
          .slice(0, limit)
          .map((tradeDate) => ({ tradeDate }));
      }
      // ---- C2c：CLI status / 修正脚本钩子 ----
      case LIST_FAILED_JOBS: {
        const limit = Number(p[0]);
        return s.jobs.filter((j) => j.status === "FAILED")
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, limit)
          .map((j) => ({ ...j }));
      }
      case LIST_GATE_SKIP_PENDING: {
        const limit = Number(p[0]);
        return s.jobs.filter((j) => j.status === "PENDING" && (j.lastError ?? "").startsWith("gate-skip:"))
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, limit)
          .map((j) => ({ id: j.id, tradeDate: j.tradeDate, attempts: j.attempts,
            lastError: j.lastError, notBeforeAt: j.notBeforeAt, updatedAt: j.updatedAt }));
      }
      case COUNT_RECENT_JOBS_BY_REASON: {
        // fake 没有真实时间窗，用 createdAt + 30min 模拟（与 CLI 传入的分钟数无关，够验收口径）。
        const cutoff = s.nowMs - 30 * 60_000;
        const counts: Record<string, number> = {};
        for (const j of s.jobs) {
          if (j.createdAt < cutoff) continue;
          const key = j.reason ?? "";
          counts[key] = (counts[key] ?? 0) + 1;
        }
        return Object.entries(counts).map(([reason, n]) => ({ reason, n }));
      }
      case LIST_TRADE_DATES:
        return Object.keys(s.dailyMarket).sort((a, b) => b.localeCompare(a))
          .slice(0, Number(p[0])).map((tradeDate) => ({ tradeDate }));
      case LIST_TRADE_DATES_IN_RANGE:
        return Object.keys(s.dailyMarket)
          .filter((d) => d >= String(p[0]) && d <= String(p[1]))
          .sort((a, b) => a.localeCompare(b))
          .map((tradeDate) => ({ tradeDate }));
      case TABLE_ROW_COUNTS:
        return [{ revisions: s.revisions.length, jobs: s.jobs.length, snapshots: s.snapshots.length }];

      // ---- C3：读路径 ----
      case READ_LATEST_TRADE_DATE:
        return Object.keys(s.dailyMarket).sort((a, b) => b.localeCompare(a))
          .slice(0, 1).map((tradeDate) => ({ tradeDate }));

      case READ_STALE_PREVIOUS_DATE: {
        const [td, schema, sv] = [String(p[0]), Number(p[1]), String(p[2])];
        return s.snapshots
          .filter((x) => x.tradeDate < td && x.schemaVersion === schema && x.status === "READY")
          .sort((a, b) => b.tradeDate.localeCompare(a.tradeDate) ||
            Number(b.strategyVersion === sv) - Number(a.strategyVersion === sv) ||
            b.dataRevision - a.dataRevision || b.builtAt - a.builtAt)
          .slice(0, 1)
          .map((x) => ({ ...x }));
      }
      case SQL.READ_CURRENT: {
        const [td, sv, rev, schema] = [String(p[0]), String(p[1]), Number(p[2]), Number(p[3])];
        return s.snapshots
          .filter((x) => x.tradeDate === td && x.strategyVersion === sv &&
            x.dataRevision === rev && x.schemaVersion === schema && x.status === "READY")
          .slice(0, 1)
          .map((x) => ({ ...x }));
      }
      case SQL.READ_STALE: {
        const [td, sv, rev, schema] = [String(p[0]), String(p[1]), Number(p[2]), Number(p[3])];
        return s.snapshots
          .filter((x) => x.tradeDate === td && x.schemaVersion === schema && x.status === "READY" &&
            (x.strategyVersion !== sv || x.dataRevision !== rev))
          .sort((a, b) =>
            Number(b.strategyVersion === sv) - Number(a.strategyVersion === sv) ||
            b.dataRevision - a.dataRevision || b.builtAt - a.builtAt)
          .slice(0, 1)
          .map((x) => ({ ...x }));
      }
      default:
        throw new Error(`fake-db: unhandled query SQL: ${sql.slice(0, 90)}`);
    }
  }

  private dispatchExecute(s: FakeState, sql: string, p: readonly unknown[]): number {
    switch (sql) {
      case SQL.MARK_RUNNING: {
        const j = s.jobs.find((x) => x.id === Number(p[0]) && x.status === "PENDING");
        if (!j) return 0;
        j.status = "RUNNING";
        j.attempts += 1;
        j.leaseToken = String(p[1]);
        j.leaseExpiresAt = s.nowMs + WORKER.LEASE_MS;
        j.lastError = null;
        j.updatedAt = s.nowMs;
        return 1;
      }
      case SQL.RENEW_LEASE: {
        const j = s.jobs.find((x) => x.id === Number(p[0]));
        if (!j || j.status !== "RUNNING" || j.leaseToken !== String(p[1]) ||
            (j.leaseExpiresAt ?? 0) <= s.nowMs) return 0;
        j.leaseExpiresAt = s.nowMs + WORKER.LEASE_MS;
        j.updatedAt = s.nowMs;
        return 1;
      }
      case SQL.RECOVER_LEASE_MARK_FAILED: {
        const max = Number(p[0]);
        let n = 0;
        for (const j of s.jobs) {
          if (j.status === "RUNNING" && (j.leaseExpiresAt ?? Infinity) <= s.nowMs && j.attempts >= max) {
            j.status = "FAILED";
            j.lastError = "lease-expired (attempts exhausted)";
            j.leaseToken = null; j.leaseExpiresAt = null; j.updatedAt = s.nowMs;
            n++;
          }
        }
        return n;
      }
      case SQL.RECOVER_LEASE_REQUEUE: {
        const max = Number(p[0]);
        let n = 0;
        for (const j of s.jobs) {
          if (j.status === "RUNNING" && (j.leaseExpiresAt ?? Infinity) <= s.nowMs && j.attempts < max) {
            j.status = "PENDING";
            j.lastError = "lease-expired";
            j.leaseToken = null; j.leaseExpiresAt = null; j.updatedAt = s.nowMs;
            n++;
          }
        }
        return n;
      }
      case SQL.GATE_FAIL_REQUEUE: {
        const j = s.jobs.find((x) => x.id === Number(p[0]));
        if (!j || j.status !== "RUNNING" || j.leaseToken !== String(p[2])) return 0;
        j.status = "PENDING";
        j.attempts = Math.max(j.attempts - 1, 0);
        j.leaseToken = null; j.leaseExpiresAt = null;
        j.notBeforeAt = s.nowMs + WORKER.GATE_BACKOFF_MS;
        j.lastError = String(p[1]);
        j.updatedAt = s.nowMs;
        return 1;
      }
      case SQL.MARK_JOB_FAILED: {
        const j = s.jobs.find((x) => x.id === Number(p[0]));
        if (!j || j.status !== "RUNNING" || j.leaseToken !== String(p[2])) return 0;
        j.status = "FAILED"; j.lastError = String(p[1]);
        j.leaseToken = null; j.leaseExpiresAt = null; j.updatedAt = s.nowMs;
        return 1;
      }
      case SQL.UPSERT_SNAPSHOT: {
        const [td, sv, rev, schema, payloadJson, fp, buildMs, bytes] =
          [String(p[0]), String(p[1]), Number(p[2]), Number(p[3]), String(p[4]), String(p[5]), Number(p[6]), Number(p[7])];
        const existing = s.snapshots.find((x) => x.tradeDate === td && x.strategyVersion === sv &&
          x.dataRevision === rev && x.schemaVersion === schema);
        if (existing) {
          existing.payload = payloadJson;
          existing.status = "READY";
          existing.rowCountFingerprint = fp;
          existing.buildMs = buildMs;
          existing.payloadBytes = bytes;
          existing.builtAt = s.nowMs;
        } else {
          s.snapshots.push({
            id: s.nextSnapshotId++, tradeDate: td, strategyVersion: sv,
            dataRevision: rev, schemaVersion: schema, status: "READY",
            payload: payloadJson, rowCountFingerprint: fp,
            buildMs, payloadBytes: bytes, builtAt: s.nowMs,
          });
        }
        return 1;
      }
      case SQL.PUBLISH_CAS_DONE:
      case SQL.PUBLISH_CAS_SUPERSEDED: {
        const j = s.jobs.find((x) => x.id === Number(p[0]));
        if (!j || j.status !== "RUNNING" || j.leaseToken !== String(p[1]) ||
            (j.leaseExpiresAt ?? 0) <= s.nowMs) return 0;
        j.status = sql === SQL.PUBLISH_CAS_DONE ? "DONE" : "SUPERSEDED";
        j.lastError = sql === SQL.PUBLISH_CAS_DONE ? null : String(p[2] ?? "");
        j.leaseToken = null; j.leaseExpiresAt = null; j.updatedAt = s.nowMs;
        return 1;
      }
      case SQL.PRUNE_SNAPSHOTS: {
        const keep = Number(p[0]), days = Number(p[1]);
        const groups = new Map<string, FakeSnapshot[]>();
        for (const x of s.snapshots) {
          const k = `${x.tradeDate}|${x.strategyVersion}|${x.schemaVersion}`;
          const arr = groups.get(k) ?? [];
          arr.push(x); groups.set(k, arr);
        }
        const toDelete = new Set<number>();
        for (const arr of groups.values()) {
          // DENSE_RANK() OVER (PARTITION BY ... ORDER BY dataRevision DESC)
          const revs = [...new Set(arr.map((x) => x.dataRevision))].sort((a, b) => b - a);
          for (const x of arr) {
            const rank = revs.indexOf(x.dataRevision) + 1;
            if (rank > keep || x.builtAt < s.nowMs - days * 86_400_000) toDelete.add(x.id);
          }
        }
        const before = s.snapshots.length;
        s.snapshots = s.snapshots.filter((x) => !toDelete.has(x.id));
        return before - s.snapshots.length;
      }
      case SQL.UPSERT_JOB: {
        const [td, sv, rev, schema, priority, reason] =
          [String(p[0]), String(p[1]), Number(p[2]), Number(p[3]), Number(p[4]), String(p[5])];
        const exists = s.jobs.some((j) => j.tradeDate === td && j.strategyVersion === sv &&
          j.dataRevision === rev && j.schemaVersion === schema);
        if (exists) return 0; // ON CONFLICT DO NOTHING
        this.seedJobOnState(s, { tradeDate: td, strategyVersion: sv, dataRevision: rev,
          schemaVersion: schema, priority, reason });
        return 1;
      }
      case SQL.RESET_FAILED_JOB:
      case SQL.FORCE_RESET_FAILED_JOB: {
        const j = s.jobs.find((x) => x.id === Number(p[0]) && x.status === "FAILED");
        if (!j) return 0;
        j.status = "PENDING"; j.lastError = null; j.notBeforeAt = null; j.updatedAt = s.nowMs;
        if (sql === SQL.FORCE_RESET_FAILED_JOB) j.attempts = 0;
        return 1;
      }
      case SQL.COLLECT_BUMP_REVISION: {
        // 只对 latestDate 调用；WHERE lastCollectLogId < 本批次 id 保证同批次重复提交不重复 bump。
        const td = String(p[0]), logId = Number(p[1]);
        const r = s.revisions.find((x) => x.tradeDate === td);
        if (!r) {
          s.revisions.push({
            tradeDate: td, revision: 1, lastCollectLogId: logId,
            dirty: false, dirtyReason: null, updatedAt: s.nowMs,
          });
          return 1;
        }
        if (r.lastCollectLogId >= logId) return 0;
        r.revision += 1;
        r.lastCollectLogId = logId;
        r.dirty = false; r.dirtyReason = null; r.updatedAt = s.nowMs;
        return 1;
      }
      case SQL.RECONCILE_CLEAR_DIRTY: {
        const dates = (p[0] as readonly string[]).map(String);
        let n = 0;
        for (const r of s.revisions) {
          if (r.dirty && dates.includes(r.tradeDate)) {
            r.dirty = false; r.dirtyReason = null; r.updatedAt = s.nowMs; n++;
          }
        }
        return n;
      }
      case ENSURE_REVISION_ROWS: {
        // C2c 边界修复：幂等建行，让后续 MARK_DIRTY_BATCH 全部走 DO UPDATE 分支。
        const dates = (p[0] as readonly string[]).map(String);
        let n = 0;
        for (const d of dates) {
          if (!s.revisions.some((r) => r.tradeDate === d)) {
            s.revisions.push({
              tradeDate: d, revision: 0, lastCollectLogId: 0,
              dirty: false, dirtyReason: null, updatedAt: s.nowMs,
            });
            n++;
          }
        }
        return n;
      }
      case INVALIDATE_ALL_STATEMENTS[0]:
        { const n = s.snapshots.length; s.snapshots = []; return n; }
      case INVALIDATE_ALL_STATEMENTS[1]:
        { const n = s.jobs.length; s.jobs = []; return n; }
      case INVALIDATE_ALL_STATEMENTS[2]:
        { const n = s.revisions.length; s.revisions = []; return n; }
      case SQL.MARK_DIRTY_BATCH: {
        // 一条 unnest 批量：新行 revision=0，已有行 revision+1，全部标脏（严格按 C1 SQL 语义）。
        // 注意：C2c 起调用方会先跑 ENSURE_REVISION_ROWS，因此生产路径下不会命中「新行」分支。
        const dates = (p[0] as readonly string[]).map(String);
        const reason = String(p[1]);
        for (const d of dates) {
          const r = s.revisions.find((x) => x.tradeDate === d);
          if (!r) {
            s.revisions.push({
              tradeDate: d, revision: 0, lastCollectLogId: 0,
              dirty: false, dirtyReason: null, updatedAt: s.nowMs,
            });
          } else {
            r.revision += 1;
            r.dirty = true; r.dirtyReason = reason; r.updatedAt = s.nowMs;
          }
        }
        return dates.length;
      }
      default:
        throw new Error(`fake-db: unhandled execute SQL: ${sql.slice(0, 90)}`);
    }
  }

  private seedJobOnState(s: FakeState, partial: Partial<FakeJob>): void {
    s.jobs.push({
      id: s.nextJobId++, tradeDate: "2026-12-03", strategyVersion: "s1",
      dataRevision: 1, schemaVersion: 1, status: "PENDING", attempts: 0, priority: 1,
      leaseToken: null, leaseExpiresAt: null, notBeforeAt: null, lastError: null,
      reason: "test", createdAt: s.nowMs, updatedAt: s.nowMs, ...partial,
    });
  }
}

/** 供 CLI `--self-test` 使用：一个可发布的任务 + 一个可写的 log 收集器。 */
export function createSelfTestDeps(options: {
  build?: WorkerDeps["build"];
  renewMs?: number;
  nowMs?: number;
} = {}): { deps: WorkerDeps; db: FakeStrategyDb; logs: LogEntry[] } {
  const db = new FakeStrategyDb(options.nowMs ?? Date.now());
  const td = "2026-12-03";
  db.seedRevision(td, 1);
  db.setMarket(td, { dailyMarket: 1, sentiment: 1, bars: 5000 });
  db.seedJob({ tradeDate: td, dataRevision: 1 });
  const logs: LogEntry[] = [];
  const log = (level: WorkerLogLevel, msg: string, meta?: Record<string, unknown>) => {
    logs.push({ level, msg, meta });
    console.log(`[strategy-worker][${level}] ${msg}`, meta ?? {});
  };
  const deps: WorkerDeps = {
    runner: db.makeRunner(),
    build: options.build ?? (async () => ({ asOf: td, dayCount: 300, sampleCount: 120, bayes: { ok: true } })),
    log,
    now: () => db.now,
    renewMs: options.renewMs,
  };
  return { deps, db, logs };
}

export { PRUNE };
