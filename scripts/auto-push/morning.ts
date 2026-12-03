// 9:26 晨报：对 picks:tomorrow 的 eventCandidates 逐只做 T+1 开盘价判定。
// 纯函数（所有 I/O 由 run.ts 注入），因此可完全离线验收。

import { evaluateC2Open, type C2OpenStatus } from "@/backtest/limitUpPlaybookC2";
import type { TomorrowPicksResult } from "@/backtest/tomorrowPicks";
import { chaseMap, planHasTdayData } from "./candidates";
import { formatSentiment } from "./sentiment";
import {
  QUOTE_SOURCE, boldPx, escMd, f2,
  type ChasePlan, type QuoteBatch, type SentimentSnapshot,
} from "./core";

export interface MorningInput {
  date: string;
  snapshot: TomorrowPicksResult | null;
  snapshotWarning: string | null;
  snapshotFileName?: string | null;
  quotes: QuoteBatch;
  sentiment: SentimentSnapshot;
}

export type MorningKind = "BUY" | "NO_FILL" | "SKIP" | "MISSING_QUOTE" | "OLD_PLAN" | "NO_PLAN";

export interface MorningRow {
  code: string;
  name: string;
  kind: MorningKind;
  open: number | null;
  status: C2OpenStatus | null;
  entry: number | null;
  stop: number | null;
  reason: string | null;
  chaseHit: boolean;
  chase: ChasePlan | null;
}

export interface MorningStats {
  total: number;
  ready: number;
  buy: number;
  noFill: number;
  skip: number;
  missingQuote: number;
  chaseHit: number;
  abnormal: number;
  degraded: boolean;
}

export function evaluateMorningRows(input: MorningInput): { rows: MorningRow[]; stats: MorningStats } {
  const cands = input.snapshot?.eventCandidates ?? [];
  const chases = chaseMap(input.snapshot?.picks ?? []);
  const rows: MorningRow[] = [];
  for (const c of cands) {
    const code = c.stockCode;
    const chase = chases.get(code) ?? null;
    const q = input.quotes.quotes.get(code) ?? null;
    const chaseHit = !!q && !!chase && q.open >= chase.trigger && q.open <= chase.maxChase;
    const base = { code, name: c.stockName, open: q?.open ?? null, chaseHit, chase };
    if (!c.c2Plan) {
      rows.push({ ...base, kind: "NO_PLAN", status: null, entry: null, stop: null, reason: "无 C2 低吸计划" });
      continue;
    }
    // main 4b6bf6f 起 evaluateC2Open(plan, open1) 自己取 low_T/σ/ATR14；旧快照不能伪造判定。
    if (c.c2Plan.status === "READY" && !planHasTdayData(c.c2Plan)) {
      rows.push({ ...base, kind: "OLD_PLAN", status: null, entry: null, stop: null, reason: "候选快照缺 low_T/σ/ATR14，请重跑 picks:tomorrow" });
      continue;
    }
    if (!q) {
      rows.push({ ...base, kind: "MISSING_QUOTE", status: null, entry: null, stop: null, reason: "行情拉取失败" });
      continue;
    }
    const v = evaluateC2Open(c.c2Plan, q.open);
    rows.push({
      ...base,
      kind: v.status,
      status: v.status,
      entry: v.entry,
      stop: v.stop,
      reason: v.reason,
    });
  }
  const stats: MorningStats = {
    total: rows.length,
    ready: cands.filter((c) => c.c2Plan?.status === "READY").length,
    buy: rows.filter((r) => r.kind === "BUY").length,
    noFill: rows.filter((r) => r.kind === "NO_FILL").length,
    skip: rows.filter((r) => r.kind === "SKIP").length,
    missingQuote: rows.filter((r) => r.kind === "MISSING_QUOTE").length,
    chaseHit: rows.filter((r) => r.chaseHit).length,
    abnormal: rows.filter((r) => ["MISSING_QUOTE", "OLD_PLAN", "NO_PLAN"].includes(r.kind)).length,
    degraded: false,
  };
  stats.degraded = !input.snapshot || input.quotes.totalFailure || stats.total === 0 ||
    stats.missingQuote === stats.total;
  return { rows, stats };
}

function chaseNote(r: MorningRow): string {
  if (!r.chase) return "";
  return ` ｜追涨区间 ${boldPx(r.chase.trigger)}–${boldPx(r.chase.maxChase)}${r.chaseHit ? " ✅命中" : ""}`;
}

/** 生成 Telegram Markdown 文本；degraded 场景仍返回一份「兜底提示」，绝不返回空串。 */
export function buildMorningReport(input: MorningInput): { text: string; stats: MorningStats } {
  const { rows, stats } = evaluateMorningRows(input);
  const lines: string[] = [];
  const degraded = stats.degraded;
  lines.push(degraded ? `⚠️ *9:26 晨报 · ${escMd(input.date)}（兜底提示）*` : `📈 *9:26 晨报 · ${escMd(input.date)}*`);
  lines.push("");
  lines.push(formatSentiment(input.sentiment));
  lines.push("");

  if (!input.snapshot) {
    lines.push(`⚠️ *候选快照缺失*：${escMd(input.snapshotWarning ?? "无可用快照")}`);
    lines.push("本条为兜底提示，未产生开盘价判定；请人工核对。");
    lines.push("");
    lines.push(`数据源：${escMd(QUOTE_SOURCE)}`);
    return { text: lines.join("\n"), stats };
  }
  if (input.snapshotWarning) {
    lines.push(`⚠️ ${escMd(input.snapshotWarning)}`);
    lines.push("");
  }
  if (stats.total === 0) {
    lines.push("⚠️ *候选清单为空*：快照里没有 eventCandidates，本条为兜底提示，未产生判定。");
    lines.push("请确认 picks:tomorrow 是否正常生成当日候选。");
    lines.push("");
    lines.push(`数据源：${escMd(QUOTE_SOURCE)}`);
    return { text: lines.join("\n"), stats };
  }
  if (input.quotes.totalFailure) {
    lines.push("⚠️ *行情源拉取失败*（已重试，东方财富 push2 不可用），本条为兜底提示，*未产生判定*。");
    lines.push(`清单 ${stats.total} 只（来自 ${escMd(input.snapshotFileName ?? "快照")}，基于 ${escMd(input.snapshot.asOf)} 收盘）：`);
    for (const r of rows) lines.push(`· ${escMd(r.code)} ${escMd(r.name)}：行情缺失`);
    lines.push("请人工核对开盘价，或稍后以 --force 补跑。");
    lines.push("");
    lines.push(`数据源：${escMd(QUOTE_SOURCE)}`);
    return { text: lines.join("\n"), stats };
  }

  lines.push(`候选 ${stats.total} 只｜C2 READY ${stats.ready}｜行情 ${input.quotes.quotes.size}/${stats.total}｜BUY ${stats.buy}｜NO_FILL ${stats.noFill}｜SKIP ${stats.skip}｜追涨命中 ${stats.chaseHit}`);
  lines.push("");

  const buys = rows.filter((r) => r.kind === "BUY");
  lines.push("*✅ 低吸 BUY*");
  if (!buys.length) lines.push("· 无");
  for (const r of buys) {
    lines.push(`· ${escMd(r.code)} ${escMd(r.name)}：开盘 ${boldPx(r.open)} → 低吸 entry=${boldPx(r.entry)} / 止损=${boldPx(r.stop)}${chaseNote(r)}`);
  }
  lines.push("");

  const chases = rows.filter((r) => r.chaseHit);
  lines.push("*🚀 追涨标记（open ∈ [trigger, maxChase]）*");
  if (!chases.length) lines.push("· 无");
  for (const r of chases) {
    lines.push(`· ${escMd(r.code)} ${escMd(r.name)}：开盘 ${boldPx(r.open)} ∈ ${boldPx(r.chase?.trigger)}–${boldPx(r.chase?.maxChase)}（低吸判定 ${r.kind}）`);
  }
  lines.push("");

  const giveUps = rows.filter((r) => r.kind === "NO_FILL" || r.kind === "SKIP");
  lines.push("*⛔ 放弃名单*");
  if (!giveUps.length) lines.push("· 无");
  for (const r of giveUps) {
    const why = r.kind === "NO_FILL" ? "开盘价不在 [BL,BU]" : `SKIP · ${r.reason ?? ""}`;
    lines.push(`· ${escMd(r.code)} ${escMd(r.name)}：${r.kind} ${escMd(why)}（开盘 ${f2(r.open)}）${chaseNote(r)}`);
  }
  lines.push("");

  const abnormal = rows.filter((r) => ["MISSING_QUOTE", "OLD_PLAN", "NO_PLAN"].includes(r.kind));
  if (abnormal.length) {
    lines.push("*⚠️ 异常 / 数据缺失（不静默省略）*");
    for (const r of abnormal) lines.push(`· ${escMd(r.code)} ${escMd(r.name)}：${escMd(r.reason ?? r.kind)}`);
    lines.push("");
  }
  lines.push(`快照：${escMd(input.snapshotFileName ?? "—")}（基于 ${escMd(input.snapshot.asOf)} 收盘，nextTradeDate ${escMd(input.snapshot.nextTradeDate)}）`);
  lines.push(`数据源：${escMd(QUOTE_SOURCE)}；判定：evaluateC2Open(plan, open1)`);

  // Telegram 单条上限 4096 字符；超长时截断并明示（仍不是空报）。
  let text = lines.join("\n");
  if (text.length > 3900) {
    text = text.slice(0, 3900) + "\n\n⚠️ 内容过长已截断，完整明细见 logs/。";
  }
  return { text, stats };
}
