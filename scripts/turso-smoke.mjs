import { getTursoClient } from "../worker/turso-db.js";
import { analyticsDashboard } from "../worker/turso-analytics.js";
import { getDashboard, listComments, searchComments } from "../worker/turso-repository.js";

const env = {
  TURSO_DATABASE_URL: process.env.TURSO_DATABASE_URL,
  TURSO_AUTH_TOKEN: process.env.TURSO_AUTH_TOKEN
};
const client = getTursoClient(env);
const tableNames = ["cf_channels","cf_videos","cf_authors","cf_comments","cf_scan_jobs","cf_queue_events"];
const counts = {};
for (const table of tableNames) {
  const result = await client.execute({sql:`SELECT COUNT(*) AS n FROM ${table}`});
  counts[table] = Number(result.rows[0]?.n || 0);
}
const foreignKeys = await client.execute("PRAGMA foreign_key_check");
if (foreignKeys.rows.length) throw new Error("Foreign-key violations: "+foreignKeys.rows.length);
const view = await client.execute("SELECT COUNT(*) AS n FROM cf_author_comment_counts");
const cutoff = new Date(Date.now()-5*365.25*86400000).toISOString();
const dashboard = await getDashboard(env,cutoff,new Date(Date.now()-86400000).toISOString());
const comments = await listComments(env,{page:1,perPage:10});
const sample = await client.execute("SELECT author_channel_id FROM cf_comments WHERE author_channel_id IS NOT NULL LIMIT 1");
let authorSearch = {totalCount:0,items:[]};
if (sample.rows[0]?.author_channel_id) {
  authorSearch = await searchComments(env,{authorChannelId:sample.rows[0].author_channel_id,page:1,perPage:5});
}
const analytics = await analyticsDashboard(env,30,"");
if (!analytics.summary || !Array.isArray(analytics.commentTrend) || !Array.isArray(analytics.words)) {
  throw new Error("Analytics response shape mismatch");
}
console.log(JSON.stringify({
  ok:true,
  counts,
  foreignKeyViolations:foreignKeys.rows.length,
  authorCountViewRows:Number(view.rows[0]?.n||0),
  dashboardCountKeys:Object.keys(dashboard.counts||{}).length,
  commentsReturned:comments.items.length,
  authorSearchReturned:authorSearch.items.length,
  analytics:{days:analytics.days,commentsTotal:analytics.summary.commentsTotal,wordSampleSize:analytics.wordSampleSize},
  readOnly:true
},null,2));
await client.close();
