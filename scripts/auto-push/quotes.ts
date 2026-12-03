// 东方财富行情源（无需鉴权）。
//   实时/收盘批量：push2.eastmoney.com/api/qt/ulist.np/get
//   日 K（ATR14）：push2his.eastmoney.com/api/qt/stock/kline/get
// 选择理由与字段对照见 docs/auto-push-design.md §2。

import { calculateWilderAtr14, type OhlcBar } from "@/backtest/limitUpPlaybookC1";
import { limitPctOf, limitPriceOf, plainCode } from "@/lib/market/rules";
import { NET, withRetry, type LogSink, type Quote, type QuoteBatch } from "./core";
import { emit } from "./logger";

const ULIST = "https://push2.eastmoney.com/api/qt/ulist.np/get";
const KLINE = "https://push2his.eastmoney.com/api/qt/stock/kline/get";

export interface QuoteDeps {
  fetchFn?: typeof fetch;
  log?: LogSink;
  job?: string;
  attempts?: number;
  timeoutMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
}

/** 沪市 6 开头 → 1.xxxxxx；其余（深/创/北）→ 0.xxxxxx。 */
export function secIdOf(code: string): string {
  const c = plainCode(code);
  return `${c.startsWith("6") ? "1" : "0"}.${c}`;
}

function num(v: unknown): number | null {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

export interface RawQuote {
  code: string;
  name: string;
  open: number;
  high: number;
  low: number;
  close: number;
  prevClose: number;
  changePct: number;
}

/** 解析 ulist 响应；diff 可能是数组或对象（东财两种返回形态都兼容）。 */
export function parseUlist(payload: unknown): RawQuote[] {
  if (!payload || typeof payload !== "object") return [];
  const data = (payload as { data?: unknown }).data;
  if (!data || typeof data !== "object") return [];
  const diff = (data as { diff?: unknown }).diff;
  const rows: unknown[] = Array.isArray(diff)
    ? diff
    : diff && typeof diff === "object" ? Object.values(diff as Record<string, unknown>) : [];
  const out: RawQuote[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, unknown>;
    const code = String(r.f12 ?? "");
    if (!/^\d{6}$/.test(code)) continue;
    const open = num(r.f17), close = num(r.f2), prevClose = num(r.f18);
    if (open === null || close === null || prevClose === null) continue; // 停牌 / 未开盘
    out.push({
      code,
      name: String(r.f14 ?? code),
      open, close, prevClose,
      high: num(r.f15) ?? Math.max(open, close),
      low: num(r.f16) ?? Math.min(open, close),
      changePct: Number(r.f3) || 0,
    });
  }
  return out;
}

/** 理论涨跌停价走仓库已校准的整数分规则，不用浮点近似。 */
export function toQuote(raw: RawQuote): Quote {
  const rate = limitPctOf(raw.code, raw.name) / 100;
  return {
    ...raw,
    limitUp: limitPriceOf(raw.prevClose, rate, 1),
    limitDown: limitPriceOf(raw.prevClose, rate, -1),
    atr14: null,
  };
}

async function fetchJson(url: string, deps: QuoteDeps): Promise<unknown> {
  const fetchFn = deps.fetchFn ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? NET.timeoutMs);
  try {
    const res = await fetchFn(url, { signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return JSON.parse(await res.text()) as unknown;
  } finally {
    clearTimeout(timer);
  }
}

/** 批量拉行情；单批失败只让该批股票进 missing，不影响其它批。 */
export async function fetchQuotes(codes: string[], deps: QuoteDeps = {}): Promise<QuoteBatch> {
  const log = deps.log ?? (() => undefined);
  const job = deps.job ?? "unknown";
  const quotes = new Map<string, Quote>();
  const missing: string[] = [];
  const errors: string[] = [];
  const wanted = [...new Set(codes.map(plainCode))];
  let failures = 0;
  let attempted = 0;

  for (let i = 0; i < wanted.length; i += NET.batchSize) {
    const batch = wanted.slice(i, i + NET.batchSize);
    const secids = batch.map(secIdOf).join(",");
    const url = `${ULIST}?fltt=2&invt=2&fields=f12,f13,f14,f2,f3,f15,f16,f17,f18&secids=${encodeURIComponent(secids)}`;
    const r = await withRetry(() => fetchJson(url, deps), {
      attempts: deps.attempts ?? NET.attempts,
      sleepFn: deps.sleepFn,
      onAttempt: (n, err) => emit(log, job, err ? "warn" : "info", "quotes.attempt", {
        batch: batch.length, attempt: n, ...(err ? { error: err } : {}),
      }),
    });
    attempted += r.attempts;
    if (r.value === null) {
      failures++;
      errors.push(r.error ?? "行情拉取失败");
      missing.push(...batch);
      continue;
    }
    const rows = parseUlist(r.value);
    const got = new Set<string>();
    for (const raw of rows) {
      if (!batch.includes(raw.code)) continue;
      quotes.set(raw.code, toQuote(raw));
      got.add(raw.code);
    }
    for (const c of batch) if (!got.has(c)) missing.push(c);
  }

  const totalFailure = wanted.length > 0 && quotes.size === 0;
  emit(log, job, totalFailure ? "error" : missing.length ? "warn" : "info", "quotes.done", {
    requested: wanted.length, got: quotes.size, missing: missing.length, failures, totalFailure,
  });
  return { quotes, missing, attempted, failures, totalFailure, errors };
}

/** 解析日 K：klines 每项 "date,open,close,high,low,volume,..."。 */
export function parseKlines(payload: unknown): OhlcBar[] {
  if (!payload || typeof payload !== "object") return [];
  const data = (payload as { data?: unknown }).data;
  const klines = data && typeof data === "object"
    ? (data as { klines?: unknown }).klines : undefined;
  if (!Array.isArray(klines)) return [];
  const bars: OhlcBar[] = [];
  for (const line of klines) {
    if (typeof line !== "string") continue;
    const p = line.split(",");
    const open = Number(p[1]), close = Number(p[2]), high = Number(p[3]), low = Number(p[4]);
    if ([open, close, high, low].every((v) => Number.isFinite(v) && v > 0)) bars.push({ high, low, close });
  }
  return bars;
}

/** 单只 ATR14（Wilder，复用 C1 现成函数）；失败返回 null，由预案层明示「缺失」。 */
export async function fetchAtr14(code: string, deps: QuoteDeps = {}): Promise<number | null> {
  const c = plainCode(code);
  const url = `${KLINE}?secid=${secIdOf(c)}&fields1=f1,f2&fields2=f51,f52,f53,f54,f55,f56&klt=101&fqt=1&end=20500101&lmt=${NET.atrBars}`;
  const r = await withRetry(() => fetchJson(url, deps), {
    attempts: deps.attempts ?? NET.attempts,
    sleepFn: deps.sleepFn,
    onAttempt: (n, err) => emit(deps.log ?? (() => undefined), deps.job ?? "unknown",
      err ? "warn" : "info", "atr.attempt", { code: c, attempt: n, ...(err ? { error: err } : {}) }),
  });
  if (r.value === null) return null;
  return calculateWilderAtr14(parseKlines(r.value));
}
