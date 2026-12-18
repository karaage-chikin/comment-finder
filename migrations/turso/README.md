# Comment Finder → Turso migration

This migration is deliberately separate from the production Worker. It does not change the live Supabase-backed service.

## Current state

- `schema.sql` creates the six application tables and indexes in the NEW Turso database.
- `migrate.mjs` copies the five public data tables in foreign-key order using keyset pagination and idempotent upserts.
- Before copying, it verifies that every required destination column exists. After copying, it compares source-page totals with Turso row counts and runs `PRAGMA foreign_key_check`.
- The script preserves PostgreSQL timestamp strings and `cf_scan_jobs.id` values.
- Private `cf_queue_events` history and the PostgreSQL analytics RPC are explicitly not migrated by this first pass.
- The live Worker remains on Supabase until a separate libSQL implementation is completed and verified.

## Verified source snapshot (2026-12-18)

Exact PostgreSQL counts checked with SQL:

| Table | Rows |
|---|---:|
| `cf_channels` | 462 |
| `cf_videos` | 149,393 |
| `cf_authors` | 439,446 |
| `cf_comments` | 1,661,871 |
| `cf_scan_jobs` | 190,122 |
| `private.cf_queue_events` | 18,602 |

The five public tables used by the importer were checked against the live PostgreSQL schema. Required columns match, job status/type values satisfy the Turso CHECK constraints, required video titles/comment text are non-null, and all video/comment/job foreign-key references resolve. Private queue-event history is not included in this initial public-table copy.

## GitHub Actions setup

Add these four repository Actions secrets (Settings → Secrets and variables → Actions):

- `SUPABASE_URL`: existing project URL
- `SUPABASE_SERVICE_ROLE_KEY`: existing Supabase service-role key
- `TURSO_DATABASE_URL`: Turso database URL
- `TURSO_AUTH_TOKEN`: Turso auth token with read/write access

Never put secret values in source files, issues, or chat messages.

## Run

Actions → **Turso data migration** → Run workflow.

1. Run `dry-run` first. This reads Supabase and checks the Turso tables but writes no rows.
2. Inspect the workflow log. If any required secret is missing or a request fails, fix that before proceeding.
3. Only after the dry-run succeeds, run `apply`. It is safe to rerun: primary-key conflicts are updated rather than duplicated.
4. The apply run now checks every copied table's source total against the Turso row count and runs a foreign-key integrity check. Review all `VERIFY` log lines before proceeding.

The importer processes tables in this order: channels, videos, authors, comments, scan jobs. It uses keyset pagination so it can read large tables without loading them all into memory. A rerun starts from the beginning and reconciles rows by primary key; it is not a delta-sync.

## Important limitations / next migration phase

This is a data-copy foundation, not a production cutover. The existing Worker uses PostgREST-specific filters, joins, RPCs, PATCH operations, and PostgreSQL analytics. Those must be ported to native parameterized libSQL queries before the Worker can use Turso. In particular:

- Rebuild the dashboard analytics function in SQLite/libSQL-compatible SQL.
- Replace queue-event RPC writes and private event history handling.
- Port all REST joins, filtering, pagination, upserts, and atomic job claiming.
- Test queue concurrency and crash recovery against the Turso implementation.
- Perform a final delta sync / brief write freeze before cutover.

Do not delete or pause Supabase, and do not point the production Worker at Turso until all parity tests pass.
