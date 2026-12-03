// ============================================================
// C3 读路径专用 SQL。
//
// 刻意不放进 strategyContract.ts：C1 契约已定死且真机复核通过，本段不改它。
// 三级读取的 READ_CURRENT / READ_STALE / REVISION_CHECK 全部直接复用 C1 的
// SQL 常量（见 strategyRead.ts），这里只补「读目标日期」一条只读语句。
// ============================================================

/**
 * 读目标交易日：取 DailyMarket 最新日期（与 C2a 硬门禁、C2b 对账同一日历口径）。
 * 查不到行时调用方退化成空串（沿用旧 route 的 `latest?.tradeDate ?? ""` 行为），
 * 不因此抛错；表不存在由 classifyReadError 归为 SNAPSHOT_MISS 后走受控现算。
 */
export const READ_LATEST_TRADE_DATE = `
SELECT "tradeDate" FROM "DailyMarket"
ORDER BY "tradeDate" DESC
LIMIT 1`;

/**
 * 三级读取②b：同日 stale 也没有时，取「更早交易日」最近一份结构兼容的 READY。
 *
 * 场景：采集刚写入新交易日、worker 还没算完（或 worker 进程没起）。原先此时同日无任何快照，
 * 读路径直接进受控现算——正是预计算要消灭的 40s 老路。快照是全历史统计，前一交易日的结果
 * 只是少一天数据，按 stale 标注返回即可；同样硬性过滤 schemaVersion，且绝不写缓存。
 * 参数：$1 = 目标 tradeDate，$2 = CURRENT schemaVersion，$3 = CURRENT strategyVersion。
 */
export const READ_STALE_PREVIOUS_DATE = `
SELECT "payload", "buildMs", "payloadBytes", "builtAt", "dataRevision", "strategyVersion", "schemaVersion", "tradeDate"
FROM "StrategySnapshot"
WHERE "tradeDate" < $1 AND "schemaVersion" = $2 AND status = 'READY'
ORDER BY "tradeDate" DESC, ("strategyVersion" = $3) DESC, "dataRevision" DESC, "builtAt" DESC
LIMIT 1`;
