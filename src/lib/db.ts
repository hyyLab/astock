import { PrismaClient } from '@prisma/client'

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined
  lbClientRef: { current: PrismaClient } | undefined
}

function createClient(): PrismaClient {
  return new PrismaClient({
    log: process.env.NODE_ENV === 'development' ? ['query', 'warn', 'error'] : ['error'],
  })
}

const ref = globalForPrisma.lbClientRef ?? { current: globalForPrisma.prisma ?? createClient() }
globalForPrisma.lbClientRef = ref

// 閫氳繃浠ｇ悊鏆撮湶 db锛氶噸寤?client 鏃跺彧鏇挎崲 ref.current锛屽鍏ユ柟鏃犻渶鎹㈠紩鐢ㄣ€?
export const db: PrismaClient = new Proxy({} as PrismaClient, {
  get(_target, prop) {
    const client = ref.current
    const value = Reflect.get(client, prop, client)
    return typeof value === 'function' ? value.bind(client) : value
  },
})

if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = ref.current

let pragmaReady: Promise<void> | null = null

// PRAGMA 是 SQLite 专用语法，发到 PostgreSQL 会直接报 42601。
// 只有 DATABASE_URL 明确指向 SQLite（file: / sqlite:）时才执行旧的 WAL 调优。
export function isSqliteDatasource(): boolean {
  const url = process.env.DATABASE_URL?.trim() ?? ''
  return /^(file|sqlite):/i.test(url)
}

export function ensureSqlitePragmas(): Promise<void> {
  if (!isSqliteDatasource()) return Promise.resolve()
  pragmaReady ??= (async () => {
    await db.$queryRawUnsafe('PRAGMA journal_mode=WAL')
    await db.$queryRawUnsafe('PRAGMA synchronous=NORMAL')
    await db.$queryRawUnsafe('PRAGMA busy_timeout=20000')
    await db.$queryRawUnsafe('PRAGMA wal_autocheckpoint=1000')
  })()
  return pragmaReady
}

export async function recreatePrismaClient(): Promise<void> {
  const old = ref.current
  pragmaReady = null
  ref.current = createClient()
  if (process.env.NODE_ENV !== 'production') globalForPrisma.prisma = ref.current
  try {
    await old.$disconnect()
  } catch {
    // P1008 鍚庢棫杩炴帴鍙兘宸插け鏁堬紝蹇界暐
  }
  await ensureSqlitePragmas()
}
