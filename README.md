# Comment Finder

許可確認済みチャンネルから保存したYouTube公開コメントを検索・一覧表示するWebアプリです。トップページと保存コメント一覧（comments.html）は別ページです。

## 自動収集エンジン

Cloudflare Worker Cron（5分ごと）が1回あたり最大4ジョブを処理します。動画発見を先行し、残り最大3件のコメント取得ジョブを並列実行します。定期更新ジョブも1回につき最大3件を追加します。ジョブ取得はDBの状態を条件にした原子的な更新で確保し、競合時は別ジョブを再選択します。コメント数が0件と確認できた動画はコメント取得ジョブを作らず、投稿者キャッシュの独立バッチとコメント保存を並列化します。

1. 承認済みチャンネルのUploadsプレイリストを発見
2. 動画をページ単位で取得
3. 動画投稿日が過去5年以内か確認
4. 日本語判定（YouTubeの言語メタデータを優先。未指定時はタイトル・説明文の日本語文字比率で保守的に判定）
5. コメントと返信を最大100件/ページで取得
6. 投稿者チャンネルID・本文・動画IDをSupabaseへUpsert
7. ページトークンをジョブcursorに保存し、次回Cronで続きから再開

YouTube APIの利用枠やコメント無効化・削除・非公開化の状態により取得できない情報があります。API制限に達した場合はジョブエラーとして記録されます。コメント取得対象は、管理者が確認・承認したチャンネルの動画に限定します。

## Web pages
- `index.html`: dashboard and admin tools.
- `comments.html`: saved comments list, opened in a separate tab.
- `analytics.html`: collection progress, ETA, speed, daily/weekly history, recent comment collection update history, word/author/video rankings, keyword counts, channel progress, and database size.
- `author.html`: per-commenter saved comment history with pagination.
- `config.js`: shared API base URL for production/staging switching.

## API
- GET /health
- GET /api/status
- GET /api/connection-test
- GET /api/dashboard
- GET /api/analytics?days=30&keyword=...（進捗・収集速度・履歴・ランキング・キーワード集計・DB容量）
- GET /api/updates?limit=50（直近のコメント初回取得・定期更新履歴）
- GET /api/search?authorChannelId=UC...（投稿者別検索・ページング）
- GET /api/comments?page=1&perPage=50&q=...（保存コメント一覧・ページング）
- POST /api/admin/register-channel (Authorization: Bearer ADMIN_API_TOKEN, body: {"channelId":"UC...","displayName":"...","permissionConfirmed":true}; only owner/explicitly consented channels)
- POST /api/admin/scan (Authorization: Bearer ADMIN_API_TOKEN, body: {"channelId":"UC..."})
- GET /api/admin/failed-jobs (Authorization: Bearer ADMIN_API_TOKEN)
- POST /api/admin/retry-failed (Authorization: Bearer ADMIN_API_TOKEN, body: `{"jobId":123}`)
- POST /api/admin/run-once (Authorization: Bearer ADMIN_API_TOKEN)

## Analytics notes

- ETA is an estimate based on recent completed collection jobs and the current queue; newly discovered videos, YouTube quota limits, and disabled comments can change it.
- Collection speed is calculated from completed video-comment jobs in the latest 60 minutes. A quiet interval can display zero even while queued work remains.
- Japanese phrase ranking uses a lightweight character-pattern extractor, not a Japanese morphological dictionary. Treat it as frequent phrases rather than exact linguistic word counts.
- Database size reports PostgreSQL database/table sizes; it is not the same as total disk usage or WAL usage.
- Failed jobs can be retried individually from the admin panel. Only jobs for still-approved channels and in-scope videos are re-queued.

## Security notes
- APIのCORSはGitHub PagesのOriginに限定します。
- 管理者キーはブラウザのメモリ内だけに保持し、sessionStorage/localStorageには保存しません。
- YouTubeチャンネル候補検索は管理者認証必須です。
- 一般検索・一覧APIにはWorker isolate内の簡易レート制限を設けています。これは分散環境全体を横断する厳密な制限ではないため、本番ではCloudflare側のRate Limitingルールも併用してください。
- Supabase Service Role KeyはWorker Secret内にのみ保持し、ブラウザへは公開しません。

## Secrets
Cloudflare Worker Secrets: YOUTUBE_API_KEY, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_URL, ADMIN_API_TOKEN. ADMIN_API_TOKENは新しいランダムSecretとしてCloudflare側に設定し、ブラウザ/GitHubには絶対に置かないでください。

## Deploy
`wrangler deploy`。Cronは5分間隔で、1回あたり最大4ジョブ（動画発見1件を優先し、コメント取得最大3件を並列）を処理します。ハンドル再取得は毎日12:00 JSTごろ、最大50人ずつ実行します。GitHub Pagesはリポジトリ設定でmain / rootを公開対象にしてください。
