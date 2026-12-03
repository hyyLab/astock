// auto:push CLI 入口：Windows 计划任务到点拉起，无按钮、无常驻进程。
//   bun run auto:push -- --job morning
//   bun run auto:push -- --job close
//   --dry-run 只打印不发送；--force 跳过日历/时点闸门；--date/--time 供离线验收。

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { gate, holidaySet } from "./calendar";
import { createFileSink, emit } from "./logger";
import { readTelegramEnv, sendTelegram } from "./telegram";
import { fetchAtr14, fetchQuotes } from "./quotes";
import { loadSnapshots, selectSnapshot } from "./candidates";
import { dbSentimentProvider, readSentiment } from "./sentiment";
import { buildMorningReport } from "./morning";
import { buildCloseReport } from "./close";
import { PATHS, type Holding, type HoldingsFile, type LogSink, type PushJob } from "./core";

interface Args {
  job: PushJob | null;
  dryRun: boolean;
  force: boolean;
  date?: string;
  time?: string;
  root: string;
  error: string | null;
}

export function parseArgs(argv: string[]): Args {
  const val = (k: string): string | undefined => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const job = val("--job");
  const parsedJob = job === "morning" || job === "close" ? job : null;
  const error = !job ? "缺少 --job morning|close"
    : !parsedJob ? `--job 只能是 morning 或 close（收到 ${job}）` : null;
  return {
    job: parsedJob,
    dryRun: argv.includes("--dry-run"),
    force: argv.includes("--force"),
    date: val("--date"),
    time: val("--time"),
    root: val("--root") ?? process.cwd(),
    error,
  };
}

function readJsonOptional(path: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")) as unknown; } catch { return null; }
}

function loadHoldings(root: string): { holdings: Holding[]; warning: string | null } {
  const path = join(root, PATHS.holdings);
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as HoldingsFile;
    if (!raw || !Array.isArray(raw.holdings)) throw new Error("holdings 字段缺失或不是数组");
    const holdings = raw.holdings.filter((h): h is Holding =>
      !!h && typeof h.code === "string" && typeof h.name === "string" &&
      typeof h.cost === "number" && typeof h.positionPct === "number" && typeof h.stop === "number");
    if (holdings.length !== raw.holdings.length) {
      return { holdings, warning: `${PATHS.holdings} 有 ${raw.holdings.length - holdings.length} 条字段不完整，已跳过` };
    }
    return { holdings, warning: null };
  } catch (e) {
    return { holdings: [], warning: `读取 ${PATHS.holdings} 失败：${e instanceof Error ? e.message : String(e)}（格式见 data/holdings.example.json）` };
  }
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  const args = parseArgs(argv);
  if (args.error || !args.job) {
    console.error("[auto-push] " + (args.error ?? "参数错误"));
    return 1;
  }
  const job = args.job;
  const root = args.root;
  const holidays = holidaySet(readJsonOptional(join(root, PATHS.holidays)));
  const g = gate({ job, now: new Date(), holidays, force: args.force, date: args.date, hhmm: args.time });
  const log: LogSink = createFileSink(root, g.date);
  emit(log, job, "info", "gate", { run: g.run, reason: g.reason, date: g.date, hhmm: g.hhmm, force: args.force });
  if (!g.run) {
    console.log(`[auto-push] 跳过：${g.reason}（已写日志）`);
    return 0;
  }

  const tg = readTelegramEnv();
  if (!args.dryRun && tg.missing.length) {
    emit(log, job, "error", "config.missing", { missing: tg.missing });
    console.error(`[auto-push] 缺少环境变量：${tg.missing.join(", ")}（不写入 .env 文件，请在计划任务环境里配置）`);
    return 1;
  }

  let text: string;
  let degraded: boolean;
  try {
    const sentiment = await readSentiment(dbSentimentProvider());
    if (job === "morning") {
      const loaded = loadSnapshots(root);
      const sel = selectSnapshot(loaded.files, g.date);
      const warning = [loaded.warning, sel.warning].filter(Boolean).join("；") || null;
      const codes = [...new Set((sel.snapshot?.eventCandidates ?? []).map((c) => c.stockCode))];
      const quotes = await fetchQuotes(codes, { log, job });
      const r = buildMorningReport({
        date: g.date, snapshot: sel.snapshot, snapshotWarning: warning,
        snapshotFileName: sel.fileName, quotes, sentiment,
      });
      text = r.text; degraded = r.stats.degraded;
      emit(log, job, degraded ? "warn" : "info", "morning.built", {
        candidates: r.stats.total, buy: r.stats.buy, noFill: r.stats.noFill,
        skip: r.stats.skip, missingQuote: r.stats.missingQuote, degraded,
      });
    } else {
      const h = loadHoldings(root);
      const quotes = await fetchQuotes(h.holdings.map((x) => x.code), { log, job });
      // 收盘预案需要 ATR14：逐只补日 K（持仓通常个位数，直接并发）。
      await Promise.all(h.holdings.map(async (holding) => {
        const q = quotes.quotes.get(holding.code);
        if (q) q.atr14 = await fetchAtr14(holding.code, { log, job });
      }));
      const r = buildCloseReport({
        date: g.date, holdings: h.holdings, holdingsWarning: h.warning, quotes, sentiment,
      });
      text = r.text; degraded = r.stats.degraded || !!h.warning;
      emit(log, job, degraded ? "warn" : "info", "close.built", {
        holdings: r.stats.total, ok: r.stats.ok, failed: r.stats.failed, degraded,
      });
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    emit(log, job, "error", "run.failed", { error: msg });
    // 构建异常也尽量通知到人，不能只靠一次成功。
    if (!args.dryRun && !tg.missing.length) {
      await sendTelegram(`⚠️ auto-push ${job} ${g.date} 任务异常：${msg.slice(0, 300)}`, {
        token: tg.token, chatId: tg.chatId, log, job,
      });
    }
    console.error("[auto-push] 任务异常:", msg);
    return 1;
  }

  if (args.dryRun) {
    emit(log, job, "info", "dry-run", { chars: text.length, degraded });
    console.log("----- AUTO PUSH DRY RUN -----");
    console.log(text);
    console.log("----- END DRY RUN -----");
    return 0;
  }

  const sent = await sendTelegram(text, { token: tg.token, chatId: tg.chatId, log, job });
  if (!sent.ok) {
    console.error(`[auto-push] Telegram 推送失败（${sent.attempts} 次尝试）：${sent.error}`);
    return 1;
  }
  console.log(`[auto-push] ${job} ${g.date} 推送成功（${sent.attempts} 次尝试${degraded ? "，数据不完整已发兜底提示" : ""}）`);
  return degraded ? 2 : 0;
}

// 入口判定用 argv 而非 import.meta.main：真机 tsc 不依赖 bun-types 的 ImportMeta 扩展，
// 且被别处 import 时不会误执行。
if ((process.argv[1] ?? "").replace(/\\/g, "/").endsWith("/auto-push/run.ts")) {
  process.exit(await main());
}
