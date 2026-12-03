// ============================================================
// payload 落库前规范化 + 行数指纹（C1 纯函数，可独立测试）。
//
// 裁决要点：
//  · NaN/Infinity → null 后「仍然落库」（null 是合法 JSONB 值）+ 打点告警；
//    必须「先递归扫原始 payload 再 stringify」，因为 stringify 已经把 NaN 变成 null，
//    扫不到原始路径了。
//  · 仅结构性序列化失败（循环引用 / BigInt / stringify 自身抛错）才抛
//    PayloadStructureError，由 C2a 跳过落库；旧 READY 不受影响。
// ============================================================

import { createHash } from "node:crypto";

export class PayloadStructureError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PayloadStructureError";
  }
}

export interface NormalizedStrategyPayload {
  /** 规范化后的对象（可直接交给 Prisma 的 Json 字段）。 */
  value: unknown;
  /** 已确保可被 JSONB 接受的文本，用于 raw SQL 的 $n::jsonb。 */
  json: string;
  bytes: number;
  /** 非有限数被替换为 null 的路径，供 ERROR/WARN 打点。 */
  nullifiedPaths: string[];
  /** 按 JSON 语义被省略的路径（undefined / function / symbol），供告警。 */
  droppedPaths: string[];
}

function describePath(base: string, key: string | number): string {
  return typeof key === "number" ? `${base}[${key}]` : base ? `${base}.${key}` : key;
}

function walk(
  value: unknown,
  path: string,
  ancestors: Set<object>,
  nullified: string[],
  dropped: string[],
): unknown {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      nullified.push(path || "<root>");
      return null;
    }
    return value;
  }
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "bigint") {
    throw new PayloadStructureError(`BigInt 无法序列化为 JSONB：${path || "<root>"}`);
  }
  if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") {
    dropped.push(path || "<root>");
    return undefined;
  }
  if (typeof value !== "object") {
    throw new PayloadStructureError(`未知值类型 ${typeof value}：${path || "<root>"}`);
  }

  const obj = value as object;
  if (ancestors.has(obj)) {
    throw new PayloadStructureError(`循环引用：${path || "<root>"}`);
  }
  ancestors.add(obj);
  try {
    if (Array.isArray(value)) {
      return value.map((item, i) =>
        walk(item, describePath(path, i), ancestors, nullified, dropped),
      );
    }
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj as Record<string, unknown>).sort()) {
      const child = walk(
        (obj as Record<string, unknown>)[key],
        describePath(path, key),
        ancestors,
        nullified,
        dropped,
      );
      if (child !== undefined) out[key] = child;
    }
    return out;
  } finally {
    ancestors.delete(obj);
  }
}

/** 先扫原始 → 再 stringify；结构性失败抛错，非有限数只告警不阻断落库。 */
export function normalizeStrategyPayload(payload: unknown): NormalizedStrategyPayload {
  const nullifiedPaths: string[] = [];
  const droppedPaths: string[] = [];
  const value = walk(payload, "", new Set<object>(), nullifiedPaths, droppedPaths);
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch (e) {
    throw new PayloadStructureError(`JSON.stringify 失败：${(e as Error).message}`);
  }
  if (typeof json !== "string") {
    throw new PayloadStructureError("JSON.stringify 返回 undefined（根值不可序列化）");
  }
  return {
    value,
    json,
    bytes: Buffer.byteLength(json, "utf8"),
    nullifiedPaths,
    droppedPaths,
  };
}

/**
 * rowCountFingerprint：只做「行数级」一致性断言（固定排序 + sha256），
 * 发现不了「改值不改行数」。真正的输入变化判定靠 DataRevision.revision。
 * 键按字典序排序，保证确定性；不要改成 JSON.stringify(原始对象) 的散序版本。
 */
export function rowCountFingerprint(counts: Record<string, number>): string {
  const canonical = Object.keys(counts)
    .sort()
    .map((k) => `${k}=${counts[k]}`)
    .join("\n");
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}
