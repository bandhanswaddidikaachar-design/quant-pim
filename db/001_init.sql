-- QuantPIM Isolated PostgreSQL Schema (ADR-001)
-- Covers: CardDAV vCard 4.0 Contacts, SHA-256 Caller-ID Spam Graph, LiveKit AI Call Screener, RFC 5545 Calendar
CREATE SCHEMA IF NOT EXISTS quant_pim;

CREATE TABLE IF NOT EXISTS quant_pim.contacts (
  contact_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  phones_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  emails_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_vip BOOLEAN NOT NULL DEFAULT FALSE,
  vcard_raw TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pim_contacts_owner ON quant_pim.contacts(owner_user_id);

CREATE TABLE IF NOT EXISTS quant_pim.caller_id_reputation (
  phone_sha256 TEXT PRIMARY KEY,
  spam_score SMALLINT NOT NULL DEFAULT 0,
  verdict TEXT NOT NULL DEFAULT 'UNKNOWN',
  unique_reporter_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS quant_pim.call_sessions (
  call_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  from_phone_sha256 TEXT NOT NULL,
  room_name TEXT NOT NULL,
  state TEXT NOT NULL,
  detected_intent TEXT NOT NULL DEFAULT 'UNDETERMINED',
  handoff_summary TEXT,
  transcript_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS quant_pim.calendar_events (
  event_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  start_at TIMESTAMPTZ NOT NULL,
  end_at TIMESTAMPTZ NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'UTC',
  rrule TEXT,
  conference_join_url TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pim_events_owner_time ON quant_pim.calendar_events(owner_user_id, start_at);
