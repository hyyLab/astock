// API latency benchmark (cross-platform, bun): cold (first request after server start) + warm runs.
//
// Usage: bun scripts/perf/bench-api.ts <label> [--base http://localhost:3000] [--warm 5] [--stock 600519]
// Output: data/perf/<label>-<timestamp>.json + a markdown table on stdout.
//
// For a fair "cold" number restart the server right before running (caches live in-process), and prefer the
// production build (`bun run build && bun run start`): in `next dev` the first hit of a route also compiles it.
import { mkdir, writeFile } from "node:fs/promises";

const argv = process.argv.slice(2), opt = (k: string, d: string) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const label = argv[0] && !argv[0].startsWith("--") ? argv[0] : "run";
const base = opt("--base", "http://localhost:3000"), warm = Number(opt("--warm", "5")), stock = opt("--stock", "600519");
const endpoints = ["/api/strategies", "/api/briefing", "/api/volume-hold", "/api/review/latest", `/api/stock/${stock}`, "/api/anomaly", "/api/picks"];

async function hit(path: string) {
  const t = performance.now();
  try {
    const res = await fetch(base + path, { signal: AbortSignal.timeout(600_000) });
    const body = await res.arrayBuffer();
    return { status: res.status, ms: performance.now() - t, bytes: body.byteLength };
  } catch (e) {
    return { status: 0, ms: performance.now() - t, bytes: 0, error: e instanceof Error ? e.message : String(e) };
  }
}
const median = (xs: number[]) => { const a = [...xs].sort((x, y) => x - y), n = a.length; return n ? (n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2) : NaN; };

const results: Array<{ endpoint: string; status: number; coldMs: number; warmMedianMs: number; warmMaxMs: number; kb: number; runs: unknown[] }> = [];
for (const ep of endpoints) {
  const runs: Array<Awaited<ReturnType<typeof hit>>> = [];
  for (let i = 0; i <= warm; i++) runs.push(await hit(ep)); // run 0 = cold
  if (ep === "/api/picks" && runs[0].status === 404) continue; // route exists only on feat/strategy-optimization
  const w = runs.slice(1).map((r) => r.ms);
  results.push({ endpoint: ep, status: runs[0].status, coldMs: runs[0].ms, warmMedianMs: median(w), warmMaxMs: Math.max(...w), kb: runs[0].bytes / 1024, runs });
}
await mkdir("data/perf", { recursive: true });
const file = `data/perf/${label}-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
await writeFile(file, JSON.stringify({ label, base, warm, at: new Date().toISOString(), results }, null, 2) + "\n");
console.log(`| endpoint (${label}) | http | cold ms | warm median ms | warm max ms | size KB |`);
console.log("|---|---:|---:|---:|---:|---:|");
for (const r of results) console.log(`| ${r.endpoint} | ${r.status} | ${r.coldMs.toFixed(0)} | ${r.warmMedianMs.toFixed(0)} | ${r.warmMaxMs.toFixed(0)} | ${r.kb.toFixed(1)} |`);
console.log("\nraw: " + file);
process.exit(0);
