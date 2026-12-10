export type PimRecurrenceFrequency = 'DAILY' | 'WEEKLY' | 'MONTHLY';
export type PimWeekdayCode = 'SU' | 'MO' | 'TU' | 'WE' | 'TH' | 'FR' | 'SA';

export interface PimRecurrenceRule {
  freq: PimRecurrenceFrequency;
  interval?: number;
  count?: number;
  until?: string;
  byDay?: PimWeekdayCode[];
}

export interface PimEventAttendee {
  email: string;
  name?: string;
  partstat?: 'NEEDS-ACTION' | 'ACCEPTED' | 'DECLINED' | 'TENTATIVE';
}

export interface PimQuantMeetAttachment {
  provider: 'livekit';
  roomName: string;
  joinUrl: string;
  sipDialIn?: string;
  hostUserId: string;
  attachedAt: string;
  passcodeProtected?: boolean;
  metadata?: Record<string, unknown>;
}

export interface PimCalendar {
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

export interface PimCalendarEvent {
  id: string;
  uid: string;
  calendarId: string;
  ownerUserId: string;
  summary: string;
  description?: string;
  location?: string;
  start: string;
  end: string;
  timezone: string;
  isAllDay?: boolean;
  attendees: PimEventAttendee[];
  organizer?: { email: string; name?: string };
  rrule?: PimRecurrenceRule;
  exdates?: string[];
  conference?: { provider: 'livekit'; roomName: string; joinUrl: string };
  quantMeetAttachment?: PimQuantMeetAttachment;
  status: 'CONFIRMED' | 'TENTATIVE' | 'CANCELLED';
  sequence?: number;
  createdAt: string;
  updatedAt: string;
}

export interface PimEventOccurrence {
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

export interface PimTimeInterval {
  startIso: string;
  endIso: string;
  durationMinutes: number;
}

export interface PimCalendarConflict {
  eventAId: string;
  eventASummary: string;
  eventBId: string;
  eventBSummary: string;
  overlapStartIso: string;
  overlapEndIso: string;
}

export interface PimFreeBusyResult {
  ownerUserId: string;
  timezone: string;
  windowStartIso: string;
  windowEndIso: string;
  occurrences: PimEventOccurrence[];
  busySlots: PimTimeInterval[];
  freeSlots: PimTimeInterval[];
  conflicts: PimCalendarConflict[];
}

export interface PimCreateEventInput {
  ownerUserId?: string;
  calendarId?: string;
  uid?: string;
  summary: string;
  description?: string;
  location?: string;
  start: string;
  end: string;
  timezone?: string;
  isAllDay?: boolean;
  attendees?: PimEventAttendee[];
  rrule?: PimRecurrenceRule;
  exdates?: string[];
  includeLiveKitMeeting?: boolean;
  status?: 'CONFIRMED' | 'TENTATIVE' | 'CANCELLED';
}

export interface PimUpdateEventInput {
  summary?: string;
  description?: string;
  location?: string;
  start?: string;
  end?: string;
  timezone?: string;
  isAllDay?: boolean;
  attendees?: PimEventAttendee[];
  rrule?: PimRecurrenceRule | null;
  exdates?: string[];
  status?: 'CONFIRMED' | 'TENTATIVE' | 'CANCELLED';
  includeLiveKitMeeting?: boolean;
}

export interface PimContactPhone {
  value: string;
  types: string[];
}

export interface PimContactEmail {
  value: string;
  types: string[];
}

export interface PimStructuredName {
  family: string;
  given: string;
  additional?: string;
  prefix?: string;
  suffix?: string;
}

export interface PimContact {
  id: string;
  uid: string;
  ownerUserId: string;
  fn: string;
  n?: PimStructuredName;
  phones: PimContactPhone[];
  emails: PimContactEmail[];
  org?: string;
  title?: string;
  note?: string;
  categories: string[];
  isVip: boolean;
  rev?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PimCreateContactInput {
  ownerUserId?: string;
  displayName?: string;
  fn?: string;
  n?: PimStructuredName;
  phone?: string;
  phones?: Array<string | PimContactPhone>;
  email?: string;
  emails?: Array<string | PimContactEmail>;
  org?: string;
  title?: string;
  note?: string;
  categories?: string[];
  isVip?: boolean;
  defaultCountryCode?: string;
}

export interface PimUpdateContactInput {
  displayName?: string;
  fn?: string;
  n?: PimStructuredName;
  phones?: Array<string | PimContactPhone>;
  emails?: Array<string | PimContactEmail>;
  org?: string;
  title?: string;
  note?: string;
  categories?: string[];
  isVip?: boolean;
  defaultCountryCode?: string;
}

export type PimCallerRiskVerdict =
  | 'TRUSTED_CONTACT'
  | 'USER_ALLOWED'
  | 'VERIFIED_BUSINESS'
  | 'UNKNOWN'
  | 'SUSPECT_SPAM'
  | 'CONFIRMED_SCAM'
  | 'USER_BLOCKED';

export type PimSpamReportCategory =
  | 'SCAM'
  | 'FRAUD_IMPERSONATION'
  | 'HARASSMENT'
  | 'ROBOCALL'
  | 'TELEMARKETER'
  | 'SAFE_VOUCH';

export type PimPhoneRuleType = 'BLOCK' | 'ALLOW';

export interface PimPhoneRule {
  ownerUserId: string;
  phoneHash: string;
  e164Phone: string;
  ruleType: PimPhoneRuleType;
  label?: string;
  reason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PimCallerIdLookup {
  normalizedPhone: string;
  phoneHash: string;
  hashAlgorithm: 'sha256-salted' | 'sha256-peppered';
  verdict: PimCallerRiskVerdict;
  recommendedAction: 'allow' | 'screen' | 'block';
  userRule?: PimPhoneRuleType;
  spamScore: number;
  scamConfidence: number;
  reportCount: number;
  uniqueReporterCount: number;
  topCategory?: PimSpamReportCategory;
  displayName?: string;
  isVip: boolean;
  verifiedBusiness?: {
    businessName: string;
    category: string;
    verifiedBy: string;
  };
  reason: string;
}

export type PimCallSessionState =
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

export interface PimTranscriptTurn {
  turnId: string;
  speaker: 'CALLER' | 'QUANTY_AI' | 'USER';
  text: string;
  timestamp: string;
  classifiedIntent?: string;
  confidence?: number;
}

export interface PimCallSession {
  callId: string;
  sipCallId: string;
  ownerUserId: string;
  userDisplayName: string;
  fromPhone: string;
  fromPhoneHash: string;
  toPhone: string;
  roomName: string;
  protocolMode: 'v1' | 'v2';
  state: PimCallSessionState;
  explicitConsent: boolean;
  consentTimestamp?: string;
  aiDisclosureText: string;
  callerId: PimCallerIdLookup;
  detectedIntent: string;
  intentConfidence: number;
  inferredCallerName?: string;
  handoffSummary?: string;
  voicemailSummary?: string;
  liveKitSipContract: Record<string, unknown>;
  pipecatPipelineContract: Record<string, unknown>;
  latestDirective: {
    action: string;
    roomName: string;
    muteAgent: boolean;
    unmuteUserTrack: boolean;
    sipStatusCode?: number;
    disconnectAgentAfterMs?: number;
  };
  transcript: PimTranscriptTurn[];
  stateHistory: Array<{ from?: PimCallSessionState; to: PimCallSessionState; timestamp: string; reason: string }>;
  createdAt: string;
  updatedAt: string;
}

export interface PimScreenerConsent {
  ownerUserId: string;
  explicitConsent: boolean;
  disclosureAcknowledged: boolean;
  recordingRetentionDays: number;
  consentVersion: string;
  consentedAt: string;
  updatedAt: string;
}

export interface PimVoicemail {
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
