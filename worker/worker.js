const ALLOWED_ORIGIN = "https://karaage-chikin.github.io";
const FIVE_YEARS_MS = 5 * 365.2425 * 24 * 60 * 60 * 1000;

function json(data, status = 200, origin = ALLOWED_ORIGIN) {
  return new Response(JSON.stringify(data), { status, headers: {
    "content-type":"application/json; charset=utf-8","cache-control":"no-store",
    "access-control-allow-origin":origin,"access-control-allow-methods":"GET, POST, OPTIONS",
    "access-control-allow-headers":"content-type, authorization"
  }});
}
function countFrom(response) {
  const value=response.headers.get("content-range")||"";
  const match=value.match(/\/(\d+)$/);
  return match ? Number(match[1]) : null;
}
function supabaseHeaders(env, extra={}) {
  return { apikey:env.SUPABASE_SERVICE_ROLE_KEY, authorization:"Bearer "+env.SUPABASE_SERVICE_ROLE_KEY,
    accept:"application/json", ...extra };
}
async function dbGet(env, path, headers={}) {
  const base=new URL(env.SUPABASE_URL);
  return fetch(new URL("/rest/v1/"+path,base),{headers:supabaseHeaders(env,headers)});
}
async function ready(env) {
  return Boolean(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY);
}
function validChannelId(value) { return /^UC[a-zA-Z0-9_-]{20,}$/.test(value||""); }

export default {
  async fetch(request, env) {
    const origin=request.headers.get("Origin");
    const corsOrigin=origin===ALLOWED_ORIGIN ? ALLOWED_ORIGIN : "null";
    if(request.method==="OPTIONS") return new Response(null,{status:204,headers:{
      "access-control-allow-origin":corsOrigin,"access-control-allow-methods":"GET, POST, OPTIONS",
      "access-control-allow-headers":"content-type, authorization","access-control-max-age":"86400"
    }});
    const url=new URL(request.url);
    if(url.pathname==="/"||url.pathname==="/health")
      return json({service:"Comment Finder API",status:"online",version:"0.2.0"},200,corsOrigin);
    if(url.pathname==="/api/status")
      return json({service:"Comment Finder API",version:"0.2.0",configured:{
        YOUTUBE_API_KEY:Boolean(env.YOUTUBE_API_KEY),SUPABASE_SERVICE_ROLE_KEY:Boolean(env.SUPABASE_SERVICE_ROLE_KEY),
        SUPABASE_URL:Boolean(env.SUPABASE_URL),ADMIN_API_TOKEN:Boolean(env.ADMIN_API_TOKEN)
      },collection:"incremental collection engine not yet enabled"},200,corsOrigin);
    if(url.pathname==="/api/connection-test") {
      if(!await ready(env)) return json({ok:false,message:"Supabase接続設定が不足しています。"},503,corsOrigin);
      try {
        const r=await dbGet(env,"cf_channels?select=channel_id&limit=1");
        if(!r.ok) return json({ok:false,supabase:"error",httpStatus:r.status,message:"Supabaseの読み取りに失敗しました。"},502,corsOrigin);
        await r.body?.cancel();
        return json({ok:true,worker:"online",supabase:"connected",database:"cf_channels read OK"},200,corsOrigin);
      } catch { return json({ok:false,supabase:"unreachable",message:"Supabaseへの通信に失敗しました。"},502,corsOrigin); }
    }
    if(url.pathname==="/api/dashboard" && request.method==="GET") {
      if(!await ready(env)) return json({ok:false,message:"Supabase未設定"},503,corsOrigin);
      try {
        const specs=[
          ["channels","cf_channels?select=channel_id&consent_status=eq.verified"],
          ["videos","cf_videos?select=video_id&published_at=gte."+encodeURIComponent(new Date(Date.now()-FIVE_YEARS_MS).toISOString())],
          ["comments","cf_comments?select=comment_id"],
          ["queuedJobs","cf_scan_jobs?select=id&status=eq.queued"],
          ["runningJobs","cf_scan_jobs?select=id&status=eq.running"],
          ["failedJobs","cf_scan_jobs?select=id&status=eq.failed"]
        ];
        const counts=await Promise.all(specs.map(async ([key,path])=>{
          const r=await dbGet(env,path,{prefer:"count=exact",range:"0-0"});
          if(!r.ok) throw new Error("dashboard query failed: "+key);
          return [key,countFrom(r)];
        }));
        return json({ok:true,counts:Object.fromEntries(counts),updatedAt:new Date().toISOString()},200,corsOrigin);
      } catch { return json({ok:false,message:"集計データを取得できませんでした。"},502,corsOrigin); }
    }
    if(url.pathname==="/api/search" && request.method==="GET") {
      const authorId=(url.searchParams.get("authorChannelId")||"").trim();
      if(!validChannelId(authorId)) return json({ok:false,message:"投稿者チャンネルIDの形式を確認してください。"},400,corsOrigin);
      if(!await ready(env)) return json({ok:false,message:"Supabase未設定"},503,corsOrigin);
      const limit=Math.min(100,Math.max(1,Number(url.searchParams.get("limit")||50)));
      const query="cf_comments?select=comment_id,author_channel_id,author_display_name,comment_text,published_at,video_id,cf_videos!inner(title,channel_id,published_at,cf_channels!inner(consent_status))&author_channel_id=eq."+encodeURIComponent(authorId)+"&cf_videos.cf_channels.consent_status=eq.verified&order=published_at.desc&limit="+limit;
      try {
        const r=await dbGet(env,query);
        if(!r.ok) return json({ok:false,message:"検索に失敗しました。",httpStatus:r.status},502,corsOrigin);
        const items=await r.json();
        return json({ok:true,authorChannelId:authorId,count:items.length,items:items.map(x=>({
          commentId:x.comment_id,authorChannelId:x.author_channel_id,authorDisplayName:x.author_display_name,
          commentText:x.comment_text,publishedAt:x.published_at,videoId:x.video_id,
          videoTitle:x.cf_videos?.title||"",videoPublishedAt:x.cf_videos?.published_at||null,
          videoUrl:"https://www.youtube.com/watch?v="+encodeURIComponent(x.video_id)
        }))},200,corsOrigin);
      } catch { return json({ok:false,message:"検索データを読み込めませんでした。"},502,corsOrigin); }
    }
    if(url.pathname==="/api/admin/scan" && request.method==="POST") {
      if(!env.ADMIN_API_TOKEN) return json({ok:false,message:"ADMIN_API_TOKENが未設定です。Cloudflare Worker Secretに追加してください。"},503,corsOrigin);
      if(request.headers.get("authorization")!=="Bearer "+env.ADMIN_API_TOKEN)
        return json({ok:false,message:"管理者認証に失敗しました。"},401,corsOrigin);
      if(!await ready(env)||!env.YOUTUBE_API_KEY) return json({ok:false,message:"YouTube APIまたはSupabaseの設定が不足しています。"},503,corsOrigin);
      let body; try { body=await request.json(); } catch { return json({ok:false,message:"JSON形式が正しくありません。"},400,corsOrigin); }
      const channelId=String(body.channelId||"").trim();
      if(!validChannelId(channelId)) return json({ok:false,message:"チャンネルIDの形式を確認してください。"},400,corsOrigin);
      try {
        const check=await dbGet(env,"cf_channels?select=channel_id,consent_status&channel_id=eq."+encodeURIComponent(channelId)+"&limit=1");
        if(!check.ok) throw new Error("channel lookup failed");
        const rows=await check.json();
        if(!rows.length||rows[0].consent_status!=="verified")
          return json({ok:false,message:"このチャンネルは管理者による確認・承認が完了していません。"},403,corsOrigin);
        const insert=await fetch(new URL("/rest/v1/cf_scan_jobs",env.SUPABASE_URL),{method:"POST",
          headers:supabaseHeaders(env,{"content-type":"application/json",prefer:"return=representation"}),
          body:JSON.stringify({channel_id:channelId,status:"queued",job_type:"channel_videos",items_processed:0})});
        if(!insert.ok) throw new Error("job insert failed");
        const job=(await insert.json())[0];
        return json({ok:true,jobId:job.id,status:job.status,message:"収集ジョブをキューに追加しました。"},202,corsOrigin);
      } catch { return json({ok:false,message:"収集ジョブを作成できませんでした。"},502,corsOrigin); }
    }
    return json({ok:false,message:"Not found"},404,corsOrigin);
  }
};
