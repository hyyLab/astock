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
