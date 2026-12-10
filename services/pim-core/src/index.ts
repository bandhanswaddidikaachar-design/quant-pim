import {
  QuantCalendarEngine,
  type QuantMeetInviteHook,
} from '../../../calendar/src/calendar-engine.js';
import {
  AiCallScreenerEngine,
  type QuantPimCallEvent,
  type ScreenerProtocolMode,
} from '../../../contacts/src/call-screener.js';
import { CallerIdGraph } from '../../../contacts/src/caller-id-graph.js';
import { ContactsStore } from './contacts-store.js';
import { PimSqliteStore } from './sqlite-store.js';

export * from './sqlite-store.js';
export * from './contacts-store.js';

export interface DurablePimRuntimeOptions {
  /** SQLite WAL file path or ':memory:'. */
  dbPath?: string;
  hashPepper?: string;
  hashSalt?: string;
  meetBaseUrl?: string;
  sipTrunkId?: string;
  quantiAiEndpoint?: string;
  stateMachine?: ScreenerProtocolMode;
  requireExplicitConsent?: boolean;
  quantMeetHook?: QuantMeetInviteHook;
  onCallEvent?: (event: QuantPimCallEvent) => void;
}

export interface DurablePimRuntime {
  store: PimSqliteStore;
  callerIdGraph: CallerIdGraph;
  callScreener: AiCallScreenerEngine;
  calendar: QuantCalendarEngine;
  contacts: ContactsStore;
  close: () => void;
}

/**
 * Boots the complete QuantPIM durable core backed by node:sqlite WAL.
 * Opening a second runtime against the same `dbPath` hydrates all persisted
 * calendars, events, contacts, Caller-ID rules/reports, consents, calls, and voicemails.
 */
export function createDurablePimRuntime(
  options: DurablePimRuntimeOptions = {},
): DurablePimRuntime {
  const store = new PimSqliteStore({ dbPath: options.dbPath });
  const callerIdGraph = new CallerIdGraph({
    hashPepper: options.hashPepper,
    hashSalt: options.hashSalt,
    store,
  });
  const callScreener = new AiCallScreenerEngine(callerIdGraph, {
    sipTrunkId: options.sipTrunkId,
    quantiAiEndpoint: options.quantiAiEndpoint,
    stateMachine: options.stateMachine ?? 'v2',
    requireExplicitConsent: options.requireExplicitConsent ?? true,
    onEvent: options.onCallEvent,
    store,
  });
  const calendar = new QuantCalendarEngine({
    meetBaseUrl: options.meetBaseUrl,
    quantMeetHook: options.quantMeetHook,
    store,
  });
  const contacts = new ContactsStore(callerIdGraph, store);

  return {
    store,
    callerIdGraph,
    callScreener,
    calendar,
    contacts,
    close: () => store.close(),
  };
}
