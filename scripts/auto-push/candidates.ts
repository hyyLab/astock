// 候选清单来自 picks:tomorrow 的落盘快照 data/tomorrow-picks/<asOf>.json。
// eventCandidates 用于 C2 低吸判定；趋势候选 picks[].plans 的「突破追涨」用于追涨标记
// （事件候选类型本身不含 BuyPlan，与选股页 OpenVerdictSection 同一口径，纯前端/脚本关联）。

import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import type { TomorrowPicksResult } from "@/backtest/tomorrowPicks";
import { PATHS, type ChasePlan } from "./core";

export interface SnapshotFile {
  name: string;
  mtime: number;
  data: TomorrowPicksResult;
}

export interface SnapshotSelection {
  snapshot: TomorrowPicksResult | null;
  fileName: string | null;
  /** 快照日期与今天不符、或目录为空时要明示，绝不静默空报。 */
  warning: string | null;
}

/** 纯函数：优先选 nextTradeDate === today 的最新快照，否则取最新并给出告警。 */
export function selectSnapshot(files: SnapshotFile[], today: string): SnapshotSelection {
  const json = files.filter((f) => f.name.endsWith(".json") && !!f.data?.eventCandidates);
  if (!json.length) {
    return { snapshot: null, fileName: null, warning: "候选快照缺失：请先运行 bun run picks:tomorrow 生成 data/tomorrow-picks/<asOf>.json" };
  }
  const sorted = [...json].sort((a, b) => b.mtime - a.mtime);
  const match = sorted.find((f) => f.data.nextTradeDate === today);
  if (match) return { snapshot: match.data, fileName: match.name, warning: null };
  const latest = sorted[0];
  return {
    snapshot: latest.data,
    fileName: latest.name,
    warning: `最新快照 ${latest.name} 的 nextTradeDate=${latest.data.nextTradeDate} 与今日 ${today} 不符（基于 ${latest.data.asOf} 收盘），请确认是否已生成当日候选`,
  };
}

export interface FsPort {
  readDir: (dir: string) => string[];
  readJson: (path: string) => unknown;
  mtime: (path: string) => number;
}

export const nodeFsPort: FsPort = {
  readDir: (dir) => readdirSync(dir),
  readJson: (path) => JSON.parse(readFileSync(path, "utf8")) as unknown,
  mtime: (path) => statSync(path).mtimeMs,
};

/** 读快照目录；目录不存在/损坏文件都转成 warning，不抛给上层。 */
export function loadSnapshots(root: string, fsPort: FsPort = nodeFsPort): { files: SnapshotFile[]; warning: string | null } {
  const dir = join(root, PATHS.snapshotDir);
  let names: string[];
  try {
    names = fsPort.readDir(dir);
  } catch (e) {
    return { files: [], warning: `无法读取候选快照目录 ${PATHS.snapshotDir}：${e instanceof Error ? e.message : String(e)}` };
  }
  const files: SnapshotFile[] = [];
  let broken = 0;
  for (const name of names.filter((n) => n.endsWith(".json"))) {
    try {
      const path = join(dir, name);
      files.push({ name, mtime: fsPort.mtime(path), data: fsPort.readJson(path) as TomorrowPicksResult });
    } catch { broken++; }
  }
  return {
    files,
    warning: broken ? `${broken} 个快照文件解析失败（已跳过）` : null,
  };
}

/** 按 stockCode 关联「突破追涨」计划（trigger / maxChase）。 */
export function chaseMap(picks: TomorrowPicksResult["picks"]): Map<string, ChasePlan> {
  const map = new Map<string, ChasePlan>();
  for (const p of picks ?? []) {
    const plan = p.plans?.find((x) => x.mode === "突破追涨" && x.trigger !== null && x.maxChase !== null);
    if (plan && plan.trigger !== null && plan.maxChase !== null && !map.has(p.stockCode)) {
      map.set(p.stockCode, { trigger: plan.trigger, maxChase: plan.maxChase });
    }
  }
  return map;
}

/** main 4b6bf6f 起 C2Plan 自带 lowT/sigmaT/atr14T；旧快照缺这些字段时不能伪造判定。 */
export function planHasTdayData(plan: unknown): boolean {
  if (!plan || typeof plan !== "object") return false;
  const p = plan as { lowT?: unknown; sigmaT?: unknown; atr14T?: unknown };
  return [p.lowT, p.sigmaT, p.atr14T].every((v) => typeof v === "number" && Number.isFinite(v) && v > 0);
}
