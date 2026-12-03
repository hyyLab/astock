// 推送日志：成功与失败都留痕（logs/auto-push-YYYY-MM-DD.jsonl，已加入 .gitignore）。

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { PATHS, type LogEvent, type LogSink } from "./core";

export function logFilePath(root: string, date: string): string {
  return join(root, PATHS.logsDir, `auto-push-${date}.jsonl`);
}

/** 文件 sink：任何写失败都吞掉并回显到 stderr，不让日志本身把主流程搞挂。 */
export function createFileSink(root: string, date: string): LogSink {
  const path = logFilePath(root, date);
  return (event: LogEvent) => {
    try {
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, JSON.stringify(event) + "\n", "utf8");
    } catch (e) {
      console.error("[auto-push] 写日志失败:", e instanceof Error ? e.message : String(e));
    }
  };
}

export interface MemoryLogger {
  events: LogEvent[];
  sink: LogSink;
  count: (event: string) => number;
}

export function createMemorySink(): MemoryLogger {
  const events: LogEvent[] = [];
  return {
    events,
    sink: (e) => { events.push(e); },
    count: (event) => events.filter((e) => e.event === event).length,
  };
}

export function emit(log: LogSink, job: string, level: LogEvent["level"], event: string, detail?: Record<string, unknown>): void {
  log({ ts: new Date().toISOString(), job, level, event, detail });
}
