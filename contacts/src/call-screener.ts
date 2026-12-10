import { randomUUID } from 'node:crypto';
import type { PimSqliteStore } from '../../services/pim-core/src/sqlite-store.js';
import {
  CallerIdGraph,
  normalizeE164,
  type CallerIdLookupResult,
} from './caller-id-graph.js';

export type CallSessionState =
  | 'RINGING'
  | 'AI_SCREENING'
  | 'LIVE_TRANSCRIPT'
  | 'USER_BARGE_IN'
  | 'BLOCKED_SPAM'
  | 'VOICEMAIL_SAVED'
  | 'USER_TAKEOVER'
  | 'AI_POLITE_DECLINE'
  | 'VOICEMAIL_SUMMARY'
  | 'AUTO_BLOCKED'
  | 'DIRECT_RING';

export type ScreenerProtocolMode = 'v1' | 'v2';

export type CallerIntent =
  | 'URGENT_PERSONAL'
  | 'DELIVERY'
  | 'BUSINESS'
  | 'TELEMARKETER'
  | 'SCAM'
  | 'UNDETERMINED';

export interface TranscriptTurn {
  turnId: string;
  speaker: 'CALLER' | 'QUANTY_AI' | 'USER';
  text: string;
  timestamp: string;
  classifiedIntent?: CallerIntent;
  confidence?: number;
}

export interface LiveKitSipContract {
  provider: 'livekit-sip';
  license: 'Apache-2.0';
  sipTrunkId: string;
  sipCallId: string;
  roomName: string;
  participantIdentity: string;
  audioCodec: 'opus' | 'pcmu' | 'pcma';
  bargeInMode: 'mute_agent_unmute_user';
  maxHandoffLatencyMs: number;
}

export interface PipecatPipelineContract {
  provider: 'pipecat';
  license: 'BSD-2-Clause';
  pipelineId: string;
  transport: 'livekit-webrtc';
  sttEngine: 'quanti-crust-stt';
  llmTier: 'crust';
  llmEndpoint: string;
  ttsEngine: 'quanti-voice-tts';
  vadEnabled: boolean;
  interruptionHandling: 'immediate-barge-in';
  disclosureDelivered: boolean;
  status: 'IDLE' | 'SCREENING' | 'HANDED_OFF_BARGE_IN' | 'TERMINATED';
}

export interface ScreenerConsentRecord {
  ownerUserId: string;
  explicitConsent: boolean;
  disclosureAcknowledged: boolean;
  recordingRetentionDays: number;
  consentVersion: string;
  consentedAt: string;
  updatedAt: string;
}

export interface VoicemailRecord {
  voicemailId: string;
  callId: string;
  ownerUserId: string;
  fromPhone: string;
  fromPhoneHash: string;
  summary: string;
  transcriptText: string;
  durationSeconds: number;
  audioObjectKey?: string;
  expiresAt: string;
  createdAt: string;
}

export interface LiveKitSipDirective {
  action:
    | 'JOIN_SCREENING_ROOM'
    | 'BARGE_IN_HANDOFF'
    | 'PLAY_DECLINE_AND_HANGUP'
    | 'SIP_REJECT'
    | 'SIP_RING_USER'
    | 'RECORD_VOICEMAIL_END';
  roomName: string;
  muteAgent: boolean;
  unmuteUserTrack: boolean;
  sipStatusCode?: number;
  sipTrunkId?: string;
  agentIdentity?: string;
  declineScript?: string;
  hangupAfterPlayback?: boolean;
  disconnectAgentAfterMs?: number;
}

export interface StateTransitionRecord {
  from?: CallSessionState;
  to: CallSessionState;
  timestamp: string;
  reason: string;
}

export interface CallSession {
  callId: string;
  sipCallId: string;
  ownerUserId: string;
  userDisplayName: string;
  fromPhone: string;
  fromPhoneHash: string;
  toPhone: string;
  roomName: string;
  protocolMode: ScreenerProtocolMode;
  state: CallSessionState;
  explicitConsent: boolean;
  consentTimestamp?: string;
  aiDisclosureText: string;
  callerId: CallerIdLookupResult;
  detectedIntent: CallerIntent;
  intentConfidence: number;
  inferredCallerName?: string;
  handoffSummary?: string;
  voicemailSummary?: string;
  voicemail?: VoicemailRecord;
  liveKitSipContract: LiveKitSipContract;
  pipecatPipelineContract: PipecatPipelineContract;
  latestDirective: LiveKitSipDirective;
  transcript: TranscriptTurn[];
  stateHistory: StateTransitionRecord[];
  createdAt: string;
  updatedAt: string;
}

export interface IncomingCallRequest {
  ownerUserId: string;
  fromPhone: string;
  toPhone: string;
  userDisplayName?: string;
  sipCallId?: string;
  defaultCountryCode?: string;
  explicitConsent?: boolean;
  screenerProtocol?: ScreenerProtocolMode;
}

export interface AppendTranscriptRequest {
  speaker: 'CALLER' | 'QUANTY_AI' | 'USER';
  text: string;
  timestamp?: string;
}

export interface TakeOverCallResult {
  call: CallSession;
  liveKitDirective: LiveKitSipDirective;
  handoffSummary: string;
}

export interface QuantPimCallEvent {
  specversion: '1.0';
  id: string;
  source: 'quant-pim/ai-call-screener';
  type:
    | 'quant.pim.call.direct_ring'
    | 'quant.pim.call.auto_blocked'
    | 'quant.pim.call.blocked_spam'
    | 'quant.pim.call.ai_screening_started'
    | 'quant.pim.call.live_transcript'
    | 'quant.pim.call.transcript_turn'
    | 'quant.pim.call.ai_polite_decline'
    | 'quant.pim.call.user_takeover'
    | 'quant.pim.call.user_barge_in'
    | 'quant.pim.call.voicemail_summary'
    | 'quant.pim.call.voicemail_saved';
  time: string;
  ownerUserId: string;
  callId: string;
  data: Record<string, unknown>;
}

export class CallScreenerError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(code: string, message: string, statusCode: number) {
    super(message);
    this.name = 'CallScreenerError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

interface IntentRule {
  intent: Exclude<CallerIntent, 'UNDETERMINED'>;
  patterns: RegExp[];
  baseConfidence: number;
}

const INTENT_RULES: IntentRule[] = [
  {
    intent: 'SCAM',
    baseConfidence: 0.96,
    patterns: [
      /\b(share|tell|read|send|give)\b.{0,30}\b(otp|one[\s-]?time[\s-]?password|cvv|pin|verification code)\b/i,
      /\b(account|card|kyc|aadhaar|pan|ssn)\b.{0,35}\b(blocked|suspended|frozen|deactivated|expired)\b/i,
      /\b(anydesk|teamviewer|quick\s?support|remote access|screen share app)\b/i,
      /\b(arrest warrant|customs parcel|narcotics|digital arrest|police case|irs penalty|legal action today)\b/i,
      /\b(won|lottery|prize money|gift card|guaranteed crypto|double your money)\b/i,
      /\b(urgent wire transfer|pay immediately to avoid arrest)\b/i,
    ],
  },
  {
    intent: 'TELEMARKETER',
    baseConfidence: 0.91,
    patterns: [
      /\b(pre[\s-]?approved|instant|special)\b.{0,25}\b(credit card|personal loan|home loan|loan offer)\b/i,
      /\b(limited[\s-]?time|exclusive|promotional|discount)\b.{0,25}\b(offer|plan|deal|membership|package)\b/i,
      /\b(life insurance|health insurance|term plan|extended warranty|timeshare|holiday package)\b/i,
      /\b(invest in|real estate plots|stock tips|trading advisory|cold call)\b/i,
      /\b(sales representative|calling from marketing|promotional call)\b/i,
    ],
  },
  {
    intent: 'URGENT_PERSONAL',
    baseConfidence: 0.92,
    patterns: [
      /\b(emergency|hospital|accident|injured|ambulance|er|icu)\b/i,
      /\b(urgent|please pick up|call me back right now|locked out|stranded|car broke down)\b/i,
      /\b(your (mom|mother|dad|father|brother|sister|wife|husband|son|daughter|friend))\b/i,
    ],
  },
  {
    intent: 'DELIVERY',
    baseConfidence: 0.9,
    patterns: [
      /\b(delivery|courier|parcel|package|order|shipment|food order|groceries)\b/i,
      /\b(amazon|flipkart|swiggy|zomato|bluedart|delhivery|fedex|ups|dhl|blinkit|zepto|instacart|doordash)\b/i,
      /\b(at the gate|outside your|intercom|security desk|leave it at the door|drop off)\b/i,
    ],
  },
  {
    intent: 'BUSINESS',
    baseConfidence: 0.86,
    patterns: [
      /\b(meeting|interview|candidate|recruiter|client|project|proposal|contract|invoice|billing)\b/i,
      /\b(appointment|clinic|doctor|dentist|school|office|hr department|account manager)\b/i,
      /\b(following up on|regarding our|scheduled call|partnership)\b/i,
    ],
  },
];

const CALLER_NAME_PATTERNS: RegExp[] = [
  /\b(?:[Tt]his is|[Mm]y name is|[Ii] am|[Ii]'m|[Ss]peaking with)\s+([A-Z][a-z]+(?:\s+(?!from\b|with\b|at\b|calling\b|outside\b)[A-Z][a-z]+)?)(?:\s+(?:from|with|at)\s+([A-Z][A-Za-z0-9&'-]*(?:\s+[A-Z][A-Za-z0-9&'-]*){0,2}))?/,
  /\b[Cc]alling from\s+([A-Z][A-Za-z0-9&'-]*(?:\s+[A-Z][A-Za-z0-9&'-]*){0,2})/,
];

/**
 * Deterministic real-time caller intent classifier.
 * Evaluates full accumulated caller speech with strict priority:
 * SCAM > TELEMARKETER > URGENT_PERSONAL > DELIVERY > BUSINESS.
 */
export function classifyCallerIntent(callerUtterances: string[]): {
  intent: CallerIntent;
  confidence: number;
} {
  const combined = callerUtterances.join(' ').trim();
  if (!combined) {
    return { intent: 'UNDETERMINED', confidence: 0 };
  }

  for (const rule of INTENT_RULES) {
    let matches = 0;
    for (const pattern of rule.patterns) {
      if (pattern.test(combined)) {
        matches += 1;
      }
    }
    if (matches > 0) {
      const boosted = Math.min(0.99, Number((rule.baseConfidence + (matches - 1) * 0.02).toFixed(2)));
      return { intent: rule.intent, confidence: boosted };
    }
  }

  return { intent: 'UNDETERMINED', confidence: 0.25 };
}

function extractCallerIdentity(callerUtterances: string[]): string | undefined {
  const combined = callerUtterances.join(' ');
  for (const pattern of CALLER_NAME_PATTERNS) {
    const match = pattern.exec(combined);
    if (match) {
      const name = match[1]?.trim();
      const org = match[2]?.trim().replace(/[.,!?]+$/, '');
      if (name && org) {
        return `${name} (${org})`;
      }
      if (name) {
        return name.replace(/[.,!?]+$/, '');
      }
    }
  }
  return undefined;
}

function buildOneLineHandoffSummary(session: CallSession): string {
  const who =
    session.inferredCallerName ??
    session.callerId.displayName ??
    session.callerId.verifiedBusiness?.businessName ??
    session.fromPhone;

  const callerLines = session.transcript
    .filter((t) => t.speaker === 'CALLER')
    .map((t) => t.text.trim())
    .filter(Boolean);

  const latestSnippet = callerLines.length > 0 ? callerLines[callerLines.length - 1] ?? '' : '';
  const compactSnippet =
    latestSnippet.length > 96 ? `${latestSnippet.slice(0, 93).trimEnd()}...` : latestSnippet;

  const intentTag =
    session.detectedIntent === 'UNDETERMINED' ? 'SCREENED CALL' : session.detectedIntent;

  const summary = compactSnippet
    ? `[${intentTag}] ${who}: "${compactSnippet}"`
    : `[${intentTag}] ${who} waiting on line (${session.callerId.verdict})`;

  return summary.replace(/[\r\n]+/g, ' ').trim();
}

export interface AiCallScreenerOptions {
  sipTrunkId?: string;
  quantiAiEndpoint?: string;
  onEvent?: (event: QuantPimCallEvent) => void;
  store?: PimSqliteStore;
  stateMachine?: ScreenerProtocolMode;
  requireExplicitConsent?: boolean;
}

const TERMINAL_STATES = new Set<CallSessionState>([
  'AUTO_BLOCKED',
  'AI_POLITE_DECLINE',
  'BLOCKED_SPAM',
  'VOICEMAIL_SAVED',
  'VOICEMAIL_SUMMARY',
]);

/**
 * Truecaller-Killer Live AI Call Screener Engine (ADR-004).
 * Orchestrates LiveKit SIP (Apache-2.0) + LiveKit Agents (Apache-2.0) + Pipecat (BSD-2-Clause)
 * real-time call screening, explicit consent enforcement, crowdsourced + personal blocklist
 * spam auto-blocking, live transcript streaming, 1-tap USER_BARGE_IN, and durable SQLite WAL persistence.
 */
export class AiCallScreenerEngine {
  public readonly callerIdGraph: CallerIdGraph;
  private readonly sessions = new Map<string, CallSession>();
  private readonly consents = new Map<string, ScreenerConsentRecord>();
  private readonly voicemails = new Map<string, VoicemailRecord>();
  private readonly events: QuantPimCallEvent[] = [];
  private readonly sipTrunkId: string;
  private readonly quantiAiEndpoint: string;
  private readonly defaultProtocolMode: ScreenerProtocolMode;
  private readonly requireExplicitConsent: boolean;
  private readonly store?: PimSqliteStore;
  private readonly onEvent?: (event: QuantPimCallEvent) => void;

  constructor(callerIdGraph?: CallerIdGraph, options: AiCallScreenerOptions = {}) {
    this.callerIdGraph = callerIdGraph ?? new CallerIdGraph({ store: options.store });
    this.sipTrunkId = options.sipTrunkId ?? 'lk_sip_trunk_quant_in_01';
    this.quantiAiEndpoint = options.quantiAiEndpoint ?? 'https://ai.quantrinity.in/v1';
    this.defaultProtocolMode = options.stateMachine ?? 'v1';
    this.requireExplicitConsent = options.requireExplicitConsent ?? false;
    this.store = options.store;
    this.onEvent = options.onEvent;

    if (this.store) {
      for (const s of this.store.listCallSessions<CallSession>()) {
        this.sessions.set(s.callId, s);
      }
      for (const vm of this.store.listVoicemails<VoicemailRecord>()) {
        this.voicemails.set(vm.voicemailId, vm);
      }
    }
  }

  public setScreenerConsent(
    ownerUserId: string,
    input: {
      explicitConsent: boolean;
      disclosureAcknowledged?: boolean;
      recordingRetentionDays?: number;
      consentVersion?: string;
    },
  ): ScreenerConsentRecord {
    if (!ownerUserId?.trim()) {
      throw new CallScreenerError('INVALID_REQUEST', 'ownerUserId is required', 400);
    }
    const now = new Date().toISOString();
    const existing = this.getScreenerConsent(ownerUserId);
    const record: ScreenerConsentRecord = {
      ownerUserId,
      explicitConsent: input.explicitConsent,
      disclosureAcknowledged: input.disclosureAcknowledged ?? input.explicitConsent,
      recordingRetentionDays: input.recordingRetentionDays ?? existing?.recordingRetentionDays ?? 30,
      consentVersion: input.consentVersion ?? 'v2',
      consentedAt: existing?.consentedAt ?? now,
      updatedAt: now,
    };
    this.consents.set(ownerUserId, record);
    this.store?.upsertScreenerConsent(record);
    return structuredClone(record);
  }

  public getScreenerConsent(ownerUserId: string): ScreenerConsentRecord | undefined {
    const cached = this.consents.get(ownerUserId);
    if (cached) return structuredClone(cached);
    if (this.store) {
      const fromDb = this.store.getScreenerConsent(ownerUserId);
      if (fromDb) {
        this.consents.set(ownerUserId, fromDb);
        return structuredClone(fromDb);
      }
    }
    return undefined;
  }

  private resolveExplicitConsent(request: IncomingCallRequest): {
    granted: boolean;
    timestamp?: string;
  } {
    if (request.explicitConsent === true) {
      return { granted: true, timestamp: new Date().toISOString() };
    }
    if (request.explicitConsent === false) {
      return { granted: false };
    }
    const stored = this.getScreenerConsent(request.ownerUserId);
    if (stored?.explicitConsent) {
      return { granted: true, timestamp: stored.updatedAt };
    }
    return { granted: !this.requireExplicitConsent };
  }

  /**
   * Handles an incoming PSTN/SIP call:
   * - Saved VIP/trusted contacts or user allowlist -> DIRECT_RING
   * - Confirmed scams or user blocklist -> BLOCKED_SPAM (v2) / AUTO_BLOCKED (v1) (SIP 603)
   * - Unknown / suspect spam -> enforces explicitConsent, then answers via AI_SCREENING
   */
  public handleIncomingCall(request: IncomingCallRequest): CallSession {
    if (!request.ownerUserId?.trim()) {
      throw new CallScreenerError('INVALID_REQUEST', 'ownerUserId is required', 400);
    }

    const protocolMode = request.screenerProtocol ?? this.defaultProtocolMode;
    const fromPhone = normalizeE164(request.fromPhone, request.defaultCountryCode);
    const toPhone = normalizeE164(request.toPhone, request.defaultCountryCode);
    const lookup = this.callerIdGraph.lookup(fromPhone, request.ownerUserId);

    const callId = `call_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const sipCallId = request.sipCallId ?? `sip-${randomUUID()}`;
    const roomName = `quant-screen-${callId}`;
    const userDisplayName = request.userDisplayName?.trim() || 'the Quant user';
    const now = new Date().toISOString();
    const consent = this.resolveExplicitConsent(request);
    const aiDisclosureText = `Hi, you've reached ${userDisplayName}'s Quanty AI assistant. This call is being screened to verify your name and reason for calling.`;

    const liveKitSipContract: LiveKitSipContract = {
      provider: 'livekit-sip',
      license: 'Apache-2.0',
      sipTrunkId: this.sipTrunkId,
      sipCallId,
      roomName,
      participantIdentity: `sip-${fromPhone.replace(/\+/g, '')}`,
      audioCodec: 'opus',
      bargeInMode: 'mute_agent_unmute_user',
      maxHandoffLatencyMs: 250,
    };

    const pipecatPipelineContract: PipecatPipelineContract = {
      provider: 'pipecat',
      license: 'BSD-2-Clause',
      pipelineId: `pipecat-${callId}`,
      transport: 'livekit-webrtc',
      sttEngine: 'quanti-crust-stt',
      llmTier: 'crust',
      llmEndpoint: this.quantiAiEndpoint,
      ttsEngine: 'quanti-voice-tts',
      vadEnabled: true,
      interruptionHandling: 'immediate-barge-in',
      disclosureDelivered: false,
      status: 'IDLE',
    };

    const session: CallSession = {
      callId,
      sipCallId,
      ownerUserId: request.ownerUserId,
      userDisplayName,
      fromPhone,
      fromPhoneHash: lookup.phoneHash,
      toPhone,
      roomName,
      protocolMode,
      state: 'RINGING',
      explicitConsent: consent.granted,
      consentTimestamp: consent.timestamp,
      aiDisclosureText,
      callerId: lookup,
      detectedIntent: 'UNDETERMINED',
      intentConfidence: 0,
      inferredCallerName: lookup.displayName,
      liveKitSipContract,
      pipecatPipelineContract,
      latestDirective: {
        action: 'SIP_RING_USER',
        roomName,
        muteAgent: true,
        unmuteUserTrack: false,
        sipTrunkId: this.sipTrunkId,
      },
      transcript: [],
      stateHistory: [
        {
          to: 'RINGING',
          timestamp: now,
          reason: `Incoming SIP call from ${fromPhone} (${lookup.verdict})`,
        },
      ],
      createdAt: now,
      updatedAt: now,
    };

    if (lookup.verdict === 'TRUSTED_CONTACT' || lookup.verdict === 'USER_ALLOWED') {
      session.latestDirective = {
        action: 'SIP_RING_USER',
        roomName,
        muteAgent: true,
        unmuteUserTrack: true,
        sipTrunkId: this.sipTrunkId,
      };
      this.transition(
        session,
        'DIRECT_RING',
        `Bypassing AI screener for ${lookup.verdict} (${lookup.displayName ?? fromPhone})`,
      );
      this.emitEvent(session, 'quant.pim.call.direct_ring', {
        displayName: lookup.displayName,
        isVip: lookup.isVip,
        verdict: lookup.verdict,
      });
    } else if (lookup.verdict === 'CONFIRMED_SCAM' || lookup.verdict === 'USER_BLOCKED') {
      session.detectedIntent = 'SCAM';
      session.intentConfidence = Math.max(0.95, lookup.scamConfidence);
      session.pipecatPipelineContract.status = 'TERMINATED';
      session.latestDirective = {
        action: 'SIP_REJECT',
        roomName,
        muteAgent: true,
        unmuteUserTrack: false,
        sipStatusCode: 603,
        sipTrunkId: this.sipTrunkId,
      };
      const blockState: CallSessionState = protocolMode === 'v2' ? 'BLOCKED_SPAM' : 'AUTO_BLOCKED';
      this.transition(
        session,
        blockState,
        `Blocked caller (${lookup.verdict}, score=${lookup.spamScore}, reporters=${lookup.uniqueReporterCount})`,
      );
      this.emitEvent(
        session,
        protocolMode === 'v2' ? 'quant.pim.call.blocked_spam' : 'quant.pim.call.auto_blocked',
        {
          spamScore: lookup.spamScore,
          phoneHash: lookup.phoneHash,
          verdict: lookup.verdict,
        },
      );
    } else {
      // AI Call Screening requires explicit consent when enforced
      if (!consent.granted) {
        throw new CallScreenerError(
          'EXPLICIT_CONSENT_REQUIRED',
          `Explicit consent is required before AI Call Screener can answer calls for '${request.ownerUserId}'`,
          403,
        );
      }

      session.pipecatPipelineContract.status = 'SCREENING';
      session.pipecatPipelineContract.disclosureDelivered = true;
      session.latestDirective = {
        action: 'JOIN_SCREENING_ROOM',
        roomName,
        muteAgent: false,
        unmuteUserTrack: false,
        sipTrunkId: this.sipTrunkId,
        agentIdentity: `quanty-screener-${callId}`,
      };
      this.transition(
        session,
        'AI_SCREENING',
        `Answered first by Quanty AI via LiveKit SIP room '${roomName}' (${lookup.verdict})`,
      );

      const greetingText =
        protocolMode === 'v2'
          ? `${aiDisclosureText} May I ask who is calling and what this is regarding?`
          : `Hi, you've reached ${userDisplayName}'s Quanty assistant. May I ask who is calling and what this is regarding?`;

      const greeting: TranscriptTurn = {
        turnId: `trn_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        speaker: 'QUANTY_AI',
        text: greetingText,
        timestamp: new Date().toISOString(),
      };
      session.transcript.push(greeting);
      session.handoffSummary = buildOneLineHandoffSummary(session);

      this.emitEvent(session, 'quant.pim.call.ai_screening_started', {
        roomName,
        verdict: lookup.verdict,
        spamScore: lookup.spamScore,
        explicitConsent: session.explicitConsent,
      });
    }

    this.persistSession(session);
    return structuredClone(session);
  }

  /**
   * Streams a live speech turn into the call transcript.
   * In v2 mode, transitions `AI_SCREENING -> LIVE_TRANSCRIPT` on caller speech.
   * Classifies caller intent deterministically and auto-declines/blocks detected TELEMARKETER or SCAM calls.
   */
  public appendTranscriptTurn(
    callId: string,
    input: AppendTranscriptRequest,
  ): {
    call: CallSession;
    turn: TranscriptTurn;
    autoDeclined: boolean;
  } {
    const session = this.sessions.get(callId);
    if (!session) {
      throw new CallScreenerError('CALL_NOT_FOUND', `Call session '${callId}' not found`, 404);
    }
    if (TERMINAL_STATES.has(session.state)) {
      throw new CallScreenerError(
        'CALL_ALREADY_TERMINATED',
        `Cannot append transcript to terminated call '${callId}' in state '${session.state}'`,
        409,
      );
    }
    if (!input.text?.trim()) {
      throw new CallScreenerError('INVALID_TRANSCRIPT', 'Transcript turn text cannot be empty', 400);
    }

    const timestamp = input.timestamp ?? new Date().toISOString();
    const turn: TranscriptTurn = {
      turnId: `trn_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
      speaker: input.speaker,
      text: input.text.trim(),
      timestamp,
    };

    session.transcript.push(turn);
    session.updatedAt = timestamp;

    if (session.protocolMode === 'v2' && session.state === 'AI_SCREENING') {
      this.transition(
        session,
        'LIVE_TRANSCRIPT',
        'Streaming live STT transcript from Pipecat pipeline',
      );
      this.emitEvent(session, 'quant.pim.call.live_transcript', {
        roomName: session.roomName,
        pipelineId: session.pipecatPipelineContract.pipelineId,
      });
    }

    let autoDeclined = false;

    if (input.speaker === 'CALLER') {
      const callerTexts = session.transcript
        .filter((t) => t.speaker === 'CALLER')
        .map((t) => t.text);

      const { intent, confidence } = classifyCallerIntent(callerTexts);
      turn.classifiedIntent = intent;
      turn.confidence = confidence;

      session.detectedIntent = intent;
      session.intentConfidence = confidence;

      const extractedName = extractCallerIdentity(callerTexts);
      if (extractedName) {
        session.inferredCallerName = extractedName;
      }

      session.handoffSummary = buildOneLineHandoffSummary(session);

      this.emitEvent(session, 'quant.pim.call.transcript_turn', {
        turnId: turn.turnId,
        speaker: turn.speaker,
        detectedIntent: intent,
        confidence,
      });

      const screeningActive =
        session.state === 'AI_SCREENING' || session.state === 'LIVE_TRANSCRIPT';
      if (screeningActive && (intent === 'TELEMARKETER' || intent === 'SCAM')) {
        autoDeclined = true;
        const declineScript =
          intent === 'SCAM'
            ? 'This call has been flagged for suspected fraud by QuantShield and is being disconnected immediately. Goodbye.'
            : 'Thank you for calling, however this number does not accept unsolicited promotional or sales calls. Please remove it from your list. Goodbye.';

        session.transcript.push({
          turnId: `trn_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
          speaker: 'QUANTY_AI',
          text: declineScript,
          timestamp: new Date().toISOString(),
        });

        session.pipecatPipelineContract.status = 'TERMINATED';
        session.latestDirective = {
          action: 'PLAY_DECLINE_AND_HANGUP',
          roomName: session.roomName,
          muteAgent: false,
          unmuteUserTrack: false,
          declineScript,
          hangupAfterPlayback: true,
        };

        const declineState: CallSessionState =
          session.protocolMode === 'v2' ? 'BLOCKED_SPAM' : 'AI_POLITE_DECLINE';
        this.transition(
          session,
          declineState,
          `Auto-blocked live ${intent} call (confidence=${confidence})`,
        );

        this.emitEvent(
          session,
          session.protocolMode === 'v2'
            ? 'quant.pim.call.blocked_spam'
            : 'quant.pim.call.ai_polite_decline',
          {
            intent,
            confidence,
            roomName: session.roomName,
          },
        );
      }
    } else {
      this.emitEvent(session, 'quant.pim.call.transcript_turn', {
        turnId: turn.turnId,
        speaker: turn.speaker,
      });
    }

    this.persistSession(session);
    return {
      call: structuredClone(session),
      turn: structuredClone(turn),
      autoDeclined,
    };
  }

  /**
   * 1-Tap Seamless User Barge-In ("Take Over Call"):
   * In v2 mode transitions to `USER_BARGE_IN`; in v1 mode preserves `USER_TAKEOVER`.
   */
  public bargeInCall(callId: string): TakeOverCallResult {
    return this.executeTakeOver(callId, 'USER_BARGE_IN');
  }

  public takeOverCall(callId: string): TakeOverCallResult {
    const session = this.sessions.get(callId);
    const targetState: CallSessionState =
      session?.protocolMode === 'v2' ? 'USER_BARGE_IN' : 'USER_TAKEOVER';
    return this.executeTakeOver(callId, targetState);
  }

  private executeTakeOver(
    callId: string,
    targetState: 'USER_BARGE_IN' | 'USER_TAKEOVER',
  ): TakeOverCallResult {
    const session = this.sessions.get(callId);
    if (!session) {
      throw new CallScreenerError('CALL_NOT_FOUND', `Call session '${callId}' not found`, 404);
    }

    if (
      session.state !== 'AI_SCREENING' &&
      session.state !== 'LIVE_TRANSCRIPT' &&
      session.state !== 'RINGING' &&
      session.state !== 'DIRECT_RING'
    ) {
      throw new CallScreenerError(
        'TAKEOVER_NOT_ALLOWED',
        `Cannot take over call '${callId}' in state '${session.state}'`,
        409,
      );
    }

    const handoffSummary = buildOneLineHandoffSummary(session);
    const liveKitDirective: LiveKitSipDirective = {
      action: 'BARGE_IN_HANDOFF',
      roomName: session.roomName,
      muteAgent: true,
      unmuteUserTrack: true,
      disconnectAgentAfterMs: 250,
    };

    session.handoffSummary = handoffSummary;
    session.latestDirective = liveKitDirective;
    session.pipecatPipelineContract.status = 'HANDED_OFF_BARGE_IN';

    this.transition(
      session,
      targetState,
      `User tapped 1-tap barge-in; Quanty AI muted and user audio track unmuted in '${session.roomName}'`,
    );

    this.emitEvent(
      session,
      targetState === 'USER_BARGE_IN'
        ? 'quant.pim.call.user_barge_in'
        : 'quant.pim.call.user_takeover',
      {
        roomName: session.roomName,
        handoffSummary,
        detectedIntent: session.detectedIntent,
      },
    );

    this.persistSession(session);
    return {
      call: structuredClone(session),
      liveKitDirective: structuredClone(liveKitDirective),
      handoffSummary,
    };
  }

  /**
   * Manually blocks an active screened call as spam and optionally submits a spam report.
   */
  public blockAsSpam(callId: string, reason = 'Blocked by user during screening'): CallSession {
    const session = this.sessions.get(callId);
    if (!session) {
      throw new CallScreenerError('CALL_NOT_FOUND', `Call session '${callId}' not found`, 404);
    }
    if (TERMINAL_STATES.has(session.state)) {
      throw new CallScreenerError(
        'CALL_ALREADY_TERMINATED',
        `Call '${callId}' is already terminated in state '${session.state}'`,
        409,
      );
    }

    session.pipecatPipelineContract.status = 'TERMINATED';
    session.latestDirective = {
      action: 'PLAY_DECLINE_AND_HANGUP',
      roomName: session.roomName,
      muteAgent: false,
      unmuteUserTrack: false,
      declineScript: 'This number has been blocked. Goodbye.',
      hangupAfterPlayback: true,
    };

    this.callerIdGraph.blockNumber({
      ownerUserId: session.ownerUserId,
      phone: session.fromPhone,
      reason,
    });

    this.transition(session, 'BLOCKED_SPAM', reason);
    this.emitEvent(session, 'quant.pim.call.blocked_spam', {
      roomName: session.roomName,
      phoneHash: session.fromPhoneHash,
      reason,
    });
    this.persistSession(session);
    return structuredClone(session);
  }

  /**
   * Transitions an unanswered AI-screened call into a concise AI voicemail summary and persists it.
   */
  public saveVoicemail(
    callId: string,
    options?: { audioObjectKey?: string; durationSeconds?: number },
  ): CallSession {
    return this.finalizeVoicemail(callId, 'VOICEMAIL_SAVED', options);
  }

  public completeAsVoicemail(callId: string): CallSession {
    const session = this.sessions.get(callId);
    const targetState =
      session?.protocolMode === 'v2' ? 'VOICEMAIL_SAVED' : 'VOICEMAIL_SUMMARY';
    return this.finalizeVoicemail(callId, targetState);
  }

  private finalizeVoicemail(
    callId: string,
    targetState: 'VOICEMAIL_SAVED' | 'VOICEMAIL_SUMMARY',
    options?: { audioObjectKey?: string; durationSeconds?: number },
  ): CallSession {
    const session = this.sessions.get(callId);
    if (!session) {
      throw new CallScreenerError('CALL_NOT_FOUND', `Call session '${callId}' not found`, 404);
    }
    if (session.state !== 'AI_SCREENING' && session.state !== 'LIVE_TRANSCRIPT') {
      throw new CallScreenerError(
        'INVALID_STATE',
        `Call '${callId}' must be in AI_SCREENING or LIVE_TRANSCRIPT to finalize voicemail (current: ${session.state})`,
        409,
      );
    }

    const summary = buildOneLineHandoffSummary(session);
    const createdAt = new Date().toISOString();
    const consent = this.getScreenerConsent(session.ownerUserId);
    const retentionDays = consent?.recordingRetentionDays ?? 30;
    const expiresAt = new Date(Date.now() + retentionDays * 86_400_000).toISOString();

    const voicemail: VoicemailRecord = {
      voicemailId: `vm_${randomUUID().replace(/-/g, '').slice(0, 14)}`,
      callId: session.callId,
      ownerUserId: session.ownerUserId,
      fromPhone: session.fromPhone,
      fromPhoneHash: session.fromPhoneHash,
      summary,
      transcriptText: session.transcript
        .filter((t) => t.speaker === 'CALLER')
        .map((t) => t.text)
        .join(' '),
      durationSeconds: options?.durationSeconds ?? Math.max(5, session.transcript.length * 4),
      audioObjectKey: options?.audioObjectKey,
      expiresAt,
      createdAt,
    };

    session.voicemailSummary = summary;
    session.voicemail = voicemail;
    session.handoffSummary = summary;
    session.pipecatPipelineContract.status = 'TERMINATED';
    session.latestDirective = {
      action: 'RECORD_VOICEMAIL_END',
      roomName: session.roomName,
      muteAgent: false,
      unmuteUserTrack: false,
      hangupAfterPlayback: true,
    };

    this.voicemails.set(voicemail.voicemailId, voicemail);
    this.store?.upsertVoicemail(voicemail);

    this.transition(session, targetState, 'Caller left message; AI voicemail saved');
    this.emitEvent(
      session,
      targetState === 'VOICEMAIL_SAVED'
        ? 'quant.pim.call.voicemail_saved'
        : 'quant.pim.call.voicemail_summary',
      { voicemailId: voicemail.voicemailId, voicemailSummary: summary },
    );

    this.persistSession(session);
    return structuredClone(session);
  }

  public getCallSession(callId: string): CallSession | undefined {
    const found = this.sessions.get(callId);
    return found ? structuredClone(found) : undefined;
  }

  public listCallSessions(ownerUserId?: string): CallSession[] {
    const out: CallSession[] = [];
    for (const s of this.sessions.values()) {
      if (!ownerUserId || s.ownerUserId === ownerUserId) {
        out.push(structuredClone(s));
      }
    }
    return out;
  }

  public listVoicemails(ownerUserId?: string): VoicemailRecord[] {
    const out: VoicemailRecord[] = [];
    for (const vm of this.voicemails.values()) {
      if (!ownerUserId || vm.ownerUserId === ownerUserId) {
        out.push(structuredClone(vm));
      }
    }
    return out;
  }

  public getEvents(): QuantPimCallEvent[] {
    return structuredClone(this.events);
  }

  private persistSession(session: CallSession): void {
    this.sessions.set(session.callId, session);
    this.store?.upsertCallSession(session);
  }

  private transition(session: CallSession, next: CallSessionState, reason: string): void {
    const now = new Date().toISOString();
    session.stateHistory.push({
      from: session.state,
      to: next,
      timestamp: now,
      reason,
    });
    session.state = next;
    session.updatedAt = now;
  }

  private emitEvent(
    session: CallSession,
    type: QuantPimCallEvent['type'],
    data: Record<string, unknown>,
  ): void {
    const event: QuantPimCallEvent = {
      specversion: '1.0',
      id: randomUUID(),
      source: 'quant-pim/ai-call-screener',
      type,
      time: new Date().toISOString(),
      ownerUserId: session.ownerUserId,
      callId: session.callId,
      data,
    };
    this.events.push(event);
    this.onEvent?.(event);
  }
}
