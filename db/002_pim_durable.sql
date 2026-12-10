-- QuantPIM Durable Schema Upgrade v2 (ADR-001, ADR-004, QW-03)
-- Isolated PostgreSQL schema `quant_pim` — extends 001_init.sql cleanly and idempotently.
-- Covers:
--   1. QuantCalendar: Multi-calendar, RFC 5545 RRULE/EXDATE, QuantMeet attachment hook, Davis CalDAV sync
--   2. QuantContacts: CardDAV vCard 4.0 + privacy-first salted SHA-256 Caller-ID spam graph + user blocklist/allowlist
--   3. Live AI Call Screener: Consent tracking, LiveKit SIP + Pipecat contracts, state machine & voicemails

CREATE SCHEMA IF NOT EXISTS quant_pim;

-- 1. Multi-Calendar Ownership & Sharing
CREATE TABLE IF NOT EXISTS quant_pim.calendars (
  calendar_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT 'blue',
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  visible BOOLEAN NOT NULL DEFAULT TRUE,
  shares_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pim_calendars_owner ON quant_pim.calendars(owner_user_id);

-- 2. Upgrade calendar_events for full RFC 5545 recurrence, EXDATE, ICS UID/SEQUENCE, and QuantMeet attachment
ALTER TABLE quant_pim.calendar_events
  ADD COLUMN IF NOT EXISTS calendar_id TEXT NOT NULL DEFAULT 'primary',
  ADD COLUMN IF NOT EXISTS uid TEXT,
  ADD COLUMN IF NOT EXISTS description TEXT,
  ADD COLUMN IF NOT EXISTS location TEXT,
  ADD COLUMN IF NOT EXISTS is_all_day BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS rrule_json JSONB,
  ADD COLUMN IF NOT EXISTS exdates_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS attendees_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS organizer_json JSONB,
  ADD COLUMN IF NOT EXISTS conference_json JSONB,
  ADD COLUMN IF NOT EXISTS quantmeet_attachment_json JSONB,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'CONFIRMED',
  ADD COLUMN IF NOT EXISTS reminder_minutes INTEGER,
  ADD COLUMN IF NOT EXISTS show_as TEXT NOT NULL DEFAULT 'busy',
  ADD COLUMN IF NOT EXISTS sequence INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS idx_pim_events_owner_uid
  ON quant_pim.calendar_events(owner_user_id, uid)
  WHERE uid IS NOT NULL;

-- 3. Upgrade contacts for full CardDAV vCard 4.0 parity
ALTER TABLE quant_pim.contacts
  ADD COLUMN IF NOT EXISTS uid TEXT,
  ADD COLUMN IF NOT EXISTS structured_name_json JSONB,
  ADD COLUMN IF NOT EXISTS org TEXT,
  ADD COLUMN IF NOT EXISTS title TEXT,
  ADD COLUMN IF NOT EXISTS note TEXT,
  ADD COLUMN IF NOT EXISTS categories_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS rev TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_pim_contacts_owner_uid
  ON quant_pim.contacts(owner_user_id, uid)
  WHERE uid IS NOT NULL;

-- 4. Privacy-Safe Salted-Hash Caller-ID Reputation & Reports (ADR-004)
ALTER TABLE quant_pim.caller_id_reputation
  ADD COLUMN IF NOT EXISTS scam_confidence DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS report_count INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS top_category TEXT,
  ADD COLUMN IF NOT EXISTS verified_business_json JSONB,
  ADD COLUMN IF NOT EXISTS hash_version TEXT NOT NULL DEFAULT 'sha256-salted-v2';

CREATE TABLE IF NOT EXISTS quant_pim.caller_id_reports (
  report_id TEXT PRIMARY KEY,
  phone_sha256 TEXT NOT NULL,
  reporter_user_id TEXT NOT NULL,
  category TEXT NOT NULL,
  reporter_trust_score DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  note TEXT,
  reported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (phone_sha256, reporter_user_id)
);
CREATE INDEX IF NOT EXISTS idx_pim_caller_reports_hash ON quant_pim.caller_id_reports(phone_sha256);

-- 5. Per-User Blocklist & Allowlist (Truecaller-Killer Personal Overrides)
CREATE TABLE IF NOT EXISTS quant_pim.user_phone_rules (
  owner_user_id TEXT NOT NULL,
  phone_sha256 TEXT NOT NULL,
  e164_phone TEXT NOT NULL,
  rule_type TEXT NOT NULL CHECK (rule_type IN ('BLOCK', 'ALLOW')),
  label TEXT,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (owner_user_id, phone_sha256)
);
CREATE INDEX IF NOT EXISTS idx_pim_phone_rules_owner ON quant_pim.user_phone_rules(owner_user_id, rule_type);

-- 6. Explicit Consent Records for Live AI Call Screener
CREATE TABLE IF NOT EXISTS quant_pim.screener_consents (
  owner_user_id TEXT PRIMARY KEY,
  explicit_consent BOOLEAN NOT NULL DEFAULT FALSE,
  disclosure_acknowledged BOOLEAN NOT NULL DEFAULT FALSE,
  recording_retention_days INTEGER NOT NULL DEFAULT 30,
  consent_version TEXT NOT NULL DEFAULT 'v2',
  consented_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 7. Upgrade call_sessions for v2 State Machine + LiveKit SIP / Pipecat Contracts + Consent
ALTER TABLE quant_pim.call_sessions
  ADD COLUMN IF NOT EXISTS sip_call_id TEXT,
  ADD COLUMN IF NOT EXISTS user_display_name TEXT NOT NULL DEFAULT 'Quant User',
  ADD COLUMN IF NOT EXISTS from_phone TEXT,
  ADD COLUMN IF NOT EXISTS to_phone TEXT,
  ADD COLUMN IF NOT EXISTS caller_id_json JSONB,
  ADD COLUMN IF NOT EXISTS intent_confidence DOUBLE PRECISION NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS inferred_caller_name TEXT,
  ADD COLUMN IF NOT EXISTS voicemail_summary TEXT,
  ADD COLUMN IF NOT EXISTS voicemail_json JSONB,
  ADD COLUMN IF NOT EXISTS explicit_consent_granted BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS consent_timestamp TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS livekit_sip_json JSONB,
  ADD COLUMN IF NOT EXISTS pipecat_pipeline_json JSONB,
  ADD COLUMN IF NOT EXISTS latest_directive_json JSONB,
  ADD COLUMN IF NOT EXISTS state_history_json JSONB NOT NULL DEFAULT '[]'::jsonb;

CREATE INDEX IF NOT EXISTS idx_pim_call_sessions_owner_state
  ON quant_pim.call_sessions(owner_user_id, state, created_at DESC);

-- 8. Screened Voicemails (R2 Retention-Bounded Audio + AI Summary)
CREATE TABLE IF NOT EXISTS quant_pim.voicemails (
  voicemail_id TEXT PRIMARY KEY,
  call_id TEXT NOT NULL REFERENCES quant_pim.call_sessions(call_id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL,
  from_phone TEXT NOT NULL,
  from_phone_sha256 TEXT NOT NULL,
  summary TEXT NOT NULL,
  transcript_text TEXT NOT NULL,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  audio_object_key TEXT,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pim_voicemails_owner ON quant_pim.voicemails(owner_user_id, created_at DESC);

-- 9. Davis (MIT) / sabre-dav (BSD-3) CalDAV/CardDAV Sync Cursor Metadata
CREATE TABLE IF NOT EXISTS quant_pim.dav_sync_state (
  sync_id TEXT PRIMARY KEY,
  owner_user_id TEXT NOT NULL,
  collection_kind TEXT NOT NULL CHECK (collection_kind IN ('CALDAV', 'CARDDAV')),
  collection_path TEXT NOT NULL,
  sync_token TEXT NOT NULL,
  etag TEXT,
  last_synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (owner_user_id, collection_path)
);

-- 10. Row-Level Security (Fail-Closed Tenant Isolation)
ALTER TABLE quant_pim.calendars ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_pim.calendar_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_pim.contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_pim.user_phone_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_pim.screener_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_pim.call_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_pim.voicemails ENABLE ROW LEVEL SECURITY;
ALTER TABLE quant_pim.dav_sync_state ENABLE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'calendars',
    'calendar_events',
    'contacts',
    'user_phone_rules',
    'screener_consents',
    'call_sessions',
    'voicemails',
    'dav_sync_state'
  ]
  LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
      WHERE schemaname = 'quant_pim' AND tablename = tbl AND policyname = 'tenant_owner_isolation'
    ) THEN
      EXECUTE format(
        'CREATE POLICY tenant_owner_isolation ON quant_pim.%I USING (owner_user_id = current_setting(''app.current_user'', true)) WITH CHECK (owner_user_id = current_setting(''app.current_user'', true))',
        tbl
      );
    END IF;
  END LOOP;
END
$$;
