# 涨停候选研究样本口径对账

本说明对应 `scripts/analyze-limitup-picks.ts` 输出中的 `meta.eventAccounting`。该字段用于把事件全集与假设 A/B 的实际统计样本逐项对账；必须使用同一次脚本运行生成的 JSON 读取具体计数，不得把不同日期或不同版本报告的数字拼接。

## 事件全集与假设样本不是同一口径

事件全集从研究窗口起始日（含预热）到 `asOf` 日构建。假设 A/B 只使用 `signalFromDate` 至 `signalToDate` 的信号日期，并且必须有同一股票的下一交易日日线结果。因而，事件全集与假设样本的差额首先包含信号窗口之外的事件（预热日期及 `asOf` 当日）。

## 假设 A：封板事件

A 的实际入组条件是：

1. 事件分类为 `sealed`；
2. 事件日期在 signal window；
3. 当日 `LimitUp` 表存在对应 `tradeDate + stockCode` 记录；
4. 存在下一交易日行情，且 T+1 OHLC 通过 `validOhlc`。

因此，封板事件全集与 A 分组样本的差额拆为：

- `outsideSignalWindow`：预热日期和 asOf 当日事件，不是信号样本；
- `signalWindowWithoutLimitUpRow`：由日线理论涨停价/收盘价识别为封板，但没有对应 `LimitUp` 记录；这是事件源资格差异，不应误称为首封时间或量比字段缺失；
- `signalWindowWithLimitUpButNoT1Outcome`：满足封板和 LimitUp 记录条件，但没有可用 T+1 结果。

首封时间、量比和题材字段缺失不作为 A 的剔除条件：它们分别保留在“首封时间缺失”“量比缺失”或空题材类别中。输出同时记录 eligible cohort 内这些字段的缺失计数，便于审核字段质量。

## 假设 B：炸板事件

B 的实际入组条件是：

1. 事件分类为 `broken`；
2. 事件日期在 signal window；
3. 存在下一交易日行情，且 T+1 OHLC 通过 `validOhlc`。

B 不要求 `LimitUp` 表存在对应记录，因为炸板事件由 `DailyBarAll` 日线重建。事件全集与 B 样本的差额拆为：

- `outsideSignalWindow`：预热日期和 asOf 当日事件；
- `signalWindowWithoutT1Outcome`：信号窗口内没有可用 T+1 结果的事件。

B 的次日开盘缺口只用于 T+1 执行层的事后分层，绝不能回填为 T 日信号字段或用于 T 日候选排序。

## 对账要求

- `hypothesisA.signalWindowWithLimitUpAndT1Outcome` 应等于 `hypothesisA.groups` 的 n 总和，也应等于 A 的有效入组行数。
- `hypothesisB.signalWindowWithT1Outcome` 应等于 `hypothesisB.allBroken.n`，也应等于 B 的 gapGroups n 总和。
- 对账差额应由各拆分项精确相加；如不相等，停止接入并先修复研究脚本。
- 该对账只解释样本口径，不代表任何分组有因果关系或可执行收益。

## 2026-12-02 报告的实际对账结果

对应报告 `generatedAt=2026-12-02T14:51:39.013Z`：

- 假设 A：封板事件全集 18,560；信号窗口外 716；窗口内无 `LimitUp` 记录 2,658；满足封板及 `LimitUp` 条件但无 T+1 结果 1；最终合格样本 15,185。计算：18,560 − 716 − 2,658 − 1 = 15,185。
- A 合格样本字段质量：首封时间缺失 13,532；量比缺失 0；题材缺失 9,137。上述缺失均保留在合格样本中，不再扣减 15,185。
- 假设 B：炸板事件全集 8,452；信号窗口外 385；信号窗口内无 T+1 结果 0；最终合格样本 8,067。计算：8,452 − 385 = 8,067。
- B 的 `allBroken.n` 与 gap 分组 n 合计均为 8,067。

因此，原报告的 A 差额 3,375 = 716 + 2,658 + 1；B 差额 385 = 385 条信号窗口外事件。
