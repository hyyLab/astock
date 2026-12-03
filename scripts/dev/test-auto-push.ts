// 自动化推送离线验收（不连 PG、不连 TG、不连行情源；全部 fake 注入）。
//   bun run auto:test   /   bun scripts/dev/test-auto-push.ts
// 覆盖：交易日历/时点闸门、东财解析、重试与兜底、晨报三态+追涨、C3 四分支预案、
//       Telegram 重试/日志、计划任务注册脚本、红线。

export {};

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { buildC2Plan } from "../../src/backtest/limitUpPlaybookC2";
import type { TomorrowPicksResult } from "@/backtest/tomorrowPicks";
import type { C2Plan } from "@/backtest/limitUpPlaybookC2";
import { calculateWilderAtr14 } from "../../src/backtest/limitUpPlaybookC1";
import { limitPriceOf } from "../../src/lib/market/rules";

import { DEFAULT_HOLIDAYS_2026, gate, holidaySet, inWindow, isTradingDate, parseHolidays } from "../auto-push/calendar";
import { NET, PATHS, escMd, hhmmToMinutes, withRetry } from "../auto-push/core";
import { createFileSink, createMemorySink, emit } from "../auto-push/logger";
import { readTelegramEnv, sendTelegram } from "../auto-push/telegram";
import { fetchAtr14, fetchQuotes, parseKlines, parseUlist, secIdOf, toQuote } from "../auto-push/quotes";
import { buildMorningReport, evaluateMorningRows } from "../auto-push/morning";
import { buildCloseReport, buildHoldingPlan, isOneWordBoard } from "../auto-push/close";
import { chaseMap, planHasTdayData, selectSnapshot } from "../auto-push/candidates";
import { formatSentiment, unavailableSentiment } from "../auto-push/sentiment";
import type { Holding, Quote, QuoteBatch, SentimentSnapshot } from "../auto-push/core";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
let pass = 0;
const failures: string[] = [];
function ck(ok: boolean, msg: string): void {
  if (ok) { pass++; console.log("PASS: " + msg); }
  else { failures.push(msg); console.log("FAIL: " + msg); }
}
function headline(n: number, t: string): void { console.log(`\n=== ${n}. ${t} ===`); }

// ------------------------------------------------------------
// fake HTTP
// ------------------------------------------------------------
interface FakeResponse { ok: boolean; status: number; body: string }
type Handler = (url: string, attempt: number) => FakeResponse;
function fetchFrom(handler: Handler): typeof fetch {
  let n = 0;
  return (async (input: unknown) => {
    n += 1;
    const r = handler(String(input), n);
    return { ok: r.ok, status: r.status, text: async () => r.body } as unknown as Response;
  }) as unknown as typeof fetch;
}
const json = (v: unknown): FakeResponse => ({ ok: true, status: 200, body: JSON.stringify(v) });
const httpFail = (status: number): FakeResponse => ({ ok: false, status, body: "upstream error" });
const noSleep = async (_ms: number): Promise<void> => undefined;

function ulistPayload(rows: Array<Record<string, unknown>>): unknown {
  return { data: { diff: rows } };
}
function row(code: string, name: string, o: number, close: number, prev: number): Record<string, unknown> {
  return { f12: code, f14: name, f17: o, f2: close, f15: Math.max(o, close) + 0.05, f16: Math.min(o, close) - 0.05, f18: prev, f3: 0 };
}

// ------------------------------------------------------------
headline(1, "交易日历与时点闸门（北京时间 UTC+8，不依赖容器 TZ）");
{
  const holidays = holidaySet(null);
  ck(DEFAULT_HOLIDAYS_2026.length > 10 && holidays.has("2026-01-01"), "内置 2026 休市示例表生效（可用 data/holidays.json 覆盖）");
  ck(isTradingDate("2026-12-03", holidays), "周四 2026-12-03 是交易日");
  ck(!isTradingDate("2026-12-05", holidays), "周六不推");
  ck(!isTradingDate("2026-12-06", holidays), "周日不推");
  ck(!isTradingDate("2026-01-01", holidays), "元旦休市不推");
  const custom = holidaySet({ holidays: ["2026-12-03"] });
  ck(!isTradingDate("2026-12-03", custom) && isTradingDate("2026-12-04", custom),
    "data/holidays.json 覆盖内置表后按自定义休市日判断");
  ck(parseHolidays({ holidays: "bad" }) === null, "非法节假日文件回退到内置表");
  ck(inWindow("morning", "09:26") && !inWindow("morning", "10:00"), "晨报窗口 09:20–09:45");
  ck(inWindow("close", "15:10") && !inWindow("close", "14:00"), "收盘窗口 15:00–15:40");
  ck(hhmmToMinutes("09:26") === 566, "HH:MM → 分钟换算正确");
  // UTC 01:26 = 北京 09:26
  const utc = new Date("2026-12-03T01:26:00Z");
  const g = gate({ job: "morning", now: utc, holidays });
  ck(g.run && g.date === "2026-12-03" && g.hhmm === "09:26",
    `UTC 01:26 换算北京 09:26（${g.date} ${g.hhmm}）`);
  const weekend = gate({ job: "morning", now: new Date("2026-12-05T01:26:00Z"), holidays });
  ck(!weekend.run && weekend.reason.includes("非交易日"), "周末闸门 run=false 且原因写明（需留日志）");
  const off = gate({ job: "close", now: new Date("2026-12-03T02:00:00Z"), holidays });
  ck(!off.run && off.reason.includes("窗口"), "计划任务补跑落在窗外只留痕不推送");
  const forced = gate({ job: "close", now: new Date("2026-12-05T02:00:00Z"), holidays, force: true });
  ck(forced.run && forced.reason.includes("force"), "--force 可跳过日历/时点闸门供验收");
}

// ------------------------------------------------------------
headline(2, "东财行情解析（secid / 停牌过滤 / 整数分涨停价 / 日K ATR14）");
{
  ck(secIdOf("600519") === "1.600519" && secIdOf("000001") === "0.000001" && secIdOf("300750") === "0.300750",
    "secid 映射：沪 1. / 深·创 0.");
  const payload = ulistPayload([
    row("600519", "贵州茅台", 1680, 1685, 1670),
    { f12: "000002", f14: "停牌股", f17: "-", f2: "-", f18: "10" },
  ]);
  const parsed = parseUlist(payload);
  ck(parsed.length === 1 && parsed[0].code === "600519", "停牌/字段为 '-' 的股票被过滤，不产生假判定");
  ck(parseUlist({ data: { diff: { a: row("000001", "平安银行", 10, 10.2, 10) } } }).length === 1,
    "兼容 diff 为对象形态");
  const q = toQuote(parsed[0]);
  ck(q.open === 1680 && q.close === 1685 && q.prevClose === 1670, "f17/f2/f18 字段映射正确");
  ck(q.limitUp === limitPriceOf(1670, 0.1, 1) && q.limitUp === 1837,
    `涨停价走整数分规则：10% → ${q.limitUp}`);
  const cy = toQuote({ ...parsed[0], code: "300750", name: "创业板" });
  ck(cy.limitUp === limitPriceOf(1670, 0.2, 1), "创业板 20% 涨跌幅口径");
  const klines = Array.from({ length: 20 }, (_, i) =>
    `2026-11-${String(i + 1).padStart(2, "0")},10,${10 + i * 0.1},${10.3 + i * 0.1},9.8,1000`);
  const bars = parseKlines({ data: { klines } });
  ck(bars.length === 20 && bars[0].high >= bars[0].low, "日K klines 解析为 OHLC bar");
  ck(calculateWilderAtr14(bars) !== null, "现成 calculateWilderAtr14 能算出 ATR14");
}

// ------------------------------------------------------------
headline(3, "行情重试 / 部分缺失 / 全失败兜底（不能静默空报）");
{
  const mem = createMemorySink();
  const batch = await fetchQuotes(["600519", "000001"], {
    fetchFn: fetchFrom((_u, n) => n < 3 ? httpFail(503) : json(ulistPayload([
      row("600519", "贵州茅台", 1680, 1685, 1670), row("000001", "平安银行", 10, 10.2, 10),
    ]))),
    log: mem.sink, job: "morning", sleepFn: noSleep,
  });
  ck(batch.quotes.size === 2 && batch.attempted === 3 && batch.failures === 0,
    `前 2 次 503 第 3 次成功（attempts=${batch.attempted}）`);
  ck(mem.count("quotes.attempt") === 3, "每次 attempt 都写日志");

  const partial = await fetchQuotes(["600519", "000001"], {
    fetchFn: fetchFrom(() => json(ulistPayload([row("600519", "贵州茅台", 1680, 1685, 1670)]))),
    sleepFn: noSleep,
  });
  ck(partial.quotes.size === 1 && partial.missing.includes("000001") && !partial.totalFailure,
    "部分缺失：逐只进 missing 列表，不判全失败");

  const mem2 = createMemorySink();
  const allFail = await fetchQuotes(["600519"], {
    fetchFn: fetchFrom(() => httpFail(502)), log: mem2.sink, job: "morning", sleepFn: noSleep,
  });
  ck(allFail.totalFailure && allFail.missing.length === 1 && allFail.failures === 1,
    "行情全失败 → totalFailure=true（报告层必须推兜底提示）");
  ck(mem2.count("quotes.done") === 1 && mem2.events.some((e) => e.level === "error"),
    "全失败写 ERROR 日志");
  ck(NET.attempts === 3 && NET.timeoutMs === 8000, `重试参数：${NET.attempts} 次 / ${NET.timeoutMs}ms 超时`);

  const atr = await fetchAtr14("600519", {
    fetchFn: fetchFrom((u) => u.includes("kline")
      ? json({ data: { klines: Array.from({ length: 20 }, (_, i) => `2026-11-${String(i + 1).padStart(2, "0")},10,${10 + i * 0.1},${10.3 + i * 0.1},9.8,1000`) } })
      : httpFail(500)),
    sleepFn: noSleep,
  });
  ck(atr !== null && atr > 0, `fetchAtr14 走日K 成功（ATR14=${atr?.toFixed(4)}）`);
  const atrFail = await fetchAtr14("600519", { fetchFn: fetchFrom(() => httpFail(500)), sleepFn: noSleep });
  ck(atrFail === null, "日K 失败返回 null（预案层会明示缺失，不伪造价位）");
}

// ------------------------------------------------------------
headline(4, "9:26 晨报：C2 三态 + 追涨并列 + 情绪 + 兜底");
{
  const plan: C2Plan = buildC2Plan({
    closeT: 10, lowT: 9.5, openT: 9.8, previousClose: 9.1,
    limitRate: 0.1, sigma: 0.02, atr14: 0.1, grade: "A",
  });
  ck(plan.status === "READY" && planHasTdayData(plan),
    `构造 4b6bf6f 版 READY 计划：BL=${plan.BL} / BU=${plan.BU}，自带 lowT/sigmaT/atr14T`);
  ck(!planHasTdayData({ BL: 9.8, BU: 10 }), "旧快照缺 T 日字段 → 拒绝伪造判定");

  const snap = {
    asOf: "2026-12-03", nextTradeDate: "2026-12-04",
    eventCandidates: [
      { stockCode: "600519", stockName: "A股", c2Plan: plan },
      { stockCode: "000001", stockName: "B股", c2Plan: plan },
      { stockCode: "300750", stockName: "C股", c2Plan: plan },
      { stockCode: "600001", stockName: "D股", c2Plan: null },
      { stockCode: "600002", stockName: "E股", c2Plan: plan },
    ],
    picks: [
      { stockCode: "600519", plans: [{ mode: "突破追涨", trigger: 10.5, maxChase: 10.8, available: true }] },
      { stockCode: "000001", plans: [{ mode: "突破追涨", trigger: 10, maxChase: 12, available: true }] },
    ],
  } as unknown as TomorrowPicksResult;
  const chases = chaseMap(snap.picks);
  ck(chases.get("600519")?.trigger === 10.5 && chases.get("600519")?.maxChase === 10.8,
    "按 stockCode 关联「突破追涨」BuyPlan（与选股页同口径）");
  const sel = selectSnapshot([
    { name: "old.json", mtime: 1, data: { ...snap, nextTradeDate: "2026-12-01" } as TomorrowPicksResult },
    { name: "today.json", mtime: 2, data: snap },
  ], "2026-12-04");
  ck(sel.fileName === "today.json" && sel.warning === null, "优先选 nextTradeDate=今日 的最新快照");
  ck(selectSnapshot([], "2026-12-04").warning?.includes("picks:tomorrow") === true,
    "快照缺失给出明确修复指引，不静默空报");
  ck(selectSnapshot([{ name: "x.json", mtime: 1, data: snap }], "2026-12-10").warning?.includes("不符") === true,
    "快照日期不符时告警并注明基于哪天收盘");

  const quotes: Quote[] = [
    { ...toQuote({ code: "600519", name: "A股", open: 9.9, close: 9.9, high: 10, low: 9.85, prevClose: 9.1, changePct: 0 }), atr14: 0.1 },
    { ...toQuote({ code: "000001", name: "B股", open: 11, close: 11, high: 11, low: 10.9, prevClose: 9.1, changePct: 0 }), atr14: 0.1 },
    { ...toQuote({ code: "300750", name: "C股", open: 0, close: 9.9, high: 10, low: 9.8, prevClose: 9.1, changePct: 0 }), atr14: 0.1 },
  ];
  const qb: QuoteBatch = {
    quotes: new Map(quotes.map((q) => [q.code, q])), missing: ["600001", "600002"],
    attempted: 1, failures: 0, totalFailure: false, errors: [],
  };
  const sentiment: SentimentSnapshot = {
    available: true, tradeDate: "2026-12-03", stage: "升温", temperature: 62,
    limitUpCount: 48, brokenRate: 0.21, highestBoard: 5, note: null,
  };
  const input = {
    date: "2026-12-04", snapshot: snap, snapshotWarning: null,
    snapshotFileName: "today.json", quotes: qb, sentiment,
  };
  const rows = evaluateMorningRows(input);
  ck(rows.stats.buy === 1 && rows.stats.noFill === 1 && rows.stats.skip === 1,
    `BUY/NO_FILL/SKIP 三态齐全（${rows.stats.buy}/${rows.stats.noFill}/${rows.stats.skip}）`);
  ck(rows.stats.chaseHit === 1, "open=11 ∈ [10,12] 命中追涨标记");
  ck(rows.rows.some((r) => r.kind === "NO_PLAN") && rows.rows.some((r) => r.kind === "MISSING_QUOTE"),
    "无计划 / 行情缺失的候选单独标记，不混入判定");
  const report = buildMorningReport(input);
  ck(report.text.includes("低吸 entry=*9.90*") && report.text.includes("止损=*9.60*"),
    "BUY 行给 entry/止损且关键价位加粗");
  ck(report.text.includes("开盘价不在") && report.text.includes("T+1开盘价无效"),
    "NO_FILL 与 SKIP reason 都进放弃名单（Markdown 已转义）");
  ck(report.text.includes("追涨标记") && report.text.includes("*10.50*–*10.80*"),
    "追涨区间并列展示且价位加粗");
  ck(report.text.includes("升温") && report.text.includes("炸板率 21.0%"), "大盘情绪（SentimentDaily 口径）进报告");
  ck(report.text.includes("东方财富 push2") && report.text.includes("evaluateC2Open(plan, open1)"),
    "页脚注明数据源与现成判定函数（4b6bf6f 新签名）");
  ck(report.text.length > 100 && !report.text.includes("undefined"), "报告非空且无 undefined 泄漏");

  const degradedQb: QuoteBatch = { ...qb, quotes: new Map(), missing: ["600519", "000001", "300750", "600001"], totalFailure: true, failures: 1 };
  const fallback = buildMorningReport({ ...input, quotes: degradedQb });
  ck(fallback.stats.degraded && fallback.text.includes("行情源拉取失败") && fallback.text.includes("未产生判定"),
    "行情全失败仍推兜底晨报，绝不静默空报");
  const noSnap = buildMorningReport({ ...input, snapshot: null, snapshotWarning: "候选快照缺失：请先运行 bun run picks:tomorrow" });
  ck(noSnap.text.includes("候选快照缺失") && noSnap.text.includes("兜底提示"), "快照缺失兜底提示含修复指引");
  const emptySnap = buildMorningReport({ ...input, snapshot: { ...snap, eventCandidates: [] } as TomorrowPicksResult });
  ck(emptySnap.text.length > 50, "候选清单为空也返回可读兜底文本（不抛错、不空串）");
  ck(unavailableSentiment("DB 挂了").available === false &&
    formatSentiment(unavailableSentiment("DB 挂了")).includes("DB 挂了"),
    "情绪读取失败明示原因，不静默省略");
}

// ------------------------------------------------------------
headline(5, "15:10 收盘预案：C3 四分支 / 一字板 / 失败明示");
{
  const base = toQuote({ code: "600519", name: "持仓股", open: 10.2, close: 10.5, high: 10.6, low: 10.0, prevClose: 10, changePct: 5 });
  const holding: Holding = { code: "600519", name: "持仓股", cost: 10, positionPct: 20, stop: 9.5 };
  const withAtr = (v: Partial<Quote>): Quote => ({ ...base, atr14: 0.3, ...v });

  const bull = buildHoldingPlan(holding, withAtr({}));
  ck(bull.ok && bull.branch === "BULLISH_UNSEALED" && bull.line.includes("开盘 ≥ *") && bull.line.includes("一字板持有"),
    `② 强不封板：TP/SL 加粗 + 四分支模板（${bull.line.slice(0, 90)}…）`);
  const cont = buildHoldingPlan(holding, withAtr({ close: 11, low: 10.8, open: 10.9, prevClose: 10, limitUp: 11, limitDown: 9 }));
  ck(cont.ok && cont.branch === "CONTINUATION", "① 收盘=涨停价 → CONTINUATION");
  const bear = buildHoldingPlan(holding, withAtr({ open: 10.4, close: 10.1, low: 9.9 }));
  ck(bear.ok && bear.branch === "BEARISH_RECOVERED", "③ close ≤ open → BEARISH_RECOVERED");
  const panic = buildHoldingPlan(holding, withAtr({ close: 9.4, open: 10.2, low: 9.3 }));
  ck(panic.ok && panic.branch === "STOP_BROKEN" && panic.line.includes("不适用 TP/SL") && panic.line.includes("恐慌破位"),
    "④ 恐慌破位用 PanicFloor/ReboundExit，不编造 TP/SL");
  const oneWord = withAtr({ open: 11, close: 11, low: 11, high: 11, prevClose: 10, limitUp: 11, limitDown: 9 });
  ck(isOneWordBoard(oneWord) && buildHoldingPlan(holding, oneWord).line.includes("当日已一字板"),
    "一字板（开=低=涨停）标注优先持有");
  ck(!buildHoldingPlan(holding, null).ok && buildHoldingPlan(holding, null).line.includes("行情拉取失败"),
    "行情缺失：该持仓明确写失败原因，不省略");
  ck(buildHoldingPlan(holding, withAtr({ atr14: null })).line.includes("ATR14 缺失"), "ATR14 缺失明示");
  ck(buildHoldingPlan({ ...holding, stop: 11 }, withAtr({})).line.includes("止损价无效"), "止损≥成本明示");

  const holdings = [holding, { ...holding, code: "000001", name: "B股", cost: 10, positionPct: 10, stop: 9.5 }];
  const qb: QuoteBatch = {
    quotes: new Map([[holding.code, withAtr({})], ["000001", { ...withAtr({}), code: "000001" }]]),
    missing: [], attempted: 1, failures: 0, totalFailure: false, errors: [],
  };
  const sentiment: SentimentSnapshot = {
    available: true, tradeDate: "2026-12-03", stage: "修复", temperature: 40,
    limitUpCount: 30, brokenRate: 0.15, highestBoard: 3, note: null,
  };
  const r = buildCloseReport({ date: "2026-12-03", holdings, holdingsWarning: null, quotes: qb, sentiment });
  ck(r.stats.ok === 2 && r.text.split("\n").filter((l) => l.startsWith("· *")).length === 2,
    "每只持仓一行，关键价位加粗");
  ck(r.text.includes("修复") && r.text.includes("buildC3Plan"), "附大盘情绪 + 注明现成 C3 生成器");
  const failQb: QuoteBatch = { ...qb, quotes: new Map(), totalFailure: true, failures: 1, missing: holdings.map((h) => h.code) };
  const fb = buildCloseReport({ date: "2026-12-03", holdings, holdingsWarning: null, quotes: failQb, sentiment });
  ck(fb.stats.degraded && fb.text.includes("行情源拉取失败") && fb.text.includes("未生成价位"),
    "行情全失败仍推兜底预案，不静默空报");
  const noHold = buildCloseReport({ date: "2026-12-03", holdings: [], holdingsWarning: "读取失败", quotes: qb, sentiment });
  ck(noHold.text.includes("持仓为空") && noHold.text.includes("holdings.example.json"),
    "持仓文件缺失：兜底提示含格式指引");
}

// ------------------------------------------------------------
headline(6, "Telegram 重试 / 日志 / 环境变量（不写 .env）");
{
  const mem = createMemorySink();
  const ok = await sendTelegram("hello", {
    token: "t", chatId: "c", log: mem.sink, job: "morning",
    fetchFn: fetchFrom((_u, n) => n < 3 ? httpFail(500) : json({ ok: true })),
    // withRetry 内部指数退避 400+800ms；用 attempts=3 验证次数即可。
  });
  ck(ok.ok && ok.attempts === 3, `TG 前 2 次 500 第 3 次成功（attempts=${ok.attempts}）`);
  ck(mem.count("telegram.attempt") === 3 && mem.count("telegram.sent") === 1, "每次 attempt + 成功都写日志");

  const mem2 = createMemorySink();
  const apiFalse = await sendTelegram("x", {
    token: "t", chatId: "c", log: mem2.sink, job: "close", attempts: 1,
    fetchFn: fetchFrom(() => json({ ok: false, description: "Bad Request: chat not found" })),
  });
  ck(!apiFalse.ok && (apiFalse.error ?? "").includes("chat not found"),
    "HTTP 200 但 ok=false 必须判失败（不被 JSON.parse 的 catch 吞掉）");

  const mem3 = createMemorySink();
  const dead = await sendTelegram("x", {
    token: "t", chatId: "c", log: mem3.sink, job: "close", attempts: 2,
    fetchFn: fetchFrom(() => httpFail(502)),
  });
  ck(!dead.ok && mem3.count("telegram.failed") === 1, "TG 全失败写 telegram.failed 日志（退出码由 run.ts 置 1）");
  ck(readTelegramEnv({}).missing.length === 2 &&
    readTelegramEnv({ TELEGRAM_BOT_TOKEN: "t", TELEGRAM_CHAT_ID: "c" }).missing.length === 0,
    "只读环境变量，缺失时明确报出变量名");
  ck(escMd("A_B*C[1]") === "A\\_B\\*C\\[1\\]", "Telegram Markdown 动态文本转义");

  // 文件 sink：临时目录，不污染仓库
  const tmp = mkdtempSync(join(tmpdir(), "auto-push-test-"));
  try {
    const sink = createFileSink(tmp, "2026-12-03");
    emit(sink, "morning", "info", "unit.test", { a: 1 });
    const lines = readFileSync(join(tmp, PATHS.logsDir, "auto-push-2026-12-03.jsonl"), "utf8").trim().split("\n");
    ck(lines.length === 1 && (JSON.parse(lines[0]) as { event: string }).event === "unit.test",
      "logs/auto-push-<date>.jsonl 写入可解析 JSONL");
  } finally { rmSync(tmp, { recursive: true, force: true }); }

  const retry = await withRetry(async () => 42, { attempts: 1 });
  ck(retry.value === 42 && retry.error === null, "withRetry 通用工具：成功分支");
  const retryFail = await withRetry(async () => { throw new Error("boom"); }, { attempts: 2, sleepFn: noSleep });
  ck(retryFail.value === null && retryFail.error === "boom" && retryFail.attempts === 2,
    "withRetry 通用工具：失败不抛出，交给调用方兜底");
}

// ------------------------------------------------------------
headline(7, "计划任务注册脚本 + 红线静态检查");
{
  const ps = readFileSync(join(ROOT, "scripts/register-auto-push-tasks.ps1"), "utf8");
  ck(ps.includes('At   = "09:26"') && ps.includes("--job morning"), "注册 09:26 晨报任务");
  ck(ps.includes('At   = "15:10"') && ps.includes("--job close"), "注册 15:10 收盘预案任务");
  ck(ps.includes('At   = "15:20"') && ps.includes("run picks:tomorrow"),
    "注册 15:20 辅助快照任务（非推送，供次日晨报用）");
  ck(ps.includes("-StartWhenAvailable") && ps.includes("TELEGRAM_BOT_TOKEN"),
    "错过触发可补跑 + 提示配置 TG 环境变量");

  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };
  ck(pkg.scripts["picks:tomorrow"] === "bun scripts/tomorrow-picks.ts", "picks:tomorrow 原样未动");
  ck(pkg.scripts["auto:push"] === "bun scripts/auto-push/run.ts" && !!pkg.scripts["auto:test"],
    "新增 auto:push / auto:test 脚本入口");
  const gitignore = readFileSync(join(ROOT, ".gitignore"), "utf8");
  ck(gitignore.includes("logs/") && gitignore.includes("data/holdings.json"),
    "运行日志与真实持仓不入库（.gitignore）");
  const doc = readFileSync(join(ROOT, "docs/auto-push-design.md"), "utf8");
  ck(doc.includes("东方财富") && doc.includes("Windows 计划任务") && doc.includes("兜底"),
    "方案说明含数据源 / 定时选型 / 失败处理");
  const tg = readFileSync(join(ROOT, "scripts/auto-push/telegram.ts"), "utf8");
  ck(!tg.includes("writeFileSync") && tg.includes("readTelegramEnv"), "TG 模块只读环境变量、不落凭据文件");
  const run = readFileSync(join(ROOT, "scripts/auto-push/run.ts"), "utf8");
  ck(run.includes("createFileSink") && run.includes("return 1"), "CLI 统一日志与失败退出码");
}

console.log(`\n${pass} PASS, ${failures.length} FAIL`);
if (failures.length) {
  console.error("失败项：\n - " + failures.join("\n - "));
  process.exit(1);
}
console.log("AUTO PUSH VERIFY OK");
