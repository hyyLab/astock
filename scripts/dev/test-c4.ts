// ============================================================
// C4 故障演练总验收（离线，不连 PG、不改数据库、不跑真机）。
//
//   bun scripts/dev/test-c4.ts
//
// 汇总：6 段回归 + 5 项故障演练（drill-c4.ts --all，逐项解析 PASS/FAIL）
//       + 单场景可重复跑 + 红线 + 文档完整性。
// 目标：任何一种故障下 API 都不得重新陷入「每次全量现算挂死」。
// ============================================================

export {};

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const C3_BASELINE = "eae4ac5";

let pass = 0;
const failures: string[] = [];
function check(cond: boolean, msg: string) {
  if (cond) { pass++; console.log("PASS: " + msg); }
  else { failures.push(msg); console.log("FAIL: " + msg); }
}
function headline(n: number, title: string) { console.log(`\n=== ${n}. ${title} ===`); }
function read(rel: string): string { return readFileSync(resolve(ROOT, rel), "utf8"); }

function runBun(script: string, args: string[] = [], timeout = 240_000) {
  const r = spawnSync("bun", [script, ...args], { cwd: ROOT, encoding: "utf8", timeout });
  return { code: r.status ?? -1, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

/** 演练 --all 的完整输出，供第 2 / 4 组复用，避免重复跑三遍。 */
let allDrillOut = "";

// ------------------------------------------------------------
headline(1, "六段回归全绿（C1 / payload / C2a / C2b / C2c / C3）");
{
  for (const [script, expected, label] of [
    ["scripts/dev/verify-strategy-c1.ts", "157 PASS, 0 FAIL", "C1"],
    ["scripts/dev/test-c2a-payload.ts", "6 PASS, 0 FAIL", "payload"],
    ["scripts/dev/test-c2a.ts", "40 PASS, 0 FAIL", "C2a"],
    ["scripts/dev/test-c2b.ts", "71 PASS, 0 FAIL", "C2b"],
    ["scripts/dev/test-c2c.ts", "75 PASS, 0 FAIL", "C2c"],
    ["scripts/dev/test-c3.ts", "95 PASS, 0 FAIL", "C3"],
  ] as const) {
    const r = runBun(script);
    check(r.code === 0 && r.out.includes(expected),
      `${label} 回归 exit=0 / ${expected}（实际 exit=${r.code}）`);
    if (r.code !== 0) console.log(r.out.split("\n").slice(-10).join("\n"));
  }
}

// ------------------------------------------------------------
headline(2, "5 项故障演练：逐项 PASS/FAIL（drill-c4.ts --all）");
{
  const r = runBun("scripts/dev/drill-c4.ts", ["--all"]);
  allDrillOut = r.out;
  check(r.code === 0 && r.out.includes("C4 DRILL VERIFY OK"),
    `drill-c4 --all exit=0 / C4 DRILL VERIFY OK（实际 exit=${r.code}）`);
  const titles: Record<number, string> = {
    1: "Worker 崩溃 / 租约过期", 2: "数据迟到 / 钩子漏触发",
    3: "历史回填 / CollectLog 全局 MAX", 4: "策略升级 / 版本不兼容", 5: "PG 暂时不可用",
  };
  const counts: Record<number, number> = {};
  for (let id = 1; id <= 5; id++) {
    const m = new RegExp(`DRILL_${id}_RESULT: PASS \\(\\d+ PASS, 0 FAIL, computeCalls=(\\d+)\\)`).exec(r.out);
    check(!!m, `演练 ${id}. ${titles[id]} → PASS${m ? `（${m[1]} checks, computeCalls=${m[2]}）` : ""}`);
    if (m) counts[id] = Number(m[2]);
  }
  check(r.out.includes("C4 DRILLS: 5/5 PASS"), "汇总 5/5 PASS");
  const totalChecks = /C4 DRILLS: 5\/5 PASS, (\d+) checks/.exec(r.out);
  check(!!totalChecks && Number(totalChecks[1]) >= 60,
    `演练断言总数 ${totalChecks?.[1] ?? "?"} ≥ 60（覆盖 5 类故障全部分支）`);
  check(r.out.includes("C4 NO FULL-COMPUTE HANG"),
    "输出「API 未重新陷入全量计算挂死」结论行");
  console.log("     ---- drill-c4 --all 原始输出 ----");
  for (const line of r.out.split("\n")) console.log("     " + line);
  console.log("     ---- 原始输出结束 ----");
}

// ------------------------------------------------------------
headline(3, "单场景可重复跑（--drill N 独立重跑）");
{
  for (const id of [1, 3, 5]) {
    const r = runBun("scripts/dev/drill-c4.ts", ["--drill", String(id)]);
    check(r.code === 0 && r.out.includes(`DRILL_${id}_RESULT: PASS`) &&
      r.out.includes("C4 DRILL VERIFY OK"),
      `--drill ${id} 单独重跑 exit=0 / PASS`);
  }
  const list = runBun("scripts/dev/drill-c4.ts", ["--list"], 30_000);
  check(list.code === 0 && list.out.includes("--drill <1..5>") && list.out.includes("--all"),
    "--list 列出全部 5 个场景与用法");
}

// ------------------------------------------------------------
headline(4, "「任何故障下不得全量计算挂死」总判定");
{
  const total = /C4 DRILLS: 5\/5 PASS, \d+ checks, totalComputeCalls=(\d+)/.exec(allDrillOut);
  check(!!total && Number(total[1]) <= 20,
    `全部 5 类故障合计受控现算调用 ${total?.[1] ?? "?"} 次（有界，非每请求全量）`);
  const pg = /DRILL_5_RESULT: PASS \(\d+ PASS, 0 FAIL, computeCalls=(\d+)\)/.exec(allDrillOut);
  check(!!pg && Number(pg[1]) === 0,
    `PG 不可用演练 computeCalls=${pg?.[1] ?? "?"}（503/旧缓存，零现算）`);
  const p1 = /DRILL_1_RESULT: PASS \(\d+ PASS, 0 FAIL, computeCalls=(\d+)\)/.exec(allDrillOut);
  check(!!p1 && Number(p1[1]) <= 5,
    `Worker 崩溃演练 computeCalls=${p1?.[1] ?? "?"}（仅回捞重建，非全量）`);
  const src = read("src/lib/services/strategyRead.ts");
  const route = read("src/app/api/strategies/route.ts");
  check(src.includes("mayCompute(errorKind)") && src.includes("return degrade(ctx, e, errorKind, key, state)"),
    "读路径只有 SNAPSHOT_MISS 允许现算，其余异常全部 degrade（条款 6）");
  check(route.includes("createProductionReadDeps(") && route.includes("readStrategy(deps)") &&
    route.includes("const raw = buildStrategyResponse();"),
    "HTTP 层只在受控现算入口复用 startBuild，快照命中/异常都不碰它");
  check(!allDrillOut.includes("DRILL_5_RESULT: FAIL") && allDrillOut.includes("C4 NO FULL-COMPUTE HANG"),
    "5 类故障演练无一重回全量现算挂死");
}

// ------------------------------------------------------------
headline(5, "交付文档 docs/strategies-precompute-c4.md");
{
  const doc = read("docs/strategies-precompute-c4.md");
  for (const [needle, label] of [
    ["演练 1", "Worker 崩溃"], ["演练 2", "数据迟到"], ["演练 3", "历史回填"],
    ["演练 4", "策略升级"], ["演练 5", "PG 暂时不可用"],
  ] as const) {
    check(doc.includes(needle) && doc.includes(label), `文档含 ${label} 章节`);
  }
  check(doc.includes("PASS") && (doc.includes("未连") || doc.includes("不连")) && doc.includes("main"),
    "文档写明每项结论与红线（未连真实 PG / 未碰 main）");
  check(doc.includes("drill-c4.ts") && doc.includes("test-c4.ts"),
    "文档写明可重复跑的命令");
  check(doc.includes("bunx tsc"), "文档说明 tsc 门槛与沙盒限制");
}

// ------------------------------------------------------------
headline(6, "红线：无 migration/reset/drop、不连真实 PG、无 lock/tsconfig/prisma 改动");
{
  const st = spawnSync("git", ["status", "--porcelain"], { cwd: ROOT, encoding: "utf8" });
  const committed = spawnSync("git", ["diff", "--name-only", C3_BASELINE, "HEAD"], { cwd: ROOT, encoding: "utf8" });
  const changed = [...new Set([
    ...(st.stdout ?? "").split("\n").filter(Boolean).map((l) => l.slice(3)),
    ...(committed.stdout ?? "").split("\n").filter(Boolean),
  ])];
  const allowed = new Set(["src/app/api/picks/route.ts", "src/backtest/tomorrowPicks.ts", "src/components/lb/PicksView.tsx", "tsconfig.tsbuildinfo",
    // feat/picks-worker：/picks 冷启动计算移出请求线程（进程内队列 + 协作式让出），同上先例
    "src/lib/picks/picksJobRunner.ts", "docs/picks-worker-2026-12-03.md", "scripts/perf/bench-picks-coop.ts"]);
  const bad = changed.filter((f) =>
    !allowed.has(f) &&
    /lock|tsconfig|\.env|cred|pat\b|picks|prisma\/|schema\.prisma|migration/i.test(f));
  check(bad.length === 0, `改动清单无越界文件（${bad.length ? bad.join(", ") : "none"}）`);
  check(changed.includes("scripts/dev/drill-c4.ts") &&
    changed.includes("scripts/dev/test-c4.ts") &&
    changed.includes("docs/strategies-precompute-c4.md"),
    "改动清单含演练脚本 / 总验收 / 交付文档");

  const drill = read("scripts/dev/drill-c4.ts");
  const test = read("scripts/dev/test-c4.ts");
  // needle 拆开构造：否则检查脚本自身源码里的这些字面量会自指误命中。
  const dangerous = [
    ["migrate", "reset"].join(" "),
    ["drop", "table"].join(" "),
    "trunc" + "ate",
    ["db", "reset"].join(":"),
  ];
  const lower = (s: string) => s.toLowerCase();
  for (const needle of dangerous) {
    check(!lower(drill).includes(needle) && !lower(test).includes(needle),
      `脚本无 ${needle} 危险操作`);
  }
  const envNeedle = ["DATABASE", "URL"].join("_");
  check(!drill.includes(envNeedle) && !test.includes(envNeedle),
    `演练/验收脚本不读 ${envNeedle}（不连真实 PG）`);
  check(drill.includes("FakeStrategyDb") && drill.includes("mock.module(\"@prisma/client\""),
    "只驱动离线 FakeStrategyDb，用空壳拦掉 Prisma 初始化");
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
  check(pkg.scripts["picks:tomorrow"] === "bun scripts/tomorrow-picks.ts",
    "picks:tomorrow 原样未动");
  check(!!pkg.scripts["strategies:drill-c4"] && !!pkg.scripts["strategies:test-c4"],
    "package.json 新增 strategies:drill-c4 / strategies:test-c4");
  const branch = spawnSync("git", ["branch", "--show-current"], { cwd: ROOT, encoding: "utf8" });
  // V2.1 第 1 步在 feat/open-verdict-ui 上做前端整合，同样只跑离线演练、不连 PG。
  // 沿用 6bd1dde「post-merge main 放宽」的先例，把合法分支追加进白名单。
  // fix/review-findings：2026-12-03 评审修复分支，同样只跑离线演练、不连 PG。
  // feat/sentiment-v2 and feat/auto-push: offline-only branches, same whitelist precedent.
  // fix/page-blank：2026-12-03 前端白屏最小修复分支（前端组件 + 文档，不碰 API/DB），沿用同一白名单前例。
  // feat/picks-worker：2026-12-03 /picks 冷启动计算移出请求线程（进程内队列 + 协作式让出），离线演练，同前例。
  // fix/collect-duplicate：2026-12-03 采集重复行修复分支，同样只跑离线验收、不连 PG。
  check(["feat/strategies-precompute", "main", "feat/open-verdict-ui", "fix/review-findings", "feat/sentiment-v2", "feat/auto-push", "fix/page-blank", "feat/picks-worker", "fix/collect-duplicate"].includes((branch.stdout ?? "").trim()),
    `当前分支在允许清单内（实际 ${(branch.stdout ?? "").trim() || "?"}）`);
  // 远端 main 的哈希由交付复核单独用 git ls-remote 确认（脚本不依赖网络）。
  console.log(`     evidence: changedFiles=${changed.length}: ${changed.join(", ")}`);
}

console.log(`\n${pass} PASS, ${failures.length} FAIL`);
if (failures.length) {
  console.error("失败项：\n - " + failures.join("\n - "));
  process.exit(1);
}
console.log("C4 VERIFY OK");
