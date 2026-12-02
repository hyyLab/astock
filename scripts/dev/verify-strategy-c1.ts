// C1 一键验收：① Prisma schema 与 migration 完全一致（逐列/逐约束，不只看 generate）
//               ② 纯函数单测  ③ SQL 契约片段断言
// 用法：bun scripts/dev/verify-strategy-c1.ts
// 纯文本 + 纯函数，不需要 DATABASE_URL，也不需要 prisma generate。

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { bjDateStr, bjNow, BJ_OFFSET_MS, BJ_TZ, isBjWeekday, reconcileSlotKey } from "../../src/lib/time/bj";
import {
  CURRENT_SNAPSHOT_SCHEMA_VERSION,
  CURRENT_STRATEGY_VERSION,
  currentStrategyKey,
  parseStrategyCacheKey,
  strategyCacheKey,
} from "../../src/lib/services/strategyVersion";
import {
  JOB_STATUS,
  SNAPSHOT_STATUS,
  SQL,
  DATA_GATE,
  RECONCILE,
  WORKER,
  ALERT,
  READ_ERROR_KIND,
} from "../../src/lib/services/strategyContract";
import {
  PayloadStructureError,
  normalizeStrategyPayload,
  rowCountFingerprint,
} from "../../src/lib/services/strategyPayload";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
let pass = 0;
const failures: string[] = [];
function check(cond: boolean, msg: string) {
  if (cond) { pass++; console.log("PASS: " + msg); }
  else { failures.push(msg); console.log("FAIL: " + msg); }
}

// ------------------------------------------------------------
// ① schema ↔ migration 一致性
// ------------------------------------------------------------

const schemaText = readFileSync(resolve(ROOT, "prisma/schema.prisma"), "utf8");
const migrationText = readFileSync(
  resolve(ROOT, "prisma/migrations/202612030001_strategy_precompute/migration.sql"),
  "utf8",
);

interface Col {
  name: string;
  type: string;
  notNull: boolean;
  defaultSql: string | null;
}
interface TableSpec {
  name: string;
  cols: Col[];
  pk: string[] | null;
  uniqueIndexes: Array<{ name: string; cols: string[] }>;
  indexes: Array<{ name: string; cols: string[] }>;
}

function block(text: string, header: RegExp): string {
  const m = header.exec(text);
  if (!m) throw new Error("找不到块: " + header);
  const start = text.indexOf("{", m.index);
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return text.slice(start + 1, i);
  }
  throw new Error("块未闭合: " + header);
}

const TYPE_MAP: Record<string, string> = {
  String: "TEXT", Int: "INTEGER", Boolean: "BOOLEAN", Json: "JSONB", DateTime: "TIMESTAMPTZ(3)",
};
function defaultOf(rest: string): string | null {
  const tag = "@default(";
  const i = rest.indexOf(tag);
  if (i < 0) return null;
  const open = i + tag.length - 1;
  let depth = 0, end = -1;
  for (let j = open; j < rest.length; j++) {
    if (rest[j] === "(") depth++;
    else if (rest[j] === ")" && --depth === 0) { end = j; break; }
  }
  if (end < 0) return null;
  const v = rest.slice(open + 1, end).trim();
  if (v === "now()") return "NOW()";
  if (v === "autoincrement()") return null;
  if (v === "false" || v === "0" || /^\d+$/.test(v)) return v;
  if (/^".*"$/.test(v)) return `'${v.slice(1, -1)}'`;
  return v;
}

function parseSchemaModels(): Map<string, TableSpec> {
  const out = new Map<string, TableSpec>();
  for (const name of ["DataRevision", "StrategyBuildJob", "StrategySnapshot"]) {
    const body = block(schemaText, new RegExp(`model ${name} \\{`));
    const cols: Col[] = [];
    let pk: string[] | null = null;
    const uniqueIndexes: TableSpec["uniqueIndexes"] = [];
    const indexes: TableSpec["indexes"] = [];
    for (const raw of body.split("\n")) {
      const line = raw.replace(/\/\/.*$/, "").trim();
      if (!line) continue;
      const uniq = /^@@unique\(\[([^\]]+)\]\)/.exec(line);
      if (uniq) {
        const c = uniq[1].split(",").map((x) => x.trim());
        uniqueIndexes.push({ name: `${name}_${c.join("_")}_key`, cols: c });
        continue;
      }
      const idx = /^@@index\(\[([^\]]+)\]\)/.exec(line);
      if (idx) {
        const c = idx[1].split(",").map((x) => x.trim());
        indexes.push({ name: `${name}_${c.join("_")}_idx`, cols: c });
        continue;
      }
      const fm = /^(\w+)\s+(\w+)(\?)?\s*(.*)$/.exec(line);
      if (!fm) continue;
      const [, field, type, opt, rest] = fm;
      const isSerial = rest.includes("autoincrement()");
      const isPrimary = rest.includes("@id");
      if (isPrimary) pk = [field];
      cols.push({
        name: field,
        type: isSerial ? "SERIAL" : (TYPE_MAP[type] ?? type),
        notNull: !opt,
        defaultSql: defaultOf(rest),
      });
    }
    out.set(name, { name, cols, pk, uniqueIndexes, indexes });
  }
  return out;
}

function parseMigration(): Map<string, TableSpec> {
  const out = new Map<string, TableSpec>();
  const tableRe = /CREATE TABLE IF NOT EXISTS "([^"]+)" \(/g;
  let m: RegExpExecArray | null;
  while ((m = tableRe.exec(migrationText))) {
    const name = m[1];
    const start = migrationText.indexOf("(", m.index + m[0].length - 1);
    let depth = 0, end = start;
    for (let i = start; i < migrationText.length; i++) {
      if (migrationText[i] === "(") depth++;
      else if (migrationText[i] === ")" && --depth === 0) { end = i; break; }
    }
    const body = migrationText.slice(start + 1, end);
    const cols: Col[] = [];
    let pk: string[] | null = null;
    for (const raw of body.split("\n")) {
      const line = raw.trim().replace(/,\s*$/, "");
      if (!line) continue;
      const pkm = /^CONSTRAINT "[^"]+" PRIMARY KEY \((.+)\)$/.exec(line);
      if (pkm) { pk = [...pkm[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]); continue; }
      const cm = /^"([^"]+)"\s+([A-Za-z0-9()]+)(.*)$/.exec(line);
      if (!cm) continue;
      const [, col, type, rest] = cm;
      const dm = /\bDEFAULT\s+(.+)$/.exec(rest.trim());
      cols.push({
        name: col, type,
        notNull: /\bNOT NULL\b/.test(rest),
        defaultSql: dm ? dm[1].trim() : null,
      });
    }
    out.set(name, { name, cols, pk, uniqueIndexes: [], indexes: [] });
  }
  const idxRe = /CREATE (UNIQUE )?INDEX IF NOT EXISTS "([^"]+)"\s+ON "([^"]+)" \(([^)]+)\)/g;
  while ((m = idxRe.exec(migrationText))) {
    const t = out.get(m[3]);
    if (!t) continue;
    const cols = [...m[4].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
    (m[1] ? t.uniqueIndexes : t.indexes).push({ name: m[2], cols });
  }
  return out;
}

const schemaTables = parseSchemaModels();
const migrationTables = parseMigration();

check(
  [...schemaTables.keys()].sort().join(",") === [...migrationTables.keys()].sort().join(","),
  "schema 与 migration 表名集合一致（3 张表）",
);
for (const [name, s] of schemaTables) {
  const g = migrationTables.get(name);
  if (!g) { check(false, `${name}: migration 缺表`); continue; }
  const sc = s.cols.map((c) => c.name).sort().join(",");
  const gc = g.cols.map((c) => c.name).sort().join(",");
  check(sc === gc, `${name}: 列名集合一致 (${s.cols.length} 列)`);
  for (const col of s.cols) {
    const mc = g.cols.find((c) => c.name === col.name);
    if (!mc) { check(false, `${name}.${col.name}: migration 缺列`); continue; }
    check(mc.type === col.type, `${name}.${col.name}: 类型 ${col.type}`);
    check(mc.notNull === col.notNull, `${name}.${col.name}: NOT NULL = ${col.notNull}`);
    check(mc.defaultSql === col.defaultSql, `${name}.${col.name}: DEFAULT ${col.defaultSql ?? "(无)"}`);
  }
  check(
    JSON.stringify(s.pk) === JSON.stringify(g.pk),
    `${name}: 主键一致 ${JSON.stringify(s.pk)}`,
  );
  const su = s.uniqueIndexes.map((x) => `${x.name}:${x.cols.join("+")}`).sort().join("|");
  const gu = g.uniqueIndexes.map((x) => `${x.name}:${x.cols.join("+")}`).sort().join("|");
  check(su === gu, `${name}: 唯一索引名+列一致`);
  if (name !== "DataRevision") {
    check(
      s.uniqueIndexes.length === 1 && s.uniqueIndexes[0].cols.join(",") ===
        "tradeDate,strategyVersion,dataRevision,schemaVersion",
      `${name}: 唯一键为四元组（含 schemaVersion）`,
    );
  }
  const si = s.indexes.map((x) => `${x.name}:${x.cols.join("+")}`).sort().join("|");
  const gi = g.indexes.map((x) => `${x.name}:${x.cols.join("+")}`).sort().join("|");
  check(si === gi, `${name}: 普通索引名+列一致`);
}
check(
  /"payload"\s+JSONB\s+NOT NULL/.test(migrationText),
  "migration: payload 为 JSONB NOT NULL",
);
check(
  !/BUILDING|FAILED/.test(block(schemaText, /model StrategySnapshot \{/)),
  "Snapshot model 不含 BUILDING/FAILED 态（只存成功结果）",
);
check(
  migrationText.includes('"StrategyBuildJob_tradeDate_strategyVersion_dataRevision_schemaVersion_key"'),
  "migration: Job 四元组唯一键包含 schemaVersion",
);

// ------------------------------------------------------------
// ② 纯函数
// ------------------------------------------------------------

const k = currentStrategyKey("2026-12-03", 7);
const key = strategyCacheKey(k);
check(key === `strategies:2026-12-03:${CURRENT_STRATEGY_VERSION}:7:${CURRENT_SNAPSHOT_SCHEMA_VERSION}`, "缓存键格式 strategies:{date}:{sv}:{rev}:{schema}");
check(key.startsWith("strategies:"), "键前缀仍为 strategies:（clearDataCaches 无需改动）");
check(JSON.stringify(parseStrategyCacheKey(key)) === JSON.stringify(k), "缓存键可逆解析");
check(parseStrategyCacheKey("strategies:v2:2026-12-03:1") === null, "旧 v2 键解析为 null（不做兼容迁移）");

const norm = normalizeStrategyPayload({
  a: NaN, b: Infinity, c: -Infinity,
  nested: { arr: [1, Number.POSITIVE_INFINITY, 3] },
  ok: 1.5,
});
check(norm.json.includes('"a":null') && norm.json.includes('"b":null'), "NaN/Infinity → null 后仍然生成可落库 JSON");
check(norm.nullifiedPaths.length === 4, `非有限数路径全部记录 (${norm.nullifiedPaths.join(", ")})`);
check(norm.bytes > 0 && norm.bytes === Buffer.byteLength(norm.json), "payloadBytes 与 JSON 字节数一致");
check(JSON.stringify(normalizeStrategyPayload({ z: 1, a: 2 }).value) === '{"a":2,"z":1}', "对象键固定排序（计算确定性）");
const cyclic: Record<string, unknown> = { x: 1 }; cyclic.self = cyclic;
let threw = false;
try { normalizeStrategyPayload(cyclic); } catch (e) { threw = e instanceof PayloadStructureError; }
check(threw, "循环引用 → PayloadStructureError（跳过落库）");
threw = false;
try { normalizeStrategyPayload({ big: BigInt(9) }); } catch (e) { threw = e instanceof PayloadStructureError; }
check(threw, "BigInt → PayloadStructureError（结构性失败）");

const fpA = rowCountFingerprint({ LimitUp: 10, DailyBarAll: 5000, BoardHistory: 20 });
const fpB = rowCountFingerprint({ BoardHistory: 20, DailyBarAll: 5000, LimitUp: 10 });
check(fpA === fpB && fpA.length === 64, "rowCountFingerprint 与插入顺序无关（固定排序 sha256）");
check(fpA !== rowCountFingerprint({ LimitUp: 10, DailyBarAll: 5001, BoardHistory: 20 }), "行数变化 → 指纹变化");
check(DATA_GATE.DIRTY_FORWARD_TRADING_DAYS >= 60, "向后传染窗口覆盖 ROLLING_DAYS=60");

check(BJ_TZ === "Asia/Shanghai", "时区显式声明 Asia/Shanghai");
check(reconcileSlotKey("2026-12-03", "reconcile-17") === "2026-12-03:reconcile-17", "对账时间槽幂等键");
const before = Date.now();
check(Math.abs(bjNow().getTime() - (before + BJ_OFFSET_MS)) < 1000, "bjNow() = UTC+8 偏移（不依赖容器 TZ）");
const bjDate = new Date(Date.UTC(2026, 11, 2, 17, 0, 0) + BJ_OFFSET_MS); // UTC 17:00 → 北京 12-03 01:00
check(bjDateStr(bjDate) === "2026-12-03", "UTC 17:00 → 北京 12-03（容器 UTC 不错天）");
check(isBjWeekday(bjDate), "北京 12-03 为工作日");

// ------------------------------------------------------------
// ③ SQL / 状态契约
// ------------------------------------------------------------

check("SUPERSEDED" in JOB_STATUS && Object.keys(JOB_STATUS).length === 5, "Job 五态含独立终态 SUPERSEDED");
check(Object.keys(SNAPSHOT_STATUS).length === 1 && SNAPSHOT_STATUS.READY === "READY", "Snapshot 只允许 READY");
check(SQL.CLAIM_JOB.includes("FOR UPDATE SKIP LOCKED") && SQL.CLAIM_JOB.includes('"tradeDate" DESC'), "领任务 SKIP LOCKED + tradeDate DESC 优先最新");
check(SQL.GATE_FAIL_REQUEUE.includes("GREATEST(attempts - 1, 0)") && SQL.GATE_FAIL_REQUEUE.includes("INTERVAL '2 minutes'"), "gate-fail 回退 attempts + 2min 冷却");
check(SQL.RECOVER_LEASE_MARK_FAILED.includes("attempts >= $1") && SQL.RECOVER_LEASE_REQUEUE.includes("attempts < $1"), "租约恢复顺序：先 FAILED(>=5) 再 PENDING(<5)");
check(SQL.RENEW_LEASE.includes("INTERVAL '10 minutes'") && WORKER.RENEW_MS === 2 * 60_000, "10min 租约 / 每 2min 续租");
check(SQL.UPSERT_JOB.includes("DO NOTHING") && !SQL.UPSERT_JOB.includes("notBeforeAt"), "对账 upsert 合并任务且不覆盖 notBeforeAt");
check(SQL.PUBLISH_CAS_DONE.includes("leaseToken") && SQL.PUBLISH_CAS_DONE.includes('"leaseExpiresAt" > NOW()') && SQL.PUBLISH_CAS_DONE.includes("status = 'RUNNING'"), "发布 CAS：RUNNING + leaseToken + 未过期");
check(SQL.PUBLISH_CAS_SUPERSEDED.includes("SUPERSEDED"), "revision 前进 → SUPERSEDED 独立终态");
check(SQL.UPSERT_SNAPSHOT.includes("ON CONFLICT") && SQL.UPSERT_SNAPSHOT.includes("schemaVersion"), "Snapshot upsert 四元组冲突目标");
check(SQL.PRUNE_SNAPSHOTS.includes("DENSE_RANK()") && SQL.PRUNE_SNAPSHOTS.includes('"tradeDate", "strategyVersion", "schemaVersion"'), "prune 按 (date,sv,schema) 分组 DENSE_RANK");
check(SQL.READ_STALE.includes('"schemaVersion" = $4'), "stale 读硬性 schemaVersion = CURRENT");
check(READ_ERROR_KIND.PG_UNAVAILABLE === "PG_UNAVAILABLE" && READ_ERROR_KIND.SNAPSHOT_MISS === "SNAPSHOT_MISS", "异常分类：PG 不可用 ≠ 快照缺失");
check(RECONCILE.DIRTY_BATCH === 100 && RECONCILE.LOOKBACK_TRADING_DAYS === 3, "对账两路：dirty 分批 100 + 近 3 日兜底");
check(SQL.RECONCILE_DIRTY_SCAN.includes("dirty = true") && SQL.RECONCILE_DIRTY_SCAN.includes("LIMIT $1"), "dirty 全表扫描分批（历史脏日期不进死区）");
check(SQL.RECONCILE_GAP_SCAN.includes('"DailyMarket"') && !SQL.RECONCILE_GAP_SCAN.includes('MAX('), "兜底扫描不用全局 MAX(CollectLog.id)");
check(SQL.COLLECT_LOG_BATCH_CHECK.includes("WHERE id = $1"), "采集批次按本批次 id 校验，不外推历史日");
check(SQL.COLLECT_BUMP_REVISION.includes("ON CONFLICT") && SQL.COLLECT_BUMP_REVISION.includes('"revision" + 1'), "采集钩子 revision 单调 +1 并清脏");
check(SQL.COLLECT_BUMP_REVISION.includes('WHERE "DataRevision"."lastCollectLogId" < EXCLUDED'), "同批次重复提交不重复 bump（scheduler+admin 幂等）");
check(SQL.RECONCILE_GAP_SCAN.includes('s."dataRevision" = COALESCE(r."revision", 0)'), "对账不仅查缺快照，也查 revision 不符");
check(SQL.MARK_DIRTY_BATCH.includes("unnest") && SQL.MARK_DIRTY_BATCH.includes("dirty = true"), "修正脚本事务内批量标脏（先 Set 去重后 unnest）");
check(SQL.FORWARD_TRADING_DATES.includes("LIMIT $2") && DATA_GATE.DIRTY_FORWARD_TRADING_DAYS === 60, "向后传染按交易日历展开 60 日");
check(SQL.GATE_BATCH_READY.includes('"DailyMarket"') && SQL.GATE_BATCH_READY.includes('"SentimentDaily"'), "硬门禁=数据批次完成信号（两张批次表）");
check(SQL.GATE_BAR_ROW_BASELINE.includes("LIMIT $2") && DATA_GATE.MIN_BAR_ROWS_FLOOR === 1000, "软告警=近 20 日行数中位数 + 冷启动保底 1000");
check(ALERT.PENDING_MAX === 20 && ALERT.GATE_SKIP_STREAK === 3, "告警阈值已定");

console.log(`\n${pass} PASS, ${failures.length} FAIL`);
if (failures.length) {
  console.error("失败项：\n - " + failures.join("\n - "));
  process.exit(1);
}
console.log("C1 VERIFY OK");
