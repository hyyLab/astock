// 大盘情绪：只读 SentimentDaily 最新一行；失败返回 available=false，报告里明示，不静默省略。

import { f2, type SentimentSnapshot } from "./core";

export interface SentimentRow {
  tradeDate: string;
  sentimentStage: string;
  sentimentTemperature: number;
  limitUpCount: number;
  brokenRate: number;
  highestBoard: number;
}

export interface SentimentProvider {
  latest: () => Promise<SentimentRow | null>;
}

/** 生产 provider：Prisma 客户端懒加载，模块加载时不触碰 DB。 */
export function dbSentimentProvider(): SentimentProvider {
  return {
    latest: async () => {
      const { db } = await import("@/lib/db");
      return (await db.sentimentDaily.findFirst({
        orderBy: { tradeDate: "desc" },
        select: {
          tradeDate: true, sentimentStage: true, sentimentTemperature: true,
          limitUpCount: true, brokenRate: true, highestBoard: true,
        },
      })) as SentimentRow | null;
    },
  };
}

export function unavailableSentiment(note: string): SentimentSnapshot {
  return {
    available: false, tradeDate: null, stage: null, temperature: null,
    limitUpCount: null, brokenRate: null, highestBoard: null, note,
  };
}

export async function readSentiment(provider: SentimentProvider): Promise<SentimentSnapshot> {
  try {
    const row = await provider.latest();
    if (!row) return unavailableSentiment("SentimentDaily 无数据");
    return {
      available: true,
      tradeDate: row.tradeDate,
      stage: row.sentimentStage,
      temperature: Number(row.sentimentTemperature),
      limitUpCount: Number(row.limitUpCount),
      brokenRate: Number(row.brokenRate),
      highestBoard: Number(row.highestBoard),
      note: null,
    };
  } catch (e) {
    return unavailableSentiment(`情绪读取失败（DB 不可用）：${e instanceof Error ? e.message : String(e)}`);
  }
}

/** 报告行：可用时给阶段/温度/涨停/炸板/最高板；不可用时原样写明原因。 */
export function formatSentiment(s: SentimentSnapshot): string {
  if (!s.available) return `大盘情绪：⚠️ ${s.note ?? "不可用"}`;
  const pct = s.brokenRate === null ? "—" : `${(s.brokenRate * 100).toFixed(1)}%`;
  return `大盘情绪：*${s.stage ?? "—"}*（${f2(s.temperature)}° / 涨停 ${s.limitUpCount ?? "—"} / 炸板率 ${pct} / 最高板 ${s.highestBoard ?? "—"}，${s.tradeDate ?? "—"}）`;
}
