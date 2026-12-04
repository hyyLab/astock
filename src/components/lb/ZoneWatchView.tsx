"use client";

// ============================================================
// 低吸区间盘中监控（#/zone-watch）
//   /api/picks 的明日候选区间 × IntradaySnap 实时快照，由 /api/zone-watch 后端 join。
//   每 60 秒轮询；采样器 2 分钟一轮，所以刷新频率 ≠ 数据更新频率（顶部标采样时刻）。
//   一字板 / C2 SKIP 候选单独「观察模式」区，不参与普通低吸排序。
// ============================================================

import { useEffect, useState } from "react";
import { AlertTriangle, Crosshair, Eye, RefreshCw } from "lucide-react";
import type { ZoneWatchData, ZoneWatchRow } from "@/lib/services/zoneWatch";

const REFRESH_MS = 60_000;
const f2 = (x: number | null | undefined) => (x == null ? "—" : x.toFixed(2));
const signed = (x: number | null | undefined, digits = 2, suffix = "") =>
  x == null ? "—" : `${x >= 0 ? "+" : ""}${x.toFixed(digits)}${suffix}`;
const chgCls = (x: number) => (x > 0 ? "text-up" : x < 0 ? "text-down" : "text-dim");

function ZoneTable({ rows, watch, emptyText }: {
  rows: ZoneWatchRow[];
  watch?: boolean;
  emptyText: string;
}) {
  return (
    <div className="lb-scroll overflow-x-auto rounded border border-border bg-card">
      <table className="w-full min-w-[980px] text-left text-[12px]">
        <thead className={watch ? "bg-warn/5" : "bg-subtle/60"}>
          <tr className="border-b border-border text-[11px] font-normal text-dim">
            <th className="py-2 pr-2 font-normal">代码 / 名称</th>
            <th className="py-2 pr-2 font-normal">战法标签</th>
            <th className="py-2 pr-2 text-right font-normal">区间下沿</th>
            <th className="py-2 pr-2 text-right font-normal">区间上沿</th>
            <th className="py-2 pr-2 text-right font-normal">当前价</th>
            <th className="py-2 pr-2 text-right font-normal">距下沿</th>
            <th className="py-2 pr-2 text-right font-normal">距上沿</th>
            <th className="py-2 pr-2 text-right font-normal">当日涨跌幅</th>
            <th className="py-2 pr-2 font-normal">状态 / 快照</th>
          </tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr><td colSpan={9} className="py-10 text-center text-dim">{emptyText}</td></tr>
          ) : rows.map((r) => (
            <tr
              key={`${r.stockCode}:${r.strategyLabel}:${r.zoneLow}`}
              className="border-b border-border/50 last:border-0 hover:bg-subtle/50"
            >
              <td className="py-1.5 pr-2">
                <a href={`#/stock/${r.stockCode}`} className="font-medium hover:text-gold">{r.stockName}</a>
                <span className="ml-1.5 text-[10px] tabular-nums text-dim">{r.stockCode}</span>
              </td>
              <td className="py-1.5 pr-2">
                <span className={`rounded px-1.5 py-0.5 ${
                  r.watchMode ? "bg-warn/10 text-warn"
                    : r.strategyKind === "event" ? "bg-gold/15 text-gold"
                      : "bg-subtle text-fg2"
                }`}>{r.strategyLabel}</span>
                {r.preferred && <span className="ml-1 text-gold">★</span>}
              </td>
              <td className="py-1.5 pr-2 text-right tabular-nums">{f2(r.zoneLow)}</td>
              <td className="py-1.5 pr-2 text-right tabular-nums">{f2(r.zoneHigh)}</td>
              <td className={`py-1.5 pr-2 text-right font-medium tabular-nums ${r.inZone ? "text-gold" : ""}`}>
                {f2(r.price)}
              </td>
              <td className="py-1.5 pr-2 text-right tabular-nums">
                <span className={r.distLow >= 0 ? "text-up" : "text-down"}>{signed(r.distLow)}</span>
                <span className="ml-1 text-[10px] text-dim">({signed(r.distLowPct, 2, "%")})</span>
              </td>
              <td className="py-1.5 pr-2 text-right tabular-nums">
                <span className={r.distHigh >= 0 ? "text-up" : "text-down"}>{signed(r.distHigh)}</span>
                <span className="ml-1 text-[10px] text-dim">({signed(r.distHighPct, 2, "%")})</span>
              </td>
              <td className={`py-1.5 pr-2 text-right tabular-nums ${chgCls(r.changePct)}`}>
                {signed(r.changePct, 2, "%")}
              </td>
              <td className="py-1.5 pr-2 text-[11px]">
                {r.watchMode ? <span className="rounded bg-warn/10 px-1.5 py-0.5 text-warn">观察模式</span>
                  : r.inZone ? <span className="font-medium text-gold">区间内</span>
                  : r.distLow >= 0
                    ? <span className="font-medium text-up">区间外 ↑ 现价高于上沿</span>
                    : <span className="font-medium text-down">区间外 ↓ 跌破下沿</span>}
                {r.isSealed && <span className="ml-1 text-up">封板</span>}
                {r.snapAgeMin !== null && r.snapAgeMin > 5 && (
                  <span className="ml-1 text-warn">滞后 {r.snapAgeMin}′</span>
                )}
                {r.note && <div className="mt-0.5 max-w-[300px] text-[10px] leading-relaxed text-warn">· {r.note}</div>}
                {r.stop !== null && <div className="mt-0.5 text-[10px] text-dim">止损 {f2(r.stop)}{r.positionPct !== null ? ` · 建议仓位 ${f2(r.positionPct)}%` : ""}</div>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export default function ZoneWatchView() {
  const [data, setData] = useState<ZoneWatchData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloadTick, setReloadTick] = useState(0);
  const [filter, setFilter] = useState<"all" | "in" | "out" | "watch">("all");

  // 60 秒轮询；卸载 / 手动刷新时 AbortController 取消在途请求，避免竞态覆盖。
  // setState 只放在异步回调里（与 PicksView 的 react-hooks/set-state-in-effect 口径一致）。
  useEffect(() => {
    let alive = true;
    const ac = new AbortController();
    const poll = async () => {
      try {
        const res = await fetch("/api/zone-watch", { cache: "no-store", signal: ac.signal });
        const j = (await res.json()) as ZoneWatchData & { error?: string };
        if (!res.ok || j.error) throw new Error(j.error ?? `HTTP ${res.status}`);
        if (!alive) return;
        setData(j);
        setError(null);
        setLoading(false);
      } catch (e) {
        if (!alive || (e instanceof Error && e.name === "AbortError")) return;
        // 失败保留上一次数据（stale-while-error），只加错误横幅
        setError(e instanceof Error ? e.message : String(e));
        setLoading(false);
      }
    };
    void poll();
    const id = setInterval(() => { void poll(); }, REFRESH_MS);
    return () => { alive = false; ac.abort(); clearInterval(id); };
  }, [reloadTick]);

  const reload = () => { setLoading(true); setReloadTick((x) => x + 1); };

  const header = (
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h1 className="flex items-center gap-2 text-base font-semibold">
        <Crosshair className="h-4 w-4 text-gold" /> 低吸区间盘中监控
      </h1>
      <div className="flex items-center gap-2 text-[11px] text-dim">
        <span>每 60 秒自动刷新 · 采样 2 分钟一轮</span>
        <button onClick={reload} className="flex items-center gap-1 rounded border border-border px-2 py-0.5 hover:bg-subtle">
          <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} /> 刷新
        </button>
      </div>
    </div>
  );

  if (loading && !data) return (
    <div className="space-y-3">{header}
      <div className="flex items-center justify-center gap-2 py-20 text-dim">
        <RefreshCw className="h-4 w-4 animate-spin" />
        <span>读取候选区间与盘中快照…</span>
      </div>
    </div>
  );
  if (error && !data) return (
    <div className="space-y-3">{header}
      <div className="py-20 text-center text-[12px] text-dim">
        加载失败：{error}
        <button onClick={reload} className="ml-2 rounded border border-border px-2 py-0.5 hover:bg-subtle">重试</button>
      </div>
    </div>
  );

  const d = data!;
  return (
    <div className="space-y-3">
      {header}

      {error && (
        <div className="flex items-center gap-2 rounded border border-warn/40 bg-warn/5 px-3 py-1.5 text-[12px] text-warn">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>本次刷新失败（{error}），以下为上次成功结果 · 更新于 {new Date(d.updatedAt).toLocaleTimeString()}</span>
        </div>
      )}

      <section className="rounded border border-border bg-card p-3 text-[12px]">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className={`rounded px-2 py-0.5 font-medium ${d.session.isTrading ? "bg-up text-white" : "bg-subtle text-dim"}`}>
            {d.session.label}
          </span>
          <span>快照 <span className="tabular-nums">{d.tradeDate ?? "—"} {d.pollTs ?? "—"}</span></span>
          {d.snapshotAgeMin !== null && <span className="text-dim">龄 {d.snapshotAgeMin} 分钟</span>}
          <span className="text-dim">
            区间 {d.candidateCount} 条 · <span className="text-gold">区间内 {d.rows.length}</span> · 区间外 {d.outOfZoneCount} · 无报价 {d.noQuoteRows.length} · 观察 {d.watchRows.length}
          </span>
          <span className="ml-auto text-dim">
            {d.picksStatus === "ok" ? `选股基于 ${d.picksAsOf ?? "—"} 收盘`
              : d.picksStatus === "stale" ? "选股结果：上次计算（后台重算中）"
                : "选股结果未就绪"}
            {d.picksNextTradeDate && ` · 适用 ${d.picksNextTradeDate}`}
          </span>
        </div>
        {d.warnings.map((w, i) => (
          <div key={i} className="mt-1.5 flex items-start gap-1.5 text-[11px] text-warn">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" /><span>{w}</span>
          </div>
        ))}
      </section>

      {d.notice && (
        <section className="rounded border border-warn/40 bg-warn/5 px-3 py-2 text-[12px] text-warn">
          {d.notice}
        </section>
      )}

      {(() => {
        const all = [...d.rows, ...d.outOfZoneRows, ...d.watchRows]
          .sort((a, b) => a.distLowPct - b.distLowPct || a.stockCode.localeCompare(b.stockCode));
        const tabs: { id: typeof filter; label: string; count: number }[] = [
          { id: "all", label: "全部", count: all.length },
          { id: "in", label: "区间内", count: d.rows.length },
          { id: "out", label: "区间外", count: d.outOfZoneRows.length },
          { id: "watch", label: "观察模式", count: d.watchRows.length },
        ];
        const shown = filter === "all" ? all
          : filter === "in" ? d.rows
          : filter === "out" ? d.outOfZoneRows
          : d.watchRows;
        return (
          <section className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-1.5">
              {tabs.map((t) => (
                <button
                  key={t.id}
                  onClick={() => setFilter(t.id)}
                  className={`rounded-full px-3 py-1 text-[11px] transition-colors ${
                    filter === t.id ? "bg-gold font-medium text-white" : "border border-border bg-card text-dim hover:bg-subtle"
                  }`}
                >
                  {t.label} <span className="tabular-nums">{t.count}</span>
                </button>
              ))}
              <span className="ml-2 text-[11px] text-dim">
                按距区间下沿由近到远排序 · 距上下沿同时给「元 / 占现价%」· 每行快照时刻可核对
              </span>
            </div>
            <ZoneTable rows={shown} watch={filter === "watch"} emptyText={d.hasSnapshot ? "该分类下暂无候选" : "当日无盘中采样数据，无法判定区间"} />
          </section>
        );
      })()}

      {d.noQuoteRows.length > 0 && (
        <section className="space-y-1">
          <header className="text-[13px] font-medium">无实时报价（未参与判定）
            <span className="ml-2 text-[11px] font-normal text-dim">采样器只覆盖异动宇宙，温吞低吸股可能当日无一条快照</span>
          </header>
          <div className="rounded border border-dashed border-border bg-card px-3 py-2 text-[11px] leading-relaxed text-dim">
            {d.noQuoteRows.map((r, i) => (
              <div key={`${r.stockCode}:${r.strategyLabel}:${i}`}>
                · <a href={`#/stock/${r.stockCode}`} className="hover:text-gold">{r.stockName}</a>
                <span className="ml-1 tabular-nums">{r.stockCode}</span> · {r.strategyLabel} · 区间 {f2(r.zoneLow)}–{f2(r.zoneHigh)}
                {r.note && <span className="text-warn"> · {r.note}</span>}
              </div>
            ))}
          </div>
        </section>
      )}

      <section className="rounded border border-border bg-card p-3 text-[11px] leading-relaxed text-dim">
        · 区间来源：#/picks 的明日候选（趋势 A/C/D 的低吸 BuyPlan + C1/C2 事件候选的 [BL, BU]），与选股页同源、不重算。
        <br />· 现价来源：IntradaySnap（腾讯全市场快照，交易时段每 2 分钟采样一轮；仅异动宇宙入库）。
        <br />· 本页只做展示与区间位置核对，不产生买卖信号；区间需人工确认条件（见选股页 BuyPlan.when / manualChecks）。
      </section>
    </div>
  );
}


