# Comment Finder

YouTubeの公開コメントを段階的に保存し、投稿者チャンネルIDから検索するWebアプリです。

## 現在の構成

- `index.html`: 検索画面、収集状況ダッシュボード、収集ルール表示
- `worker/worker.js`: Cloudflare Worker API
- `wrangler.toml`: Worker設定
- Supabase: `cf_channels`, `cf_videos`, `cf_comments`, `cf_scan_jobs`

## 検索

`GET /api/search?authorChannelId=UC...` は保存済みコメントから投稿者IDで検索し、コメント本文・動画タイトル・動画ID・YouTube動画URLを返します。承認済みチャンネルの動画に関連付けられたコメントだけが検索結果になります。

## ダッシュボード

`GET /api/dashboard` は承認済みチャンネル数、過去5年以内の動画数、コメント数、収集待ち・実行中・失敗ジョブ数を集計します。

## 自動収集の条件

- 動画投稿日が実行時点から過去5年以内
- 日本語と判定できる動画
- チャンネル所有者の確認・収集同意が管理者によって確認済み
- YouTube Data APIの利用枠・レート制限の範囲内

動画の言語はYouTubeの `defaultLanguage` / `defaultAudioLanguage` を優先し、欠けている場合はタイトル・説明文の補助判定を使用します。コメントはページ単位で取得し、ページトークンを保存して再開可能にします。コメントIDと動画IDで重複を防ぎます。

**注意:** 現在のWorkerには検索・ダッシュボード・接続確認・承認済みチャンネルへの収集ジョブ登録APIまで実装しています。YouTubeから動画・コメントを実際にページング収集するスケジューラーは次の実装段階です。未実装の自動収集が動作中であるとは表示しません。

## API

- `GET /health`
- `GET /api/status`
- `GET /api/connection-test`
- `GET /api/dashboard`
- `GET /api/search?authorChannelId=UC...`
- `POST /api/admin/scan` (管理者認証必須、承認済みチャンネルのみ)

## Worker Secrets

Cloudflare Workerに以下を設定します。値はGitHubに登録しないでください。

- `YOUTUBE_API_KEY`
- `SUPABASE_SERVICE_ROLE_KEY`
- `SUPABASE_URL`
- `ADMIN_API_TOKEN` (管理API用の新しいSecret。未設定なら収集ジョブ登録は無効)

`ADMIN_API_TOKEN` はCloudflare DashboardのWorker `comment-finder-api` → Settings → Variables and Secrets → Add → Secret から登録します。十分に長いランダム値を設定し、ブラウザに埋め込まないでください。

## デプロイ

GitHub Pages: Settings → Pages → Deploy from a branch → main / root。

Worker: リポジトリのルートで `wrangler deploy`。既存SecretはCloudflare側に保持し、GitHubへコピーしないでください。

## セキュリティ

SupabaseのRLSは有効です。ブラウザからService Role Keyへアクセスさせず、Worker経由でのみデータベースへアクセスします。収集対象の承認状態は `cf_channels.consent_status = 'verified'` で判定します。
