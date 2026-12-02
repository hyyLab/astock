// Spike（C2 前插，裁决 22）：实测一份真实 /api/strategies payload 的字节数与读取耗时。
// 不改 route.ts、不碰数据库 schema，只通过 HTTP 打本地 dev server，因此 C1 阶段即可交付。
//
// 用法（主控本地，需先 bun run dev）：
//   bun scripts/dev/spike-strategy-payload.ts [--url http://127.0.0.1:3000/api/strategies] [--runs 3]
// 判定：payloadBytes > 1MB → C2 之前必须决定「读路径字段裁剪」或「按 strategy_key 拆行」。
// 注：C1 阶段响应还没有 meta 字段，脚本对 meta 整体缺失必须兼容（裁决验收 ⑤）。

// 顶层 await 需要本文件是 module（bun 直接跑无碍，tsc 会报 TS1375）。
export {};

const argv = process.argv.slice(2);
function val(flag: string, fallback: string): string {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
}
const url = val("--url", "http://127.0.0.1:3000/api/strategies");
const runs = Math.max(1, Number(val("--runs", "3")) || 3);
const THRESHOLD_BYTES = 1024 * 1024;

interface Sample {
  status: number;
  totalMs: number;
  parseMs: number;
  bytes: number;
  metaPresent: boolean;
  source: string | null;
  topLevelBytes: Record<string, number>;
}

const samples: Sample[] = [];
for (let i = 0; i < runs; i++) {
  const t0 = performance.now();
  let res: Response;
  try {
    res = await fetch(url, { cache: "no-store" });
  } catch (e) {
    console.error(`[spike] 无法连接 ${url}：${(e as Error).message}`);
    console.error("[spike] 请先在本地 `bun run dev`，再执行本脚本。");
    process.exit(2);
  }
  const text = await res.text();
  const totalMs = performance.now() - t0;
  const bytes = Buffer.byteLength(text, "utf8");
  const tParse = performance.now();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text) as Record<string, unknown>; } catch { /* 非 200 时保留空 */ }
  const parseMs = performance.now() - tParse;
  const meta = body.meta as { source?: string } | undefined;
  const topLevelBytes: Record<string, number> = {};
  for (const [k, v] of Object.entries(body)) {
    topLevelBytes[k] = Buffer.byteLength(JSON.stringify(v) ?? "", "utf8");
  }
  samples.push({
    status: res.status,
    totalMs: Math.round(totalMs * 10) / 10,
    parseMs: Math.round(parseMs * 10) / 10,
    bytes,
    metaPresent: meta !== undefined,
    source: meta?.source ?? res.headers.get("x-strategies-source") ?? null,
    topLevelBytes,
  });
}

const maxBytes = Math.max(...samples.map((s) => s.bytes));
const avgTotal = samples.reduce((a, s) => a + s.totalMs, 0) / samples.length;
const avgParse = samples.reduce((a, s) => a + s.parseMs, 0) / samples.length;
const biggest = Object.entries(samples[0].topLevelBytes).sort((a, b) => b[1] - a[1]).slice(0, 6);

const report = {
  url, runs, thresholdBytes: THRESHOLD_BYTES,
  maxBytes, avgTotalMs: Math.round(avgTotal * 10) / 10, avgParseMs: Math.round(avgParse * 10) / 10,
  metaPresent: samples.some((s) => s.metaPresent),
  sources: [...new Set(samples.map((s) => s.source))],
  biggestFields: biggest.map(([k, b]) => ({ field: k, bytes: b })),
  samples,
  verdict: maxBytes > THRESHOLD_BYTES
    ? "OVER_1MB: C2 前需决定读路径字段裁剪或按 strategy_key 拆行"
    : "UNDER_1MB: 全量一行 JSONB 可直接进入 C2a",
};
console.log(JSON.stringify(report, null, 2));
console.log("\n[spike] " + report.verdict);
