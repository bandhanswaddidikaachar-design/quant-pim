import { randomUUID } from 'node:crypto';
import {
  CallerIdGraph,
  normalizeE164,
  type CallerIdLookupResult,
} from './caller-id-graph.js';

export type CallSessionState =
  | 'RINGING'
  | 'AI_SCREENING'
  | 'USER_TAKEOVER'
  | 'AI_POLITE_DECLINE'
  | 'VOICEMAIL_SUMMARY'
  | 'AUTO_BLOCKED'
  | 'DIRECT_RING';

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
  state: CallSessionState;
  callerId: CallerIdLookupResult;
  detectedIntent: CallerIntent;
  intentConfidence: number;
  inferredCallerName?: string;
  handoffSummary?: string;
  voicemailSummary?: string;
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
    | 'quant.pim.call.ai_screening_started'
    | 'quant.pim.call.transcript_turn'
    | 'quant.pim.call.ai_polite_decline'
    | 'quant.pim.call.user_takeover'
    | 'quant.pim.call.voicemail_summary';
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

  // Guarantee strict single-line handoff banner
  return summary.replace(/[\r\n]+/g, ' ').trim();
}

export interface AiCallScreenerOptions {
  sipTrunkId?: string;
  onEvent?: (event: QuantPimCallEvent) => void;
}

/**
 * Truecaller-Killer Live AI Call Screener Engine (ADR-004).
 * Orchestrates LiveKit SIP + LiveKit Agents + Pipecat real-time call screening,
 * crowdsourced scam auto-blocking, telemarketer auto-hangup, and 1-tap seamless
 * human barge-in handoff.
 */
export class AiCallScreenerEngine {
  public readonly callerIdGraph: CallerIdGraph;
  private readonly sessions = new Map<string, CallSession>();
  private readonly events: QuantPimCallEvent[] = [];
  private readonly sipTrunkId: string;
  private readonly onEvent?: (event: QuantPimCallEvent) => void;

  constructor(callerIdGraph?: CallerIdGraph, options: AiCallScreenerOptions = {}) {
    this.callerIdGraph = callerIdGraph ?? new CallerIdGraph();
    this.sipTrunkId = options.sipTrunkId ?? 'lk_sip_trunk_quant_in_01';
    this.onEvent = options.onEvent;
  }

  /**
   * Handles an incoming PSTN/SIP call:
   * - Saved VIP/trusted contacts -> DIRECT_RING
   * - Confirmed scams -> AUTO_BLOCKED (SIP 603 Decline)
   * - Unknown / suspect spam / unverified callers -> AI_SCREENING via LiveKit SIP room
   */
  public handleIncomingCall(request: IncomingCallRequest): CallSession {
    if (!request.ownerUserId?.trim()) {
      throw new CallScreenerError('INVALID_REQUEST', 'ownerUserId is required', 400);
    }

    const fromPhone = normalizeE164(request.fromPhone, request.defaultCountryCode);
    const toPhone = normalizeE164(request.toPhone, request.defaultCountryCode);
    const lookup = this.callerIdGraph.lookup(fromPhone, request.ownerUserId);

    const callId = `call_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const sipCallId = request.sipCallId ?? `sip-${randomUUID()}`;
    const roomName = `quant-screen-${callId}`;
    const userDisplayName = request.userDisplayName?.trim() || 'the Quant user';
    const now = new Date().toISOString();

    const session: CallSession = {
      callId,
      sipCallId,
      ownerUserId: request.ownerUserId,
      userDisplayName,
      fromPhone,
      fromPhoneHash: lookup.phoneHash,
      toPhone,
      roomName,
      state: 'RINGING',
      callerId: lookup,
      detectedIntent: 'UNDETERMINED',
      intentConfidence: 0,
      inferredCallerName: lookup.displayName,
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

    // Route according to ADR-004 policy
    if (lookup.verdict === 'TRUSTED_CONTACT') {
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
        `Bypassing AI screener for saved ${lookup.isVip ? 'VIP' : 'trusted'} contact ${lookup.displayName ?? fromPhone}`,
      );
      this.emitEvent(session, 'quant.pim.call.direct_ring', {
        displayName: lookup.displayName,
        isVip: lookup.isVip,
      });
    } else if (lookup.verdict === 'CONFIRMED_SCAM') {
      session.detectedIntent = 'SCAM';
      session.intentConfidence = Math.max(0.95, lookup.scamConfidence);
      session.latestDirective = {
        action: 'SIP_REJECT',
        roomName,
        muteAgent: true,
        unmuteUserTrack: false,
        sipStatusCode: 603,
        sipTrunkId: this.sipTrunkId,
      };
      this.transition(
        session,
        'AUTO_BLOCKED',
        `Auto-blocked confirmed scammer (score=${lookup.spamScore}, reporters=${lookup.uniqueReporterCount})`,
      );
      this.emitEvent(session, 'quant.pim.call.auto_blocked', {
        spamScore: lookup.spamScore,
        phoneHash: lookup.phoneHash,
      });
    } else {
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

      const greeting: TranscriptTurn = {
        turnId: `trn_${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        speaker: 'QUANTY_AI',
        text: `Hi, you've reached ${userDisplayName}'s Quanty assistant. May I ask who is calling and what this is regarding?`,
        timestamp: new Date().toISOString(),
      };
      session.transcript.push(greeting);
      session.handoffSummary = buildOneLineHandoffSummary(session);

      this.emitEvent(session, 'quant.pim.call.ai_screening_started', {
        roomName,
        verdict: lookup.verdict,
        spamScore: lookup.spamScore,
      });
    }

    this.sessions.set(callId, session);
    return structuredClone(session);
  }

  /**
   * Streams a live speech turn into the call transcript.
   * Classifies caller intent deterministically and auto-declines detected
   * TELEMARKETER or SCAM calls politely without ringing the user.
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
    if (session.state === 'AUTO_BLOCKED' || session.state === 'AI_POLITE_DECLINE') {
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

      // Auto-polite-hangup if Quanty AI is screening and caller is a TELEMARKETER or SCAM
      if (session.state === 'AI_SCREENING' && (intent === 'TELEMARKETER' || intent === 'SCAM')) {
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

        session.latestDirective = {
          action: 'PLAY_DECLINE_AND_HANGUP',
          roomName: session.roomName,
          muteAgent: false,
          unmuteUserTrack: false,
          declineScript,
          hangupAfterPlayback: true,
        };

        this.transition(
          session,
          'AI_POLITE_DECLINE',
          `Auto-declined live ${intent} call (confidence=${confidence})`,
        );

        this.emitEvent(session, 'quant.pim.call.ai_polite_decline', {
          intent,
          confidence,
          roomName: session.roomName,
        });
      }
    } else {
      this.emitEvent(session, 'quant.pim.call.transcript_turn', {
        turnId: turn.turnId,
        speaker: turn.speaker,
      });
    }

    return {
      call: structuredClone(session),
      turn: structuredClone(turn),
      autoDeclined,
    };
  }

  /**
   * 1-Tap Seamless User Barge-In ("Take Over Call"):
   * Immediately transitions session to USER_TAKEOVER, emits LiveKit SIP
   * control directive { muteAgent: true, unmuteUserTrack: true, roomName },
   * and returns a crisp 1-line AI handoff summary.
   */
  public takeOverCall(callId: string): TakeOverCallResult {
    const session = this.sessions.get(callId);
    if (!session) {
      throw new CallScreenerError('CALL_NOT_FOUND', `Call session '${callId}' not found`, 404);
    }

    if (
      session.state !== 'AI_SCREENING' &&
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

    this.transition(
      session,
      'USER_TAKEOVER',
      `User tapped 1-tap barge-in; Quanty AI muted and user audio track unmuted in '${session.roomName}'`,
    );

    this.emitEvent(session, 'quant.pim.call.user_takeover', {
      roomName: session.roomName,
      handoffSummary,
      detectedIntent: session.detectedIntent,
    });

    return {
      call: structuredClone(session),
      liveKitDirective: structuredClone(liveKitDirective),
      handoffSummary,
    };
  }

  /**
   * Transitions an unanswered AI-screened call into a concise AI voicemail summary.
   */
  public completeAsVoicemail(callId: string): CallSession {
    const session = this.sessions.get(callId);
    if (!session) {
      throw new CallScreenerError('CALL_NOT_FOUND', `Call session '${callId}' not found`, 404);
    }
    if (session.state !== 'AI_SCREENING') {
      throw new CallScreenerError(
        'INVALID_STATE',
        `Call '${callId}' must be in AI_SCREENING to finalize voicemail (current: ${session.state})`,
        409,
      );
    }

    const summary = buildOneLineHandoffSummary(session);
    session.voicemailSummary = summary;
    session.handoffSummary = summary;
    session.latestDirective = {
      action: 'RECORD_VOICEMAIL_END',
      roomName: session.roomName,
      muteAgent: false,
      unmuteUserTrack: false,
      hangupAfterPlayback: true,
    };

    this.transition(session, 'VOICEMAIL_SUMMARY', 'Caller left message; AI summary archived');
    this.emitEvent(session, 'quant.pim.call.voicemail_summary', { voicemailSummary: summary });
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

  public getEvents(): QuantPimCallEvent[] {
    return structuredClone(this.events);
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
