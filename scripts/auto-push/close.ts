// 15:10 收盘预案：对 holdings.json 每只持仓跑现成 C3 四分支 buildC3Plan，
// 生成「开盘≥X 卖 / ≤Y 卖 / 中间先 SL 后 TP / 一字板持有」的明日预案。
// 纯函数；行情/DB 由 run.ts 注入。

import { buildC3Plan, type C3Branch } from "@/backtest/limitUpPlaybookC3";
import { formatSentiment } from "./sentiment";
import {
  QUOTE_SOURCE, boldPx, escMd, f2,
  type Holding, type QuoteBatch, type Quote, type SentimentSnapshot,
} from "./core";

export interface CloseInput {
  date: string;
  holdings: Holding[];
  holdingsWarning: string | null;
  quotes: QuoteBatch;
  sentiment: SentimentSnapshot;
}

export interface HoldingPlan {
  holding: Holding;
  ok: boolean;
  branch: C3Branch | null;
  line: string;
  note: string | null;
}

const BRANCH_LABEL: Record<C3Branch, string> = {
  CONTINUATION: "① 涨停续持",
  BULLISH_UNSEALED: "② 强不封板",
  BEARISH_RECOVERED: "③ 弱回补",
  STOP_BROKEN: "④ 恐慌破位",
};

/** 当日一字涨停：开盘与最低价都贴在理论涨停价（整数分口径）。 */
export function isOneWordBoard(q: Quote): boolean {
  const cents = (x: number) => Math.round(x * 100);
  return q.limitUp > 0 && cents(q.open) === cents(q.limitUp) && cents(q.low) === cents(q.limitUp);
}

/** 单只持仓：C3 输入无效时明确写失败原因，不省略、不静默。 */
export function buildHoldingPlan(holding: Holding, quote: Quote | null): HoldingPlan {
  const tag = `*${escMd(holding.code)} ${escMd(holding.name)}* 仓位 *${f2(holding.positionPct)}%* 成本 ${boldPx(holding.cost)}`;
  const fail = (note: string): HoldingPlan => ({
    holding, ok: false, branch: null, note,
    line: `· ${tag}：⚠️ 预案生成失败 — ${escMd(note)}`,
  });
  if (!quote) return fail("行情拉取失败，未生成预案");
  if (quote.atr14 === null || !(quote.atr14 > 0)) return fail("ATR14 缺失（日K 拉取失败），C3 无法定 σ1");
  if (!(holding.cost > 0) || !(holding.stop > 0) || holding.stop >= holding.cost) {
    return fail("止损价无效（须 > 0 且 < 成本）");
  }
  if ([quote.open, quote.close, quote.low, quote.limitUp].some((v) => !(v > 0))) {
    return fail("当日 OHLC / 涨停价无效");
  }

  let plan;
  try {
    plan = buildC3Plan({
      entry: holding.cost,
      stopS: holding.stop,
      open1: quote.open,
      close1: quote.close,
      low1: quote.low,
      atr14T1: quote.atr14,
      limitUp1: quote.limitUp,
    });
  } catch (e) {
    return fail(`buildC3Plan: ${e instanceof Error ? e.message : String(e)}`);
  }

  const oneWord = isOneWordBoard(quote);
  const branchNote = `${BRANCH_LABEL[plan.branch]}（σ1 ${f2(plan.sigma1)}）`;
  if (plan.branch === "STOP_BROKEN") {
    // 恐慌分支没有 TP2/SL_T2，用 PanicFloor / ReboundExit 作关键价位。
    return {
      holding, ok: true, branch: plan.branch, note: null,
      line: `· ${tag}：${branchNote}｜开盘 > ${boldPx(plan.panicFloor)} 开盘退出 / 否则 09:45 前反抽 ${boldPx(plan.reboundExit)} 或市价；不适用 TP/SL${oneWord ? "；⚠️ 当日一字板持有" : ""}`,
    };
  }
  const tp = boldPx(plan.execTarget);
  const sl = boldPx(plan.slT2);
  return {
    holding, ok: true, branch: plan.branch, note: null,
    line: `· ${tag}：${branchNote}｜开盘 ≥ ${tp} 卖 / ≤ ${sl} 卖 / 中间先 SL 后 TP / 一字板持有${oneWord ? "（⚠️ 当日已一字板，优先持有）" : ""}`,
  };
}

export interface CloseStats {
  total: number;
  ok: number;
  failed: number;
  degraded: boolean;
}

/** 生成 Telegram Markdown；持仓/行情缺失时仍返回兜底提示，绝不返回空串。 */
export function buildCloseReport(input: CloseInput): { text: string; stats: CloseStats } {
  const lines: string[] = [];
  const degraded = input.holdings.length === 0 || input.quotes.totalFailure;
  lines.push(degraded ? `⚠️ *15:10 收盘预案 · ${escMd(input.date)}（兜底提示）*` : `📋 *15:10 收盘预案 · ${escMd(input.date)}*`);
  lines.push("");
  lines.push(formatSentiment(input.sentiment));
  lines.push("");

  if (input.holdingsWarning) {
    lines.push(`⚠️ ${escMd(input.holdingsWarning)}`);
    lines.push("");
  }
  if (!input.holdings.length) {
    lines.push("*持仓为空*：请维护 data/holdings.json（格式见 data/holdings.example.json）。本条为兜底提示。");
    lines.push("");
    lines.push(`数据源：${escMd(QUOTE_SOURCE)}`);
    return { text: lines.join("\n"), stats: { total: 0, ok: 0, failed: 0, degraded: true } };
  }
  if (input.quotes.totalFailure) {
    lines.push("⚠️ *行情源拉取失败*（已重试，东方财富 push2/push2his 不可用），本条为兜底提示，*未生成价位*。");
    for (const h of input.holdings) lines.push(`· ${escMd(h.code)} ${escMd(h.name)}：行情缺失，成本 ${boldPx(h.cost)} / 手工止损 ${boldPx(h.stop)}`);
    lines.push("请人工核对收盘价，或稍后以 --force 补跑。");
    lines.push("");
    lines.push(`数据源：${escMd(QUOTE_SOURCE)}`);
    return { text: lines.join("\n"), stats: { total: input.holdings.length, ok: 0, failed: input.holdings.length, degraded: true } };
  }

  const plans = input.holdings.map((h) => buildHoldingPlan(h, input.quotes.quotes.get(h.code) ?? null));
  const ok = plans.filter((p) => p.ok).length;
  lines.push(`持仓 ${plans.length} 只｜预案成功 ${ok}｜失败 ${plans.length - ok}｜行情 ${input.quotes.quotes.size}/${plans.length}`);
  lines.push("");
  lines.push("*明日预案（每只一行）*");
  for (const p of plans) lines.push(p.line);
  lines.push("");
  lines.push("模板：开盘≥TP 卖 / ≤SL 卖 / 中间盘中双触发按 SL 优先保守代理 / 一字板持有至后续开盘。");
  lines.push(`数据源：${escMd(QUOTE_SOURCE)}；预案：buildC3Plan（C3 四分支）`);

  let text = lines.join("\n");
  if (text.length > 3900) text = text.slice(0, 3900) + "\n\n⚠️ 内容过长已截断，完整明细见 logs/。";
  return {
    text,
    stats: { total: plans.length, ok, failed: plans.length - ok, degraded: ok === 0 },
  };
}
