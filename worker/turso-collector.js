import { all, first } from "./turso-db.js";
import { claimNextJob, createJobs, recordQueueEvent, recoverStaleJobs, updateJob, upsertRows } from "./turso-repository.js";

const YT_API = "https://www.googleapis.com/youtube/v3/";
const STATUS = { QUEUED:"queued", RUNNING:"running", PAUSED:"paused", FAILED:"failed", COMPLETED:"completed" };
const COLLECTION_YEARS = 5;
const MAX_PARALLEL_COMMENT_JOBS = 2;

function cutoffDate() {
  const date = new Date();
  date.setUTCFullYear(date.getUTCFullYear() - COLLECTION_YEARS);
  return date;
}
function inCollectionWindow(value) {
  const time = Date.parse(value || "");
  return Number.isFinite(time) && time >= cutoffDate().getTime() && time <= Date.now();
}
function parseCursor(value) {
  try { return JSON.parse(value || "{}"); } catch { throw new Error("invalid_job_cursor"); }
}
function extractHandle(customUrl) {
  const match = String(customUrl || "").trim().match(/@([A-Za-z0-9._-]+)/);
  return match ? match[1].toLowerCase() : null;
}
function japaneseVideo(snippet) {
  const explicit = snippet.defaultLanguage || snippet.defaultAudioLanguage;
  if (explicit) return explicit.toLowerCase().startsWith("ja") ? "ja" : null;
  const text = (snippet.title || "") + " " + (snippet.description || "");
  const kana = (text.match(/[\u3040-\u30ff]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  return kana >= 3 && kana / (kana + latin + 1) >= 0.12 ? "ja" : null;
}
function pacificDayStartUtc(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone:"America/Los_Angeles",year:"numeric",month:"2-digit",day:"2-digit",
    hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"
  }).formatToParts(now).map(part=>[part.type,part.value]));
  const localAsUtc = Date.UTC(Number(parts.year),Number(parts.month)-1,Number(parts.day),
    Number(parts.hour),Number(parts.minute),Number(parts.second));
  const offset = localAsUtc - Math.floor(now.getTime()/1000)*1000;
  return new Date(Date.UTC(Number(parts.year),Number(parts.month)-1,Number(parts.day))-offset).toISOString();
}

export async function youtubeRequest(env, resource, params = {}) {
  if (!env.YOUTUBE_API_KEY) throw new Error("missing_youtube_api_key");
  const url = new URL(resource, YT_API);
  for (const [key,value] of Object.entries({...params,key:env.YOUTUBE_API_KEY})) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key,String(value));
  }
  let lastError;
  for (let attempt=0;attempt<3;attempt++) {
    try {
      const response = await fetch(url,{signal:AbortSignal.timeout(12000)});
      let data;
      try { data=await response.json(); } catch { throw new Error("youtube_non_json_response"); }
      if (response.ok) return data;
      const reason=data.error?.errors?.[0]?.reason || "youtube_api_error";
      const error=new Error(reason); error.apiMessage=data.error?.message || "YouTube API error";
      if (["quotaExceeded","dailyLimitExceeded"].includes(reason) || ![429,500,502,503,504].includes(response.status)) throw error;
      lastError=error;
    } catch(error) {
      lastError=error;
      if (!["rateLimitExceeded","backendError","youtube_non_json_response"].includes(error.message) && !String(error.message).includes("fetch")) throw error;
    }
    if (attempt<2) await new Promise(resolve=>setTimeout(resolve,250*2**attempt));
  }
  throw lastError || new Error("youtube_api_error");
}

async function cacheAuthors(env, comments) {
  const ids=[...new Set(comments.map(row=>row.author_channel_id).filter(id=>/^UC[a-zA-Z0-9_-]{20,}$/.test(id||"")))].slice(0,50);
  if (!ids.length) return;
  const known=await all(env,`SELECT channel_id,handle,display_name,fetched_at FROM cf_authors WHERE channel_id IN (${ids.map(()=>"?").join(",")})`,ids);
  const knownMap=new Map(known.map(row=>[row.channel_id,row]));
  const missing=ids.filter(id=>{
    const author=knownMap.get(id);
    const age=Date.now()-Date.parse(author?.fetched_at||0);
    return !author || age>(author.handle?30:7)*86400000;
  });
  if (!missing.length) return;
  const details=await youtubeRequest(env,"channels",{part:"snippet",id:missing.join(","),maxResults:50});
  const now=new Date().toISOString();
  const byId=new Map((details.items||[]).map(channel=>[channel.id,channel]));
  const rows=missing.map(id=>{
    const old=knownMap.get(id), channel=byId.get(id);
    return {channel_id:id,handle:channel?extractHandle(channel.snippet?.customUrl):(old?.handle||null),
      display_name:channel?(channel.snippet?.title||null):(old?.display_name||null),fetched_at:now,updated_at:now};
  });
  await upsertRows(env,"cf_authors",rows,"channel_id");
}

async function processChannelVideos(env, job) {
  const state=parseCursor(job.cursor);
  let playlistId=state.playlistId,pageToken=state.pageToken;
  if (!playlistId) {
    const channel=await youtubeRequest(env,"channels",{part:"contentDetails",id:job.channel_id,maxResults:1});
    playlistId=channel.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
    if (!playlistId) {
      await updateJob(env,job.id,{status:STATUS.FAILED,error_code:"uploads_playlist_missing",
        error_message:"Uploads playlist not found",finished_at:new Date().toISOString()});
      return;
    }
  }
  const page=await youtubeRequest(env,"playlistItems",{part:"contentDetails",playlistId,maxResults:50,pageToken});
  const ids=(page.items||[]).map(item=>item.contentDetails?.videoId).filter(Boolean);
  if (ids.length) {
    const details=await youtubeRequest(env,"videos",{part:"snippet,statistics",id:ids.join(","),maxResults:50});
    const eligible=(details.items||[]).filter(video=>inCollectionWindow(video.snippet?.publishedAt)&&japaneseVideo(video.snippet||{})==="ja");
    const checkedAt=new Date().toISOString();
    const commentEligible=eligible.filter(video=>String(video.statistics?.commentCount??"")!=="0");
    const rows=eligible.map(video=>({
      video_id:video.id,channel_id:job.channel_id,title:video.snippet.title||"",
      published_at:video.snippet.publishedAt,language_code:"ja",
      language_source:(video.snippet.defaultLanguage||video.snippet.defaultAudioLanguage)?"youtube_metadata":"title_description_heuristic",
      language_checked_at:checkedAt,
      comments_checked_at:String(video.statistics?.commentCount??"")==="0"?checkedAt:null
    }));
    await upsertRows(env,"cf_videos",rows,"video_id");
    if (commentEligible.length) {
      const jobs=commentEligible.map(video=>({channel_id:job.channel_id,status:STATUS.QUEUED,
        job_type:"video_comments",cursor:JSON.stringify({videoId:video.id,pageToken:null}),items_processed:0}));
      await createJobs(env,jobs);
      await recordQueueEvent(env,"enqueued",jobs.length,"video-discovery");
    }
  }
  const next=page.nextPageToken||null,now=new Date().toISOString();
  if (next) await updateJob(env,job.id,{status:STATUS.QUEUED,queued_at:now,available_at:now,
    cursor:JSON.stringify({playlistId,pageToken:next}),items_processed:Number(job.items_processed||0)+ids.length,
    error_code:null,error_message:null});
  else await updateJob(env,job.id,{status:STATUS.COMPLETED,
    cursor:JSON.stringify({playlistId,pageToken:null}),items_processed:Number(job.items_processed||0)+ids.length,
    finished_at:now});
}

async function processVideoComments(env, job) {
  const state=parseCursor(job.cursor),videoId=state.videoId;
  if (!videoId) throw new Error("missing_video_id");
  const video=await first(env,"SELECT video_id,published_at,language_code,channel_id FROM cf_videos WHERE video_id=?",[videoId]);
  if (!video || video.language_code!=="ja" || !inCollectionWindow(video.published_at)) {
    await updateJob(env,job.id,{status:STATUS.PAUSED,error_code:"video_out_of_scope",
      error_message:"Video is outside the five-year Japanese-language collection scope",finished_at:new Date().toISOString()});
    return;
  }
  if (state.refresh && !Object.prototype.hasOwnProperty.call(state,"stopBefore") && !state.pageToken) {
    const latest=await first(env,"SELECT published_at FROM cf_comments WHERE video_id=? AND published_at IS NOT NULL ORDER BY published_at DESC LIMIT 1",[videoId]);
    state.stopBefore=latest?.published_at||null;
  }
  let page;
  try {
    page=await youtubeRequest(env,"commentThreads",{part:"snippet,replies",videoId,maxResults:100,order:"time",pageToken:state.pageToken});
  } catch(error) {
    if (["commentsDisabled","videoNotFound"].includes(error.message)) {
      await updateJob(env,job.id,{status:STATUS.PAUSED,error_code:error.message,
        error_message:"Comments are unavailable for this video",finished_at:new Date().toISOString()});
      return;
    }
    throw error;
  }
  const rows=[];let reachedKnownBoundary=false;
  for (const thread of page.items||[]) {
    const top=thread.snippet?.topLevelComment;
    if (top) {
      const snippet=top.snippet||{};
      rows.push({comment_id:top.id,video_id:videoId,author_channel_id:snippet.authorChannelId?.value||null,
        author_display_name:snippet.authorDisplayName||null,comment_text:snippet.textOriginal||snippet.textDisplay||"",
        published_at:snippet.publishedAt||null,updated_at:snippet.updatedAt||null,source:"youtube_data_api"});
      if (state.refresh&&state.stopBefore&&snippet.publishedAt&&Date.parse(snippet.publishedAt)<=Date.parse(state.stopBefore)) reachedKnownBoundary=true;
    }
    for (const reply of thread.replies?.comments||[]) {
      const snippet=reply.snippet||{};
      rows.push({comment_id:reply.id,video_id:videoId,author_channel_id:snippet.authorChannelId?.value||null,
        author_display_name:snippet.authorDisplayName||null,comment_text:snippet.textOriginal||snippet.textDisplay||"",
        published_at:snippet.publishedAt||null,updated_at:snippet.updatedAt||null,source:"youtube_data_api"});
    }
  }
  try { await cacheAuthors(env,rows); }
  catch(error) { console.error("author handle cache failed",JSON.stringify({videoId,message:error.message})); }
  await upsertRows(env,"cf_comments",rows,"comment_id");
  const next=reachedKnownBoundary?null:(page.nextPageToken||null);
  await executeVideoCursor(env,videoId,next);
  const now=new Date().toISOString(),processed=Number(job.items_processed||0)+rows.length;
  const nextCursor={videoId,pageToken:next,...(state.refresh?{refresh:true,stopBefore:state.stopBefore}:{})};
  if (next) await updateJob(env,job.id,{status:STATUS.QUEUED,queued_at:now,available_at:now,
    cursor:JSON.stringify(nextCursor),items_processed:processed,error_code:null,error_message:null});
  else await updateJob(env,job.id,{status:STATUS.COMPLETED,cursor:JSON.stringify(nextCursor),
    items_processed:processed,finished_at:now,error_code:null,error_message:null});
}

async function executeVideoCursor(env,videoId,nextPageToken) {
  const now=new Date().toISOString();
  await (await import("./turso-db.js")).execute(env,
    "UPDATE cf_videos SET comments_checked_at=?,next_page_token=? WHERE video_id=?",
    [now,nextPageToken,videoId]);
}

export async function refreshAuthorBatch(env) {
  const cutoff7=new Date(Date.now()-7*86400000).toISOString();
  const cutoff30=new Date(Date.now()-30*86400000).toISOString();
  const authors=await all(env,`SELECT channel_id,handle,display_name,fetched_at FROM cf_authors
    WHERE (handle IS NULL AND fetched_at<?) OR fetched_at<? ORDER BY fetched_at ASC LIMIT 50`,[cutoff7,cutoff30]);
  if (!authors.length) return {checked:0,updated:0};
  const ids=authors.map(author=>author.channel_id);
  const details=await youtubeRequest(env,"channels",{part:"snippet",id:ids.join(","),maxResults:50});
  const byId=new Map((details.items||[]).map(channel=>[channel.id,channel]));
  const oldMap=new Map(authors.map(author=>[author.channel_id,author]));
  const now=new Date().toISOString();
  const rows=ids.map(id=>{
    const channel=byId.get(id),old=oldMap.get(id)||{};
    return {channel_id:id,handle:channel?extractHandle(channel.snippet?.customUrl):(old.handle||null),
      display_name:channel?(channel.snippet?.title||null):(old.display_name||null),fetched_at:now,updated_at:now};
  });
  await upsertRows(env,"cf_authors",rows,"channel_id");
  return {checked:ids.length,updated:rows.length,unavailable:ids.length-rows.length};
}

export async function scheduleCommentRefreshes(env) {
  const cutoff=new Date(Date.now()-86400000).toISOString();
  const active=await all(env,"SELECT cursor FROM cf_scan_jobs WHERE status IN ('queued','running') AND job_type='video_comments' LIMIT 1000");
  const activeIds=new Set(active.map(job=>parseCursor(job.cursor).videoId).filter(Boolean));
  const pending=await first(env,"SELECT COUNT(*) AS n FROM cf_scan_jobs WHERE status='queued'");
  if (Number(pending?.n||0)>=100) return {queued:0,reason:"queue_backlog"};
  const candidates=await all(env,`SELECT v.video_id,v.channel_id,v.comments_checked_at
    FROM cf_videos v JOIN cf_channels ch ON ch.channel_id=v.channel_id
    WHERE ch.consent_status='verified' AND v.published_at>=? AND v.comments_checked_at<?
      AND v.next_page_token IS NULL ORDER BY v.comments_checked_at ASC LIMIT 100`,
    [cutoffDate().toISOString(),cutoff]);
  const now=new Date().toISOString();
  const jobs=candidates.filter(video=>!activeIds.has(video.video_id)).slice(0,MAX_PARALLEL_COMMENT_JOBS)
    .map(video=>({channel_id:video.channel_id,status:STATUS.QUEUED,job_type:"video_comments",
      cursor:JSON.stringify({videoId:video.video_id,pageToken:null,refresh:true}),items_processed:0,
      queued_at:now,available_at:now,attempt_count:0}));
  if (jobs.length) {
    await createJobs(env,jobs);
    await recordQueueEvent(env,"enqueued",jobs.length,"scheduled-refresh");
  }
  return {queued:jobs.length,checkedCandidates:candidates.length};
}

export async function quotaBlocked(env) {
  const row=await first(env,`SELECT id FROM cf_scan_jobs
    WHERE status='paused' AND error_code IN ('quotaExceeded','dailyLimitExceeded')
      AND started_at>=? LIMIT 1`,[pacificDayStartUtc()]);
  return !!row;
}

export async function resumeQuotaJobsAfterReset(env) {
  const cutoff=pacificDayStartUtc();
  const rows=await all(env,`SELECT id FROM cf_scan_jobs
    WHERE status='paused' AND error_code IN ('quotaExceeded','dailyLimitExceeded')
      AND (started_at<? OR started_at IS NULL)`,[cutoff]);
  let resumed=0;
  for (const row of rows) {
    const changed=await updateJob(env,row.id,{status:STATUS.QUEUED,queued_at:new Date().toISOString(),
      available_at:new Date().toISOString(),started_at:null,finished_at:null,error_code:null,error_message:null},"paused");
    if (changed) resumed++;
  }
  return resumed;
}

export async function processOne(env,{preferChannel=false,runRecovery=true,skipQuotaCheck=false}={}) {
  const started=Date.now();
  if (!env.TURSO_DATABASE_URL||!env.TURSO_AUTH_TOKEN||!env.YOUTUBE_API_KEY) return {ok:false,error:"missing_secrets"};
  const recovered=runRecovery?await recoverStaleJobs(env):0;
  if (!skipQuotaCheck&&await quotaBlocked(env)) return {ok:true,processed:false,quotaBlocked:true,recovered};
  const job=await claimNextJob(env,preferChannel);
  if (!job) return {ok:true,processed:false,recovered};
  try {
    const channel=await first(env,"SELECT consent_status FROM cf_channels WHERE channel_id=?",[job.channel_id]);
    if (channel?.consent_status!=="verified") {
      await updateJob(env,job.id,{status:STATUS.PAUSED,error_code:"channel_consent_revoked",
        error_message:"Channel permission is no longer verified; collection was paused.",finished_at:new Date().toISOString()});
      await recordQueueEvent(env,"paused",1,"consent-check");
      return {ok:true,processed:true,paused:true,jobId:job.id,jobType:job.job_type,recovered,durationMs:Date.now()-started};
    }
    if (job.job_type==="channel_videos") await processChannelVideos(env,job);
    else if (job.job_type==="video_comments") await processVideoComments(env,job);
    else await updateJob(env,job.id,{status:STATUS.PAUSED,error_code:"unsupported_job_type",
      error_message:"Unsupported job type",finished_at:new Date().toISOString()});
    const durationMs=Date.now()-started;
    await recordQueueEvent(env,"processed",1,"worker");
    return {ok:true,processed:true,jobId:job.id,jobType:job.job_type,recovered,durationMs};
  } catch(error) {
    const quota=["quotaExceeded","dailyLimitExceeded"].includes(error.message);
    const attempts=Number(job.attempt_count||0)+1;
    const permanent=["playlistNotFound","channelNotFound","channelClosed","channelSuspended"].includes(error.message);
    const retry=!quota&&!permanent&&attempts<=3;
    const delay=[60000,300000,900000][Math.min(attempts-1,2)];
    const now=new Date().toISOString();
    await updateJob(env,job.id,{
      status:quota?STATUS.PAUSED:(retry?STATUS.QUEUED:STATUS.FAILED),
      queued_at:now,available_at:retry?new Date(Date.now()+delay).toISOString():now,
      attempt_count:quota?Number(job.attempt_count||0):attempts,
      error_code:String(error.message||"collection_error").slice(0,120),
      error_message:(retry?"自動再試行 "+attempts+"/3（待機列の最後へ移動）: ":"")+String(error.apiMessage||error.message||"Collection failed").slice(0,450),
      finished_at:retry||quota?null:now
    });
    await recordQueueEvent(env,quota?"paused":"failed",1,"worker");
    throw error;
  }
}
