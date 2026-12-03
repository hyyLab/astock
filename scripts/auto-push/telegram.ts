// Telegram 推送：独立 Bot API（Coopanion 插件在仓库外，CLI 进程无法稳定调用）。
// token / chatId 只读环境变量，不写、不改 .env 文件。

import { NET, escMd, withRetry, type LogSink } from "./core";
import { emit } from "./logger";

export interface TelegramConfig {
  token: string;
  chatId: string;
  fetchFn?: typeof fetch;
  attempts?: number;
  timeoutMs?: number;
  log?: LogSink;
  job?: string;
}

export interface TelegramResult {
  ok: boolean;
  attempts: number;
  status: number | null;
  error: string | null;
}

export const TELEGRAM_ENV = {
  token: "TELEGRAM_BOT_TOKEN",
  chatId: "TELEGRAM_CHAT_ID",
} as const;

export function readTelegramEnv(env: Record<string, string | undefined> = process.env): { token: string; chatId: string; missing: string[] } {
  const token = (env[TELEGRAM_ENV.token] ?? "").trim();
  const chatId = (env[TELEGRAM_ENV.chatId] ?? "").trim();
  const missing: string[] = [];
  if (!token) missing.push(TELEGRAM_ENV.token);
  if (!chatId) missing.push(TELEGRAM_ENV.chatId);
  return { token, chatId, missing };
}

/** Telegram Markdown：动态文本先转义，价位由报告层自己用 *加粗*。 */
export function escapeTelegramText(s: string): string {
  return escMd(s);
}

export async function sendTelegram(text: string, cfg: TelegramConfig): Promise<TelegramResult> {
  const fetchFn = cfg.fetchFn ?? fetch;
  const job = cfg.job ?? "unknown";
  const log = cfg.log ?? (() => undefined);
  const timeoutMs = cfg.timeoutMs ?? NET.timeoutMs;
  const url = `https://api.telegram.org/bot${encodeURIComponent(cfg.token)}/sendMessage`;

  const result = await withRetry(async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: cfg.chatId,
          text,
          parse_mode: "Markdown",
          disable_web_page_preview: true,
        }),
        signal: controller.signal,
      });
      const body = await res.text().catch(() => "");
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
      // Bot API 即使 200 也可能返回 {"ok":false}，必须解析判定；
      // 非 JSON 响应但 HTTP 200 视为成功（兼容代理），且不能用 catch 吞掉 ok=false。
      let apiError: string | null = null;
      try {
        const parsed = JSON.parse(body) as { ok?: boolean; description?: string };
        if (parsed.ok === false) apiError = parsed.description || "Bot API ok=false";
      } catch { /* 非 JSON：按 HTTP 200 处理 */ }
      if (apiError) throw new Error(apiError);
      return res.status;
    } finally {
      clearTimeout(timer);
    }
  }, {
    attempts: cfg.attempts ?? NET.attempts,
    onAttempt: (n, error) => emit(log, job, error ? "warn" : "info", "telegram.attempt", {
      attempt: n, ok: error === null, ...(error ? { error } : {}), chars: text.length,
    }),
  });

  if (result.value === null) {
    emit(log, job, "error", "telegram.failed", { attempts: result.attempts, error: result.error });
    return { ok: false, attempts: result.attempts, status: null, error: result.error };
  }
  emit(log, job, "info", "telegram.sent", { attempts: result.attempts, status: result.value, chars: text.length });
  return { ok: true, attempts: result.attempts, status: result.value, error: null };
}
