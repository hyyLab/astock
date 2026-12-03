"use client";

// ============================================================
// V2.1 第 1 步 · T+1 9:25「开盘价判定」（纯前端，不新增 API / 不动数据库）
//
// 低吸：调用 evaluateC2Open(c2Plan, open)。止损里的 low 是 T 日（涨停日）最低价，
//   σ / ATR14 也取 T 日值，三者都已写进 c2Plan，9:25 只需要开盘价这一个输入。
//   （此前按「T+1 当日最低价用 open 暂代」传参，会让 S = open×0.99，止损只比入场低 1%，
//    二次 SKIP 几乎必然触发；与 C2 规格 S=max(entry×(1−1.5σ), low_T×0.99) 不符。）
// 追涨：BuyPlan 的 trigger / maxChase，开盘价落入区间即显示「追涨」标记，
//   与低吸判定并列。事件候选类型本身不含 BuyPlan，由 PicksView 按 stockCode
//   从趋势候选 p.plans 里纯前端关联「突破追涨」计划传入（无后端改动）。
// 手动覆盖：defaultOpen 为后续自动拉取预留；本期只做手动输入，不传该 prop。
// ============================================================

import { useId, useState } from "react";
import { evaluateC2Open, type C2OpenEvaluation, type C2Plan } from "@/backtest/limitUpPlaybookC2";
import type { BuyPlan } from "@/backtest/tomorrowPicks";

const f2 = (x: number | null | undefined) => (x == null ? "—" : x.toFixed(2));

export interface OpenVerdictSectionProps {
  /** 当前 READY 的 C2 低吸计划（调用方保证 status==="READY"）。 */
  c2Plan: C2Plan;
  /** 同股票趋势候选已有的「突破追涨」BuyPlan（trigger / maxChase）。 */
  buyPlan?: BuyPlan | null;
  /** 后续自动拉取的 T+1 开盘价基准；本期只做手动输入，不传。 */
  defaultOpen?: number;
}

export default function OpenVerdictSection({
  c2Plan, buyPlan, defaultOpen,
}: OpenVerdictSectionProps) {
  const inputId = useId();
  // 不写 useState<string> 泛型：沙盒里 react 被 ambient 通配声明成 any 时，
  // 带类型参数的调用会误报 TS2347；类型由初值推断即可（string）。
  const [openText, setOpenText] = useState(
    defaultOpen != null && Number.isFinite(defaultOpen) ? String(defaultOpen) : "",
  );

  // 防御：非 READY 计划不渲染输入区（调用方已把关，这里兜底）。
  if (c2Plan.status !== "READY") return null;

  const o = Number(openText);
  // 只要输入了可解析的数字就实时判定；0 / 负数交给 evaluateC2Open
  // 自己返回 SKIP「T+1开盘价无效」，不在 UI 层提前吞掉。
  const hasInput = openText.trim() !== "" && Number.isFinite(o);

  const verdict: C2OpenEvaluation | null = hasInput ? evaluateC2Open(c2Plan, o) : null;

  const trigger = buyPlan?.trigger ?? null;
  const maxChase = buyPlan?.maxChase ?? null;
  const chaseReady = trigger !== null && maxChase !== null;
  const chaseHit = hasInput && chaseReady && o >= trigger && o <= maxChase;
  const manualOverride = defaultOpen != null && openText.trim() !== "" && o !== defaultOpen;

  // 配色按任务书字面：BUY 绿 / NO_FILL 灰 / SKIP 黄。
  // 注意本系统是「红涨绿跌」（--up 红、--down 绿），这里刻意不复用
  // text-up / text-down 行情语义色，避免把「判定通过」误读成行情涨跌。
  const lowBuy = (() => {
    if (!verdict) return <span className="text-dim">输入开盘价后显示低吸判定</span>;
    if (verdict.status === "BUY") {
      return (
        <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 font-medium text-emerald-400">
          ✓ 低吸 entry={f2(verdict.entry)} / 止损={f2(verdict.stop)}
        </span>
      );
    }
    if (verdict.status === "NO_FILL") {
      return (
        <span className="rounded bg-subtle px-1.5 py-0.5 text-dim">
          开盘价不在 [BL,BU]，放弃
          <span className="ml-1">（{f2(c2Plan.BL)} – {f2(c2Plan.BU)}）</span>
        </span>
      );
    }
    return (
      <span className="rounded bg-yellow-500/10 px-1.5 py-0.5 text-yellow-400">
        SKIP · {verdict.reason ?? "低吸条件不满足"}
      </span>
    );
  })();

  const chase = (() => {
    if (!chaseReady) {
      return <span className="text-dim">追涨：无可用 BuyPlan（同股票无突破追涨计划）</span>;
    }
    if (!hasInput) {
      return <span className="text-dim">追涨：输入开盘价后判定（{f2(trigger)} – {f2(maxChase)}）</span>;
    }
    if (chaseHit) {
      return (
        <span className="rounded bg-gold/15 px-1.5 py-0.5 font-medium text-gold">
          追涨 · 开盘价 {f2(o)} ∈ [{f2(trigger)}, {f2(maxChase)}]
        </span>
      );
    }
    return (
      <span className="text-dim">
        追涨：开盘价不在 [{f2(trigger)}, {f2(maxChase)}]
        {buyPlan?.available === false && <span className="text-warn"> · 该计划当前标记不可用</span>}
      </span>
    );
  })();

  return (
    <div className="mt-1 rounded border border-border bg-subtle/30 px-2 py-1.5 text-[11px]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold">开盘价判定</span>
        <label htmlFor={inputId} className="text-dim">T+1 9:25 开盘价</label>
        <input
          id={inputId}
          type="number"
          inputMode="decimal"
          step="0.01"
          min="0"
          value={openText}
          onChange={(e) => setOpenText(e.target.value)}
          placeholder="输入开盘价"
          aria-label="T+1 开盘价"
          className="w-24 rounded border border-border bg-card px-1.5 py-0.5 tabular-nums outline-none focus:border-gold"
        />
        {manualOverride && <span className="rounded bg-warn/10 px-1.5 py-0.5 text-warn">手动覆盖</span>}
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-2">{lowBuy}{chase}</div>
    </div>
  );
}
