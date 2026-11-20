import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pathToFileURL } from 'node:url';
import {
  CalendarEngineError,
  QuantCalendarEngine,
  type CreateCalendarEventRequest,
} from '../calendar/src/calendar-engine.js';
import {
  AiCallScreenerEngine,
  CallScreenerError,
  type AppendTranscriptRequest,
  type IncomingCallRequest,
} from '../contacts/src/call-screener.js';
import {
  CallerIdError,
  CallerIdGraph,
  normalizeE164,
  type SpamReportInput,
} from '../contacts/src/caller-id-graph.js';
import {
  serializeVCard,
  VCardError,
  type VCardContact,
  type VCardEmail,
  type VCardPhone,
  type VCardStructuredName,
} from '../contacts/src/vcard-codec.js';
import { renderQuantPimHtml } from './quant-pim-ui.js';

export interface StoredContact extends VCardContact {
  id: string;
  ownerUserId: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreateContactRequest {
  ownerUserId: string;
  displayName?: string;
  fn?: string;
  n?: VCardStructuredName;
  phone?: string;
  phones?: Array<string | VCardPhone>;
  email?: string;
  emails?: Array<string | VCardEmail>;
  org?: string;
  title?: string;
  note?: string;
  categories?: string[];
  isVip?: boolean;
  defaultCountryCode?: string;
}

export interface QuantPimServerDeps {
  callerIdGraph?: CallerIdGraph;
  callScreener?: AiCallScreenerEngine;
  calendar?: QuantCalendarEngine;
}

export interface QuantPimServerInstance {
  server: Server;
  callerIdGraph: CallerIdGraph;
  callScreener: AiCallScreenerEngine;
  calendar: QuantCalendarEngine;
  contacts: Map<string, StoredContact>;
  listen: (port?: number, host?: string) => Promise<{ port: number; host: string; url: string }>;
  close: () => Promise<void>;
}

const MAX_JSON_BODY_BYTES = 1_048_576;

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

async function readJsonBody<T>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new CallScreenerError('PAYLOAD_TOO_LARGE', 'Request JSON body exceeds 1 MiB limit', 413);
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
          'Check E.164 phone reputation in the privacy-safe SHA-256 Caller-ID graph (TRUSTED_CONTACT, VERIFIED_BUSINESS, UNKNOWN, SUSPECT_SPAM, CONFIRMED_SCAM).',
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
          'Compute recurring occurrences, free slots, busy slots, and cross-timezone conflicts for a user calendar window.',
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
          'Schedule an RFC 5545 calendar event with optional RRULE recurrence and automatic QuantMeet LiveKit room URL.',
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
          'Execute 1-tap seamless user barge-in on an AI-screened LiveKit SIP call, muting Quanty AI and unmuting the user.',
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
  const callerIdGraph = deps.callerIdGraph ?? new CallerIdGraph();
  const callScreener = deps.callScreener ?? new AiCallScreenerEngine(callerIdGraph);
  const calendar = deps.calendar ?? new QuantCalendarEngine();
  const contacts = new Map<string, StoredContact>();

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
          modules: ['quant-contacts-carddav', 'quant-ai-call-screener', 'quant-calendar-caldav'],
          stats: {
            contacts: contacts.size,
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

      // POST /v1/contacts
      if (method === 'POST' && pathname === '/v1/contacts') {
        const body = await readJsonBody<CreateContactRequest>(req);
        const fn = (body.displayName ?? body.fn ?? '').trim();
        if (!body.ownerUserId?.trim() || !fn) {
          sendJson(res, 400, {
            error: {
              code: 'INVALID_CONTACT',
              message: 'ownerUserId and displayName (or fn) are required',
            },
          });
          return;
        }

        const rawPhones: Array<string | VCardPhone> = [
          ...(body.phone ? [body.phone] : []),
          ...(body.phones ?? []),
        ];
        const phones: VCardPhone[] = rawPhones.map((item) => {
          if (typeof item === 'string') {
            return {
              value: normalizeE164(item, body.defaultCountryCode),
              types: ['cell', 'voice'],
            };
          }
          return {
            value: normalizeE164(item.value, body.defaultCountryCode),
            types: item.types && item.types.length > 0 ? item.types : ['cell', 'voice'],
          };
        });

        const rawEmails: Array<string | VCardEmail> = [
          ...(body.email ? [body.email] : []),
          ...(body.emails ?? []),
        ];
        const emails: VCardEmail[] = rawEmails.map((item) =>
          typeof item === 'string'
            ? { value: item.trim(), types: ['work'] }
            : { value: item.value.trim(), types: item.types ?? [] },
        );

        const id = `cnt_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
        const now = new Date().toISOString();
        const isVip = body.isVip === true;
        const categories = Array.from(
          new Set([...(body.categories ?? []), ...(isVip ? ['VIP'] : [])]),
        );

        const contact: StoredContact = {
          id,
          uid: id,
          ownerUserId: body.ownerUserId,
          fn,
          n: body.n,
          phones,
          emails,
          org: body.org,
          title: body.title,
          note: body.note,
          categories,
          isVip,
          rev: now.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'),
          createdAt: now,
          updatedAt: now,
        };

        contacts.set(id, contact);

        // Sync every contact phone into CallerIdGraph so saved/VIP contacts ring directly
        for (const p of contact.phones) {
          callerIdGraph.registerTrustedContact({
            ownerUserId: contact.ownerUserId,
            contactId: contact.id,
            displayName: contact.fn,
            phone: p.value,
            isVip: contact.isVip,
          });
        }

        sendJson(res, 201, {
          contact,
          vcardPath: `/v1/contacts/${contact.id}/vcard`,
        });
        return;
      }

      // GET /v1/contacts
      if (method === 'GET' && pathname === '/v1/contacts') {
        const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? undefined;
        const list = Array.from(contacts.values()).filter(
          (c) => !ownerUserId || c.ownerUserId === ownerUserId,
        );
        sendJson(res, 200, { contacts: list });
        return;
      }

      // GET /v1/contacts/:id/vcard
      const vcardMatch = /^\/v1\/contacts\/([^/]+)\/vcard$/.exec(pathname);
      if (method === 'GET' && vcardMatch) {
        const contactId = decodeURIComponent(vcardMatch[1] ?? '');
        const contact = contacts.get(contactId);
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

      // POST /v1/caller-id/report
      if (method === 'POST' && pathname === '/v1/caller-id/report') {
        const body = await readJsonBody<SpamReportInput>(req);
        const result = callerIdGraph.submitReport(body);
        sendJson(res, 201, result);
        return;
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

      // GET /v1/calendar/events
      if (method === 'GET' && pathname === '/v1/calendar/events') {
        const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? undefined;
        const events = calendar.listEvents(ownerUserId);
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

      // GET /v1/calendar/free-busy
      if (method === 'GET' && pathname === '/v1/calendar/free-busy') {
        const ownerUserId = parsedUrl.searchParams.get('ownerUserId') ?? '';
        const windowStart = parsedUrl.searchParams.get('start') ?? '';
        const windowEnd = parsedUrl.searchParams.get('end') ?? '';
        const timezone = parsedUrl.searchParams.get('timezone') ?? 'UTC';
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
        });
        sendJson(res, 200, { freeBusy });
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
    callerIdGraph,
    callScreener,
    calendar,
    contacts,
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
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 4221);
  const instance = createQuantPimServer();
  instance.listen(port, '0.0.0.0').then(({ url }) => {
    console.log(`[quant-pim] QuantContacts + QuantCalendar + AI Call Screener listening on ${url}`);
  });
}
