// ============================================================
// 预计算改造的统一时区门面。
//
// 实现沿用仓库既有约定：UTC+8 偏移后用 getUTC* 读取，不依赖容器 TZ，
// 因此 Docker 默认 UTC 下不会错一天。BJ_TZ 是「显式声明」供运维文档与外部
// cron 使用（CRON_TZ=Asia/Shanghai），不是运行时依赖；不要改写成 Intl 时区解析。
//
// 复用 intradayMoves.ts 的实现，避免仓库里出现第三份 bjNow。
// ============================================================

export const BJ_TZ = "Asia/Shanghai" as const;
export const BJ_OFFSET_MS = 8 * 3600_000;

export { bjNow, bjDateStr, bjHHMM } from "@/lib/calc/intradayMoves";

/** 与 intradayMoves.ts / scheduler.ts 内私有 isWeekday 同口径（getUTCDay）。 */
export function isBjWeekday(d: Date): boolean {
  const day = d.getUTCDay();
  return day >= 1 && day <= 5;
}

/** 对账调度用时间槽幂等键，不依赖精确分钟触发。 */
export const RECONCILE_SLOTS = ["reconcile-17", "reconcile-21"] as const;
export type ReconcileSlot = (typeof RECONCILE_SLOTS)[number];

export function reconcileSlotKey(date: string, slot: ReconcileSlot): string {
  return `${date}:${slot}`;
}
