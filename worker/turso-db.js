import { createClient } from "@libsql/client/web";

// Cloudflare Workers must use the web entry point. Keep one client per isolate.
let cachedClient = null;
let cachedUrl = null;
let cachedToken = null;

export function getTursoClient(env) {
  const url = String(env?.TURSO_DATABASE_URL || "").trim();
  const authToken = String(env?.TURSO_AUTH_TOKEN || "").trim();

  if (!url) throw new Error("TURSO_DATABASE_URL is not configured");
  if (!authToken) throw new Error("TURSO_AUTH_TOKEN is not configured");

  if (!cachedClient || cachedUrl !== url || cachedToken !== authToken) {
    cachedClient = createClient({ url, authToken });
    cachedUrl = url;
    cachedToken = authToken;
  }

  return cachedClient;
}

export async function execute(env, sql, args = []) {
  if (typeof sql !== "string" || !sql.trim()) {
    throw new TypeError("SQL statement must be a non-empty string");
  }
  return getTursoClient(env).execute({ sql, args });
}

export async function all(env, sql, args = []) {
  const result = await execute(env, sql, args);
  return Array.from(result.rows || []);
}

export async function first(env, sql, args = []) {
  const rows = await all(env, sql, args);
  return rows[0] ?? null;
}

export async function batch(env, statements, mode = "write") {
  if (!Array.isArray(statements) || statements.length === 0) {
    throw new TypeError("Batch requires at least one statement");
  }
  if (mode !== "write" && mode !== "read") {
    throw new TypeError('Batch mode must be "write" or "read"');
  }
  return getTursoClient(env).batch(statements, mode);
}
