// ============================================================
// 策略三版本与缓存键（C1 定死，C2/C3 共用同一函数，禁止两端手写拼串）。
//
// strategyVersion : 策略代码版本，人工 bump；旧行保留，新版本 READY 后才切默认读取
// dataRevision    : DataRevision.revision，采集/修正钩子 +1，对账兜底
// schemaVersion   : payload JSON 结构版本；进唯一键，stale 读取必须硬性等于 CURRENT
//
// 键前缀仍为 "strategies:"，因此 src/lib/cache.ts 的 DATA_CACHE_PREFIXES /
// clearDataCaches() 无需改动即可清掉本分支内存缓存。
// ============================================================

export const CURRENT_STRATEGY_VERSION = "s1";
export const CURRENT_SNAPSHOT_SCHEMA_VERSION = 1;

export interface StrategyKey {
  tradeDate: string;
  strategyVersion: string;
  dataRevision: number;
  schemaVersion: number;
}

/** 默认读取目标：由共享函数计算，API 与对账 cron 必须都调它。 */
export function currentStrategyKey(tradeDate: string, dataRevision: number): StrategyKey {
  return {
    tradeDate,
    strategyVersion: CURRENT_STRATEGY_VERSION,
    dataRevision,
    schemaVersion: CURRENT_SNAPSHOT_SCHEMA_VERSION,
  };
}

export function strategyCacheKey(k: StrategyKey): string {
  return `strategies:${k.tradeDate}:${k.strategyVersion}:${k.dataRevision}:${k.schemaVersion}`;
}

export function parseStrategyCacheKey(key: string): StrategyKey | null {
  const m = /^strategies:([^:]+):([^:]+):(\d+):(\d+)$/.exec(key);
  if (!m) return null;
  return {
    tradeDate: m[1],
    strategyVersion: m[2],
    dataRevision: Number(m[3]),
    schemaVersion: Number(m[4]),
  };
}

/** Snapshot / Job 的唯一键四元组（用于 upsert 的 ON CONFLICT 目标）。 */
export function strategyTuple(k: StrategyKey) {
  return {
    tradeDate: k.tradeDate,
    strategyVersion: k.strategyVersion,
    dataRevision: k.dataRevision,
    schemaVersion: k.schemaVersion,
  };
}
