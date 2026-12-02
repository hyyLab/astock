// ============================================================
// C2c 条款 21：单机告警阈值，先用 ERROR 日志（不引入 Prometheus/MQ）。
//
//   · fallbackRate > 10% 且「持续」30min
//   · PENDING 队列 > 20
//   · 同一交易日连续 3 次 gate-skip
//
// 全部是进程内滑窗计数器（globalThis，HMR 安全），单机够用；跨进程聚合属 P2。
// C3 API 三级读取接入后，在 computed-on-demand / PG_UNAVAILABLE 分支调用
// recordFallback()；C2a Worker 若补一行 recordGateSkip() 即可让 gate-skip
// 计数实时化。当前 CLI status 也会用 DB 快照做一次阈值评估（见 strategy-cli）。
// ============================================================

import { ALERT } from "@/lib/services/strategyContract";

interface FallbackEvent { at: number; isFallback: boolean }

interface ObsGlobal {
  __strategyObs?: {
    events: FallbackEvent[];
    firstBreachAt: number | null;
    gateSkipStreak: number;
    lastGateSkipTradeDate: string | null;
    alerts: string[];
    now: () => number;
  };
}

const g = globalThis as ObsGlobal;

function state() {
  g.__strategyObs ??= {
    events: [], firstBreachAt: null, gateSkipStreak: 0,
    lastGateSkipTradeDate: null, alerts: [], now: () => Date.now(),
  };
  return g.__strategyObs;
}

/** 测试用：注入时钟 / 清空状态。 */
export function __resetStrategyObservability(now: () => number = () => Date.now()): void {
  delete g.__strategyObs;
  state().now = now;
}

function emit(msg: string, meta: Record<string, unknown>): void {
  const line = `[strategy-alert] ERROR ${msg}`;
  console.error(line, meta);
  state().alerts.push(`${state().now()}|${msg}`);
}

const WINDOW_MS = ALERT.FALLBACK_WINDOW_MIN * 60_000;

/** 记录一次 API 读取；isFallback=true 表示走了受控现算（三级读取第③级）。 */
export function recordFallback(isFallback: boolean): void {
  const s = state();
  const at = s.now();
  s.events.push({ at, isFallback });
  // 只保留 30min 窗口（多留一点用于计算「持续」）
  s.events = s.events.filter((e) => e.at >= at - WINDOW_MS * 2);

  const window = s.events.filter((e) => e.at >= at - WINDOW_MS);
  const rate = window.length ? window.filter((e) => e.isFallback).length / window.length : 0;
  const breach = rate > ALERT.FALLBACK_RATE;
  if (!breach) { s.firstBreachAt = null; return; }
  s.firstBreachAt ??= at;
  const heldMs = at - s.firstBreachAt;
  if (heldMs >= WINDOW_MS) {
    emit(`fallbackRate=${(rate * 100).toFixed(1)}% 超过 ${ALERT.FALLBACK_RATE * 100}% 且已持续 ${ALERT.FALLBACK_WINDOW_MIN}min`, {
      fallbackRate: Number(rate.toFixed(4)), samples: window.length, heldMs,
    });
    // 报警后重置计时，避免每来一个事件就刷屏
    s.firstBreachAt = at;
  }
}

export function recordGateSkip(tradeDate: string): void {
  const s = state();
  if (s.lastGateSkipTradeDate !== tradeDate) {
    s.lastGateSkipTradeDate = tradeDate;
    s.gateSkipStreak = 0;
  }
  s.gateSkipStreak += 1;
  if (s.gateSkipStreak >= ALERT.GATE_SKIP_STREAK) {
    emit(`交易日 ${tradeDate} 连续 ${s.gateSkipStreak} 次 gate-skip（阈值 ${ALERT.GATE_SKIP_STREAK}）`, {
      tradeDate, streak: s.gateSkipStreak,
    });
  }
}

export function recordGateSuccess(tradeDate: string): void {
  const s = state();
  if (s.lastGateSkipTradeDate === tradeDate) s.gateSkipStreak = 0;
}

/** CLI status 用：把 DB 快照里的 PENDING 数喂进来做阈值检查。 */
export function evaluateQueueDepth(pending: number): void {
  if (pending > ALERT.PENDING_MAX) {
    emit(`PENDING=${pending} 超过阈值 ${ALERT.PENDING_MAX}（队列积压）`, { pending });
  }
}

/** CLI status 用：DB 快照里的 gate-skip PENDING 行数（近似连续次数）。 */
export function evaluateGateSkipFromDb(rows: number): void {
  if (rows >= ALERT.GATE_SKIP_STREAK) {
    emit(`DB 中 ${rows} 条 PENDING 任务带 gate-skip 标记（阈值连续 ${ALERT.GATE_SKIP_STREAK} 次）`, {
      pendingGateSkipRows: rows,
    });
  }
}

export function fallbackRate(): number {
  const s = state();
  const at = s.now();
  const w = s.events.filter((e) => e.at >= at - WINDOW_MS);
  return w.length ? w.filter((e) => e.isFallback).length / w.length : 0;
}

export function observabilitySnapshot() {
  const s = state();
  return {
    fallbackRate: Number(fallbackRate().toFixed(4)),
    fallbackWindowMin: ALERT.FALLBACK_WINDOW_MIN,
    gateSkipStreak: s.gateSkipStreak,
    firstBreachAt: s.firstBreachAt,
    alerts: [...s.alerts],
    thresholds: {
      fallbackRate: ALERT.FALLBACK_RATE,
      pendingMax: ALERT.PENDING_MAX,
      gateSkipStreak: ALERT.GATE_SKIP_STREAK,
    },
  };
}
