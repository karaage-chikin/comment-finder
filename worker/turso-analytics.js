import { all, first } from "./turso-db.js";

const STOP_WORDS = new Set(["です","ます","する","した","して","いる","ある","ない","こと","これ","それ","ため","よう","から","まで","ので","けど","でも","あと","自分","今回","動画","コメント","チャンネル","www","http","https"]);
const DAY_MS = 86400000;
const isoDaysAgo = days => new Date(Date.now() - days * DAY_MS).toISOString();
const number = value => Number(value || 0);

export async function analyticsDashboard(env, requestedDays = 30, requestedKeyword = "") {
  const days = Math.max(7, Math.min(365, Math.trunc(Number(requestedDays) || 30)));
  const keyword = String(requestedKeyword || "").slice(0, 100);
  const collectionCutoff = new Date(Date.now() - 5 * 365.25 * DAY_MS).toISOString();
  const trendCutoff = isoDaysAgo(days);
  const weekCutoff = isoDaysAgo(84);

  const approvedVideos = `FROM cf_videos v JOIN cf_channels ch ON ch.channel_id=v.channel_id
    WHERE ch.consent_status='verified' AND v.published_at>=?`;
  const approvedComments = `FROM cf_comments c JOIN cf_videos v ON v.video_id=c.video_id
    JOIN cf_channels ch ON ch.channel_id=v.channel_id
    WHERE ch.consent_status='verified' AND v.published_at>=?`;

  const [
    videoStats, commentStats, jobStats, speed, dailyComments, dailyJobs,
    weeklyJobs, topAuthors, topVideos, channelRows, keywordCount, recentTexts,
    pageStats
  ] = await Promise.all([
    first(env, `SELECT COUNT(*) AS total,
      SUM(CASE WHEN comments_checked_at IS NOT NULL AND next_page_token IS NULL THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN comments_checked_at IS NULL OR next_page_token IS NOT NULL THEN 1 ELSE 0 END) AS remaining
      ${approvedVideos}`, [collectionCutoff]),
    first(env, `SELECT COUNT(*) AS total,COUNT(DISTINCT c.author_channel_id) AS authors
      ${approvedComments} AND c.author_channel_id IS NOT NULL`, [collectionCutoff]),
    first(env, `SELECT
      SUM(CASE WHEN status='queued' THEN 1 ELSE 0 END) AS queued_jobs,
      SUM(CASE WHEN status='running' THEN 1 ELSE 0 END) AS running_jobs,
      SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed_jobs,
      SUM(CASE WHEN status='queued' AND job_type='video_comments' THEN 1 ELSE 0 END) AS queued_comment_jobs,
      SUM(CASE WHEN status='failed' AND job_type='video_comments' THEN 1 ELSE 0 END) AS failed_comment_jobs
      FROM cf_scan_jobs`),
    first(env, `SELECT COUNT(*) AS completed_jobs_60m,COALESCE(SUM(items_processed),0) AS comments_60m
      FROM cf_scan_jobs WHERE status='completed' AND job_type='video_comments' AND finished_at>=?`, [isoDaysAgo(60/1440)]),
    all(env, `SELECT date(c.published_at) AS day,COUNT(*) AS total
      ${approvedComments} AND c.published_at>=? GROUP BY date(c.published_at) ORDER BY day`, [collectionCutoff,trendCutoff]),
    all(env, `SELECT date(finished_at) AS day,COUNT(*) AS jobs,COALESCE(SUM(items_processed),0) AS comments
      FROM cf_scan_jobs WHERE status='completed' AND job_type='video_comments' AND finished_at>=?
      GROUP BY date(finished_at) ORDER BY day`, [trendCutoff]),
    all(env, `SELECT date(finished_at,'weekday 1','-7 days') AS week,COUNT(*) AS jobs,
      COALESCE(SUM(items_processed),0) AS comments FROM cf_scan_jobs
      WHERE status='completed' AND job_type='video_comments' AND finished_at>=?
      GROUP BY date(finished_at,'weekday 1','-7 days') ORDER BY week`, [weekCutoff]),
    all(env, `SELECT c.author_channel_id AS channel_id,COALESCE(a.display_name,c.author_channel_id) AS display_name,
      a.handle,COUNT(*) AS comment_count
      ${approvedComments} AND c.author_channel_id IS NOT NULL
      GROUP BY c.author_channel_id ORDER BY comment_count DESC LIMIT 20`, [collectionCutoff]),
    all(env, `SELECT c.video_id,MAX(v.title) AS title,COUNT(*) AS comment_count
      ${approvedComments} GROUP BY c.video_id ORDER BY comment_count DESC LIMIT 20`, [collectionCutoff]),
    all(env, `SELECT ch.channel_id,COALESCE(ch.display_name,ch.channel_id) AS display_name,
      COUNT(v.video_id) AS videos_total,
      SUM(CASE WHEN v.comments_checked_at IS NOT NULL AND v.next_page_token IS NULL THEN 1 ELSE 0 END) AS videos_completed,
      SUM(CASE WHEN v.comments_checked_at IS NULL OR v.next_page_token IS NOT NULL THEN 1 ELSE 0 END) AS videos_remaining
      FROM cf_channels ch LEFT JOIN cf_videos v ON v.channel_id=ch.channel_id AND v.published_at>=?
      WHERE ch.consent_status='verified' GROUP BY ch.channel_id,ch.display_name
      ORDER BY videos_remaining DESC,display_name LIMIT 100`, [collectionCutoff]),
    keyword ? first(env, `SELECT COUNT(*) AS total ${approvedComments} AND c.published_at>=? AND lower(c.comment_text) LIKE ?`,
      [collectionCutoff,trendCutoff,"%"+keyword.toLocaleLowerCase("ja-JP")+"%"]) : Promise.resolve({total:null}),
    all(env, `SELECT c.comment_text ${approvedComments} AND c.published_at>=?
      ORDER BY c.published_at DESC LIMIT 30000`, [collectionCutoff,trendCutoff]),
    first(env, "SELECT (SELECT page_count FROM pragma_page_count) * (SELECT page_size FROM pragma_page_size) AS database_bytes")
  ]);

  const wordCounts = new Map();
  for (const row of recentTexts) {
    const matches = String(row.comment_text || "").match(/[ぁ-んァ-ヶ一-龠ー]{2,24}|[A-Za-z][A-Za-z0-9_]{1,}/g) || [];
    for (const token of matches) {
      const word = token.toLowerCase();
      if (word.length < 2 || word.length > 16 || STOP_WORDS.has(word)) continue;
      wordCounts.set(word, (wordCounts.get(word) || 0) + 1);
    }
  }
  const words = [...wordCounts].map(([word,count])=>({word,count}))
    .sort((a,b)=>b.count-a.count || a.word.localeCompare(b.word)).slice(0,30);

  const databaseBytes = number(pageStats?.database_bytes);
  const databasePretty = databaseBytes >= 1024*1024
    ? (databaseBytes/1024/1024).toFixed(2)+" MB"
    : Math.round(databaseBytes/1024)+" KB";

  return {
    days,
    summary: {
      videosTotal:number(videoStats?.total), videosCompleted:number(videoStats?.completed),
      videosRemaining:number(videoStats?.remaining), commentsTotal:number(commentStats?.total),
      authorsTotal:number(commentStats?.authors), queuedJobs:number(jobStats?.queued_jobs),
      runningJobs:number(jobStats?.running_jobs), failedJobs:number(jobStats?.failed_jobs),
      queuedCommentJobs:number(jobStats?.queued_comment_jobs), failedCommentJobs:number(jobStats?.failed_comment_jobs)
    },
    speed: {
      completedJobsLast60m:number(speed?.completed_jobs_60m), commentsLast60m:number(speed?.comments_60m),
      jobsPerMinute:Number((number(speed?.completed_jobs_60m)/60).toFixed(3)),
      commentsPerMinute:Number((number(speed?.comments_60m)/60).toFixed(2))
    },
    commentTrend:dailyComments.map(x=>({date:x.day,count:number(x.total)})),
    collectionDaily:dailyJobs.map(x=>({date:x.day,jobs:number(x.jobs),comments:number(x.comments)})),
    collectionWeekly:weeklyJobs.map(x=>({week:x.week,jobs:number(x.jobs),comments:number(x.comments)})),
    words,
    authors:topAuthors.map(x=>({channelId:x.channel_id,displayName:x.display_name,handle:x.handle,
      commentCount:number(x.comment_count),channelUrl:"https://www.youtube.com/channel/"+x.channel_id})),
    videos:topVideos.map(x=>({videoId:x.video_id,title:x.title,commentCount:number(x.comment_count),
      videoUrl:"https://www.youtube.com/watch?v="+x.video_id})),
    channels:channelRows.map(x=>({channelId:x.channel_id,displayName:x.display_name,
      videosTotal:number(x.videos_total),videosCompleted:number(x.videos_completed),
      videosRemaining:number(x.videos_remaining)})),
    keyword:{query:keyword,count:keyword?number(keywordCount?.total):null},
    storage:{databaseBytes,databasePretty,commentTableBytes:null,videoTableBytes:null,jobTableBytes:null},
    wordSampleSize:recentTexts.length
  };
}
