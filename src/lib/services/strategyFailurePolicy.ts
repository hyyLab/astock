// ============================================================
// C2c 条款 14：FAILED 任务重置策略。
//
//   确定性失败（同 fingerprint 仍失败 / 结构性序列化失败）→ 不重置，
//     即使 --force 也拒绝：重跑只会再失败一次并占 Worker 连接。
//   偶发失败（超时 / 连接抖动 / 临时门禁）→ 可重置，但保留 attempts；
//     只有 --force 才清零 attempts（走 FORCE_RESET_FAILED_JOB）。
//
// 判定依据是 StrategyBuildJob.lastError（不改 schema、不加列）。
// C2a Worker 目前把 e.message 原样写进 lastError；结构化错误可直接识别。
// 「fingerprint 相同仍失败」通过 lastError 里的 fp=<sha256> 标记 +
// CLI --fingerprint / 同指纹重复计数判定；Worker 后续在 lastError 末尾
// 追加 fp= 即可让完整判定自动生效，无需改本文件或表结构。
// ============================================================

import {
  SQL, WORKER, type JobStatus,
} from "@/lib/services/strategyContract";

export type FailureKind = "deterministic" | "transient";

export interface ClassifyFailureInput {
  lastError: string | null;
  attempts: number;
  /** CLI --fingerprint：显式给出本次失败的输入指纹。 */
  fingerprint?: string;
  /** 同一 fp 在全部 FAILED 任务中出现次数（CLI --all 时统计）。 */
  repeatedFingerprints?: Readonly<Record<string, number>>;
  maxAttempts?: number;
}

export interface FailureVerdict {
  kind: FailureKind;
  reason: string;
  fingerprint: string | null;
}

/** 结构性错误：输入不变则必然复现，重跑无意义。 */
const DETERMINISTIC_PATTERNS: readonly RegExp[] = [
  /PayloadStructureError/i,
  /circular|cyclic (?:structure|reference)|Converting circular/i,
  /BigInt/i,
  /Do not know how to serialize/i,
  /deterministic(?::|\b)/i,
  /unsupported payload structure/i,
];

const FP_RE = /\bfp=([0-9a-f]{8,64})\b/i;

export function extractFingerprint(lastError: string | null): string | null {
  if (!lastError) return null;
  const m = FP_RE.exec(lastError);
  return m ? m[1].toLowerCase() : null;
}

export function classifyFailure(input: ClassifyFailureInput): FailureVerdict {
  const err = input.lastError ?? "";
  const fp = extractFingerprint(err) ?? (input.fingerprint?.toLowerCase() || null);

  for (const re of DETERMINISTIC_PATTERNS) {
    if (re.test(err)) {
      return { kind: "deterministic", reason: `结构化错误命中 ${re.source}`, fingerprint: fp };
    }
  }

  if (fp) {
    const repeat = input.repeatedFingerprints?.[fp] ?? 0;
    if (repeat >= 2) {
      return {
        kind: "deterministic",
        reason: `同一 fingerprint=${fp} 已失败 ${repeat} 次（输入不变必然复现）`,
        fingerprint: fp,
      };
    }
    // 显式传入相同指纹 + 已有多次尝试 → 判定确定性
    const max = input.maxAttempts ?? WORKER.MAX_ATTEMPTS;
    if (input.fingerprint && input.fingerprint.toLowerCase() === fp && input.attempts >= 2 && input.attempts >= Math.min(max, 2)) {
      return {
        kind: "deterministic",
        reason: `显式 fingerprint=${fp} 与失败记录一致且 attempts=${input.attempts}≥2`,
        fingerprint: fp,
      };
    }
  }

  return {
    kind: "transient",
    reason: fp
      ? `偶发失败（fingerprint=${fp} 无重复失败证据），可重置并保留 attempts`
      : "偶发失败（无确定性错误特征），可重置并保留 attempts",
    fingerprint: fp,
  };
}

export interface ResetPlan {
  allowed: boolean;
  sql: string | null;
  /** 人类可读说明，CLI 原样输出。 */
  message: string;
}

export function resetPlan(verdict: FailureVerdict, force: boolean): ResetPlan {
  if (verdict.kind === "deterministic") {
    return {
      allowed: false,
      sql: null,
      message: `拒绝重置：确定性失败（${verdict.reason}）。--force 也不放行；请修输入/代码后再处理。`,
    };
  }
  return {
    allowed: true,
    sql: force ? SQL.FORCE_RESET_FAILED_JOB : SQL.RESET_FAILED_JOB,
    message: force
      ? "偶发失败 + --force：清零 attempts 并回 PENDING（FORCE_RESET_FAILED_JOB）"
      : "偶发失败：回 PENDING，保留 attempts（RESET_FAILED_JOB）",
  };
}

/** 统计一批 FAILED 任务里各 fingerprint 的出现次数，供 --all 判定。 */
export function countFingerprints(
  rows: readonly { lastError: string | null }[],
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const r of rows) {
    const fp = extractFingerprint(r.lastError);
    if (fp) out[fp] = (out[fp] ?? 0) + 1;
  }
  return out;
}

/** 只有 FAILED 才允许进入重置流程（防止误改 RUNNING / DONE）。 */
export function isResettable(status: string): boolean {
  return (status as JobStatus) === "FAILED";
}
