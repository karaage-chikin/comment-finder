import { all, first, execute } from "./turso-db.js";
import {
  getDashboard, searchComments, listComments, getUpdates, getFailedJobs,
  retryFailedJob, registerChannel, createJobs, recordQueueEvent
} from "./turso-repository.js";
import { analyticsDashboard } from "./turso-analytics.js";
import {
  youtubeRequest, processOne, quotaBlocked, resumeQuotaJobsAfterReset,
  refreshAuthorBatch, scheduleCommentRefreshes
} from "./turso-collector.js";

const ALLOWED_ORIGIN="https://karaage-chikin.github.io";
const APP_VERSION="0.9.0-turso-preview";
const MAX_PARALLEL_COMMENT_JOBS=2;
const MAX_INTERNAL_TICKS_PER_CRON=24;
const RATE_BUCKETS=new Map();
const DASHBOARD_CACHE={at:0,value:null};
const ANALYTICS_CACHE=new Map();

function json(data,status=200,origin=ALLOWED_ORIGIN) {
  return new Response(JSON.stringify(data),{status,headers:{
    "content-type":"application/json; charset=utf-8","cache-control":"no-store",
    "access-control-allow-origin":origin,"access-control-allow-methods":"GET, POST, OPTIONS",
    "access-control-allow-headers":"content-type, authorization","vary":"Origin"
  }});
}
function validChannelId(id){return /^UC[a-zA-Z0-9_-]{20,}$/.test(id||"");}
function constantTimeEqual(a,b){
  const x=new TextEncoder().encode(String(a||"")),y=new TextEncoder().encode(String(b||""));
  let diff=x.length^y.length;
  for(let i=0;i<Math.max(x.length,y.length);i++)diff|=(x[i]||0)^(y[i]||0);
  return diff===0;
}
function authorized(request,env){return !!env.ADMIN_API_TOKEN&&constantTimeEqual(request.headers.get("authorization"),"Bearer "+env.ADMIN_API_TOKEN);}
function rateAllowed(request,key,max,windowMs=60000){
  const now=Date.now(),id=(request.headers.get("CF-Connecting-IP")||"unknown")+":"+key;
  let bucket=RATE_BUCKETS.get(id);
  if(!bucket||now-bucket.start>=windowMs)bucket={start:now,count:0};
  bucket.count++;RATE_BUCKETS.set(id,bucket);
  if(RATE_BUCKETS.size>5000)for(const[k,v]of RATE_BUCKETS)if(now-v.start>windowMs*2)RATE_BUCKETS.delete(k);
  return bucket.count<=max;
}
function cutoffDate(){const d=new Date();d.setUTCFullYear(d.getUTCFullYear()-5);return d;}
function pacificDayStartUtc(now=new Date()){
  const parts=Object.fromEntries(new Intl.DateTimeFormat("en-US",{timeZone:"America/Los_Angeles",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(now).map(x=>[x.type,x.value]));
  const localAsUtc=Date.UTC(Number(parts.year),Number(parts.month)-1,Number(parts.day),Number(parts.hour),Number(parts.minute),Number(parts.second));
  const offset=localAsUtc-Math.floor(now.getTime()/1000)*1000;
  return new Date(Date.UTC(Number(parts.year),Number(parts.month)-1,Number(parts.day))-offset).toISOString();
}
function safeError(error){
  return ["quotaExceeded","dailyLimitExceeded"].includes(error?.message)
    ?"YouTube APIの利用上限に達しました。時間をおいて再試行してください。"
    :"サーバー側で処理に失敗しました。ログを確認してください。";
}
function parseCursor(value){try{return JSON.parse(value||"{}")}catch{return{}}}

async function handle(request,env){
  const origin=request.headers.get("Origin");
  if(origin&&origin!==ALLOWED_ORIGIN)return new Response("Forbidden",{status:403});
  const cors=ALLOWED_ORIGIN,url=new URL(request.url);
  if(request.method==="OPTIONS")return new Response(null,{status:204,headers:{
    "access-control-allow-origin":cors,"access-control-allow-methods":"GET, POST, OPTIONS",
    "access-control-allow-headers":"content-type, authorization","access-control-max-age":"86400","vary":"Origin"
  }});
  if((url.pathname==="/"||url.pathname==="/health")&&request.method==="GET")
    return json({service:"Comment Finder API",status:"online",version:APP_VERSION},200,cors);
  if(url.pathname==="/api/status"&&request.method==="GET")
    return json({service:"Comment Finder API",status:"online",version:APP_VERSION,collection:"scheduled incremental collection enabled",database:"turso-preview"},200,cors);

  if(url.pathname==="/api/connection-test"&&request.method==="GET"){
    try{await first(env,"SELECT channel_id FROM cf_channels LIMIT 1");return json({ok:true,worker:"online",turso:"connected"},200,cors)}
    catch(error){console.error("Turso connection test failed",error);return json({ok:false,turso:"unreachable"},502,cors)}
  }

  if(url.pathname==="/api/dashboard"&&request.method==="GET"){
    if(DASHBOARD_CACHE.value&&Date.now()-DASHBOARD_CACHE.at<30000)return json(DASHBOARD_CACHE.value,200,cors);
    try{
      const value=await getDashboard(env,cutoffDate().toISOString(),pacificDayStartUtc());
      DASHBOARD_CACHE.value=value;DASHBOARD_CACHE.at=Date.now();
      return json(value,200,cors);
    }catch(error){console.error("Turso dashboard failed",error);return json({ok:false,message:"集計データを取得できませんでした。"},502,cors)}
  }

  if(url.pathname==="/api/analytics"&&request.method==="GET"){
    if(!rateAllowed(request,"analytics",30))return json({ok:false,message:"分析データへのアクセスが多すぎます。少し待ってください。"},429,cors);
    const days=Math.max(7,Math.min(365,Number(url.searchParams.get("days")||30)));
    const keyword=(url.searchParams.get("keyword")||"").trim().slice(0,100);
    const key=days+":"+keyword,cached=ANALYTICS_CACHE.get(key);
    if(cached&&Date.now()-cached.at<45000)return json({...cached.data,updatedAt:new Date(cached.at).toISOString(),cached:true},200,cors);
    try{
      const data=await analyticsDashboard(env,days,keyword);
      const payload={ok:true,...data,updatedAt:new Date().toISOString(),cached:false};
      ANALYTICS_CACHE.set(key,{at:Date.now(),data:payload});
      if(ANALYTICS_CACHE.size>8)ANALYTICS_CACHE.delete(ANALYTICS_CACHE.keys().next().value);
      return json(payload,200,cors);
    }catch(error){
      console.error("Turso analytics failed",JSON.stringify({message:error?.message||String(error),cacheAvailable:!!cached}));
      if(cached)return json({...cached.data,updatedAt:new Date(cached.at).toISOString(),cached:true,stale:true},200,cors);
      return json({ok:false,message:"分析データの集計に時間がかかっています。少し待ってから再度更新してください。",code:"analytics_temporarily_unavailable"},503,cors);
    }
  }

  if(url.pathname==="/api/updates"&&request.method==="GET"){
    if(!rateAllowed(request,"updates",30))return json({ok:false,message:"更新履歴へのアクセスが多すぎます。少し待ってください。"},429,cors);
    try{return json({ok:true,...await getUpdates(env,Number(url.searchParams.get("limit")||50))},200,cors)}
    catch(error){console.error("Turso updates failed",error);return json({ok:false,message:"更新履歴を取得できませんでした。"},502,cors)}
  }

  if(url.pathname==="/api/search"&&request.method==="GET"){
    if(!rateAllowed(request,"search",60))return json({ok:false,message:"検索回数が多すぎます。少し待って再試行してください。"},429,cors);
    const id=(url.searchParams.get("authorChannelId")||"").trim();
    const handle=(url.searchParams.get("authorHandle")||"").trim().replace(/^@/,"").toLowerCase();
    const match=(url.searchParams.get("match")||"partial")==="exact"?"exact":"partial";
    if(!validChannelId(id)&&!(/^[A-Za-z0-9._-]{1,100}$/.test(handle)))return json({ok:false,message:"チャンネルIDまたは@ハンドルを入力してください。"},400,cors);
    const page=Math.max(1,Math.min(100000,Number(url.searchParams.get("page")||1)));
    const perPage=Math.max(1,Math.min(100,Number(url.searchParams.get("perPage")||20)));
    try{
      const result=await searchComments(env,{authorChannelId:validChannelId(id)?id:"",authorHandle:handle,match,page,perPage});
      const items=result.items.map(row=>({commentId:row.comment_id,authorChannelId:row.author_channel_id,
        authorDisplayName:row.author_display_name||row.author_display_name_cached||null,authorHandle:row.handle||null,
        authorCommentCount:Number(row.author_comment_count||0),
        authorChannelUrl:row.author_channel_id?"https://www.youtube.com/channel/"+encodeURIComponent(row.author_channel_id):null,
        commentText:row.comment_text,publishedAt:row.published_at,videoId:row.video_id,videoTitle:row.video_title||"",
        videoPublishedAt:row.video_published_at||null,videoUrl:"https://www.youtube.com/watch?v="+encodeURIComponent(row.video_id)}));
      return json({ok:true,authorChannelId:id||null,authorHandle:handle||null,match,page,perPage,
        totalCount:result.totalCount,totalPages:Math.ceil(result.totalCount/perPage),count:result.totalCount,items},200,cors);
    }catch(error){console.error("Turso comment search failed",error);return json({ok:false,message:"検索データを読み込めませんでした。"},502,cors)}
  }

  if(url.pathname==="/api/comments"&&request.method==="GET"){
    if(!rateAllowed(request,"comments",60))return json({ok:false,message:"アクセスが多すぎます。少し待って再試行してください。"},429,cors);
    const page=Math.max(1,Math.min(100000,Number(url.searchParams.get("page")||1)));
    const perPage=Math.max(10,Math.min(100,Number(url.searchParams.get("perPage")||50)));
    const query=(url.searchParams.get("q")||"").trim().slice(0,120);
    try{
      const result=await listComments(env,{page,perPage,query});
      return json({ok:true,page,perPage,totalCount:result.totalCount,totalPages:Math.ceil(result.totalCount/perPage),
        items:result.items.map(row=>({commentId:row.comment_id,authorChannelId:row.author_channel_id,
          authorDisplayName:row.author_display_name||row.author_display_name_cached||null,authorHandle:row.handle||null,
          authorChannelUrl:row.author_channel_id?"https://www.youtube.com/channel/"+encodeURIComponent(row.author_channel_id):null,
          commentText:row.comment_text,publishedAt:row.published_at,videoId:row.video_id,videoTitle:row.video_title||"",
          videoUrl:"https://www.youtube.com/watch?v="+encodeURIComponent(row.video_id)}))},200,cors);
    }catch(error){console.error("Turso comments list failed",error);return json({ok:false,message:"保存コメント一覧を取得できませんでした。",code:"comments_query_failed"},502,cors)}
  }

  if(url.pathname==="/api/channel-search"&&request.method==="GET"){
    if(!authorized(request,env))return json({ok:false,message:"チャンネル検索には管理者ログインが必要です。"},401,cors);
    if(!rateAllowed(request,"channel-search",5,300000))return json({ok:false,message:"チャンネル検索は5分間に5回までです。"},429,cors);
    const query=(url.searchParams.get("q")||"").trim().slice(0,100);
    if(query.length<2)return json({ok:false,message:"検索語は2文字以上で入力してください。"},400,cors);
    try{
      const registeredRows=await all(env,"SELECT channel_id FROM cf_channels");
      const registered=new Set(registeredRows.map(row=>row.channel_id));
      const found=new Map();let pageToken;
      for(let pageNo=0;pageNo<3&&found.size<25;pageNo++){
        const page=await youtubeRequest(env,"search",{part:"snippet",type:"channel",q:query,maxResults:25,
          order:"relevance",regionCode:"JP",relevanceLanguage:"ja",pageToken});
        for(const item of page.items||[]){
          const channelId=item.id?.channelId||"";
          if(!channelId||registered.has(channelId)||found.has(channelId))continue;
          found.set(channelId,{channelId,title:item.snippet?.title||"",description:item.snippet?.description||"",
            customUrl:item.snippet?.customUrl||"",thumbnail:item.snippet?.thumbnails?.medium?.url||item.snippet?.thumbnails?.default?.url||"",
            channelUrl:"https://www.youtube.com/channel/"+encodeURIComponent(channelId)});
        }
        pageToken=page.nextPageToken;if(!pageToken)break;
      }
      const items=[...found.values()].slice(0,25);
      return json({ok:true,query,count:items.length,registeredExcluded:registered.size,items,
        notice:"登録済みチャンネルは除外済みです。表示候補は公開情報の検索結果であり、収集許可を示すものではありません。"},200,cors);
    }catch(error){console.error("Turso channel search failed",error);return json({ok:false,message:safeError(error)},502,cors)}
  }

  if(url.pathname==="/api/admin/failed-jobs"&&request.method==="GET"){
    if(!authorized(request,env))return json({ok:false,message:"管理者ログインが必要です。"},401,cors);
    try{return json({ok:true,items:await getFailedJobs(env)},200,cors)}
    catch(error){console.error("Turso failed jobs failed",error);return json({ok:false,message:"失敗ジョブ一覧を取得できませんでした。"},502,cors)}
  }

  if(url.pathname==="/api/admin/retry-failed"&&request.method==="POST"){
    if(!authorized(request,env))return json({ok:false,message:"管理者ログインが必要です。"},401,cors);
    let body;try{body=await request.json()}catch{return json({ok:false,message:"JSON形式が正しくありません。"},400,cors)}
    const id=Number(body.jobId);
    if(!Number.isSafeInteger(id)||id<=0)return json({ok:false,message:"ジョブIDが正しくありません。"},400,cors);
    try{
      const result=await retryFailedJob(env,id);
      if(!result.ok){
        const status=result.reason==="not_found"?404:result.reason==="consent"?403:
          result.reason==="out_of_scope"?409:result.reason==="race"?409:400;
        return json({ok:false,message:"再試行できません: "+result.reason},status,cors);
      }
      DASHBOARD_CACHE.value=null;
      return json({ok:true,message:"失敗ジョブを再試行キューに戻しました。"},200,cors);
    }catch(error){console.error("Turso retry failed",error);return json({ok:false,message:"再試行キューへの登録に失敗しました。"},502,cors)}
  }

  if(url.pathname==="/api/admin/register-batch"&&request.method==="POST"){
    if(!env.ADMIN_API_TOKEN)return json({ok:false,message:"管理者認証を設定してください。"},503,cors);
    if(!authorized(request,env))return json({ok:false,message:"管理者認証に失敗しました。"},401,cors);
    let body;try{body=await request.json()}catch{return json({ok:false,message:"JSON形式が正しくありません。"},400,cors)}
    if(body.permissionConfirmed!==true)return json({ok:false,message:"すべてのチャンネルについて所有者の明示的な許可を確認してください。"},400,cors);
    const input=Array.isArray(body.channels)?body.channels:[];
    if(!input.length||input.length>25)return json({ok:false,message:"一度に登録できる候補は1〜25件です。"},400,cors);
    const unique=[...new Map(input.map(item=>[String(item.channelId||"").trim(),{
      channel_id:String(item.channelId||"").trim(),display_name:String(item.displayName||"").trim()||null
    }])).values()];
    if(unique.some(item=>!validChannelId(item.channel_id)))return json({ok:false,message:"チャンネルIDに不正な形式が含まれています。"},400,cors);
    try{
      const now=new Date().toISOString();
      for(const channel of unique)await registerChannel(env,channel);
      const jobs=unique.map(channel=>({channel_id:channel.channel_id,status:"queued",job_type:"channel_videos",cursor:null,items_processed:0}));
      await createJobs(env,jobs);
      await recordQueueEvent(env,"enqueued",jobs.length,"register-batch");
      DASHBOARD_CACHE.value=null;
      return json({ok:true,registered:unique.length,jobsQueued:jobs.length,message:"許可確認済みチャンネルを一括登録し、収集キューに追加しました。"},201,cors);
    }catch(error){console.error("Turso register batch failed",error);return json({ok:false,message:"一括登録に失敗しました。"},502,cors)}
  }

  if(url.pathname==="/api/admin/register-channel"&&request.method==="POST"){
    if(!env.ADMIN_API_TOKEN)return json({ok:false,message:"管理者認証を設定してください。"},503,cors);
    if(!authorized(request,env))return json({ok:false,message:"管理者認証に失敗しました。"},401,cors);
    let body;try{body=await request.json()}catch{return json({ok:false,message:"JSON形式が正しくありません。"},400,cors)}
    const id=String(body.channelId||"").trim(),name=String(body.displayName||"").trim();
    if(!validChannelId(id))return json({ok:false,message:"チャンネルIDの形式を確認してください。"},400,cors);
    if(body.permissionConfirmed!==true)return json({ok:false,message:"チャンネル所有者本人、または所有者から明示的な収集許可を得ていることを確認してください。"},400,cors);
    try{await registerChannel(env,{channel_id:id,display_name:name||null});DASHBOARD_CACHE.value=null;
      return json({ok:true,message:"許可確認済みチャンネルとして登録しました。続けて収集を開始できます。"},201,cors)}
    catch(error){console.error("Turso channel registration failed",error);return json({ok:false,message:"チャンネルを登録できませんでした。"},502,cors)}
  }

  if(url.pathname==="/api/admin/scan"&&request.method==="POST"){
    if(!env.ADMIN_API_TOKEN)return json({ok:false,message:"管理者認証を設定してください。"},503,cors);
    if(!authorized(request,env))return json({ok:false,message:"管理者認証に失敗しました。"},401,cors);
    let body;try{body=await request.json()}catch{return json({ok:false,message:"JSON形式が正しくありません。"},400,cors)}
    const id=String(body.channelId||"").trim();
    if(!validChannelId(id))return json({ok:false,message:"チャンネルIDの形式を確認してください。"},400,cors);
    try{
      const channel=await first(env,"SELECT consent_status FROM cf_channels WHERE channel_id=?",[id]);
      if(channel?.consent_status!=="verified")return json({ok:false,message:"管理者確認・承認済みチャンネルのみ収集できます。"},403,cors);
      await createJobs(env,[{channel_id:id,status:"queued",job_type:"channel_videos",cursor:null,items_processed:0}]);
      await recordQueueEvent(env,"enqueued",1,"admin-scan");
      DASHBOARD_CACHE.value=null;
      return json({ok:true,message:"動画発見ジョブをキューに追加しました。"},202,cors);
    }catch(error){console.error("Turso scan job create failed",error);return json({ok:false,message:"収集ジョブを作成できませんでした。"},502,cors)}
  }

  if(url.pathname==="/api/internal/tick"&&request.method==="POST"){
    if(!authorized(request,env))return json({ok:false,message:"Unauthorized"},401,cors);
    const runRecovery=url.searchParams.get("recover")==="1";
    if(await quotaBlocked(env))return json({ok:true,processedCount:0,quotaBlocked:true},200,cors);
    let firstResult=null;
    try{firstResult=await processOne(env,{preferChannel:true,runRecovery,skipQuotaCheck:true})}
    catch(error){if(["quotaExceeded","dailyLimitExceeded"].includes(error?.message))return json({ok:true,processedCount:0,quotaBlocked:true},200,cors);
      console.error("priority Turso job failed; continue parallel batch",error)}
    if(firstResult?.error==="missing_secrets")return json({ok:false,message:"Worker secrets are missing"},503,cors);
    const parallel=await Promise.allSettled(Array.from({length:MAX_PARALLEL_COMMENT_JOBS},
      ()=>processOne(env,{preferChannel:false,runRecovery:false,skipQuotaCheck:true})));
    let processedCount=firstResult?.processed?1:0,quotaHit=!!firstResult?.quotaBlocked;
    for(const result of parallel){if(result.status==="fulfilled"){if(result.value?.processed)processedCount++;if(result.value?.quotaBlocked)quotaHit=true}
      else if(["quotaExceeded","dailyLimitExceeded"].includes(result.reason?.message))quotaHit=true;}
    DASHBOARD_CACHE.value=null;
    return json({ok:true,processedCount,quotaBlocked:quotaHit},200,cors);
  }

  if(url.pathname==="/api/admin/run-once"&&request.method==="POST"){
    if(!authorized(request,env))return json({ok:false,message:"管理者認証に失敗しました。"},401,cors);
    try{return json(await processOne(env),200,cors)}
    catch(error){return json({ok:false,message:"収集処理に失敗しました。",error:error.message},500,cors)}
  }

  return json({ok:false,message:"Not found"},404,cors);
}

export default {
  fetch:handle,
  async queue(batch,env,ctx){
    const results=await Promise.allSettled(batch.messages.map(async message=>{
      let outcome="idle";const source=message.body?.source||"queue";
      try{
        const result=await processOne(env,{preferChannel:false,runRecovery:false});
        if(result?.processed)outcome=result.paused?"paused":"processed";
        console.log("Turso queue message consumed",JSON.stringify({source,processed:!!result?.processed,jobId:result?.jobId||null,outcome}));
      }catch(error){outcome=["quotaExceeded","dailyLimitExceeded"].includes(error?.message)?"paused":"failed";
        console.error("Turso queue processing failed",JSON.stringify({source,message:error?.message||String(error)}));}
      await recordQueueEvent(env,outcome,1,source);
    }));
    console.log("Turso queue batch completed",JSON.stringify({messages:batch.messages.length,settled:results.length}));
  },
  async scheduled(event,env,ctx){
    ctx.waitUntil((async()=>{
      console.log("Turso cron heartbeat",JSON.stringify({scheduledTime:event.scheduledTime||null,at:new Date().toISOString()}));
      try{const resumed=await resumeQuotaJobsAfterReset(env);if(resumed)console.log("Turso quota-paused jobs resumed",JSON.stringify({count:resumed,cursorPreserved:true}))}
      catch(error){console.error("Turso quota resume failed",error?.message||String(error))}
      const now=new Date();
      if(now.getUTCHours()===3&&now.getUTCMinutes()<15){
        try{console.log("Turso author refresh",JSON.stringify(await refreshAuthorBatch(env)))}
        catch(error){console.error("Turso author refresh failed",error?.message||String(error))}
      }
      try{const refresh=await scheduleCommentRefreshes(env);if(refresh.queued)console.log("Turso comment refresh jobs queued",JSON.stringify(refresh))}
      catch(error){console.error("Turso comment refresh scheduling failed",error?.message||String(error))}
      let processed=0,quota=false;
      for(let tick=0;tick<MAX_INTERNAL_TICKS_PER_CRON&&!quota;tick++){
        try{
          if(await quotaBlocked(env)){quota=true;break;}
          const priority=await processOne(env,{preferChannel:true,runRecovery:tick===0,skipQuotaCheck:true});
          if(priority.error==="missing_secrets"||!priority.processed){quota=!!priority.quotaBlocked;break;}
          processed++;
          const parallel=await Promise.allSettled(Array.from({length:MAX_PARALLEL_COMMENT_JOBS},
            ()=>processOne(env,{preferChannel:false,runRecovery:false,skipQuotaCheck:true})));
          let didWork=false;
          for(const result of parallel){if(result.status==="fulfilled"&&result.value?.processed){processed++;didWork=true}
            else if(result.status==="rejected"&&["quotaExceeded","dailyLimitExceeded"].includes(result.reason?.message))quota=true;}
          if(!didWork&&parallel.every(result=>result.status==="fulfilled"&&!result.value?.processed))break;
        }catch(error){console.error("Turso cron tick failed",JSON.stringify({tick,message:error?.message||String(error)}));break;}
      }
      console.log("Turso cron summary",JSON.stringify({maxTicks:MAX_INTERNAL_TICKS_PER_CRON,processed,quotaBlocked:quota}));
    })());
  }
};
