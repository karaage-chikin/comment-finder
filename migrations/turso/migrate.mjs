import { createClient } from "@libsql/client";

const required = ["SUPABASE_URL", "SUPABASE_SERVICE_ROLE_KEY", "TURSO_DATABASE_URL", "TURSO_AUTH_TOKEN"];
for (const key of required) {
  if (!process.env[key]) throw new Error(`Missing environment variable: ${key}`);
}

const APPLY = process.argv.includes("--apply");
const PAGE_SIZE = 500;
const WRITE_BATCH_SIZE = 40;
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

  console.log(APPLY ? "APPLY MODE: rows will be copied." : "DRY RUN: no rows will be written.");
  for (const table of tables) {
    let lastKey = null;
    let total = 0;
    for (;;) {
      const rows = await readPage(table, lastKey);
      if (!rows.length) break;
      if (APPLY) await writeRows(table, rows);
      total += rows.length;
      lastKey = rows[rows.length - 1][table.key];
      console.log(`${table.name}: ${total} rows ${APPLY ? "copied" : "read"}; last key=${lastKey}`);
      if (rows.length < PAGE_SIZE) break;
      await sleep(40);
    }
    console.log(`Finished ${table.name}: ${total} rows`);
    if (APPLY) {
      const target = await turso.execute({ sql: `SELECT COUNT(*) AS row_count FROM "${table.name}"` });
      const targetCount = Number(target.rows[0].row_count);
      console.log(`VERIFY ${table.name}: source=${total}, Turso=${targetCount}`);
      if (targetCount !== total) {
        throw new Error(`Row-count mismatch for ${table.name}: source=${total}, Turso=${targetCount}`);
      }
    }
  }

  if (APPLY) {
    const maxId = await turso.execute("SELECT COALESCE(MAX(id), 0) AS max_id FROM cf_scan_jobs");
    const id = Number(maxId.rows[0].max_id || 0);
    await turso.execute({
      sql: "UPDATE sqlite_sequence SET seq = ? WHERE name = 'cf_scan_jobs'",
      args: [id],
    });
    const sequence = await turso.execute("SELECT seq FROM sqlite_sequence WHERE name = 'cf_scan_jobs'");
    if (!sequence.rows.length) {
      await turso.execute({
        sql: "INSERT INTO sqlite_sequence(name, seq) VALUES ('cf_scan_jobs', ?)",
        args: [id],
      });
    }
    const fk = await turso.execute("PRAGMA foreign_key_check");
    if (fk.rows.length) {
      throw new Error(`Foreign-key check failed with ${fk.rows.length} violation(s): ${JSON.stringify(fk.rows.slice(0, 5))}`);
    }
    console.log("Verified all five public tables and foreign keys. Private queue-event history and analytics RPC are not part of this data pass.");
  }
  await turso.close();
}

main().catch(async error => {
  console.error(error);
  try { await turso.close(); } catch {}
  process.exitCode = 1;
});
