import { randomBytes, randomUUID } from 'node:crypto';
import type { PimSqliteStore } from '../../services/pim-core/src/sqlite-store.js';

export type RecurrenceFrequency = 'DAILY' | 'WEEKLY' | 'MONTHLY';
export type WeekdayCode = 'SU' | 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA';

export interface RecurrenceRule {
  freq: RecurrenceFrequency;
  interval?: number;
  count?: number;
  until?: string; // ISO 8601
  byDay?: WeekdayCode[];
}

export interface EventAttendee {
  email: string;
  name?: string;
  partstat?: 'NEEDS-ACTION' | 'ACCEPTED' | 'DECLINED' | 'TENTATIVE';
}

export interface LiveKitMeetingInfo {
  provider: 'livekit';
  roomName: string;
  joinUrl: string;
}

export interface QuantMeetAttachment {
  provider: 'livekit';
  roomName: string;
  joinUrl: string;
  sipDialIn?: string;
  hostUserId: string;
  attachedAt: string;
  passcodeProtected?: boolean;
  metadata?: Record<string, unknown>;
}

export type QuantMeetInviteHook = (event: CalendarEvent) => QuantMeetAttachment;

export interface CalendarRecord {
  id: string;
  ownerUserId: string;
  name: string;
  color: string;
  isDefault: boolean;
  visible: boolean;
  shares: Array<{ email: string; permission: 'view' | 'edit' }>;
  createdAt: string;
  updatedAt: string;
}

export interface CalendarEvent {
  id: string;
  uid: string;
  calendarId: string;
  ownerUserId: string;
  summary: string;
  description?: string;
  location?: string;
  start: string; // ISO 8601 with explicit offset or Z
  end: string; // ISO 8601 with explicit offset or Z
  timezone: string; // IANA timezone (e.g. 'Asia/Kolkata', 'America/New_York', 'UTC')
  isAllDay?: boolean;
  attendees: EventAttendee[];
  organizer?: { email: string; name?: string };
  rrule?: RecurrenceRule;
  exdates?: string[]; // ISO 8601 UTC timestamps excluded from recurrence series
  conference?: LiveKitMeetingInfo;
  quantMeetAttachment?: QuantMeetAttachment;
  status: 'CONFIRMED' | 'TENTATIVE' | 'CANCELLED';
  sequence?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateCalendarEventRequest {
  ownerUserId: string;
  calendarId?: string;
  uid?: string;
  summary: string;
  description?: string;
  location?: string;
  start: string;
  end: string;
  timezone?: string;
  isAllDay?: boolean;
  attendees?: EventAttendee[];
  organizer?: { email: string; name?: string };
  rrule?: RecurrenceRule;
  exdates?: string[];
  includeLiveKitMeeting?: boolean;
  status?: 'CONFIRMED' | 'TENTATIVE' | 'CANCELLED';
}

export interface UpdateCalendarEventRequest {
  summary?: string;
  description?: string;
  location?: string;
  start?: string;
  end?: string;
  timezone?: string;
  isAllDay?: boolean;
  attendees?: EventAttendee[];
  rrule?: RecurrenceRule | null;
  exdates?: string[];
  status?: 'CONFIRMED' | 'TENTATIVE' | 'CANCELLED';
  includeLiveKitMeeting?: boolean;
}

export interface EventOccurrence {
  eventId: string;
  summary: string;
  startMs: number;
  endMs: number;
  startIso: string;
  endIso: string;
  timezone: string;
  isRecurringInstance: boolean;
  occurrenceIndex: number;
  conferenceUrl?: string;
}

export interface TimeInterval {
  startIso: string;
  endIso: string;
  durationMinutes: number;
}

export interface CalendarConflict {
  eventAId: string;
  eventASummary: string;
  eventBId: string;
  eventBSummary: string;
  overlapStartIso: string;
  overlapEndIso: string;
}

export interface FreeBusyQuery {
  ownerUserId: string;
  windowStart: string;
  windowEnd: string;
  timezone?: string;
  slotDurationMinutes?: number;
  calendarId?: string;
}

export interface FreeBusyResult {
  ownerUserId: string;
  timezone: string;
  windowStartIso: string;
  windowEndIso: string;
  occurrences: EventOccurrence[];
  busySlots: TimeInterval[];
  freeSlots: TimeInterval[];
  conflicts: CalendarConflict[];
}

export interface IcsImportResult {
  importedCount: number;
  createdCount: number;
  updatedCount: number;
  events: CalendarEvent[];
}

export class CalendarEngineError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(code: string, message: string, statusCode: number) {
    super(message);
    this.name = 'CalendarEngineError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const WEEKDAY_INDEX: Record<WeekdayCode, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

const MAX_RRULE_EXPANSION_INSTANCES = 500;
const dtfCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = dtfCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    dtfCache.set(timeZone, fmt);
  }
  return fmt;
}

function validateTimezone(tz: string): void {
  try {
    getFormatter(tz);
  } catch {
    throw new CalendarEngineError('INVALID_TIMEZONE', `Unknown IANA timezone '${tz}'`, 400);
  }
}

function parseIsoTimestampMs(iso: string, label: string): number {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) {
    throw new CalendarEngineError(
      'INVALID_TIMESTAMP',
      `Invalid ISO-8601 timestamp for ${label}: '${iso}'`,
      400,
    );
  }
  return parsed;
}

interface ZonedWallClock {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  hour: number; // 0..23
  minute: number;
  second: number;
  ms: number;
}

function getZonedWallClock(utcMs: number, timeZone: string): ZonedWallClock {
  const d = new Date(utcMs);
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') {
    return {
      year: d.getUTCFullYear(),
      month: d.getUTCMonth() + 1,
      day: d.getUTCDate(),
      hour: d.getUTCHours(),
      minute: d.getUTCMinutes(),
      second: d.getUTCSeconds(),
      ms: d.getUTCMilliseconds(),
    };
  }
  const parts = getFormatter(timeZone).formatToParts(d);
  const map: Record<string, number> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = Number(p.value);
    }
  }
  const hourRaw = map.hour ?? 0;
  return {
    year: map.year ?? d.getUTCFullYear(),
    month: map.month ?? d.getUTCMonth() + 1,
    day: map.day ?? d.getUTCDate(),
    hour: hourRaw === 24 ? 0 : hourRaw,
    minute: map.minute ?? 0,
    second: map.second ?? 0,
    ms: d.getUTCMilliseconds(),
  };
}

function getTimeZoneOffsetMs(utcMs: number, timeZone: string): number {
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') return 0;
  const z = getZonedWallClock(utcMs, timeZone);
  const asUtc = Date.UTC(z.year, z.month - 1, z.day, z.hour, z.minute, z.second, 0);
  const roundedUtc = Math.floor(utcMs / 1000) * 1000;
  return asUtc - roundedUtc;
}

/**
 * Resolves a local wall-clock date/time in an IANA timezone to exact UTC epoch milliseconds,
 * keeping local wall-clock hour/minute invariant across DST transitions.
 */
function zonedWallClockToUtcMs(wall: ZonedWallClock, timeZone: string): number {
  const naiveUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second, wall.ms);
  if (timeZone === 'UTC' || timeZone === 'Etc/UTC') {
    return naiveUtc;
  }
  const offset1 = getTimeZoneOffsetMs(naiveUtc, timeZone);
  let candidate = naiveUtc - offset1;
  const offset2 = getTimeZoneOffsetMs(candidate, timeZone);
  if (offset2 !== offset1) {
    candidate = naiveUtc - offset2;
  }
  return candidate;
}

function addCalendarDays(year: number, month: number, day: number, deltaDays: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
  };
}

function getCalendarDayOfWeek(year: number, month: number, day: number): number {
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

/**
 * Generates an automatic LiveKit room name & join URL on QuantMeet.
 */
export function generateLiveKitMeetingUrl(
  summary: string,
  baseUrl = 'https://meet.quantrinity.in',
): LiveKitMeetingInfo {
  const slug =
    summary
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 24) || 'quant-meeting';
  const suffix = randomBytes(4).toString('hex');
  const roomName = `qmeet-${slug}-${suffix}`;
  return {
    provider: 'livekit',
    roomName,
    joinUrl: `${baseUrl.replace(/\/$/, '')}/rooms/${roomName}`,
  };
}

export function defaultQuantMeetInviteHook(
  event: Pick<CalendarEvent, 'summary' | 'ownerUserId' | 'conference'>,
  baseUrl = 'https://meet.quantrinity.in',
): QuantMeetAttachment {
  const info = event.conference ?? generateLiveKitMeetingUrl(event.summary, baseUrl);
  return {
    provider: 'livekit',
    roomName: info.roomName,
    joinUrl: info.joinUrl,
    hostUserId: event.ownerUserId,
    attachedAt: new Date().toISOString(),
  };
}

function escapeIcsText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
}

function unescapeIcsText(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      const next = text[i + 1];
      if (next === 'n' || next === 'N') {
        out += '\n';
        i += 1;
        continue;
      }
      if (next === ',' || next === ';' || next === '\\') {
        out += next;
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

function formatIcsUtcDateTime(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}

/**
 * RFC 5545 §3.1 content line folding (75 octets max per line, CRLF + single space).
 */
function foldIcsLine(line: string): string {
  const maxBytes = 75;
  if (Buffer.byteLength(line, 'utf8') <= maxBytes) {
    return line;
  }
  const chunks: string[] = [];
  let current = '';
  let limit = maxBytes;

  for (const ch of line) {
    const candidate = current + ch;
    if (Buffer.byteLength(candidate, 'utf8') > limit) {
      chunks.push(current);
      current = ch;
      limit = maxBytes - 1;
    } else {
      current = candidate;
    }
  }
  if (current) {
    chunks.push(current);
  }
  return chunks.join('\r\n ');
}

function unfoldIcsLines(rawIcs: string): string[] {
  const normalized = rawIcs.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = normalized.split('\n');
  const unfolded: string[] = [];
  for (const line of rawLines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && unfolded.length > 0) {
      const idx = unfolded.length - 1;
      unfolded[idx] = `${unfolded[idx] ?? ''}${line.slice(1)}`;
    } else if (line.trim().length > 0) {
      unfolded.push(line);
    }
  }
  return unfolded;
}

function formatRRule(rrule: RecurrenceRule): string {
  const parts: string[] = [`FREQ=${rrule.freq}`];
  const interval = rrule.interval ?? 1;
  if (interval > 1) {
    parts.push(`INTERVAL=${interval}`);
  }
  if (rrule.count !== undefined) {
    parts.push(`COUNT=${rrule.count}`);
  }
  if (rrule.until) {
    parts.push(`UNTIL=${formatIcsUtcDateTime(parseIsoTimestampMs(rrule.until, 'rrule.until'))}`);
  }
  if (rrule.byDay && rrule.byDay.length > 0) {
    parts.push(`BYDAY=${rrule.byDay.join(',')}`);
  }
  return parts.join(';');
}

function parseIcsDateTime(raw: string, tzid?: string): { iso: string; isAllDay: boolean } {
  const val = raw.trim();
  // Date-only YYYYMMDD
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(val);
  if (dateOnly) {
    const y = Number(dateOnly[1]);
    const m = Number(dateOnly[2]);
    const d = Number(dateOnly[3]);
    return {
      iso: new Date(Date.UTC(y, m - 1, d, 0, 0, 0, 0)).toISOString(),
      isAllDay: true,
    };
  }

  // Basic RFC5545 YYYYMMDDTHHMMSS(Z?)
  const dtMatch = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(val);
  if (dtMatch) {
    const y = Number(dtMatch[1]);
    const m = Number(dtMatch[2]);
    const d = Number(dtMatch[3]);
    const hh = Number(dtMatch[4]);
    const mm = Number(dtMatch[5]);
    const ss = Number(dtMatch[6]);
    const isUtc = dtMatch[7] === 'Z';
    if (isUtc || !tzid) {
      return {
        iso: new Date(Date.UTC(y, m - 1, d, hh, mm, ss, 0)).toISOString(),
        isAllDay: false,
      };
    }
    validateTimezone(tzid);
    const ms = zonedWallClockToUtcMs(
      { year: y, month: m, day: d, hour: hh, minute: mm, second: ss, ms: 0 },
      tzid,
    );
    return { iso: new Date(ms).toISOString(), isAllDay: false };
  }

  const parsedMs = parseIsoTimestampMs(val, 'ICS date-time');
  return { iso: new Date(parsedMs).toISOString(), isAllDay: false };
}

function parseRRuleString(raw: string): RecurrenceRule {
  const parts = raw
    .trim()
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);
  let freq: RecurrenceFrequency | undefined;
  let interval: number | undefined;
  let count: number | undefined;
  let until: string | undefined;
  let byDay: WeekdayCode[] | undefined;

  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).toUpperCase();
    const val = part.slice(eq + 1).trim();
    if (key === 'FREQ') {
      if (val === 'DAILY' || val === 'WEEKLY' || val === 'MONTHLY') {
        freq = val;
      } else {
        throw new CalendarEngineError('UNSUPPORTED_RRULE', `Unsupported RRULE FREQ '${val}'`, 400);
      }
    } else if (key === 'INTERVAL') {
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1) {
        throw new CalendarEngineError('INVALID_RRULE', `Invalid RRULE INTERVAL '${val}'`, 400);
      }
      interval = n;
    } else if (key === 'COUNT') {
      const n = Number(val);
      if (!Number.isInteger(n) || n < 1) {
        throw new CalendarEngineError('INVALID_RRULE', `Invalid RRULE COUNT '${val}'`, 400);
      }
      count = n;
    } else if (key === 'UNTIL') {
      until = parseIcsDateTime(val).iso;
    } else if (key === 'BYDAY') {
      const days = val
        .split(',')
        .map((d) => d.trim().toUpperCase())
        .filter((d): d is WeekdayCode => d in WEEKDAY_INDEX);
      if (days.length > 0) {
        byDay = days;
      }
    }
  }

  if (!freq) {
    throw new CalendarEngineError('INVALID_RRULE', `RRULE missing FREQ: '${raw}'`, 400);
  }
  return {
    freq,
    ...(interval !== undefined ? { interval } : {}),
    ...(count !== undefined ? { count } : {}),
    ...(until !== undefined ? { until } : {}),
    ...(byDay !== undefined ? { byDay } : {}),
  };
}

/**
 * Serializes a single CalendarEvent into a standards-compliant RFC 5545 `.ics` file.
 */
export function serializeEventToIcs(event: CalendarEvent): string {
  return serializeCalendarToIcs([event]);
}

/**
 * Serializes multiple CalendarEvents into a single RFC 5545 `VCALENDAR` document.
 */
export function serializeCalendarToIcs(events: CalendarEvent[]): string {
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//QuantOS//QuantCalendar 3.0//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
  ];

  for (const ev of events) {
    const startMs = parseIsoTimestampMs(ev.start, 'start');
    const endMs = parseIsoTimestampMs(ev.end, 'end');
    const dtstampMs = parseIsoTimestampMs(ev.updatedAt, 'updatedAt');

    lines.push('BEGIN:VEVENT');
    const uidOut = ev.uid.includes('@') ? ev.uid : `${ev.uid}@calendar.quantrinity.in`;
    lines.push(`UID:${escapeIcsText(uidOut)}`);
    lines.push(`SEQUENCE:${ev.sequence ?? 0}`);
    lines.push(`DTSTAMP:${formatIcsUtcDateTime(dtstampMs)}`);
    lines.push(`DTSTART:${formatIcsUtcDateTime(startMs)}`);
    lines.push(`DTEND:${formatIcsUtcDateTime(endMs)}`);
    lines.push(`SUMMARY:${escapeIcsText(ev.summary)}`);

    if (ev.description) {
      lines.push(`DESCRIPTION:${escapeIcsText(ev.description)}`);
    }
    const location = ev.location ?? ev.quantMeetAttachment?.joinUrl ?? ev.conference?.joinUrl;
    if (location) {
      lines.push(`LOCATION:${escapeIcsText(location)}`);
    }
    const meet = ev.quantMeetAttachment ?? ev.conference;
    if (meet) {
      lines.push(`URL:${meet.joinUrl}`);
      lines.push(`X-QUANT-CONFERENCE-PROVIDER:livekit`);
      lines.push(`X-QUANT-CONFERENCE-ROOM:${meet.roomName}`);
      lines.push(`X-QUANTMEET-JOIN-URL:${meet.joinUrl}`);
      if (ev.quantMeetAttachment) {
        lines.push(
          `ATTACH;FMTTYPE=application/vnd.quant.meet+json:${escapeIcsText(
            JSON.stringify({
              provider: ev.quantMeetAttachment.provider,
              roomName: ev.quantMeetAttachment.roomName,
              joinUrl: ev.quantMeetAttachment.joinUrl,
              hostUserId: ev.quantMeetAttachment.hostUserId,
            }),
          )}`,
        );
      }
    }
    if (ev.rrule) {
      lines.push(`RRULE:${formatRRule(ev.rrule)}`);
    }
    if (ev.exdates && ev.exdates.length > 0) {
      const formattedExdates = ev.exdates.map((ex) =>
        formatIcsUtcDateTime(parseIsoTimestampMs(ex, 'exdate')),
      );
      lines.push(`EXDATE:${formattedExdates.join(',')}`);
    }
    lines.push(`STATUS:${ev.status}`);
    lines.push(`X-QUANT-TIMEZONE:${ev.timezone}`);

    if (ev.organizer) {
      const cn = ev.organizer.name ? `;CN=${escapeIcsText(ev.organizer.name)}` : '';
      lines.push(`ORGANIZER${cn}:mailto:${ev.organizer.email}`);
    }

    for (const attendee of ev.attendees) {
      const cnParam = attendee.name ? `;CN=${escapeIcsText(attendee.name)}` : '';
      const partstat = attendee.partstat ?? 'NEEDS-ACTION';
      lines.push(`ATTENDEE;PARTSTAT=${partstat}${cnParam}:mailto:${attendee.email}`);
    }

    lines.push('END:VEVENT');
  }

  lines.push('END:VCALENDAR');
  return `${lines.map(foldIcsLine).join('\r\n')}\r\n`;
}

export interface ParsedIcsEventInput {
  uid: string;
  summary: string;
  description?: string;
  location?: string;
  start: string;
  end: string;
  timezone: string;
  isAllDay: boolean;
  rrule?: RecurrenceRule;
  exdates: string[];
  attendees: EventAttendee[];
  organizer?: { email: string; name?: string };
  status: 'CONFIRMED' | 'TENTATIVE' | 'CANCELLED';
  sequence: number;
  quantMeetRoomName?: string;
  quantMeetJoinUrl?: string;
}

/**
 * Parses an RFC 5545 VCALENDAR string into structured event definitions.
 */
export function parseIcsToEvents(rawIcs: string): ParsedIcsEventInput[] {
  if (!rawIcs || typeof rawIcs !== 'string' || !rawIcs.includes('BEGIN:VCALENDAR')) {
    throw new CalendarEngineError('INVALID_ICS', 'ICS document must contain BEGIN:VCALENDAR', 400);
  }
  const lines = unfoldIcsLines(rawIcs);
  const events: ParsedIcsEventInput[] = [];

  let inEvent = false;
  let props: Array<{ name: string; params: Record<string, string>; value: string }> = [];

  for (const line of lines) {
    const upper = line.toUpperCase();
    if (upper === 'BEGIN:VEVENT') {
      inEvent = true;
      props = [];
      continue;
    }
    if (upper === 'END:VEVENT') {
      if (inEvent) {
        events.push(buildParsedEvent(props));
      }
      inEvent = false;
      props = [];
      continue;
    }
    if (!inEvent) continue;

    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const header = line.slice(0, colonIdx);
    const value = line.slice(colonIdx + 1);
    const headerParts = header.split(';');
    const name = (headerParts[0] ?? '').trim().toUpperCase();
    const params: Record<string, string> = {};
    for (let i = 1; i < headerParts.length; i++) {
      const part = headerParts[i] ?? '';
      const eq = part.indexOf('=');
      if (eq !== -1) {
        const k = part.slice(0, eq).trim().toUpperCase();
        const v = part.slice(eq + 1).trim().replace(/^"|"$/g, '');
        params[k] = v;
      }
    }
    props.push({ name, params, value });
  }

  return events;
}

function buildParsedEvent(
  props: Array<{ name: string; params: Record<string, string>; value: string }>,
): ParsedIcsEventInput {
  let uid = '';
  let summary = '';
  let description: string | undefined;
  let location: string | undefined;
  let dtstartRaw = '';
  let dtstartTzid: string | undefined;
  let dtendRaw = '';
  let dtendTzid: string | undefined;
  let timezone = 'UTC';
  let rrule: RecurrenceRule | undefined;
  const exdates: string[] = [];
  const attendees: EventAttendee[] = [];
  let organizer: { email: string; name?: string } | undefined;
  let status: 'CONFIRMED' | 'TENTATIVE' | 'CANCELLED' = 'CONFIRMED';
  let sequence = 0;
  let quantMeetRoomName: string | undefined;
  let quantMeetJoinUrl: string | undefined;

  for (const prop of props) {
    switch (prop.name) {
      case 'UID':
        uid = unescapeIcsText(prop.value.trim()).replace(/@calendar\.quantrinity\.in$/i, '');
        break;
      case 'SUMMARY':
        summary = unescapeIcsText(prop.value.trim());
        break;
      case 'DESCRIPTION':
        description = unescapeIcsText(prop.value);
        break;
      case 'LOCATION':
        location = unescapeIcsText(prop.value.trim());
        break;
      case 'DTSTART':
        dtstartRaw = prop.value.trim();
        dtstartTzid = prop.params.TZID;
        if (prop.params.TZID) timezone = prop.params.TZID;
        break;
      case 'DTEND':
        dtendRaw = prop.value.trim();
        dtendTzid = prop.params.TZID;
        break;
      case 'X-QUANT-TIMEZONE':
        timezone = prop.value.trim();
        break;
      case 'RRULE':
        rrule = parseRRuleString(prop.value);
        break;
      case 'EXDATE': {
        const tzid = prop.params.TZID;
        for (const item of prop.value.split(',')) {
          const trimmed = item.trim();
          if (trimmed) {
            exdates.push(parseIcsDateTime(trimmed, tzid).iso);
          }
        }
        break;
      }
      case 'ATTENDEE': {
        const email = prop.value.trim().replace(/^mailto:/i, '');
        const partstatRaw = (prop.params.PARTSTAT ?? 'NEEDS-ACTION').toUpperCase();
        const partstat =
          partstatRaw === 'ACCEPTED' || partstatRaw === 'DECLINED' || partstatRaw === 'TENTATIVE'
            ? partstatRaw
            : 'NEEDS-ACTION';
        attendees.push({
          email,
          ...(prop.params.CN ? { name: unescapeIcsText(prop.params.CN) } : {}),
          partstat,
        });
        break;
      }
      case 'ORGANIZER': {
        const email = prop.value.trim().replace(/^mailto:/i, '');
        organizer = {
          email,
          ...(prop.params.CN ? { name: unescapeIcsText(prop.params.CN) } : {}),
        };
        break;
      }
      case 'STATUS': {
        const st = prop.value.trim().toUpperCase();
        if (st === 'CONFIRMED' || st === 'TENTATIVE' || st === 'CANCELLED') {
          status = st;
        }
        break;
      }
      case 'SEQUENCE':
        sequence = Number.parseInt(prop.value.trim(), 10) || 0;
        break;
      case 'X-QUANT-CONFERENCE-ROOM':
        quantMeetRoomName = prop.value.trim();
        break;
      case 'X-QUANTMEET-JOIN-URL':
      case 'URL':
        if (!quantMeetJoinUrl) quantMeetJoinUrl = prop.value.trim();
        break;
      default:
        break;
    }
  }

  if (!dtstartRaw) {
    throw new CalendarEngineError('INVALID_ICS', 'VEVENT is missing DTSTART', 400);
  }
  validateTimezone(timezone);

  const parsedStart = parseIcsDateTime(dtstartRaw, dtstartTzid ?? timezone);
  const parsedEnd = dtendRaw
    ? parseIcsDateTime(dtendRaw, dtendTzid ?? timezone)
    : {
        iso: new Date(Date.parse(parsedStart.iso) + (parsedStart.isAllDay ? 86_400_000 : 1_800_000)).toISOString(),
        isAllDay: parsedStart.isAllDay,
      };

  return {
    uid: uid || `evt_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
    summary: summary || 'Untitled Event',
    description,
    location,
    start: parsedStart.iso,
    end: parsedEnd.iso,
    timezone,
    isAllDay: parsedStart.isAllDay,
    rrule,
    exdates,
    attendees,
    organizer,
    status,
    sequence,
    quantMeetRoomName,
    quantMeetJoinUrl,
  };
}

/**
 * Expands a single or recurring RFC 5545 event (DAILY, WEEKLY, MONTHLY with COUNT/INTERVAL/UNTIL/BYDAY/EXDATE)
 * in the event's IANA timezone into concrete UTC occurrences intersecting `[windowStartIso, windowEndIso]`.
 */
export function expandEventOccurrences(
  event: CalendarEvent,
  windowStartIso: string,
  windowEndIso: string,
): EventOccurrence[] {
  if (event.status === 'CANCELLED') {
    return [];
  }

  const eventTz = event.timezone || 'UTC';
  validateTimezone(eventTz);

  const baseStartMs = parseIsoTimestampMs(event.start, 'event.start');
  const baseEndMs = parseIsoTimestampMs(event.end, 'event.end');
  const durationMs = baseEndMs - baseStartMs;
  const winStartMs = parseIsoTimestampMs(windowStartIso, 'windowStart');
  const winEndMs = parseIsoTimestampMs(windowEndIso, 'windowEnd');

  if (winEndMs < winStartMs) {
    throw new CalendarEngineError('INVALID_WINDOW', 'windowEnd must be after windowStart', 400);
  }

  const exdateMsSet = new Set<number>();
  const exdateDaySet = new Set<string>();
  for (const rawEx of event.exdates ?? []) {
    const trimmed = rawEx.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      exdateDaySet.add(trimmed);
    } else {
      const ms = parseIsoTimestampMs(trimmed, 'exdate');
      exdateMsSet.add(ms);
    }
  }

  const isExcluded = (occStartMs: number): boolean => {
    if (exdateMsSet.has(occStartMs)) return true;
    if (exdateDaySet.size > 0) {
      const wall = getZonedWallClock(occStartMs, eventTz);
      const dayKey = `${wall.year}-${String(wall.month).padStart(2, '0')}-${String(wall.day).padStart(2, '0')}`;
      if (exdateDaySet.has(dayKey)) return true;
    }
    return false;
  };

  const conferenceUrl = event.quantMeetAttachment?.joinUrl ?? event.conference?.joinUrl;
  const occurrences: EventOccurrence[] = [];

  if (!event.rrule) {
    if (!isExcluded(baseStartMs) && baseEndMs > winStartMs && baseStartMs < winEndMs) {
      occurrences.push({
        eventId: event.id,
        summary: event.summary,
        startMs: baseStartMs,
        endMs: baseEndMs,
        startIso: new Date(baseStartMs).toISOString(),
        endIso: new Date(baseEndMs).toISOString(),
        timezone: eventTz,
        isRecurringInstance: false,
        occurrenceIndex: 0,
        conferenceUrl,
      });
    }
    return occurrences;
  }

  const interval = Math.max(1, event.rrule.interval ?? 1);
  const maxCount = event.rrule.count ?? MAX_RRULE_EXPANSION_INSTANCES;
  const untilMs = event.rrule.until
    ? parseIsoTimestampMs(event.rrule.until, 'rrule.until')
    : Number.POSITIVE_INFINITY;
  const hardStopMs = Math.min(untilMs, winEndMs);

  let generatedCount = 0;

  const pushIfValid = (occStartMs: number): boolean => {
    if (occStartMs < baseStartMs) {
      return true;
    }
    if (occStartMs > untilMs || generatedCount >= maxCount || generatedCount >= MAX_RRULE_EXPANSION_INSTANCES) {
      return false;
    }
    const occEndMs = occStartMs + durationMs;
    const idx = generatedCount;
    generatedCount += 1;

    if (!isExcluded(occStartMs) && occEndMs > winStartMs && occStartMs < winEndMs) {
      occurrences.push({
        eventId: event.id,
        summary: event.summary,
        startMs: occStartMs,
        endMs: occEndMs,
        startIso: new Date(occStartMs).toISOString(),
        endIso: new Date(occEndMs).toISOString(),
        timezone: eventTz,
        isRecurringInstance: true,
        occurrenceIndex: idx,
        conferenceUrl,
      });
    }
    return occStartMs <= hardStopMs;
  };

  const baseWall = getZonedWallClock(baseStartMs, eventTz);

  if (event.rrule.freq === 'DAILY') {
    for (let step = 0; generatedCount < maxCount && step < MAX_RRULE_EXPANSION_INSTANCES * 2; step++) {
      const targetDate = addCalendarDays(baseWall.year, baseWall.month, baseWall.day, step * interval);
      const candidate = zonedWallClockToUtcMs(
        {
          ...baseWall,
          year: targetDate.year,
          month: targetDate.month,
          day: targetDate.day,
        },
        eventTz,
      );
      if (candidate > hardStopMs) {
        break;
      }
      if (!pushIfValid(candidate)) {
        break;
      }
    }
  } else if (event.rrule.freq === 'WEEKLY') {
    const baseDow = getCalendarDayOfWeek(baseWall.year, baseWall.month, baseWall.day);
    const byDays =
      event.rrule.byDay && event.rrule.byDay.length > 0
        ? [...new Set(event.rrule.byDay.map((d) => WEEKDAY_INDEX[d]))].sort((a, b) => a - b)
        : [baseDow];

    const weekZeroSunday = addCalendarDays(baseWall.year, baseWall.month, baseWall.day, -baseDow);

    for (let weekStep = 0; generatedCount < maxCount && weekStep < MAX_RRULE_EXPANSION_INSTANCES; weekStep++) {
      const weekSunday = addCalendarDays(
        weekZeroSunday.year,
        weekZeroSunday.month,
        weekZeroSunday.day,
        weekStep * interval * 7,
      );
      const weekStartProbeMs = zonedWallClockToUtcMs(
        { ...baseWall, year: weekSunday.year, month: weekSunday.month, day: weekSunday.day },
        eventTz,
      );
      if (weekStartProbeMs > hardStopMs + 7 * 86_400_000) {
        break;
      }
      for (const dow of byDays) {
        const targetDate = addCalendarDays(weekSunday.year, weekSunday.month, weekSunday.day, dow);
        const candidate = zonedWallClockToUtcMs(
          { ...baseWall, year: targetDate.year, month: targetDate.month, day: targetDate.day },
          eventTz,
        );
        if (candidate < baseStartMs) {
          continue;
        }
        if (candidate > hardStopMs) {
          break;
        }
        if (!pushIfValid(candidate)) {
          return occurrences;
        }
      }
    }
  } else if (event.rrule.freq === 'MONTHLY') {
    for (let step = 0; generatedCount < maxCount && step < MAX_RRULE_EXPANSION_INSTANCES; step++) {
      const monthsToAdd = step * interval;
      const zeroIndexedMonth = (baseWall.month - 1) + monthsToAdd;
      const targetYear = baseWall.year + Math.floor(zeroIndexedMonth / 12);
      const normalizedMonth0 = ((zeroIndexedMonth % 12) + 12) % 12;
      const daysInTargetMonth = new Date(Date.UTC(targetYear, normalizedMonth0 + 1, 0)).getUTCDate();
      const clampedDay = Math.min(baseWall.day, daysInTargetMonth);

      const candidate = zonedWallClockToUtcMs(
        {
          ...baseWall,
          year: targetYear,
          month: normalizedMonth0 + 1,
          day: clampedDay,
        },
        eventTz,
      );
      if (candidate > hardStopMs) {
        break;
      }
      if (!pushIfValid(candidate)) {
        break;
      }
    }
  }

  return occurrences;
}

export interface QuantCalendarEngineOptions {
  meetBaseUrl?: string;
  store?: PimSqliteStore;
  quantMeetHook?: QuantMeetInviteHook;
}

/**
 * Sovereign QuantCalendar Engine supporting RFC 5545 iCalendar (`.ics`) import/export,
 * recurring event expansion with EXDATE + DST safety, cross-timezone conflict / free-busy analysis,
 * QuantMeet invite attachment hooks, and durable node:sqlite WAL persistence.
 */
export class QuantCalendarEngine {
  private readonly calendars = new Map<string, CalendarRecord>();
  private readonly events = new Map<string, CalendarEvent>();
  private readonly meetBaseUrl: string;
  private readonly store?: PimSqliteStore;
  private readonly quantMeetHook: QuantMeetInviteHook;

  constructor(options: QuantCalendarEngineOptions = {}) {
    this.meetBaseUrl = options.meetBaseUrl ?? 'https://meet.quantrinity.in';
    this.store = options.store;
    this.quantMeetHook =
      options.quantMeetHook ?? ((ev) => defaultQuantMeetInviteHook(ev, this.meetBaseUrl));

    if (this.store) {
      for (const cal of this.store.listCalendars()) {
        this.calendars.set(cal.id, cal as CalendarRecord);
      }
      for (const ev of this.store.listCalendarEvents<CalendarEvent>()) {
        this.events.set(ev.id, ev);
      }
    }
  }

  public ensureDefaultCalendar(ownerUserId: string): CalendarRecord {
    const existing = Array.from(this.calendars.values()).find(
      (c) => c.ownerUserId === ownerUserId && c.isDefault,
    );
    if (existing) return structuredClone(existing);
    return this.createCalendar({
      ownerUserId,
      id: `cal_${ownerUserId}_primary`,
      name: 'Calendar',
      color: 'blue',
      isDefault: true,
    });
  }

  public createCalendar(input: {
    ownerUserId: string;
    id?: string;
    name: string;
    color?: string;
    isDefault?: boolean;
  }): CalendarRecord {
    if (!input.ownerUserId?.trim()) {
      throw new CalendarEngineError('INVALID_REQUEST', 'ownerUserId is required', 400);
    }
    if (!input.name?.trim()) {
      throw new CalendarEngineError('INVALID_REQUEST', 'Calendar name is required', 400);
    }
    const now = new Date().toISOString();
    const cal: CalendarRecord = {
      id: input.id ?? `cal_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      ownerUserId: input.ownerUserId,
      name: input.name.trim(),
      color: input.color ?? 'blue',
      isDefault: input.isDefault ?? false,
      visible: true,
      shares: [],
      createdAt: now,
      updatedAt: now,
    };
    this.calendars.set(cal.id, cal);
    this.store?.upsertCalendar(cal);
    return structuredClone(cal);
  }

  public listCalendars(ownerUserId?: string): CalendarRecord[] {
    const list: CalendarRecord[] = [];
    for (const cal of this.calendars.values()) {
      if (!ownerUserId || cal.ownerUserId === ownerUserId) {
        list.push(structuredClone(cal));
      }
    }
    return list;
  }

  public createEvent(request: CreateCalendarEventRequest): CalendarEvent {
    if (!request.ownerUserId?.trim()) {
      throw new CalendarEngineError('INVALID_REQUEST', 'ownerUserId is required', 400);
    }
    if (!request.summary?.trim()) {
      throw new CalendarEngineError('INVALID_REQUEST', 'Event summary is required', 400);
    }

    const timezone = request.timezone ?? 'UTC';
    validateTimezone(timezone);

    const startMs = parseIsoTimestampMs(request.start, 'start');
    const endMs = parseIsoTimestampMs(request.end, 'end');
    if (endMs <= startMs) {
      throw new CalendarEngineError('INVALID_TIME_RANGE', 'Event end time must be after start time', 400);
    }

    if (request.rrule) {
      if (request.rrule.interval !== undefined && (!Number.isInteger(request.rrule.interval) || request.rrule.interval < 1)) {
        throw new CalendarEngineError('INVALID_RRULE', 'RRULE interval must be a positive integer', 400);
      }
      if (request.rrule.count !== undefined && (!Number.isInteger(request.rrule.count) || request.rrule.count < 1)) {
        throw new CalendarEngineError('INVALID_RRULE', 'RRULE count must be a positive integer', 400);
      }
    }

    const exdates = (request.exdates ?? []).map((ex) => {
      const trimmed = ex.trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
      return new Date(parseIsoTimestampMs(trimmed, 'exdate')).toISOString();
    });

    const calendarId = request.calendarId ?? `cal_${request.ownerUserId}_primary`;
    if (!this.calendars.has(calendarId)) {
      this.ensureDefaultCalendar(request.ownerUserId);
    }

    const now = new Date().toISOString();
    const id = `evt_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const uid = request.uid?.trim() || id;

    const event: CalendarEvent = {
      id,
      uid,
      calendarId,
      ownerUserId: request.ownerUserId,
      summary: request.summary.trim(),
      description: request.description,
      location: request.location,
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
      timezone,
      isAllDay: request.isAllDay ?? false,
      attendees: request.attendees ? structuredClone(request.attendees) : [],
      organizer: request.organizer ? structuredClone(request.organizer) : undefined,
      rrule: request.rrule ? structuredClone(request.rrule) : undefined,
      exdates: exdates.length > 0 ? exdates : undefined,
      status: request.status ?? 'CONFIRMED',
      sequence: 0,
      createdAt: now,
      updatedAt: now,
    };

    if (request.includeLiveKitMeeting !== false) {
      const attachment = this.quantMeetHook(event);
      event.quantMeetAttachment = attachment;
      event.conference = {
        provider: attachment.provider,
        roomName: attachment.roomName,
        joinUrl: attachment.joinUrl,
      };
      if (!event.location) {
        event.location = attachment.joinUrl;
      }
    }

    this.events.set(id, event);
    this.store?.upsertCalendarEvent(event);
    return structuredClone(event);
  }

  public updateEvent(eventId: string, patch: UpdateCalendarEventRequest): CalendarEvent {
    const existing = this.events.get(eventId);
    if (!existing) {
      throw new CalendarEngineError('EVENT_NOT_FOUND', `Calendar event '${eventId}' not found`, 404);
    }

    const nextTimezone = patch.timezone ?? existing.timezone;
    validateTimezone(nextTimezone);

    const nextStart = patch.start ? new Date(parseIsoTimestampMs(patch.start, 'start')).toISOString() : existing.start;
    const nextEnd = patch.end ? new Date(parseIsoTimestampMs(patch.end, 'end')).toISOString() : existing.end;
    if (Date.parse(nextEnd) <= Date.parse(nextStart)) {
      throw new CalendarEngineError('INVALID_TIME_RANGE', 'Event end time must be after start time', 400);
    }

    const nextExdates =
      patch.exdates !== undefined
        ? patch.exdates.map((ex) =>
            /^\d{4}-\d{2}-\d{2}$/.test(ex.trim())
              ? ex.trim()
              : new Date(parseIsoTimestampMs(ex, 'exdate')).toISOString(),
          )
        : existing.exdates;

    const updated: CalendarEvent = {
      ...existing,
      summary: patch.summary !== undefined ? patch.summary.trim() : existing.summary,
      description: patch.description !== undefined ? patch.description : existing.description,
      location: patch.location !== undefined ? patch.location : existing.location,
      start: nextStart,
      end: nextEnd,
      timezone: nextTimezone,
      isAllDay: patch.isAllDay !== undefined ? patch.isAllDay : existing.isAllDay,
      attendees: patch.attendees !== undefined ? structuredClone(patch.attendees) : existing.attendees,
      rrule: patch.rrule === null ? undefined : patch.rrule !== undefined ? structuredClone(patch.rrule) : existing.rrule,
      exdates: nextExdates,
      status: patch.status !== undefined ? patch.status : existing.status,
      sequence: (existing.sequence ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };

    if (patch.includeLiveKitMeeting === true && !updated.quantMeetAttachment) {
      const attachment = this.quantMeetHook(updated);
      updated.quantMeetAttachment = attachment;
      updated.conference = {
        provider: attachment.provider,
        roomName: attachment.roomName,
        joinUrl: attachment.joinUrl,
      };
      if (!updated.location) updated.location = attachment.joinUrl;
    }

    this.events.set(eventId, updated);
    this.store?.upsertCalendarEvent(updated);
    return structuredClone(updated);
  }

  public addExdate(eventId: string, exdateIso: string): CalendarEvent {
    const existing = this.events.get(eventId);
    if (!existing) {
      throw new CalendarEngineError('EVENT_NOT_FOUND', `Calendar event '${eventId}' not found`, 404);
    }
    const normalized = /^\d{4}-\d{2}-\d{2}$/.test(exdateIso.trim())
      ? exdateIso.trim()
      : new Date(parseIsoTimestampMs(exdateIso, 'exdate')).toISOString();

    const current = new Set(existing.exdates ?? []);
    current.add(normalized);
    return this.updateEvent(eventId, { exdates: [...current] });
  }

  public deleteEvent(eventId: string): boolean {
    const existed = this.events.delete(eventId);
    if (existed) {
      this.store?.deleteCalendarEvent(eventId);
    }
    return existed;
  }

  public attachQuantMeetInvite(eventId: string, hookOverride?: QuantMeetInviteHook): CalendarEvent {
    const existing = this.events.get(eventId);
    if (!existing) {
      throw new CalendarEngineError('EVENT_NOT_FOUND', `Calendar event '${eventId}' not found`, 404);
    }
    const hook = hookOverride ?? this.quantMeetHook;
    const attachment = hook(existing);
    const updated: CalendarEvent = {
      ...existing,
      quantMeetAttachment: attachment,
      conference: {
        provider: attachment.provider,
        roomName: attachment.roomName,
        joinUrl: attachment.joinUrl,
      },
      location: existing.location ?? attachment.joinUrl,
      sequence: (existing.sequence ?? 0) + 1,
      updatedAt: new Date().toISOString(),
    };
    this.events.set(eventId, updated);
    this.store?.upsertCalendarEvent(updated);
    return structuredClone(updated);
  }

  public getEvent(eventId: string): CalendarEvent | undefined {
    const ev = this.events.get(eventId);
    return ev ? structuredClone(ev) : undefined;
  }

  public listEvents(ownerUserId?: string, calendarId?: string): CalendarEvent[] {
    const out: CalendarEvent[] = [];
    for (const ev of this.events.values()) {
      if (ownerUserId && ev.ownerUserId !== ownerUserId) continue;
      if (calendarId && ev.calendarId !== calendarId) continue;
      out.push(structuredClone(ev));
    }
    return out;
  }

  public exportEventIcs(eventId: string): string {
    const ev = this.events.get(eventId);
    if (!ev) {
      throw new CalendarEngineError('EVENT_NOT_FOUND', `Calendar event '${eventId}' not found`, 404);
    }
    return serializeEventToIcs(ev);
  }

  public exportCalendarIcs(ownerUserId: string, calendarId?: string): string {
    const events = this.listEvents(ownerUserId, calendarId);
    return serializeCalendarToIcs(events);
  }

  public importIcs(
    ownerUserId: string,
    icsText: string,
    options?: { calendarId?: string; includeLiveKitMeeting?: boolean },
  ): IcsImportResult {
    if (!ownerUserId?.trim()) {
      throw new CalendarEngineError('INVALID_REQUEST', 'ownerUserId is required', 400);
    }
    const parsed = parseIcsToEvents(icsText);
    const imported: CalendarEvent[] = [];
    let createdCount = 0;
    let updatedCount = 0;

    for (const item of parsed) {
      const existing = Array.from(this.events.values()).find(
        (ev) => ev.ownerUserId === ownerUserId && ev.uid === item.uid,
      );

      if (existing) {
        const updated = this.updateEvent(existing.id, {
          summary: item.summary,
          description: item.description,
          location: item.location,
          start: item.start,
          end: item.end,
          timezone: item.timezone,
          isAllDay: item.isAllDay,
          attendees: item.attendees,
          rrule: item.rrule ?? null,
          exdates: item.exdates,
          status: item.status,
        });
        imported.push(updated);
        updatedCount += 1;
      } else {
        const created = this.createEvent({
          ownerUserId,
          calendarId: options?.calendarId,
          uid: item.uid,
          summary: item.summary,
          description: item.description,
          location: item.location,
          start: item.start,
          end: item.end,
          timezone: item.timezone,
          isAllDay: item.isAllDay,
          attendees: item.attendees,
          organizer: item.organizer,
          rrule: item.rrule,
          exdates: item.exdates,
          status: item.status,
          includeLiveKitMeeting:
            options?.includeLiveKitMeeting ?? Boolean(item.quantMeetJoinUrl || item.quantMeetRoomName),
        });
        imported.push(created);
        createdCount += 1;
      }
    }

    return {
      importedCount: imported.length,
      createdCount,
      updatedCount,
      events: imported,
    };
  }

  /**
   * Computes exact occurrences, merged busy slots, available free slots,
   * and overlapping conflicts across all timezones inside the requested window.
   */
  public getFreeBusy(query: FreeBusyQuery): FreeBusyResult {
    const timezone = query.timezone ?? 'UTC';
    validateTimezone(timezone);

    const winStartMs = parseIsoTimestampMs(query.windowStart, 'windowStart');
    const winEndMs = parseIsoTimestampMs(query.windowEnd, 'windowEnd');
    if (winEndMs <= winStartMs) {
      throw new CalendarEngineError('INVALID_WINDOW', 'windowEnd must be after windowStart', 400);
    }

    const occurrences: EventOccurrence[] = [];
    for (const ev of this.events.values()) {
      if (ev.ownerUserId !== query.ownerUserId || ev.status === 'CANCELLED') {
        continue;
      }
      if (query.calendarId && ev.calendarId !== query.calendarId) {
        continue;
      }
      occurrences.push(...expandEventOccurrences(ev, query.windowStart, query.windowEnd));
    }

    occurrences.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

    // Detect pairwise conflicts accurately across timezones (exact UTC epoch overlap)
    const conflicts: CalendarConflict[] = [];
    for (let i = 0; i < occurrences.length; i++) {
      const a = occurrences[i]!;
      for (let j = i + 1; j < occurrences.length; j++) {
        const b = occurrences[j]!;
        if (b.startMs >= a.endMs) {
          break;
        }
        const overlapStart = Math.max(a.startMs, b.startMs);
        const overlapEnd = Math.min(a.endMs, b.endMs);
        if (overlapEnd > overlapStart) {
          conflicts.push({
            eventAId: a.eventId,
            eventASummary: a.summary,
            eventBId: b.eventId,
            eventBSummary: b.summary,
            overlapStartIso: new Date(overlapStart).toISOString(),
            overlapEndIso: new Date(overlapEnd).toISOString(),
          });
        }
      }
    }

    // Merge overlapping intervals clamped to [winStartMs, winEndMs]
    const mergedBusy: Array<{ startMs: number; endMs: number }> = [];
    for (const occ of occurrences) {
      const clampedStart = Math.max(winStartMs, occ.startMs);
      const clampedEnd = Math.min(winEndMs, occ.endMs);
      if (clampedEnd <= clampedStart) {
        continue;
      }
      const last = mergedBusy[mergedBusy.length - 1];
      if (!last || clampedStart > last.endMs) {
        mergedBusy.push({ startMs: clampedStart, endMs: clampedEnd });
      } else {
        last.endMs = Math.max(last.endMs, clampedEnd);
      }
    }

    const busySlots: TimeInterval[] = mergedBusy.map((b) => ({
      startIso: new Date(b.startMs).toISOString(),
      endIso: new Date(b.endMs).toISOString(),
      durationMinutes: Math.round((b.endMs - b.startMs) / 60_000),
    }));

    // Compute complement free intervals and filter by optional minimum slot duration
    const minSlotMs = (query.slotDurationMinutes ?? 1) * 60_000;
    const freeSlots: TimeInterval[] = [];
    let cursor = winStartMs;

    for (const b of mergedBusy) {
      if (b.startMs - cursor >= minSlotMs) {
        freeSlots.push({
          startIso: new Date(cursor).toISOString(),
          endIso: new Date(b.startMs).toISOString(),
          durationMinutes: Math.round((b.startMs - cursor) / 60_000),
        });
      }
      cursor = Math.max(cursor, b.endMs);
    }

    if (winEndMs - cursor >= minSlotMs) {
      freeSlots.push({
        startIso: new Date(cursor).toISOString(),
        endIso: new Date(winEndMs).toISOString(),
        durationMinutes: Math.round((winEndMs - cursor) / 60_000),
      });
    }

    return {
      ownerUserId: query.ownerUserId,
      timezone,
      windowStartIso: new Date(winStartMs).toISOString(),
      windowEndIso: new Date(winEndMs).toISOString(),
      occurrences,
      busySlots,
      freeSlots,
      conflicts,
    };
  }
}
