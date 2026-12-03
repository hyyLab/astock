# 自动化推送方案说明（9:26 晨报 + 15:10 收盘预案）

> V2.1 第 2 步 · 分支 `feat/auto-push`，基线 main `4b6bf6f`。
> 目标：不用人盯盘，交易日两个时点自动把「开盘价判定」与「持仓明日预案」推到 Telegram。
> **本文件是方案说明；代码实现见 `scripts/auto-push/` 与 `scripts/register-auto-push-tasks.ps1`。**

## 1. 总体设计

```text
[交易日收盘后 15:20] 现有 picks:tomorrow → data/tomorrow-picks/<asOf>.json（候选快照，已 gitignore）
                                    │
   [次日 09:26] 计划任务 ──► bun run auto:push -- --job morning
                               ├─ 交易日历/时点闸门（周末·节假日·时间窗，非交易日不推）
                               ├─ 读候选快照 eventCandidates（约 20 只）+ 趋势候选追涨计划
                               ├─ 东财批量行情拉「今开 f17」→ evaluateC2Open(plan, open1)
                               ├─ SentimentDaily 最新一行（大盘情绪）
                               └─ 组装晨报 → Telegram Bot API → logs/*.jsonl

   [当日 15:10] 计划任务 ──► bun run auto:push -- --job close
                               ├─ 同样的日历/时点闸门
                               ├─ 读 data/holdings.json（老大手工维护）
                               ├─ 东财批量行情（OHLC/昨收）+ 日 K 算 ATR14
                               ├─ buildC3Plan（现成 C3 四分支）→ 明日预案关键价位
                               ├─ SentimentDaily 最新一行
                               └─ 组装收盘预案 → Telegram Bot API → logs/*.jsonl
```

纯函数（报告生成、判定、日历、排版）与 I/O（fetch / DB / fs）分离，全部依赖注入，
因此 `scripts/dev/test-auto-push.ts` 能完全离线跑，不连真实 PG、不连 Telegram、不连行情源。

## 2. 数据源选型

| 用途 | 选择 | 理由 |
|---|---|---|
| 实时/收盘行情 | **东方财富 push2 批量接口** `https://push2.eastmoney.com/api/qt/ulist.np/get`（字段 f12 代码 / f14 名称 / f2 最新或收盘 / f15 高 / f16 低 / f17 今开 / f18 昨收 / f3 涨跌幅） | 无需鉴权、一次批量可拿 20 只、9:25 后 f17 即为集合竞价开盘价、15:10 后 f2 为收盘价；雪球接口需要 cookie/token 且频控更严，故选东财。 |
| ATR14（收盘预案用） | **东财 push2his 日 K** `https://push2his.eastmoney.com/api/qt/stock/kline/get?klt=101&lmt=20`，再用现成 `calculateWilderAtr14()` 计算 | 不依赖 DB；DB 挂掉时预案仍可生成。 |
| 涨跌停价 | 现成 `@/lib/market/rules` 的 `limitPctOf()` + `limitPriceOf(prevClose, rate, 1)`（整数分口径，main 评审修复已校准） | 不用自己按浮点算，避免 1 分误差。 |
| 候选清单 | **picks:tomorrow 的落盘快照** `data/tomorrow-picks/<asOf>.json`（`eventCandidates` + `picks`） | 与选股页同源；9:26 不重跑 300 天全市场计算（十几秒 + DB 依赖）。 |
| 大盘情绪 | DB `SentimentDaily` 最新一行（`sentimentStage / sentimentTemperature / limitUpCount / brokenRate / highestBoard`） | 复用现有表；读取失败明示「情绪不可用」，不静默省略。 |

报告页脚固定注明数据源与快照日期，便于人工核对。

## 3. TG 通道选型：**独立脚本调 Bot API**（推荐）

仓库内没有任何 telegram 运行时模块；`Coopanion` 是仓库外 `F:\pet\Coopanion\...` 的 IDE/插件侧通道，
CLI 进程无法稳定调用（会话/登录态耦合、失败不可控、无法离线验收）。因此选独立 Bot API：

- `POST https://api.telegram.org/bot<token>/sendMessage`，`parse_mode=Markdown`，关键价位用 `*加粗*`；
- token / chatId 从环境变量 `TELEGRAM_BOT_TOKEN` / `TELEGRAM_CHAT_ID` 读取（**不写、不改 `.env` 文件**）；
- 3 次重试 + 指数退避 + 8s 超时；失败写日志、退出码非 0；
- `--dry-run` 只打印报告不发送，便于真机验收。

若主控后续把 Coopanion 通道做成仓库内可 import 的服务，只需替换 `telegram.ts` 一个文件。

## 4. 定时选型：**Windows 计划任务**（推荐）

| | Windows 计划任务 | node-cron |
|---|---|---|
| 进程 | 无常驻进程，到点由系统拉起 | 需进程常驻，崩溃/重启后不跑 |
| 依赖 | 零新增依赖（不加 lock） | 需新增依赖或自造定时器 |
| 错过触发 | 可配「启动后尽快补跑」，由脚本时点闸门决定是否补推 | 进程没起来就永久丢失 |
| 可观测 | 任务历史 + logs/ 双份 | 只有进程日志 |

注册脚本 `scripts/register-auto-push-tasks.ps1` 用 `New-ScheduledTaskAction` / `New-ScheduledTaskTrigger`
创建 3 个每日任务（脚本内再做二次日历判断，所以计划任务用 `/SC DAILY` 即可）：

| 时间 | 任务 | 动作 |
|---|---|---|
| 09:26 | `astock-push-morning` | `bun run auto:push -- --job morning` |
| 15:10 | `astock-push-close` | `bun run auto:push -- --job close` |
| 15:20 | `astock-candidates-snapshot`（辅助，非推送） | `bun run picks:tomorrow`，生成次日 9:26 要用的候选快照 |

## 5. 时点与交易日历

- 时间一律北京时间（复用 `@/lib/time/bj` 的 `bjDateStr / bjHHMM / isBjWeekday`，UTC+8 偏移，不依赖容器 TZ）。
- **交易日历闸门**：周末跳过；`data/holidays.json` 里的休市日跳过；内置 2026 年示例休市表作为默认值，
  **运维须以上交所公告为准校准**（文件见 `calendar.ts` 注释，可用 JSON 覆盖）。
- **时点窗口闸门**：morning 仅 09:20–09:45、close 仅 15:00–15:40 允许推送；计划任务补跑落在窗外时
  只写日志、不推送（避免半夜/午间误推）。`--force` 可跳过闸门供验收/补跑，`--date/--time` 供离线测试。
- 「交易日不推」是**跳过并留痕**，不是静默退出：每次跳过都写 `logs/auto-push-<date>.jsonl`。

## 6. 失败处理（不能静默空报）

| 故障 | 行为 |
|---|---|
| 行情接口超时/非 200/字段异常 | 单批重试 3 次（400/800/1600ms，8s 超时）；仍失败的股票计入「行情缺失 N 只」，报告里逐只列出 |
| 行情整体失败（0 只成功） | **仍推送兜底晨报/预案**：标题带 ⚠️「行情源拉取失败，本条为兜底提示，未产生判定」，附候选清单与修复指引，退出码 2 |
| 候选快照缺失 / 与今日不符 | 推送明确告警（含「请先跑 picks:tomorrow」指引）；快照日期不符时报告内标注「基于 X 收盘」 |
| 快照是旧结构（缺 lowT/sigmaT/atr14T） | 该候选标「计划缺 T 日数据，需重跑选股」，不伪造判定 |
| holdings.json 缺失/格式错 | 推送告警提示，退出码非 0 |
| 单只持仓 C3 输入无效（如止损≥成本、ATR 缺失） | 该持仓行明确写「预案生成失败：原因」，不省略、不静默 |
| TG 推送失败 | 3 次重试；每次 attempt 写日志；最终失败写 logs/ + 控制台 stderr + 退出码 1，由计划任务历史可见 |
| DB 情绪读取失败 | 报告写「大盘情绪：读取失败（DB 不可用）」，其余内容照推 |
| 任何路径 | 成功与失败都写 `logs/auto-push-YYYY-MM-DD.jsonl`（`logs/` 已加入 .gitignore） |

## 7. 配置与文件

- 环境变量：`TELEGRAM_BOT_TOKEN`、`TELEGRAM_CHAT_ID`（只在进程环境，不落 `.env`）。
- `data/holdings.json`：老大手工维护，格式见 `data/holdings.example.json`
  `{ updatedAt, holdings: [{ code, name, cost, positionPct, stop }] }`；真实文件已加入 .gitignore。
- `data/holidays.json`（可选）：`{ "holidays": ["2026-01-01", ...] }`，覆盖内置示例表。
- 新增代码：`scripts/auto-push/*.ts`、`scripts/dev/test-auto-push.ts`、`scripts/register-auto-push-tasks.ps1`。
- `scripts/dev/test-c4.ts` 仅追加新分支到「允许分支清单」（与 `feat/open-verdict-ui`、`fix/review-findings` 同类处理）。

## 8. 验收

```powershell
bun run auto:test                       # 离线全绿（含重试/兜底/日志/四分支/日历）
bun run auto:push -- --job morning --dry-run --force   # 只打印晨报，不发送
bun run auto:push -- --job close   --dry-run --force   # 只打印收盘预案
bunx tsc --noEmit                       # 真机硬门槛
bun run scripts/dev/test-c3.ts
bun run scripts/dev/test-c4.ts
```

**红线**：不碰 `prisma/`、`schema.prisma`、migration、`.env`；不合并 main；不新增依赖（lock 零改动）；
判定与推送纯脚本，不新增 API、不动数据库写操作（只读 SentimentDaily）。
