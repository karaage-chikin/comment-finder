-- Comment Finder: Turso/libSQL foundation schema
-- Dates are stored as ISO-8601 UTC TEXT to preserve PostgreSQL timestamptz values.
-- Apply this file to the NEW Turso database only. It does not alter Supabase.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS cf_channels (
  channel_id TEXT PRIMARY KEY,
  display_name TEXT,
  consent_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (consent_status IN ('pending','verified','revoked')),
  verification_method TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS cf_videos (
  video_id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES cf_channels(channel_id),
  title TEXT NOT NULL,
  published_at TEXT,
  discovered_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  comments_checked_at TEXT,
  next_page_token TEXT,
  language_code TEXT,
  language_source TEXT,
  language_checked_at TEXT
);

CREATE TABLE IF NOT EXISTS cf_comments (
  comment_id TEXT PRIMARY KEY,
  video_id TEXT NOT NULL REFERENCES cf_videos(video_id),
  author_channel_id TEXT,
  author_display_name TEXT,
  comment_text TEXT NOT NULL,
  published_at TEXT,
  updated_at TEXT,
  source TEXT NOT NULL DEFAULT 'youtube_data_api',
  collected_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS cf_authors (
  channel_id TEXT PRIMARY KEY,
  handle TEXT,
  display_name TEXT,
  fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS cf_scan_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  channel_id TEXT REFERENCES cf_channels(channel_id),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','completed','paused','failed')),
  job_type TEXT NOT NULL
    CHECK (job_type IN ('channel_videos','video_comments','consented_channel_match')),
  cursor TEXT,
  items_processed INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  started_at TEXT,
  finished_at TEXT,
  queued_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  available_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  attempt_count INTEGER NOT NULL DEFAULT 0
);

-- Queue event counters used by the analytics dashboard.
CREATE TABLE IF NOT EXISTS cf_queue_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL CHECK (event_type IN ('enqueued','processed','failed','idle','paused')),
  source TEXT NOT NULL DEFAULT 'queue',
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE INDEX IF NOT EXISTS cf_authors_handle_lower_idx
  ON cf_authors(lower(handle)) WHERE handle IS NOT NULL AND handle <> '';
CREATE INDEX IF NOT EXISTS cf_comments_analytics_author_video_idx
  ON cf_comments(author_channel_id, video_id);
CREATE INDEX IF NOT EXISTS cf_comments_author_published_idx
  ON cf_comments(author_channel_id, published_at DESC);
CREATE INDEX IF NOT EXISTS cf_comments_published_at_idx
  ON cf_comments(published_at DESC);
CREATE INDEX IF NOT EXISTS cf_comments_video_published_idx
  ON cf_comments(video_id, published_at DESC);
CREATE INDEX IF NOT EXISTS cf_scan_jobs_channel_status_created_idx
  ON cf_scan_jobs(channel_id, status, created_at);
CREATE INDEX IF NOT EXISTS cf_scan_jobs_claim_queue_idx
  ON cf_scan_jobs(job_type, queued_at, created_at, available_at)
  WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS cf_scan_jobs_ready_queue_idx
  ON cf_scan_jobs(status, available_at, queued_at, created_at)
  WHERE status = 'queued';
CREATE INDEX IF NOT EXISTS cf_scan_jobs_status_created_idx
  ON cf_scan_jobs(status, created_at);
CREATE INDEX IF NOT EXISTS cf_videos_channel_published_idx
  ON cf_videos(channel_id, published_at DESC);
CREATE INDEX IF NOT EXISTS cf_queue_events_created_at_idx
  ON cf_queue_events(created_at DESC);

CREATE VIEW IF NOT EXISTS cf_author_comment_counts AS
SELECT c.author_channel_id, COUNT(*) AS comment_count
FROM cf_comments AS c
JOIN cf_videos AS v ON v.video_id = c.video_id
JOIN cf_channels AS ch ON ch.channel_id = v.channel_id
WHERE c.author_channel_id IS NOT NULL AND ch.consent_status = 'verified'
GROUP BY c.author_channel_id;
