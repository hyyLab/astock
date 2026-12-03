// ============================================================
// 采集写入前的唯一键去重（纯函数，无 DB / 网络依赖，便于离线验收）
//
// DailyStock / LimitUp / BrokenLimit / LimitDown / BoardHistory 都有
// @@unique([tradeDate, stockCode])。createMany 只要出现一条同键行，
// 整个 $transaction 就会 P2002 回滚（2026-12-03 收盘数据缺失的直接触发点）。
// ============================================================

/** 按 (tradeDate, stockCode) 去重，保留最后一条（后写覆盖先写），保持插入顺序稳定。 */
export function dedupeByTradeDateStockCode<T extends { tradeDate: string; stockCode: string }>(rows: T[]): T[] {
  const map = new Map<string, T>();
  for (const r of rows) map.set(`${r.tradeDate}:${r.stockCode}`, r);
  return [...map.values()];
}

/** 统计重复键组数（验收脚本与自测共用口径）。 */
export function countDuplicateKeys<T extends { tradeDate: string; stockCode: string }>(rows: T[]): number {
  const seen = new Set<string>();
  let duplicates = 0;
  for (const r of rows) {
    const k = `${r.tradeDate}:${r.stockCode}`;
    if (seen.has(k)) duplicates++;
    else seen.add(k);
  }
  return duplicates;
}
