import { all, batch, execute, first } from "./turso-db.js";

const TABLES = new Set(["cf_channels", "cf_videos", "cf_comments", "cf_authors", "cf_scan_jobs"]);
const JOB_FIELDS = new Set([
  "channel_id", "status", "job_type", "cursor", "items_processed", "error_code",
  "error_message", "created_at", "started_at", "finished_at", "queued_at",
  "available_at", "attempt_count"
]);

function placeholders(values) { return values.map(() => "?").join(","); }
function clamp(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.trunc(n))) : fallback;
}
function dateDaysAgo(days) {
  return new Date(Date.now() - days * 86400000).toISOString();
}
function parseCursor(value) {
  try { return JSON.parse(value || "{}"); } catch { return {}; }
}

export async function upsertRows(env, table, rows, conflictColumn) {
  if (!TABLES.has(table)) throw new Error("Unsupported table");
  if (!Array.isArray(rows) || !rows.length) return;
  if (!/^[a-z_]+$/.test(conflictColumn || "")) throw new Error("Invalid conflict column");
  const columns = [...new Set(rows.flatMap(row => Object.keys(row)))];
  if (!columns.length || columns.some(key => !/^[a-z_]+$/.test(key))) throw new Error("Invalid column");
  const sql = `INSERT INTO ${table} (${columns.join(",")}) VALUES (${placeholders(columns)}) ON CONFLICT(${conflictColumn}) DO UPDATE SET ${columns.filter(c => c !== conflictColumn).map(c => `${c}=excluded.${c}`).join(",") || `${conflictColumn}=excluded.${conflictColumn}`}`;
  const statements = rows.map(row => ({ sql, args: columns.map(column => row[column] ?? null) }));
  for (let i = 0; i < statements.length; i += 80) {
    await batch(env, statements.slice(i, i + 80), "write");
  }
}

export async function createJobs(env, jobs) {
  if (!Array.isArray(jobs) || !jobs.length) return;
  const columns = ["channel_id","status","job_type","cursor","items_processed","queued_at","available_at","attempt_count"];
  const sql = `INSERT INTO cf_scan_jobs (${columns.join(",")}) VALUES (${placeholders(columns)})`;
  const now = new Date().toISOString();
  const statements = jobs.map(job => ({
    sql,
    args: [job.channel_id, job.status || "queued", job.job_type, job.cursor ?? null,
      job.items_processed ?? 0, job.queued_at || now, job.available_at || now, job.attempt_count ?? 0]
  }));
  for (let i = 0; i < statements.length; i += 80) await batch(env, statements.slice(i, i + 80), "write");
}

export async function updateJob(env, id, patch, expectedStatus = null) {
  const entries = Object.entries(patch || {}).filter(([key]) => JOB_FIELDS.has(key));
  if (!Number.isSafeInteger(Number(id)) || !entries.length) throw new Error("Invalid job update");
  const where = expectedStatus ? " AND status = ?" : "";
  const result = await execute(env,
    `UPDATE cf_scan_jobs SET ${entries.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?${where} RETURNING id`,
    [...entries.map(([, value]) => value ?? null), Number(id), ...(expectedStatus ? [expectedStatus] : [])]);
  return result.rows.length > 0;
}

export async function claimNextJob(env, preferChannel = false) {
  const now = new Date().toISOString();
  const preferred = preferChannel ? "channel_videos" : "video_comments";
  const other = preferChannel ? "video_comments" : "channel_videos";
  return first(env, `
    UPDATE cf_scan_jobs
       SET status='running', started_at=?, error_code=NULL, error_message=NULL
     WHERE id=(
       SELECT id FROM cf_scan_jobs
        WHERE status='queued' AND (available_at IS NULL OR available_at <= ?)
          AND job_type IN (?,?)
        ORDER BY CASE job_type WHEN ? THEN 0 ELSE 1 END,
                 COALESCE(queued_at,created_at), created_at, id
        LIMIT 1
     )
       AND status='queued'
    RETURNING id,channel_id,status,job_type,cursor,items_processed,attempt_count
  `, [now, now, preferred, other, preferred]);
}

export async function recoverStaleJobs(env) {
  const cutoff = new Date(Date.now() - 15 * 60 * 1000).toISOString();
  const result = await execute(env, `
    UPDATE cf_scan_jobs
       SET status='queued', queued_at=?, available_at=?, started_at=NULL, finished_at=NULL,
           error_code='stale_job_requeued',
           error_message='Worker execution expired; safely returned to the back of the queue. The saved cursor was preserved.'
     WHERE status='running' AND (started_at IS NULL OR started_at < ?)
    RETURNING id
  `, [new Date().toISOString(), new Date().toISOString(), cutoff]);
  return result.rows.length;
}

export async function recordQueueEvent(env, eventType, count = 1, source = "queue") {
  if (!["enqueued","processed","failed","idle","paused"].includes(eventType)) throw new Error("Invalid queue event");
  const n = clamp(count, 1, 1000, 1);
  const label = String(source || "queue").slice(0, 80) || "queue";
  const sql = "INSERT INTO cf_queue_events(event_type,source) VALUES (?,?)";
  for (let i = 0; i < n; i += 80) {
    await batch(env, Array.from({length: Math.min(80, n - i)}, () => ({sql,args:[eventType,label]})), "write");
  }
}

export async function getQueueStats(env) {
  const row = await first(env, `
    SELECT
      COALESCE(SUM(event_type='enqueued'),0) AS enqueued,
      COALESCE(SUM(event_type='processed'),0) AS processed,
      COALESCE(SUM(event_type='failed'),0) AS failed,
      COALESCE(SUM(event_type='idle'),0) AS idle,
      COALESCE(SUM(event_type='paused'),0) AS paused,
      MAX(created_at) AS lastEventAt
    FROM cf_queue_events
  `);
  const processed = Number(row?.processed || 0), failed = Number(row?.failed || 0);
  const idle = Number(row?.idle || 0), paused = Number(row?.paused || 0);
  const enqueued = Number(row?.enqueued || 0);
  return { available:true, enqueued, processed, failed, idle, paused,
    consumed:processed+failed+idle+paused,
    waiting:Math.max(enqueued-(processed+failed+idle+paused),0),
    lastEventAt:row?.lastEventAt || null };
}

export async function getDashboard(env, collectionCutoff, pacificDayStart) {
  const cutoff = collectionCutoff || new Date(Date.now() - 5*365.25*86400000).toISOString();
  const specs = [
    ["channels", "SELECT COUNT(*) AS n FROM cf_channels WHERE consent_status='verified'"],
    ["videos", "SELECT COUNT(*) AS n FROM cf_videos v JOIN cf_channels c ON c.channel_id=v.channel_id WHERE c.consent_status='verified' AND v.published_at>=?"],
    ["comments", "SELECT COUNT(*) AS n FROM cf_comments c JOIN cf_videos v ON v.video_id=c.video_id JOIN cf_channels ch ON ch.channel_id=v.channel_id WHERE ch.consent_status='verified' AND v.published_at>=?"],
    ["queuedJobs", "SELECT COUNT(*) AS n FROM cf_scan_jobs WHERE status='queued'"],
    ["queuedCommentVideos", "SELECT COUNT(*) AS n FROM cf_scan_jobs WHERE status='queued' AND job_type='video_comments'"],
    ["runningJobs", "SELECT COUNT(*) AS n FROM cf_scan_jobs WHERE status='running'"],
    ["failedJobs", "SELECT COUNT(*) AS n FROM cf_scan_jobs WHERE status='failed'"],
    ["pausedJobs", "SELECT COUNT(*) AS n FROM cf_scan_jobs WHERE status='paused'"],
    ["completedJobs", "SELECT COUNT(*) AS n FROM cf_scan_jobs WHERE status='completed'"],
    ["quotaPausedJobs", "SELECT COUNT(*) AS n FROM cf_scan_jobs WHERE status='paused' AND error_code IN ('quotaExceeded','dailyLimitExceeded')"],
    ["quotaBlockedJobs", "SELECT COUNT(*) AS n FROM cf_scan_jobs WHERE status='paused' AND error_code IN ('quotaExceeded','dailyLimitExceeded') AND started_at>=?"],
    ["staleRunningJobs", "SELECT COUNT(*) AS n FROM cf_scan_jobs WHERE status='running' AND started_at<?"],
    ["retryingJobs", "SELECT COUNT(*) AS n FROM cf_scan_jobs WHERE status='queued' AND error_message LIKE '%自動再試行%'"]
  ];
  const counts = {};
  await Promise.all(specs.map(async ([key, sql]) => {
    const args = (key === "videos" || key === "comments") ? [cutoff] :
      key === "quotaBlockedJobs" ? [pacificDayStart] :
      key === "staleRunningJobs" ? [new Date(Date.now()-15*60*1000).toISOString()] : [];
    const row = await first(env, sql, args);
    counts[key] = Number(row?.n || 0);
  }));
  const jobs = await all(env, `SELECT id,channel_id,status,job_type,cursor,items_processed,created_at,started_at
    FROM cf_scan_jobs WHERE status IN ('queued','running') ORDER BY created_at ASC LIMIT 8`);
  const history = await all(env, `SELECT id,finished_at FROM cf_scan_jobs
    WHERE status='completed' AND finished_at IS NOT NULL ORDER BY finished_at DESC LIMIT 30`);
  const latestQuota = await first(env, `SELECT started_at FROM cf_scan_jobs
    WHERE status='paused' AND error_code IN ('quotaExceeded','dailyLimitExceeded')
    ORDER BY started_at DESC LIMIT 1`);
  const latestActivity = await first(env, "SELECT started_at FROM cf_scan_jobs WHERE started_at IS NOT NULL ORDER BY started_at DESC LIMIT 1");
  const channelIds = [...new Set(jobs.map(j=>j.channel_id).filter(Boolean))];
  const names = new Map();
  if (channelIds.length) {
    const rows = await all(env, `SELECT channel_id,display_name FROM cf_channels WHERE channel_id IN (${placeholders(channelIds)})`, channelIds);
    for (const row of rows) names.set(row.channel_id,row.display_name);
  }
  const activeJobs = jobs.map(job => {
    const cursor = parseCursor(job.cursor);
    return {id:job.id,status:job.status,jobType:job.job_type,channelId:job.channel_id,
      channelName:names.get(job.channel_id)||job.channel_id,videoId:cursor.videoId||null,
      itemsProcessed:Number(job.items_processed||0),createdAt:job.created_at,startedAt:job.started_at||null,
      step:job.job_type==="channel_videos"?"アップロード動画一覧を取得・日本語動画を確認中":"動画のコメントを取得・保存中"};
  });
  const remainingJobs = counts.queuedJobs + counts.runningJobs;
  let eta = null;
  if (!remainingJobs) eta = {remainingJobs:0,estimatedMinutes:0,sampleCount:history.length,estimatedAt:new Date().toISOString()};
  else if (history.length >= 3) {
    const oldest=Date.parse(history[history.length-1].finished_at), newest=Date.parse(history[0].finished_at);
    const span=Math.max(0,(newest-oldest)/60000);
    const rate=Math.min(24*3,(history.length-1)/Math.max(span,0.001));
    let wait=1-new Date().getUTCSeconds()/60;
    if(wait<=0)wait=1;
    eta={remainingJobs,jobsPerMinute:rate,estimatedMinutes:Math.ceil(wait+remainingJobs/Math.max(rate,0.001)),sampleCount:history.length,estimatedAt:new Date().toISOString()};
  }
  return {ok:true,counts,activeJobs,eta,queueStats:await getQueueStats(env),
    quota:{blocked:counts.quotaBlockedJobs>0,pausedJobs:counts.quotaPausedJobs,lastDetectedAt:latestQuota?.started_at||null},
    scheduler:{cronExpression:"* * * * *",latestJobStartedAt:latestActivity?.started_at||null},
    updatedAt:new Date().toISOString()};
}

export async function searchComments(env, {authorChannelId, authorHandle, match="partial", page=1, perPage=20}) {
  const p=clamp(page,1,100000,1), size=clamp(perPage,1,100,20), offset=(p-1)*size;
  let ids = [];
  if (authorChannelId) ids=[authorChannelId];
  else {
    const term=String(authorHandle||"").replace(/^@/,"").replace(/[\\%_*(),]/g,"").toLowerCase();
    if (!term) return {totalCount:0,items:[]};
    const rows=await all(env, `SELECT channel_id,handle,display_name FROM cf_authors
      WHERE lower(handle) ${match==="exact"?"=":"LIKE"} ? LIMIT 100`,
      [match==="exact"?term:"%"+term+"%"]);
    ids=rows.map(row=>row.channel_id);
  }
  if (!ids.length) return {totalCount:0,items:[]};
  const where = `c.author_channel_id IN (${placeholders(ids)}) AND ch.consent_status='verified'`;
  const countRow=await first(env, `SELECT COUNT(*) AS n FROM cf_comments c
    JOIN cf_videos v ON v.video_id=c.video_id JOIN cf_channels ch ON ch.channel_id=v.channel_id WHERE ${where}`, ids);
  const rows=await all(env, `SELECT c.comment_id,c.author_channel_id,c.author_display_name,c.comment_text,c.published_at,c.video_id,
      v.title AS video_title,v.published_at AS video_published_at,a.handle,a.display_name AS author_display_name_cached,
      COALESCE(ac.comment_count,0) AS author_comment_count
    FROM cf_comments c JOIN cf_videos v ON v.video_id=c.video_id
    JOIN cf_channels ch ON ch.channel_id=v.channel_id
    LEFT JOIN cf_authors a ON a.channel_id=c.author_channel_id
    LEFT JOIN cf_author_comment_counts ac ON ac.author_channel_id=c.author_channel_id
    WHERE ${where} ORDER BY c.published_at DESC LIMIT ? OFFSET ?`,
    [...ids,size,offset]);
  return {totalCount:Number(countRow?.n||0),items:rows};
}

export async function listComments(env, {page=1, perPage=50, query=""}) {
  const p=clamp(page,1,100000,1), size=clamp(perPage,10,100,50), offset=(p-1)*size;
  const q=String(query||"").trim().slice(0,120).replace(/[\\%_*(),]/g,"").toLocaleLowerCase("ja-JP");
  const searchClause=q ? " AND (lower(c.comment_text) LIKE ? OR lower(COALESCE(c.author_display_name,'')) LIKE ?)" : "";
  const args=q ? ["%"+q+"%","%"+q+"%"] : [];
  const base=`FROM cf_comments c JOIN cf_videos v ON v.video_id=c.video_id
    JOIN cf_channels ch ON ch.channel_id=v.channel_id
    LEFT JOIN cf_authors a ON a.channel_id=c.author_channel_id
    WHERE ch.consent_status='verified'${searchClause}`;
  const countRow=await first(env,"SELECT COUNT(*) AS n "+base,args);
  const rows=await all(env,`SELECT c.comment_id,c.author_channel_id,c.author_display_name,c.comment_text,c.published_at,c.video_id,
      v.title AS video_title,a.handle,a.display_name AS author_display_name_cached
    ${base} ORDER BY c.published_at DESC LIMIT ? OFFSET ?`,[...args,size,offset]);
  return {totalCount:Number(countRow?.n||0),items:rows};
}

export async function getUpdates(env, limit=50) {
  const rows=await all(env,`SELECT j.id,j.channel_id,j.cursor,j.finished_at,j.items_processed,
      ch.display_name AS channel_name,ch.consent_status,v.title AS video_title
    FROM cf_scan_jobs j LEFT JOIN cf_channels ch ON ch.channel_id=j.channel_id
    LEFT JOIN cf_videos v ON v.video_id=json_extract(j.cursor,'$.videoId')
    WHERE j.status='completed' AND j.job_type='video_comments' AND j.finished_at IS NOT NULL
    ORDER BY j.finished_at DESC LIMIT ?`,[clamp(limit,1,100,50)]);
  const items=rows.filter(x=>x.consent_status==="verified").map(x=>{
    const cursor=parseCursor(x.cursor);
    return {jobId:x.id,finishedAt:x.finished_at,channelId:x.channel_id,channelName:x.channel_name||x.channel_id,
      videoId:cursor.videoId||null,videoTitle:x.video_title||"動画情報なし",
      videoUrl:cursor.videoId?"https://www.youtube.com/watch?v="+encodeURIComponent(cursor.videoId):null,
      checkedComments:Number(x.items_processed||0),updateType:cursor.refresh===true?"定期更新":"初回取得"};
  });
  return {count:items.length,items,updatedAt:new Date().toISOString(),
    note:"確認件数には既存コメントの更新・重複分が含まれる場合があります。"};
}

export async function getFailedJobs(env) {
  const rows=await all(env,`SELECT j.id,j.channel_id,j.job_type,j.cursor,j.error_code,j.error_message,j.created_at,j.items_processed,
    ch.display_name AS channel_name,v.title AS video_title
    FROM cf_scan_jobs j LEFT JOIN cf_channels ch ON ch.channel_id=j.channel_id
    LEFT JOIN cf_videos v ON v.video_id=json_extract(j.cursor,'$.videoId')
    WHERE j.status='failed' ORDER BY j.created_at DESC LIMIT 100`);
  return rows.map(j=>{const c=parseCursor(j.cursor);return {jobId:j.id,channelId:j.channel_id,
    channelName:j.channel_name||j.channel_id,jobType:j.job_type,videoId:c.videoId||null,
    videoTitle:c.videoId?(j.video_title||c.videoId):"チャンネル動画一覧の取得",
    errorCode:j.error_code||"",errorMessage:j.error_message||"",createdAt:j.created_at};});
}

export async function retryFailedJob(env, id) {
  const row=await first(env,"SELECT id,channel_id,job_type,cursor FROM cf_scan_jobs WHERE id=? AND status='failed'",[Number(id)]);
  if(!row) return {ok:false,reason:"not_found"};
  if(!["video_comments","channel_videos"].includes(row.job_type)) return {ok:false,reason:"unsupported"};
  const channel=await first(env,"SELECT consent_status FROM cf_channels WHERE channel_id=?",[row.channel_id]);
  if(channel?.consent_status!=="verified") return {ok:false,reason:"consent"};
  if(row.job_type==="video_comments"){
    const cursor=parseCursor(row.cursor);
    const video=await first(env,"SELECT published_at,language_code FROM cf_videos WHERE video_id=?",[cursor.videoId||""]);
    const t=Date.parse(video?.published_at||"");
    if(video?.language_code!=="ja"||!Number.isFinite(t)||t<Date.now()-5*365.25*86400000||t>Date.now()) return {ok:false,reason:"out_of_scope"};
  }
  const changed=await updateJob(env,id,{status:"queued",queued_at:new Date().toISOString(),available_at:new Date().toISOString(),
    attempt_count:0,started_at:null,finished_at:null,error_code:null,error_message:null},"failed");
  return {ok:changed,reason:changed?null:"race"};
}

export async function registerChannel(env, channel) {
  const now=new Date().toISOString();
  await upsertRows(env,"cf_channels",[{
    channel_id:channel.channel_id,display_name:channel.display_name||null,consent_status:"verified",
    verification_method:"admin_attested_permission",verified_at:now,updated_at:now
  }],"channel_id");
}
