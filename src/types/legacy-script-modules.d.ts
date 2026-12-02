// Minimal ambient module types for the one-off SQLite-era scripts
// (scripts/migrate-sqlite-to-pg.ts, scripts/verify-migration.ts, scripts/check-dates.ts).
// They run under bun (bun:sqlite / bun SQL) or an old better-sqlite3 install; @types/bun is deliberately
// not added to keep the dependency list unchanged. Remove this file if @types/bun is ever installed.
declare module "bun:sqlite" {
  export const Database: new (filename: string, options?: { readonly?: boolean; create?: boolean }) => any;
}
declare module "bun" {
  export const SQL: new (url: string) => any;
}
declare module "better-sqlite3" {
  const Database: new (filename: string, options?: { readonly?: boolean }) => any;
  export default Database;
}
