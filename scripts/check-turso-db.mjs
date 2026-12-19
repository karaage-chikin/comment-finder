import assert from "node:assert/strict";
import { all, batch, execute, first, getTursoClient } from "../worker/turso-db.js";

assert.throws(() => getTursoClient({}), /TURSO_DATABASE_URL/);
assert.throws(
  () => getTursoClient({ TURSO_DATABASE_URL: "libsql://example.turso.io" }),
  /TURSO_AUTH_TOKEN/
);

const client = getTursoClient({
  TURSO_DATABASE_URL: "libsql://example.turso.io",
  TURSO_AUTH_TOKEN: "test-token-not-used-for-network",
});
assert.equal(typeof client.execute, "function");
assert.equal(typeof client.batch, "function");

const fakeEnv = {};
await assert.rejects(() => execute(fakeEnv, "SELECT 1"), /TURSO_DATABASE_URL/);
await assert.rejects(() => all(fakeEnv, "SELECT 1"), /TURSO_DATABASE_URL/);
await assert.rejects(() => first(fakeEnv, "SELECT 1"), /TURSO_DATABASE_URL/);
await assert.rejects(() => batch(fakeEnv, [{ sql: "SELECT 1" }]), /TURSO_DATABASE_URL/);
await assert.rejects(() => batch(
  { TURSO_DATABASE_URL: "libsql://example.turso.io", TURSO_AUTH_TOKEN: "test-token" },
  []
), /Batch requires/);

console.log("Turso Worker adapter checks passed.");
