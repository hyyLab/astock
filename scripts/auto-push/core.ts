// 自动化推送：共享类型 / 常量 / 纯工具（无 I/O，便于离线测试）。

export type PushJob = "morning" | "close";

export const PATHS = {
  snapshotDir: "data/tomorrow-picks",
  holdings: "data/holdings.json",
  holidays: "data/holidays.json",
  logsDir: "logs",
} as const;

/** 报告页脚固定注明数据源，便于人工核对。 */
export const SOURCE_LABEL = "东方财富 push2 实时行情 / push2his 日K（无需鉴权）";
export const QUOTE_SOURCE = SOURCE_LABEL;

export const NET = {
  attempts: 3,
  baseDelayMs: 400,
  timeoutMs: 8000,
  batchSize: 50,
  atrBars: 20,
} as const;

/** 计划任务补跑保护：只有落在窗口内才真正推送（--force 可跳过）。 */
export const WINDOWS: Record<PushJob, { from: string; to: string }> = {
  morning: { from: "09:20", to: "09:45" },
  close: { from: "15:00", to: "15:40" },
};

export interface Quote {
  code: string;
  name: string;
  open: number;
  high: number;
  low: number;
  close: number;
  prevClose: number;
  changePct: number;
  limitUp: number;
  limitDown: number;
  /** 收盘预案需要；晨报不需要。 */
  atr14: number | null;
}

export interface QuoteBatch {
  quotes: Map<string, Quote>;
  missing: string[];
  attempted: number;
  failures: number;
  /** 全部失败时为 true：调用方必须推兜底报告，不能静默空报。 */
  totalFailure: boolean;
  errors: string[];
}

export interface SentimentSnapshot {
  available: boolean;
  tradeDate: string | null;
  stage: string | null;
  temperature: number | null;
  limitUpCount: number | null;
  brokenRate: number | null;
  highestBoard: number | null;
  note: string | null;
}

export interface Holding {
  code: string;
  name: string;
  cost: number;
  positionPct: number;
  stop: number;
}

export interface HoldingsFile {
  updatedAt?: string;
  holdings: Holding[];
}

export interface ChasePlan {
  trigger: number;
  maxChase: number;
}

export interface LogEvent {
  ts: string;
  job: string;
  level: "info" | "warn" | "error";
  event: string;
  detail?: Record<string, unknown>;
}

export type LogSink = (event: LogEvent) => void;

export const f2 = (x: number | null | undefined): string =>
  x === null || x === undefined || !Number.isFinite(x) ? "—" : x.toFixed(2);

/** Telegram Markdown 关键价位加粗。 */
export const boldPx = (x: number | null | undefined): string => `*${f2(x)}*`;

/** Telegram Markdown 特殊字符转义（动态文本，如股票名 / reason）。 */
export function escMd(s: string): string {
  return String(s).replace(/([_*\[\]`])/g, "\\$1");
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  sleepFn?: (ms: number) => Promise<void>;
  onAttempt?: (n: number, error: string | null) => void;
}

export interface RetryResult<T> {
  value: T | null;
  attempts: number;
  error: string | null;
}

/** 通用指数退避重试。fn 抛错或返回 null 都视为失败；失败不抛出，交给调用方兜底。 */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<RetryResult<T>> {
  const attempts = opts.attempts ?? NET.attempts;
  const base = opts.baseDelayMs ?? NET.baseDelayMs;
  const doSleep = opts.sleepFn ?? sleep;
  let lastError: string | null = null;
  for (let n = 1; n <= attempts; n++) {
    try {
      const value = await fn();
      if (value !== null && value !== undefined) {
        opts.onAttempt?.(n, null);
        return { value, attempts: n, error: null };
      }
      lastError = "返回空值";
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
    opts.onAttempt?.(n, lastError);
    if (n < attempts) await doSleep(base * 2 ** (n - 1));
  }
  return { value: null, attempts, error: lastError };
}

export function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}
