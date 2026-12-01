const ALLOWED_ORIGIN="https://karaage-chikin.github.io";
const APP_VERSION="0.8.0";
const MAX_PARALLEL_COMMENT_JOBS=5;
const JOB_STATUS={QUEUED:"queued",RUNNING:"running",PAUSED:"paused",FAILED:"failed",COMPLETED:"completed"};
const COLLECTION_YEARS=5;const RATE_BUCKETS=new Map();const REGISTERED_CACHE={at:0,ids:new Set()};const DASHBOARD_CACHE={at:0,value:null};
function cutoffDate(){const d=new Date();d.setUTCFullYear(d.getUTCFullYear()-COLLECTION_YEARS);return d;}
function inCollectionWindow(v){const t=Date.parse(v||"");return Number.isFinite(t)&&t>=cutoffDate().getTime()&&t<=Date.now();}
function rateAllowed(req,key,max,windowMs=60000){const now=Date.now(),id=(req.headers.get("CF-Connecting-IP")||"unknown")+":"+key;let b=RATE_BUCKETS.get(id);if(!b||now-b.start>=windowMs)b={start:now,count:0};b.count++;RATE_BUCKETS.set(id,b);if(RATE_BUCKETS.size>5000)for(const[k,v]of RATE_BUCKETS)if(now-v.start>windowMs*2)RATE_BUCKETS.delete(k);return b.count<=max;}
function constantTimeEqual(a,b){const x=new TextEncoder().encode(String(a||"")),y=new TextEncoder().encode(String(b||""));let d=x.length^y.length;for(let i=0;i<Math.max(x.length,y.length);i++)d|=(x[i]||0)^(y[i]||0);return d===0;}
function authorized(req,env){return !!env.ADMIN_API_TOKEN&&constantTimeEqual(req.headers.get("authorization"),"Bearer "+env.ADMIN_API_TOKEN);}
function safeError(err){return ["quotaExceeded","dailyLimitExceeded"].includes(err?.message)?"YouTube APIの利用上限に達しました。時間をおいて再試行してください。":"サーバー側で処理に失敗しました。ログを確認してください。"}
const YT="https://www.googleapis.com/youtube/v3/";
function json(d,s=200,o=ALLOWED_ORIGIN){return new Response(JSON.stringify(d),{status:s,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store","access-control-allow-origin":o,"access-control-allow-methods":"GET, POST, OPTIONS","access-control-allow-headers":"content-type, authorization","vary":"Origin"}})}
function count(r){const m=(r.headers.get("content-range")||"").match(/\/(\d+|\*)$/);return !m||m[1]==="*"?null:Number(m[1]);}
function h(e,x={}){return{apikey:e.SUPABASE_SERVICE_ROLE_KEY,authorization:"Bearer "+e.SUPABASE_SERVICE_ROLE_KEY,accept:"application/json",...x}}
function db(e,p,x={}){const extra={...(x.headers||{}),...(x.prefer?{Prefer:x.prefer}:{}),...(x.range?{Range:x.range}:{})};return fetch(new URL("/rest/v1/"+p,new URL(e.SUPABASE_URL)),{method:x.method||"GET",headers:h(e,extra),body:x.body,signal:x.signal||AbortSignal.timeout(12000)})}
function valid(id){return /^UC[a-zA-Z0-9_-]{20,}$/.test(id||"")}
async function yt(e,resource,params={}){const u=new URL(resource,YT);for(const[k,v]of Object.entries({...params,key:e.YOUTUBE_API_KEY}))if(v!==undefined&&v!==null&&v!=="")u.searchParams.set(k,String(v));let last;for(let n=0;n<3;n++){try{const r=await fetch(u,{signal:AbortSignal.timeout(12000)});let d;try{d=await r.json()}catch{throw new Error("youtube_non_json_response")}if(r.ok)return d;const reason=d.error?.errors?.[0]?.reason||"youtube_api_error";const err=new Error(reason);err.apiMessage=d.error?.message||"YouTube API error";if(["quotaExceeded","dailyLimitExceeded"].includes(reason)||![429,500,502,503,504].includes(r.status))throw err;last=err;}catch(err){last=err;if(!["rateLimitExceeded","backendError","youtube_non_json_response"].includes(err.message)&&!String(err.message).includes("fetch"))throw err;}if(n<2)await new Promise(r=>setTimeout(r,250*2**n));}throw last||new Error("youtube_api_error")}
async function patchJob(e,id,body){const r=await fetch(new URL("/rest/v1/cf_scan_jobs?id=eq."+encodeURIComponent(id),e.SUPABASE_URL),{method:"PATCH",headers:h(e,{"content-type":"application/json",prefer:"return=minimal"}),body:JSON.stringify(body),signal:AbortSignal.timeout(12000)});if(!r.ok)throw Error("job update failed: "+r.status+" "+(await r.text()).slice(0,300))}
async function recordQueueEvent(e,eventType,count=1,source="queue"){try{const r=await db(e,"rpc/cf_queue_log_event",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({p_event_type:eventType,p_source:source,p_count:count})});if(!r.ok)throw Error("queue event log failed: "+r.status+" "+(await r.text()).slice(0,200));}catch(err){console.error("queue analytics event could not be saved",JSON.stringify({eventType,count,source,message:err?.message||String(err)}));}}
async function sendQueueWakeups(e,count,label="job"){if(!count)return;if(!e.JOBS_QUEUE){console.warn("Queue binding unavailable; Cron fallback will process jobs",JSON.stringify({count,label}));return;}try{const batchSize=100;for(let i=0;i<count;i+=batchSize){const n=Math.min(batchSize,count-i);const messages=Array.from({length:n},()=>({body:{kind:"wake",source:label}}));await e.JOBS_QUEUE.sendBatch(messages);await recordQueueEvent(e,"enqueued",n,label);}console.log("queue wakeups sent",JSON.stringify({count,label}));}catch(err){console.error("queue wakeup send failed; Supabase jobs remain durable and Cron fallback is active",JSON.stringify({count,label,message:err?.message||String(err)}));}}
async function createJob(e,body){const r=await fetch(new URL("/rest/v1/cf_scan_jobs",e.SUPABASE_URL),{method:"POST",headers:h(e,{"content-type":"application/json",prefer:"return=minimal"}),body:JSON.stringify(body),signal:AbortSignal.timeout(12000)});if(!r.ok)throw Error("job insert failed: "+r.status+" "+(await r.text()).slice(0,300));await sendQueueWakeups(e,1,"createJob");}
async function upsert(e,table,rows,conflict){if(!rows.length)return;const r=await fetch(new URL("/rest/v1/"+table+"?on_conflict="+conflict,e.SUPABASE_URL),{method:"POST",headers:h(e,{"content-type":"application/json",prefer:"resolution=merge-duplicates,return=minimal"}),body:JSON.stringify(rows),signal:AbortSignal.timeout(12000)});if(!r.ok)throw Error(table+" upsert failed: "+r.status+" "+(await r.text()).slice(0,300))}
function japaneseVideo(snippet){const explicit=snippet.defaultLanguage||snippet.defaultAudioLanguage;if(explicit)return explicit.toLowerCase().startsWith("ja")?"ja":null;const s=(snippet.title||"")+" "+(snippet.description||"");const kana=(s.match(/[\u3040-\u30ff]/g)||[]).length;const latin=(s.match(/[A-Za-z]/g)||[]).length;return kana>=3&&kana/(kana+latin+1)>=0.12?"ja":null}
async function processChannelVideos(e,job){let state={};try{state=job.cursor?JSON.parse(job.cursor):{}}catch{console.error("invalid channel job cursor",job.id);throw new Error("invalid_job_cursor")};let playlist=state.playlistId,pageToken=state.pageToken;
 if(!playlist){const c=await yt(e,"channels",{part:"contentDetails",id:job.channel_id,maxResults:1});playlist=c.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;if(!playlist){await patchJob(e,job.id,{status:JOB_STATUS.FAILED,error_code:"uploads_playlist_missing",error_message:"Uploads playlist not found",finished_at:new Date().toISOString()});return} }
 const page=await yt(e,"playlistItems",{part:"contentDetails",playlistId:playlist,maxResults:50,pageToken});
 const ids=(page.items||[]).map(x=>x.contentDetails?.videoId).filter(Boolean);
 if(ids.length){const details=await yt(e,"videos",{part:"snippet,statistics",id:ids.join(","),maxResults:50});const eligible=(details.items||[]).filter(v=>inCollectionWindow(v.snippet?.publishedAt)&&japaneseVideo(v.snippet||{})==="ja");
  const checkedAt=new Date().toISOString();const commentEligible=eligible.filter(v=>String(v.statistics?.commentCount??"")!=="0");
  const rows=eligible.map(v=>({video_id:v.id,channel_id:job.channel_id,title:v.snippet.title||"",published_at:v.snippet.publishedAt,language_code:"ja",language_source:(v.snippet.defaultLanguage||v.snippet.defaultAudioLanguage)?"youtube_metadata":"title_description_heuristic",language_checked_at:checkedAt,...(String(v.statistics?.commentCount??"")==="0"?{comments_checked_at:checkedAt}: {})}));
  await upsert(e,"cf_videos",rows,"video_id");
  if(commentEligible.length){const jobs=commentEligible.map(v=>({channel_id:job.channel_id,status:JOB_STATUS.QUEUED,job_type:"video_comments",cursor:JSON.stringify({videoId:v.id,pageToken:null}),items_processed:0}));const jr=await fetch(new URL("/rest/v1/cf_scan_jobs",e.SUPABASE_URL),{method:"POST",headers:h(e,{"content-type":"application/json",prefer:"return=minimal"}),body:JSON.stringify(jobs)});if(!jr.ok)throw Error("bulk job insert failed: "+jr.status+" "+(await jr.text()).slice(0,300));await sendQueueWakeups(e,jobs.length,"video-discovery");}
 }
 const next=page.nextPageToken||null;
 if(next)await patchJob(e,job.id,{status:"queued",cursor:JSON.stringify({playlistId:playlist,pageToken:next}),items_processed:(job.items_processed||0)+ids.length,error_code:null,error_message:null});
 else await patchJob(e,job.id,{status:JOB_STATUS.COMPLETED,cursor:JSON.stringify({playlistId:playlist,pageToken:null}),items_processed:(job.items_processed||0)+ids.length,finished_at:new Date().toISOString()});
}
function extractHandle(customUrl){const raw=String(customUrl||"").trim();const m=raw.match(/@([A-Za-z0-9._-]+)/);return m?m[1].toLowerCase():null}
async function cacheAuthors(e,comments){
 const ids=[...new Set(comments.map(x=>x.author_channel_id).filter(id=>/^UC[a-zA-Z0-9_-]{20,}$/.test(id||"")))];
 const batches=[];for(let i=0;i<ids.length;i+=50)batches.push(ids.slice(i,i+50));
 await Promise.all(batches.map(async batch=>{
  const known=await db(e,"cf_authors?select=channel_id,handle,display_name,fetched_at&channel_id=in.("+batch.map(encodeURIComponent).join(",")+")");
  if(!known.ok)throw Error("author_cache_lookup_failed:"+known.status);
  const knownRows=await known.json();const knownMap=new Map(knownRows.map(x=>[x.channel_id,x]));
  const missing=batch.filter(id=>{const a=knownMap.get(id);const age=Date.now()-Date.parse(a?.fetched_at||0);return !a||age>(a.handle?30:7)*86400000});
  if(!missing.length)return;
  const details=await yt(e,"channels",{part:"snippet",id:missing.join(","),maxResults:50});
  const now=new Date().toISOString();
  const byId=new Map((details.items||[]).map(ch=>[ch.id,ch]));
  const rows=missing.map(id=>{const old=knownMap.get(id),ch=byId.get(id);return{channel_id:id,handle:ch?extractHandle(ch.snippet?.customUrl):(old?.handle||null),display_name:ch?(ch.snippet?.title||null):(old?.display_name||null),fetched_at:now,updated_at:now}});
  await upsert(e,"cf_authors",rows,"channel_id");
 }));
}
async function refreshAuthorBatch(e){
 const c7=new Date(Date.now()-7*86400000).toISOString(),c30=new Date(Date.now()-30*86400000).toISOString();
 const r=await db(e,"cf_authors?select=channel_id,handle,display_name,fetched_at&or=(and(handle.is.null,fetched_at.lt."+encodeURIComponent(c7)+"),fetched_at.lt."+encodeURIComponent(c30)+")&order=fetched_at.asc&limit=50");
 if(!r.ok)throw Error("author_refresh_queue_failed:"+r.status);
 const authors=await r.json();if(!authors.length)return{checked:0,updated:0};
 const ids=authors.map(x=>x.channel_id);const now=new Date().toISOString();
 const details=await yt(e,"channels",{part:"snippet",id:ids.join(","),maxResults:50});
 const byId=new Map((details.items||[]).map(ch=>[ch.id,ch]));
 const oldMap=new Map(authors.map(a=>[a.channel_id,a]));const rows=ids.map(id=>{const ch=byId.get(id),old=oldMap.get(id)||{};return{channel_id:id,handle:ch?extractHandle(ch.snippet?.customUrl):(old.handle||null),display_name:ch?(ch.snippet?.title||null):(old.display_name||null),fetched_at:now,updated_at:now}});
 await upsert(e,"cf_authors",rows,"channel_id");
 return{checked:ids.length,updated:rows.length,unavailable:ids.length-rows.length};
}
async function processVideoComments(e,job){let state={};try{state=JSON.parse(job.cursor||"{}")}catch{console.error("invalid comment job cursor",job.id);throw new Error("invalid_job_cursor")}const videoId=state.videoId;if(!videoId)throw Error("missing_video_id");
 const v=await db(e,"cf_videos?select=video_id,published_at,language_code,channel_id&video_id=eq."+encodeURIComponent(videoId)+"&limit=1");if(!v.ok)throw Error("video_lookup_failed");const videos=await v.json();if(!videos.length||videos[0].language_code!=="ja"||!inCollectionWindow(videos[0].published_at)){await patchJob(e,job.id,{status:JOB_STATUS.PAUSED,error_code:"video_out_of_scope",error_message:"Video is outside the five-year Japanese-language collection scope",finished_at:new Date().toISOString()});return}
 if(state.refresh&&!Object.prototype.hasOwnProperty.call(state,"stopBefore")&&!state.pageToken){const latest=await db(e,"cf_comments?select=published_at&video_id=eq."+encodeURIComponent(videoId)+"&published_at=not.is.null&order=published_at.desc&limit=1");if(!latest.ok)throw Error("latest_comment_lookup_failed");const known=await latest.json();state.stopBefore=known[0]?.published_at||null;}
 const params={part:"snippet,replies",videoId,maxResults:100,order:"time",pageToken:state.pageToken};let page;
 try{page=await yt(e,"commentThreads",params)}catch(err){if(err.message==="commentsDisabled"||err.message==="videoNotFound"){await patchJob(e,job.id,{status:"paused",error_code:err.message,error_message:"Comments are unavailable for this video",finished_at:new Date().toISOString()});return}throw err}
 const rows=[];let reachedKnownBoundary=false;for(const thread of page.items||[]){const top=thread.snippet?.topLevelComment;if(top){const s=top.snippet||{};rows.push({comment_id:top.id,video_id:videoId,author_channel_id:s.authorChannelId?.value||null,author_display_name:s.authorDisplayName||null,comment_text:s.textOriginal||s.textDisplay||"",published_at:s.publishedAt||null,updated_at:s.updatedAt||null,source:"youtube_data_api"});if(state.refresh&&state.stopBefore&&s.publishedAt&&Date.parse(s.publishedAt)<=Date.parse(state.stopBefore))reachedKnownBoundary=true;}
  for(const reply of thread.replies?.comments||[]){const s=reply.snippet||{};rows.push({comment_id:reply.id,video_id:videoId,author_channel_id:s.authorChannelId?.value||null,author_display_name:s.authorDisplayName||null,comment_text:s.textOriginal||s.textDisplay||"",published_at:s.publishedAt||null,updated_at:s.updatedAt||null,source:"youtube_data_api"});}
 }
 const authorTask=cacheAuthors(e,rows).catch(authorErr=>{console.error("author handle cache failed",JSON.stringify({videoId,message:authorErr.message}));});await Promise.all([authorTask,upsert(e,"cf_comments",rows,"comment_id")]);const next=reachedKnownBoundary?null:(page.nextPageToken||null);
 const videoPatch=await fetch(new URL("/rest/v1/cf_videos?video_id=eq."+encodeURIComponent(videoId),e.SUPABASE_URL),{method:"PATCH",headers:h(e,{"content-type":"application/json",prefer:"return=minimal"}),body:JSON.stringify({comments_checked_at:new Date().toISOString(),next_page_token:next}),signal:AbortSignal.timeout(12000)});if(!videoPatch.ok)throw Error("video cursor update failed");
 if(next)await patchJob(e,job.id,{status:"queued",cursor:JSON.stringify({videoId,pageToken:next,...(state.refresh?{refresh:true,stopBefore:state.stopBefore}: {})}),items_processed:(job.items_processed||0)+rows.length,error_code:null,error_message:null});
 else await patchJob(e,job.id,{status:"completed",cursor:JSON.stringify({videoId,pageToken:null,...(state.refresh?{refresh:true,stopBefore:state.stopBefore}: {})}),items_processed:(job.items_processed||0)+rows.length,finished_at:new Date().toISOString(),error_code:null,error_message:null});
}
async function scheduleCommentRefreshes(e){
 const cutoff=new Date(Date.now()-24*60*60*1000).toISOString();
 const active=await db(e,"cf_scan_jobs?select=cursor&status=in.(queued,running)&job_type=eq.video_comments&limit=1000");if(!active.ok)throw Error("refresh_active_jobs_lookup_failed");
 const activeIds=new Set();for(const j of await active.json()){try{const c=JSON.parse(j.cursor||"{}");if(c.videoId)activeIds.add(c.videoId)}catch{}}
 const pending=await db(e,"cf_scan_jobs?select=id&status=eq.queued",{prefer:"count=exact",range:"0-0"});if(!pending.ok)throw Error("refresh_queue_size_lookup_failed");if((count(pending)??0)>=100)return{queued:0,reason:"queue_backlog"};
 const candidates=await db(e,"cf_videos?select=video_id,channel_id,comments_checked_at,cf_channels!inner(consent_status)&cf_channels.consent_status=eq.verified&published_at=gte."+encodeURIComponent(cutoffDate().toISOString())+"&comments_checked_at=lt."+encodeURIComponent(cutoff)+"&next_page_token=is.null&order=comments_checked_at.asc&limit=100");if(!candidates.ok)throw Error("refresh_candidate_lookup_failed");
 const rows=(await candidates.json()).filter(v=>!activeIds.has(v.video_id)).slice(0,MAX_PARALLEL_COMMENT_JOBS).map(v=>({channel_id:v.channel_id,status:JOB_STATUS.QUEUED,job_type:"video_comments",cursor:JSON.stringify({videoId:v.video_id,pageToken:null,refresh:true}),items_processed:0}));
 if(rows.length){const r=await fetch(new URL("/rest/v1/cf_scan_jobs",e.SUPABASE_URL),{method:"POST",headers:h(e,{"content-type":"application/json",prefer:"return=minimal"}),body:JSON.stringify(rows),signal:AbortSignal.timeout(12000)});if(!r.ok)throw Error("refresh jobs insert failed:"+r.status+" "+(await r.text()).slice(0,200));await sendQueueWakeups(e,rows.length,"scheduled-refresh");}
 return{queued:rows.length,checkedCandidates:candidates.headers.get("content-range")||null};
}
async function recoverStaleJobs(e){const cutoff=new Date(Date.now()-30*60*1000).toISOString();const r=await fetch(new URL("/rest/v1/cf_scan_jobs?status=eq.running&or=(started_at.lt."+encodeURIComponent(cutoff)+",started_at.is.null)",e.SUPABASE_URL),{method:"PATCH",headers:h(e,{"content-type":"application/json",prefer:"return=representation"}),body:JSON.stringify({status:JOB_STATUS.QUEUED,started_at:null,finished_at:null,error_code:"stale_job_requeued",error_message:"Worker execution expired; safely returned to queue. The saved cursor was preserved."}),signal:AbortSignal.timeout(12000)});if(!r.ok)throw Error("stale job recovery failed: "+r.status);const rows=await r.json();return rows.length}
async function processOne(e,preferChannel=false,runRecovery=true){
 const jobStartedAt=Date.now();
 if(!e.SUPABASE_URL||!e.SUPABASE_SERVICE_ROLE_KEY||!e.YOUTUBE_API_KEY)return{ok:false,error:"missing_secrets"};
 const recovered=runRecovery?await recoverStaleJobs(e):0;
 let job=null;
 // Claim with compare-and-set; retry selection when another concurrent worker wins.
 for(let attempt=0;attempt<8&&!job;attempt++){
  let r,jobs=[];
  if(preferChannel){
   r=await db(e,"cf_scan_jobs?select=id,channel_id,status,job_type,cursor,items_processed&status=eq.queued&job_type=eq.channel_videos&order=created_at.asc&limit=1");
   if(!r.ok)throw Error("channel queue read failed");
   jobs=await r.json();
  }
  if(!jobs.length){
   r=await db(e,"cf_scan_jobs?select=id,channel_id,status,job_type,cursor,items_processed&status=eq.queued&job_type=eq.video_comments&order=created_at.asc&limit=1");
   if(!r.ok)throw Error("comment queue read failed");
   jobs=await r.json();
  }
  if(!jobs.length&&!preferChannel){
   r=await db(e,"cf_scan_jobs?select=id,channel_id,status,job_type,cursor,items_processed&status=eq.queued&job_type=eq.channel_videos&order=created_at.asc&limit=1");
   if(!r.ok)throw Error("channel queue read failed");
   jobs=await r.json();
  }
  if(!jobs.length)return{ok:true,processed:false,recovered,durationMs:Date.now()-jobStartedAt};
  const candidate=jobs[0];
  const claim=await fetch(new URL("/rest/v1/cf_scan_jobs?id=eq."+candidate.id+"&status=eq.queued",e.SUPABASE_URL),{
   method:"PATCH",headers:h(e,{"content-type":"application/json",prefer:"return=representation"}),
   body:JSON.stringify({status:JOB_STATUS.RUNNING,started_at:new Date().toISOString(),error_code:null,error_message:null}),
   signal:AbortSignal.timeout(12000)
  });
  if(!claim.ok)throw Error("job claim failed");
  const claimed=await claim.json();
  if(claimed.length)job=candidate;
 }
 if(!job)return{ok:true,processed:false,raceLost:true,recovered,durationMs:Date.now()-jobStartedAt};
 try{
  // Re-check consent immediately before any YouTube collection work.
  const consent=await db(e,"cf_channels?select=consent_status&channel_id=eq."+encodeURIComponent(job.channel_id)+"&limit=1");
  if(!consent.ok)throw Error("channel_consent_lookup_failed:"+consent.status);
  const consentRows=await consent.json();
  if(!consentRows.length||consentRows[0].consent_status!=="verified"){
   await patchJob(e,job.id,{status:JOB_STATUS.PAUSED,error_code:"channel_consent_revoked",error_message:"Channel permission is no longer verified; collection was paused.",finished_at:new Date().toISOString()});
   const durationMs=Date.now()-jobStartedAt;console.log("job completed",JSON.stringify({jobId:job.id,jobType:job.job_type,status:"paused",durationMs}));
   return{ok:true,processed:true,paused:true,jobId:job.id,jobType:job.job_type,recovered,durationMs};
  }
  if(job.job_type==="channel_videos")await processChannelVideos(e,job);
  else if(job.job_type==="video_comments")await processVideoComments(e,job);
  else await patchJob(e,job.id,{status:JOB_STATUS.PAUSED,error_code:"unsupported_job_type",error_message:"Unsupported job type",finished_at:new Date().toISOString()});
  const durationMs=Date.now()-jobStartedAt;console.log("job completed",JSON.stringify({jobId:job.id,jobType:job.job_type,status:"processed",durationMs}));
  return{ok:true,processed:true,jobId:job.id,jobType:job.job_type,recovered,durationMs};
 }catch(err){
  console.error("collection job failed",JSON.stringify({jobId:job.id,jobType:job.job_type,durationMs:Date.now()-jobStartedAt,message:err.message,stack:err.stack}));
  const quota=["quotaExceeded","dailyLimitExceeded"].includes(err.message);
  await patchJob(e,job.id,{status:quota?JOB_STATUS.PAUSED:JOB_STATUS.FAILED,error_code:String(err.message||"collection_error").slice(0,120),error_message:String(err.apiMessage||err.message||"Collection failed").slice(0,500),finished_at:new Date().toISOString()});
  throw err;
 }
}
async function handle(request,env){const origin=request.headers.get("Origin");if(origin&&origin!==ALLOWED_ORIGIN)return new Response("Forbidden",{status:403});const cors=ALLOWED_ORIGIN,u=new URL(request.url);if(request.method==="OPTIONS")return new Response(null,{status:204,headers:{"access-control-allow-origin":cors,"access-control-allow-methods":"GET, POST, OPTIONS","access-control-allow-headers":"content-type, authorization","access-control-max-age":"86400","vary":"Origin"}});
 if((u.pathname==="/"||u.pathname==="/health")&&request.method==="GET")return json({service:"Comment Finder API",status:"online",version:APP_VERSION},200,cors);
 if(u.pathname==="/api/status"&&request.method==="GET")return json({service:"Comment Finder API",status:"online",version:APP_VERSION,collection:"scheduled incremental collection enabled"},200,cors);
 if(u.pathname==="/api/connection-test"&&request.method==="GET"){try{const r=await db(env,"cf_channels?select=channel_id&limit=1");if(!r.ok)return json({ok:false,supabase:"error",httpStatus:r.status},502,cors);await r.body?.cancel();return json({ok:true,worker:"online",supabase:"connected"},200,cors)}catch{return json({ok:false,supabase:"unreachable"},502,cors)}}
 if(u.pathname==="/api/dashboard"&&request.method==="GET"){if(DASHBOARD_CACHE.value&&Date.now()-DASHBOARD_CACHE.at<30000)return json(DASHBOARD_CACHE.value,200,cors);try{const specs=[["channels","cf_channels?select=channel_id&consent_status=eq.verified"],["videos","cf_videos?select=video_id,cf_channels!inner(consent_status)&cf_channels.consent_status=eq.verified&published_at=gte."+encodeURIComponent(cutoffDate().toISOString())],["comments","cf_comments?select=comment_id,cf_videos!inner(cf_channels!inner(consent_status))&cf_videos.cf_channels.consent_status=eq.verified"],["queuedJobs","cf_scan_jobs?select=id&status=eq.queued"],["queuedCommentVideos","cf_scan_jobs?select=id&status=eq.queued&job_type=eq.video_comments"],["runningJobs","cf_scan_jobs?select=id&status=eq.running"],["failedJobs","cf_scan_jobs?select=id&status=eq.failed"]];const pairs=await Promise.all(specs.map(async([k,p])=>{const estimate=["videos","comments"].includes(k);const r=await db(env,p,{prefer:estimate?"count=planned":"count=exact",range:"0-0"});if(!r.ok)throw Error(k+":"+r.status);return[k,count(r)]}));let queueStats={available:false,enqueued:0,processed:0,failed:0,idle:0,paused:0,consumed:0,waiting:0,lastEventAt:null};try{const qr=await db(env,"rpc/cf_queue_get_stats",{method:"POST",headers:{"content-type":"application/json"},body:"{}"});if(!qr.ok)throw Error("queue stats:"+qr.status);queueStats={available:true,...await qr.json()};}catch(queueErr){console.error("queue analytics lookup failed",queueErr.message);}const jr=await db(env,"cf_scan_jobs?select=id,channel_id,status,job_type,cursor,items_processed,created_at,started_at&status=in.(queued,running)&order=created_at.asc&limit=8");if(!jr.ok)throw Error("active_jobs");const jobs=await jr.json();const historyR=await db(env,"cf_scan_jobs?select=id,finished_at&status=eq.completed&finished_at=not.is.null&order=finished_at.desc&limit=30");if(!historyR.ok)throw Error("completed_job_history");const history=await historyR.json();let eta=null;const remainingJobs=Number(Object.fromEntries(pairs).queuedJobs||0)+Number(Object.fromEntries(pairs).runningJobs||0);if(remainingJobs===0){eta={remainingJobs:0,estimatedMinutes:0,sampleCount:history.length,estimatedAt:new Date().toISOString()};}else if(history.length>=3){const oldest=Date.parse(history[history.length-1].finished_at),newest=Date.parse(history[0].finished_at);const spanMinutes=Math.max(0,(newest-oldest)/60000);const maxJobsPerMinute=4/5;const jobsPerMinute=Math.min(maxJobsPerMinute,(history.length-1)/Math.max(spanMinutes,0.001));const now=new Date();const secondsIntoMinute=now.getUTCSeconds()+now.getUTCMilliseconds()/1000;let waitMinutes=((5-now.getUTCMinutes()%5)%5)+(secondsIntoMinute>0?1-secondsIntoMinute/60:0);if(waitMinutes<=0)waitMinutes=15;const estimatedMinutes=Math.ceil(waitMinutes+remainingJobs/Math.max(jobsPerMinute,0.001));eta={remainingJobs,jobsPerMinute,estimatedMinutes,sampleCount:history.length,estimatedAt:now.toISOString()};}const ids=[...new Set(jobs.map(j=>j.channel_id).filter(Boolean))];let names={};if(ids.length){const nr=await db(env,"cf_channels?select=channel_id,display_name&channel_id=in.("+ids.map(encodeURIComponent).join(",")+")");if(nr.ok)for(const c of await nr.json())names[c.channel_id]=c.display_name}const activeJobs=jobs.map(j=>{let cur={};try{cur=JSON.parse(j.cursor||"{}")}catch{}return{id:j.id,status:j.status,jobType:j.job_type,channelId:j.channel_id,channelName:names[j.channel_id]||j.channel_id,videoId:cur.videoId||null,itemsProcessed:j.items_processed||0,createdAt:j.created_at,startedAt:j.started_at||null,step:j.job_type==="channel_videos"?"アップロード動画一覧を取得・日本語動画を確認中": "動画のコメントを取得・保存中"}});const value={ok:true,counts:Object.fromEntries(pairs),activeJobs,eta,queueStats,updatedAt:new Date().toISOString()};DASHBOARD_CACHE.value=value;DASHBOARD_CACHE.at=Date.now();return json(value,200,cors)}catch{return json({ok:false,message:"集計データを取得できませんでした。"},502,cors)}}
 if(u.pathname==="/api/analytics"&&request.method==="GET"){
  if(!rateAllowed(request,"analytics",20,60000))return json({ok:false,message:"分析データへのアクセスが多すぎます。少し待ってください。"},429,cors);
  const days=Math.max(7,Math.min(365,Number(u.searchParams.get("days")||30)));
  const keyword=(u.searchParams.get("keyword")||"").trim().slice(0,100);
  try{const r=await db(env,"rpc/cf_analytics_dashboard",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({p_days:days,p_keyword:keyword})});if(!r.ok)throw Error("analytics rpc failed:"+r.status);const data=await r.json();return json({ok:true,...data,updatedAt:new Date().toISOString()},200,cors)}catch(err){console.error("analytics endpoint failed",err.message);return json({ok:false,message:"分析データを取得できませんでした。"},502,cors)}
 }
 if(u.pathname==="/api/updates"&&request.method==="GET"){
  if(!rateAllowed(request,"updates",30,60000))return json({ok:false,message:"更新履歴へのアクセスが多すぎます。少し待ってください。"},429,cors);
  const limit=Math.max(1,Math.min(100,Number(u.searchParams.get("limit")||50)));
  try{
   const r=await db(env,"cf_scan_jobs?select=id,channel_id,cursor,finished_at,items_processed&status=eq.completed&job_type=eq.video_comments&finished_at=not.is.null&order=finished_at.desc&limit="+limit);
   if(!r.ok)throw Error("updates_jobs_lookup_failed:"+r.status);
   const jobs=await r.json(),parsed=jobs.map(j=>{let c={};try{c=JSON.parse(j.cursor||"{}")}catch{}return{...j,videoId:c.videoId||null,isRefresh:c.refresh===true}});
   const channelIds=[...new Set(parsed.map(x=>x.channel_id).filter(Boolean))],videoIds=[...new Set(parsed.map(x=>x.videoId).filter(Boolean))],channels=new Map(),videos=new Map();
   if(channelIds.length){const cr=await db(env,"cf_channels?select=channel_id,display_name,consent_status&channel_id=in.("+channelIds.map(encodeURIComponent).join(",")+")");if(!cr.ok)throw Error("updates_channels_lookup_failed");for(const c of await cr.json())if(c.consent_status==="verified")channels.set(c.channel_id,c.display_name||c.channel_id);}
   if(videoIds.length){const vr=await db(env,"cf_videos?select=video_id,title&video_id=in.("+videoIds.map(encodeURIComponent).join(",")+")");if(!vr.ok)throw Error("updates_videos_lookup_failed");for(const v of await vr.json())videos.set(v.video_id,v.title||"タイトル不明");}
   const items=parsed.filter(x=>channels.has(x.channel_id)).map(x=>({jobId:x.id,finishedAt:x.finished_at,channelId:x.channel_id,channelName:channels.get(x.channel_id),videoId:x.videoId,videoTitle:videos.get(x.videoId)||"動画情報なし",videoUrl:x.videoId?"https://www.youtube.com/watch?v="+encodeURIComponent(x.videoId):null,checkedComments:Number(x.items_processed)||0,updateType:x.isRefresh?"定期更新":"初回取得"}));
   return json({ok:true,count:items.length,items,updatedAt:new Date().toISOString(),note:"確認件数には既存コメントの更新・重複分が含まれる場合があります。"},200,cors);
  }catch(err){console.error("updates endpoint failed",err.message);return json({ok:false,message:"更新履歴を取得できませんでした。"},502,cors)}
 }
 if(u.pathname==="/api/search"&&request.method==="GET"){
  if(!rateAllowed(request,"search",60))return json({ok:false,message:"検索回数が多すぎます。少し待って再試行してください。"},429,cors);
  const id=(u.searchParams.get("authorChannelId")||"").trim();
  const rawHandle=(u.searchParams.get("authorHandle")||"").trim().replace(/^@/,"").toLowerCase();
  const match=(u.searchParams.get("match")||"partial")==="exact"?"exact":"partial";
  if(!valid(id)&&!(/^[A-Za-z0-9._-]{1,100}$/.test(rawHandle)))return json({ok:false,message:"チャンネルIDまたは@ハンドルを入力してください。"},400,cors);
  const perPage=Math.min(100,Math.max(1,Number(u.searchParams.get("perPage")||20)));
  const page=Math.min(100000,Math.max(1,Number(u.searchParams.get("page")||1)));
  const offset=(page-1)*perPage;
  try{
   let ids=[];
   if(valid(id))ids=[id];
   else{
    const safeHandle=rawHandle.replace(/[\\%_*(),]/g,"");if(!safeHandle)return json({ok:false,message:"ハンドル名を入力してください。"},400,cors);const filter="ilike."+encodeURIComponent(match==="exact"?safeHandle:"*"+safeHandle+"*");
    const ar=await db(env,"cf_authors?select=channel_id,handle,display_name&handle="+filter+"&limit=100");
    if(!ar.ok)throw Error("author_handle_lookup_failed:"+ar.status);
    ids=(await ar.json()).map(x=>x.channel_id);
   }
   if(!ids.length)return json({ok:true,authorChannelId:id||null,authorHandle:rawHandle||null,match,page,perPage,totalCount:0,totalPages:0,count:0,items:[]},200,cors);
   const authorMap=new Map();
   const authorRows=await db(env,"cf_authors?select=channel_id,handle,display_name&channel_id=in.("+ids.map(encodeURIComponent).join(",")+")");
   if(authorRows.ok)for(const a of await authorRows.json())authorMap.set(a.channel_id,a);
   const q="cf_comments?select=comment_id,author_channel_id,author_display_name,comment_text,published_at,video_id,cf_videos!inner(title,channel_id,published_at,cf_channels!inner(consent_status))&author_channel_id=in.("+ids.map(encodeURIComponent).join(",")+")&cf_videos.cf_channels.consent_status=eq.verified&order=published_at.desc&limit="+perPage+"&offset="+offset;
   const r=await db(env,q,{prefer:"count=exact",range:offset+"-"+(offset+perPage-1)});
   if(!r.ok)return json({ok:false,message:"検索に失敗しました。",httpStatus:r.status},502,cors);
   const rows=await r.json();const totalCount=count(r)??rows.length;const pageIds=[...new Set(rows.map(x=>x.author_channel_id).filter(Boolean))];const countMap=new Map();
   if(pageIds.length){
    const cr=await db(env,"cf_author_comment_counts?select=author_channel_id,comment_count&author_channel_id=in.("+pageIds.map(encodeURIComponent).join(",")+")");
    if(!cr.ok)throw Error("author_comment_count_lookup_failed:"+cr.status);
    for(const x of await cr.json())countMap.set(x.author_channel_id,Number(x.comment_count)||0);
   }
   return json({ok:true,authorChannelId:id||null,authorHandle:rawHandle||null,match,page,perPage,totalCount,totalPages:Math.ceil(totalCount/perPage),count:totalCount,items:rows.map(x=>{const a=authorMap.get(x.author_channel_id)||{};return{commentId:x.comment_id,authorChannelId:x.author_channel_id,authorDisplayName:x.author_display_name||a.display_name||null,authorHandle:a.handle||null,authorCommentCount:countMap.get(x.author_channel_id)||0,authorChannelUrl:x.author_channel_id?"https://www.youtube.com/channel/"+encodeURIComponent(x.author_channel_id):null,commentText:x.comment_text,publishedAt:x.published_at,videoId:x.video_id,videoTitle:x.cf_videos?.title||"",videoPublishedAt:x.cf_videos?.published_at||null,videoUrl:"https://www.youtube.com/watch?v="+encodeURIComponent(x.video_id)}})},200,cors);
  }catch(err){console.error("comment search failed",err);return json({ok:false,message:"検索データを読み込めませんでした。"},502,cors)}
 }
 if(u.pathname==="/api/comments"&&request.method==="GET"){
  if(!rateAllowed(request,"comments",60))return json({ok:false,message:"アクセスが多すぎます。少し待って再試行してください。"},429,cors);
  const page=Math.max(1,Math.min(100000,Number(u.searchParams.get("page")||1))),perPage=Math.max(10,Math.min(100,Number(u.searchParams.get("perPage")||50))),q=(u.searchParams.get("q")||"").trim().slice(0,120),offset=(page-1)*perPage;
  try{const filters=["select=comment_id,author_channel_id,author_display_name,comment_text,published_at,video_id,cf_videos!inner(title,channel_id,published_at,cf_channels!inner(consent_status))","cf_videos.cf_channels.consent_status=eq.verified","order=published_at.desc.nullslast","limit="+perPage,"offset="+offset];if(q){const term=q.replace(/[\\%_*(),]/g,"").toLocaleLowerCase("ja-JP");if(term)filters.splice(1,0,"or=(comment_text.ilike."+encodeURIComponent("*"+term+"*")+",author_display_name.ilike."+encodeURIComponent("*"+term+"*")+")");}const r=await db(env,"cf_comments?"+filters.join("&"),{prefer:"count=exact",range:offset+"-"+(offset+perPage-1)});if(!r.ok)throw Error("comments query failed: "+r.status);const rows=await r.json(),totalCount=count(r)??rows.length,ids=[...new Set(rows.map(x=>x.author_channel_id).filter(Boolean))],authors=new Map();if(ids.length){const ar=await db(env,"cf_authors?select=channel_id,handle,display_name&channel_id=in.("+ids.map(encodeURIComponent).join(",")+")");if(!ar.ok)throw Error("author lookup failed");for(const a of await ar.json())authors.set(a.channel_id,a);}return json({ok:true,page,perPage,totalCount,totalPages:Math.ceil(totalCount/perPage),items:rows.map(x=>{const a=authors.get(x.author_channel_id)||{};return{commentId:x.comment_id,authorChannelId:x.author_channel_id,authorDisplayName:x.author_display_name||a.display_name||null,authorHandle:a.handle||null,authorChannelUrl:x.author_channel_id?"https://www.youtube.com/channel/"+encodeURIComponent(x.author_channel_id):null,commentText:x.comment_text,publishedAt:x.published_at,videoId:x.video_id,videoTitle:x.cf_videos?.title||"",videoUrl:"https://www.youtube.com/watch?v="+encodeURIComponent(x.video_id)}})},200,cors);}catch(err){console.error("comments listing failed",JSON.stringify({message:err?.message||String(err),stack:err?.stack}));return json({ok:false,message:"保存コメント一覧を取得できませんでした。",code:"comments_query_failed"},502,cors)}
 }
 if(u.pathname==="/api/channel-search"&&request.method==="GET"){if(!authorized(request,env))return json({ok:false,message:"チャンネル検索には管理者ログインが必要です。"},401,cors);if(!rateAllowed(request,"channel-search",5,300000))return json({ok:false,message:"チャンネル検索は5分間に5回までです。"},429,cors);const q=(u.searchParams.get("q")||"").trim().slice(0,100);if(q.length<2)return json({ok:false,message:"検索語は2文字以上で入力してください。"},400,cors);try{if(Date.now()-REGISTERED_CACHE.at>300000){const registered=new Set();for(let offset=0;offset<10000;offset+=1000){const rr=await db(env,"cf_channels?select=channel_id&order=channel_id.asc",{range:offset+"-"+(offset+999)});if(!rr.ok)throw Error("registered_channels_lookup_failed:"+rr.status);const rows=await rr.json();for(const row of rows)registered.add(row.channel_id);if(rows.length<1000)break;}REGISTERED_CACHE.ids=registered;REGISTERED_CACHE.at=Date.now();}const registered=REGISTERED_CACHE.ids;const found=new Map();let pageToken;for(let pageNo=0;pageNo<3&&found.size<25;pageNo++){const page=await yt(env,"search",{part:"snippet",type:"channel",q,maxResults:25,order:"relevance",regionCode:"JP",relevanceLanguage:"ja",pageToken});for(const x of page.items||[]){const id=x.id?.channelId||"";if(!id||registered.has(id)||found.has(id))continue;found.set(id,{channelId:id,title:x.snippet?.title||"",description:x.snippet?.description||"",customUrl:x.snippet?.customUrl||"",thumbnail:x.snippet?.thumbnails?.medium?.url||x.snippet?.thumbnails?.default?.url||"",channelUrl:"https://www.youtube.com/channel/"+encodeURIComponent(id)});}pageToken=page.nextPageToken;if(!pageToken)break;}const items=[...found.values()].slice(0,25);return json({ok:true,query:q,count:items.length,registeredExcluded:registered.size,items,notice:"登録済みチャンネルは除外済みです。表示候補は公開情報の検索結果であり、収集許可を示すものではありません。"},200,cors)}catch(err){console.error("channel search failed",err);return json({ok:false,message:safeError(err)},502,cors)}}

 if(u.pathname==="/api/admin/failed-jobs"&&request.method==="GET"){
  if(!authorized(request,env))return json({ok:false,message:"管理者ログインが必要です。"},401,cors);
  try{
   const r=await db(env,"cf_scan_jobs?select=id,channel_id,job_type,cursor,error_code,error_message,created_at,items_processed&status=eq.failed&order=created_at.desc&limit=100");
   if(!r.ok)throw Error("failed job query:"+r.status);
   const jobs=await r.json(),ids=[...new Set(jobs.map(j=>j.channel_id).filter(Boolean))],videoIds=[];
   const parsed=jobs.map(j=>{let cur={};try{cur=JSON.parse(j.cursor||"{}")}catch{}if(cur.videoId)videoIds.push(cur.videoId);return{...j,videoId:cur.videoId||null}});
   const channels=new Map(),videos=new Map();
   if(ids.length){const cr=await db(env,"cf_channels?select=channel_id,display_name&channel_id=in.("+ids.map(encodeURIComponent).join(",")+")");if(cr.ok)for(const x of await cr.json())channels.set(x.channel_id,x.display_name||x.channel_id)}
   const vids=[...new Set(videoIds)];
   if(vids.length){const vr=await db(env,"cf_videos?select=video_id,title&video_id=in.("+vids.map(encodeURIComponent).join(",")+")");if(vr.ok)for(const x of await vr.json())videos.set(x.video_id,x.title||x.video_id)}
   return json({ok:true,items:parsed.map(j=>({jobId:j.id,channelId:j.channel_id,channelName:channels.get(j.channel_id)||j.channel_id,jobType:j.job_type,videoId:j.videoId,videoTitle:j.videoId?(videos.get(j.videoId)||j.videoId):"チャンネル動画一覧の取得",errorCode:j.error_code||"",errorMessage:j.error_message||"",createdAt:j.created_at}))},200,cors)
  }catch(err){console.error("failed jobs list failed",err.message);return json({ok:false,message:"失敗ジョブ一覧を取得できませんでした。"},502,cors)}
 }
 if(u.pathname==="/api/admin/retry-failed"&&request.method==="POST"){
  if(!authorized(request,env))return json({ok:false,message:"管理者ログインが必要です。"},401,cors);
  let b;try{b=await request.json()}catch{return json({ok:false,message:"JSON形式が正しくありません。"},400,cors)}
  const id=Number(b.jobId);if(!Number.isSafeInteger(id)||id<=0)return json({ok:false,message:"ジョブIDが正しくありません。"},400,cors);
  try{
   const jr=await db(env,"cf_scan_jobs?select=id,channel_id,job_type,cursor,status&id=eq."+id+"&status=eq.failed&limit=1");
   if(!jr.ok)throw Error("job lookup:"+jr.status);const rows=await jr.json();if(!rows.length)return json({ok:false,message:"再試行できる失敗ジョブが見つかりません。"},404,cors);
   const job=rows[0];if(!["video_comments","channel_videos"].includes(job.job_type))return json({ok:false,message:"この種類のジョブは再試行できません。"},400,cors);
   const cr=await db(env,"cf_channels?select=channel_id,consent_status&channel_id=eq."+encodeURIComponent(job.channel_id)+"&limit=1");if(!cr.ok)throw Error("channel lookup");const channelRows=await cr.json();if(!channelRows.length||channelRows[0].consent_status!=="verified")return json({ok:false,message:"許可確認済みチャンネルではないため再試行できません。"},403,cors);
   if(job.job_type==="video_comments"){let cur={};try{cur=JSON.parse(job.cursor||"{}")}catch{}if(!cur.videoId)return json({ok:false,message:"対象動画IDがないため再試行できません。"},400,cors);const vr=await db(env,"cf_videos?select=video_id,published_at,language_code&video_id=eq."+encodeURIComponent(cur.videoId)+"&limit=1");if(!vr.ok)throw Error("video lookup");const vs=await vr.json();if(!vs.length||vs[0].language_code!=="ja"||!inCollectionWindow(vs[0].published_at))return json({ok:false,message:"対象動画が現在の収集条件外のため再試行できません。"},409,cors)}
   const pr=await fetch(new URL("/rest/v1/cf_scan_jobs?id=eq."+id+"&status=eq.failed",env.SUPABASE_URL),{method:"PATCH",headers:h(env,{"content-type":"application/json",prefer:"return=representation"}),body:JSON.stringify({status:"queued",started_at:null,finished_at:null,error_code:null,error_message:null})});
   if(!pr.ok)throw Error("retry update:"+pr.status);const updated=await pr.json();if(!updated.length)return json({ok:false,message:"別の処理が先に更新しました。"},409,cors);await sendQueueWakeups(env,1,"retry-failed");
   DASHBOARD_CACHE.value=null;return json({ok:true,message:"失敗ジョブを再試行キューに戻しました。"},200,cors)
  }catch(err){console.error("retry failed job failed",err.message);return json({ok:false,message:"再試行キューへの登録に失敗しました。"},502,cors)}
 }
 if(u.pathname==="/api/admin/register-batch"&&request.method==="POST"){if(!env.ADMIN_API_TOKEN)return json({ok:false,message:"管理者認証を設定してください。"},503,cors);if(!authorized(request,env))return json({ok:false,message:"管理者認証に失敗しました。"},401,cors);let b;try{b=await request.json()}catch{return json({ok:false,message:"JSON形式が正しくありません。"},400,cors)}if(b.permissionConfirmed!==true)return json({ok:false,message:"すべてのチャンネルについて所有者の明示的な許可を確認してください。"},400,cors);const input=Array.isArray(b.channels)?b.channels:[];if(!input.length||input.length>25)return json({ok:false,message:"一度に登録できる候補は1〜25件です。"},400,cors);const unique=[...new Map(input.map(x=>[String(x.channelId||"").trim(),{channel_id:String(x.channelId||"").trim(),display_name:String(x.displayName||"").trim()||null}])).values()];if(unique.some(x=>!valid(x.channel_id)))return json({ok:false,message:"チャンネルIDに不正な形式が含まれています。"},400,cors);try{const now=new Date().toISOString();await upsert(env,"cf_channels",unique.map(x=>({channel_id:x.channel_id,display_name:x.display_name,consent_status:"verified",verification_method:"admin_attested_permission",verified_at:now,updated_at:now})),"channel_id");const jobs=unique.map(x=>({channel_id:x.channel_id,status:"queued",job_type:"channel_videos",cursor:null,items_processed:0}));const jr=await fetch(new URL("/rest/v1/cf_scan_jobs",env.SUPABASE_URL),{method:"POST",headers:h(env,{"content-type":"application/json",prefer:"return=minimal"}),body:JSON.stringify(jobs)});if(!jr.ok)throw Error("scan job insert failed: "+jr.status);await sendQueueWakeups(env,jobs.length,"register-batch");return json({ok:true,registered:unique.length,jobsQueued:jobs.length,message:"許可確認済みチャンネルを一括登録し、収集キューに追加しました。"},201,cors)}catch(err){return json({ok:false,message:"一括登録に失敗しました。",detail:String(err.message||err)},502,cors)}}
 if(u.pathname==="/api/admin/register-channel"&&request.method==="POST"){if(!env.ADMIN_API_TOKEN)return json({ok:false,message:"管理者認証を設定してください。"},503,cors);if(!authorized(request,env))return json({ok:false,message:"管理者認証に失敗しました。"},401,cors);let b;try{b=await request.json()}catch{return json({ok:false,message:"JSON形式が正しくありません。"},400,cors)}const id=String(b.channelId||"").trim(),name=String(b.displayName||"").trim();if(!valid(id))return json({ok:false,message:"チャンネルIDの形式を確認してください。"},400,cors);if(b.permissionConfirmed!==true)return json({ok:false,message:"チャンネル所有者本人、または所有者から明示的な収集許可を得ていることを確認してください。"},400,cors);try{const r=await fetch(new URL("/rest/v1/cf_channels?on_conflict=channel_id",env.SUPABASE_URL),{method:"POST",headers:h(env,{"content-type":"application/json",prefer:"resolution=merge-duplicates,return=minimal"}),body:JSON.stringify({channel_id:id,display_name:name||null,consent_status:"verified",verification_method:"admin_attested_permission",verified_at:new Date().toISOString(),updated_at:new Date().toISOString()})});if(!r.ok)throw Error("channel upsert failed: "+r.status);return json({ok:true,message:"許可確認済みチャンネルとして登録しました。続けて収集を開始できます。"},201,cors)}catch{return json({ok:false,message:"チャンネルを登録できませんでした。"},502,cors)}}
 if(u.pathname==="/api/admin/scan"&&request.method==="POST"){if(!env.ADMIN_API_TOKEN)return json({ok:false,message:"管理者認証を設定してください。"},503,cors);if(!authorized(request,env))return json({ok:false,message:"管理者認証に失敗しました。"},401,cors);let b;try{b=await request.json()}catch{return json({ok:false,message:"JSON形式が正しくありません。"},400,cors)}const id=String(b.channelId||"").trim();if(!valid(id))return json({ok:false,message:"チャンネルIDの形式を確認してください。"},400,cors);try{const c=await db(env,"cf_channels?select=channel_id,consent_status&channel_id=eq."+encodeURIComponent(id)+"&limit=1");if(!c.ok)throw Error("lookup");const rows=await c.json();if(!rows.length||rows[0].consent_status!=="verified")return json({ok:false,message:"管理者確認・承認済みチャンネルのみ収集できます。"},403,cors);await createJob(env,{channel_id:id,status:"queued",job_type:"channel_videos",cursor:null,items_processed:0});return json({ok:true,message:"動画発見ジョブをキューに追加しました。"},202,cors)}catch{return json({ok:false,message:"収集ジョブを作成できませんでした。"},502,cors)}}
 if(u.pathname==="/api/admin/run-once"&&request.method==="POST"){if(!authorized(request,env))return json({ok:false,message:"管理者認証に失敗しました。"},401,cors);try{return json(await processOne(env),200,cors)}catch(e){return json({ok:false,message:"収集処理に失敗しました。",error:e.message},500,cors)}}
 return json({ok:false,message:"Not found"},404,cors)}
export default{fetch:handle,async queue(batch,env,ctx){const results=await Promise.allSettled(batch.messages.map(async message=>{let outcome="idle";const source=message.body?.source||"queue";try{const result=await processOne(env,false,false);if(result?.processed)outcome=result.paused?"paused":"processed";console.log("queue wakeup consumed",JSON.stringify({source,processed:!!result?.processed,jobId:result?.jobId||null,outcome}));}catch(err){outcome="failed";console.error("queue wakeup processing failed; Cron fallback remains active",JSON.stringify({source,message:err?.message||String(err)}));}await recordQueueEvent(env,outcome,1,source);}));console.log("queue batch completed",JSON.stringify({messages:batch.messages.length,settled:results.length}));},async scheduled(event,env,ctx){ctx.waitUntil((async()=>{const now=new Date();if(now.getUTCHours()===3&&now.getUTCMinutes()<15){try{const refreshed=await refreshAuthorBatch(env);console.log("daily author handle refresh",JSON.stringify(refreshed));}catch(err){console.error("daily author handle refresh failed",err.message)}}try{const refresh=await scheduleCommentRefreshes(env);if(refresh.queued)console.log("new-comment refresh jobs queued",JSON.stringify(refresh));}catch(err){console.error("comment refresh scheduling failed",err.message)}let stopForQuota=false;try{const first=await processOne(env,true,true);if(first.error==="missing_secrets")return;}catch(err){console.error("scheduled priority job failed",JSON.stringify({message:err.message,stack:err.stack}));if(["quotaExceeded","dailyLimitExceeded"].includes(err.message))stopForQuota=true;}if(!stopForQuota){const parallel=await Promise.allSettled(Array.from({length:MAX_PARALLEL_COMMENT_JOBS},()=>processOne(env,false,false)));let completedParallel=0,failedParallel=0;for(const result of parallel){if(result.status==="fulfilled"&&result.value?.processed)completedParallel++;if(result.status==="rejected")failedParallel++;}console.log("parallel batch summary",JSON.stringify({configuredConcurrency:MAX_PARALLEL_COMMENT_JOBS,completed:completedParallel,failed:failedParallel,durationMs:parallel.reduce((m,x)=>Math.max(m,x.status==="fulfilled"?(x.value?.durationMs||0):0),0)}));for(const result of parallel)if(result.status==="rejected"){const err=result.reason;console.error("scheduled parallel job failed",JSON.stringify({message:err?.message||String(err),stack:err?.stack}));if(["quotaExceeded","dailyLimitExceeded"].includes(err?.message))stopForQuota=true;}}})())}};
