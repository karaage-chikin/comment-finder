import fs from "node:fs";
const w=fs.readFileSync("worker/worker.js","utf8");
const h=fs.readFileSync("index.html","utf8");
const c=fs.readFileSync("comments.html","utf8");
const j=fs.readFileSync("comments.js","utf8");
const app=fs.readFileSync("app.js","utf8");
const tests=[
 ["comments API",w.includes('u.pathname==="/api/comments"')],
 ["separate new-tab link",h.includes('href="comments.html" target="_blank"')],
 ["comments script",c.includes('src="comments.js"')],
 ["pagination",j.includes("state.totalPages")],
 ["no persisted admin token",!app.includes("sessionStorage.setItem")&&!app.includes("sessionStorage.getItem")],
 ["no automatic channel search",!h.includes("requestSubmit()")],
 ["channel search auth",w.includes("チャンネル検索には管理者ログインが必要です。")],
 ["external homepage script",h.includes('src="app.js"')],
 ["external styles",h.includes('href="style.css"')],
 ["shared API config",h.includes('src="config.js"')&&c.includes('src="config.js"')]
];
for(const [name,ok] of tests){console.log((ok?"PASS ":"FAIL ")+name);if(!ok)process.exitCode=1;}
