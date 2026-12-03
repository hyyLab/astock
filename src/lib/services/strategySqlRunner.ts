// ============================================================
// C2a：SQL 执行端口。
//
// Worker 只依赖这个接口，不直接 import PrismaClient —— 这样
// scripts/dev/fake-strategy-db.ts 可以在无 PG 的环境里跑全部并发/租约/门禁测试。
// 生产实现把 C1 契约里的原生 SQL 交给 Prisma 的 $queryRawUnsafe /
// $executeRawUnsafe / $transaction，事务边界由 strategyWorker.ts 控制。
// ============================================================

import { db } from "@/lib/db";

export interface SqlRunner {
  query<R = Record<string, unknown>>(sql: string, params?: readonly unknown[]): Promise<R[]>;
  execute(sql: string, params?: readonly unknown[]): Promise<number>;
  /** 回调内所有语句在同一事务；抛错必须整体回滚（发布 CAS 失败靠它撤销 Snapshot upsert）。 */
  transaction<T>(fn: (tx: SqlRunner) => Promise<T>): Promise<T>;
}

/** Prisma 的最小结构类型，避免 import 未生成的 Prisma 命名空间类型。 */
interface RawCapable {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number>;
}

interface TxCapable extends RawCapable {
  $transaction<R>(fn: (tx: RawCapable) => Promise<R>, options?: { timeout?: number }): Promise<R>;
}

function wrap(client: RawCapable): SqlRunner {
  return {
    async query<R = Record<string, unknown>>(sql: string, params: readonly unknown[] = []): Promise<R[]> {
      const rows = await client.$queryRawUnsafe<R[]>(sql, ...params);
      return Array.isArray(rows) ? rows : [];
    },
    async execute(sql: string, params: readonly unknown[] = []): Promise<number> {
      return await client.$executeRawUnsafe(sql, ...params);
    },
    async transaction<T>(fn: (tx: SqlRunner) => Promise<T>): Promise<T> {
      // 嵌套事务不应发生（Worker 的 TX1/TX2 不嵌套）；显式抛错避免静默降级。
      throw new Error("SqlRunner.transaction called on a transaction-scoped runner");
    },
  };
}

export function prismaSqlRunner(): SqlRunner {
  const client = db as unknown as TxCapable;
  const root = wrap(client);
  return {
    query: root.query,
    execute: root.execute,
    async transaction<T>(fn: (tx: SqlRunner) => Promise<T>): Promise<T> {
      return await client.$transaction((tx) => fn(wrap(tx)), { timeout: 60_000 });
    },
  };
}
