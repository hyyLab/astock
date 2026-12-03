// ============================================================
// C2b：采集钩子 + 对账（实现 C1 契约 StrategyPrecomputeContract）。
//
// 落地条款（最终裁决 2026-12-03）：
//   2  禁止全局 MAX(CollectLog.id)：只用本批次 collectLogId 校验，且只对 latestDate
//      bump revision；历史日一律交给对账「有 DailyMarket 行但无当前版本 READY」判定。
//   16 采集事务提交后「同步」做一次轻量 upsert；无计算、无网络，不重新引入挂起。
//      失败只记错误，靠对账补偿；after() 不作为唯一保障（本段根本不用 after）。
//   1  对账两路并集：①全表 dirty=true 分批 100/轮 ②最近 3 交易日兜底漏钩子。
//      不再只扫最近 3 日，T-4 以前的历史脏日期靠①收敛，消灭死区。
//   13 时间槽幂等：<date>:reconcile-17 / <date>:reconcile-21，调度器按小时窗口触发，
//      不依赖精确分钟；slotKey 进程内去重（HMR 安全），失败自动取消标记允许重试。
//   17 notBeforeAt 只在创建 / gate-fail 冷却时设置：UPSERT_JOB 是 DO NOTHING，
//      对账绝不覆盖既有任务的 notBeforeAt / attempts / lease。
//   18 markStrategyDataDirty：先 Set 去重 → 按交易日历向后展开 60 日 → 事务内
//      一条 unnest 批量 revision+1；不建 Job（由对账收敛）。
//
// 明确不做：修正脚本挂钩（C2c）、API 三级读取（C3）、Worker（C2a 已交付）。
// ============================================================

import {
  PRIORITY, RECONCILE, SQL,
  type CollectHookInput, type DirtyMarkInput, type ReconcileInput,
  type StrategyPrecomputeContract,
} from "@/lib/services/strategyContract";
import {
  CURRENT_SNAPSHOT_SCHEMA_VERSION, CURRENT_STRATEGY_VERSION, currentStrategyKey,
} from "@/lib/services/strategyVersion";
// C2c 边界修复（本文件在 C2b 文档 §5 已预警）：C1 的 MARK_DIRTY_BATCH 用
// INSERT ... ON CONFLICT DO UPDATE，对「此前没有 DataRevision 行」的日期插入时
// dirty 取库默认值 false，对账第①路扫不到。C2c 挂载修正脚本后会真实触发，
// 故在同一事务内先幂等建行，让所有日期都走 DO UPDATE 分支（revision+1、dirty=true）。
// 该常量放在 C2cSql 是为了保持 C1 契约文件 strategyContract.ts 零改动。
import { ENSURE_REVISION_ROWS } from "@/lib/services/strategyC2cSql";
import { READ_LATEST_TRADE_DATE } from "@/lib/services/strategyReadSql";
import { bjDateStr } from "@/lib/time/bj";
import type { SqlRunner } from "@/lib/services/strategySqlRunner";
import { prismaSqlRunner } from "@/lib/services/strategySqlRunner";

/** 一轮对账最多处理多少批 dirty（每批 100 行）；防止一次 slot 被海量历史脏日期拖死。 */
const MAX_DIRTY_BATCHES_PER_SLOT = 20;
/** 进程内 slotKey 去重集合的最大保留数（约 1 个月 × 2 slot）。 */
const MAX_REMEMBERED_SLOTS = 64;

export type PrecomputeLogLevel = "info" | "warn" | "error";
export type PrecomputeLog = (
  level: PrecomputeLogLevel, msg: string, meta?: Record<string, unknown>,
) => void;

const defaultLog: PrecomputeLog = (level, msg, meta) => {
  const line = `[strategy-precompute] ${msg}`;
  if (level === "error") console.error(line, meta ?? {});
  else if (level === "warn") console.warn(line, meta ?? {});
  else console.info(line, meta ?? {});
};

interface SlotsGlobal {
  __strategyReconcileSlots?: Set<string>;
}
function slotMemory(): Set<string> {
  const g = globalThis as SlotsGlobal;
  g.__strategyReconcileSlots ??= new Set<string>();
  return g.__strategyReconcileSlots;
}

/** 供调度器/测试观测：某个时间槽是否已执行过。 */
export function hasRunReconcileSlot(slotKey: string): boolean {
  return slotMemory().has(slotKey);
}

function markSlotRun(slotKey: string): void {
  const s = slotMemory();
  s.add(slotKey);
  if (s.size > MAX_REMEMBERED_SLOTS) {
    const oldest = s.values().next().value;
    if (oldest !== undefined) s.delete(oldest);
  }
}

function unmarkSlotRun(slotKey: string): void {
  slotMemory().delete(slotKey);
}

/** 自然日差（只用于排优先级，不参与任何数据正确性判定）。 */
function daysSince(tradeDate: string, todayBj: string): number {
  const a = Date.parse(`${tradeDate}T00:00:00Z`);
  const b = Date.parse(`${todayBj}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 999;
  return Math.max(0, Math.round((b - a) / 86_400_000));
}

/**
 * 优先级：最新交易日 P0 / 近 20 日修正 P1 / 历史 P2。
 * 注意 P2 只靠 priority 排队，绝不设 notBeforeAt（条款 17 防「永远轮不到」）。
 */
function priorityFor(tradeDate: string, todayBj: string): number {
  const d = daysSince(tradeDate, todayBj);
  if (d <= 1) return PRIORITY.LATEST;
  if (d <= 20) return PRIORITY.RECENT_FIX;
  return PRIORITY.HISTORY;
}

interface DirtyRow { tradeDate: string; revision: number; dirtyReason: string | null }
interface GapRow { tradeDate: string; revision: number }
interface CollectLogRow { id: number; tradeDates: string; status: string }
interface QueueDepthRow { status: string; n: number }

/** 批次校验不通过：不算异常，记 warn 后跳过，靠对账补偿。 */
class HookSkipped extends Error {
  constructor(public readonly detail: string) {
    super(detail);
    this.name = "HookSkipped";
  }
}

export interface StrategyPrecomputeDeps {
  runner: SqlRunner;
  log?: PrecomputeLog;
  /** 注入北京时间「今天」，便于离线测试；生产默认 bjDateStr()。 */
  todayBj?: () => string;
  /**
   * @deprecated 已不再向后展开：快照 = buildStrategyResponse() = 全历史统计、只按最新交易日读取，
   * 任何日期的修正都只需要让「最新交易日」的 revision 前进。保留字段仅为兼容旧调用方。
   */
  dirtyLookahead?: number;
}

export interface StrategyPrecomputeApi extends StrategyPrecomputeContract {
  /** 三个采集入口共用的便利包装，避免各自拼 4 个字段。 */
  submitCollectHookFromSummary(
    summary: { collectLogId: number; latestDate: string; affectedTradeDates: string[] },
    reason: string,
  ): Promise<void>;
}

export function createStrategyPrecompute(deps: StrategyPrecomputeDeps): StrategyPrecomputeApi {
  const { runner, log = defaultLog } = deps;
  const today = deps.todayBj ?? bjDateStr;

  // ----------------------------------------------------------
  // 条款 16 + 2：采集事务提交后的轻量同步钩子
  // ----------------------------------------------------------
  async function submitStrategyBuildJobForCollect(input: CollectHookInput): Promise<void> {
    const { collectLogId, latestDate, affectedTradeDates, reason } = input;
    const historicalDates = affectedTradeDates.filter((d) => d !== latestDate);

    try {
      if (!Number.isInteger(collectLogId) || collectLogId <= 0) {
        throw new HookSkipped(`invalid collectLogId=${collectLogId}`);
      }
      if (!latestDate || !affectedTradeDates.includes(latestDate)) {
        throw new HookSkipped(`latestDate=${latestDate} 不在 affectedTradeDates 内`);
      }

      // 一个「短」事务：批次校验 → latestDate bump → 读 revision → 建一条 PENDING。
      // 全程无网络抓取、无策略计算，不会重新引入 /api/strategies 的挂起老路。
      const out = await runner.transaction(async (tx) => {
        const [batch] = await tx.query<CollectLogRow>(SQL.COLLECT_LOG_BATCH_CHECK, [collectLogId]);
        // 只认本批次 id；绝不查 MAX(id)，也不拿它的 tradeDates 外推历史日。
        if (!batch || Number(batch.id) !== collectLogId) {
          throw new HookSkipped(`CollectLog 本批次 ${collectLogId} 不存在`);
        }
        if (batch.status !== "success") {
          throw new HookSkipped(`CollectLog ${collectLogId} status=${batch.status}`);
        }
        if (!String(batch.tradeDates ?? "").includes(latestDate)) {
          throw new HookSkipped(`CollectLog ${collectLogId} 的 tradeDates 不含 ${latestDate}`);
        }

        // 历史日「不」调用本语句：跨日采集/backfill 抬高全局 MAX 不应 bump 它们。
        await tx.execute(SQL.COLLECT_BUMP_REVISION, [latestDate, collectLogId]);
        const [rev] = await tx.query<{ revision: number }>(SQL.REVISION_CHECK, [latestDate]);
        const revision = Number(rev?.revision ?? 1);
        const k = currentStrategyKey(latestDate, revision);
        const created = await tx.execute(SQL.UPSERT_JOB, [
          k.tradeDate, k.strategyVersion, k.dataRevision, k.schemaVersion,
          PRIORITY.LATEST, `collect:${reason}`,
        ]);
        return { revision, created };
      });

      log("info", "collect hook done", {
        reason, collectLogId, latestDate,
        affectedTradeDates: affectedTradeDates.length,
        revision: out.revision,
        jobCreated: out.created,
        // 历史日只审计：交由对账第②路按「有 DailyMarket 行但无当前版本 READY」判定（条款 2）。
        skippedHistoricalDates: historicalDates.length,
      });
    } catch (e) {
      if (e instanceof HookSkipped) {
        log("warn", "collect hook skipped (reconcile will compensate)", {
          reason, collectLogId, latestDate, detail: e.detail,
        });
        return;
      }
      // 失败绝不抛给采集调用方：采集本身已成功，靠 17:00/21:00 对账补偿。
      log("error", "collect hook failed (reconcile will compensate)", {
        reason, collectLogId, latestDate,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  async function submitCollectHookFromSummary(
    summary: { collectLogId: number; latestDate: string; affectedTradeDates: string[] },
    reason: string,
  ): Promise<void> {
    await submitStrategyBuildJobForCollect({
      collectLogId: summary.collectLogId,
      latestDate: summary.latestDate,
      affectedTradeDates: summary.affectedTradeDates,
      reason,
    });
  }

  // ----------------------------------------------------------
  // 标脏（修正脚本钩子）。
  //
  // 原实现（条款 18）对每个修正日期按交易日历向后展开 60 日、逐日 revision+1，再由对账为每个日期建 Job。
  // 但快照内容是 buildStrategyResponse() 的全历史统计，worker 也只按「库内最新交易日」构建、API 只读最新日：
  //   · 修正早于 60 个交易日的数据时，最新日不在展开窗口内 → 最新快照不失效，旧统计继续以 precomputed 返回；
  //   · 窗口内的每个历史日期都会生成一次完整构建（import-daily-bars 全量标脏时可达上千次），结果全部相同。
  // 现在：无论修正哪天，只让最新交易日 revision+1 并直接建一条 P0 任务（不等 17/21 点对账）。
  // ----------------------------------------------------------
  async function markStrategyDataDirty(input: DirtyMarkInput): Promise<void> {
    const unique = [...new Set(input.tradeDates.filter((d) => typeof d === "string" && d.length > 0))];
    if (unique.length === 0) return;
    try {
      const out = await runner.transaction(async (tx) => {
        const [latestRow] = await tx.query<{ tradeDate: string }>(READ_LATEST_TRADE_DATE);
        const latest = latestRow ? String(latestRow.tradeDate) : "";
        if (!latest) return null;
        await tx.execute(ENSURE_REVISION_ROWS, [[latest]]);
        await tx.execute(SQL.MARK_DIRTY_BATCH, [[latest], input.reason]);
        const [rev] = await tx.query<{ revision: number }>(SQL.REVISION_CHECK, [latest]);
        const k = currentStrategyKey(latest, Number(rev?.revision ?? 0));
        const created = await tx.execute(SQL.UPSERT_JOB, [
          k.tradeDate, k.strategyVersion, k.dataRevision, k.schemaVersion,
          PRIORITY.LATEST, `dirty:${input.reason}`,
        ]);
        return { latest, revision: k.dataRevision, created };
      });
      if (!out) {
        log("warn", "markStrategyDataDirty: DailyMarket 无交易日，跳过", { reason: input.reason });
        return;
      }
      log("info", "data marked dirty", {
        reason: input.reason, inputDates: unique.length,
        latestDate: out.latest, revision: out.revision, jobCreated: out.created,
        note: "只 bump 最新交易日并直接建 P0 任务（快照为全历史统计，不再向后展开）",
      });
    } catch (e) {
      log("error", "markStrategyDataDirty failed", {
        reason: input.reason, error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // ----------------------------------------------------------
  // 条款 1 + 5 + 13：对账两路并集
  // ----------------------------------------------------------
  async function reconcileStrategyJobs(input: ReconcileInput): Promise<void> {
    const { slot, slotKey } = input;
    if (!slotKey) return;
    if (hasRunReconcileSlot(slotKey)) {
      log("info", "reconcile slot duplicate (idempotent skip)", { slot, slotKey });
      return;
    }
    markSlotRun(slotKey);

    const todayBj = today();
    const stats = {
      dirtyBatches: 0, dirtyRows: 0, gapRows: 0, jobsCreated: 0,
    };

    try {
      // ---- 第①路：全表扫 dirty=true，分批 100/轮，循环直到不足一批（消灭 T-4 死区）----
      for (let batch = 0; batch < MAX_DIRTY_BATCHES_PER_SLOT; batch++) {
        const r = await runner.transaction(async (tx) => {
          const rows = await tx.query<DirtyRow>(SQL.RECONCILE_DIRTY_SCAN, [RECONCILE.DIRTY_BATCH]);
          if (rows.length === 0) return { processed: 0, created: 0 };
          const dates: string[] = [];
          let created = 0;
          for (const row of rows) {
            const td = String(row.tradeDate);
            const k = currentStrategyKey(td, Number(row.revision ?? 0));
            // UPSERT_JOB = DO NOTHING：对账「不覆盖」既有任务，尤其不碰 notBeforeAt（条款 17）。
            created += await tx.execute(SQL.UPSERT_JOB, [
              k.tradeDate, k.strategyVersion, k.dataRevision, k.schemaVersion,
              priorityFor(td, todayBj), `reconcile-dirty:${slot}`,
            ]);
            dates.push(td);
          }
          // 清脏与建 Job 同事务：不会出现「清了脏但没建任务」的中间态。
          await tx.execute(SQL.RECONCILE_CLEAR_DIRTY, [dates]);
          return { processed: rows.length, created };
        });
        stats.dirtyBatches += 1;
        stats.dirtyRows += r.processed;
        stats.jobsCreated += r.created;
        if (r.processed < RECONCILE.DIRTY_BATCH) break; // 最后一批
      }

      // ---- 第②路：最近 3 交易日兜底漏钩子 ----
      // SQL 内用「有 DailyMarket 行但无当前版本 READY」判定，禁止全局 MAX(CollectLog.id)。
      const gap = await runner.transaction(async (tx) => {
        const rows = await tx.query<GapRow>(SQL.RECONCILE_GAP_SCAN, [
          RECONCILE.LOOKBACK_TRADING_DAYS,
          CURRENT_STRATEGY_VERSION,
          CURRENT_SNAPSHOT_SCHEMA_VERSION,
        ]);
        let created = 0;
        for (const row of rows) {
          const td = String(row.tradeDate);
          const k = currentStrategyKey(td, Number(row.revision ?? 0));
          created += await tx.execute(SQL.UPSERT_JOB, [
            k.tradeDate, k.strategyVersion, k.dataRevision, k.schemaVersion,
            priorityFor(td, todayBj), `reconcile-gap:${slot}`,
          ]);
        }
        return { processed: rows.length, created };
      });
      stats.gapRows = gap.processed;
      stats.jobsCreated += gap.created;

      // 队列积压打点（裁决 7 可观测性）。
      const depth = await runner.query<QueueDepthRow>(SQL.QUEUE_DEPTH);
      log("info", "reconcile done", {
        slot, slotKey, ...stats,
        maxDirtyBatches: MAX_DIRTY_BATCHES_PER_SLOT,
        queueDepth: depth.map((d) => `${d.status}:${d.n}`).join(","),
      });
    } catch (e) {
      // 失败取消槽位标记，允许后续 tick 重试；对账本身幂等（DO NOTHING），不会重复建任务。
      unmarkSlotRun(slotKey);
      log("error", "reconcile failed (slot reopened for retry)", {
        slot, slotKey, error: e instanceof Error ? e.message : String(e),
      });
    }
  }

  return {
    submitStrategyBuildJobForCollect,
    submitCollectHookFromSummary,
    markStrategyDataDirty,
    reconcileStrategyJobs,
  };
}

// ------------------------------------------------------------
// 生产侧懒加载单例：不在模块加载时触碰 Prisma，便于离线测试 import。
// ------------------------------------------------------------
let defaultApi: StrategyPrecomputeApi | null = null;

export function getStrategyPrecompute(): StrategyPrecomputeApi {
  defaultApi ??= createStrategyPrecompute({ runner: prismaSqlRunner() });
  return defaultApi;
}

export function submitStrategyBuildJobForCollect(input: CollectHookInput): Promise<void> {
  return getStrategyPrecompute().submitStrategyBuildJobForCollect(input);
}

export function submitCollectHookFromSummary(
  summary: { collectLogId: number; latestDate: string; affectedTradeDates: string[] },
  reason: string,
): Promise<void> {
  return getStrategyPrecompute().submitCollectHookFromSummary(summary, reason);
}

export function markStrategyDataDirty(input: DirtyMarkInput): Promise<void> {
  return getStrategyPrecompute().markStrategyDataDirty(input);
}

export function reconcileStrategyJobs(input: ReconcileInput): Promise<void> {
  return getStrategyPrecompute().reconcileStrategyJobs(input);
}
