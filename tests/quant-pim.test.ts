import { afterEach, describe, expect, it } from 'vitest';
import {
  QuantCalendarEngine,
  expandEventOccurrences,
  serializeEventToIcs,
} from '../calendar/src/calendar-engine.js';
import {
  AiCallScreenerEngine,
  classifyCallerIntent,
} from '../contacts/src/call-screener.js';
import {
  CallerIdError,
  CallerIdGraph,
  hashPhoneNumber,
  normalizeE164,
} from '../contacts/src/caller-id-graph.js';
import { parseVCard, serializeVCard } from '../contacts/src/vcard-codec.js';
import {
  createQuantPimServer,
  type QuantPimServerInstance,
} from '../src/server.js';

describe('CallerIdGraph (E.164, Privacy-Safe SHA-256 & Crowdsourced Reputation)', () => {
  it('strictly normalizes E.164 numbers (+91, +1) and produces deterministic SHA-256 lookup hashes', () => {
    expect(normalizeE164('+91 98765-43210')).toBe('+919876543210');
    expect(normalizeE164('tel:+1 (415) 555-0199')).toBe('+14155550199');
    expect(normalizeE164('0091 98765 43210')).toBe('+919876543210');
    expect(normalizeE164('09876543210', '+91')).toBe('+919876543210');

    expect(() => normalizeE164('9876543210')).toThrowError(CallerIdError);
    expect(() => normalizeE164('+0123456789')).toThrowError(CallerIdError);
    expect(() => normalizeE164('+123')).toThrowError(CallerIdError);

    const h1 = hashPhoneNumber('+91 98765-43210');
    const h2 = hashPhoneNumber('+919876543210');
    expect(h1).toBe(h2);
    expect(h1).toMatch(/^[a-f0-9]{64}$/);
    expect(h1).not.toContain('9876543210');
  });

  it('computes weighted verdicts across TRUSTED_CONTACT, VERIFIED_BUSINESS, UNKNOWN, SUSPECT_SPAM, CONFIRMED_SCAM', () => {
    const graph = new CallerIdGraph();

    graph.registerTrustedContact({
      ownerUserId: 'usr-1',
      contactId: 'cnt-mom',
      displayName: 'Mom',
      phone: '+91 98111 22233',
      isVip: true,
    });

    graph.registerVerifiedBusiness({
      phone: '+1 (800) 555-0144',
      businessName: 'Apollo Diagnostics',
      category: 'Healthcare',
      verifiedBy: 'STIR_SHAKEN_A',
    });

    expect(graph.lookup('+919811122233', 'usr-1').verdict).toBe('TRUSTED_CONTACT');
    expect(graph.lookup('+18005550144', 'usr-1').verdict).toBe('VERIFIED_BUSINESS');
    expect(graph.lookup('+919999988888', 'usr-1').verdict).toBe('UNKNOWN');

    // Duplicate reports from the SAME reporter must be deduplicated (anti-brigading)
    graph.submitReport({ phone: '+918000011111', reporterUserId: 'rep-1', category: 'TELEMARKETER' });
    graph.submitReport({ phone: '+918000011111', reporterUserId: 'rep-1', category: 'TELEMARKETER' });
    expect(graph.lookup('+918000011111').uniqueReporterCount).toBe(1);

    // Additional independent reporters elevate to SUSPECT_SPAM
    graph.submitReport({ phone: '+918000011111', reporterUserId: 'rep-2', category: 'TELEMARKETER' });
    expect(graph.lookup('+918000011111').verdict).toBe('SUSPECT_SPAM');

    // Multiple severe scam reports elevate to CONFIRMED_SCAM
    graph.submitReport({ phone: '+917777766666', reporterUserId: 'rep-1', category: 'SCAM' });
    graph.submitReport({
      phone: '+917777766666',
      reporterUserId: 'rep-2',
      category: 'FRAUD_IMPERSONATION',
    });
    const scamLookup = graph.lookup('+917777766666');
    expect(scamLookup.verdict).toBe('CONFIRMED_SCAM');
    expect(scamLookup.spamScore).toBeGreaterThanOrEqual(75);
  });
});

describe('AiCallScreenerEngine (Truecaller-Killer Live AI Screening & 1-Tap Takeover)', () => {
  it('(a) screens unknown caller via LiveKit SIP -> streams transcript -> 1-tap USER_TAKEOVER with handoff summary & muteAgent directive', () => {
    const graph = new CallerIdGraph();
    const screener = new AiCallScreenerEngine(graph);

    const session = screener.handleIncomingCall({
      ownerUserId: 'usr-founder',
      userDisplayName: 'Arpit',
      fromPhone: '+91 98200 12345',
      toPhone: '+91 98100 99999',
    });

    expect(session.state).toBe('AI_SCREENING');
    expect(session.stateHistory.map((s) => s.to)).toEqual(['RINGING', 'AI_SCREENING']);
    expect(session.roomName).toContain('quant-screen-');
    expect(session.latestDirective.action).toBe('JOIN_SCREENING_ROOM');
    expect(session.latestDirective.muteAgent).toBe(false);
    expect(session.transcript[0]?.speaker).toBe('QUANTY_AI');

    // Caller speaks live turn
    const turnResult = screener.appendTranscriptTurn(session.callId, {
      speaker: 'CALLER',
      text: 'Hi, this is Rahul from BlueDart. I am at the gate with your Amazon parcel delivery.',
    });

    expect(turnResult.autoDeclined).toBe(false);
    expect(turnResult.call.state).toBe('AI_SCREENING');
    expect(turnResult.call.detectedIntent).toBe('DELIVERY');
    expect(turnResult.call.inferredCallerName).toBe('Rahul (BlueDart)');

    // 1-Tap Seamless User Barge-In!
    const takeover = screener.takeOverCall(session.callId);
    expect(takeover.call.state).toBe('USER_TAKEOVER');
    expect(takeover.call.stateHistory.map((s) => s.to)).toEqual([
      'RINGING',
      'AI_SCREENING',
      'USER_TAKEOVER',
    ]);
    expect(takeover.liveKitDirective).toMatchObject({
      action: 'BARGE_IN_HANDOFF',
      muteAgent: true,
      unmuteUserTrack: true,
      roomName: session.roomName,
    });
    expect(takeover.handoffSummary).toContain('DELIVERY');
    expect(takeover.handoffSummary).toContain('Rahul');
    expect(takeover.handoffSummary).not.toContain('\n');
  });

  it('(b) auto-blocks confirmed scammers (SIP 603) and auto-declines live telemarketers & scammers mid-call', () => {
    const graph = new CallerIdGraph();
    graph.submitReport({ phone: '+917000099999', reporterUserId: 'u1', category: 'SCAM' });
    graph.submitReport({
      phone: '+917000099999',
      reporterUserId: 'u2',
      category: 'FRAUD_IMPERSONATION',
    });

    const screener = new AiCallScreenerEngine(graph);

    // 1. Confirmed scam in graph -> AUTO_BLOCKED immediately
    const blocked = screener.handleIncomingCall({
      ownerUserId: 'usr-founder',
      fromPhone: '+917000099999',
      toPhone: '+919810099999',
    });
    expect(blocked.state).toBe('AUTO_BLOCKED');
    expect(blocked.latestDirective.action).toBe('SIP_REJECT');
    expect(blocked.latestDirective.sipStatusCode).toBe(603);

    // 2. Unknown caller reveals telemarketer pitch mid-call -> AI_POLITE_DECLINE
    const teleCall = screener.handleIncomingCall({
      ownerUserId: 'usr-founder',
      fromPhone: '+918888811111',
      toPhone: '+919810099999',
    });
    expect(teleCall.state).toBe('AI_SCREENING');

    const teleTurn = screener.appendTranscriptTurn(teleCall.callId, {
      speaker: 'CALLER',
      text: 'Hello sir, you have a pre-approved personal loan and special credit card offer today!',
    });
    expect(teleTurn.autoDeclined).toBe(true);
    expect(teleTurn.call.detectedIntent).toBe('TELEMARKETER');
    expect(teleTurn.call.state).toBe('AI_POLITE_DECLINE');
    expect(teleTurn.call.latestDirective.action).toBe('PLAY_DECLINE_AND_HANGUP');
    expect(teleTurn.call.latestDirective.hangupAfterPlayback).toBe(true);

    // 3. Unknown caller attempts live OTP/KYC scam -> SCAM auto-decline
    const scamCall = screener.handleIncomingCall({
      ownerUserId: 'usr-founder',
      fromPhone: '+918888822222',
      toPhone: '+919810099999',
    });
    const scamTurn = screener.appendTranscriptTurn(scamCall.callId, {
      speaker: 'CALLER',
      text: 'Your bank KYC is suspended. Please install AnyDesk and share your OTP right now.',
    });
    expect(scamTurn.autoDeclined).toBe(true);
    expect(scamTurn.call.detectedIntent).toBe('SCAM');
    expect(scamTurn.call.state).toBe('AI_POLITE_DECLINE');

    // Verify deterministic classifier covers URGENT_PERSONAL & BUSINESS cleanly too
    expect(
      classifyCallerIntent(['Emergency! Your brother was in an accident at City Hospital']).intent,
    ).toBe('URGENT_PERSONAL');
    expect(
      classifyCallerIntent(['Hi, following up on our client contract and project meeting']).intent,
    ).toBe('BUSINESS');
  });

  it('(c) rings saved VIP / trusted contacts directly (DIRECT_RING), bypassing AI screening', () => {
    const graph = new CallerIdGraph();
    graph.registerTrustedContact({
      ownerUserId: 'usr-founder',
      contactId: 'cnt-vip-1',
      displayName: 'Dad (VIP)',
      phone: '+91 98111 00001',
      isVip: true,
    });

    const screener = new AiCallScreenerEngine(graph);
    const vipCall = screener.handleIncomingCall({
      ownerUserId: 'usr-founder',
      fromPhone: '+919811100001',
      toPhone: '+919810099999',
    });

    expect(vipCall.state).toBe('DIRECT_RING');
    expect(vipCall.callerId.verdict).toBe('TRUSTED_CONTACT');
    expect(vipCall.callerId.isVip).toBe(true);
    expect(vipCall.latestDirective.action).toBe('SIP_RING_USER');
    expect(vipCall.latestDirective.muteAgent).toBe(true);
    expect(vipCall.latestDirective.unmuteUserTrack).toBe(true);
    expect(vipCall.transcript).toHaveLength(0);
  });
});

describe('RFC 6350 vCard 4.0 Codec (CardDAV Interoperability)', () => {
  it('(d) roundtrips vCard 4.0 contacts with E.164 normalization, escaping, folding, and VIP metadata', () => {
    const vcardText = serializeVCard({
      uid: 'contact-42',
      fn: 'Priya Sharma, MD',
      n: { family: 'Sharma', given: 'Priya', prefix: 'Dr.' },
      phones: [
        { value: '+91 98100-55443', types: ['cell', 'voice'] },
        { value: '+1 (415) 555-0188', types: ['work'] },
      ],
      emails: [{ value: 'priya@quantrinity.in', types: ['work'] }],
      org: 'QuantHealth; Cardiology',
      title: 'Chief Cardiologist',
      note: 'Emergency on-call contact;\nLine 2 with commas, semicolons, and a very long continuation string to verify RFC 6350 line folding works cleanly.',
      categories: ['Family', 'Medical'],
      isVip: true,
    });

    expect(vcardText).toContain('BEGIN:VCARD\r\n');
    expect(vcardText).toContain('VERSION:4.0\r\n');
    expect(vcardText).toContain('TEL;VALUE=uri;TYPE="cell,voice":tel:+919810055443\r\n');
    expect(vcardText).toContain('X-QUANT-VIP:true\r\n');
    expect(vcardText).toContain('END:VCARD\r\n');

    const parsed = parseVCard(vcardText);
    expect(parsed.uid).toBe('contact-42');
    expect(parsed.fn).toBe('Priya Sharma, MD');
    expect(parsed.n).toEqual({
      family: 'Sharma',
      given: 'Priya',
      additional: undefined,
      prefix: 'Dr.',
      suffix: undefined,
    });
    expect(parsed.phones).toEqual([
      { value: '+919810055443', types: ['cell', 'voice'] },
      { value: '+14155550188', types: ['work'] },
    ]);
    expect(parsed.emails).toEqual([{ value: 'priya@quantrinity.in', types: ['work'] }]);
    expect(parsed.org).toBe('QuantHealth; Cardiology');
    expect(parsed.isVip).toBe(true);
    expect(parsed.categories).toContain('VIP');
    expect(parsed.note).toContain('Line 2 with commas, semicolons');
  });
});

describe('QuantCalendarEngine (RFC 5545 .ics, RRULE Expansion, Free-Busy & LiveKit)', () => {
  it('(e) expands DAILY, WEEKLY, MONTHLY RRULEs, detects cross-timezone conflicts, finds free slots, and emits valid .ics with LiveKit URL', () => {
    const cal = new QuantCalendarEngine();

    // Daily standup every 2 days, COUNT=4 (in Asia/Kolkata +05:30 -> 04:30Z - 05:00Z)
    const daily = cal.createEvent({
      ownerUserId: 'usr-founder',
      summary: 'QuantOS Core Standup',
      start: '2026-11-23T10:00:00+05:30', // 04:30Z
      end: '2026-11-23T10:30:00+05:30', // 05:00Z
      timezone: 'Asia/Kolkata',
      rrule: { freq: 'DAILY', interval: 2, count: 4 },
      attendees: [{ email: 'founder@quantmail.in', name: 'Founder', partstat: 'ACCEPTED' }],
      includeLiveKitMeeting: true,
    });

    expect(daily.conference?.provider).toBe('livekit');
    expect(daily.conference?.joinUrl).toMatch(/^https:\/\/meet\.quantrinity\.in\/rooms\/qmeet-/);

    const dailyOccs = expandEventOccurrences(
      daily,
      '2026-11-23T00:00:00Z',
      '2026-12-01T00:00:00Z',
    );
    expect(dailyOccs).toHaveLength(4);
    expect(dailyOccs.map((o) => o.startIso)).toEqual([
      '2026-11-23T04:30:00.000Z',
      '2026-11-25T04:30:00.000Z',
      '2026-11-27T04:30:00.000Z',
      '2026-11-29T04:30:00.000Z',
    ]);

    // Weekly review every 2 weeks, COUNT=3
    const weekly = cal.createEvent({
      ownerUserId: 'usr-other',
      summary: 'Biweekly Architecture Sync',
      start: '2026-11-23T15:00:00Z',
      end: '2026-11-23T16:00:00Z',
      timezone: 'UTC',
      rrule: { freq: 'WEEKLY', interval: 2, count: 3 },
    });
    const weeklyOccs = expandEventOccurrences(
      weekly,
      '2026-11-20T00:00:00Z',
      '2027-01-15T00:00:00Z',
    );
    expect(weeklyOccs).toHaveLength(3);
    expect(weeklyOccs[1]?.startIso).toBe('2026-12-07T15:00:00.000Z');
    expect(weeklyOccs[2]?.startIso).toBe('2026-12-21T15:00:00.000Z');

    // Monthly billing review starting Jan 31 -> clamps Feb 28 cleanly
    const monthly = cal.createEvent({
      ownerUserId: 'usr-other',
      summary: 'Month-End Ledger Close',
      start: '2027-01-31T12:00:00Z',
      end: '2027-01-31T13:00:00Z',
      timezone: 'UTC',
      rrule: { freq: 'MONTHLY', interval: 1, count: 3 },
    });
    const monthlyOccs = expandEventOccurrences(
      monthly,
      '2027-01-01T00:00:00Z',
      '2027-05-01T00:00:00Z',
    );
    expect(monthlyOccs.map((o) => o.startIso)).toEqual([
      '2027-01-31T12:00:00.000Z',
      '2027-02-28T12:00:00.000Z',
      '2027-03-31T12:00:00.000Z',
    ]);

    // Cross-timezone conflict: New York event 2026-11-22T23:45:00-05:00 (= 2026-11-23T04:45:00Z)
    // overlaps with Asia/Kolkata standup (04:30Z - 05:00Z) by 15 minutes!
    cal.createEvent({
      ownerUserId: 'usr-founder',
      summary: 'US Investor Sync',
      start: '2026-11-22T23:45:00-05:00', // 2026-11-23T04:45:00Z
      end: '2026-11-23T00:30:00-05:00', // 2026-11-23T05:30:00Z
      timezone: 'America/New_York',
    });

    const fb = cal.getFreeBusy({
      ownerUserId: 'usr-founder',
      windowStart: '2026-11-23T04:00:00Z',
      windowEnd: '2026-11-23T07:00:00Z',
      timezone: 'Asia/Kolkata',
      slotDurationMinutes: 30,
    });

    expect(fb.conflicts).toHaveLength(1);
    expect(fb.conflicts[0]?.overlapStartIso).toBe('2026-11-23T04:45:00.000Z');
    expect(fb.conflicts[0]?.overlapEndIso).toBe('2026-11-23T05:00:00.000Z');
    // Merged busy: 04:30Z - 05:30Z (60m); Free: 04:00-04:30 (30m) and 05:30-07:00 (90m)
    expect(fb.busySlots).toEqual([
      {
        startIso: '2026-11-23T04:30:00.000Z',
        endIso: '2026-11-23T05:30:00.000Z',
        durationMinutes: 60,
      },
    ]);
    expect(fb.freeSlots).toHaveLength(2);
    expect(fb.freeSlots[0]?.durationMinutes).toBe(30);
    expect(fb.freeSlots[1]?.durationMinutes).toBe(90);

    // RFC 5545 .ics export verification
    const ics = serializeEventToIcs(daily);
    expect(ics).toContain('BEGIN:VCALENDAR\r\n');
    expect(ics).toContain('VERSION:2.0\r\n');
    expect(ics).toContain('BEGIN:VEVENT\r\n');
    expect(ics).toContain('RRULE:FREQ=DAILY;INTERVAL=2;COUNT=4\r\n');
    expect(ics).toContain(`URL:${daily.conference?.joinUrl}\r\n`);
    expect(ics).toContain('END:VCALENDAR\r\n');
  });
});

describe('QuantPIM Live HTTP Server Integration', () => {
  let activeServer: QuantPimServerInstance | undefined;

  afterEach(async () => {
    if (activeServer) {
      await activeServer.close();
      activeServer = undefined;
    }
  });

  it('(f) exercises Contacts/vCard, Caller-ID, Live AI Call Screener + 1-Tap Takeover, Calendar/ICS, and /mcp over HTTP', async () => {
    activeServer = createQuantPimServer();
    const { url } = await activeServer.listen(0);

    // 1. GET /health
    const healthRes = await fetch(`${url}/health`);
    expect(healthRes.status).toBe(200);
    const health = (await healthRes.json()) as { status: string; service: string };
    expect(health.status).toBe('ok');
    expect(health.service).toBe('quant-pim');

    // 2. POST /v1/contacts -> GET /v1/contacts -> GET /v1/contacts/:id/vcard
    const createContactRes = await fetch(`${url}/v1/contacts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ownerUserId: 'usr-http',
        displayName: 'Ananya Verma',
        phone: '+91 98111-77777',
        email: 'ananya@quantmail.in',
        isVip: true,
      }),
    });
    expect(createContactRes.status).toBe(201);
    const { contact } = (await createContactRes.json()) as {
      contact: { id: string; phones: Array<{ value: string }> };
    };
    expect(contact.phones[0]?.value).toBe('+919811177777');

    const listContactsRes = await fetch(`${url}/v1/contacts?ownerUserId=usr-http`);
    expect(listContactsRes.status).toBe(200);
    const { contacts } = (await listContactsRes.json()) as { contacts: Array<{ id: string }> };
    expect(contacts).toHaveLength(1);

    const vcardRes = await fetch(`${url}/v1/contacts/${contact.id}/vcard`);
    expect(vcardRes.status).toBe(200);
    expect(vcardRes.headers.get('content-type')).toContain('text/vcard');
    const vcardBody = await vcardRes.text();
    expect(vcardBody).toContain('VERSION:4.0');
    expect(vcardBody).toContain('tel:+919811177777');

    // 3. Caller-ID lookup for saved VIP + reporting a scammer
    const vipLookupRes = await fetch(
      `${url}/v1/caller-id/${encodeURIComponent('+919811177777')}?ownerUserId=usr-http`,
    );
    expect(vipLookupRes.status).toBe(200);
    const vipLookup = (await vipLookupRes.json()) as { callerId: { verdict: string } };
    expect(vipLookup.callerId.verdict).toBe('TRUSTED_CONTACT');

    await fetch(`${url}/v1/caller-id/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        phone: '+916666655555',
        reporterUserId: 'r1',
        category: 'SCAM',
      }),
    });
    const report2Res = await fetch(`${url}/v1/caller-id/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        phone: '+916666655555',
        reporterUserId: 'r2',
        category: 'FRAUD_IMPERSONATION',
      }),
    });
    expect(report2Res.status).toBe(201);
    const rep2Body = (await report2Res.json()) as { lookup: { verdict: string } };
    expect(rep2Body.lookup.verdict).toBe('CONFIRMED_SCAM');

    // 4. Live AI Call Screener flow over HTTP: incoming -> transcript -> 1-tap takeover
    const incomingRes = await fetch(`${url}/v1/calls/incoming`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ownerUserId: 'usr-http',
        userDisplayName: 'Founder',
        fromPhone: '+919900011223',
        toPhone: '+919810000001',
      }),
    });
    expect(incomingRes.status).toBe(201);
    const { call } = (await incomingRes.json()) as {
      call: { callId: string; state: string; roomName: string };
    };
    expect(call.state).toBe('AI_SCREENING');

    const turnRes = await fetch(`${url}/v1/calls/${call.callId}/transcript`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        speaker: 'CALLER',
        text: 'Hello, this is Vikram from Swiggy outside your apartment with your food order.',
      }),
    });
    expect(turnRes.status).toBe(200);
    const turnBody = (await turnRes.json()) as {
      call: { detectedIntent: string };
      autoDeclined: boolean;
    };
    expect(turnBody.call.detectedIntent).toBe('DELIVERY');
    expect(turnBody.autoDeclined).toBe(false);

    const takeoverRes = await fetch(`${url}/v1/calls/${call.callId}/takeover`, {
      method: 'POST',
    });
    expect(takeoverRes.status).toBe(200);
    const takeoverBody = (await takeoverRes.json()) as {
      call: { state: string };
      liveKitDirective: { muteAgent: boolean; unmuteUserTrack: boolean; roomName: string };
      handoffSummary: string;
    };
    expect(takeoverBody.call.state).toBe('USER_TAKEOVER');
    expect(takeoverBody.liveKitDirective.muteAgent).toBe(true);
    expect(takeoverBody.liveKitDirective.unmuteUserTrack).toBe(true);
    expect(takeoverBody.liveKitDirective.roomName).toBe(call.roomName);
    expect(takeoverBody.handoffSummary).toContain('Vikram');

    // 5. Calendar: POST event -> GET free-busy -> GET .ics
    const eventRes = await fetch(`${url}/v1/calendar/events`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ownerUserId: 'usr-http',
        summary: 'Product Launch Review',
        start: '2026-11-24T09:00:00Z',
        end: '2026-11-24T10:00:00Z',
        timezone: 'UTC',
        includeLiveKitMeeting: true,
      }),
    });
    expect(eventRes.status).toBe(201);
    const { event } = (await eventRes.json()) as {
      event: { id: string; conference?: { joinUrl: string } };
    };
    expect(event.conference?.joinUrl).toContain('meet.quantrinity.in');

    const fbRes = await fetch(
      `${url}/v1/calendar/free-busy?ownerUserId=usr-http&start=${encodeURIComponent('2026-11-24T08:00:00Z')}&end=${encodeURIComponent('2026-11-24T12:00:00Z')}&slotMinutes=30`,
    );
    expect(fbRes.status).toBe(200);
    const { freeBusy } = (await fbRes.json()) as {
      freeBusy: { busySlots: unknown[]; freeSlots: unknown[] };
    };
    expect(freeBusy.busySlots).toHaveLength(1);
    expect(freeBusy.freeSlots).toHaveLength(2);

    const icsRes = await fetch(`${url}/v1/calendar/events/${event.id}/ics`);
    expect(icsRes.status).toBe(200);
    expect(icsRes.headers.get('content-type')).toContain('text/calendar');
    const icsText = await icsRes.text();
    expect(icsText).toContain('BEGIN:VCALENDAR');
    expect(icsText).toContain('SUMMARY:Product Launch Review');

    // 6. GET /mcp
    const mcpRes = await fetch(`${url}/mcp`);
    expect(mcpRes.status).toBe(200);
    const mcp = (await mcpRes.json()) as {
      service: string;
      tools: Array<{ name: string; category: string; approvalRequired: boolean }>;
    };
    expect(mcp.service).toBe('quant-pim');
    expect(mcp.tools.some((t) => t.name === 'quant_pim_takeover_screened_call')).toBe(true);
    expect(mcp.tools.some((t) => t.category === 'destructive' && t.approvalRequired)).toBe(true);

    // 7. GET / Flagship Obsidian AI Call Screener UI + GET /v1/calls + GET /v1/calendar/events
    const uiRes = await fetch(`${url}/`);
    expect(uiRes.status).toBe(200);
    expect(uiRes.headers.get('content-type')).toContain('text/html');
    const uiHtml = await uiRes.text();
    expect(uiHtml).toContain('data-app="quant-pim"');
    expect(uiHtml).toContain('Take Over Call');
    expect(uiHtml).not.toMatch(/truecaller/i);

    const callsRes = await fetch(`${url}/v1/calls?ownerUserId=usr-http`);
    expect(callsRes.status).toBe(200);
    const callsJson = (await callsRes.json()) as { total: number };
    expect(callsJson.total).toBeGreaterThanOrEqual(1);

    const eventsRes = await fetch(`${url}/v1/calendar/events?ownerUserId=usr-http`);
    expect(eventsRes.status).toBe(200);
    const eventsJson = (await eventsRes.json()) as { total: number };
    expect(eventsJson.total).toBeGreaterThanOrEqual(1);
  });
});
