import { randomBytes, randomUUID } from 'node:crypto';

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

export interface CalendarEvent {
  id: string;
  calendarId: string;
  ownerUserId: string;
  summary: string;
  description?: string;
  location?: string;
  start: string; // ISO 8601 with explicit offset or Z
  end: string; // ISO 8601 with explicit offset or Z
  timezone: string; // IANA timezone (e.g. 'Asia/Kolkata', 'America/New_York', 'UTC')
  attendees: EventAttendee[];
  rrule?: RecurrenceRule;
  conference?: LiveKitMeetingInfo;
  status: 'CONFIRMED' | 'TENTATIVE' | 'CANCELLED';
  createdAt: string;
  updatedAt: string;
}

export interface CreateCalendarEventRequest {
  ownerUserId: string;
  calendarId?: string;
  summary: string;
  description?: string;
  location?: string;
  start: string;
  end: string;
  timezone?: string;
  attendees?: EventAttendee[];
  rrule?: RecurrenceRule;
  includeLiveKitMeeting?: boolean;
  status?: 'CONFIRMED' | 'TENTATIVE' | 'CANCELLED';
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

function validateTimezone(tz: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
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

function escapeIcsText(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/,/g, '\\,')
    .replace(/;/g, '\\;');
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
    lines.push(`UID:${escapeIcsText(ev.id)}@calendar.quantrinity.in`);
    lines.push(`DTSTAMP:${formatIcsUtcDateTime(dtstampMs)}`);
    lines.push(`DTSTART:${formatIcsUtcDateTime(startMs)}`);
    lines.push(`DTEND:${formatIcsUtcDateTime(endMs)}`);
    lines.push(`SUMMARY:${escapeIcsText(ev.summary)}`);

    if (ev.description) {
      lines.push(`DESCRIPTION:${escapeIcsText(ev.description)}`);
    }
    const location = ev.location ?? ev.conference?.joinUrl;
    if (location) {
      lines.push(`LOCATION:${escapeIcsText(location)}`);
    }
    if (ev.conference) {
      lines.push(`URL:${ev.conference.joinUrl}`);
      lines.push(`X-QUANT-CONFERENCE-PROVIDER:livekit`);
      lines.push(`X-QUANT-CONFERENCE-ROOM:${ev.conference.roomName}`);
    }
    if (ev.rrule) {
      lines.push(`RRULE:${formatRRule(ev.rrule)}`);
    }
    lines.push(`STATUS:${ev.status}`);
    lines.push(`X-QUANT-TIMEZONE:${ev.timezone}`);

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

/**
 * Adds months in UTC while clamping days cleanly (e.g., Jan 31 + 1 month -> Feb 28/29).
 */
function addMonthsClampedUtc(baseMs: number, monthsToAdd: number): number {
  const base = new Date(baseMs);
  const year = base.getUTCFullYear();
  const month = base.getUTCMonth();
  const day = base.getUTCDate();

  const targetMonthIndex = month + monthsToAdd;
  const targetYear = year + Math.floor(targetMonthIndex / 12);
  const normalizedMonth = ((targetMonthIndex % 12) + 12) % 12;

  // Last day of target month
  const daysInTargetMonth = new Date(Date.UTC(targetYear, normalizedMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, daysInTargetMonth);

  return Date.UTC(
    targetYear,
    normalizedMonth,
    clampedDay,
    base.getUTCHours(),
    base.getUTCMinutes(),
    base.getUTCSeconds(),
    base.getUTCMilliseconds(),
  );
}

/**
 * Expands a single or recurring RFC 5545 event (DAILY, WEEKLY, MONTHLY with COUNT/INTERVAL/UNTIL/BYDAY)
 * into concrete UTC occurrences intersecting `[windowStartIso, windowEndIso]`.
 */
export function expandEventOccurrences(
  event: CalendarEvent,
  windowStartIso: string,
  windowEndIso: string,
): EventOccurrence[] {
  if (event.status === 'CANCELLED') {
    return [];
  }

  const baseStartMs = parseIsoTimestampMs(event.start, 'event.start');
  const baseEndMs = parseIsoTimestampMs(event.end, 'event.end');
  const durationMs = baseEndMs - baseStartMs;
  const winStartMs = parseIsoTimestampMs(windowStartIso, 'windowStart');
  const winEndMs = parseIsoTimestampMs(windowEndIso, 'windowEnd');

  if (winEndMs < winStartMs) {
    throw new CalendarEngineError('INVALID_WINDOW', 'windowEnd must be after windowStart', 400);
  }

  const occurrences: EventOccurrence[] = [];

  if (!event.rrule) {
    if (baseEndMs > winStartMs && baseStartMs < winEndMs) {
      occurrences.push({
        eventId: event.id,
        summary: event.summary,
        startMs: baseStartMs,
        endMs: baseEndMs,
        startIso: new Date(baseStartMs).toISOString(),
        endIso: new Date(baseEndMs).toISOString(),
        timezone: event.timezone,
        isRecurringInstance: false,
        occurrenceIndex: 0,
        conferenceUrl: event.conference?.joinUrl,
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

    if (occEndMs > winStartMs && occStartMs < winEndMs) {
      occurrences.push({
        eventId: event.id,
        summary: event.summary,
        startMs: occStartMs,
        endMs: occEndMs,
        startIso: new Date(occStartMs).toISOString(),
        endIso: new Date(occEndMs).toISOString(),
        timezone: event.timezone,
        isRecurringInstance: true,
        occurrenceIndex: idx,
        conferenceUrl: event.conference?.joinUrl,
      });
    }
    return occStartMs <= hardStopMs;
  };

  if (event.rrule.freq === 'DAILY') {
    for (let step = 0; generatedCount < maxCount && step < MAX_RRULE_EXPANSION_INSTANCES * 2; step++) {
      const candidate = baseStartMs + step * interval * 86_400_000;
      if (candidate > hardStopMs) {
        break;
      }
      if (!pushIfValid(candidate)) {
        break;
      }
    }
  } else if (event.rrule.freq === 'WEEKLY') {
    const byDays =
      event.rrule.byDay && event.rrule.byDay.length > 0
        ? [...new Set(event.rrule.byDay.map((d) => WEEKDAY_INDEX[d]))].sort((a, b) => a - b)
        : [new Date(baseStartMs).getUTCDay()];

    const baseDate = new Date(baseStartMs);
    const baseDow = baseDate.getUTCDay();
    const weekZeroSundayMs = baseStartMs - baseDow * 86_400_000;

    for (let weekStep = 0; generatedCount < maxCount && weekStep < MAX_RRULE_EXPANSION_INSTANCES; weekStep++) {
      const weekStartMs = weekZeroSundayMs + weekStep * interval * 7 * 86_400_000;
      if (weekStartMs > hardStopMs + 7 * 86_400_000) {
        break;
      }
      for (const dow of byDays) {
        const candidate = weekStartMs + dow * 86_400_000;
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
      const candidate = addMonthsClampedUtc(baseStartMs, step * interval);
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

/**
 * Sovereign QuantCalendar Engine supporting RFC 5545 iCalendar (`.ics`) export,
 * recurring event expansion, cross-timezone conflict / free-busy analysis,
 * and automatic LiveKit meeting room links.
 */
export class QuantCalendarEngine {
  private readonly events = new Map<string, CalendarEvent>();
  private readonly meetBaseUrl: string;

  constructor(options?: { meetBaseUrl?: string }) {
    this.meetBaseUrl = options?.meetBaseUrl ?? 'https://meet.quantrinity.in';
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

    const now = new Date().toISOString();
    const id = `evt_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const conference =
      request.includeLiveKitMeeting !== false
        ? generateLiveKitMeetingUrl(request.summary, this.meetBaseUrl)
        : undefined;

    const event: CalendarEvent = {
      id,
      calendarId: request.calendarId ?? `cal_${request.ownerUserId}_primary`,
      ownerUserId: request.ownerUserId,
      summary: request.summary.trim(),
      description: request.description,
      location: request.location ?? conference?.joinUrl,
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
      timezone,
      attendees: request.attendees ? structuredClone(request.attendees) : [],
      rrule: request.rrule ? structuredClone(request.rrule) : undefined,
      conference,
      status: request.status ?? 'CONFIRMED',
      createdAt: now,
      updatedAt: now,
    };

    this.events.set(id, event);
    return structuredClone(event);
  }

  public getEvent(eventId: string): CalendarEvent | undefined {
    const ev = this.events.get(eventId);
    return ev ? structuredClone(ev) : undefined;
  }

  public listEvents(ownerUserId?: string): CalendarEvent[] {
    const out: CalendarEvent[] = [];
    for (const ev of this.events.values()) {
      if (!ownerUserId || ev.ownerUserId === ownerUserId) {
        out.push(structuredClone(ev));
      }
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
