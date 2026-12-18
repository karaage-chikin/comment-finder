import { createClient } from "@libsql/client";

const required = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"];
for (const key of required) {
  if (!process.env[key]) throw new Error(`Missing environment variable: ${key}`);
}

const APPLY = process.argv.includes("--apply");
const PAGE_SIZE = 500;
const WRITE_BATCH_SIZE = 40;
const maxPagesArg = process.argv.find(arg => arg.startsWith("--max-pages="));
const MAX_PAGES = Math.max(1, Math.min(1000, Number(maxPagesArg?.split("=")[1] ?? 200)));
if (!Number.isInteger(MAX_PAGES)) throw new Error("--max-pages must be an integer between 1 and 1000");

const supabaseUrl = process.env.SUPABASE_URL.replace(/\/$/, "");
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const turso = createClient({
  url: process.env.TURSO_DATABASE_URL,
  authToken: process.env.TURSO_AUTH_TOKEN,
});

const tables = [
  { name: "cf_channels", key: "channel_id", columns: ["channel_id","display_name","consent_status","verification_method","verified_at","created_at","updated_at"] },
  { name: "cf_videos", key: "video_id", columns: ["video_id","channel_id","title","published_at","discovered_at","comments_checked_at","next_page_token","language_code","language_source","language_checked_at"] },
  { name: "cf_authors", key: "channel_id", columns: ["channel_id","handle","display_name","fetched_at","updated_at"] },
  { name: "cf_comments", key: "comment_id", columns: ["comment_id","video_id","author_channel_id","author_display_name","comment_text","published_at","updated_at","source","collected_at"] },
  { name: "cf_scan_jobs", key: "id", columns: ["id","channel_id","status","job_type","cursor","items_processed","error_code","error_message","created_at","started_at","finished_at","queued_at","available_at","attempt_count"] },
];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function readPage(table, lastKey) {
  const params = new URLSearchParams({
    select: table.columns.join(","),
    order: table.key + ".asc",
    limit: String(PAGE_SIZE),
  });
  if (lastKey !== null) params.set(table.key, "gt." + String(lastKey));
  const response = await fetch(supabaseUrl + "/rest/v1/" + table.name + "?" + params, {
    headers: {
      apikey: supabaseKey,
      authorization: "Bearer " + supabaseKey,
      accept: "application/json",
    },
    signal: AbortSignal.timeout(60000),
  });
  if (!response.ok) {
    throw new Error(`Supabase read failed for ${table.name}: HTTP ${response.status} ${(await response.text()).slice(0, 500)}`);
  }
  return response.json();
}

async function countSource(table) {
  const params = new URLSearchParams({ select: table.key, limit: "1" });
  const response = await fetch(supabaseUrl + "/rest/v1/" + table.name + "?" + params, {
    headers: {
      apikey: supabaseKey,
      authorization: "Bearer " + supabaseKey,
      accept: "application/json",
      prefer: "count=exact",
      range: "0-0",
    },
    signal: AbortSignal.timeout(120000),
  });
  if (!response.ok) {
    throw new Error(`Supabase count failed for ${table.name}: HTTP ${response.status} ${(await response.text()).slice(0, 500)}`);
  }
  const range = response.headers.get("content-range") || "";
  const match = range.match(/\/(\d+)$/);
  if (!match) throw new Error(`Supabase did not return an exact count for ${table.name}: content-range=${range || "(missing)"}`);
  return Number(match[1]);
}

async function writeRows(table, rows) {
  if (!rows.length) return;
  const placeholders = "(" + table.columns.map(() => "?").join(",") + ")";
  for (let offset = 0; offset < rows.length; offset += WRITE_BATCH_SIZE) {
    const chunk = rows.slice(offset, offset + WRITE_BATCH_SIZE);
    const values = chunk.map(() => placeholders).join(",");
    const args = chunk.flatMap(row => table.columns.map(column => row[column] ?? null));
    const updates = table.columns.filter(column => column !== table.key)
      .map(column => `"${column}"=excluded."${column}"`).join(",");
    const sql = `INSERT INTO "${table.name}" (${table.columns.map(c => `"${c}"`).join(",")}) VALUES ${values} ON CONFLICT("${table.key}") DO UPDATE SET ${updates}`;
    await turso.execute({ sql, args });
  }
}

async function saveProgress(table, lastKey, pages, rows, completed) {
  await turso.execute({
    sql: `INSERT INTO cf_migration_progress (table_name, last_key, pages_copied, rows_copied, completed, updated_at)
          VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(table_name) DO UPDATE SET
            last_key=excluded.last_key,
            pages_copied=excluded.pages_copied,
            rows_copied=excluded.rows_copied,
            completed=excluded.completed,
            updated_at=CURRENT_TIMESTAMP`,
    args: [table.name, lastKey === null ? null : String(lastKey), pages, rows, completed ? 1 : 0],
  });
}

async function main() {
  const check = await turso.execute("SELECT name FROM sqlite_master WHERE type='table'");
  const existing = new Set(check.rows.map(row => String(row.name)));
  for (const table of tables) {
    if (!existing.has(table.name)) throw new Error(`Turso table missing: ${table.name}. Apply migrations/turso/schema.sql first.`);
    const info = await turso.execute(`PRAGMA table_info("${table.name}")`);
    const actualColumns = new Set(info.rows.map(row => String(row.name)));
    const missingColumns = table.columns.filter(column => !actualColumns.has(column));
    if (missingColumns.length) {
      throw new Error(`Turso schema mismatch for ${table.name}; missing columns: ${missingColumns.join(", ")}`);
    }
  }

  if (APPLY) {
    await turso.execute(`CREATE TABLE IF NOT EXISTS cf_migration_progress (
      table_name TEXT PRIMARY KEY,
      last_key TEXT,
      pages_copied INTEGER NOT NULL DEFAULT 0,
      rows_copied INTEGER NOT NULL DEFAULT 0,
      completed INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
  }

  console.log(APPLY
    ? `APPLY MODE: resumable copy, at most ${MAX_PAGES} pages this run. Progress is stored in Turso.`
    : `DRY RUN: no rows or progress records will be written; reading at most ${MAX_PAGES} pages.`);

  let pagesThisRun = 0;
  for (const table of tables) {
    let lastKey = null;
    let totalRows = 0;
    let totalPages = 0;
    let completed = false;

    if (APPLY) {
      const saved = await turso.execute({
        sql: "SELECT last_key, pages_copied, rows_copied, completed FROM cf_migration_progress WHERE table_name = ?",
        args: [table.name],
      });
      if (saved.rows.length) {
        const progress = saved.rows[0];
        lastKey = progress.last_key === null ? null : String(progress.last_key);
        totalPages = Number(progress.pages_copied || 0);
        totalRows = Number(progress.rows_copied || 0);
        completed = Number(progress.completed) === 1;
      }
    }

    if (completed) {
      const sourceCount = await countSource(table);
      const targetResult = await turso.execute({ sql: `SELECT COUNT(*) AS row_count FROM "${table.name}"` });
      const targetCount = Number(targetResult.rows[0].row_count);
      console.log(`ALREADY COMPLETE ${table.name}: source=${sourceCount}, Turso=${targetCount}`);
      if (sourceCount !== targetCount) {
        await saveProgress(table, null, 0, 0, false);
        throw new Error(`Count mismatch for completed ${table.name}. Its checkpoint was reset; run apply again to recopy this table from the beginning.`);
      }
      continue;
    }

    console.log(`START ${table.name}: resume after key=${lastKey ?? "(beginning)"}, previously copied ${totalRows} rows`);
    while (pagesThisRun < MAX_PAGES) {
      const rows = await readPage(table, lastKey);
      if (!rows.length) {
        if (APPLY) {
          await saveProgress(table, lastKey, totalPages, totalRows, true);
          const sourceCount = await countSource(table);
          const targetResult = await turso.execute({ sql: `SELECT COUNT(*) AS row_count FROM "${table.name}"` });
          const targetCount = Number(targetResult.rows[0].row_count);
          console.log(`VERIFY ${table.name}: source=${sourceCount}, Turso=${targetCount}`);
          if (targetCount !== sourceCount) {
            await saveProgress(table, null, 0, 0, false);
            throw new Error(`Row-count mismatch for ${table.name}; checkpoint reset so the next apply run can recopy it from the beginning.`);
          }
        }
        completed = true;
        console.log(`FINISHED ${table.name}: ${totalRows} rows across ${totalPages} pages`);
        break;
      }

      if (APPLY) await writeRows(table, rows);
      totalRows += rows.length;
      totalPages += 1;
      pagesThisRun += 1;
      lastKey = rows[rows.length - 1][table.key];

      // Save only after every write in the page succeeded. If interrupted before this,
      // the same page is safely replayed because writes use primary-key upserts.
      if (APPLY) await saveProgress(table, lastKey, totalPages, totalRows, false);
      console.log(`PROGRESS ${table.name}: ${totalRows} rows total; page ${totalPages}; last key=${lastKey}; run pages=${pagesThisRun}/${MAX_PAGES}`);

      if (rows.length < PAGE_SIZE) {
        if (APPLY) {
          await saveProgress(table, lastKey, totalPages, totalRows, true);
          const sourceCount = await countSource(table);
          const targetResult = await turso.execute({ sql: `SELECT COUNT(*) AS row_count FROM "${table.name}"` });
          const targetCount = Number(targetResult.rows[0].row_count);
          console.log(`VERIFY ${table.name}: source=${sourceCount}, Turso=${targetCount}`);
          if (targetCount !== sourceCount) {
            await saveProgress(table, null, 0, 0, false);
            throw new Error(`Row-count mismatch for ${table.name}; checkpoint reset so the next apply run can recopy it from the beginning.`);
          }
        }
        completed = true;
        console.log(`FINISHED ${table.name}: ${totalRows} rows across ${totalPages} pages`);
        break;
      }
      await sleep(40);
    }

    if (pagesThisRun >= MAX_PAGES && !completed) {
      console.log(`PAUSED SAFELY after ${pagesThisRun} pages. ${table.name} resumes after key=${lastKey} on the next apply run.`);
      break;
    }
  }

  if (APPLY) {
    const progress = await turso.execute("SELECT table_name, last_key, pages_copied, rows_copied, completed FROM cf_migration_progress ORDER BY table_name");
    console.log("CHECKPOINT SUMMARY:", JSON.stringify(progress.rows));
    const allComplete = tables.every(table => progress.rows.some(row => row.table_name === table.name && Number(row.completed) === 1));
    if (allComplete) {
      const maxId = await turso.execute("SELECT COALESCE(MAX(id), 0) AS max_id FROM cf_scan_jobs");
      const id = Number(maxId.rows[0].max_id || 0);
      await turso.execute({ sql: "UPDATE sqlite_sequence SET seq = ? WHERE name = 'cf_scan_jobs'", args: [id] });
      const sequence = await turso.execute("SELECT seq FROM sqlite_sequence WHERE name = 'cf_scan_jobs'");
      if (!sequence.rows.length) {
        await turso.execute({ sql: "INSERT INTO sqlite_sequence(name, seq) VALUES ('cf_scan_jobs', ?)", args: [id] });
      }
      const fk = await turso.execute("PRAGMA foreign_key_check");
      if (fk.rows.length) {
        throw new Error(`Foreign-key check failed with ${fk.rows.length} violation(s): ${JSON.stringify(fk.rows.slice(0, 5))}`);
      }
      console.log("ALL FIVE PUBLIC TABLES VERIFIED. Private cf_queue_events history (18,602 rows) is still not included in this migration.");
    } else {
      console.log("COPY NOT FINISHED: rerun this workflow with mode=apply. It will resume from the saved Turso checkpoint.");
    }
  }
  await turso.close();
}

main().catch(async error => {
  console.error(error);
  try { await turso.close(); } catch {}
  process.exitCode = 1;
});
