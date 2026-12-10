import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export interface PimSqliteStoreOptions {
  /** SQLite file path or ':memory:'. Defaults to ':memory:'. */
  dbPath?: string;
  /** Busy timeout in milliseconds (default 5000). */
  busyTimeoutMs?: number;
}

export interface PersistedRowEnvelope<T> {
  id: string;
  ownerUserId?: string;
  payload: T;
  updatedAt: string;
}

/**
 * Durable node:sqlite WAL persistence engine for QuantPIM (`services/pim-core`).
 * Stores QuantCalendar, QuantContacts, Caller-ID Spam Graph, User Block/Allowlists,
 * Live AI Call Screener sessions, Consents, and Voicemails with zero runtime npm deps.
 */
export class PimSqliteStore {
  public readonly dbPath: string;
  public readonly db: DatabaseSync;
  private closed = false;

  constructor(options: PimSqliteStoreOptions = {}) {
    this.dbPath = options.dbPath ?? ':memory:';
    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }

    const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
    this.db = new DatabaseSync(this.dbPath, { timeout: busyTimeoutMs });

    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = ${Math.max(100, Math.floor(busyTimeoutMs))};
    `);

    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pim_schema_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS calendars (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        name TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT 'blue',
        is_default INTEGER NOT NULL DEFAULT 0,
        visible INTEGER NOT NULL DEFAULT 1,
        shares_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_calendars_owner ON calendars(owner_user_id);

      CREATE TABLE IF NOT EXISTS calendar_events (
        id TEXT PRIMARY KEY,
        calendar_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        uid TEXT NOT NULL,
        summary TEXT NOT NULL,
        start_at TEXT NOT NULL,
        end_at TEXT NOT NULL,
        timezone TEXT NOT NULL DEFAULT 'UTC',
        status TEXT NOT NULL DEFAULT 'CONFIRMED',
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_calendar_events_owner ON calendar_events(owner_user_id, start_at);
      CREATE INDEX IF NOT EXISTS idx_calendar_events_uid ON calendar_events(owner_user_id, uid);

      CREATE TABLE IF NOT EXISTS contacts (
        id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        uid TEXT NOT NULL,
        fn TEXT NOT NULL,
        is_vip INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
        vcard_raw TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_contacts_owner ON contacts(owner_user_id, fn);

      CREATE TABLE IF NOT EXISTS caller_id_trusted (
        owner_user_id TEXT NOT NULL,
        phone_hash TEXT NOT NULL,
        contact_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_user_id, phone_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_caller_trusted_contact ON caller_id_trusted(owner_user_id, contact_id);

      CREATE TABLE IF NOT EXISTS caller_id_businesses (
        phone_hash TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS caller_id_reports (
        id TEXT PRIMARY KEY,
        phone_hash TEXT NOT NULL,
        reporter_user_id TEXT NOT NULL,
        category TEXT NOT NULL,
        reporter_trust_score REAL NOT NULL DEFAULT 1.0,
        note TEXT,
        reported_at TEXT NOT NULL,
        UNIQUE (phone_hash, reporter_user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_caller_reports_hash ON caller_id_reports(phone_hash);

      CREATE TABLE IF NOT EXISTS caller_id_reputation (
        phone_hash TEXT PRIMARY KEY,
        spam_score INTEGER NOT NULL DEFAULT 0,
        scam_confidence REAL NOT NULL DEFAULT 0,
        verdict TEXT NOT NULL DEFAULT 'UNKNOWN',
        report_count INTEGER NOT NULL DEFAULT 0,
        unique_reporter_count INTEGER NOT NULL DEFAULT 0,
        top_category TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS user_phone_rules (
        owner_user_id TEXT NOT NULL,
        phone_hash TEXT NOT NULL,
        e164_phone TEXT NOT NULL,
        rule_type TEXT NOT NULL CHECK (rule_type IN ('BLOCK', 'ALLOW')),
        label TEXT,
        reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (owner_user_id, phone_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_user_phone_rules_owner ON user_phone_rules(owner_user_id, rule_type);

      CREATE TABLE IF NOT EXISTS screener_consents (
        owner_user_id TEXT PRIMARY KEY,
        explicit_consent INTEGER NOT NULL DEFAULT 0,
        disclosure_acknowledged INTEGER NOT NULL DEFAULT 0,
        recording_retention_days INTEGER NOT NULL DEFAULT 30,
        consent_version TEXT NOT NULL DEFAULT 'v2',
        consented_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS call_sessions (
        call_id TEXT PRIMARY KEY,
        owner_user_id TEXT NOT NULL,
        from_phone_hash TEXT NOT NULL,
        state TEXT NOT NULL,
        explicit_consent_granted INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_call_sessions_owner ON call_sessions(owner_user_id, created_at);

      CREATE TABLE IF NOT EXISTS voicemails (
        voicemail_id TEXT PRIMARY KEY,
        call_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        from_phone_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_voicemails_owner ON voicemails(owner_user_id, created_at);
    `);

    this.db
      .prepare(
        `INSERT INTO pim_schema_meta (key, value) VALUES ('schema_version', '2')
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run();
  }

  public getJournalMode(): string {
    const row = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined;
    return String(row?.journal_mode ?? '').toLowerCase();
  }

  public checkpoint(): void {
    if (!this.closed && this.dbPath !== ':memory:') {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    }
  }

  public close(): void {
    if (!this.closed) {
      this.checkpoint();
      this.db.close();
      this.closed = true;
    }
  }

  // --- Calendars ---

  public upsertCalendar(cal: {
    id: string;
    ownerUserId: string;
    name: string;
    color: string;
    isDefault: boolean;
    visible: boolean;
    shares: unknown[];
    createdAt: string;
    updatedAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO calendars (id, owner_user_id, name, color, is_default, visible, shares_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           color = excluded.color,
           is_default = excluded.is_default,
           visible = excluded.visible,
           shares_json = excluded.shares_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        cal.id,
        cal.ownerUserId,
        cal.name,
        cal.color,
        cal.isDefault ? 1 : 0,
        cal.visible ? 1 : 0,
        JSON.stringify(cal.shares),
        cal.createdAt,
        cal.updatedAt,
      );
  }

  public listCalendars(ownerUserId?: string): Array<{
    id: string;
    ownerUserId: string;
    name: string;
    color: string;
    isDefault: boolean;
    visible: boolean;
    shares: unknown[];
    createdAt: string;
    updatedAt: string;
  }> {
    const rows = (
      ownerUserId
        ? this.db.prepare('SELECT * FROM calendars WHERE owner_user_id = ? ORDER BY is_default DESC, name ASC').all(ownerUserId)
        : this.db.prepare('SELECT * FROM calendars ORDER BY owner_user_id ASC, is_default DESC, name ASC').all()
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      ownerUserId: String(r.owner_user_id),
      name: String(r.name),
      color: String(r.color),
      isDefault: Number(r.is_default) === 1,
      visible: Number(r.visible) === 1,
      shares: JSON.parse(String(r.shares_json ?? '[]')) as unknown[],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  // --- Calendar Events ---

  public upsertCalendarEvent(ev: {
    id: string;
    calendarId: string;
    ownerUserId: string;
    uid: string;
    summary: string;
    start: string;
    end: string;
    timezone: string;
    status: string;
    createdAt: string;
    updatedAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO calendar_events (id, calendar_id, owner_user_id, uid, summary, start_at, end_at, timezone, status, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           calendar_id = excluded.calendar_id,
           uid = excluded.uid,
           summary = excluded.summary,
           start_at = excluded.start_at,
           end_at = excluded.end_at,
           timezone = excluded.timezone,
           status = excluded.status,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        ev.id,
        ev.calendarId,
        ev.ownerUserId,
        ev.uid,
        ev.summary,
        ev.start,
        ev.end,
        ev.timezone,
        ev.status,
        JSON.stringify(ev),
        ev.createdAt,
        ev.updatedAt,
      );
  }

  public getCalendarEvent<T>(eventId: string): T | undefined {
    const row = this.db
      .prepare('SELECT payload_json FROM calendar_events WHERE id = ?')
      .get(eventId) as { payload_json?: string } | undefined;
    return row?.payload_json ? (JSON.parse(row.payload_json) as T) : undefined;
  }

  public getCalendarEventByUid<T>(ownerUserId: string, uid: string): T | undefined {
    const row = this.db
      .prepare('SELECT payload_json FROM calendar_events WHERE owner_user_id = ? AND uid = ?')
      .get(ownerUserId, uid) as { payload_json?: string } | undefined;
    return row?.payload_json ? (JSON.parse(row.payload_json) as T) : undefined;
  }

  public listCalendarEvents<T>(ownerUserId?: string): T[] {
    const rows = (
      ownerUserId
        ? this.db.prepare('SELECT payload_json FROM calendar_events WHERE owner_user_id = ? ORDER BY start_at ASC').all(ownerUserId)
        : this.db.prepare('SELECT payload_json FROM calendar_events ORDER BY start_at ASC').all()
    ) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as T);
  }

  public deleteCalendarEvent(eventId: string): boolean {
    const res = this.db.prepare('DELETE FROM calendar_events WHERE id = ?').run(eventId);
    return Number(res.changes) > 0;
  }

  // --- Contacts ---

  public upsertContact(contact: {
    id: string;
    ownerUserId: string;
    uid: string;
    fn: string;
    isVip: boolean;
    createdAt: string;
    updatedAt: string;
  }, vcardRaw?: string): void {
    this.db
      .prepare(
        `INSERT INTO contacts (id, owner_user_id, uid, fn, is_vip, payload_json, vcard_raw, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           uid = excluded.uid,
           fn = excluded.fn,
           is_vip = excluded.is_vip,
           payload_json = excluded.payload_json,
           vcard_raw = COALESCE(excluded.vcard_raw, contacts.vcard_raw),
           updated_at = excluded.updated_at`,
      )
      .run(
        contact.id,
        contact.ownerUserId,
        contact.uid,
        contact.fn,
        contact.isVip ? 1 : 0,
        JSON.stringify(contact),
        vcardRaw ?? null,
        contact.createdAt,
        contact.updatedAt,
      );
  }

  public getContact<T>(contactId: string): T | undefined {
    const row = this.db
      .prepare('SELECT payload_json FROM contacts WHERE id = ?')
      .get(contactId) as { payload_json?: string } | undefined;
    return row?.payload_json ? (JSON.parse(row.payload_json) as T) : undefined;
  }

  public listContacts<T>(ownerUserId?: string): T[] {
    const rows = (
      ownerUserId
        ? this.db.prepare('SELECT payload_json FROM contacts WHERE owner_user_id = ? ORDER BY fn ASC').all(ownerUserId)
        : this.db.prepare('SELECT payload_json FROM contacts ORDER BY fn ASC').all()
    ) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as T);
  }

  public deleteContact(contactId: string): boolean {
    const res = this.db.prepare('DELETE FROM contacts WHERE id = ?').run(contactId);
    return Number(res.changes) > 0;
  }

  // --- Caller-ID Graph ---

  public upsertTrustedContact(entry: {
    ownerUserId: string;
    phoneHash: string;
    contactId: string;
  }, updatedAt: string): void {
    this.db
      .prepare(
        `INSERT INTO caller_id_trusted (owner_user_id, phone_hash, contact_id, payload_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner_user_id, phone_hash) DO UPDATE SET
           contact_id = excluded.contact_id,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
      .run(entry.ownerUserId, entry.phoneHash, entry.contactId, JSON.stringify(entry), updatedAt);
  }

  public getTrustedContact<T>(ownerUserId: string, phoneHash: string): T | undefined {
    const row = this.db
      .prepare('SELECT payload_json FROM caller_id_trusted WHERE owner_user_id = ? AND phone_hash = ?')
      .get(ownerUserId, phoneHash) as { payload_json?: string } | undefined;
    return row?.payload_json ? (JSON.parse(row.payload_json) as T) : undefined;
  }

  public listTrustedContacts<T>(): T[] {
    const rows = this.db.prepare('SELECT payload_json FROM caller_id_trusted').all() as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as T);
  }

  public deleteTrustedContactsByContactId(ownerUserId: string, contactId: string): void {
    this.db
      .prepare('DELETE FROM caller_id_trusted WHERE owner_user_id = ? AND contact_id = ?')
      .run(ownerUserId, contactId);
  }

  public upsertVerifiedBusiness(entry: { phoneHash: string; registeredAt: string }): void {
    this.db
      .prepare(
        `INSERT INTO caller_id_businesses (phone_hash, payload_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(phone_hash) DO UPDATE SET
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
      .run(entry.phoneHash, JSON.stringify(entry), entry.registeredAt);
  }

  public getVerifiedBusiness<T>(phoneHash: string): T | undefined {
    const row = this.db
      .prepare('SELECT payload_json FROM caller_id_businesses WHERE phone_hash = ?')
      .get(phoneHash) as { payload_json?: string } | undefined;
    return row?.payload_json ? (JSON.parse(row.payload_json) as T) : undefined;
  }

  public listVerifiedBusinesses<T>(): T[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM caller_id_businesses')
      .all() as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as T);
  }

  public upsertSpamReport(report: {
    id: string;
    phoneHash: string;
    reporterUserId: string;
    category: string;
    reporterTrustScore: number;
    note?: string;
    reportedAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO caller_id_reports (id, phone_hash, reporter_user_id, category, reporter_trust_score, note, reported_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(phone_hash, reporter_user_id) DO UPDATE SET
           id = excluded.id,
           category = excluded.category,
           reporter_trust_score = excluded.reporter_trust_score,
           note = excluded.note,
           reported_at = excluded.reported_at`,
      )
      .run(
        report.id,
        report.phoneHash,
        report.reporterUserId,
        report.category,
        report.reporterTrustScore,
        report.note ?? null,
        report.reportedAt,
      );
  }

  public listSpamReportsByPhoneHash<T>(phoneHash: string): T[] {
    const rows = this.db
      .prepare(
        `SELECT id, phone_hash AS phoneHash, reporter_user_id AS reporterUserId,
                category, reporter_trust_score AS reporterTrustScore, note, reported_at AS reportedAt
         FROM caller_id_reports WHERE phone_hash = ?`,
      )
      .all(phoneHash) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id,
      phoneHash: r.phoneHash,
      reporterUserId: r.reporterUserId,
      category: r.category,
      reporterTrustScore: Number(r.reporterTrustScore),
      ...(r.note != null ? { note: String(r.note) } : {}),
      reportedAt: r.reportedAt,
    })) as T[];
  }

  public listAllSpamReports<T>(): T[] {
    const rows = this.db
      .prepare(
        `SELECT id, phone_hash AS phoneHash, reporter_user_id AS reporterUserId,
                category, reporter_trust_score AS reporterTrustScore, note, reported_at AS reportedAt
         FROM caller_id_reports`,
      )
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id,
      phoneHash: r.phoneHash,
      reporterUserId: r.reporterUserId,
      category: r.category,
      reporterTrustScore: Number(r.reporterTrustScore),
      ...(r.note != null ? { note: String(r.note) } : {}),
      reportedAt: r.reportedAt,
    })) as T[];
  }

  public upsertReputationSnapshot(rep: {
    phoneHash: string;
    spamScore: number;
    scamConfidence: number;
    verdict: string;
    reportCount: number;
    uniqueReporterCount: number;
    topCategory?: string;
    updatedAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO caller_id_reputation (phone_hash, spam_score, scam_confidence, verdict, report_count, unique_reporter_count, top_category, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(phone_hash) DO UPDATE SET
           spam_score = excluded.spam_score,
           scam_confidence = excluded.scam_confidence,
           verdict = excluded.verdict,
           report_count = excluded.report_count,
           unique_reporter_count = excluded.unique_reporter_count,
           top_category = excluded.top_category,
           updated_at = excluded.updated_at`,
      )
      .run(
        rep.phoneHash,
        rep.spamScore,
        rep.scamConfidence,
        rep.verdict,
        rep.reportCount,
        rep.uniqueReporterCount,
        rep.topCategory ?? null,
        rep.updatedAt,
      );
  }

  // --- User Phone Rules (Blocklist / Allowlist) ---

  public upsertUserPhoneRule(rule: {
    ownerUserId: string;
    phoneHash: string;
    e164Phone: string;
    ruleType: 'BLOCK' | 'ALLOW';
    label?: string;
    reason?: string;
    createdAt: string;
    updatedAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO user_phone_rules (owner_user_id, phone_hash, e164_phone, rule_type, label, reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_user_id, phone_hash) DO UPDATE SET
           e164_phone = excluded.e164_phone,
           rule_type = excluded.rule_type,
           label = excluded.label,
           reason = excluded.reason,
           updated_at = excluded.updated_at`,
      )
      .run(
        rule.ownerUserId,
        rule.phoneHash,
        rule.e164Phone,
        rule.ruleType,
        rule.label ?? null,
        rule.reason ?? null,
        rule.createdAt,
        rule.updatedAt,
      );
  }

  public getUserPhoneRule(ownerUserId: string, phoneHash: string): {
    ownerUserId: string;
    phoneHash: string;
    e164Phone: string;
    ruleType: 'BLOCK' | 'ALLOW';
    label?: string;
    reason?: string;
    createdAt: string;
    updatedAt: string;
  } | undefined {
    const r = this.db
      .prepare('SELECT * FROM user_phone_rules WHERE owner_user_id = ? AND phone_hash = ?')
      .get(ownerUserId, phoneHash) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      ownerUserId: String(r.owner_user_id),
      phoneHash: String(r.phone_hash),
      e164Phone: String(r.e164_phone),
      ruleType: String(r.rule_type) as 'BLOCK' | 'ALLOW',
      ...(r.label != null ? { label: String(r.label) } : {}),
      ...(r.reason != null ? { reason: String(r.reason) } : {}),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  public deleteUserPhoneRule(ownerUserId: string, phoneHash: string): boolean {
    const res = this.db
      .prepare('DELETE FROM user_phone_rules WHERE owner_user_id = ? AND phone_hash = ?')
      .run(ownerUserId, phoneHash);
    return Number(res.changes) > 0;
  }

  public listUserPhoneRules(ownerUserId: string, ruleType?: 'BLOCK' | 'ALLOW'): Array<{
    ownerUserId: string;
    phoneHash: string;
    e164Phone: string;
    ruleType: 'BLOCK' | 'ALLOW';
    label?: string;
    reason?: string;
    createdAt: string;
    updatedAt: string;
  }> {
    const rows = (
      ruleType
        ? this.db
            .prepare('SELECT * FROM user_phone_rules WHERE owner_user_id = ? AND rule_type = ? ORDER BY updated_at DESC')
            .all(ownerUserId, ruleType)
        : this.db
            .prepare('SELECT * FROM user_phone_rules WHERE owner_user_id = ? ORDER BY updated_at DESC')
            .all(ownerUserId)
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      ownerUserId: String(r.owner_user_id),
      phoneHash: String(r.phone_hash),
      e164Phone: String(r.e164_phone),
      ruleType: String(r.rule_type) as 'BLOCK' | 'ALLOW',
      ...(r.label != null ? { label: String(r.label) } : {}),
      ...(r.reason != null ? { reason: String(r.reason) } : {}),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  // --- Screener Consents ---

  public upsertScreenerConsent(consent: {
    ownerUserId: string;
    explicitConsent: boolean;
    disclosureAcknowledged: boolean;
    recordingRetentionDays: number;
    consentVersion: string;
    consentedAt: string;
    updatedAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO screener_consents (owner_user_id, explicit_consent, disclosure_acknowledged, recording_retention_days, consent_version, consented_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_user_id) DO UPDATE SET
           explicit_consent = excluded.explicit_consent,
           disclosure_acknowledged = excluded.disclosure_acknowledged,
           recording_retention_days = excluded.recording_retention_days,
           consent_version = excluded.consent_version,
           consented_at = excluded.consented_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        consent.ownerUserId,
        consent.explicitConsent ? 1 : 0,
        consent.disclosureAcknowledged ? 1 : 0,
        consent.recordingRetentionDays,
        consent.consentVersion,
        consent.consentedAt,
        consent.updatedAt,
      );
  }

  public getScreenerConsent(ownerUserId: string): {
    ownerUserId: string;
    explicitConsent: boolean;
    disclosureAcknowledged: boolean;
    recordingRetentionDays: number;
    consentVersion: string;
    consentedAt: string;
    updatedAt: string;
  } | undefined {
    const r = this.db
      .prepare('SELECT * FROM screener_consents WHERE owner_user_id = ?')
      .get(ownerUserId) as Record<string, unknown> | undefined;
    if (!r) return undefined;
    return {
      ownerUserId: String(r.owner_user_id),
      explicitConsent: Number(r.explicit_consent) === 1,
      disclosureAcknowledged: Number(r.disclosure_acknowledged) === 1,
      recordingRetentionDays: Number(r.recording_retention_days),
      consentVersion: String(r.consent_version),
      consentedAt: String(r.consented_at),
      updatedAt: String(r.updated_at),
    };
  }

  // --- Call Sessions & Voicemails ---

  public upsertCallSession(session: {
    callId: string;
    ownerUserId: string;
    fromPhoneHash: string;
    state: string;
    explicitConsent?: boolean;
    createdAt: string;
    updatedAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO call_sessions (call_id, owner_user_id, from_phone_hash, state, explicit_consent_granted, payload_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(call_id) DO UPDATE SET
           state = excluded.state,
           explicit_consent_granted = excluded.explicit_consent_granted,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        session.callId,
        session.ownerUserId,
        session.fromPhoneHash,
        session.state,
        session.explicitConsent ? 1 : 0,
        JSON.stringify(session),
        session.createdAt,
        session.updatedAt,
      );
  }

  public getCallSession<T>(callId: string): T | undefined {
    const row = this.db
      .prepare('SELECT payload_json FROM call_sessions WHERE call_id = ?')
      .get(callId) as { payload_json?: string } | undefined;
    return row?.payload_json ? (JSON.parse(row.payload_json) as T) : undefined;
  }

  public listCallSessions<T>(ownerUserId?: string): T[] {
    const rows = (
      ownerUserId
        ? this.db.prepare('SELECT payload_json FROM call_sessions WHERE owner_user_id = ? ORDER BY created_at ASC').all(ownerUserId)
        : this.db.prepare('SELECT payload_json FROM call_sessions ORDER BY created_at ASC').all()
    ) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as T);
  }

  public upsertVoicemail(vm: {
    voicemailId: string;
    callId: string;
    ownerUserId: string;
    fromPhoneHash: string;
    createdAt: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO voicemails (voicemail_id, call_id, owner_user_id, from_phone_hash, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(voicemail_id) DO UPDATE SET
           payload_json = excluded.payload_json`,
      )
      .run(vm.voicemailId, vm.callId, vm.ownerUserId, vm.fromPhoneHash, JSON.stringify(vm), vm.createdAt);
  }

  public listVoicemails<T>(ownerUserId?: string): T[] {
    const rows = (
      ownerUserId
        ? this.db.prepare('SELECT payload_json FROM voicemails WHERE owner_user_id = ? ORDER BY created_at DESC').all(ownerUserId)
        : this.db.prepare('SELECT payload_json FROM voicemails ORDER BY created_at DESC').all()
    ) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as T);
  }
}
