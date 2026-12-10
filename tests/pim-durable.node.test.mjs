import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  AiCallScreenerEngine,
  CallerIdGraph,
  CallScreenerError,
  QuantCalendarEngine,
  QuantPimClient,
  createDurablePimRuntime,
  createQuantPimServer,
  expandEventOccurrences,
  hashPhoneNumber,
  serializeEventToIcs,
} from '../dist/src/index.js';

const tempDirs = [];

function createTempDbPath(name = 'pim.sqlite') {
  const dir = mkdtempSync(join(tmpdir(), 'quant-pim-test-'));
  tempDirs.push(dir);
  return join(dir, name);
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('QW-03: Durable node:sqlite WAL Restart Persistence', () => {
  it('persists calendars, events (with EXDATE & QuantMeet), contacts, phone rules, consent, call sessions & voicemails across WAL restart', async () => {
    const dbPath = createTempDbPath('restart-wal.sqlite');

    // --- Boot #1 ---
    const server1 = createQuantPimServer({
      dbPath,
      stateMachine: 'v2',
      requireExplicitConsent: true,
      hashSalt: 'quant-wal-salt-v2',
    });
    assert.equal(server1.store?.getJournalMode(), 'wal');

    const { url: url1 } = await server1.listen(0);
    const sdk1 = new QuantPimClient({ baseUrl: url1, ownerUserId: 'usr-wal' });

    // Create contact (VIP)
    const contact = await sdk1.people.createContact({
      displayName: 'Meera Nair',
      phone: '+91 98100 22334',
      email: 'meera@quantmail.in',
      isVip: true,
      categories: ['Engineering'],
    });
    assert.equal(contact.isVip, true);

    // Block a spammer + allow a delivery hotline
    await sdk1.callerId.blockNumber({ phone: '+91 70000 11111', reason: 'Persistent telemarketer' });
    await sdk1.callerId.allowNumber({ phone: '+91 80000 22222', label: 'Building Gate Intercom' });

    // Create recurring calendar event with EXDATE + QuantMeet hook
    const { event } = await sdk1.calendar.createEvent({
      summary: 'Daily Ops Standup',
      start: '2026-12-01T09:00:00+05:30',
      end: '2026-12-01T09:30:00+05:30',
      timezone: 'Asia/Kolkata',
      rrule: { freq: 'DAILY', interval: 1, count: 4 },
      exdates: ['2026-12-02T03:30:00.000Z'],
      includeLiveKitMeeting: true,
    });
    assert.ok(event.quantMeetAttachment?.joinUrl.includes('meet.quantrinity.in'));

    // Grant explicit AI Call Screener consent
    const consent = await sdk1.callScreener.setConsent({
      explicitConsent: true,
      disclosureAcknowledged: true,
      recordingRetentionDays: 14,
    });
    assert.equal(consent.explicitConsent, true);

    // Screen a call -> transcript -> 1-tap USER_BARGE_IN
    const call1 = await sdk1.callScreener.incomingCall({
      fromPhone: '+91 99111 44556',
      toPhone: '+91 98000 00001',
      userDisplayName: 'Arpit',
    });
    assert.equal(call1.state, 'AI_SCREENING');

    await sdk1.callScreener.appendTranscript(call1.callId, {
      speaker: 'CALLER',
      text: 'Hi, this is Rohan from FedEx with your courier delivery at reception.',
    });
    const bargeIn = await sdk1.callScreener.bargeIn(call1.callId);
    assert.equal(bargeIn.call.state, 'USER_BARGE_IN');

    // Screen a second call -> voicemail saved
    const call2 = await sdk1.callScreener.incomingCall({
      fromPhone: '+91 99222 55667',
      toPhone: '+91 98000 00001',
      userDisplayName: 'Arpit',
    });
    await sdk1.callScreener.appendTranscript(call2.callId, {
      speaker: 'CALLER',
      text: 'This is Dr. Kapoor from Apollo Clinic confirming tomorrow appointment.',
    });
    const vmCall = await sdk1.callScreener.saveVoicemail(call2.callId, { durationSeconds: 18 });
    assert.equal(vmCall.state, 'VOICEMAIL_SAVED');

    await server1.close();

    // --- Boot #2 (Simulate full process restart against same SQLite WAL file) ---
    const server2 = createQuantPimServer({
      dbPath,
      stateMachine: 'v2',
      requireExplicitConsent: true,
      hashSalt: 'quant-wal-salt-v2',
    });
    const { url: url2 } = await server2.listen(0);
    const sdk2 = new QuantPimClient({ baseUrl: url2, ownerUserId: 'usr-wal' });

    const health = await sdk2.health();
    assert.equal(health.status, 'ok');

    const contactsAfter = await sdk2.people.listContacts();
    assert.equal(contactsAfter.length, 1);
    assert.equal(contactsAfter[0]?.fn, 'Meera Nair');

    const vipLookup = await sdk2.callerId.lookup('+91 98100 22334');
    assert.equal(vipLookup.verdict, 'TRUSTED_CONTACT');
    assert.equal(vipLookup.isVip, true);

    const blockedLookup = await sdk2.callerId.lookup('+91 70000 11111');
    assert.equal(blockedLookup.verdict, 'USER_BLOCKED');
    assert.equal(blockedLookup.recommendedAction, 'block');

    const allowedLookup = await sdk2.callerId.lookup('+91 80000 22222');
    assert.equal(allowedLookup.verdict, 'USER_ALLOWED');
    assert.equal(allowedLookup.recommendedAction, 'allow');

    const fbAfter = await sdk2.calendar.getFreeBusy({
      start: '2026-12-01T00:00:00Z',
      end: '2026-12-05T00:00:00Z',
      timezone: 'Asia/Kolkata',
    });
    // COUNT=4 minus 1 EXDATE on Dec 2 = 3 active occurrences
    assert.equal(fbAfter.occurrences.length, 3);
    assert.deepEqual(
      fbAfter.occurrences.map((o) => o.startIso),
      [
        '2026-12-01T03:30:00.000Z',
        '2026-12-03T03:30:00.000Z',
        '2026-12-04T03:30:00.000Z',
      ],
    );

    const consentAfter = await sdk2.callScreener.getConsent();
    assert.equal(consentAfter?.explicitConsent, true);

    const call1After = await sdk2.callScreener.getCall(call1.callId);
    assert.equal(call1After.state, 'USER_BARGE_IN');
    assert.equal(call1After.latestDirective.muteAgent, true);
    assert.equal(call1After.latestDirective.unmuteUserTrack, true);

    const voicemailsAfter = await sdk2.callScreener.listVoicemails();
    assert.equal(voicemailsAfter.length, 1);
    assert.equal(voicemailsAfter[0]?.callId, call2.callId);

    await server2.close();
  });
});

describe('QW-03: QuantCalendar RFC5545 Recurrence, EXDATE, DST Free/Busy, ICS Import/Export & QuantMeet Hook', () => {
  it('handles DAILY/WEEKLY/MONTHLY with COUNT/UNTIL/EXDATE, DST invariance, free/busy conflict accuracy, ICS roundtrip, and QuantMeet hook', () => {
    const hookCalls = [];
    const cal = new QuantCalendarEngine({
      quantMeetHook: (ev) => {
        hookCalls.push(ev.summary);
        return {
          provider: 'livekit',
          roomName: `qmeet-custom-${ev.id}`,
          joinUrl: `https://meet.quantrinity.in/rooms/qmeet-custom-${ev.id}`,
          sipDialIn: '+91-80-4000-1234',
          hostUserId: ev.ownerUserId,
          attachedAt: '2026-12-10T00:00:00.000Z',
          passcodeProtected: true,
        };
      },
    });

    // 1. DST-safe DAILY recurrence in America/New_York across March 8, 2026 spring-forward
    // 2026-03-07 09:00 EST = 14:00Z; 2026-03-08 09:00 EDT = 13:00Z (excluded via EXDATE); 2026-03-09 09:00 EDT = 13:00Z
    const dstEvent = cal.createEvent({
      ownerUserId: 'usr-ny',
      summary: 'NY Morning Sync',
      start: '2026-03-07T09:00:00-05:00',
      end: '2026-03-07T09:30:00-05:00',
      timezone: 'America/New_York',
      rrule: { freq: 'DAILY', interval: 1, count: 3 },
      exdates: ['2026-03-08T13:00:00.000Z'],
    });

    assert.equal(hookCalls.length, 1);
    assert.equal(dstEvent.quantMeetAttachment?.sipDialIn, '+91-80-4000-1234');
    assert.equal(dstEvent.quantMeetAttachment?.passcodeProtected, true);

    const dstOccs = expandEventOccurrences(
      dstEvent,
      '2026-03-07T00:00:00Z',
      '2026-03-10T23:59:59Z',
    );
    assert.deepEqual(
      dstOccs.map((o) => o.startIso),
      ['2026-03-07T14:00:00.000Z', '2026-03-09T13:00:00.000Z'],
    );

    // 2. Overlapping event on the EXDATE day (2026-03-08 13:00Z) should have ZERO conflict,
    // while overlapping on 2026-03-09 13:15Z MUST report a 15-minute conflict
    cal.createEvent({
      ownerUserId: 'usr-ny',
      summary: 'Sunday Catchup (On Excluded Day)',
      start: '2026-03-08T13:00:00Z',
      end: '2026-03-08T13:30:00Z',
      timezone: 'UTC',
      includeLiveKitMeeting: false,
    });
    cal.createEvent({
      ownerUserId: 'usr-ny',
      summary: 'Monday Conflict Call',
      start: '2026-03-09T13:15:00Z',
      end: '2026-03-09T14:00:00Z',
      timezone: 'UTC',
      includeLiveKitMeeting: false,
    });

    const fb = cal.getFreeBusy({
      ownerUserId: 'usr-ny',
      windowStart: '2026-03-08T12:00:00Z',
      windowEnd: '2026-03-09T15:00:00Z',
      timezone: 'America/New_York',
      slotDurationMinutes: 30,
    });
    assert.equal(fb.conflicts.length, 1);
    assert.equal(fb.conflicts[0]?.overlapStartIso, '2026-03-09T13:15:00.000Z');
    assert.equal(fb.conflicts[0]?.overlapEndIso, '2026-03-09T13:30:00.000Z');

    // 3. WEEKLY BYDAY + UNTIL
    const weeklyUntil = cal.createEvent({
      ownerUserId: 'usr-rec',
      summary: 'MWF Workout',
      start: '2026-12-07T07:00:00Z', // Monday
      end: '2026-12-07T08:00:00Z',
      timezone: 'UTC',
      rrule: { freq: 'WEEKLY', byDay: ['MO', 'WE', 'FR'], until: '2026-12-11T23:59:59Z' },
    });
    const weeklyOccs = expandEventOccurrences(
      weeklyUntil,
      '2026-12-07T00:00:00Z',
      '2026-12-20T00:00:00Z',
    );
    assert.deepEqual(
      weeklyOccs.map((o) => o.startIso),
      ['2026-12-07T07:00:00.000Z', '2026-12-09T07:00:00.000Z', '2026-12-11T07:00:00.000Z'],
    );

    // 4. MONTHLY clamping
    const monthly = cal.createEvent({
      ownerUserId: 'usr-rec',
      summary: 'Month End Audit',
      start: '2027-01-31T10:00:00Z',
      end: '2027-01-31T11:00:00Z',
      timezone: 'UTC',
      rrule: { freq: 'MONTHLY', count: 3 },
    });
    const monthlyOccs = expandEventOccurrences(monthly, '2027-01-01T00:00:00Z', '2027-05-01T00:00:00Z');
    assert.deepEqual(
      monthlyOccs.map((o) => o.startIso),
      ['2027-01-31T10:00:00.000Z', '2027-02-28T10:00:00.000Z', '2027-03-31T10:00:00.000Z'],
    );

    // 5. ICS export & idempotent ICS import preserving RRULE + EXDATE + QuantMeet
    const icsOut = serializeEventToIcs(dstEvent);
    assert.ok(icsOut.includes('EXDATE:20260308T130000Z'));
    assert.ok(icsOut.includes('X-QUANTMEET-JOIN-URL:https://meet.quantrinity.in/rooms/'));

    const import1 = cal.importIcs('usr-imported', icsOut);
    assert.equal(import1.importedCount, 1);
    assert.equal(import1.createdCount, 1);
    assert.deepEqual(import1.events[0]?.exdates, ['2026-03-08T13:00:00.000Z']);
    assert.equal(import1.events[0]?.rrule?.freq, 'DAILY');

    const import2 = cal.importIcs('usr-imported', icsOut);
    assert.equal(import2.updatedCount, 1);
    assert.equal(import2.createdCount, 0);
  });
});

describe('QW-03: Salted-Hash Caller-ID Spam Engine & Blocklist/Allowlist', () => {
  it('computes privacy-safe salted SHA-256 digests, enforces user blocklist/allowlist precedence, and scores community spam', () => {
    const unsalted = hashPhoneNumber('+91 98765 43210');
    const salted = hashPhoneNumber('+91 98765 43210', 'quant-pim-caller-id-v1', 'tenant-secret-salt');
    assert.match(salted, /^[a-f0-9]{64}$/);
    assert.notEqual(salted, unsalted);
    assert.ok(!salted.includes('9876543210'));

    const graph = new CallerIdGraph({ hashSalt: 'tenant-secret-salt' });

    // Submit 2 severe scam reports -> CONFIRMED_SCAM
    graph.submitReport({ phone: '+919999900001', reporterUserId: 'r1', category: 'SCAM' });
    graph.submitReport({ phone: '+919999900001', reporterUserId: 'r2', category: 'FRAUD_IMPERSONATION' });
    const scamLookup = graph.lookup('+919999900001', 'usr-1');
    assert.equal(scamLookup.verdict, 'CONFIRMED_SCAM');
    assert.equal(scamLookup.recommendedAction, 'block');
    assert.equal(scamLookup.hashAlgorithm, 'sha256-salted');
    assert.ok(scamLookup.spamScore >= 75);

    // User allowlist overrides even community reports for that user
    graph.allowNumber({
      ownerUserId: 'usr-1',
      phone: '+919999900001',
      label: 'False Positive Bank Desk',
    });
    const allowOverride = graph.lookup('+919999900001', 'usr-1');
    assert.equal(allowOverride.verdict, 'USER_ALLOWED');
    assert.equal(allowOverride.recommendedAction, 'allow');
    assert.equal(allowOverride.spamScore, 0);

    // Another user still sees CONFIRMED_SCAM
    assert.equal(graph.lookup('+919999900001', 'usr-2').verdict, 'CONFIRMED_SCAM');

    // User blocklist overrides verified business
    graph.registerVerifiedBusiness({
      phone: '+1 800 555 0199',
      businessName: 'Loud Marketing Co',
      category: 'Marketing',
    });
    assert.equal(graph.lookup('+18005550199', 'usr-1').verdict, 'VERIFIED_BUSINESS');
    graph.blockNumber({ ownerUserId: 'usr-1', phone: '+18005550199', reason: 'Too many promos' });
    const blockedOverride = graph.lookup('+18005550199', 'usr-1');
    assert.equal(blockedOverride.verdict, 'USER_BLOCKED');
    assert.equal(blockedOverride.recommendedAction, 'block');
    assert.equal(blockedOverride.spamScore, 100);
  });
});

describe('QW-03: Live AI Call Screener v2 State Machine, Consent Flag & 1-Tap USER_BARGE_IN', () => {
  it('enforces explicit consent and drives RINGING -> AI_SCREENING -> LIVE_TRANSCRIPT -> USER_BARGE_IN | BLOCKED_SPAM | VOICEMAIL_SAVED', () => {
    const dbPath = createTempDbPath('screener-v2.sqlite');
    const runtime = createDurablePimRuntime({
      dbPath,
      stateMachine: 'v2',
      requireExplicitConsent: true,
      hashSalt: 'screener-salt',
    });

    // 1. Fail-closed when explicit consent is missing
    assert.throws(
      () =>
        runtime.callScreener.handleIncomingCall({
          ownerUserId: 'usr-consent',
          fromPhone: '+919800011122',
          toPhone: '+919800099999',
        }),
      (err) => err instanceof CallScreenerError && err.code === 'EXPLICIT_CONSENT_REQUIRED' && err.statusCode === 403,
    );

    // 2. Grant explicit consent
    runtime.callScreener.setScreenerConsent('usr-consent', {
      explicitConsent: true,
      disclosureAcknowledged: true,
    });

    // 3. Path A: RINGING -> AI_SCREENING -> LIVE_TRANSCRIPT -> USER_BARGE_IN
    const s1 = runtime.callScreener.handleIncomingCall({
      ownerUserId: 'usr-consent',
      userDisplayName: 'Founder',
      fromPhone: '+919800011122',
      toPhone: '+919800099999',
    });
    assert.equal(s1.state, 'AI_SCREENING');
    assert.equal(s1.explicitConsent, true);
    assert.equal(s1.liveKitSipContract.provider, 'livekit-sip');
    assert.equal(s1.liveKitSipContract.license, 'Apache-2.0');
    assert.equal(s1.pipecatPipelineContract.provider, 'pipecat');
    assert.equal(s1.pipecatPipelineContract.license, 'BSD-2-Clause');
    assert.equal(s1.pipecatPipelineContract.disclosureDelivered, true);

    const t1 = runtime.callScreener.appendTranscriptTurn(s1.callId, {
      speaker: 'CALLER',
      text: 'Hello, this is Ankit from Blinkit outside with your grocery delivery.',
    });
    assert.equal(t1.call.state, 'LIVE_TRANSCRIPT');
    assert.equal(t1.call.detectedIntent, 'DELIVERY');
    assert.equal(t1.autoDeclined, false);

    const barge = runtime.callScreener.bargeInCall(s1.callId);
    assert.equal(barge.call.state, 'USER_BARGE_IN');
    assert.deepEqual(
      barge.call.stateHistory.map((h) => h.to),
      ['RINGING', 'AI_SCREENING', 'LIVE_TRANSCRIPT', 'USER_BARGE_IN'],
    );
    assert.equal(barge.call.pipecatPipelineContract.status, 'HANDED_OFF_BARGE_IN');
    assert.equal(barge.liveKitDirective.action, 'BARGE_IN_HANDOFF');
    assert.equal(barge.liveKitDirective.muteAgent, true);
    assert.equal(barge.liveKitDirective.unmuteUserTrack, true);

    // 4. Path B: RINGING -> AI_SCREENING -> LIVE_TRANSCRIPT -> BLOCKED_SPAM (scam utterance)
    const s2 = runtime.callScreener.handleIncomingCall({
      ownerUserId: 'usr-consent',
      fromPhone: '+919800033344',
      toPhone: '+919800099999',
    });
    const t2 = runtime.callScreener.appendTranscriptTurn(s2.callId, {
      speaker: 'CALLER',
      text: 'Your KYC is blocked. Install AnyDesk and give your OTP immediately.',
    });
    assert.equal(t2.autoDeclined, true);
    assert.equal(t2.call.state, 'BLOCKED_SPAM');
    assert.deepEqual(
      t2.call.stateHistory.map((h) => h.to),
      ['RINGING', 'AI_SCREENING', 'LIVE_TRANSCRIPT', 'BLOCKED_SPAM'],
    );

    // 5. Path C: RINGING -> AI_SCREENING -> LIVE_TRANSCRIPT -> VOICEMAIL_SAVED
    const s3 = runtime.callScreener.handleIncomingCall({
      ownerUserId: 'usr-consent',
      fromPhone: '+919800055566',
      toPhone: '+919800099999',
    });
    runtime.callScreener.appendTranscriptTurn(s3.callId, {
      speaker: 'CALLER',
      text: 'Hi, following up on our client contract review tomorrow.',
    });
    const vm = runtime.callScreener.saveVoicemail(s3.callId, {
      audioObjectKey: 'org/usr-consent/voicemails/vm-1.opus',
      durationSeconds: 22,
    });
    assert.equal(vm.state, 'VOICEMAIL_SAVED');
    assert.deepEqual(
      vm.stateHistory.map((h) => h.to),
      ['RINGING', 'AI_SCREENING', 'LIVE_TRANSCRIPT', 'VOICEMAIL_SAVED'],
    );
    assert.equal(vm.voicemail?.audioObjectKey, 'org/usr-consent/voicemails/vm-1.opus');

    // 6. Path D: Pre-call blocklist -> RINGING -> BLOCKED_SPAM
    runtime.callerIdGraph.blockNumber({ ownerUserId: 'usr-consent', phone: '+919800077788' });
    const s4 = runtime.callScreener.handleIncomingCall({
      ownerUserId: 'usr-consent',
      fromPhone: '+919800077788',
      toPhone: '+919800099999',
    });
    assert.equal(s4.state, 'BLOCKED_SPAM');
    assert.equal(s4.latestDirective.sipStatusCode, 603);

    runtime.close();
  });
});
