# Comment Finder

YouTubeの公開コメントを保存し、取得済みデータをチャンネルIDなどで検索するためのWebアプリです。

## 現在の状態

- `index.html`: 日本語の初期画面とWorker/Supabase接続確認UI
- `worker/worker.js`: Cloudflare Worker API
- `wrangler.toml`: Worker設定
- Supabaseテーブル: `cf_channels`, `cf_videos`, `cf_comments`, `cf_scan_jobs`

## デプロイ

GitHub Pagesを有効にし、`main` ブランチのルートを公開してください。

Cloudflare Workerは `wrangler deploy` でデプロイできます。必要なSecretはCloudflare側で設定し、GitHubには絶対に登録しないでください。

必要なWorker Secret:
- `YOUTUBE_API_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`
- `SUPABASE_URL`（現在はSecretとして登録済み）

## API

- `GET /health` — Worker稼働確認
- `GET /api/status` — 必須設定の有無（値は返しません）
- `GET /api/connection-test` — Supabase REST APIへの読み取り接続確認

## 検索仕様と制約

YouTube Data APIには、YouTube全体から投稿者のチャンネルIDだけでコメントを逆引きするAPIはありません。既知の公開動画からコメントを取得し、そのデータ内で投稿者IDを照合します。検索結果は取得済みデータの範囲に限られます。

本アプリは公開コメントを扱い、API利用規約とプライバシーに配慮します。大量収集や無制限の個人追跡を目的とした機能は提供しません。

## セキュリティ

- Supabase Service Role KeyとYouTube API KeyはCloudflare Worker Secretにのみ保存します。
- ブラウザへSecretを返しません。
- SupabaseテーブルはRLS有効です。認証・権限設計が完成するまで、一般ユーザー向けの読み書きポリシーは追加しません。


## 初回デプロイ手順

### GitHub Pages
1. GitHubでこのリポジトリの **Settings → Pages** を開く。
2. Build and deployment の Source を **Deploy from a branch** にする。
3. Branch を **main**、Folder を **/ (root)** にして Save。
4. 公開先は通常 `https://karaage-chikin.github.io/comment-finder/` です。

### Cloudflare Worker
Workerの既存Secretを維持したまま、Cloudflareに接続した端末でリポジトリを取得してデプロイします。

```bash
npm install -g wrangler
wrangler login
git clone https://github.com/karaage-chikin/comment-finder.git
cd comment-finder
wrangler deploy
```

Cloudflare Dashboardの `comment-finder-api` に登録済みの3つのSecret（`YOUTUBE_API_KEY`、`SUPABASE_SERVICE_ROLE_KEY`、`SUPABASE_URL`）は、値をGitHubへコピーしないでください。デプロイ後、DashboardのWorker Settingsで3つのSecretが残っていることを確認してください。

デプロイ後は次のURLを開いて確認できます。

- `https://comment-finder-api.karaage-chikin-029.workers.dev/health`
- `https://comment-finder-api.karaage-chikin-029.workers.dev/api/status`
- `https://comment-finder-api.karaage-chikin-029.workers.dev/api/connection-test`

注意: この初期段階では、Workerの検索・収集APIはまだ実装していません。接続確認と画面の土台までです。
