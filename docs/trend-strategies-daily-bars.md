# 全市场 A 股日线采集

默认区间 2021-11-29 至 2026-11-27：bun run collect:daily-bars。
小样本 smoke run：bun scripts/collect-daily-bars.ts --start 2026-10-01 --end 2026-10-31 --limit-stocks 3 --out-dir data/daily-bars-smoke。

输出 data/daily-bars/daily-bars.csv（tradeDate,stockCode,open,high,low,close,volume,amount）、stock-universe.csv、progress.json、collection-report.md、proxy-vs-real-sample-50.csv。默认请求间隔 250ms，可设 --gap-ms 200..300；失败最多重试3次。失败/空数据代码不会 checkpoint；成功写入后保存完成代码和 CSV 字节偏移，重启截断未提交尾部。更改日期区间应使用新输出目录。

主源：东方财富 push2his 日K，klt=101，fqt=1 前复权；f51..f57 对应日期、开、收、高、低、量、额。成交量单位手，成交额单位元。备用腾讯 fqkline：param=symbol,day,start,end,count,qfq；常见返回行只有日期/开/收/高/低/量，成交额字段不稳定，故本实现选择东财为主源。

前复权价适合趋势特征，不是历史真实成交价。T+1真实成交回测应另用不复权价格或严格还原公司行为，不能把前复权 open 直接当成交价。当前 clist 是当前证券池：名称带退市/摘牌的证券保留并标记，但已从当前列表移除的历史退市证券无法由该接口恢复，需额外历史证券主数据。停牌日缺失不前向填充。

导入前应用 prisma/migrations/202611290001_daily_bar_all/migration.sql，再执行 bun run import:daily-bars。导入以 (tradeDate,stockCode) 为主键并 ON CONFLICT DO UPDATE，可重复运行。
