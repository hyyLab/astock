// ============================================================
// C3：/api/strategies 读路径核心（与 HTTP 层解耦，便于离线注入验收）。
//
// 裁决条款：
//   读顺序  Snapshot READY(四元组命中) → stale(同 key 上一可用 revision，
//           schemaVersion 硬性 = CURRENT) → 受控现算。
//   9       stale 必须硬性过滤 schemaVersion=CURRENT，结构不兼容旧行绝不吐前端。
//           这里在 SQL 之外再做一次「二次校验」，防 SQL 被绕过/污染行。
//   15      stale 结果「禁止」写入目标 key 的内存缓存，防 revision=5 的 stale
//           污染 revision=6 的 key。只有 freshly computed 才 cache.set。
//   6       PG 连接失败/查询超时 → PG_UNAVAILABLE → 503 或旧缓存，绝不现算
//           （DB 挂时现算会继续打 DB，回到 40s 挂死老路）。
//           只有「快照不存在」(SNAPSHOT_MISS：表缺/查询 0 行) 才 stale→现算。
//   21      每次 fallback（stale 或现算）recordFallback(true)；命中打 false。
//   22      单份 payload > 1MB → 字段裁剪（见文末 spike 实测与 trim 分支）。
//   验收⑤  meta 是纯附加字段：读路径不读取载荷自带的 meta，前端整体缺失也不抛错。
//
// 本模块顶层不 import PrismaClient（生产 runner 在工厂里动态加载），
// 因此离线验收可直接 import，无需 mock 数据库驱动。
// ============================================================

import {
  READ_ERROR_KIND, SQL, STRATEGY_SOURCE,
  type ReadErrorKind, type StrategySource,
} from "@/lib/services/strategyContract";
import {
  CURRENT_SNAPSHOT_SCHEMA_VERSION, CURRENT_STRATEGY_VERSION,
  currentStrategyKey, strategyCacheKey, type StrategyKey,
} from "@/lib/services/strategyVersion";
import { READ_LATEST_TRADE_DATE, READ_STALE_PREVIOUS_DATE } from "@/lib/services/strategyReadSql";
import type { SqlRunner } from "@/lib/services/strategySqlRunner";
import { cacheGetAny, cacheGetTtl, cacheSet } from "@/lib/cache";
import { recordFallback } from "@/lib/services/strategyObservability";

/** 与旧 route 的 CACHE_TTL_MS 一致（5min），只约束「成功结果」的新鲜度。 */
export const READ_CACHE_TTL_MS = 5 * 60_000;
/** 条款 22 阈值：1MB。以 spike 实测为准（见 docs/strategies-precompute-c3.md）。 */
export const DEFAULT_MAX_PAYLOAD_BYTES = 1024 * 1024;

export type ReadSource = StrategySource | "cache-hit" | "stale-cache";
export type ReadKind =
  | "precomputed" | "cache-hit" | "stale" | "computed" | "stale-cache" | "unavailable";

export interface StrategyReadMeta {
  asOf: string;
  dataRevision: number;
  strategyVersion: string;
  schemaVersion: number;
  source: ReadSource;
  stale: boolean;
  payloadBytes: number;
  builtAt?: string;
  fallback: boolean;
  trimmed?: boolean;
  errorKind?: ReadErrorKind;
  /** stale 来自更早交易日时，标出快照实际所属的交易日（asOf 仍是目标日）。 */
  staleFromTradeDate?: string;
}

export interface StrategyReadResult {
  kind: ReadKind;
  payload: Record<string, unknown> | null;
  meta: StrategyReadMeta | null;
  key: string | null;
  status: 200 | 503;
  error?: string;
  errorKind?: ReadErrorKind;
}

export type ReadLogLevel = "info" | "warn" | "error";
export type ReadLog = (level: ReadLogLevel, msg: string, meta?: Record<string, unknown>) => void;

const defaultLog: ReadLog = (level, msg, meta) => {
  const line = `[strategies-read] ${msg}`;
  if (level === "error") console.error(line, meta ?? {});
  else if (level === "warn") console.warn(line, meta ?? {});
  else console.info(line, meta ?? {});
};

export interface StrategyReadCachePort {
  getFresh<T>(key: string): T | null;
  /** 忽略 TTL 的旧缓存（PG 不可用时降级用）。 */
  getAny<T>(key: string): T | null;
  set(key: string, data: unknown): void;
}

export interface StrategyReadDeps {
  runner: SqlRunner;
  cache: StrategyReadCachePort;
  /** 受控现算：HTTP 层包装成既有 40s / cooldown / abandon 机制。 */
  compute: (key: string) => Promise<unknown>;
  recordFallback: (isFallback: boolean) => void;
  log?: ReadLog;
  /** 跨请求记住最后一次成功解析的 key，供 PG 异常时取旧缓存。 */
  state?: { lastKey: string | null };
  maxPayloadBytes?: number;
  trimEnabled?: boolean;
}

// ------------------------------------------------------------
// 条款 6：读异常分类（纯函数，可离线单测）
// ------------------------------------------------------------

const PG_UNAVAILABLE_RE = new RegExp(
  [
    "P1000", "P1001", "P1002", "P1003", "P1008", "P1017", "P2024",
    "ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN",
    "57P01", "53300", "08006", "08001",
    "timed out", "timeout", "socket", "connection", "connect",
    "Can't reach database", "server is unavailable", "too many clients",
    "connection pool", "database is locked",
  ].join("|"),
  "i",
);

/** 表/列不存在 = 「快照不存在」，不是 PG 挂；允许降级到受控现算。 */
const SNAPSHOT_MISS_RE = new RegExp(
  ["42P01", "P2021", "P2010", "relation .*does not exist", "table .*does not exist",
    "column .*does not exist", "_prisma_migrations", "P3005"].join("|"),
  "i",
);

export function classifyReadError(e: unknown): ReadErrorKind {
  const msg = e instanceof Error ? e.message : String(e);
  const code = typeof e === "object" && e !== null && "code" in e
    ? String((e as { code: unknown }).code) : "";
  const text = `${code} ${msg}`;
  if (PG_UNAVAILABLE_RE.test(text)) return READ_ERROR_KIND.PG_UNAVAILABLE;
  if (SNAPSHOT_MISS_RE.test(text)) return READ_ERROR_KIND.SNAPSHOT_MISS;
  return READ_ERROR_KIND.UNKNOWN;
}

/** 只有 SNAPSHOT_MISS 允许进入现算；UNKNOWN 一律按 PG 不可用保守处理。 */
export function mayCompute(kind: ReadErrorKind): boolean {
  return kind === READ_ERROR_KIND.SNAPSHOT_MISS;
}

class ReadPayloadError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "ReadPayloadError";
  }
}

// ------------------------------------------------------------
// 纯工具：payload 解析 / meta 组装 / 1MB 裁剪
// ------------------------------------------------------------

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** JSONB 经 raw driver 可能返回字符串或已解析对象，两种都兼容。 */
export function parseSnapshotPayload(row: { payload: unknown }): Record<string, unknown> | null {
  let v: unknown = row?.payload;
  if (typeof v === "string") {
    try { v = JSON.parse(v); } catch { return null; }
  }
  return isRecord(v) ? v : null;
}

interface SnapshotRow {
  payload: unknown;
  tradeDate?: string;
  dataRevision?: number;
  strategyVersion?: string;
  schemaVersion?: number;
  payloadBytes?: number;
  builtAt?: string | number | Date;
}

/**
 * 条款 9 二次校验：即使 SQL 的 `schemaVersion = $4` 被绕过，也绝不把
 * 结构不兼容的旧结构行吐给前端。
 */
export function isSchemaCompatible(row: SnapshotRow): boolean {
  return Number(row?.schemaVersion) === CURRENT_SNAPSHOT_SCHEMA_VERSION;
}

export interface TrimResult {
  payload: Record<string, unknown>;
  bytes: number;
  trimmed: boolean;
  dropped: string[];
}

/**
 * 条款 22：> 1MB 时的字段裁剪。默认关闭（spike 实测远低于阈值，见交付文档），
 * 由 env STRATEGY_READ_TRIM=1 打开；只丢「前端不渲染」的诊断大字段
 * （StrategyView.tsx 只用 bayes.strategies/optimization/scheduler/pipelineWarnings/
 * warnings/fdr/regimes/vpNonPositiveRegimes，不读 jointDiagnostics）。
 * 裁完仍超阈值则原样返回，由调用方打 ERROR 日志（提示按 strategy_key 拆行）。
 */
export function trimStrategyPayloadForRead(
  payload: Record<string, unknown>, maxBytes: number, enabled: boolean,
): TrimResult {
  const original = JSON.stringify(payload);
  const bytes0 = Buffer.byteLength(original, "utf8");
  if (bytes0 <= maxBytes || !enabled) {
    return { payload, bytes: bytes0, trimmed: false, dropped: [] };
  }
  const out: Record<string, unknown> = { ...payload };
  const dropped: string[] = [];
  const bayes = out.bayes;
  if (isRecord(bayes) && Object.prototype.hasOwnProperty.call(bayes, "jointDiagnostics")) {
    const nextBayes = { ...bayes };
    delete nextBayes.jointDiagnostics;
    out.bayes = nextBayes;
    dropped.push("bayes.jointDiagnostics");
  }
  const bytes1 = Buffer.byteLength(JSON.stringify(out), "utf8");
  if (bytes1 <= maxBytes) return { payload: out, bytes: bytes1, trimmed: true, dropped };
  return { payload, bytes: bytes0, trimmed: false, dropped: [] };
}

export interface BuildMetaInput {
  target: StrategyKey;
  source: ReadSource;
  fallback: boolean;
  payloadBytes: number;
  builtAt?: string;
  trimmed?: boolean;
  errorKind?: ReadErrorKind;
}

/** meta 是纯附加：不读取载荷自带的 meta 字段，整体缺失也不会抛错（验收⑤）。 */
export function buildReadMeta(input: BuildMetaInput): StrategyReadMeta {
  return {
    asOf: input.target.tradeDate,
    dataRevision: input.target.dataRevision,
    strategyVersion: input.target.strategyVersion,
    schemaVersion: input.target.schemaVersion,
    source: input.source,
    stale: input.source === STRATEGY_SOURCE.STALE || input.source === "stale-cache",
    payloadBytes: input.payloadBytes,
    ...(input.builtAt ? { builtAt: input.builtAt } : {}),
    fallback: input.fallback,
    ...(input.trimmed ? { trimmed: true } : {}),
    ...(input.errorKind ? { errorKind: input.errorKind } : {}),
  };
}

// ------------------------------------------------------------
// 三级读取主流程
// ------------------------------------------------------------

function ok(
  kind: ReadKind, payload: Record<string, unknown>, meta: StrategyReadMeta, key: string,
): StrategyReadResult {
  return { kind, payload, meta, key, status: 200 };
}

function unavailable(key: string | null, error: string, errorKind: ReadErrorKind): StrategyReadResult {
  return { kind: "unavailable", payload: null, meta: null, key, status: 503, error, errorKind };
}

interface FinalizeCtx {
  deps: StrategyReadDeps;
  log: ReadLog;
  target: StrategyKey;
  key: string;
  maxBytes: number;
  trimEnabled: boolean;
}

function finalize(
  ctx: FinalizeCtx, kind: ReadKind, payload: Record<string, unknown>,
  source: ReadSource, fallback: boolean, builtAt?: string,
): StrategyReadResult {
  const trim = trimStrategyPayloadForRead(payload, ctx.maxBytes, ctx.trimEnabled);
  if (trim.bytes > ctx.maxBytes) {
    ctx.log("error", "payload 超过 1MB 阈值（条款 22：需字段裁剪或按 strategy_key 拆行）", {
      key: ctx.key, bytes: trim.bytes, maxBytes: ctx.maxBytes, trimmed: trim.trimmed,
    });
  }
  if (trim.dropped.length) {
    ctx.log("warn", "payload 已按条款 22 裁剪", { key: ctx.key, dropped: trim.dropped, bytes: trim.bytes });
  }
  const meta = buildReadMeta({
    target: ctx.target, source, fallback, payloadBytes: trim.bytes,
    builtAt, trimmed: trim.trimmed || undefined,
  });
  return ok(kind, trim.payload, meta, ctx.key);
}

/** PG_UNAVAILABLE / UNKNOWN：旧缓存或 503，绝不现算（条款 6）。 */
function degrade(
  ctx: FinalizeCtx, e: unknown, errorKind: ReadErrorKind, key: string | null,
  state: { lastKey: string | null },
): StrategyReadResult {
  const msg = e instanceof Error ? e.message : String(e);
  ctx.log("error", "read DB error → 禁止回退全量现算", { key, errorKind, error: msg });
  const cacheKey = key ?? state.lastKey;
  const old = cacheKey ? ctx.deps.cache.getAny<Record<string, unknown>>(cacheKey) : null;
  if (old && isRecord(old) && cacheKey) {
    const target = ctx.target;
    const meta = buildReadMeta({
      target, source: "stale-cache", fallback: false,
      payloadBytes: Buffer.byteLength(JSON.stringify(old), "utf8"), errorKind,
    });
    ctx.log("warn", "serving expired in-memory cache (no DB compute)", { key: cacheKey, errorKind });
    return ok("stale-cache", old, meta, cacheKey);
  }
  return unavailable(cacheKey, `策略快照数据源不可用（${errorKind}）：${msg}`, errorKind);
}

export async function readStrategy(deps: StrategyReadDeps): Promise<StrategyReadResult> {
  const log = deps.log ?? defaultLog;
  const state = deps.state ?? { lastKey: null };
  const maxBytes = deps.maxPayloadBytes ?? DEFAULT_MAX_PAYLOAD_BYTES;
  const trimEnabled = deps.trimEnabled ?? false;
  // 无任何交易日数据时也要能组装 meta（沿用旧 route 的 asOf="" 行为）。
  let target: StrategyKey = currentStrategyKey("", 0);
  let key: string | null = null;
  // 现算阶段失败（40s 超时等）直接抛给 HTTP 层按 504/500 处理，绝不 retry、
  // 也绝不降级成 503；条款 6 的异常分类只约束「DB 查询阶段」。
  let inCompute = false;

  try {
    const latestRows = await deps.runner.query<{ tradeDate: string }>(READ_LATEST_TRADE_DATE);
    const asOf = String(latestRows[0]?.tradeDate ?? "");
    const revRows = await deps.runner.query<{ revision: number }>(SQL.REVISION_CHECK, [asOf]);
    const revision = Number(revRows[0]?.revision ?? 0);
    target = currentStrategyKey(asOf, revision);
    key = strategyCacheKey(target);
    state.lastKey = key;
    const ctx: FinalizeCtx = { deps, log, target, key, maxBytes, trimEnabled };

    // ① 目标 key 的内存缓存（只可能是 freshly computed / 正确 revision 的结果）
    const cached = deps.cache.getFresh<Record<string, unknown>>(key);
    if (cached && isRecord(cached)) {
      deps.recordFallback(false);
      log("info", "read cache hit", { key });
      return finalize(ctx, "cache-hit", cached, "cache-hit", false);
    }

    const params = [asOf, CURRENT_STRATEGY_VERSION, revision, CURRENT_SNAPSHOT_SCHEMA_VERSION];

    // ② READ_CURRENT：四元组命中 + READY → 直接返回，不现算
    const current = await deps.runner.query<SnapshotRow>(SQL.READ_CURRENT, params);
    if (current.length > 0) {
      const row = current[0];
      if (!isSchemaCompatible(row)) {
        throw new ReadPayloadError("READ_CURRENT 返回 schemaVersion≠CURRENT 的污染行");
      }
      const payload = parseSnapshotPayload(row);
      if (!payload) throw new ReadPayloadError("READ_CURRENT payload 无法解析为对象");
      deps.recordFallback(false);
      log("info", "snapshot READY hit", { key, payloadBytes: row.payloadBytes });
      return finalize(ctx, "precomputed", payload, STRATEGY_SOURCE.PRECOMPUTED, false,
        row.builtAt === undefined ? undefined : String(row.builtAt));
    }

    // ③ READ_STALE：SQL 已硬性 schemaVersion=CURRENT，这里再二次校验（条款 9）
    const staleRows = await deps.runner.query<SnapshotRow>(SQL.READ_STALE, params);
    if (staleRows.length > 0) {
      const row = staleRows[0];
      if (!isSchemaCompatible(row)) {
        log("error", "stale 行 schemaVersion≠CURRENT，拒绝吐给前端（条款 9）", {
          key, got: row.schemaVersion, expected: CURRENT_SNAPSHOT_SCHEMA_VERSION,
        });
        // 落到 ④ 受控现算，绝不返回该行
      } else {
        const payload = parseSnapshotPayload(row);
        if (payload) {
          deps.recordFallback(true); // 条款 21：每次 fallback 打点
          log("warn", "serving stale snapshot (never cached)", { key, dataRevision: row.dataRevision });
          // 条款 15：stale 结果绝不 cache.set，防 revision=5 污染 revision=6 的目标 key。
          return finalize(ctx, "stale", payload, STRATEGY_SOURCE.STALE, true,
            row.builtAt === undefined ? undefined : String(row.builtAt));
        }
        log("error", "stale payload 无法解析，按快照不存在处理", { key });
      }
    }

    // ③b 同日没有任何兼容快照 → 取更早交易日最近一份（新交易日 worker 未算完时不回到现算老路）。
    //     与③同纪律：schemaVersion 二次校验，结果按 stale 标注，绝不写目标 key 缓存。
    const prevRows = await deps.runner.query<SnapshotRow>(READ_STALE_PREVIOUS_DATE, [
      asOf, CURRENT_SNAPSHOT_SCHEMA_VERSION, CURRENT_STRATEGY_VERSION,
    ]);
    if (prevRows.length > 0 && isSchemaCompatible(prevRows[0])) {
      const row = prevRows[0];
      const payload = parseSnapshotPayload(row);
      if (payload) {
        deps.recordFallback(true);
        log("warn", "serving previous-date stale snapshot (never cached)", {
          key, staleFromTradeDate: row.tradeDate, dataRevision: row.dataRevision,
        });
        const res = finalize(ctx, "stale", payload, STRATEGY_SOURCE.STALE, true,
          row.builtAt === undefined ? undefined : String(row.builtAt));
        if (res.meta && row.tradeDate) res.meta.staleFromTradeDate = String(row.tradeDate);
        return res;
      }
    }

    // ④ 都没有 → 受控现算（HTTP 层仍由 40s/cooldown/abandon 机制约束）
    inCompute = true;
    const computed = await deps.compute(key);
    inCompute = false;
    if (!isRecord(computed)) throw new ReadPayloadError("受控现算结果不是对象");
    deps.recordFallback(true);
    // 条款 15：只有 freshly computed 才允许写目标 key 的内存缓存。
    deps.cache.set(key, computed);
    log("info", "controlled compute done (fresh result cached)", { key });
    return finalize(ctx, "computed", computed, STRATEGY_SOURCE.COMPUTED_ON_DEMAND, true);
  } catch (e) {
    if (inCompute) throw e; // 受控现算失败 → HTTP 层 504/500，不再降级、不再重试
    const errorKind = classifyReadError(e);
    const ctx: FinalizeCtx = {
      deps, log, target, key: key ?? state.lastKey ?? "strategies:unknown",
      maxBytes, trimEnabled,
    };

    if (mayCompute(errorKind)) {
      // 「快照不存在」（表未落库 / 42P01）→ 允许 stale→受控现算，但绝不无限递归。
      log("warn", "snapshot storage missing → controlled compute", { key, errorKind });
      const computeKey = key ?? state.lastKey ?? strategyCacheKey(currentStrategyKey("", 0));
      try {
        inCompute = true;
        const computed = await deps.compute(computeKey);
        inCompute = false;
        if (!isRecord(computed)) throw new ReadPayloadError("受控现算结果不是对象");
        deps.recordFallback(true);
        deps.cache.set(computeKey, computed);
        return finalize({ ...ctx, key: computeKey }, "computed", computed,
          STRATEGY_SOURCE.COMPUTED_ON_DEMAND, true);
      } catch (inner) {
        inCompute = false;
        // 现算本身失败：不再重试、不降级为 503，交 HTTP 层按 504/500 处理。
        throw inner;
      }
    }

    return degrade(ctx, e, errorKind, key, state);
  }
}

// ------------------------------------------------------------
// 生产依赖工厂（只在 HTTP 层调用；动态 import 保证本模块可离线测试）
// ------------------------------------------------------------

const productionState: { lastKey: string | null } = { lastKey: null };

export async function createProductionReadDeps(
  compute: (key: string) => Promise<unknown>,
): Promise<StrategyReadDeps> {
  const { prismaSqlRunner } = await import("@/lib/services/strategySqlRunner");
  return {
    runner: prismaSqlRunner(),
    cache: {
      getFresh: <T>(k: string) => cacheGetTtl<T>(k, READ_CACHE_TTL_MS),
      getAny: <T>(k: string) => cacheGetAny<T>(k),
      set: (k: string, data: unknown) => cacheSet(k, data),
    },
    compute,
    recordFallback,
    state: productionState,
    maxPayloadBytes: DEFAULT_MAX_PAYLOAD_BYTES,
    trimEnabled: process.env.STRATEGY_READ_TRIM === "1",
  };
}

/** 把 meta 作为「附加字段」合并进响应体；payload 本身缺 meta 也不抛错（验收⑤）。 */
export function withReadMeta(result: StrategyReadResult): Record<string, unknown> {
  if (!result.payload) return {};
  return { ...result.payload, ...(result.meta ? { meta: result.meta } : {}) };
}
