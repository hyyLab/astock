// 交易日历 + 时点闸门（纯函数；北京时间统一走 @/lib/time/bj 的 UTC+8 偏移约定）。

import { BJ_OFFSET_MS, bjDateStr, bjHHMM, isBjWeekday } from "@/lib/time/bj";
import { WINDOWS, hhmmToMinutes, type PushJob } from "./core";

/**
 * 2026 年 A 股休市日「示例表」：周末 + 法定节假日区间。
 * 仅为可运行的默认值，**以上交所/深交所当年公告为准**，运维可用
 * data/holidays.json = { "holidays": ["YYYY-MM-DD", ...] } 覆盖（覆盖后不再用本表）。
 */
export const DEFAULT_HOLIDAYS_2026: readonly string[] = [
  "2026-01-01", "2026-01-02",
  "2026-02-16", "2026-02-17", "2026-02-18", "2026-02-19", "2026-02-20", "2026-02-23", "2026-02-24",
  "2026-04-06",
  "2026-05-01", "2026-05-04", "2026-05-05",
  "2026-06-19",
  "2026-09-25",
  "2026-10-01", "2026-10-02", "2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08",
];

export function parseHolidays(raw: unknown): Set<string> | null {
  if (!raw || typeof raw !== "object") return null;
  const v = (raw as { holidays?: unknown }).holidays;
  if (!Array.isArray(v)) return null;
  const set = new Set<string>();
  for (const x of v) {
    if (typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x)) set.add(x);
  }
  return set;
}

export function holidaySet(raw: unknown): Set<string> {
  return parseHolidays(raw) ?? new Set(DEFAULT_HOLIDAYS_2026);
}

/** 周末 + 节假日表；调休周末A股照常休市，因此周末一律跳过。 */
export function isTradingDate(date: string, holidays: Set<string>): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  if (holidays.has(date)) return false;
  const d = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(d.getTime())) return false;
  return isBjWeekday(d);
}

export function inWindow(job: PushJob, hhmm: string): boolean {
  const w = WINDOWS[job];
  const t = hhmmToMinutes(hhmm);
  return t >= hhmmToMinutes(w.from) && t <= hhmmToMinutes(w.to);
}

export interface GateInput {
  job: PushJob;
  /** 真实 UTC 时间；内部按 UTC+8 偏移换算，不依赖容器 TZ。 */
  now: Date;
  holidays: Set<string>;
  /** 验收 / 补跑：跳过日历与时间窗判断。 */
  force?: boolean;
  /** 显式指定北京时间 HH:MM（离线测试用）。 */
  hhmm?: string;
  /** 显式指定北京时间日期 YYYY-MM-DD（离线测试用）。 */
  date?: string;
}

export interface GateResult {
  run: boolean;
  reason: string;
  date: string;
  hhmm: string;
}

/**
 * 闸门结果必须写日志（由 run.ts 负责），「非交易日不推」不是静默退出。
 * 计划任务补跑落在窗外时 run=false，避免半夜/午间误推。
 */
export function gate(input: GateInput): GateResult {
  const bj = new Date(input.now.getTime() + BJ_OFFSET_MS);
  const date = input.date ?? bjDateStr(bj);
  const hhmm = input.hhmm ?? bjHHMM(bj);
  if (input.force) return { run: true, reason: "force（跳过日历/时点闸门）", date, hhmm };
  if (!isTradingDate(date, input.holidays)) {
    return { run: false, reason: `非交易日（周末或休市日 ${date}）`, date, hhmm };
  }
  if (!inWindow(input.job, hhmm)) {
    const w = WINDOWS[input.job];
    return { run: false, reason: `不在 ${input.job} 推送窗口 ${w.from}–${w.to}（当前 ${hhmm}）`, date, hhmm };
  }
  return { run: true, reason: `交易日 ${date} ${hhmm} 在窗口内`, date, hhmm };
}
