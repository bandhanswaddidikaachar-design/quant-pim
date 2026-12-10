import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import {
  CalendarEngineError,
  expandEventOccurrences,
  QuantCalendarEngine,
  type CreateCalendarEventRequest,
  type UpdateCalendarEventRequest,
} from '../calendar/src/calendar-engine.js';
import {
  AiCallScreenerEngine,
  CallScreenerError,
  type AppendTranscriptRequest,
  type IncomingCallRequest,
  type ScreenerProtocolMode,
} from '../contacts/src/call-screener.js';
import {
  CallerIdError,
  CallerIdGraph,
  type PhoneRuleType,
  type SpamReportInput,
} from '../contacts/src/caller-id-graph.js';
import { serializeVCard, VCardError } from '../contacts/src/vcard-codec.js';
import {
  ContactsStore,
  type CreateContactRequest,
  type StoredContact,
  type UpdateContactRequest,
} from '../services/pim-core/src/contacts-store.js';
import { PimSqliteStore } from '../services/pim-core/src/sqlite-store.js';
import { renderQuantPimHtml } from './quant-pim-ui.js';

export type { StoredContact, CreateContactRequest, UpdateContactRequest };

export interface QuantPimServerDeps {
  dbPath?: string;
  store?: PimSqliteStore;
  callerIdGraph?: CallerIdGraph;
  callScreener?: AiCallScreenerEngine;
  calendar?: QuantCalendarEngine;
  contactsStore?: ContactsStore;
  stateMachine?: ScreenerProtocolMode;
  requireExplicitConsent?: boolean;
  hashSalt?: string;
}

export interface QuantPimServerInstance {
  server: Server;
  store?: PimSqliteStore;
  callerIdGraph: CallerIdGraph;
  callScreener: AiCallScreenerEngine;
  calendar: QuantCalendarEngine;
  contactsStore: ContactsStore;
  contacts: Map<string, StoredContact>;
  listen: (port?: number, host?: string) => Promise<{ port: number; host: string; url: string }>;
  close: () => Promise<void>;
}

const MAX_JSON_BODY_BYTES = 2_097_152;

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'x-powered-by': 'QuantPIM/3.0',
  });
  res.write(body);
  res.end();
}

function sendText(res: ServerResponse, statusCode: number, contentType: string, text: string): void {
  res.writeHead(statusCode, {
    'content-type': contentType,
    'x-powered-by': 'QuantPIM/3.0',
  });
  res.write(text);
  res.end();
}

function sendNoContent(res: ServerResponse): void {
  res.writeHead(204, { 'x-powered-by': 'QuantPIM/3.0' });
  res.end();
}

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new CallScreenerError('PAYLOAD_TOO_LARGE', 'Request JSON body exceeds 2 MiB limit', 413);
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {} as T;
  }

  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new CallScreenerError('INVALID_JSON', 'Request body must be valid JSON', 400);
  }
}

export function getQuantPimMcpManifest() {
  return {
    service: 'quant-pim',
    protocolVersion: '2025-03-26',
    natsPrefix: 'quant.pim',
    endpoint: '/mcp',
    tools: [
      {
        name: 'quant_pim_lookup_caller_id',
        category: 'read',
        approvalRequired: false,
        description:
          'Check E.164 phone reputation in the privacy-safe salted SHA-256 Caller-ID graph (TRUSTED_CONTACT, USER_ALLOWED, VERIFIED_BUSINESS, UNKNOWN, SUSPECT_SPAM, CONFIRMED_SCAM, USER_BLOCKED).',
        inputSchema: {
          type: 'object',
          required: ['phone'],
          properties: {
            phone: { type: 'string' },
            ownerUserId: { type: 'string' },
          },
        },
      },
      {
        name: 'quant_pim_check_free_busy',
        category: 'read',
        approvalRequired: false,
        description:
          'Compute recurring occurrences (with EXDATE & DST safety), free slots, busy slots, and cross-timezone conflicts for a user calendar window.',
        inputSchema: {
          type: 'object',
          required: ['ownerUserId', 'start', 'end'],
          properties: {
            ownerUserId: { type: 'string' },
            start: { type: 'string' },
            end: { type: 'string' },
            timezone: { type: 'string' },
            slotMinutes: { type: 'integer' },
          },
        },
      },
      {
        name: 'quant_pim_create_contact',
        category: 'write',
        approvalRequired: false,
        description:
          'Create a CardDAV vCard 4.0 contact with normalized E.164 phones and sync VIP/trusted routing into QuantContacts AI Call Screener.',
        inputSchema: {
          type: 'object',
          required: ['ownerUserId', 'displayName'],
          properties: {
            ownerUserId: { type: 'string' },
            displayName: { type: 'string' },
            phone: { type: 'string' },
            isVip: { type: 'boolean' },
          },
        },
      },
      {
        name: 'quant_pim_create_calendar_event',
        category: 'write',
        approvalRequired: false,
        description:
          'Schedule an RFC 5545 calendar event with optional RRULE/EXDATE recurrence and automatic QuantMeet LiveKit room URL.',
        inputSchema: {
          type: 'object',
          required: ['ownerUserId', 'summary', 'start', 'end'],
          properties: {
            ownerUserId: { type: 'string' },
            summary: { type: 'string' },
            start: { type: 'string' },
            end: { type: 'string' },
            timezone: { type: 'string' },
          },
        },
      },
      {
        name: 'quant_pim_takeover_screened_call',
        category: 'write',
        approvalRequired: false,
        description:
          'Execute 1-tap seamless user barge-in (USER_BARGE_IN) on an AI-screened LiveKit SIP call, muting Quanty AI and unmuting the user.',
        inputSchema: {
          type: 'object',
          required: ['callId'],
          properties: {
            callId: { type: 'string' },
          },
        },
      },
      {
        name: 'quant_pim_report_scam_caller',
        category: 'destructive',
        approvalRequired: true,
        description:
          'Submit a crowdsourced scam/spam reputation report into the global Caller-ID graph (affects auto-block verdicts).',
        inputSchema: {
          type: 'object',
          required: ['phone', 'reporterUserId', 'category'],
          properties: {
            phone: { type: 'string' },
            reporterUserId: { type: 'string' },
            category: { type: 'string' },
            note: { type: 'string' },
          },
        },
      },
    ],
  };
}

export function createQuantPimServer(deps: QuantPimServerDeps = {}): QuantPimServerInstance {
  const ownsStore = !deps.store && Boolean(deps.dbPath);
  const store = deps.store ?? (deps.dbPath ? new PimSqliteStore({ dbPath: deps.dbPath }) : undefined);

  const callerIdGraph =
    deps.callerIdGraph ??
    new CallerIdGraph({
      store,
      hashSalt: deps.hashSalt,
    });
  const callScreener =
    deps.callScreener ??
    new AiCallScreenerEngine(callerIdGraph, {
      store,
      stateMachine: deps.stateMachine ?? 'v1',
      requireExplicitConsent: deps.requireExplicitConsent ?? false,
    });
  const calendar = deps.calendar ?? new QuantCalendarEngine({ store });
  const contactsStore = deps.contactsStore ?? new ContactsStore(callerIdGraph, store);

  const pimUiHtml = renderQuantPimHtml();

  const server = createServer(async (req, res) => {
    const method = req.method ?? 'GET';
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    const pathname = parsedUrl.pathname;

    try {
      // GET / — Flagship Luxury Obsidian QuantContacts (AI Call Screener) + QuantCalendar UI
      if ((method === 'GET' || method === 'HEAD') && (pathname === '/' || pathname === '')) {
        if (method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-powered-by': 'QuantPIM/3.0' });
          res.end();
          return;
        }
        sendText(res, 200, 'text/html; charset=utf-8', pimUiHtml);
        return;
      }

      // GET /health
      if (method === 'GET' && pathname === '/health') {
        sendJson(res, 200, {
          status: 'ok',
          service: 'quant-pim',
          storage: store ? { engine: 'node:sqlite', journalMode: store.getJournalMode() } : { engine: 'memory' },
          modules: ['quant-contacts-carddav', 'quant-ai-call-screener', 'quant-calendar-caldav'],
          stats: {
            contacts: contactsStore.map.size,
            callSessions: callScreener.listCallSessions().length,
            calendarEvents: calendar.listEvents().length,
          },
          timestamp: new Date().toISOString(),
        });
        return;
      }

      // GET /mcp
      if (method === 'GET' && pathname === '/mcp') {
        sendJson(res, 200, getQuantPimMcpManifest());
        return;
      }

      // --- Contacts & People (/v1/contacts/* and /v1/people/*) ---

      // POST /v1/contacts or /v1/people
      if (method === 'POST' && (pathname === '/v1/contacts' || pathname === '/v1/people')) {
        const body = await readJsonBody<CreateContactRequest>(req);
        try {
          const contact = contactsStore.create(body);
          sendJson(res, 201, {
            contact,
            vcardPath: `/v1/contacts/${contact.id}/vcard`,
          });
        } catch (err) {
          if (err instanceof VCardError && err.code === 'INVALID_CONTACT') {
            sendJson(res, 400, { error: { code: err.code, message: err.message } });
            return;
          }
          throw err;
        }
        return;
      }

      // GET /v1/contacts or /v1/people
      if (method === 'GET' && (pathname === '/v1/contacts' || pathname === '/v1/people')) {
        const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? undefined;
        const q = parsedUrl.searchParams.get('q') ?? undefined;
        const favRaw = parsedUrl.searchParams.get('favorite');
        const favorite = favRaw === 'true' ? true : favRaw === 'false' ? false : undefined;
        const category = parsedUrl.searchParams.get('category') ?? undefined;
        const limitRaw = parsedUrl.searchParams.get('limit');
        const limit = limitRaw ? Number(limitRaw) : undefined;
        const list = contactsStore.list({ ownerUserId, q, favorite, category, limit });
        sendJson(res, 200, { contacts: list });
        return;
      }

      // GET /v1/people/categories
      if (method === 'GET' && pathname === '/v1/people/categories') {
        const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? undefined;
        sendJson(res, 200, { categories: contactsStore.listCategories(ownerUserId) });
        return;
      }

      // GET /v1/people/export.vcf
      if (method === 'GET' && pathname === '/v1/people/export.vcf') {
        const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? undefined;
        sendText(res, 200, 'text/vcard; charset=utf-8', contactsStore.exportAllVcf(ownerUserId));
        return;
      }

      // POST /v1/people/import
      if (method === 'POST' && pathname === '/v1/people/import') {
        const body = await readJsonBody<{ ownerUserId: string; vcf: string; defaultCountryCode?: string }>(req);
        if (!body.ownerUserId?.trim() || typeof body.vcf !== 'string' || !body.vcf.trim()) {
          sendJson(res, 400, { error: { code: 'INVALID_VCF_IMPORT', message: 'ownerUserId and vcf are required' } });
          return;
        }
        const imported = contactsStore.importVcf(body.ownerUserId, body.vcf, body.defaultCountryCode);
        sendJson(res, 200, imported);
        return;
      }

      // GET/PATCH/DELETE /v1/people/:id
      const peopleIdMatch = /^\/v1\/people\/([^/]+)$/.exec(pathname);
      if (peopleIdMatch) {
        const contactId = decodeURIComponent(peopleIdMatch[1] ?? '');
        if (method === 'GET') {
          const contact = contactsStore.get(contactId);
          if (!contact) {
            sendJson(res, 404, { error: { code: 'CONTACT_NOT_FOUND', message: `Contact '${contactId}' not found` } });
            return;
          }
          sendJson(res, 200, { contact });
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody<UpdateContactRequest>(req);
          const updated = contactsStore.update(contactId, body);
          if (!updated) {
            sendJson(res, 404, { error: { code: 'CONTACT_NOT_FOUND', message: `Contact '${contactId}' not found` } });
            return;
          }
          sendJson(res, 200, { contact: updated });
          return;
        }
        if (method === 'DELETE') {
          const removed = contactsStore.delete(contactId);
          if (!removed) {
            sendJson(res, 404, { error: { code: 'CONTACT_NOT_FOUND', message: `Contact '${contactId}' not found` } });
            return;
          }
          sendNoContent(res);
          return;
        }
      }

      // GET /v1/contacts/:id/vcard
      const vcardMatch = /^\/v1\/contacts\/([^/]+)\/vcard$/.exec(pathname);
      if (method === 'GET' && vcardMatch) {
        const contactId = decodeURIComponent(vcardMatch[1] ?? '');
        const contact = contactsStore.get(contactId);
        if (!contact) {
          sendJson(res, 404, {
            error: { code: 'CONTACT_NOT_FOUND', message: `Contact '${contactId}' not found` },
          });
          return;
        }
        const vcard = serializeVCard(contact);
        sendText(res, 200, 'text/vcard; charset=utf-8', vcard);
        return;
      }

      // --- Caller-ID Graph & Blocklist/Allowlist ---

      // POST /v1/caller-id/report
      if (method === 'POST' && pathname === '/v1/caller-id/report') {
        const body = await readJsonBody<SpamReportInput>(req);
        const result = callerIdGraph.submitReport(body);
        sendJson(res, 201, result);
        return;
      }

      // GET / POST / DELETE /v1/caller-id/rules
      if (pathname === '/v1/caller-id/rules') {
        if (method === 'GET') {
          const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? '';
          const ruleTypeRaw = parsedUrl.searchParams.get('ruleType');
          const ruleType =
            ruleTypeRaw === 'BLOCK' || ruleTypeRaw === 'ALLOW' ? (ruleTypeRaw as PhoneRuleType) : undefined;
          const rules = callerIdGraph.listPhoneRules(ownerUserId, ruleType);
          sendJson(res, 200, { rules });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody<{
            ownerUserId: string;
            phone: string;
            ruleType: PhoneRuleType;
            label?: string;
            reason?: string;
            defaultCountryCode?: string;
          }>(req);
          const rule = callerIdGraph.setPhoneRule(body);
          sendJson(res, 201, { rule });
          return;
        }
        if (method === 'DELETE') {
          const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? '';
          const phone = parsedUrl.searchParams.get('phone') ?? '';
          const defaultCountryCode = parsedUrl.searchParams.get('defaultCountryCode') ?? undefined;
          callerIdGraph.removePhoneRule(ownerUserId, phone, defaultCountryCode);
          sendNoContent(res);
          return;
        }
      }

      // GET /v1/caller-id/:phone
      const callerIdMatch = /^\/v1\/caller-id\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && callerIdMatch) {
        const phone = decodeURIComponent(callerIdMatch[1] ?? '');
        const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? undefined;
        const defaultCountryCode = parsedUrl.searchParams.get('defaultCountryCode') ?? undefined;
        const lookup = callerIdGraph.lookup(phone, ownerUserId, defaultCountryCode);
        sendJson(res, 200, { callerId: lookup });
        return;
      }

      // --- Live AI Call Screener ---

      // GET / PUT /v1/calls/consent
      if (pathname === '/v1/calls/consent') {
        if (method === 'GET') {
          const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? '';
          const consent = callScreener.getScreenerConsent(ownerUserId) ?? null;
          sendJson(res, 200, { consent });
          return;
        }
        if (method === 'PUT') {
          const body = await readJsonBody<{
            ownerUserId: string;
            explicitConsent: boolean;
            disclosureAcknowledged?: boolean;
            recordingRetentionDays?: number;
          }>(req);
          const consent = callScreener.setScreenerConsent(body.ownerUserId, body);
          sendJson(res, 200, { consent });
          return;
        }
      }

      // GET /v1/calls
      if (method === 'GET' && pathname === '/v1/calls') {
        const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? undefined;
        const calls = callScreener.listCallSessions(ownerUserId);
        sendJson(res, 200, { calls, total: calls.length });
        return;
      }

      // POST /v1/calls/incoming
      if (method === 'POST' && pathname === '/v1/calls/incoming') {
        const body = await readJsonBody<IncomingCallRequest>(req);
        const call = callScreener.handleIncomingCall(body);
        sendJson(res, 201, { call });
        return;
      }

      // GET /v1/calls/:callId
      const callGetMatch = /^\/v1\/calls\/([^/]+)$/.exec(pathname);
      if (method === 'GET' && callGetMatch) {
        const callId = decodeURIComponent(callGetMatch[1] ?? '');
        const call = callScreener.getCallSession(callId);
        if (!call) {
          sendJson(res, 404, {
            error: { code: 'CALL_NOT_FOUND', message: `Call session '${callId}' not found` },
          });
          return;
        }
        sendJson(res, 200, { call });
        return;
      }

      // POST /v1/calls/:callId/transcript
      const transcriptMatch = /^\/v1\/calls\/([^/]+)\/transcript$/.exec(pathname);
      if (method === 'POST' && transcriptMatch) {
        const callId = decodeURIComponent(transcriptMatch[1] ?? '');
        const body = await readJsonBody<AppendTranscriptRequest>(req);
        const result = callScreener.appendTranscriptTurn(callId, body);
        sendJson(res, 200, result);
        return;
      }

      // POST /v1/calls/:callId/takeover
      const takeoverMatch = /^\/v1\/calls\/([^/]+)\/takeover$/.exec(pathname);
      if (method === 'POST' && takeoverMatch) {
        const callId = decodeURIComponent(takeoverMatch[1] ?? '');
        const result = callScreener.takeOverCall(callId);
        sendJson(res, 200, result);
        return;
      }

      // POST /v1/calls/:callId/barge-in
      const bargeInMatch = /^\/v1\/calls\/([^/]+)\/barge-in$/.exec(pathname);
      if (method === 'POST' && bargeInMatch) {
        const callId = decodeURIComponent(bargeInMatch[1] ?? '');
        const result = callScreener.bargeInCall(callId);
        sendJson(res, 200, result);
        return;
      }

      // POST /v1/calls/:callId/block-spam
      const blockSpamMatch = /^\/v1\/calls\/([^/]+)\/block-spam$/.exec(pathname);
      if (method === 'POST' && blockSpamMatch) {
        const callId = decodeURIComponent(blockSpamMatch[1] ?? '');
        const body = await readJsonBody<{ reason?: string }>(req);
        const call = callScreener.blockAsSpam(callId, body.reason);
        sendJson(res, 200, { call });
        return;
      }

      // POST /v1/calls/:callId/voicemail
      const voicemailMatch = /^\/v1\/calls\/([^/]+)\/voicemail$/.exec(pathname);
      if (method === 'POST' && voicemailMatch) {
        const callId = decodeURIComponent(voicemailMatch[1] ?? '');
        const body = await readJsonBody<{ audioObjectKey?: string; durationSeconds?: number }>(req);
        const call = callScreener.saveVoicemail(callId, body);
        sendJson(res, 200, { call });
        return;
      }

      // GET /v1/voicemails
      if (method === 'GET' && pathname === '/v1/voicemails') {
        const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? undefined;
        const voicemails = callScreener.listVoicemails(ownerUserId);
        sendJson(res, 200, { voicemails });
        return;
      }

      // --- QuantCalendar (/v1/calendar/*) ---

      // GET / POST /v1/calendar/calendars
      if (pathname === '/v1/calendar/calendars') {
        if (method === 'GET') {
          const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? undefined;
          const calendars = calendar.listCalendars(ownerUserId);
          sendJson(res, 200, { calendars });
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody<{ ownerUserId: string; name: string; color?: string; isDefault?: boolean }>(req);
          const cal = calendar.createCalendar(body);
          sendJson(res, 201, { calendar: cal });
          return;
        }
      }

      // GET /v1/calendar/events
      if (method === 'GET' && pathname === '/v1/calendar/events') {
        const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? undefined;
        const calendarId = parsedUrl.searchParams.get('calendarId') ?? undefined;
        const start = parsedUrl.searchParams.get('start') ?? undefined;
        const end = parsedUrl.searchParams.get('end') ?? undefined;
        const events = calendar.listEvents(ownerUserId, calendarId);
        if (start && end) {
          const occurrences = events.flatMap((ev) => expandEventOccurrences(ev, start, end));
          occurrences.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
          sendJson(res, 200, { events, occurrences, total: events.length });
          return;
        }
        sendJson(res, 200, { events, total: events.length });
        return;
      }

      // POST /v1/calendar/events
      if (method === 'POST' && pathname === '/v1/calendar/events') {
        const body = await readJsonBody<CreateCalendarEventRequest>(req);
        const event = calendar.createEvent(body);
        sendJson(res, 201, {
          event,
          icsPath: `/v1/calendar/events/${event.id}/ics`,
        });
        return;
      }

      // GET /v1/calendar/export.ics
      if (method === 'GET' && pathname === '/v1/calendar/export.ics') {
        const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? '';
        const calendarId = parsedUrl.searchParams.get('calendarId') ?? undefined;
        if (!ownerUserId) {
          sendJson(res, 400, { error: { code: 'MISSING_QUERY_PARAMS', message: 'ownerUserId is required' } });
          return;
        }
        const ics = calendar.exportCalendarIcs(ownerUserId, calendarId);
        sendText(res, 200, 'text/calendar; charset=utf-8', ics);
        return;
      }

      // POST /v1/calendar/import
      if (method === 'POST' && pathname === '/v1/calendar/import') {
        const body = await readJsonBody<{
          ownerUserId: string;
          ics: string;
          calendarId?: string;
          includeLiveKitMeeting?: boolean;
        }>(req);
        if (!body.ownerUserId?.trim() || typeof body.ics !== 'string' || !body.ics.trim()) {
          sendJson(res, 400, { error: { code: 'INVALID_ICS_IMPORT', message: 'ownerUserId and ics are required' } });
          return;
        }
        const imported = calendar.importIcs(body.ownerUserId, body.ics, {
          calendarId: body.calendarId,
          includeLiveKitMeeting: body.includeLiveKitMeeting,
        });
        sendJson(res, 200, imported);
        return;
      }

      // GET /v1/calendar/free-busy
      if (method === 'GET' && pathname === '/v1/calendar/free-busy') {
        const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? '';
        const windowStart = parsedUrl.searchParams.get('start') ?? '';
        const windowEnd = parsedUrl.searchParams.get('end') ?? '';
        const timezone = parsedUrl.searchParams.get('timezone') ?? 'UTC';
        const calendarId = parsedUrl.searchParams.get('calendarId') ?? undefined;
        const slotParam = parsedUrl.searchParams.get('slotMinutes');
        const slotDurationMinutes = slotParam ? Number(slotParam) : undefined;

        if (!ownerUserId || !windowStart || !windowEnd) {
          sendJson(res, 400, {
            error: {
              code: 'MISSING_QUERY_PARAMS',
              message: 'ownerUserId, start, and end query parameters are required',
            },
          });
          return;
        }

        const freeBusy = calendar.getFreeBusy({
          ownerUserId,
          windowStart,
          windowEnd,
          timezone,
          slotDurationMinutes,
          calendarId,
        });
        sendJson(res, 200, { freeBusy });
        return;
      }

      // GET / PATCH / DELETE /v1/calendar/events/:id
      const eventIdMatch = /^\/v1\/calendar\/events\/([^/]+)$/.exec(pathname);
      if (eventIdMatch) {
        const eventId = decodeURIComponent(eventIdMatch[1] ?? '');
        if (method === 'GET') {
          const event = calendar.getEvent(eventId);
          if (!event) {
            sendJson(res, 404, { error: { code: 'EVENT_NOT_FOUND', message: `Calendar event '${eventId}' not found` } });
            return;
          }
          sendJson(res, 200, { event });
          return;
        }
        if (method === 'PATCH') {
          const body = await readJsonBody<UpdateCalendarEventRequest>(req);
          const event = calendar.updateEvent(eventId, body);
          sendJson(res, 200, { event });
          return;
        }
        if (method === 'DELETE') {
          const deleted = calendar.deleteEvent(eventId);
          if (!deleted) {
            sendJson(res, 404, { error: { code: 'EVENT_NOT_FOUND', message: `Calendar event '${eventId}' not found` } });
            return;
          }
          sendNoContent(res);
          return;
        }
      }

      // POST /v1/calendar/events/:id/exdates
      const exdateMatch = /^\/v1\/calendar\/events\/([^/]+)\/exdates$/.exec(pathname);
      if (method === 'POST' && exdateMatch) {
        const eventId = decodeURIComponent(exdateMatch[1] ?? '');
        const body = await readJsonBody<{ exdate: string }>(req);
        if (!body.exdate) {
          sendJson(res, 400, { error: { code: 'INVALID_EXDATE', message: 'exdate ISO string is required' } });
          return;
        }
        const event = calendar.addExdate(eventId, body.exdate);
        sendJson(res, 200, { event });
        return;
      }

      // POST /v1/calendar/events/:id/quantmeet
      const quantmeetMatch = /^\/v1\/calendar\/events\/([^/]+)\/quantmeet$/.exec(pathname);
      if (method === 'POST' && quantmeetMatch) {
        const eventId = decodeURIComponent(quantmeetMatch[1] ?? '');
        const event = calendar.attachQuantMeetInvite(eventId);
        sendJson(res, 200, { event });
        return;
      }

      // GET /v1/calendar/events/:id/ics
      const icsMatch = /^\/v1\/calendar\/events\/([^/]+)\/ics$/.exec(pathname);
      if (method === 'GET' && icsMatch) {
        const eventId = decodeURIComponent(icsMatch[1] ?? '');
        const ics = calendar.exportEventIcs(eventId);
        sendText(res, 200, 'text/calendar; charset=utf-8', ics);
        return;
      }

      sendJson(res, 404, {
        error: { code: 'NOT_FOUND', message: `Route ${method} ${pathname} not found` },
      });
    } catch (err) {
      if (
        err instanceof CallerIdError ||
        err instanceof CallScreenerError ||
        err instanceof CalendarEngineError
      ) {
        sendJson(res, err.statusCode, {
          error: { code: err.code, message: err.message },
        });
        return;
      }
      if (err instanceof VCardError) {
        sendJson(res, 400, {
          error: { code: err.code, message: err.message },
        });
        return;
      }
      sendJson(res, 500, {
        error: {
          code: 'INTERNAL_SERVER_ERROR',
          message: err instanceof Error ? err.message : 'Unexpected error',
        },
      });
    }
  });

  return {
    server,
    store,
    callerIdGraph,
    callScreener,
    calendar,
    contactsStore,
    contacts: contactsStore.map,
    listen: (port = Number(process.env.PORT ?? 4221), host = '127.0.0.1') =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          const addr = server.address();
          const boundPort = typeof addr === 'object' && addr ? addr.port : port;
          resolve({ port: boundPort, host, url: `http://${host}:${boundPort}` });
        });
      }),
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => {
          if (ownsStore && store) {
            store.close();
          }
          if (err) reject(err);
          else resolve();
        });
      }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 4221);
  const dbPath = process.env.QUANT_PIM_DB_PATH;
  const instance = createQuantPimServer({
    dbPath,
    stateMachine: 'v2',
    requireExplicitConsent: process.env.QUANT_PIM_REQUIRE_CONSENT !== 'false',
  });
  instance.listen(port, '0.0.0.0').then(({ url }) => {
    console.log(`[quant-pim] QuantContacts + QuantCalendar + AI Call Screener listening on ${url}`);
  });
}
