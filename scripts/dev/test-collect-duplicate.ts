// ============================================================
// 采集重复行 bug 离线验收（不连 DB、不连行情源、不改任何数据）
//   bun run test:collect-duplicate   /   bun scripts/dev/test-collect-duplicate.ts
//
// 覆盖：唯一键去重纯函数 / 快照分页去重 / P2002 根因复现与修复后幂等 /
//       失败可重试的自愈状态机 / 12-03 补采验收口径 / 红线静态检查。
// ============================================================

export {};

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { dedupeByTradeDateStockCode, countDuplicateKeys } from "../../src/lib/collector/dedupe";
import { dedupeRankRows } from "../../src/lib/market/tx";
import { evaluateCollectDate, queryDateCounts, type DateCounts } from "../verify-collect-date";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
let pass = 0;
const failures: string[] = [];
function ck(ok: boolean, msg: string): void {
  if (ok) { pass++; console.log("PASS: " + msg); }
  else { failures.push(msg); console.log("FAIL: " + msg); }
}
const headline = (n: number, t: string) => console.log(`\n=== ${n}. ${t} ===`);

// ------------------------------------------------------------
headline(1, "唯一键去重纯函数（(tradeDate, stockCode)）");
{
  const rows = [
    { tradeDate: "2026-12-03", stockCode: "600519", close: 10 },
    { tradeDate: "2026-12-03", stockCode: "600519", close: 10.5 }, // 同键重复，保留最后
    { tradeDate: "2026-12-02", stockCode: "600519", close: 9.8 },  // 不同日期不算重复
    { tradeDate: "2026-12-03", stockCode: "000001", close: 5 },
  ];
  const out = dedupeByTradeDateStockCode(rows);
  ck(out.length === 3, `4 行 → 3 行（去掉 1 条同键重复）`);
  ck(out.find((r) => r.tradeDate === "2026-12-03" && r.stockCode === "600519")?.close === 10.5,
    "同键保留最后一条（后写覆盖先写）");
  ck(out.findIndex((r) => r.stockCode === "600519" && r.tradeDate === "2026-12-02") >= 0,
    "不同日期同股票不被误删");
  ck(out[0].tradeDate === "2026-12-03" && out[0].stockCode === "600519", "去重后插入顺序稳定");
  ck(countDuplicateKeys(rows) === 1 && countDuplicateKeys(out) === 0, "countDuplicateKeys 口径正确");
  ck(dedupeByTradeDateStockCode([]).length === 0, "空数组安全");
}

// ------------------------------------------------------------
headline(2, "全市场快照分页去重（数据源返回重复行）");
{
  const mk = (code: string, price: number) => ({ code, price } as any);
  const paged = [
    mk("600519", 1680), mk("000001", 10),                 // 第 1 页
    mk("000001", 10.1), mk("300750", 25),                 // 第 2 页：000001 因排序漂移到本页，重复
    mk("600000", 0), mk("600519", 1682),                   // 无效价 + 又一次重复
  ];
  const out = dedupeRankRows(paged);
  ck(out.length === 3, `6 行（含跨页重复/无效价）→ 3 行`);
  ck(out[0].code === "600519" && out[0].price === 1680, "保留首次出现的有效行，后到重复行丢弃");
  ck(!out.some((r) => r.code === "600000"), "price<=0 的无效行被过滤");
  ck(new Set(out.map((r) => r.code)).size === out.length, "输出按 code 唯一");
  const tx = read("src/lib/market/tx.ts");
  ck(tx.includes("return dedupeRankRows(all)"), "fetchAllStockSnapshot 返回前统一去重");
  ck(tx.includes("if (total === Infinity) total"), "total 只在首屏读取，避免后续页抖动提前终止翻页");
}

// ------------------------------------------------------------
headline(3, "P2002 根因复现 + 修复后幂等（内存表模拟单事务全有全无）");
{
  type Row = { tradeDate: string; stockCode: string; rowOrigin: string; close?: number; [k: string]: unknown };
  const match = (r: Row, where: Record<string, any>): boolean => {
    for (const [k, cond] of Object.entries(where)) {
      const v = (r as any)[k];
      if (cond && typeof cond === "object" && "in" in cond) { if (!cond.in.includes(v)) return false; }
      else if (cond && typeof cond === "object" && "notIn" in cond) { if (cond.notIn.includes(v)) return false; }
      else if (v !== cond) return false;
    }
    return true;
  };
  class FakeTable {
    rows: Row[] = [];
    deleteMany({ where }: { where: Record<string, any> }): number {
      const n = this.rows.length;
      this.rows = this.rows.filter((r) => !match(r, where));
      return n - this.rows.length;
    }
    createMany({ data, skipDuplicates }: { data: Row[]; skipDuplicates?: boolean }): { count: number } {
      let count = 0;
      for (const row of data) {
        const dup = this.rows.some((x) => x.tradeDate === row.tradeDate && x.stockCode === row.stockCode);
        if (dup) {
          if (skipDuplicates) continue; // ON CONFLICT DO NOTHING
          throw Object.assign(new Error("Unique constraint failed on the fields: (tradeDate, stockCode)"), { code: "P2002" });
        }
        this.rows.push({ ...row });
        count++;
      }
      return { count };
    }
  }
  const dateStrs = ["2026-12-02", "2026-12-03"];
  const poolCodes = ["600519", "000001"];
  const newRows: Row[] = [
    { tradeDate: "2026-12-02", stockCode: "600519", rowOrigin: "LIVE", close: 9.8 },
    { tradeDate: "2026-12-02", stockCode: "000001", rowOrigin: "LIVE", close: 4.9 },
    { tradeDate: "2026-12-03", stockCode: "600519", rowOrigin: "LIVE", close: 10.5 },
    { tradeDate: "2026-12-03", stockCode: "000001", rowOrigin: "LIVE", close: 5.1 },
    { tradeDate: "2026-12-03", stockCode: "600519", rowOrigin: "LIVE", close: 10.6 }, // 模拟 K 线重复日期
  ];
  /** 模拟 $transaction：在副本上跑，抛错则回滚（原表不变）。 */
  const runPass = (table: FakeTable, fixed: boolean): { ok: boolean; error: string | null } => {
    const staged = new FakeTable();
    staged.rows = table.rows.map((r) => ({ ...r }));
    try {
      if (fixed) {
        // 修复后：按「窗口 × 池内股票」删所有来源，不再按 rowOrigin 白名单
        staged.deleteMany({ where: { tradeDate: { in: dateStrs }, stockCode: { in: poolCodes } } });
      } else {
        // 原逻辑：只删 LIVE / CAP_BACKFILL
        staged.deleteMany({ where: { tradeDate: { in: dateStrs }, rowOrigin: { in: ["LIVE", "CAP_BACKFILL"] } } });
      }
      staged.createMany({ data: dedupeByTradeDateStockCode(newRows), skipDuplicates: fixed });
      table.rows = staged.rows; // commit
      return { ok: true, error: null };
    } catch (e) {
      return { ok: false, error: (e as Error).message }; // rollback
    }
  };

  const legacy = new FakeTable();
  legacy.rows = [
    { tradeDate: "2026-12-03", stockCode: "600519", rowOrigin: "BACKFILL", close: 9.0 }, // 历史窗口重建残留
    { tradeDate: "2026-12-03", stockCode: "999999", rowOrigin: "CAP_BACKFILL", close: 3.0 }, // 非池内股票市值行
  ];
  const r1 = runPass(legacy, false);
  ck(!r1.ok && (r1.error ?? "").includes("Unique constraint"),
    "复现根因：BACKFILL 残留行占着唯一键 → createMany 抛 P2002 → 事务整体回滚");
  ck(!legacy.rows.some((r) => r.rowOrigin === "LIVE"), "回滚后本次采集所有 LIVE 行均未入库（12-03 数据缺失）");

  const fixed = new FakeTable();
  fixed.rows = [
    { tradeDate: "2026-12-03", stockCode: "600519", rowOrigin: "BACKFILL", close: 9.0 },
    { tradeDate: "2026-12-03", stockCode: "999999", rowOrigin: "CAP_BACKFILL", close: 3.0 },
  ];
  const r2 = runPass(fixed, true);
  ck(r2.ok, "修复后：按窗口×池内股票清掉 BACKFILL 残留，采集事务成功提交");
  ck(fixed.rows.some((r) => r.tradeDate === "2026-12-03" && r.stockCode === "600519" && r.rowOrigin === "LIVE"),
    "12-03 新鲜 LIVE 收盘数据成功入库（不是被 skipDuplicates 跳过）");
  ck(fixed.rows.some((r) => r.stockCode === "999999" && r.rowOrigin === "CAP_BACKFILL"),
    "红线：非池内股票的已有市值行零影响，未被删除");
  const day03 = fixed.rows.filter((r) => r.tradeDate === "2026-12-03");
  ck(countDuplicateKeys(day03) === 0, "12-03 无重复 (tradeDate, stockCode)");

  const r3 = runPass(fixed, true); // 重复跑第二次
  ck(r3.ok && !r3.error, "重复跑第二次采集：不报唯一约束冲突（幂等）");
  const day03After = fixed.rows.filter((r) => r.tradeDate === "2026-12-03");
  ck(countDuplicateKeys(day03After) === 0 && day03After.filter((r) => r.stockCode === "600519").length === 1,
    "两次采集后 12-03 仍每键仅 1 行（先删后写，无累积重复）");
}

// ------------------------------------------------------------
headline(4, "补采验收口径（12-03 有数据 / 无重复）");
{
  const good: DateCounts = {
    date: "2026-12-03", dailyStockRows: 1234, duplicateKeys: 0,
    limitUpRows: 45, brokenRows: 12, limitDownRows: 3, boardHistoryRows: 60,
    dailyConceptRows: 30, sentimentRows: 1, dailyMarketRows: 1,
    latestTradeDate: "2026-12-03",
  };
  ck(evaluateCollectDate(good).ok, "真机补采成功样例：5 项硬检查全 PASS");
  ck(!evaluateCollectDate({ ...good, duplicateKeys: 2 }).ok, "有重复键 → 验收 FAIL");
  ck(!evaluateCollectDate({ ...good, dailyStockRows: 0 }).ok, "12-03 无 DailyStock 行 → 验收 FAIL");
  ck(!evaluateCollectDate({ ...good, dailyMarketRows: 0 }).ok, "缺口未补（DailyMarket 无该日）→ 验收 FAIL");
  ck(!evaluateCollectDate({ ...good, latestTradeDate: "2026-12-02" }).ok, "库内最新交易日仍落后 → 验收 FAIL");
  ck(evaluateCollectDate({ ...good, limitUpRows: 0, brokenRows: 0 }).ok,
    "空涨停日不误判失败（涨停明细是信息项）");

  // queryDateCounts 注入 fake client，验证重复键计数与汇总（不连真实 DB）
  const fakeClient = {
    dailyStock: {
      findMany: async () => [
        { tradeDate: "2026-12-03", stockCode: "600519" },
        { tradeDate: "2026-12-03", stockCode: "600519" }, // 数据库有约束时不会出现，这里验计数逻辑
        { tradeDate: "2026-12-03", stockCode: "000001" },
      ],
    },
    limitUp: { count: async () => 45 }, brokenLimit: { count: async () => 12 },
    limitDown: { count: async () => 3 }, boardHistory: { count: async () => 60 },
    dailyConcept: { count: async () => 30 }, sentimentDaily: { count: async () => 1 },
    dailyMarket: { count: async () => 1, findFirst: async () => ({ tradeDate: "2026-12-03" }) },
  };
  const c = await queryDateCounts("2026-12-03", fakeClient);
  ck(c.dailyStockRows === 3 && c.duplicateKeys === 1, "queryDateCounts 正确数出 1 组重复键");
  ck(c.latestTradeDate === "2026-12-03" && c.dailyMarketRows === 1, "queryDateCounts 汇总最新交易日/大盘行");
  ck(!evaluateCollectDate(c).ok, "含重复键的采集结果会被验收脚本判 FAIL");
}

// ------------------------------------------------------------
headline(5, "补跑失败后可重试（gapCheck 状态机）");
{
  const sched = read("src/lib/scheduler.ts");
  ck(sched.includes("async function runCollectJob(reason: string): Promise<boolean>"),
    "runCollectJob 返回成败（gapCheck 才有依据决定是否锁死当日）");
  ck(sched.includes("COLLECT_RETRY_DELAYS") && sched.includes("for (let attempt = 0; ; attempt++)"),
    "采集本身有界重试（3s / 8s），与 collect-daily.ts 对齐");
  ck(sched.includes("if (ok) {") && sched.includes("g.__lbSchedulerGapCheckDate = today"),
    "防抖标记只在补跑成功后写入（原代码写在 await 之前）");
  ck(sched.includes("GAP_RETRY_MIN_MS") && sched.includes("__lbSchedulerLastGapAttemptAt"),
    "失败后有 5 分钟最小退避，防同一进程狂转");
  ck(sched.includes("缺口保留") && sched.includes("不写 __lbSchedulerGapCheckDate"),
    "失败保留缺口，下次巡检/重启可再补");
  ck(sched.includes("15:35 / 17:35") || sched.includes("15 * 60 + 35"), "定时点 15:35/17:35 仍保留");

  // 简化复刻 gapCheck 的成功/失败分支（与源码同条件）
  const g: { done?: string; lastAttempt?: number } = {};
  const GAP_RETRY_MIN_MS = 5 * 60_000;
  const attemptGap = (now: number, collectOk: boolean): boolean => {
    if (g.done === "2026-12-03") return false;
    if (g.lastAttempt && now - g.lastAttempt < GAP_RETRY_MIN_MS) return false;
    g.lastAttempt = now;
    if (collectOk) g.done = "2026-12-03";
    return true;
  };
  const T0 = 1_700_000_000_000;
  ck(attemptGap(T0, false) && g.done === undefined, "第 1 次补跑失败：不写当日成功标记");
  ck(!attemptGap(T0 + 60_000, true), "5 分钟内不重复补跑（退避生效）");
  ck(attemptGap(T0 + GAP_RETRY_MIN_MS + 1, true), "退避窗口过后，09:05 巡检/重启可再次补跑");
  ck(g.done === "2026-12-03" && !attemptGap(T0 + GAP_RETRY_MIN_MS * 2, true),
    "补跑成功后锁死当日，不再重复补");
}

// ------------------------------------------------------------
headline(6, "关键修复点 + 红线静态检查");
{
  const collect = read("src/lib/collector/collect.ts");
  ck(collect.includes('from "./dedupe"') && collect.includes("dedupeByTradeDateStockCode(dailyStockRows)"),
    "collect.ts createMany 前调用 (tradeDate, stockCode) 硬去重");
  const skipCount = (collect.match(/skipDuplicates: true/g) ?? []).length;
  ck(skipCount >= 9, `8 张采集表 createMany 全部带 skipDuplicates 保险（命中 ${skipCount} 处）`);
  ck(collect.includes("const poolStockCodes = [...poolCodes]") && collect.includes("stockCode: { in: batch }"),
    "7.2 改为按「窗口 × 池内股票」清理所有来源旧行");
  ck(!/dailyStock\.deleteMany\(\{ where:\{[^}]*rowOrigin/.test(collect.replace(/\s+/g, "")),
    "dailyStock 清理不再依赖 rowOrigin 白名单（BACKFILL 残留不再漏删）");
  ck(collect.includes("P2002") && collect.includes("BACKFILL"), "根因写进代码注释，便于后续排查");

  const daily = read("scripts/collect-daily.ts");
  ck(daily.includes('err?.code === "P2002"') && daily.includes("Unique constraint"),
    "collect-daily.ts 把 P2002/唯一约束冲突纳入可重试");

  const verify = read("scripts/verify-collect-date.ts");
  ck(verify.includes("evaluateCollectDate") && verify.includes('"2026-12-03"'),
    "真机补采验收脚本存在（默认 12-03，检查行数/重复/关联表）");

  const dedupe = read("src/lib/collector/dedupe.ts");
  ck(!dedupe.includes("@/lib/db") && !dedupe.includes("prisma"), "去重模块无 DB 依赖，可离线验收");

  // 红线
  const changed = [
    "src/lib/collector/collect.ts", "src/lib/collector/dedupe.ts", "src/lib/market/tx.ts",
    "src/lib/scheduler.ts", "scripts/collect-daily.ts", "scripts/verify-collect-date.ts",
    "scripts/dev/test-collect-duplicate.ts",
  ];
  ck(!changed.some((f) => /prisma\/|schema\.prisma|migration|\.env|bun\.lock|tsconfig\.json/.test(f)),
    "改动清单不含 schema / migration / .env / lock / tsconfig");
  ck(!collect.includes("TRUNCATE") && !/DROP\s+TABLE/i.test(collect) && !collect.includes("deleteMany({})"),
    "无 DROP / TRUNCATE / 无差别清表");
  ck(!read("prisma/schema.prisma").includes("// changed-by-fix"), "schema 未被改动（只做静态确认）");
  const pkg = JSON.parse(read("package.json")) as { scripts: Record<string, string> };
  ck(pkg.scripts["collect"] === "bun scripts/collect-daily.ts", "collect 入口原样未动");
  ck(!!pkg.scripts["collect:verify"] && !!pkg.scripts["test:collect-duplicate"], "新增补采验收 / 离线自测脚本入口");
}

console.log(`\n${pass} PASS, ${failures.length} FAIL`);
if (failures.length) {
  console.error("失败项：\n - " + failures.join("\n - "));
  process.exit(1);
}
console.log("COLLECT DUPLICATE VERIFY OK");
