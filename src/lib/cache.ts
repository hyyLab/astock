// ============================================================
// 本地内存缓存（对应方案第二十步 Redis 环节的第一版实现）
// 键名风格与方案中的 Redis key 保持一致，后续可平滑切换：
//   review:today:market / review:today:limit_up / ...
// Vue->FastAPI->Redis 的链路对应为 Client->API Route->本缓存->SQLite
// ============================================================

interface CacheEntry {
  ts: number;
  data: unknown;
}

// HMR 防丢：dev 下路由模块重建会换模块实例，store 挂 globalThis 才不会把已算好的结果弄丢（与 picksJobRunner 的 jobStore 同一先例）。
const g = globalThis as typeof globalThis & { __lbCache?: Map<string, CacheEntry> };
const store = g.__lbCache ?? (g.__lbCache = new Map<string, CacheEntry>());
const DEFAULT_TTL_MS = 60_000;

export function cacheGet<T>(key: string): T | null {
  const hit = store.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > DEFAULT_TTL_MS) {
    store.delete(key);
    return null;
  }
  return hit.data as T;
}

export function cacheSet(key: string, data: unknown): void {
  store.set(key, { ts: Date.now(), data });
}

/**
 * 按自定义 TTL 只读缓存（不回源）。命中返回数据，未命中/过期返回 null。
 * 与 cachedTtl 的区别：绝不缓存 pending Promise，调用方可以自己决定何时写入成功结果。
 * 仅适用于结果不为 null 的缓存项（策略接口返回的恒为对象）。
 */
export function cacheGetTtl<T>(key: string, ttlMs: number): T | null {
  const hit = store.get(key);
  if (hit && Date.now() - hit.ts <= ttlMs) return hit.data as T;
  return null;
}

/**
 * C3 条款 4：PG 不可用时的「旧缓存」降级读取 —— 忽略 TTL，取该 key 最后一次
 * 写入的成功结果。绝不回源、绝不触发现算（DB 挂时现算会继续打 DB）。
 * 只有 freshly computed 的结果会写进缓存（见 strategyRead.ts），因此旧缓存
 * 内容与目标 key 的 revision 一致，不会像 stale 快照那样污染目标 key。
 */
export function cacheGetAny<T>(key: string): T | null {
  const hit = store.get(key);
  return hit ? (hit.data as T) : null;
}

/** 读缓存或回源计算后写缓存（默认 TTL 60s） */
export async function cached<T>(key: string, loader: () => Promise<T>): Promise<T> {
  const hit = cacheGet<T>(key);
  if (hit !== null) return hit;
  const data = await loader();
  cacheSet(key, data);
  return data;
}

/** 带自定义 TTL 的读缓存（资讯类数据用，如新闻 2 分钟） */
export async function cachedTtl<T>(key: string, ttlMs: number, loader: () => Promise<T>): Promise<T> {
  const hit = store.get(key);
  if (hit && Date.now() - hit.ts <= ttlMs) return hit.data as T;
  const data = await loader();
  store.set(key, { ts: Date.now(), data });
  return data;
}

export function cacheClearPrefix(prefix: string): void {
  for (const k of store.keys()) if (k.startsWith(prefix)) store.delete(k);
}

/**
 * Every cache prefix whose content derives from collected market data. Both collection entry points
 * (scheduler + /api/admin/collect) clear all of them, so a manual collection no longer leaves
 * anomaly / volume-hold / strategies / briefing results stale until their TTL runs out.
 */
export const DATA_CACHE_PREFIXES = ["review:", "stock:", "news:", "anomaly:", "volume-hold:", "intraday:", "strategies:", "briefing:", "picks:"] as const;

export function clearDataCaches(): void {
  for (const p of DATA_CACHE_PREFIXES) cacheClearPrefix(p);
}
