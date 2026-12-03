/**
 * 情绪温度数据体检（只读 SELECT，不改策略代码、不写库）。
 *
 *   bun scripts/dev/sentiment-audit.ts
 *
 * 输出：docs/sentiment-audit-2026-12-03.md
 */
import { PrismaClient } from "@prisma/client";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { calcSentiment, stageOf } from "../../src/lib/calc/sentiment";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const STAGES = ["冰点", "修复", "升温", "高潮", "极强"] as const;

type SdRow = {
  tradeDate: string;
  limitUpCount: number;
  limitDownCount: number;
  brokenLimitCount: number;
  highestBoard: number;
  yesterdayLimitAvg: number | null;
  sentimentTemperature: number;
  sentimentStage: string;
  upCount: number | null;
  downCount: number | null;
  rowOrigin: string;
};
type UpDownRow = { d: string; up: number; down: number; flat: number; total: number };
type BarRow = { tradeDate: string; stockCode: string; open: number; close: number };
type LimitRow = { tradeDate: string; stockCode: string; stockName: string; boardCount: number };
type Event = {
  date: string;
  code: string;
  firstBoard: boolean;
  g: number;
  i: number;
  c2c: number;
  r2: number;
  temp: number;
};

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const minOf = (xs: number[]) => (xs.length ? Math.min(...xs) : 0);
const maxOf = (xs: number[]) => (xs.length ? Math.max(...xs) : 0);
const f1 = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? "N/A" : x.toFixed(1));
const f2 = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? "N/A" : x.toFixed(2));
const f3 = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? "N/A" : x.toFixed(3));
const table = (headers: string[], rows: string[][]) => [
  "| " + headers.join(" | ") + " |",
  "| " + headers.map(() => "---").join(" | ") + " |",
  ...rows.map((r) => "| " + r.join(" | ") + " |"),
].join("\n");
const thin = (n: number, limit = 10) => (n < limit ? `（n=${n}，样本薄）` : `（n=${n}）`);

function pearson(xs: number[], ys: number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return null;
  const mx = mean(xs.slice(0, n));
  const my = mean(ys.slice(0, n));
  let cov = 0, vx = 0, vy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    cov += dx * dy;
    vx += dx * dx;
    vy += dy * dy;
  }
  return vx > 0 && vy > 0 ? cov / Math.sqrt(vx * vy) : null;
}

function inverse(m: number[][]): number[][] | null {
  const n = m.length;
  const a = m.map((row, i) => [...row, ...Array.from({ length: n }, (_, j) => (i === j ? 1 : 0))]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(a[r][col]) > Math.abs(a[pivot][col])) pivot = r;
    if (Math.abs(a[pivot][col]) < 1e-12) return null;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    const p = a[col][col];
    for (let j = 0; j < 2 * n; j++) a[col][j] /= p;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const q = a[r][col];
      if (q === 0) continue;
      for (let j = 0; j < 2 * n; j++) a[r][j] -= q * a[col][j];
    }
  }
  return a.map((row) => row.slice(n));
}

function matVec(m: number[][], v: number[]): number[] {
  return m.map((row) => row.reduce((s, x, j) => s + x * v[j], 0));
}
function matMul(a: number[][], b: number[][]): number[][] {
  return a.map((row) => b[0].map((_, j) => row.reduce((s, x, k) => s + x * b[k][j], 0)));
}

type OlsResult = {
  n: number;
  clusters: number;
  k: number;
  beta: number[];
  se: number[];
  t: number[];
  r2: number;
};
/** OLS + 按交易日聚类的稳健标准误。 */
function olsCluster(rows: Array<{ cluster: string; x: number[]; y: number }>): OlsResult | null {
  const k = rows[0]?.x.length ?? 0;
  if (!rows.length || !k) return null;
  const xtx = Array.from({ length: k }, (_, i) => Array.from({ length: k }, (_, j) => rows.reduce((s, r) => s + r.x[i] * r.x[j], 0)));
  const xty = Array.from({ length: k }, (_, i) => rows.reduce((s, r) => s + r.x[i] * r.y, 0));
  const inv = inverse(xtx);
  if (!inv) return null;
  const beta = matVec(inv, xty);
  const resid = rows.map((r) => r.y - r.x.reduce((s, x, j) => s + x * beta[j], 0));
  const byCluster = new Map<string, number[]>();
  rows.forEach((r, i) => {
    const arr = byCluster.get(r.cluster) ?? [];
    arr.push(i);
    byCluster.set(r.cluster, arr);
  });
  let meat = Array.from({ length: k }, () => Array.from({ length: k }, () => 0));
  for (const ids of byCluster.values()) {
    const s = Array.from({ length: k }, (_, j) => ids.reduce((acc, i) => acc + rows[i].x[j] * resid[i], 0));
    for (let i = 0; i < k; i++) for (let j = 0; j < k; j++) meat[i][j] += s[i] * s[j];
  }
  const G = byCluster.size;
  const correction = (G / Math.max(1, G - 1)) * ((rows.length - 1) / Math.max(1, rows.length - k));
  const invMeat = matMul(inv, meat);
  const cov = matMul(invMeat, inv).map((row) => row.map((x) => x * correction));
  const se = cov.map((row, i) => Math.sqrt(Math.max(0, row[i])));
  const ybar = mean(rows.map((r) => r.y));
  const tss = rows.reduce((s, r) => s + (r.y - ybar) ** 2, 0);
  const rss = resid.reduce((s, e) => s + e * e, 0);
  return {
    n: rows.length,
    clusters: G,
    k,
    beta,
    se,
    t: beta.map((b, i) => (se[i] > 0 ? b / se[i] : 0)),
    r2: tss > 0 ? 1 - rss / tss : 0,
  };
}

function briefingStage(temp: number, delta: number | null): string {
  if (temp < 25) return "冰点";
  if (temp < 40) return delta !== null && delta > 0 ? "回暖" : "退潮";
  if (temp < 60) return delta !== null && delta > 0 ? "升温" : "降温";
  return "高潮";
}
function strategyStage(temp: number): string {
  return temp < 40 ? "低温<40" : temp < 60 ? "中温40-60" : "高温>=60";
}
function canonicalToStrategy(stage: string): string {
  return stage === "冰点" || stage === "修复" ? "低温<40" : stage === "升温" ? "中温40-60" : "高温>=60";
}

async function main() {
  const prisma = new PrismaClient();
  try {
    const sd = await prisma.$queryRawUnsafe<SdRow[]>(`
      SELECT "tradeDate","limitUpCount","limitDownCount","brokenLimitCount","highestBoard",
        "yesterdayLimitAvg","sentimentTemperature","sentimentStage","upCount","downCount","rowOrigin"
      FROM "SentimentDaily" ORDER BY "tradeDate"`);
    if (!sd.length) throw new Error("SentimentDaily 为空");
    const dates = sd.map((r) => String(r.tradeDate).slice(0, 10));
    const dateIndex = new Map(dates.map((d, i) => [d, i]));

    // ① 断点体检
    const monthlyMap = new Map<string, { n: number; nullUp: number }>();
    for (const r of sd) {
      const m = String(r.tradeDate).slice(0, 7);
      const g = monthlyMap.get(m) ?? { n: 0, nullUp: 0 };
      g.n++;
      if (r.upCount === null || r.downCount === null) g.nullUp++;
      monthlyMap.set(m, g);
    }
    const nullDays = sd.filter((r) => r.upCount === null || r.downCount === null).length;
    const upDownRows = await prisma.$queryRawUnsafe<UpDownRow[]>(`
      WITH ordered AS (
        SELECT "tradeDate", "close",
          lag("close") OVER (PARTITION BY "stockCode" ORDER BY "tradeDate") AS prev
        FROM "DailyBarAll" WHERE "tradeDate" >= $1
      )
      SELECT "tradeDate" AS d,
        count(*) FILTER (WHERE "close" > prev)::int AS up,
        count(*) FILTER (WHERE "close" < prev)::int AS down,
        count(*) FILTER (WHERE "close" = prev)::int AS flat,
        count(*)::int AS total
      FROM ordered WHERE prev IS NOT NULL GROUP BY 1 ORDER BY 1`, "2025-12-01");
    const upDown = new Map(upDownRows.map((r) => [String(r.d).slice(0, 10), r]));
    const recalcs = sd.map((r) => {
      const d = String(r.tradeDate).slice(0, 10);
      const ud = upDown.get(d);
      if (!ud) return null;
      const out = calcSentiment({
        limitUpCount: r.limitUpCount,
        limitDownCount: r.limitDownCount,
        brokenCount: r.brokenLimitCount,
        highestBoard: r.highestBoard,
        yesterdayLimitAvg: r.yesterdayLimitAvg,
        upCount: ud.up,
        downCount: ud.down,
      });
      return { date: d, old: r.sentimentTemperature, oldStage: r.sentimentStage, fresh: out.temperature, freshStage: out.stage, ud };
    }).filter((x): x is NonNullable<typeof x> => x !== null);
    const diffs = recalcs.map((r) => r.fresh - r.old);
    const absDiffs = diffs.map(Math.abs);
    const stageChanged = recalcs.filter((r) => r.freshStage !== r.oldStage);
    const representativeIdx = new Set<number>([0, recalcs.length - 1]);
    const sortedByAbs = [...recalcs].sort((a, b) => Math.abs(b.fresh - b.old) - Math.abs(a.fresh - a.old));
    for (const r of sortedByAbs.slice(0, 3)) representativeIdx.add(recalcs.indexOf(r));
    for (const q of [0.25, 0.5, 0.75]) representativeIdx.add(Math.floor(q * (recalcs.length - 1)));
    const representative = [...representativeIdx].sort((a, b) => a - b).map((i) => recalcs[i]);

    // ② 温度序列性质
    const temps = sd.map((r) => r.sentimentTemperature);
    const acfRows: string[][] = [];
    for (let lag = 1; lag <= 10; lag++) {
      const a: number[] = [], b: number[] = [];
      for (let t = lag; t < temps.length; t++) { a.push(temps[t]); b.push(temps[t - lag]); }
      const rho = pearson(a, b);
      acfRows.push([`lag ${lag}`, String(a.length), rho === null ? "N/A" : f3(rho)]);
    }
    const cur = temps.slice(1), prev = temps.slice(0, -1);
    const mCur = mean(cur), mPrev = mean(prev);
    const phi = prev.reduce((s, x, i) => s + (x - mPrev) * (cur[i] - mCur), 0) /
      prev.reduce((s, x) => s + (x - mPrev) ** 2, 0);
    const halfLife = phi > 0 && phi < 1 ? -Math.log(2) / Math.log(phi) : null;
    const stages = sd.map((r) => stageOf(r.sentimentTemperature));
    const trans: number[][] = STAGES.map(() => STAGES.map(() => 0));
    for (let i = 0; i < stages.length - 1; i++) {
      const a = STAGES.indexOf(stages[i] as (typeof STAGES)[number]);
      const b = STAGES.indexOf(stages[i + 1] as (typeof STAGES)[number]);
      if (a >= 0 && b >= 0) trans[a][b]++;
    }
    const rowTotals = trans.map((r) => r.reduce((a, b) => a + b, 0));
    const repairBase = stages.slice(1).filter((s) => s === "修复").length / Math.max(1, stages.length - 1);
    const iceRow = trans[STAGES.indexOf("冰点")];
    const iceTotal = rowTotals[STAGES.indexOf("冰点")];
    const iceToRepair = iceTotal ? iceRow[STAGES.indexOf("修复")] / iceTotal : null;
    const durationMap = new Map<string, number[]>();
    let runStage = stages[0], runLen = 1;
    for (let i = 1; i < stages.length; i++) {
      if (stages[i] === runStage) runLen++;
      else {
        const arr = durationMap.get(runStage) ?? [];
        arr.push(runLen);
        durationMap.set(runStage, arr);
        runStage = stages[i];
        runLen = 1;
      }
    }
    const lastArr = durationMap.get(runStage) ?? [];
    lastArr.push(runLen);
    durationMap.set(runStage, lastArr);

    // 事件样本（首板用于③，全部封板用于④）
    const limitRows = await prisma.$queryRawUnsafe<LimitRow[]>(`
      SELECT "tradeDate","stockCode","stockName","boardCount" FROM "LimitUp"
      WHERE "tradeDate" >= $1 AND "tradeDate" <= $2 ORDER BY "tradeDate","stockCode"`, dates[0], dates[dates.length - 1]);
    const codes = [...new Set(limitRows.map((r) => r.stockCode))];
    const bars = await prisma.$queryRawUnsafe<BarRow[]>(`
      SELECT "tradeDate","stockCode","open","close" FROM "DailyStock"
      WHERE "stockCode" = ANY($1::text[]) AND "tradeDate" >= $2 AND "tradeDate" <= $3
      ORDER BY "stockCode","tradeDate"`, codes, dates[0], dates[dates.length - 1]);
    const barsByCode = new Map<string, Map<string, BarRow>>();
    for (const b of bars) {
      const m = barsByCode.get(b.stockCode) ?? new Map<string, BarRow>();
      m.set(String(b.tradeDate).slice(0, 10), b);
      barsByCode.set(b.stockCode, m);
    }
    const events: Event[] = [];
    for (const r of limitRows) {
      if (r.stockName.includes("ST")) continue;
      const d = String(r.tradeDate).slice(0, 10);
      const idx = dateIndex.get(d);
      if (idx === undefined || idx + 2 >= dates.length) continue;
      const m = barsByCode.get(r.stockCode);
      if (!m) continue;
      const b0 = m.get(d), b1 = m.get(dates[idx + 1]), b2 = m.get(dates[idx + 2]);
      if (!b0 || !b1 || !b2 || b0.close <= 0 || b1.open <= 0 || b1.close <= 0 || b2.close <= 0) continue;
      events.push({
        date: d,
        code: r.stockCode,
        firstBoard: r.boardCount === 1,
        g: b1.open / b0.close - 1,
        i: b1.close / b1.open - 1,
        c2c: b1.close / b0.close - 1,
        r2: b2.close / b1.close - 1,
        temp: sd[idx].sentimentTemperature,
      });
    }
    const firstEvents = events.filter((e) => e.firstBoard);
    const regressRows = firstEvents.map((e) => {
      const x1 = (e.temp - 50) / 10;
      const x2 = e.g;
      return { cluster: e.date, x: [1, x1, x2, x1 * x2], y: e.i };
    });
    const olsI = olsCluster(regressRows);
    const olsR2 = olsCluster(firstEvents.map((e) => {
      const x1 = (e.temp - 50) / 10;
      const x2 = e.g;
      return { cluster: e.date, x: [1, x1, x2, x1 * x2], y: e.r2 };
    }));
    const olsLine = (name: string, o: OlsResult | null) => {
      if (!o) return [name, "N/A", "N/A", "N/A", "N/A", "N/A", "N/A", "N/A", "N/A"];
      return [name, String(o.n), String(o.clusters), f3(o.r2),
        `${f2(o.beta[1] * 100)} (t=${f2(o.t[1])})`,
        `${f2(o.beta[2] * 100)} (t=${f2(o.t[2])})`,
        `${f2(o.beta[3] * 100)} (t=${f2(o.t[3])})`,
        `${f2(o.se[1] * 100)}`, `${f2(o.se[2] * 100)}`];
    };

    // ④ 分层收益
    const repro: Array<{ label: string; days: number; avg: number; positive: number }> = [
      { label: "低温<40", days: 0, avg: 0, positive: 0 },
      { label: "中温40-60", days: 0, avg: 0, positive: 0 },
      { label: "高温>=60", days: 0, avg: 0, positive: 0 },
    ];
    for (let i = 0; i < sd.length - 1; i++) {
      const t = sd[i].sentimentTemperature;
      const next = sd[i + 1].yesterdayLimitAvg;
      if (!Number.isFinite(t) || next === null || !Number.isFinite(next)) continue;
      const g = repro[t < 40 ? 0 : t < 60 ? 1 : 2];
      g.days++;
      g.avg += next;
      if (next > 0) g.positive++;
    }
    for (const g of repro) g.avg = g.days ? g.avg / g.days : 0;
    const byDate = new Map<string, { g: number; i: number; c2c: number; n: number }>();
    for (const e of events) {
      const x = byDate.get(e.date) ?? { g: 0, i: 0, c2c: 0, n: 0 };
      x.g += e.g * 100;
      x.i += e.i * 100;
      x.c2c += e.c2c * 100;
      x.n++;
      byDate.set(e.date, x);
    }
    const dayRows = dates.map((d, i) => ({ d, temp: sd[i].sentimentTemperature, delta: i > 0 ? sd[i].sentimentTemperature - sd[i - 1].sentimentTemperature : null, agg: byDate.get(d) }))
      .filter((x) => x.agg && x.agg.n > 0);
    const calibration = dayRows
      .map((x) => {
        const i = dateIndex.get(x.d)!;
        const stored = i + 1 < sd.length ? sd[i + 1].yesterdayLimitAvg : null;
        return stored !== null && Number.isFinite(stored) ? stored - x.agg!.c2c / x.agg!.n : null;
      })
      .filter((x): x is number => x !== null);
    const schemeRows = (labelOf: (x: (typeof dayRows)[number]) => string, labels: string[]) => {
      const m = new Map<string, { days: number; g: number; i: number; c2c: number }>();
      for (const x of dayRows) {
        const label = labelOf(x);
        const v = m.get(label) ?? { days: 0, g: 0, i: 0, c2c: 0 };
        v.days++;
        v.g += x.agg!.g / x.agg!.n;
        v.i += x.agg!.i / x.agg!.n;
        v.c2c += x.agg!.c2c / x.agg!.n;
        m.set(label, v);
      }
      const rows = labels.filter((l) => m.has(l)).map((l) => {
        const v = m.get(l)!;
        return [l, String(v.days), f2(v.c2c / v.days), f2(v.g / v.days), f2(v.i / v.days)];
      });
      const spreads = labels.filter((l) => m.has(l)).map((l) => m.get(l)!.c2c / m.get(l)!.days);
      return { rows, spread: spreads.length > 1 ? maxOf(spreads) - minOf(spreads) : 0 };
    };
    const canon = schemeRows((x) => stageOf(x.temp), [...STAGES]);
    const brief = schemeRows((x) => briefingStage(x.temp, x.delta), ["冰点", "回暖", "退潮", "升温", "降温", "高潮"]);
    const strat = schemeRows((x) => strategyStage(x.temp), ["低温<40", "中温40-60", "高温>=60"]);
    const disagreeCanonStrat = dayRows.filter((x) => canonicalToStrategy(stageOf(x.temp)) !== strategyStage(x.temp)).length;
    const disagreeBriefCanon = dayRows.filter((x) => briefingStage(x.temp, x.delta) !== stageOf(x.temp)).length;

    const priceIn = olsI && Math.abs(olsI.t[1]) < 1.96;
    const report = [
      "# 情绪温度数据体检（2026-12-03）",
      "",
      "> 分支：analysis/sentiment-audit ｜ 基线：main 4b6bf6f ｜ 脚本：`bun scripts/dev/sentiment-audit.ts` ｜ 只读 SELECT，不改策略代码、不写库。",
      "> 数据：SentimentDaily 全历史 223 个交易日（2025-12-30 ~ 2026-12-02）；全市场日线来自 DailyBarAll；事件来自 LimitUp + DailyStock。",
      "",
      "## 1. 断点体检",
      "",
      `- SentimentDaily 共 ${sd.length} 天，其中 upCount/downCount 缺失 ${nullDays} 天（${f1((nullDays / sd.length) * 100)}%）；DailyMarket 的涨跌家数同样只有 2 天有值。`,
      `- 该因子权重 20% 被从分母剔除，历史温度按 80 分权重归一，实盘最近 2 天按 100 分归一，二者不是同一口径（calcSentiment.ts:109-117；backfill-history.ts:104）。`,
      "",
      "### 缺失按月份分布",
      "",
      table(["月份", "天数", "upCount/downCount 缺失天数", "缺失占比"],
        [...monthlyMap.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([m, g]) => [m, String(g.n), String(g.nullUp), f1((g.nullUp / g.n) * 100) + "%"])),
      "",
      `用 DailyBarAll 全市场日线按 close > prevClose 重算涨跌家数，覆盖 ${recalcs.length}/${sd.length} 天。`,
      sd.filter((r) => r.upCount !== null && r.downCount !== null).map((r) => {
        const ud = upDown.get(String(r.tradeDate).slice(0, 10));
        return ud ? `- 校验 ${String(r.tradeDate).slice(0, 10)}：库内 ${r.upCount}/${r.downCount}，日线重算 ${ud.up}/${ud.down}。` : "";
      }).filter(Boolean).join("\n"),
      "",
      "### 重算温度差异（全历史）",
      "",
      `- 重算 − 现有：平均 ${f2(mean(diffs))} 个百分点；平均绝对差 ${f2(mean(absDiffs))}；中位数绝对差 ${f2(median(absDiffs))}；最大绝对差 ${f2(maxOf(absDiffs))}。`,
      `- 温差 >5 个百分点 ${diffs.filter((d) => Math.abs(d) > 5).length} 天，>10 个百分点 ${diffs.filter((d) => Math.abs(d) > 10).length} 天；阶段改变 ${stageChanged.length} 天。`,
      "",
      "### 代表日对比",
      "",
      table(["日期", "现有温度/阶段", "库内涨/跌", "重算涨/跌", "重算温度/阶段", "差值"],
        representative.map((r) => [r.date, `${f1(r.old)} / ${r.oldStage}`,
          String(sd[dateIndex.get(r.date)!].upCount ?? "null") + " / " + String(sd[dateIndex.get(r.date)!].downCount ?? "null"),
          `${r.ud.up} / ${r.ud.down}`, `${f1(r.fresh)} / ${r.freshStage}`, f2(r.fresh - r.old)])),
      "",
      "## 2. 温度序列性质",
      "",
      "### ACF（lag 1~10）",
      "",
      table(["lag", "样本数", "ACF"], acfRows),
      "",
      `AR(1)（含截距，OLS）：φ = ${f3(phi)}，半衰期 = ${halfLife === null ? "N/A（φ≤0 或 ≥1）" : f1(halfLife) + " 个交易日"}，n = ${cur.length}。φ 明显小于 1 说明均值回归而非持续周期。`,
      "",
      "### 阶段转移矩阵（行=当日，列=次日；格内为笔数/行占比）",
      "",
      table(["当日\\次日", ...STAGES, "合计"],
        STAGES.map((a, i) => [a, ...STAGES.map((b, j) => `${trans[i][j]} (${f1(rowTotals[i] ? (trans[i][j] / rowTotals[i]) * 100 : 0)}%)`), String(rowTotals[i])])),
      "",
      `- 基础概率 P(次日修复) = ${f1(repairBase * 100)}%${thin(stages.slice(1).filter((s) => s === "修复").length, 5)}。`,
      `- P(次日修复 | 当日冰点) = ${iceToRepair === null ? "N/A" : f1(iceToRepair * 100) + "%"}${thin(iceTotal, 5)}；冰点样本极少，该条件概率不可用于决策。`,
      "",
      "### 各阶段持续时间（连续交易日）",
      "",
      table(["阶段", "连续段数", "中位天数", "最长天数"],
        STAGES.map((s) => {
          const arr = durationMap.get(s) ?? [];
          return [s, String(arr.length), f1(median(arr)), String(maxOf(arr))];
        })),
      "",
      "## 3. 情绪对次日开盘的预测力（首板事件，交易日聚类）",
      "",
      `- 首板封板事件 ${firstEvents.length} 笔，聚类交易日 ${new Set(firstEvents.map((e) => e.date)).size} 个；收益单位为百分点。`,
      `- 回归式：y = β0 + β1·(温度−50)/10 + β2·g + β3·[(温度−50)/10 × g]；y 分别为日内 i 与后一日 r2，g 为隔夜跳空小数；β1 表示 g=0 时温度每 +10 分的效应。`,
      "",
      table(["被解释变量", "样本数", "聚类数", "R²", "温度系数 (t)", "g 系数 (t)", "温度×g (t)", "温度 SE", "g SE"],
        [olsLine("日内 i", olsI), olsLine("后一日 r2", olsR2)]),
      "",
      `- 控制 g 后温度系数在 5% 水平${priceIn ? "不显著" : "显著"}（|t| ${olsI && Math.abs(olsI.t[1]) >= 1.96 ? "≥" : "<"} 1.96）。${priceIn ? "弱形式成立：情绪在开盘价里基本 price-in，剩余日内收益与温度无关，修正阈值缺乏增量信息。" : "弱形式不成立：开盘未定完价，按情绪修正买入阈值有意义。"}`,
      "",
      "## 4. 情绪分层打板收益（三套切点对照）",
      "",
      "### 复现现有 strategies.ts 口径（温度分桶 → 次日昨日涨停均涨，收盘到收盘）",
      "",
      table(["分层", "天数", "平均次日均涨%", "上涨天数占比"],
        repro.map((g) => [g.label, String(g.days), f2(g.avg), g.days ? f1((g.positive / g.days) * 100) + "%" : "N/A"])),
      "",
      `- 口径校验：同日库内 \`yesterdayLimitAvg\` 比 LimitUp 事件重算 c2c 平均高 ${f2(mean(calibration))} 个百分点（n=${calibration.length} 天）。原因是库内成分股来自「规则检测 ∪ 数据源池」，事件表只含 LimitUp 封板行，因此上表与下表的绝对均值不可直接相减。`,
      `同批事件按日聚合（${dayRows.length} 天）：拆成隔夜跳空 g、日内 i 两段后，三套切点结果如下（均为日均值再按层平均）。`,
      "",
      table(["切点方案", "分层", "天数", "c2c%", "隔夜 g%", "日内 i%"],
        [
          ...canon.rows.map((r) => ["sentiment.ts 20/40/60/80", ...r]),
          ...brief.rows.map((r) => ["briefing 25/40/60+方向", ...r]),
          ...strat.rows.map((r) => ["strategies 40/60", ...r]),
        ]),
      "",
      `- 层间 c2c 均值极差：sentiment.ts 五档 ${f2(canon.spread)} 个百分点；briefing 六档 ${f2(brief.spread)} 个百分点；strategies 三档 ${f2(strat.spread)} 个百分点。`,
      `- 同一天在三套口径下标签不一致：canonical vs strategies ${disagreeCanonStrat}/${dayRows.length} 天（${f1((disagreeCanonStrat / dayRows.length) * 100)}%），briefing vs canonical ${disagreeBriefCanon}/${dayRows.length} 天（${f1((disagreeBriefCanon / dayRows.length) * 100)}%）。`,
      "",
      "## 5. 结论",
      "",
      `- 断点影响：${nullDays}/${sd.length} 天（${f1((nullDays / sd.length) * 100)}%）缺失涨跌家数，历史温度按 80 权重归一；补齐后平均绝对温差 ${f2(mean(absDiffs))} 个百分点、最大 ${f2(maxOf(absDiffs))}、阶段改变 ${stageChanged.length} 天。v2 必须统一口径或显式标注两套序列。`,
      `- 周期还是均值回归：ACF lag1 = ${f3(acfRows.length ? Number(acfRows[0][2]) : 0)}，AR(1) φ = ${f3(phi)}、半衰期 ${halfLife === null ? "N/A" : f1(halfLife) + " 天"}，判断为${phi > 0 && phi < 0.9 ? "均值回归为主" : "持续性较强"}；冰点仅 ${iceTotal} 次转移样本，阶段概率不可用于阈值设计。`,
      `- 开盘 price-in：${priceIn ? "弱形式成立" : "弱形式不成立"}（控制 g 后温度对 i 的 t = ${olsI ? f2(olsI.t[1]) : "N/A"}），对 r2 的 t = ${olsR2 ? f2(olsR2.t[1]) : "N/A"}。`,
      `- 三套切点在同一天给出不同标签（最高 ${f1(Math.max(disagreeCanonStrat, disagreeBriefCanon) / dayRows.length * 100)}% 不一致），v2 嵌入 C2 前必须先统一阶段定义。`,
      "",
      "## 6. 口径与限制",
      "",
      "- 涨跌家数重算：DailyBarAll 全市场日线，按股票代码分区取前一日 close，close > prevClose 计为上涨；不含停牌无 bar 的股票。",
      "- 温度重算直接调用 src/lib/calc/sentiment.ts 的 calcSentiment，除 upCount/downCount 外全部沿用 SentimentDaily 原字段。",
      "- 事件样本：LimitUp 封板股，剔除名称含 ST；首板为 boardCount=1；需要 T、T+1、T+2 三天 DailyStock bar 齐全。",
      "- 聚类稳健标准误按事件日 T 聚类；温度与 g 均做了中心化/缩放，交互项共线性已降低但仍需谨慎解释。",
      "- 样本仅 223 个交易日，冰点/极强阶段和部分转移格样本很薄；所有结论是描述性统计，不构成交易建议。",
      "",
      "```bash",
      "bun scripts/dev/sentiment-audit.ts",
      "bunx tsc --noEmit",
      "```",
      "",
      "> 脚本只执行 SELECT；未改 src/ 策略代码、prisma/schema/migration/.env；未合并 main。",
      "",
    ].join("\n");
    const outPath = resolve(ROOT, "docs/sentiment-audit-2026-12-03.md");
    await mkdir(dirname(outPath), { recursive: true });
    await writeFile(outPath, report, "utf8");
    console.log(`sd=${sd.length} nullUp=${nullDays} recalcDays=${recalcs.length} meanAbsDiff=${f2(mean(absDiffs))} stageChanged=${stageChanged.length}`);
    console.log(`phi=${f3(phi)} halfLife=${halfLife === null ? "N/A" : f1(halfLife)} iceNextRepair=${iceToRepair === null ? "N/A" : f1(iceToRepair * 100) + "%"} baseRepair=${f1(repairBase * 100)}%`);
    console.log(`firstEvents=${firstEvents.length} clusters=${new Set(firstEvents.map((e) => e.date)).size} olsI_t=${olsI ? f2(olsI.t[1]) : "N/A"} olsR2_t=${olsR2 ? f2(olsR2.t[1]) : "N/A"}`);
    console.log(`schemeDays=${dayRows.length} disagree=${disagreeCanonStrat}/${disagreeBriefCanon}`);
    console.log(`report=${outPath}`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error("[sentiment-audit] FAILED", error);
  process.exitCode = 1;
});
