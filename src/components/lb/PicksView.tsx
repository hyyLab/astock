"use client";

// ============================================================
// 明日选股：趋势战法 A/C/D 在最新收盘后的候选 + 三种买法价位
//   水下低吸（回落到昨收下方支撑区）/ 横盘低吸（箱体下沿缩量）/ 突破追涨（放量站上触发价）
// 数据：/api/picks（规则与回测同一套 select()，买法价位为规则推导，未经回测）
// ============================================================

import { useEffect, useState } from "react";
import { RefreshCw, Crosshair, AlertTriangle, ChevronDown, ChevronUp } from "lucide-react";
import type { TomorrowPicksResult, TomorrowPick, BuyPlan } from "@/backtest/tomorrowPicks";
import OpenVerdictSection from "@/components/lb/OpenVerdictSection";
import { sentimentStage } from "@/lib/calc/sentiment";

const f2 = (x: number | null | undefined) => (x == null ? "—" : x.toFixed(2));
const pct0 = (x: number | null | undefined) => (x == null ? "N/A" : (x * 100).toFixed(0) + "%");

function regimeCls(r: string) {
  return r === "强" ? "bg-up text-white" : r === "弱" ? "bg-down text-white" : "bg-gold text-white";
}

function PlanBox({ plan, preferred }: { plan: BuyPlan; preferred: boolean }) {
  const price = plan.trigger !== null ? `站上 ${f2(plan.trigger)}` : plan.zoneLow !== null ? `${f2(plan.zoneLow)} – ${f2(plan.zoneHigh)}` : "—";
  return (
    <div className={`rounded border p-2 ${preferred ? "border-gold bg-gold/5" : "border-border bg-subtle/40"} ${plan.available ? "" : "opacity-60"}`}>
      <div className="flex items-center justify-between text-[12px]">
        <span className="font-medium">{plan.mode}{preferred && <span className="ml-1 text-gold">★ 首选</span>}</span>
        <span className={plan.available ? "text-up" : "text-dim"}>{plan.available ? "可用" : "不可用"}</span>
      </div>
      {plan.available ? (
        <>
          <div className="mt-1 grid grid-cols-2 gap-x-2 text-[11px] tabular-nums">
            <span className="text-dim">{plan.trigger !== null ? "触发价" : "买入区间"}</span><span className="text-right font-medium">{price}</span>
            {plan.maxChase !== null && (<><span className="text-dim">最高追价</span><span className="text-right">{f2(plan.maxChase)}</span></>)}
            <span className="text-dim">止损（收盘）</span><span className="text-right text-down">{f2(plan.stop)}</span>
            <span className="text-dim">风险幅度</span><span className="text-right">{plan.riskPct == null ? "—" : plan.riskPct.toFixed(1) + "%"}</span>
          </div>
          <div className="mt-1.5 text-[11px] leading-relaxed">
            <div className="text-dim">买入条件（价位 / 时间，可直接核对）</div>
            {plan.when.map((w, i) => <div key={i}>· {w}</div>)}
            {plan.manualChecks?.length > 0 && (
              <div className="mt-1 rounded border border-warn/40 bg-warn/5 px-1.5 py-1">
                <div className="font-semibold text-warn">需人工确认（系统不检查，不是自动信号）</div>
                {plan.manualChecks.map((w, i) => <div key={i} className="font-medium">· {w}</div>)}
              </div>
            )}
            <div className="mt-1 text-dim">放弃条件</div>
            {plan.skipIf.map((w, i) => <div key={i} className="text-fg2">· {w}</div>)}
          </div>
        </>
      ) : (
        <div className="mt-1 text-[11px] leading-relaxed text-dim">{plan.reason}</div>
      )}
    </div>
  );
}

function PickCard({ p }: { p: TomorrowPick }) {
  const [open, setOpen] = useState(p.rank === 1 && !p.watchOnly);
  const best = p.plans.find((x) => x.mode === p.preferred);
  const headline = !best ? "今日只观察" : best.trigger !== null ? `站上 ${f2(best.trigger)} 追，≤${f2(best.maxChase)}` : `${f2(best.zoneLow)}–${f2(best.zoneHigh)} 低吸`;
  return (
    <div className="rounded border border-border bg-card">
      <button onClick={() => setOpen(!open)} className="flex w-full flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left text-[12px] hover:bg-subtle">
        <span className="w-24 shrink-0 font-medium">
          <a href={`#/stock/${p.stockCode}`} onClick={(e) => e.stopPropagation()} className="hover:text-gold">{p.stockName}</a>
          <span className="ml-1 text-[10px] text-dim">{p.stockCode}</span>
        </span>
        <span className="w-16 shrink-0 tabular-nums">{f2(p.close)}</span>
        <span className={`w-14 shrink-0 tabular-nums ${p.changePct > 0 ? "text-up" : p.changePct < 0 ? "text-down" : "text-dim"}`}>{p.changePct > 0 ? "+" : ""}{p.changePct.toFixed(2)}%</span>
        <span className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] ${p.preferred ? "bg-gold/15 text-gold" : "bg-subtle text-dim"}`}>{p.preferred ?? "观察"}</span>
        <span className="flex-1 truncate tabular-nums">{headline}{best?.stop != null && <span className="text-dim"> · 止损 {f2(best.stop)}</span>}</span>
        <span className="shrink-0 text-dim">{open ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}</span>
      </button>
      {open && (
        <div className="space-y-2 border-t border-border/60 px-3 py-2">
          <div className="text-[11px] text-dim">
            {p.setup}{p.themes.length ? " · 题材 " + p.themes.join("/") : p.industry ? " · 行业 " + p.industry : ""} · MA5/10/20/60 {f2(p.ma5)}/{f2(p.ma10)}/{f2(p.ma20)}/{f2(p.ma60)} · ATR {p.atrPct.toFixed(1)}% · 涨停价 {f2(p.limitUpPrice)} · 建议单票 {p.positionPct}%
          </div>
          {p.watchReason && <div className="flex items-center gap-1 text-[11px] text-warn"><AlertTriangle className="h-3 w-3" />{p.watchReason}</div>}
          <div className="text-[11px] leading-relaxed">{p.reasons.map((r, i) => <div key={i}>· {r}</div>)}</div>
          <div className="grid gap-2 md:grid-cols-3">{p.plans.map((pl) => <PlanBox key={pl.mode} plan={pl} preferred={pl.mode === p.preferred} />)}</div>
          <div className="text-[11px] leading-relaxed">
            <div className="text-dim">卖出规则</div>
            {p.exitRules.map((r, i) => <div key={i}>· {r}</div>)}
          </div>
        </div>
      )}
    </div>
  );
}


function EventCandidateCard({ c, defaultOpen, buyPlan }: {
  c: TomorrowPicksResult["eventCandidates"][number];
  /** 后续自动拉取 T+1 开盘价预留接口；本期只做手动输入，PicksView 不传。 */
  defaultOpen?: number;
  /** 同股票趋势候选的「突破追涨」BuyPlan，用于追涨标记（纯前端关联）。 */
  buyPlan?: BuyPlan | null;
}) {
  const gradeClass = c.c1Grade === "A" ? "text-up" : c.c1Grade === "UNKNOWN" ? "text-warn" : "text-fg2";
  return (
    <div className="rounded border border-border bg-card px-3 py-2 text-[12px]">
      <div className="flex flex-wrap items-center gap-2">
        <a href={`#/stock/${c.stockCode}`} className="font-medium hover:text-gold">{c.stockName}</a>
        <span className="text-dim">{c.stockCode}</span><span className="rounded bg-subtle px-1.5 py-0.5">{c.eventKind}</span>
        <span className={`font-semibold tabular-nums ${gradeClass}`}>C1 {c.c1Grade}{c.c1Score === null ? "" : ` · ${c.c1Score}/${c.c1MaxScore}`}</span>
        {c.skip && <span className="rounded bg-warn/10 px-1.5 py-0.5 text-warn">SKIP</span>}
        {c.watchOnly && <span className="rounded bg-subtle px-1.5 py-0.5 text-dim">观察</span>}
        <span className="ml-auto text-dim">{c.eventDate} · {c.recencyDays === 0 ? "当日" : "前一交易日"}</span>
      </div>
      <div className="mt-1 text-[11px] text-dim">收盘 {f2(c.close)}（{c.changePct >= 0 ? "+" : ""}{c.changePct.toFixed(2)}%）· 涨停价 {f2(c.limitPrice)} · 首封 {c.firstSealTime?.slice(0,5) ?? "缺失"} · 开板 {c.openCount ?? "缺失"}{c.themes.length ? " · 题材 " + c.themes.join("/") : c.industry ? " · 行业 " + c.industry : ""}</div>
      <div className="mt-1 grid grid-cols-2 gap-x-3 gap-y-0.5 text-[11px] text-dim md:grid-cols-4">
        <span>sealRatio: {c.sealRatio === null ? "缺失" : (c.sealRatio * 100).toFixed(2) + "%"}（{c.sealRatioSource}）</span>
        <span>封单因子: {c.sealRatioScore ?? "缺失"}</span><span>开板因子: {c.openCountScore ?? "缺失"}</span>
        <span>首封时间因子: {c.firstSealTimeScore ?? "缺失"}</span><span>ATR14: {c.atr14 === null ? "缺失" : f2(c.atr14)}</span>
        <span>σ: {c.sigma === null ? "缺失" : c.sigma.toFixed(4)}</span>
      </div>
      {c.c2Plan && (
        <div className="mt-1 rounded border border-border bg-subtle/30 px-2 py-1.5 text-[11px]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-semibold">C2 低吸计划</span>
            <span className={c.c2Plan.status === "READY" ? "text-up" : "text-warn"}>{c.c2Plan.status}</span>
            {c.oneWordBoard && <span className="text-warn">一字板排除</span>}
          </div>
          {c.c2Plan.BL !== null && c.c2Plan.BU !== null ? (
            <div className="mt-0.5 grid grid-cols-2 gap-x-3 md:grid-cols-4">
              <span>低吸区间：{f2(c.c2Plan.BL)} – {f2(c.c2Plan.BU)}</span>
              <span>预演入场：{f2(c.c2Plan.previewEntry)}</span>
              <span>止损 S：{f2(c.c2Plan.previewStop)}</span>
              <span>previewTarget：{c.c2Plan.previewTarget ? `${f2(c.c2Plan.previewTarget.lower)} – ${f2(c.c2Plan.previewTarget.upper)}` : "—"}</span>
            </div>
          ) : null}
          <div className="mt-0.5 text-dim">previewTarget 仅展示；T+1 实际开盘价须落入区间并通过第二次止损距离检查。</div>
          {c.c2Plan.skipReasons.map((reason,i)=><div key={i} className="text-warn">· {reason}</div>)}
        </div>
      )}
      {/* c2Plan 为 null 或 status !== READY 的卡不显示开盘价输入区（V2.1 第 1 步） */}
      {c.c2Plan && c.c2Plan.status === "READY" && (
        <OpenVerdictSection
          c2Plan={c.c2Plan}
          buyPlan={buyPlan ?? null}
          defaultOpen={defaultOpen}
        />
      )}
      <div className="mt-1 space-y-0.5 text-[11px] leading-relaxed text-fg2">{c.reasons.map((r,i)=><div key={i}>· {r}</div>)}</div>
    </div>
  );
}

export default function PicksView() {
  const [preset, setPreset] = useState<"optimized" | "baseline">("optimized");
  const [data, setData] = useState<TomorrowPicksResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // /api/picks 202（后台计算中）状态：阶段进度 + 上次结果计算时间
  const [prog, setProg] = useState<{ status: "queued" | "computing"; stage: string; ratio: number } | null>(null);
  const [staleAt, setStaleAt] = useState<string | null>(null);

  const [reloadTick, setReloadTick] = useState(0);
  // setState only inside async callbacks (react-hooks/set-state-in-effect); loading is raised by the triggers below.
  // 202 轮询：服务器返回「后台计算中」时每 2s 重取一次，直到后台队列算完写缓存（200）。
  // 计算在服务端进程内队列执行且分块让出事件循环，本页等待期间其他页面完全不受影响。
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const poll = () => {
      fetch("/api/picks?preset=" + preset)
        .then((r) => r.json())
        .then((j) => {
          if (!alive) return;
          if (j.error) throw new Error(j.error);
          if (j.status === "queued" || j.status === "computing") {
            setProg({ status: j.status, stage: j.stage ?? "", ratio: typeof j.ratio === "number" ? j.ratio : 0 });
            setStaleAt(j.staleComputedAt ?? null);
            if (j.stale) setData((prev) => prev ?? (j.stale as TomorrowPicksResult)); // 有上次结果：先展示，算完自动替换
            timer = setTimeout(poll, 2000);
            return;
          }
          setProg(null); setStaleAt(null);
          if (j.status === "failed") { setError(j.error ?? "后台计算失败"); setLoading(false); return; }
          setData(j); setError(null); setLoading(false);
        })
        .catch((e) => { if (alive) { setError(e.message); setProg(null); setLoading(false); } });
    };
    poll();
    return () => { alive = false; if (timer) clearTimeout(timer); };
  }, [preset, reloadTick]);
  const load = () => { setLoading(true); setProg(null); setReloadTick((x) => x + 1); };
  const choose = (x: "optimized" | "baseline") => { if (x !== preset) { setLoading(true); setProg(null); setPreset(x); } };

  const header = (
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h1 className="flex items-center gap-2 text-base font-semibold"><Crosshair className="h-4 w-4 text-gold" /> 明日选股</h1>
      <div className="flex items-center gap-1 text-[11px]">
        <span className="text-dim">参数预设</span>
        {(["optimized", "baseline"] as const).map((x) => (
          <button key={x} onClick={() => choose(x)} className={`rounded border px-2 py-0.5 ${preset === x ? "border-gold text-gold" : "border-border text-dim hover:bg-subtle"}`}>{x === "optimized" ? "优化版" : "基线版"}</button>
        ))}
      </div>
    </div>
  );

  if (loading && !data) return (
    <div className="space-y-3">{header}
      <div className="flex items-center justify-center gap-2 py-20 text-dim">
        <RefreshCw className="h-4 w-4 animate-spin" />
        <span>选股计算中（读取近 300 个交易日全市场日线，首次约需十几秒；后台执行，其他页面可正常使用）{prog ? ` · ${prog.stage}${prog.ratio > 0 && prog.ratio < 1 ? ` ${Math.round(prog.ratio * 100)}%` : ""}` : "…"}</span>
      </div>
    </div>
  );
  if (error || !data) return <div className="space-y-3">{header}<div className="py-20 text-center text-dim">加载失败：{error}<button onClick={load} className="ml-2 rounded border border-border px-2 py-0.5 hover:bg-subtle">重试</button></div></div>;

  const groups = data.summary.map((s) => ({ s, picks: data.picks.filter((p) => p.strategy === s.strategy) }));
  // 追涨判定复用「卡上已有」的 BuyPlan（PlanBox 的 trigger / maxChase）：
  // 事件候选类型本身不含 BuyPlan，这里按 stockCode 纯前端关联趋势候选的
  // 「突破追涨」计划，不新增 API、不改后端类型、不动数据库。
  const chaseByCode = new Map<string, BuyPlan>();
  for (const p of data.picks) {
    const plan = p.plans.find((x) => x.mode === "突破追涨" && x.trigger !== null && x.maxChase !== null);
    if (plan && !chaseByCode.has(p.stockCode)) chaseByCode.set(p.stockCode, plan);
  }
  const temp = data.market.sentimentTemperature;
  const prevTemp = data.market.sentimentTemperaturePrev;
  const delta = data.market.sentimentTemperatureDelta;
  const stageText = temp === null || !Number.isFinite(temp)
    ? (data.market.sentimentStage ?? "N/A")
    : sentimentStage(temp);
  // 展示层仓位参考，纯文案：不回写 market，也不参与任何选股/判定计算。
  const positionNote = stageText === "极强" ? "情绪极热，逐步兑现、控制总仓"
    : stageText === "高潮" ? "情绪过热，注意仓位"
      : stageText === "升温" ? "情绪升温，按计划控制节奏"
        : stageText === "修复" ? "情绪修复，小仓试错为主"
          : "情绪冰点，谨慎出手";
  return (
    <div className="space-y-3">
      {header}
      {prog && data && (
        <div className="flex items-center gap-2 rounded border border-gold/40 bg-gold/5 px-3 py-1.5 text-[12px] text-gold">
          <RefreshCw className="h-3.5 w-3.5 shrink-0 animate-spin" />
          <span>后台正在用最新数据重新计算（{prog.stage}{prog.ratio > 0 && prog.ratio < 1 ? ` ${Math.round(prog.ratio * 100)}%` : ""}）·{staleAt ? ` 以下为 ${new Date(staleAt).toLocaleString()} 计算的上次结果` : " 以下为上次结果"}，算完自动替换</span>
        </div>
      )}
      <section className="rounded border border-border bg-card p-3">
        <div className="flex flex-wrap items-center gap-2 text-[12px]">
          <span className={`rounded px-2 py-0.5 text-[12px] font-medium ${regimeCls(data.market.regime)}`}>市场{data.market.regime}</span>
          <span>{data.nextTradeDate}{data.nextTradeDateSource === "inferred" ? "（推断）" : ""}（基于 {data.asOf} 收盘）</span>
          <span className="text-dim">5日平均宽度 {pct0(data.market.breadth5)} · 今日 {pct0(data.market.breadth)} · 涨停 {data.market.limitUpCount ?? "N/A"} · 炸板率 {pct0(data.market.brokenRate)}</span>
          <span>情绪温度 {temp === null ? "N/A" : f2(temp)}° · 阶段 {stageText} · 较昨日 {delta === null ? "N/A" : `${delta > 0 ? "+" : ""}${f2(delta)}°`}{prevTemp !== null ? `（昨日 ${f2(prevTemp)}°）` : ""}</span>
          <span className="ml-auto font-medium">总仓上限 {data.market.maxTotalPositionPct}%</span>
        </div>
        <div className="mt-1.5 text-[12px] leading-relaxed">{data.market.advice.map((a, i) => <div key={i}>· {a}</div>)}</div>
        <div className="mt-1 text-[11px] text-dim">情绪仪表盘（仅展示，不参与判定）：{positionNote}</div>
      </section>

      {groups.map(({ s, picks }) => (
        <section key={s.strategy} className="space-y-1.5">
          <header className="flex flex-wrap items-baseline gap-2 text-[13px] font-medium">
            {s.strategyName}<span className="text-[11px] font-normal text-dim">{s.note}</span>
          </header>
          {s.backtest && <div className="text-[11px] text-dim">{s.backtest}</div>}
          {picks.length ? picks.map((p) => <PickCard key={p.strategy + p.stockCode} p={p} />) : <div className="rounded border border-dashed border-border px-3 py-2 text-[12px] text-dim">今日无候选</div>}
        </section>
      ))}


      <section className="space-y-1.5">
        <header className="flex flex-wrap items-baseline gap-2 text-[13px] font-medium">涨停/触板事件补充候选<span className="text-[11px] font-normal text-dim">独立于趋势 A/C/D；C1 V2.1 封板质量分级</span></header>
        <div className="rounded border border-border bg-card px-3 py-2 text-[11px] text-dim">
          C1 覆盖：候选 {data.eventCoverage.candidateCount}（当日封板 {data.eventCoverage.sealedCandidateCount ?? "—"}，以下按当日封板统计）· sealRatio 直接可用 {data.eventCoverage.directAvailable} · 缺失 {data.eventCoverage.directMissing}
          （覆盖率 {(data.eventCoverage.directCoverageRate*100).toFixed(1)}% / 缺失率 {(data.eventCoverage.directMissingRate*100).toFixed(1)}%）
          · 代理启用 {data.eventCoverage.proxyActivated ? "是" : "否"} · 代理可用 {data.eventCoverage.proxyEligible} · 代理使用 {data.eventCoverage.proxyUsed} · 未解决 {data.eventCoverage.unresolved}
          <br />ATR14 可用 {data.eventCoverage.atrAvailable}/{data.eventCoverage.candidateCount} · σ 可用 {data.eventCoverage.sigmaAvailable}/{data.eventCoverage.candidateCount}
        </div>
        {(data.eventCandidates ?? []).length ? data.eventCandidates.map(c => <EventCandidateCard key={c.eventDate+c.stockCode} c={c} buyPlan={chaseByCode.get(c.stockCode) ?? null} />)
          : <div className="rounded border border-dashed border-border px-3 py-2 text-[12px] text-dim">当前窗口无事件候选</div>}
      </section>

      <section className="rounded border border-border bg-card p-3 text-[11px] leading-relaxed text-dim">
        {data.notes.map((n, i) => <div key={i}>· {n}</div>)}
      </section>
    </div>
  );
}
