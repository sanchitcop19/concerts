-- Stubs multi-user database (Cloudflare D1 / SQLite).
-- Apply once per environment:
--   wrangler d1 execute stubs --remote --file=schema.sql
-- Local dev:
--   wrangler d1 execute stubs --local --file=schema.sql

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  -- NULL password_hash = account provisioned by Cloudflare Access (SSO), no local password.
  password_hash TEXT,
  password_salt TEXT,
  display_name TEXT NOT NULL DEFAULT '',
  public_slug TEXT UNIQUE,
  is_public INTEGER NOT NULL DEFAULT 0,
  feed_token TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

-- Per-user notification preferences (defaults applied in code when no row exists).
CREATE TABLE IF NOT EXISTS notification_prefs (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  going_reminders INTEGER NOT NULL DEFAULT 1,
  reminder_lead_days INTEGER NOT NULL DEFAULT 1,
  new_show_alerts INTEGER NOT NULL DEFAULT 1,
  tracked_artists TEXT NOT NULL DEFAULT '[]',
  tracked_venues TEXT NOT NULL DEFAULT '[]',
  digest_cadence TEXT NOT NULL DEFAULT 'daily',
  onsale_alerts INTEGER NOT NULL DEFAULT 1,
  alert_cities TEXT NOT NULL DEFAULT '[]',
  last_checked_at INTEGER,
  last_onsale_checked_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- New-show alert dedupe (one email mention per user+event, ever).
CREATE TABLE IF NOT EXISTS notifications_sent (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dedupe_key TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT '',
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, dedupe_key)
);

-- Externally populated events (e.g. Bandsintown via scripts/populate-bandsintown.mjs),
-- merged into Discover deduped against the live sources. Payload is a normalized candidate.
CREATE TABLE IF NOT EXISTS external_events (
  source TEXT NOT NULL,
  external_id TEXT NOT NULL,
  metro_key TEXT NOT NULL,
  date TEXT NOT NULL,
  payload TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (source, external_id)
);
CREATE INDEX IF NOT EXISTS idx_external_events_metro_date ON external_events(metro_key, date);

-- Day-before reminder dedupe (one email per user+show+date).
CREATE TABLE IF NOT EXISTS reminders_sent (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  identity_key TEXT NOT NULL,
  show_date TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, identity_key, show_date)
);

-- One active email sign-in code per email (hashed, 10-minute expiry, max 5 tries).
CREATE TABLE IF NOT EXISTS email_codes (
  email TEXT PRIMARY KEY COLLATE NOCASE,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

-- One connected calendar feed per user. The feed URL is a credential, so it is
-- stored AES-GCM encrypted (FEED_ENCRYPTION_KEY), never returned to clients.
CREATE TABLE IF NOT EXISTS calendar_connections (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  label TEXT NOT NULL DEFAULT '',
  feed_url_encrypted TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_synced_at INTEGER,
  last_status TEXT NOT NULL DEFAULT '',
  last_counts TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Spotify connection per user (tokens AES-GCM encrypted like calendar links).
CREATE TABLE IF NOT EXISTS spotify_tokens (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  spotify_user_id TEXT NOT NULL DEFAULT '',
  display_name TEXT NOT NULL DEFAULT '',
  access_token_enc TEXT NOT NULL,
  refresh_token_enc TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL DEFAULT 0,
  top_artists TEXT NOT NULL DEFAULT '[]',
  top_genres TEXT NOT NULL DEFAULT '[]',
  scopes TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

-- Per-show decisions from browsing: interested | going | hidden.
-- identity_key is "<source>:<externalId>" or the concert dedupe fingerprint.
CREATE TABLE IF NOT EXISTS show_decisions (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  identity_key TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('interested', 'going', 'hidden')),
  snapshot TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, identity_key)
);

-- Spotify "setlist playlist" created for a concert (one per user+concert, reused).
CREATE TABLE IF NOT EXISTS setlist_playlists (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  concert_id TEXT NOT NULL REFERENCES concerts(id) ON DELETE CASCADE,
  spotify_playlist_id TEXT NOT NULL,
  playlist_url TEXT NOT NULL,
  song_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, concert_id)
);

-- 6-hour cache of each user's recommendation payload (seeds+cities keyed),
-- so we don't burn Ticketmaster quota on every page load.
CREATE TABLE IF NOT EXISTS recommendations_cache (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cache_key TEXT NOT NULL,
  payload TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, cache_key)
);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at INTEGER NOT NULL
);

-- One row per concert a user saved, deduped per user by dedupe_key
-- (source URL when known, else date|artists|venue fingerprint — see src/index.js).
CREATE TABLE IF NOT EXISTS concerts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dedupe_key TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  external_id TEXT NOT NULL DEFAULT '',
  date TEXT NOT NULL,
  bands TEXT NOT NULL DEFAULT '[]',
  title TEXT NOT NULL DEFAULT '',
  venue TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '',
  country TEXT NOT NULL DEFAULT '',
  place TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  start_time TEXT NOT NULL DEFAULT '',
  doors_time TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'past',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(user_id, dedupe_key)
);
CREATE INDEX IF NOT EXISTS idx_concerts_user_date ON concerts(user_id, date DESC);
