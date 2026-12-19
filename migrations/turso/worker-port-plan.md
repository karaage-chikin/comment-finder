# Worker migration: Supabase REST → Turso/libSQL

This work is intentionally isolated from the production Worker. The current
`worker/worker.js` remains unchanged until the replacement passes parity tests.

## Connection contract

- Use `@libsql/client/web` in Cloudflare Workers (not the Node/native entry point).
- Read credentials only from Worker secrets:
  - `TURSO_DATABASE_URL`
  - `TURSO_AUTH_TOKEN`
- Reuse one client per Worker isolate.
- Use parameterized SQL for every value; never interpolate user input into SQL.
- Use explicit write batches/transactions for multi-step state changes.

## Porting inventory

| Current Supabase feature | Required libSQL implementation |
|---|---|
| PostgREST reads and filters | Parameterized SELECT statements |
| PostgREST upserts | INSERT ... ON CONFLICT DO UPDATE |
| PATCH job state | UPDATE ... WHERE ... RETURNING |
| Queue claim | Atomic conditional UPDATE/RETURNING; verify concurrent claims |
| `cf_author_comment_counts` view | Recreate/retain compatible SQLite view |
| `cf_analytics_dashboard` RPC | Parameterized SQLite aggregation queries |
| `cf_queue_log_event` RPC | INSERT into `cf_queue_events` |
| `cf_queue_get_stats` RPC | Aggregate `cf_queue_events` |
| PostgREST relationship joins | Explicit SQL JOINs with consent filters |

## Required parity tests before cutover

1. Read-only connection test and schema check.
2. Dashboard totals against the Supabase snapshot.
3. Author-handle exact/partial search and comment pagination.
4. Consent filtering on every public result path.
5. Job enqueue, atomic claim, retry, stale recovery, and quota pause/resume.
6. Queue-event counters and analytics output.
7. Worker API response-shape regression tests.
8. Load/concurrency checks against a copy of the migrated data.

## Cutover safeguards

- Keep Supabase active during development and testing.
- Do not change the production Worker secrets or deployment target during this phase.
- Before final cutover, perform a final delta sync and verify row counts, sample records,
  foreign keys, and queue state.
- Switch production only after explicit approval and a tested rollback plan.
