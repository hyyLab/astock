// ============================================================
// 低吸区间盘中监控：/api/picks 的候选区间 × IntradaySnap 最新报价
//
// 数据源
//   候选区间：复用 /api/picks 的缓存 key（picks:v4:* / picks:last:v4:*），
//             不在本服务里重跑 getTomorrowPicks（近 300 日全市场日线，十几秒）。
//   实时报价：IntradaySnap（调度器每 2 分钟写入，仅「异动宇宙」子集）。
//
// 缓存：cachedTtl(key, 30s)。key 内含最新 pollTs 与 picksKey，采样推进或
//       采集版本变化自动换 key，新数据不会被 30s TTL 藏住（与 picks:v4 同思路）。
// ============================================================

import { db } from "@/lib/db";
import { cacheGetTtl, cachedTtl } from "@/lib/cache";
import { collectVersion } from "@/lib/dataVersion";
import { bjDateStr, bjHHMM, bjNow, sessionInfo } from "@/lib/calc/intradayMoves";
import type { TomorrowPicksResult, BuyPlan } from "@/backtest/tomorrowPicks";
import type { TrendPresetId } from "@/backtest/trendBacktest";

const PICKS_TTL_MS = 30 * 60_000;          // 与 /api/picks 一致
const PICKS_STALE_TTL_MS = 24 * 60 * 60_000;
const ZONE_TTL_MS = 30_000;                // 与 getIntraday() 一致
const POLL_INTERVAL_MIN = 2;
const STALE_AFTER_MIN = 5;                 // 采样超过 5 分钟没推进视为延迟

const r2 = (x: number) => Math.round(x * 100) / 100;
const hhmmToMin = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

export interface ZoneWatchSession {
  phase: string;
  label: string;
  isTradingDay: boolean;
  inPollWindow: boolean;
  isTrading: boolean;
}

export type ZoneStrategyKind = "trend" | "event";

/** 一条展开后的「候选 × 低吸区间」定义（未 join 行情）。 */
export interface ZoneDef {
  stockCode: string;
  stockName: string;
  strategyLabel: string;       // 趋势 A/C/D 或 C1 分级 + 买法
  strategyKind: ZoneStrategyKind;
  zoneLow: number;
  zoneHigh: number;
  stop: number | null;
  positionPct: number | null;
  preferred: boolean;
  oneWordBoard: boolean;
  watchMode: boolean;          // 一字板 / C2 非 READY → 观察模式，不参与普通排序
  note: string | null;
}

export interface ZoneWatchRow extends ZoneDef {
  price: number;
  changePct: number;
  distLow: number;             // price - zoneLow（元，正数=在区间上方）
  distHigh: number;            // zoneHigh - price（元，正数=在区间下方）
  distLowPct: number;          // 距下沿 / 现价（%）
  distHighPct: number;         // 距上沿 / 现价（%）
  inZone: boolean;             // zoneLow <= price <= zoneHigh
  isSealed: boolean;
  pollTs: string;              // 该行实际使用的快照时刻（可能与全局最新轮不同）
  snapAgeMin: number | null;
}

export interface ZoneNoQuoteRow {
  stockCode: string;
  stockName: string;
  strategyLabel: string;
  zoneLow: number;
  zoneHigh: number;
  note: string | null;
}

export interface ZoneWatchData {
  updatedAt: string;
  session: ZoneWatchSession;
  tradeDate: string | null;       // 最新采样交易日
  pollTs: string | null;          // 全局最新一轮采样时刻
  snapshotAgeMin: number | null;
  hasSnapshot: boolean;
  snapshotStale: boolean;
  picksStatus: "ok" | "stale" | "missing";
  picksAsOf: string | null;
  picksNextTradeDate: string | null;
  picksComputedAt: string | null;
  dateMismatch: boolean;
  candidateCount: number;         // 展开后的区间条数
  rows: ZoneWatchRow[];           // 主表：非观察模式 + 现价落在区间内
  watchRows: ZoneWatchRow[];      // 观察模式（一字板 / C2 SKIP）
  outOfZoneRows: ZoneWatchRow[];  // 有报价但不在区间内（前端可筛选查看）
  outOfZoneCount: number;         // 有报价但不在区间内（不展示，仅计数）
  noQuoteRows: ZoneNoQuoteRow[];  // 当日无采样，未参与判定
  warnings: string[];
  notice: string | null;          // 空态主提示
}

interface PicksInfo {
  result: TomorrowPicksResult | null;
  status: "ok" | "stale" | "missing";
  computedAt: string | null;
  key: string;
}

/**
 * 只读 /api/picks 的缓存结果：正常命中 → 上次结果（202 后台重算期间）→ 缺失。
 * 故意不调用 ensurePicksJob：本页每分钟轮询，不能把 13s 的全市场计算反复排队。
 */
async function readPicks(preset: TrendPresetId, next?: string): Promise<PicksInfo> {
  const [latest, version] = await Promise.all([
    db.$queryRawUnsafe<Array<{ d: string | null }>>('SELECT MAX("tradeDate") AS d FROM "DailyBarAll"'),
    collectVersion(),
  ]);
  const key = `picks:v4:${preset}:${latest[0]?.d ?? ""}:${version}:${next ?? ""}`;
  const hit = cacheGetTtl<TomorrowPicksResult>(key, PICKS_TTL_MS);
  if (hit) return { result: hit, status: "ok", computedAt: null, key };

  const staleKey = `picks:last:v4:${preset}:${next ?? ""}`;
  const stale = cacheGetTtl<{ result: TomorrowPicksResult; computedAt: string }>(staleKey, PICKS_STALE_TTL_MS);
  if (stale?.result) {
    return { result: stale.result, status: "stale", computedAt: stale.computedAt, key };
  }
  return { result: null, status: "missing", computedAt: null, key };
}

/** 趋势候选：只取「可用且有低吸区间」的 BuyPlan；突破追涨（trigger 非空）不进本页。 */
function trendZone(p: TomorrowPicksResult["picks"][number], pl: BuyPlan): ZoneDef | null {
  if (!pl.available || pl.trigger !== null || pl.zoneLow === null || pl.zoneHigh === null) return null;
  return {
    stockCode: p.stockCode,
    stockName: p.stockName,
    strategyLabel: `${p.strategyName} · ${pl.mode}`,
    strategyKind: "trend",
    zoneLow: pl.zoneLow,
    zoneHigh: pl.zoneHigh,
    stop: pl.stop,
    positionPct: p.positionPct,
    preferred: pl.mode === p.preferred,
    oneWordBoard: false,
    watchMode: false,
    note: null,
  };
}

/** 事件候选：C2 的 [BL, BU] 即低吸区间；一字板与 C2 SKIP 一律进观察模式。 */
function eventZone(c: TomorrowPicksResult["eventCandidates"][number]): ZoneDef | null {
  const plan = c.c2Plan;
  if (!plan || plan.BL === null || plan.BU === null) return null;
  const oneWord = c.oneWordBoard || plan.oneWordBoard;
  const skipped = plan.status !== "READY";
  const watchMode = oneWord || skipped;
  const note = oneWord
    ? "一字板 low 为涨停价，区间口径重做中，仅供观察"
    : skipped
      ? `C2 ${plan.status}：${plan.skipReasons.join("、") || "不参与低吸判定"}`
      : null;
  return {
    stockCode: c.stockCode,
    stockName: c.stockName,
    strategyLabel: `C1 ${c.c1Grade} · C2低吸${c.eventKind === "炸板" ? " · 炸板" : ""}`,
    strategyKind: "event",
    // 一字板时 C2 区间倒挂（BU < BL），buildZones 会把 zoneHigh < zoneLow 的丢掉——
    // 观察标的也要可见，这里取 min/max 保住展示（note 已注明仅供观察）。
    zoneLow: Math.min(plan.BL, plan.BU),
    zoneHigh: Math.max(plan.BL, plan.BU),
    stop: plan.previewStop,
    positionPct: null,
    preferred: false,
    oneWordBoard: oneWord,
    watchMode,
    note,
  };
}

function buildZones(picks: TomorrowPicksResult): ZoneDef[] {
  const zones: ZoneDef[] = [];
  const seen = new Set<string>();
  const push = (z: ZoneDef | null) => {
    if (!z) return;
    if (![z.zoneLow, z.zoneHigh].every((v) => Number.isFinite(v) && v > 0) || z.zoneHigh < z.zoneLow) return;
    const k = `${z.stockCode}:${z.strategyLabel}:${z.zoneLow}:${z.zoneHigh}`;
    if (seen.has(k)) return;      // 同股同战法同区间只留一条
    seen.add(k);
    zones.push(z);
  };
  for (const p of picks.picks ?? []) for (const pl of p.plans ?? []) push(trendZone(p, pl));
  for (const c of picks.eventCandidates ?? []) push(eventZone(c));
  return zones;
}

async function computeZoneWatch(
  picksInfo: PicksInfo,
  lastSnap: { tradeDate: string; pollTs: string } | null,
): Promise<ZoneWatchData> {
  const now = bjNow();
  const si = sessionInfo(now);
  const session: ZoneWatchSession = {
    phase: si.phase, label: si.label,
    isTradingDay: si.isTradingDay, inPollWindow: si.inPollWindow, isTrading: si.isTrading,
  };
  const today = bjDateStr(now);
  const nowMin = hhmmToMin(bjHHMM(now));
  const hasSnapshot = lastSnap !== null;
  const snapshotAgeMin = lastSnap
    ? lastSnap.tradeDate === today ? Math.max(0, nowMin - hhmmToMin(lastSnap.pollTs)) : null
    : null;
  const snapshotStale = hasSnapshot && si.inPollWindow &&
    (snapshotAgeMin === null || snapshotAgeMin > STALE_AFTER_MIN);

  const picks = picksInfo.result;
  const warnings: string[] = [];
  let notice: string | null = null;

  if (picksInfo.status === "missing") {
    notice = "明日选股结果尚未生成（缓存未命中且无上次结果）：请先打开 #/picks 触发后台计算，本页不会自行发起全市场重算。";
  } else if (picksInfo.status === "stale") {
    warnings.push(`选股结果来自上次计算（${picksInfo.computedAt ?? "时间未知"}），/api/picks 后台重算完成后自动替换。`);
  }
  if (!hasSnapshot) {
    notice = notice ?? `当日无盘中采样数据（${today}）：调度器交易时段每 ${POLL_INTERVAL_MIN} 分钟写入一轮，非交易日或数据源失败时会为空。`;
  } else if (!si.isTrading && lastSnap) {
    warnings.push(`非交易时段（${si.label}）：现价来自 ${lastSnap.tradeDate} ${lastSnap.pollTs} 的最后一次采样，是静态快照，不代表实时价。`);
  }
  if (snapshotStale && lastSnap) {
    warnings.push(`盘中采样延迟 ${snapshotAgeMin ?? "跨日"} 分钟（正常每 ${POLL_INTERVAL_MIN} 分钟一轮），当前价可能已失真。`);
  }

  const dateMismatch = !!picks && !!lastSnap && picks.nextTradeDate !== lastSnap.tradeDate;
  if (dateMismatch && picks && lastSnap) {
    warnings.push(
      `候选基于 ${picks.asOf} 收盘、适用交易日 ${picks.nextTradeDate}，与当前快照日 ${lastSnap.tradeDate} 不一致（隔夜/节假日/--next 覆盖）；价位仍展示但不代表同一交易日。`,
    );
  }

  const zones = picks ? buildZones(picks) : [];
  const codes = [...new Set(zones.map((z) => z.stockCode))];

  // 关键：按「每只股票当日最近一条」取价，而不是「最新一轮」——采样器只写异动宇宙。
  // orderBy stockCode asc + pollTs desc，内存里取每个 code 的第一条即可。
  const snapRows = lastSnap && codes.length > 0
    ? await db.intradaySnap.findMany({
        where: { tradeDate: lastSnap.tradeDate, stockCode: { in: codes } },
        orderBy: [{ stockCode: "asc" }, { pollTs: "desc" }],
        select: {
          stockCode: true, stockName: true, price: true, changePct: true,
          pollTs: true, isSealed: true,
        },
      })
    : [];
  const quoteByCode = new Map<string, (typeof snapRows)[number]>();
  for (const r of snapRows) if (!quoteByCode.has(r.stockCode)) quoteByCode.set(r.stockCode, r);

  const rows: ZoneWatchRow[] = [];
  const watchRows: ZoneWatchRow[] = [];
  const outOfZoneRows: ZoneWatchRow[] = [];
  const noQuoteRows: ZoneNoQuoteRow[] = [];
  let outOfZoneCount = 0;

  for (const z of zones) {
    const q = quoteByCode.get(z.stockCode);
    if (!q || !(q.price > 0)) {
      noQuoteRows.push({
        stockCode: z.stockCode, stockName: z.stockName, strategyLabel: z.strategyLabel,
        zoneLow: z.zoneLow, zoneHigh: z.zoneHigh,
        note: z.note ?? "当日无采样（采样器仅覆盖异动宇宙），未参与区间判定",
      });
      continue;
    }
    const inZone = q.price >= z.zoneLow && q.price <= z.zoneHigh;
    const row: ZoneWatchRow = {
      ...z,
      price: q.price,
      changePct: q.changePct,
      distLow: r2(q.price - z.zoneLow),
      distHigh: r2(z.zoneHigh - q.price),
      distLowPct: r2(((q.price - z.zoneLow) / q.price) * 100),
      distHighPct: r2(((z.zoneHigh - q.price) / q.price) * 100),
      inZone,
      isSealed: q.isSealed,
      pollTs: q.pollTs,
      snapAgeMin: lastSnap && lastSnap.tradeDate === today
        ? Math.max(0, nowMin - hhmmToMin(q.pollTs))
        : null,
    };
    if (z.watchMode) watchRows.push(row);
    else if (inZone) rows.push(row);
    else { outOfZoneCount++; outOfZoneRows.push(row); }
  }

  // 普通低吸排序：越贴近区间下沿越靠前，并列时跌幅大者优先；观察模式独立分区不混排。
  rows.sort((a, b) => a.distLowPct - b.distLowPct || a.changePct - b.changePct || a.stockCode.localeCompare(b.stockCode));
  watchRows.sort((a, b) => a.distLowPct - b.distLowPct || a.stockCode.localeCompare(b.stockCode));

  if (noQuoteRows.length) {
    warnings.push(`${noQuoteRows.length} 个区间当日无实时报价，已单列「无报价」区，不计入区间内/区间外。`);
  }

  return {
    updatedAt: new Date().toISOString(),
    session,
    tradeDate: lastSnap?.tradeDate ?? null,
    pollTs: lastSnap?.pollTs ?? null,
    snapshotAgeMin,
    hasSnapshot,
    snapshotStale,
    picksStatus: picksInfo.status,
    picksAsOf: picks?.asOf ?? null,
    picksNextTradeDate: picks?.nextTradeDate ?? null,
    picksComputedAt: picksInfo.computedAt,
    dateMismatch,
    candidateCount: zones.length,
    rows,
    watchRows,
    outOfZoneRows,
    outOfZoneCount,
    noQuoteRows,
    warnings,
    notice,
  };
}

export async function getZoneWatch(opts: { preset?: TrendPresetId; next?: string } = {}): Promise<ZoneWatchData> {
  const preset: TrendPresetId = opts.preset ?? "optimized";
  const next = opts.next;

  // 缓存 key 的两位「版本号」都来自廉价查询：最新采样时刻 + /api/picks 的 key。
  const [lastSnap, picksInfo] = await Promise.all([
    db.intradaySnap.findFirst({
      orderBy: [{ tradeDate: "desc" }, { pollTs: "desc" }],
      select: { tradeDate: true, pollTs: true },
    }),
    readPicks(preset, next),
  ]);
  const key = `zone-watch:v1:${preset}:${next ?? ""}:${picksInfo.key}:${lastSnap?.tradeDate ?? ""}:${lastSnap?.pollTs ?? ""}`;
  return cachedTtl(key, ZONE_TTL_MS, () => computeZoneWatch(picksInfo, lastSnap));
}


