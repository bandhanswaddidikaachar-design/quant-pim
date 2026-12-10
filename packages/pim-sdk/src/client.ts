import type {
  PimCalendar,
  PimCalendarEvent,
  PimCallerIdLookup,
  PimCallSession,
  PimContact,
  PimCreateContactInput,
  PimCreateEventInput,
  PimEventOccurrence,
  PimFreeBusyResult,
  PimPhoneRule,
  PimPhoneRuleType,
  PimScreenerConsent,
  PimSpamReportCategory,
  PimUpdateContactInput,
  PimUpdateEventInput,
  PimVoicemail,
} from './types.js';

export class QuantPimSdkError extends Error {
  public readonly code: string;
  public readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = 'QuantPimSdkError';
    this.code = code;
    this.status = status;
  }
}

export interface QuantPimClientOptions {
  baseUrl: string;
  ownerUserId?: string;
  getAccessToken?: () => string | null | undefined | Promise<string | null | undefined>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/**
 * Typed `@quant/pim-sdk` client consumed by QuantMail mobile/web Calendar & People screens
 * and QuantPIM native/web clients so storage lives strictly in `quant-pim`.
 */
export class QuantPimClient {
  private readonly baseUrl: string;
  private readonly defaultOwnerUserId?: string;
  private readonly getAccessToken?: QuantPimClientOptions['getAccessToken'];
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  public readonly calendar: {
    listCalendars: (ownerUserId?: string) => Promise<PimCalendar[]>;
    createCalendar: (input: { ownerUserId?: string; name: string; color?: string; isDefault?: boolean }) => Promise<PimCalendar>;
    listEvents: (query?: { ownerUserId?: string; calendarId?: string; start?: string; end?: string }) => Promise<{ events: PimCalendarEvent[]; occurrences?: PimEventOccurrence[] }>;
    getEvent: (eventId: string) => Promise<PimCalendarEvent>;
    createEvent: (input: PimCreateEventInput) => Promise<{ event: PimCalendarEvent; icsPath: string }>;
    updateEvent: (eventId: string, patch: PimUpdateEventInput) => Promise<PimCalendarEvent>;
    deleteEvent: (eventId: string) => Promise<void>;
    addExdate: (eventId: string, exdate: string) => Promise<PimCalendarEvent>;
    attachQuantMeet: (eventId: string) => Promise<PimCalendarEvent>;
    getFreeBusy: (query: { ownerUserId?: string; start: string; end: string; timezone?: string; slotMinutes?: number; calendarId?: string }) => Promise<PimFreeBusyResult>;
    exportEventIcs: (eventId: string) => Promise<string>;
    exportCalendarIcs: (ownerUserId?: string, calendarId?: string) => Promise<string>;
    importIcs: (ics: string, options?: { ownerUserId?: string; calendarId?: string; includeLiveKitMeeting?: boolean }) => Promise<{ importedCount: number; createdCount: number; updatedCount: number; events: PimCalendarEvent[] }>;
  };

  public readonly people: {
    listContacts: (query?: { ownerUserId?: string; q?: string; favorite?: boolean; category?: string; limit?: number }) => Promise<PimContact[]>;
    getContact: (contactId: string) => Promise<PimContact>;
    createContact: (input: PimCreateContactInput) => Promise<PimContact>;
    updateContact: (contactId: string, patch: PimUpdateContactInput) => Promise<PimContact>;
    deleteContact: (contactId: string) => Promise<void>;
    listCategories: (ownerUserId?: string) => Promise<string[]>;
    exportVcard: (contactId: string) => Promise<string>;
    exportAllVcf: (ownerUserId?: string) => Promise<string>;
    importVcf: (vcf: string, options?: { ownerUserId?: string; defaultCountryCode?: string }) => Promise<{ importedCount: number; contacts: PimContact[] }>;
  };

  public readonly callerId: {
    lookup: (phone: string, options?: { ownerUserId?: string; defaultCountryCode?: string }) => Promise<PimCallerIdLookup>;
    reportSpam: (input: { phone: string; reporterUserId?: string; category: PimSpamReportCategory; note?: string; defaultCountryCode?: string }) => Promise<{ lookup: PimCallerIdLookup }>;
    blockNumber: (input: { phone: string; ownerUserId?: string; reason?: string; label?: string; defaultCountryCode?: string }) => Promise<PimPhoneRule>;
    allowNumber: (input: { phone: string; ownerUserId?: string; label?: string; reason?: string; defaultCountryCode?: string }) => Promise<PimPhoneRule>;
    removeRule: (phone: string, options?: { ownerUserId?: string; defaultCountryCode?: string }) => Promise<void>;
    listRules: (options?: { ownerUserId?: string; ruleType?: PimPhoneRuleType }) => Promise<PimPhoneRule[]>;
  };

  public readonly callScreener: {
    setConsent: (input: { ownerUserId?: string; explicitConsent: boolean; disclosureAcknowledged?: boolean; recordingRetentionDays?: number }) => Promise<PimScreenerConsent>;
    getConsent: (ownerUserId?: string) => Promise<PimScreenerConsent | null>;
    incomingCall: (input: { ownerUserId?: string; fromPhone: string; toPhone: string; userDisplayName?: string; explicitConsent?: boolean; screenerProtocol?: 'v1' | 'v2'; defaultCountryCode?: string }) => Promise<PimCallSession>;
    listCalls: (ownerUserId?: string) => Promise<PimCallSession[]>;
    getCall: (callId: string) => Promise<PimCallSession>;
    appendTranscript: (callId: string, input: { speaker: 'CALLER' | 'QUANTY_AI' | 'USER'; text: string; timestamp?: string }) => Promise<{ call: PimCallSession; autoDeclined: boolean }>;
    bargeIn: (callId: string) => Promise<{ call: PimCallSession; liveKitDirective: PimCallSession['latestDirective']; handoffSummary: string }>;
    blockAsSpam: (callId: string, reason?: string) => Promise<PimCallSession>;
    saveVoicemail: (callId: string, options?: { audioObjectKey?: string; durationSeconds?: number }) => Promise<PimCallSession>;
    listVoicemails: (ownerUserId?: string) => Promise<PimVoicemail[]>;
  };

  constructor(options: QuantPimClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.defaultOwnerUserId = options.ownerUserId;
    this.getAccessToken = options.getAccessToken;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 15_000;

    this.calendar = {
      listCalendars: async (ownerUserId) => {
        const res = await this.requestJson<{ calendars: PimCalendar[] }>(
          'GET',
          `/v1/calendar/calendars${this.qs({ ownerUserId: this.resolveOwner(ownerUserId) })}`,
        );
        return res.calendars;
      },
      createCalendar: async (input) => {
        const res = await this.requestJson<{ calendar: PimCalendar }>(
          'POST',
          '/v1/calendar/calendars',
          { ...input, ownerUserId: this.resolveOwner(input.ownerUserId, true) },
        );
        return res.calendar;
      },
      listEvents: async (query = {}) =>
        this.requestJson<{ events: PimCalendarEvent[]; occurrences?: PimEventOccurrence[] }>(
          'GET',
          `/v1/calendar/events${this.qs({
            ownerUserId: this.resolveOwner(query.ownerUserId),
            calendarId: query.calendarId,
            start: query.start,
            end: query.end,
          })}`,
        ),
      getEvent: async (eventId) => {
        const res = await this.requestJson<{ event: PimCalendarEvent }>(
          'GET',
          `/v1/calendar/events/${encodeURIComponent(eventId)}`,
        );
        return res.event;
      },
      createEvent: async (input) =>
        this.requestJson<{ event: PimCalendarEvent; icsPath: string }>(
          'POST',
          '/v1/calendar/events',
          { ...input, ownerUserId: this.resolveOwner(input.ownerUserId, true) },
        ),
      updateEvent: async (eventId, patch) => {
        const res = await this.requestJson<{ event: PimCalendarEvent }>(
          'PATCH',
          `/v1/calendar/events/${encodeURIComponent(eventId)}`,
          patch,
        );
        return res.event;
      },
      deleteEvent: async (eventId) => {
        await this.requestRaw('DELETE', `/v1/calendar/events/${encodeURIComponent(eventId)}`);
      },
      addExdate: async (eventId, exdate) => {
        const res = await this.requestJson<{ event: PimCalendarEvent }>(
          'POST',
          `/v1/calendar/events/${encodeURIComponent(eventId)}/exdates`,
          { exdate },
        );
        return res.event;
      },
      attachQuantMeet: async (eventId) => {
        const res = await this.requestJson<{ event: PimCalendarEvent }>(
          'POST',
          `/v1/calendar/events/${encodeURIComponent(eventId)}/quantmeet`,
        );
        return res.event;
      },
      getFreeBusy: async (query) => {
        const res = await this.requestJson<{ freeBusy: PimFreeBusyResult }>(
          'GET',
          `/v1/calendar/free-busy${this.qs({
            ownerUserId: this.resolveOwner(query.ownerUserId, true),
            start: query.start,
            end: query.end,
            timezone: query.timezone,
            slotMinutes: query.slotMinutes !== undefined ? String(query.slotMinutes) : undefined,
            calendarId: query.calendarId,
          })}`,
        );
        return res.freeBusy;
      },
      exportEventIcs: async (eventId) =>
        this.requestText('GET', `/v1/calendar/events/${encodeURIComponent(eventId)}/ics`),
      exportCalendarIcs: async (ownerUserId, calendarId) =>
        this.requestText(
          'GET',
          `/v1/calendar/export.ics${this.qs({ ownerUserId: this.resolveOwner(ownerUserId, true), calendarId })}`,
        ),
      importIcs: async (ics, options = {}) =>
        this.requestJson('POST', '/v1/calendar/import', {
          ownerUserId: this.resolveOwner(options.ownerUserId, true),
          ics,
          calendarId: options.calendarId,
          includeLiveKitMeeting: options.includeLiveKitMeeting,
        }),
    };

    this.people = {
      listContacts: async (query = {}) => {
        const res = await this.requestJson<{ contacts: PimContact[] }>(
          'GET',
          `/v1/people${this.qs({
            ownerUserId: this.resolveOwner(query.ownerUserId),
            q: query.q,
            favorite: query.favorite !== undefined ? String(query.favorite) : undefined,
            category: query.category,
            limit: query.limit !== undefined ? String(query.limit) : undefined,
          })}`,
        );
        return res.contacts;
      },
      getContact: async (contactId) => {
        const res = await this.requestJson<{ contact: PimContact }>(
          'GET',
          `/v1/people/${encodeURIComponent(contactId)}`,
        );
        return res.contact;
      },
      createContact: async (input) => {
        const res = await this.requestJson<{ contact: PimContact }>(
          'POST',
          '/v1/people',
          { ...input, ownerUserId: this.resolveOwner(input.ownerUserId, true) },
        );
        return res.contact;
      },
      updateContact: async (contactId, patch) => {
        const res = await this.requestJson<{ contact: PimContact }>(
          'PATCH',
          `/v1/people/${encodeURIComponent(contactId)}`,
          patch,
        );
        return res.contact;
      },
      deleteContact: async (contactId) => {
        await this.requestRaw('DELETE', `/v1/people/${encodeURIComponent(contactId)}`);
      },
      listCategories: async (ownerUserId) => {
        const res = await this.requestJson<{ categories: string[] }>(
          'GET',
          `/v1/people/categories${this.qs({ ownerUserId: this.resolveOwner(ownerUserId) })}`,
        );
        return res.categories;
      },
      exportVcard: async (contactId) =>
        this.requestText('GET', `/v1/contacts/${encodeURIComponent(contactId)}/vcard`),
      exportAllVcf: async (ownerUserId) =>
        this.requestText(
          'GET',
          `/v1/people/export.vcf${this.qs({ ownerUserId: this.resolveOwner(ownerUserId) })}`,
        ),
      importVcf: async (vcf, options = {}) =>
        this.requestJson('POST', '/v1/people/import', {
          ownerUserId: this.resolveOwner(options.ownerUserId, true),
          vcf,
          defaultCountryCode: options.defaultCountryCode,
        }),
    };

    this.callerId = {
      lookup: async (phone, options = {}) => {
        const res = await this.requestJson<{ callerId: PimCallerIdLookup }>(
          'GET',
          `/v1/caller-id/${encodeURIComponent(phone)}${this.qs({
            ownerUserId: this.resolveOwner(options.ownerUserId),
            defaultCountryCode: options.defaultCountryCode,
          })}`,
        );
        return res.callerId;
      },
      reportSpam: async (input) =>
        this.requestJson<{ lookup: PimCallerIdLookup }>('POST', '/v1/caller-id/report', {
          ...input,
          reporterUserId: this.resolveOwner(input.reporterUserId, true),
        }),
      blockNumber: async (input) => {
        const res = await this.requestJson<{ rule: PimPhoneRule }>('POST', '/v1/caller-id/rules', {
          ownerUserId: this.resolveOwner(input.ownerUserId, true),
          phone: input.phone,
          ruleType: 'BLOCK',
          label: input.label,
          reason: input.reason,
          defaultCountryCode: input.defaultCountryCode,
        });
        return res.rule;
      },
      allowNumber: async (input) => {
        const res = await this.requestJson<{ rule: PimPhoneRule }>('POST', '/v1/caller-id/rules', {
          ownerUserId: this.resolveOwner(input.ownerUserId, true),
          phone: input.phone,
          ruleType: 'ALLOW',
          label: input.label,
          reason: input.reason,
          defaultCountryCode: input.defaultCountryCode,
        });
        return res.rule;
      },
      removeRule: async (phone, options = {}) => {
        await this.requestRaw(
          'DELETE',
          `/v1/caller-id/rules${this.qs({
            ownerUserId: this.resolveOwner(options.ownerUserId, true),
            phone,
            defaultCountryCode: options.defaultCountryCode,
          })}`,
        );
      },
      listRules: async (options = {}) => {
        const res = await this.requestJson<{ rules: PimPhoneRule[] }>(
          'GET',
          `/v1/caller-id/rules${this.qs({
            ownerUserId: this.resolveOwner(options.ownerUserId, true),
            ruleType: options.ruleType,
          })}`,
        );
        return res.rules;
      },
    };

    this.callScreener = {
      setConsent: async (input) => {
        const res = await this.requestJson<{ consent: PimScreenerConsent }>(
          'PUT',
          '/v1/calls/consent',
          { ...input, ownerUserId: this.resolveOwner(input.ownerUserId, true) },
        );
        return res.consent;
      },
      getConsent: async (ownerUserId) => {
        const res = await this.requestJson<{ consent: PimScreenerConsent | null }>(
          'GET',
          `/v1/calls/consent${this.qs({ ownerUserId: this.resolveOwner(ownerUserId, true) })}`,
        );
        return res.consent;
      },
      incomingCall: async (input) => {
        const res = await this.requestJson<{ call: PimCallSession }>('POST', '/v1/calls/incoming', {
          ...input,
          ownerUserId: this.resolveOwner(input.ownerUserId, true),
        });
        return res.call;
      },
      listCalls: async (ownerUserId) => {
        const res = await this.requestJson<{ calls: PimCallSession[] }>(
          'GET',
          `/v1/calls${this.qs({ ownerUserId: this.resolveOwner(ownerUserId) })}`,
        );
        return res.calls;
      },
      getCall: async (callId) => {
        const res = await this.requestJson<{ call: PimCallSession }>(
          'GET',
          `/v1/calls/${encodeURIComponent(callId)}`,
        );
        return res.call;
      },
      appendTranscript: async (callId, input) =>
        this.requestJson<{ call: PimCallSession; autoDeclined: boolean }>(
          'POST',
          `/v1/calls/${encodeURIComponent(callId)}/transcript`,
          input,
        ),
      bargeIn: async (callId) =>
        this.requestJson<{
          call: PimCallSession;
          liveKitDirective: PimCallSession['latestDirective'];
          handoffSummary: string;
        }>('POST', `/v1/calls/${encodeURIComponent(callId)}/barge-in`),
      blockAsSpam: async (callId, reason) => {
        const res = await this.requestJson<{ call: PimCallSession }>(
          'POST',
          `/v1/calls/${encodeURIComponent(callId)}/block-spam`,
          reason ? { reason } : {},
        );
        return res.call;
      },
      saveVoicemail: async (callId, options = {}) => {
        const res = await this.requestJson<{ call: PimCallSession }>(
          'POST',
          `/v1/calls/${encodeURIComponent(callId)}/voicemail`,
          options,
        );
        return res.call;
      },
      listVoicemails: async (ownerUserId) => {
        const res = await this.requestJson<{ voicemails: PimVoicemail[] }>(
          'GET',
          `/v1/voicemails${this.qs({ ownerUserId: this.resolveOwner(ownerUserId) })}`,
        );
        return res.voicemails;
      },
    };
  }

  public async health(): Promise<{ status: string; service: string; modules: string[] }> {
    return this.requestJson('GET', '/health');
  }

  public async mcpManifest(): Promise<Record<string, unknown>> {
    return this.requestJson('GET', '/mcp');
  }

  private resolveOwner(explicit?: string, required = false): string | undefined {
    const val = explicit ?? this.defaultOwnerUserId;
    if (required && !val) {
      throw new QuantPimSdkError('MISSING_OWNER_ID', 'ownerUserId is required for this call', 400);
    }
    return val;
  }

  private qs(params: Record<string, string | undefined>): string {
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') {
        search.set(k, v);
      }
    }
    const str = search.toString();
    return str ? `?${str}` : '';
  }

  private async requestRaw(method: string, path: string, body?: unknown): Promise<Response> {
    const headers: Record<string, string> = {};
    if (this.getAccessToken) {
      const token = await this.getAccessToken();
      if (token) {
        headers.authorization = `Bearer ${token}`;
      }
    }
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
    }

    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      let code = `HTTP_${res.status}`;
      let message = `QuantPIM request failed (${res.status})`;
      try {
        const errPayload = (await res.json()) as { error?: { code?: string; message?: string } };
        if (errPayload.error?.code) code = errPayload.error.code;
        if (errPayload.error?.message) message = errPayload.error.message;
      } catch {
        // non-JSON error
      }
      throw new QuantPimSdkError(code, message, res.status);
    }
    return res;
  }

  private async requestJson<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.requestRaw(method, path, body);
    return (await res.json()) as T;
  }

  private async requestText(method: string, path: string): Promise<string> {
    const res = await this.requestRaw(method, path);
    return res.text();
  }
}
