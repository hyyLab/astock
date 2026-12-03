// ============================================================
// C3 一键验收（离线，不连 PG、不改数据库、不跑真机）。
//
// 覆盖裁决条款 6 / 9 / 15 / 21 / 22 + 验收⑤ + 五段回归 + 红线。
// 用法：bun scripts/dev/test-c3.ts
// ============================================================

export {};

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { mock } from "bun:test";

// 离线实测 payload 字节数需要 import strategyBuild.ts（→ db.ts 会 new
// PrismaClient）；沙盒未装 @prisma/client，用空壳拦掉。真机有真实包时无害。
const anyFn: unknown = () => ({});
const PrismaStub = new Proxy({} as Record<string, unknown>, { get: () => anyFn });
mock.module("@prisma/client", () => ({
  PrismaClient: class { constructor(_o?: unknown) { void _o; } },
  Prisma: PrismaStub,
}));

import { SQL, READ_ERROR_KIND, STRATEGY_SOURCE } from "../../src/lib/services/strategyContract";
import { CURRENT_SNAPSHOT_SCHEMA_VERSION } from "../../src/lib/services/strategyVersion";
import { READ_LATEST_TRADE_DATE } from "../../src/lib/services/strategyReadSql";
import {
  classifyReadError, mayCompute, readStrategy, parseSnapshotPayload,
  isSchemaCompatible, trimStrategyPayloadForRead, buildReadMeta,
  withReadMeta, DEFAULT_MAX_PAYLOAD_BYTES,
  type StrategyReadCachePort, type StrategyReadDeps, type StrategyReadResult,
  type ReadLogLevel,
} from "../../src/lib/services/strategyRead";
import type { SqlRunner } from "../../src/lib/services/strategySqlRunner";
import { FakeStrategyDb } from "./fake-strategy-db";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const T0 = 1_780_000_000_000;
const TD = "2026-12-03";
const REV = 6;

let pass = 0;
const failures: string[] = [];
function check(cond: boolean, msg: string) {
  if (cond) { pass++; console.log("PASS: " + msg); }
  else { failures.push(msg); console.log("FAIL: " + msg); }
}
function headline(n: number, title: string) { console.log(`\n=== ${n}. ${title} ===`); }
function read(rel: string): string { return readFileSync(resolve(ROOT, rel), "utf8"); }

interface LogLine { level: ReadLogLevel; msg: string; meta?: Record<string, unknown> }
interface CacheSpy {
  sets: Array<{ key: string; data: unknown }>;
  freshGets: string[];
  anyGets: string[];
}

function makeCache(seed?: { fresh?: Record<string, unknown>; expired?: Record<string, unknown> }) {
  const fresh = new Map<string, unknown>(Object.entries(seed?.fresh ?? {}));
  const all = new Map<string, unknown>([
    ...Object.entries(seed?.fresh ?? {}), ...Object.entries(seed?.expired ?? {}),
  ]);
  const spy: CacheSpy = { sets: [], freshGets: [], anyGets: [] };
  const port: StrategyReadCachePort = {
    getFresh<T>(k: string): T | null {
      spy.freshGets.push(k);
      return fresh.has(k) ? (fresh.get(k) as T) : null;
    },
    getAny<T>(k: string): T | null {
      spy.anyGets.push(k);
      return all.has(k) ? (all.get(k) as T) : null;
    },
    set(k: string, data: unknown): void {
      spy.sets.push({ key: k, data });
      fresh.set(k, data);
      all.set(k, data);
    },
  };
  return { port, spy };
}

const SNAP = { asOf: TD, dayCount: 300, sampleCount: 120, marker: "snapshot-rev6", bayes: { ok: true } };
const STALE = { asOf: TD, dayCount: 300, sampleCount: 120, marker: "stale-rev5", bayes: { ok: true } };
const FRESH = { asOf: TD, dayCount: 300, sampleCount: 120, marker: "fresh-computed", bayes: { ok: true } };
const OLD = { asOf: TD, dayCount: 300, sampleCount: 120, marker: "expired-cache", bayes: { ok: true } };

function baseDb(): FakeStrategyDb {
  const db = new FakeStrategyDb(T0);
  db.setMarket(TD, { dailyMarket: 1, sentiment: 1, bars: 5000 });
  db.seedRevision(TD, REV);
  return db;
}

/** 包装 runner：让指定 SQL 抛错（模拟 PG 连接失败 / 表缺失）。 */
function failingRunner(base: SqlRunner, sql: string, err: unknown): SqlRunner {
  return {
    query: async <R>(q: string, p?: readonly unknown[]): Promise<R[]> => {
      if (q === sql) throw err;
      return base.query<R>(q, p);
    },
    execute: base.execute,
    transaction: base.transaction,
  };
}

/** 包装 runner：让指定 SQL 返回自定义行（模拟 schemaVersion 污染行）。 */
function injectingRunner(base: SqlRunner, sql: string, rows: unknown[]): SqlRunner {
  return {
    query: async <R>(q: string, p?: readonly unknown[]): Promise<R[]> => {
      if (q === sql) return rows as R[];
      return base.query<R>(q, p);
    },
    execute: base.execute,
    transaction: base.transaction,
  };
}

interface Harness {
  db: FakeStrategyDb;
  result: () => StrategyReadResult | undefined;
  fallbacks: boolean[];
  logs: LogLine[];
  computeCalls: string[];
  cache: ReturnType<typeof makeCache>;
  state: { lastKey: string | null };
}

function harness(opts: {
  runner?: SqlRunner;
  cache?: ReturnType<typeof makeCache>;
  compute?: (key: string) => Promise<unknown>;
  state?: { lastKey: string | null };
  maxPayloadBytes?: number;
  trimEnabled?: boolean;
} = {}) {
  const db = baseDb();
  const cache = opts.cache ?? makeCache();
  const fallbacks: boolean[] = [];
  const logs: LogLine[] = [];
  const computeCalls: string[] = [];
  const state = opts.state ?? { lastKey: null };
  let result: StrategyReadResult | undefined;
  const deps: StrategyReadDeps = {
    runner: opts.runner ?? db.makeRunner(),
    cache: cache.port,
    compute: opts.compute ?? (async (key: string) => {
      computeCalls.push(key);
      return { ...FRESH };
    }),
    recordFallback: (isFallback: boolean) => { fallbacks.push(isFallback); },
    log: (level: ReadLogLevel, msg: string, meta?: Record<string, unknown>) => {
      logs.push({ level, msg, meta });
    },
    state,
    maxPayloadBytes: opts.maxPayloadBytes,
    trimEnabled: opts.trimEnabled,
  };
  const h: Harness = {
    db, result: () => result, fallbacks, logs, computeCalls, cache, state,
  };
  // 显式 await：每个场景只跑一次，避免隐式异步执行让打点/计数翻倍。
  const execute = async () => { result = await readStrategy(deps); return result; };
  return { ...h, execute };
}

// ------------------------------------------------------------
headline(1, "五段回归（C1 157 / payload 6 / C2a 40 / C2b 71 / C2c 75）");
{
  for (const [script, expected, label] of [
    ["scripts/dev/verify-strategy-c1.ts", "157 PASS, 0 FAIL", "C1"],
    ["scripts/dev/test-c2a-payload.ts", "6 PASS, 0 FAIL", "payload"],
    ["scripts/dev/test-c2a.ts", "40 PASS, 0 FAIL", "C2a"],
    ["scripts/dev/test-c2b.ts", "71 PASS, 0 FAIL", "C2b"],
    ["scripts/dev/test-c2c.ts", "75 PASS, 0 FAIL", "C2c"],
  ] as const) {
    const r = spawnSync("bun", [script], { cwd: ROOT, encoding: "utf8", timeout: 240_000 });
    const out = (r.stdout ?? "") + (r.stderr ?? "");
    check(r.status === 0 && out.includes(expected), `${label} 回归 exit=0 / ${expected} (exit=${r.status})`);
    if (r.status !== 0) console.log(out.split("\n").slice(-10).join("\n"));
  }
}

// ------------------------------------------------------------
headline(2, "条款 1：Snapshot READY 四元组命中 → 直接返回，绝不现算");
{
  const db = baseDb();
  db.seedSnapshot({
    tradeDate: TD, strategyVersion: "s1", dataRevision: REV,
    schemaVersion: CURRENT_SNAPSHOT_SCHEMA_VERSION, status: "READY",
    payload: JSON.stringify(SNAP), payloadBytes: Buffer.byteLength(JSON.stringify(SNAP)),
  });
  const h = harness({ runner: db.makeRunner() });
  await h.execute();
  const r = h.result()!;
  check(r.kind === "precomputed" && r.status === 200, `kind=precomputed / status=200（实际 ${r.kind}/${r.status}）`);
  check((r.payload as Record<string, unknown>)?.marker === "snapshot-rev6", "返回的是快照 payload 原文");
  check(h.computeCalls.length === 0, `未调用受控现算（computeCalls=${h.computeCalls.length}）`);
  check(r.meta?.source === STRATEGY_SOURCE.PRECOMPUTED && r.meta?.stale === false &&
    r.meta?.fallback === false, `meta.source=precomputed / stale=false / fallback=false（${JSON.stringify(r.meta)}）`);
  check(r.meta?.asOf === TD && r.meta?.dataRevision === REV &&
    r.meta?.schemaVersion === CURRENT_SNAPSHOT_SCHEMA_VERSION,
    `meta 四元组正确 (${TD}, rev=${REV}, schema=${CURRENT_SNAPSHOT_SCHEMA_VERSION})`);
  check(h.fallbacks.length === 1 && h.fallbacks[0] === false,
    `命中打点 recordFallback(false)（${JSON.stringify(h.fallbacks)}）`);
  check(h.cache.spy.sets.length === 0, "命中快照不写内存缓存（缓存只留给 freshly computed）");
  console.log(`     evidence: key=${r.key}, payloadBytes=${r.meta?.payloadBytes}`);
}

// ------------------------------------------------------------
headline(3, "条款 1+9：快照缺失走 stale；schemaVersion≠CURRENT 的 stale 绝不吐前端");
{
  const db = baseDb();
  db.seedSnapshot({
    tradeDate: TD, strategyVersion: "s1", dataRevision: REV - 1,
    schemaVersion: CURRENT_SNAPSHOT_SCHEMA_VERSION, status: "READY",
    payload: JSON.stringify(STALE),
  });
  const h = harness({ runner: db.makeRunner() });
  await h.execute();
  const r = h.result()!;
  check(r.kind === "stale" && r.status === 200, `kind=stale / status=200（实际 ${r.kind}）`);
  check((r.payload as Record<string, unknown>)?.marker === "stale-rev5", "返回上一可用 revision 的 stale 结果");
  check(h.computeCalls.length === 0, "有 stale 时不现算");
  check(r.meta?.source === STRATEGY_SOURCE.STALE && r.meta?.stale === true && r.meta?.fallback === true,
    `meta.source=stale / stale=true / fallback=true`);
  check(h.fallbacks.length === 1 && h.fallbacks[0] === true,
    `stale 打点 recordFallback(true)（${JSON.stringify(h.fallbacks)}）`);

  // 污染行：SQL 本应硬性过滤，但即使被绕过，读路径二次校验也拒绝。
  const BAD = { ...STALE, marker: "INCOMPATIBLE-SCHEMA" };
  const polluted = injectingRunner(db.makeRunner(), SQL.READ_STALE, [
    { payload: JSON.stringify(BAD), schemaVersion: 0, dataRevision: REV - 1 },
  ]);
  const h2 = harness({ runner: polluted });
  await h2.execute();
  const r2 = h2.result()!;
  check(r2.kind === "computed" && (r2.payload as Record<string, unknown>)?.marker === "fresh-computed",
    `schemaVersion=0 的 stale 被拒，落到受控现算（实际 kind=${r2.kind}）`);
  check(JSON.stringify(r2.payload).includes("INCOMPATIBLE-SCHEMA") === false,
    "结构不兼容的旧结构行没有吐给前端（条款 9）");
  check(h2.logs.some((l) => l.level === "error" && l.msg.includes("schemaVersion≠CURRENT")),
    "拒绝动作有 ERROR 日志");
  check(isSchemaCompatible({ payload: "", schemaVersion: 0 }) === false &&
    isSchemaCompatible({ payload: "", schemaVersion: CURRENT_SNAPSHOT_SCHEMA_VERSION }) === true,
    "isSchemaCompatible 纯函数硬性校验=CURRENT");
  console.log(`     evidence: staleBytes=${r.meta?.payloadBytes}, rejected=${h2.logs.filter(l=>l.level==="error").length} ERROR`);
}

// ------------------------------------------------------------
headline(4, "条款 15：stale 结果禁止写入目标 key 的内存缓存（防 rev5 污染 rev6）");
{
  const db = baseDb();
  db.seedSnapshot({
    tradeDate: TD, strategyVersion: "s1", dataRevision: REV - 1,
    schemaVersion: CURRENT_SNAPSHOT_SCHEMA_VERSION, status: "READY",
    payload: JSON.stringify(STALE),
  });
  const h = harness({ runner: db.makeRunner() });
  await h.execute();
  const key = h.result()!.key!;
  check(h.cache.spy.sets.length === 0, `第一次 stale：cache.set 调用 0 次（实际 ${h.cache.spy.sets.length}）`);
  check(h.cache.spy.freshGets.includes(key), "目标 key 确实被查过缓存（不是跳过缓存路径）");

  // 同 key 再读一次：若第一次悄悄写了缓存，这里会变成 cache-hit（污染）。
  const h2 = harness({ runner: db.makeRunner() });
  await h2.execute();
  check(h2.result()!.kind === "stale", `第二次读取仍走 stale，而非 cache-hit（实际 ${h2.result()!.kind}）`);
  check(h2.cache.spy.sets.length === 0, "第二次仍零写入，目标 key 缓存始终为空");
  check(h2.computeCalls.length === 0, "第二次也没有触发现算");

  // 源码级：READ_STALE 分支内不出现 cache.set。
  const src = read("src/lib/services/strategyRead.ts");
  const staleSection = src.slice(src.indexOf("// ③ READ_STALE"), src.indexOf("// ④ 都没有"));
  check(staleSection.includes("条款 15") && !staleSection.includes("cache.set("),
    "源码静态确认：READ_STALE 分支里没有任何 cache.set");
  check(SQL.READ_STALE.includes('"schemaVersion" = $4'),
    "C1 的 READ_STALE SQL 本身就硬性过滤 schemaVersion=$4");
  console.log(`     evidence: key=${key}, freshGets=${h.cache.spy.freshGets.length}, sets=0`);
}

// ------------------------------------------------------------
headline(5, "条款 6：PG 异常 → 503 / 旧缓存，绝不回退全量现算");
{
  const pgErrors: Array<[unknown, string]> = [
    [{ code: "P1001", message: "Can't reach database server at localhost:5432" }, "P1001 连接失败"],
    [{ code: "P1008", message: "Operations timed out after 5000ms" }, "P1008 查询超时"],
    [new Error("ECONNREFUSED 127.0.0.1:5432"), "ECONNREFUSED"],
    [new Error("connection pool timeout"), "连接池超时"],
  ];
  for (const [err, label] of pgErrors) {
    const db = baseDb();
    const runner = failingRunner(db.makeRunner(), SQL.READ_CURRENT, err);
    const h = harness({ runner });
    await h.execute();
    const r = h.result()!;
    check(r.kind === "unavailable" && r.status === 503 && r.errorKind === READ_ERROR_KIND.PG_UNAVAILABLE,
      `${label} → PG_UNAVAILABLE / 503（实际 ${r.kind}/${r.status}/${r.errorKind}）`);
    check(h.computeCalls.length === 0, `${label} → 未触发现算（computeCalls=${h.computeCalls.length}）`);
    check(h.fallbacks.length === 0, `${label} → 不计入 fallbackRate（既非 stale 也非现算）`);
    check(h.logs.some((l) => l.level === "error" && l.msg.includes("禁止回退全量现算")),
      `${label} → ERROR 日志明确禁止现算`);
  }

  // 有旧缓存（TTL 已过期）→ 200 + stale-cache，仍不现算
  const db2 = baseDb();
  const key2 = `strategies:${TD}:s1:${REV}:${CURRENT_SNAPSHOT_SCHEMA_VERSION}`;
  const cache2 = makeCache({ expired: { [key2]: OLD } });
  const runner2 = failingRunner(db2.makeRunner(), SQL.READ_CURRENT,
    { code: "P1001", message: "Can't reach database server" });
  const h2 = harness({ runner: runner2, cache: cache2 });
  await h2.execute();
  const r2 = h2.result()!;
  check(r2.kind === "stale-cache" && r2.status === 200 &&
    (r2.payload as Record<string, unknown>)?.marker === "expired-cache",
    `PG 异常 + 旧缓存 → 200 旧缓存（实际 ${r2.kind}/${r2.status}）`);
  check(r2.meta?.source === "stale-cache" && r2.meta?.stale === true &&
    r2.meta?.errorKind === READ_ERROR_KIND.PG_UNAVAILABLE,
    "旧缓存响应标注 source=stale-cache + errorKind=PG_UNAVAILABLE");
  check(h2.computeCalls.length === 0 && h2.cache.spy.sets.length === 0,
    "旧缓存路径零现算、零缓存写入");
  check(h2.cache.spy.anyGets.includes(key2), "确实走了忽略 TTL 的 getAny 旧缓存读取");

  // 表不存在 = 快照不存在（SNAPSHOT_MISS）→ 允许受控现算，不是 503
  const db3 = baseDb();
  const runner3 = failingRunner(db3.makeRunner(), SQL.READ_CURRENT,
    { code: "42P01", message: 'relation "StrategySnapshot" does not exist' });
  const h3 = harness({ runner: runner3 });
  await h3.execute();
  check(h3.result()!.kind === "computed" && h3.computeCalls.length === 1,
    "42P01 表缺失 → SNAPSHOT_MISS → 走受控现算（不误判 503）");
  console.log(`     evidence: staleCacheKey=${key2}, errorKinds=${[...new Set([READ_ERROR_KIND.PG_UNAVAILABLE, READ_ERROR_KIND.SNAPSHOT_MISS])].join(",")}`);
}

// ------------------------------------------------------------
headline(6, "异常分类纯函数：只有 SNAPSHOT_MISS 允许现算");
{
  check(classifyReadError({ code: "P1001", message: "cannot reach" }) === READ_ERROR_KIND.PG_UNAVAILABLE,
    "P1001 → PG_UNAVAILABLE");
  check(classifyReadError(new Error("P1008 Operations timed out")) === READ_ERROR_KIND.PG_UNAVAILABLE,
    "超时 → PG_UNAVAILABLE");
  check(classifyReadError({ code: "42P01", message: 'relation "StrategySnapshot" does not exist' }) === READ_ERROR_KIND.SNAPSHOT_MISS,
    "表不存在 → SNAPSHOT_MISS");
  check(classifyReadError(new Error("P3005 baseline")) === READ_ERROR_KIND.SNAPSHOT_MISS,
    "P3005 baseline → SNAPSHOT_MISS（存量库仍能受控现算）");
  check(classifyReadError(new Error("something weird")) === READ_ERROR_KIND.UNKNOWN,
    "未知错误 → UNKNOWN");
  check(!mayCompute(READ_ERROR_KIND.PG_UNAVAILABLE) && !mayCompute(READ_ERROR_KIND.UNKNOWN) &&
    mayCompute(READ_ERROR_KIND.SNAPSHOT_MISS),
    "mayCompute 只对 SNAPSHOT_MISS 放行（保守处理 UNKNOWN）");
}

// ------------------------------------------------------------
headline(7, "条款 21：fallback 打点（stale / 现算）+ 受控现算写缓存");
{
  const db = baseDb(); // 无 current、无 stale
  const h = harness({ runner: db.makeRunner() });
  await h.execute();
  const r = h.result()!;
  check(r.kind === "computed" && (r.payload as Record<string, unknown>)?.marker === "fresh-computed",
    "三级都缺失 → 受控现算");
  check(r.meta?.source === STRATEGY_SOURCE.COMPUTED_ON_DEMAND && r.meta?.fallback === true,
    "meta.source=computed-on-demand / fallback=true");
  check(h.computeCalls.length === 1 && h.fallbacks.length === 1 && h.fallbacks[0] === true,
    `现算 1 次 + recordFallback(true)（${JSON.stringify(h.fallbacks)}）`);
  check(h.cache.spy.sets.length === 1 && h.cache.spy.sets[0].key === r.key,
    "条款 15/3：只有 freshly computed 才写目标 key 缓存");

  // 再读一次：命中刚写入的缓存，不再现算、打点 false
  const h2 = harness({ runner: db.makeRunner(), cache: h.cache });
  await h2.execute();
  check(h2.result()!.kind === "cache-hit" && h2.computeCalls.length === 0,
    "第二次读取命中缓存，不再现算");
  check(h2.fallbacks.length === 1 && h2.fallbacks[0] === false,
    "缓存命中打点 recordFallback(false)");
  console.log(`     evidence: sets=${JSON.stringify(h.cache.spy.sets.map(s=>s.key))}`);
}

// ------------------------------------------------------------
headline(8, "验收⑤：meta 整体缺失不抛错，payload 字段保持完整");
{
  const parsed = parseSnapshotPayload({ payload: JSON.stringify(SNAP) });
  check(parsed !== null && parsed.marker === "snapshot-rev6", "快照 payload 无 meta 字段也能正常解析");
  check(parsed?.meta === undefined, "payload 本身确实不含 meta（整体缺失场景）");

  const meta = buildReadMeta({
    target: { tradeDate: TD, strategyVersion: "s1", dataRevision: REV, schemaVersion: 1 },
    source: STRATEGY_SOURCE.PRECOMPUTED, fallback: false, payloadBytes: 11872,
  });
  const body = withReadMeta({ kind: "precomputed", payload: { ...SNAP }, meta, key: "k", status: 200 });
  check(body.marker === "snapshot-rev6" && body.dayCount === 300 && body.bayes !== undefined,
    "响应体在附加 meta 后，原顶层业务字段一个不少");
  check((body.meta as Record<string, unknown>)?.source === STRATEGY_SOURCE.PRECOMPUTED,
    "meta 作为附加字段可读（spike 脚本与前端都可兼容）");
  const noMeta = withReadMeta({ kind: "stale-cache", payload: { ...OLD }, meta: null, key: "k", status: 200 });
  check(noMeta.meta === undefined && noMeta.marker === "expired-cache",
    "meta 为 null 时响应体也不抛错（前端 j.error/setData 路径安全）");

  const view = read("src/components/lb/StrategyView.tsx");
  check(view.includes("fetch(\"/api/strategies\")") && !/\bmeta\b/.test(view),
    "前端 StrategyView 完全不读 meta，整体缺失不会抛错");
  const spike = read("scripts/dev/spike-strategy-payload.ts");
  check(spike.includes("meta !== undefined") && spike.includes("meta?."),
    "spike 脚本对 meta 整体缺失做了兼容（裁决验收⑤）");
  check(!read("src/lib/services/strategyRead.ts").includes("payload.meta"),
    "读路径不读取 payload.meta（meta 由读路径自行组装）");
}

// ------------------------------------------------------------
headline(9, "条款 22：payload 字节实测（spike 等价离线测量）+ >1MB 字段裁剪");
{
  const { buildBayesPipeline } = await import("../../src/lib/services/strategyBuild");
  const { normalizeStrategyPayload } = await import("../../src/lib/services/strategyPayload");
  const bundle = {
    asOf: TD, dayCount: 300, sampleCount: 120,
    promotion: [{ level: "1进2", promoted: 12, n: 40 }, { level: "2进3", promoted: 7, n: 25 }, { level: "3进4", promoted: 3, n: 14 }],
    firstBoardTime: [{ bucket: "09:30-10:00", promoted: 9, n: 30 }, { bucket: "10:00-11:30", promoted: 5, n: 22 }, { bucket: "13:00-15:00", promoted: 2, n: 18 }],
    rebound: { nextLimitUp: 6, n: 28 },
    sentimentTemp: [{ bucket: "冰点", positiveDays: 3, n: 20, avgNextLimitAvg: 1.2 }, { bucket: "回暖", positiveDays: 8, n: 24, avgNextLimitAvg: 2.1 }, { bucket: "亢奋", positiveDays: 11, n: 26, avgNextLimitAvg: -0.4 }],
    sealStrength: { buckets: [{ bucket: "弱", highOpenN: 4, n: 21, avgNextClosePremiumPct: 0.5 }, { bucket: "中", highOpenN: 9, n: 27, avgNextClosePremiumPct: 1.4 }, { bucket: "强", highOpenN: 13, n: 29, avgNextClosePremiumPct: 2.8 }] },
    sectorFirstSeal: { firstSeal: { highOpenSuccesses: 10, n: 23, avgClosePremiumPct: 1.9 }, followers: { highOpenSuccesses: 5, n: 19, avgClosePremiumPct: 0.3 } },
  } as unknown as Parameters<typeof buildBayesPipeline>[0];
  const payload = { ...bundle, bayes: buildBayesPipeline(bundle) };
  const measured = normalizeStrategyPayload(payload);
  console.log(`     [offline spike] payloadBytes=${measured.bytes}, thresholdBytes=${DEFAULT_MAX_PAYLOAD_BYTES}, ratio=${(measured.bytes / DEFAULT_MAX_PAYLOAD_BYTES * 100).toFixed(3)}%`);
  check(measured.bytes > 0 && measured.bytes < DEFAULT_MAX_PAYLOAD_BYTES,
    `离线实测 ${measured.bytes} bytes < 1MB（UNDER_1MB：读路径无需裁剪/拆行）`);
  check(DEFAULT_MAX_PAYLOAD_BYTES === 1024 * 1024, "阈值取 1MB（与 spike 脚本 THRESHOLD_BYTES 一致）");

  // 超阈值时：字段裁剪只丢前端不渲染的诊断大字段，业务字段全保留
  const big = {
    ...SNAP,
    bayes: { strategies: [{ id: "x", name: "战法" }], pipelineWarnings: ["w"], jointDiagnostics: { blob: "x".repeat(5000) } },
  };
  const off = trimStrategyPayloadForRead(big, 256, false);
  check(!off.trimmed && off.dropped.length === 0, "默认关闭裁剪（实测 <1MB 时保持 payload 原样）");
  const on = trimStrategyPayloadForRead(big, 256, true);
  check(on.trimmed && on.dropped.includes("bayes.jointDiagnostics"),
    "env 开启后按条款 22 裁掉 bayes.jointDiagnostics");
  const b = (on.payload.bayes as Record<string, unknown>);
  check(b.jointDiagnostics === undefined && Array.isArray(b.strategies) && Array.isArray(b.pipelineWarnings),
    "裁剪后前端渲染的 strategies / pipelineWarnings 全部保留");
  check(on.bytes < 256, `裁剪后字节数降到阈值内（${on.bytes} < 256）`);
  const src = read("src/lib/services/strategyRead.ts");
  check(src.includes("payload 超过 1MB 阈值") && src.includes("finalize"),
    "读路径内置超阈值 ERROR 日志（finalize 统一处理三级读取结果）");
}

// ------------------------------------------------------------
headline(10, "HTTP 层：三级读取接入 + 旧 40s/504/503/cooldown/abandon 机制保留");
{
  const route = read("src/app/api/strategies/route.ts");
  for (const [needle, label] of [
    ["BUILD_TIMEOUT_MS = 40_000", "40s 硬超时"],
    ["RETRY_COOLDOWN_MS", "10s 冷却"],
    ["MAX_ABANDONED_BUILDS_PER_KEY", "abandoned cap"],
    ["function startBuild(", "共享 build 入口"],
    ["status: 504", "504 超时响应"],
    ["status: 503", "503 降级响应"],
    ["cooldownUntil", "cooldown map"],
    ["abandonedBuilds", "abandoned map"],
  ] as const) {
    check(route.includes(needle), `${label} 仍在 route.ts`);
  }
  check(route.includes("readStrategy(deps)") && route.includes("createProductionReadDeps(") &&
    route.includes("withReadMeta(result)"), "GET 编排接入 C3 三级读取核心");
  check(route.includes("x-strategies-source") && route.includes("x-strategies-payload-bytes"),
    "响应带来源与字节数头（spike / 运维可观测）");
  check(route.includes('"Cache-Control": "no-store"') && route.includes("meta?.stale"),
    "stale 结果额外禁止 HTTP 中间层缓存");
  check(!route.includes("prisma.boardHistory.findFirst") && !route.includes("collectVersion()"),
    "旧「每次全量现算」入口已移除（asOf/version 拼 key 的老路不再直接触发 build）");
  check(route.includes("PG unavailable → 503（不回退全量现算）"),
    "unavailable 分支明确不现算");
  const cacheSrc = read("src/lib/cache.ts");
  check(cacheSrc.includes("export function cacheGetAny") && cacheSrc.includes("DATA_CACHE_PREFIXES"),
    "cache.ts 只新增忽略 TTL 的旧缓存读取，清缓存前缀不变");
}

// ------------------------------------------------------------
headline(11, "红线：picks / lock / tsconfig / prisma / 凭据 / C1 契约零改动");
{
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
  check(pkg.scripts["picks:tomorrow"] === "bun scripts/tomorrow-picks.ts", "picks:tomorrow 原样未动");
  check(!!pkg.scripts["strategies:test-c3"], "新增 strategies:test-c3 验收脚本");
  const c1 = read("src/lib/services/strategyContract.ts");
  check(!c1.includes("READ_LATEST_TRADE_DATE") && !c1.includes("strategyRead"),
    "C1 契约文件零改动（C3 SQL 独立在 strategyReadSql.ts）");
  // 同时覆盖两种状态：提交前（未跟踪新文件只在 status 里）与提交后
  // （工作区干净，改动只在 3387c26..HEAD 里）。否则真机复核在干净工作区
  // 跑本脚本时，下面的「改动清单包含 C3 文件」断言会误判失败。
  const st = spawnSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" });
  const committed = spawnSync("git", ["diff", "--name-only", "3387c26", "HEAD"], { cwd: ROOT, encoding: "utf8" });
  const changed = [...new Set([
    ...(st.stdout ?? "").split("\n").filter(Boolean).map((l) => l.slice(3)),
    ...(committed.stdout ?? "").split("\n").filter(Boolean),
  ])];
  // 2026-12-03 合并 feat/strategy-optimization 后，GPT 对 picks 前端/API 的合法改动纳入白名单
  // 2026-12-03 feat/picks-worker：/picks 冷启动计算移出请求线程（进程内队列 + 协作式让出），离线演练，同前例
  const allowed = new Set(["src/app/api/picks/route.ts", "src/backtest/tomorrowPicks.ts", "src/components/lb/PicksView.tsx", "tsconfig.tsbuildinfo",
    "src/lib/picks/picksJobRunner.ts", "scripts/perf/bench-picks-coop.ts", "docs/picks-worker-2026-12-03.md"]);
  const bad = changed.filter((f) => !allowed.has(f) && /lock|tsconfig|\.env|cred|pat\b|picks|prisma\/|schema\.prisma|migration/i.test(f));
  check(bad.length === 0, `工作区无越界文件（${bad.length ? bad.join(", ") : "none"}）`);
  check(changed.includes("src/app/api/strategies/route.ts") &&
    changed.includes("src/lib/services/strategyRead.ts"),
    "改动清单包含 C3 的读路径核心与 HTTP 层");
  console.log(`     evidence: changedFiles=${changed.length}`);
}

console.log(`\n${pass} PASS, ${failures.length} FAIL`);
if (failures.length) {
  console.error("失败项：\n - " + failures.join("\n - "));
  process.exit(1);
}
console.log("C3 VERIFY OK");
