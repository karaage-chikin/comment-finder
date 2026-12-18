# Comment Finder → Turso migration

This migration is deliberately separate from the production Worker. It does not change the live Supabase-backed service.

## Current state

- `schema.sql` creates the six application tables and indexes in the NEW Turso database.
- `migrate.mjs` copies the five public data tables in foreign-key order using keyset pagination and idempotent upserts.
- The importer now saves a durable checkpoint in Turso after each fully written page. If a GitHub Actions run is cancelled or times out, the next `apply` run resumes after the last saved primary key.
- Each page is replay-safe: if a run stops after writing a page but before saving its checkpoint, that page is safely written again using primary-key upserts.
- Each run is bounded by a page budget (default 200 pages × 500 rows = up to 100,000 rows). The budget can be changed in the workflow input; use smaller values if Turso rate limits occur. After an `apply` batch ends successfully but is not complete, GitHub Actions automatically dispatches the next batch. The chain stops on completion or on any failed run.
- Completed tables are checked against an exact Supabase row count and the Turso row count. A mismatch resets that table's checkpoint so a subsequent run recopies that table from the beginning.
- After all five public tables are complete, the importer updates the SQLite job ID sequence and runs `PRAGMA foreign_key_check`.
- The script preserves PostgreSQL timestamp strings and `cf_scan_jobs.id` values.
- Private `cf_queue_events` history and the PostgreSQL analytics RPC are explicitly not migrated by this data pass.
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

The five public tables used by the importer were checked against the live PostgreSQL schema. Required columns match, job status/type values satisfy the Turso CHECK constraints, required video titles/comment text are non-null, and all video/comment/job foreign-key references resolve. Private queue-event history is not included in this public-table copy.

## GitHub Actions setup

Add these four repository Actions secrets (Settings → Secrets and variables → Actions):

- `SUPABASE_URL`: existing project URL
- `SUPABASE_SERVICE_ROLE_KEY`: existing Supabase service-role key
- `TURSO_DATABASE_URL`: Turso database URL
- `TURSO_AUTH_TOKEN`: Turso auth token with read/write access

Never put secret values in source files, issues, or chat messages.

## Run or resume

Actions → **Turso data migration** → Run workflow.

1. Choose `dry-run` to test connectivity and read a bounded sample. It writes neither data nor checkpoints.
2. Choose `apply` and leave `max_pages` at 200 for the first copy. This processes at most 100,000 rows in one run and stores progress in Turso.
3. When a run finishes with `COPY NOT FINISHED` or `PAUSED SAFELY`, run the same workflow again with `apply`. It resumes from the saved checkpoint; do not clear the Turso database or progress table.
4. Repeat until the log says `ALL FIVE PUBLIC TABLES VERIFIED`. Review each `VERIFY` line and the final foreign-key check.
5. If a completed table's source and destination counts differ, the script resets that table's checkpoint and reports the issue. Run `apply` again to recopy that table from the beginning.

The importer processes tables in this order: channels, videos, authors, comments, scan jobs. It uses keyset pagination and never loads a whole table into memory. The progress table is created automatically on the first `apply` run.

## Important limitations / next migration phase

This is a data-copy foundation, not a production cutover. The existing Worker uses PostgREST-specific filters, joins, RPCs, PATCH operations, and PostgreSQL analytics. Those must be ported to native parameterized libSQL queries before the Worker can use Turso. In particular:

- Decide whether and how to migrate the 18,602 private queue-event history rows.
- Rebuild the dashboard analytics function in SQLite/libSQL-compatible SQL.
- Replace queue-event RPC writes and private event history handling.
- Port all REST joins, filtering, pagination, upserts, and atomic job claiming.
- Test queue concurrency and crash recovery against the Turso implementation.
- Perform a final delta sync / brief write freeze before cutover.

Do not delete or pause Supabase, and do not point the production Worker at Turso until all parity tests pass.
