const ALLOWED_ORIGIN = "https://karaage-chikin.github.io";

function json(data, status = 200, origin = ALLOWED_ORIGIN) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "access-control-allow-origin": origin,
      "access-control-allow-methods": "GET, OPTIONS",
      "access-control-allow-headers": "content-type"
    }
  });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const corsOrigin = origin === ALLOWED_ORIGIN ? ALLOWED_ORIGIN : "null";
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "access-control-allow-origin": corsOrigin,
          "access-control-allow-methods": "GET, OPTIONS",
          "access-control-allow-headers": "content-type",
          "access-control-max-age": "86400"
        }
      });
    }
    if (request.method !== "GET") return json({ ok: false, message: "Method not allowed" }, 405, corsOrigin);

    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname === "/health") {
      return json({ service: "Comment Finder API", status: "online", version: "0.1.1" }, 200, corsOrigin);
    }
    if (url.pathname === "/api/status") {
      return json({
        service: "Comment Finder API",
        version: "0.1.1",
        configured: {
          YOUTUBE_API_KEY: Boolean(env.YOUTUBE_API_KEY),
          SUPABASE_SERVICE_ROLE_KEY: Boolean(env.SUPABASE_SERVICE_ROLE_KEY),
          SUPABASE_URL: Boolean(env.SUPABASE_URL)
        }
      }, 200, corsOrigin);
    }
    if (url.pathname === "/api/connection-test") {
      if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
        return json({ ok: false, message: "Supabaseの接続設定が不足しています。" }, 503, corsOrigin);
      }
      let base;
      try {
        base = new URL(env.SUPABASE_URL);
        if (base.protocol !== "https:") throw new Error("https required");
      } catch {
        return json({ ok: false, message: "SUPABASE_URLの形式が正しくありません。" }, 500, corsOrigin);
      }
      try {
        const endpoint = new URL("/rest/v1/cf_channels?select=channel_id&limit=1", base);
        const response = await fetch(endpoint, {
          method: "GET",
          headers: {
            apikey: env.SUPABASE_SERVICE_ROLE_KEY,
            authorization: "Bearer " + env.SUPABASE_SERVICE_ROLE_KEY,
            accept: "application/json"
          }
        });
        if (!response.ok) {
          return json({
            ok: false,
            worker: "online",
            supabase: "error",
            message: "SupabaseからHTTP " + response.status + " が返りました。テーブル名・キー・URLを確認してください。"
          }, 502, corsOrigin);
        }
        await response.body?.cancel();
        return json({ ok: true, worker: "online", supabase: "connected", database: "cf_channels read OK" }, 200, corsOrigin);
      } catch {
        return json({ ok: false, worker: "online", supabase: "unreachable", message: "Supabaseへの通信に失敗しました。" }, 502, corsOrigin);
      }
    }
    return json({ ok: false, message: "Not found" }, 404, corsOrigin);
  }
};
