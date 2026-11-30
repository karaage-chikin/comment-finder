# Comment Finder

保存済みYouTube公開コメントを投稿者チャンネルIDで検索するWebアプリです。

## 自動収集エンジン

Cloudflare Worker Cron（15分ごと）がキューから1ページずつ処理します。

1. 承認済みチャンネルのUploadsプレイリストを発見
2. 動画をページ単位で取得
3. 動画投稿日が過去5年以内か確認
4. 日本語判定（YouTubeの言語メタデータを優先。未指定時はタイトル・説明文の日本語文字比率で保守的に判定）
5. コメントと返信を最大100件/ページで取得
6. 投稿者チャンネルID・本文・動画IDをSupabaseへUpsert
7. ページトークンをジョブcursorに保存し、次回Cronで続きから再開

YouTube APIの利用枠やコメント無効化・削除・非公開化の状態により取得できない情報があります。API制限に達した場合はジョブエラーとして記録されます。コメント取得対象は、管理者が確認・承認したチャンネルの動画に限定します。

## API
- GET /health
- GET /api/status
- GET /api/connection-test
- GET /api/dashboard
- GET /api/search?authorChannelId=UC...
- POST /api/admin/register-channel (Authorization: Bearer ADMIN_API_TOKEN, body: {"channelId":"UC...","displayName":"...","permissionConfirmed":true}; only owner/explicitly consented channels)
- POST /api/admin/scan (Authorization: Bearer ADMIN_API_TOKEN, body: {"channelId":"UC..."})
- POST /api/admin/run-once (Authorization: Bearer ADMIN_API_TOKEN)

## Secrets
Cloudflare Worker Secrets: YOUTUBE_API_KEY, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_URL, ADMIN_API_TOKEN. ADMIN_API_TOKENは新しいランダムSecretとしてCloudflare側に設定し、ブラウザ/GitHubには絶対に置かないでください。

## Deploy
`wrangler deploy`。Cronは15分間隔です。GitHub Pagesはリポジトリ設定でmain / rootを公開対象にしてください。
