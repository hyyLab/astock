// Minimal ambient module types for the one-off SQLite-era scripts
// (scripts/migrate-sqlite-to-pg.ts, scripts/verify-migration.ts, scripts/check-dates.ts)
// and the bun-only dev verification script scripts/dev/test-c2a-payload.ts (uses bun:test mock.module).
// They run under bun (bun:sqlite / bun SQL / bun:test) or an old better-sqlite3 install; @types/bun is deliberately
// not added to keep the dependency list unchanged. This also keeps the dev script inside the repo-wide
// `tsc --noEmit` check instead of excluding it. Remove this file if @types/bun is ever installed.
declare module "bun:sqlite" {
  export const Database: new (filename: string, options?: { readonly?: boolean; create?: boolean }) => any;
}
declare module "bun" {
  export const SQL: new (url: string) => any;
}
// Shorthand on purpose: bun-types is already in devDependencies but is not wired into
// tsconfig here. A named `declare module "bun:test" { export const mock: ... }` would
// collide with bun-types' own export if that package is ever enabled. The shorthand
// just makes the module resolvable (imports typed as any) and merges harmlessly.
declare module "bun:test";
declare module "better-sqlite3" {
  const Database: new (filename: string, options?: { readonly?: boolean }) => any;
  export default Database;
}
