import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { PimSqliteStore } from '../../services/pim-core/src/sqlite-store.js';

export type CallerRiskVerdict =
  | 'TRUSTED_CONTACT'
  | 'USER_ALLOWED'
  | 'VERIFIED_BUSINESS'
  | 'UNKNOWN'
  | 'SUSPECT_SPAM'
  | 'CONFIRMED_SCAM'
  | 'USER_BLOCKED';

export type RecommendedCallAction = 'allow' | 'screen' | 'block';
export type PhoneRuleType = 'BLOCK' | 'ALLOW';

export type SpamReportCategory =
  | 'SCAM'
  | 'FRAUD_IMPERSONATION'
  | 'HARASSMENT'
  | 'ROBOCALL'
  | 'TELEMARKETER'
  | 'SAFE_VOUCH';

export interface TrustedContactEntry {
  ownerUserId: string;
  contactId: string;
  displayName: string;
  e164Phone: string;
  phoneHash: string;
  isVip: boolean;
  relationship?: string;
}

export interface VerifiedBusinessEntry {
  e164Phone: string;
  phoneHash: string;
  businessName: string;
  category: string;
  verifiedBy: 'STIR_SHAKEN_A' | 'QUANT_KYB' | 'CARRIER_REGISTRY';
  registeredAt: string;
}

export interface UserPhoneRule {
  ownerUserId: string;
  phoneHash: string;
  e164Phone: string;
  ruleType: PhoneRuleType;
  label?: string;
  reason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface SpamReportInput {
  phone: string;
  reporterUserId: string;
  category: SpamReportCategory;
  reporterTrustScore?: number; // 0.1 .. 2.0, default 1.0
  note?: string;
  reportedAt?: string;
  defaultCountryCode?: string;
}

export interface SpamReportRecord {
  id: string;
  phoneHash: string;
  reporterUserId: string;
  category: SpamReportCategory;
  reporterTrustScore: number;
  note?: string;
  reportedAt: string;
}

export interface CallerIdLookupResult {
  normalizedPhone: string;
  phoneHash: string;
  hashAlgorithm: 'sha256-salted' | 'sha256-peppered';
  verdict: CallerRiskVerdict;
  recommendedAction: RecommendedCallAction;
  userRule?: PhoneRuleType;
  spamScore: number; // 0..100
  scamConfidence: number; // 0..1
  reportCount: number;
  uniqueReporterCount: number;
  topCategory?: SpamReportCategory;
  displayName?: string;
  isVip: boolean;
  verifiedBusiness?: {
    businessName: string;
    category: string;
    verifiedBy: VerifiedBusinessEntry['verifiedBy'];
  };
  reason: string;
}

export class CallerIdError extends Error {
  public readonly code: string;
  public readonly statusCode: number;

  constructor(code: string, message: string, statusCode: number) {
    super(message);
    this.name = 'CallerIdError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const E164_STRICT_PATTERN = /^\+[1-9]\d{6,14}$/;

const CATEGORY_WEIGHTS: Record<SpamReportCategory, number> = {
  SCAM: 36,
  FRAUD_IMPERSONATION: 40,
  HARASSMENT: 30,
  ROBOCALL: 22,
  TELEMARKETER: 18,
  SAFE_VOUCH: -14,
};

/**
 * Strictly normalizes phone numbers to ITU-T E.164 (`+<country><subscriber>`, 7-15 digits).
 * Strips formatting noise (spaces, hyphens, parentheses, dots, tel: URI prefix).
 */
export function normalizeE164(rawPhone: string, defaultCountryCode?: string): string {
  if (!rawPhone || typeof rawPhone !== 'string') {
    throw new CallerIdError('INVALID_PHONE', 'Phone number is required', 400);
  }

  let cleaned = rawPhone.trim();
  if (cleaned.toLowerCase().startsWith('tel:')) {
    cleaned = cleaned.slice(4);
  }
  const semiIdx = cleaned.indexOf(';');
  if (semiIdx !== -1) {
    cleaned = cleaned.slice(0, semiIdx);
  }

  cleaned = cleaned.replace(/[\s().-]/g, '');

  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`;
  }

  if (!cleaned.startsWith('+')) {
    if (defaultCountryCode) {
      const cc = defaultCountryCode.startsWith('+')
        ? defaultCountryCode.replace(/[^\d+]/g, '')
        : `+${defaultCountryCode.replace(/\D/g, '')}`;
      const subscriber = cleaned.startsWith('0') ? cleaned.slice(1) : cleaned;
      cleaned = `${cc}${subscriber}`;
    } else {
      throw new CallerIdError(
        'MISSING_COUNTRY_CODE',
        `Phone number '${rawPhone}' must be in E.164 format starting with '+' (e.g. +919876543210 or +14155550199)`,
        400,
      );
    }
  }

  if (!E164_STRICT_PATTERN.test(cleaned)) {
    throw new CallerIdError(
      'INVALID_E164_PHONE',
      `Normalized phone '${cleaned}' violates ITU-T E.164 (expected +[1-9] followed by 6-14 digits)`,
      400,
    );
  }

  return cleaned;
}

/**
 * Computes a deterministic privacy-safe SHA-256 / HMAC-SHA256 salted lookup hash
 * for an E.164 number so raw caller numbers never leak across crowdsourced spam queries.
 */
export function hashPhoneNumber(
  e164Phone: string,
  pepper = 'quant-pim-caller-id-v1',
  salt?: string,
): string {
  const normalized = normalizeE164(e164Phone);
  if (salt && salt.trim().length > 0) {
    return createHmac('sha256', salt).update(`${pepper}:${normalized}`).digest('hex');
  }
  return createHash('sha256').update(`${pepper}:${normalized}`).digest('hex');
}

export interface CallerIdGraphOptions {
  hashPepper?: string;
  hashSalt?: string;
  nowProvider?: () => Date;
  store?: PimSqliteStore;
}

/**
 * Crowdsourced Spam/Scam Caller-ID Reputation Graph (ADR-004).
 * Combines privacy-safe salted SHA-256 phone hashing, per-user blocklist/allowlist,
 * trusted/VIP contacts, verified KYB/STIR-SHAKEN businesses, anti-brigading
 * weighted spam scoring, and durable node:sqlite WAL persistence.
 */
export class CallerIdGraph {
  private readonly hashPepper: string;
  private readonly hashSalt?: string;
  private readonly nowProvider: () => Date;
  private readonly store?: PimSqliteStore;
  // ownerUserId -> (phoneHash -> TrustedContactEntry)
  private readonly trustedContacts = new Map<string, Map<string, TrustedContactEntry>>();
  // ownerUserId -> (phoneHash -> UserPhoneRule)
  private readonly userPhoneRules = new Map<string, Map<string, UserPhoneRule>>();
  // phoneHash -> VerifiedBusinessEntry
  private readonly verifiedBusinesses = new Map<string, VerifiedBusinessEntry>();
  // phoneHash -> (reporterUserId -> latest SpamReportRecord)
  private readonly reportsByPhoneHash = new Map<string, Map<string, SpamReportRecord>>();

  constructor(options: CallerIdGraphOptions = {}) {
    this.hashPepper = options.hashPepper ?? 'quant-pim-caller-id-v1';
    this.hashSalt = options.hashSalt;
    this.nowProvider = options.nowProvider ?? (() => new Date());
    this.store = options.store;

    if (this.store) {
      this.hydrateFromStore();
    }
  }

  private hydrateFromStore(): void {
    if (!this.store) return;

    for (const tc of this.store.listTrustedContacts<TrustedContactEntry>()) {
      let book = this.trustedContacts.get(tc.ownerUserId);
      if (!book) {
        book = new Map<string, TrustedContactEntry>();
        this.trustedContacts.set(tc.ownerUserId, book);
      }
      book.set(tc.phoneHash, tc);
    }

    for (const biz of this.store.listVerifiedBusinesses<VerifiedBusinessEntry>()) {
      this.verifiedBusinesses.set(biz.phoneHash, biz);
    }

    for (const rep of this.store.listAllSpamReports<SpamReportRecord>()) {
      let byReporter = this.reportsByPhoneHash.get(rep.phoneHash);
      if (!byReporter) {
        byReporter = new Map<string, SpamReportRecord>();
        this.reportsByPhoneHash.set(rep.phoneHash, byReporter);
      }
      byReporter.set(rep.reporterUserId, rep);
    }
  }

  private getOrLoadUserRule(ownerUserId: string, phoneHash: string): UserPhoneRule | undefined {
    const cached = this.userPhoneRules.get(ownerUserId)?.get(phoneHash);
    if (cached) return cached;
    if (this.store) {
      const fromDb = this.store.getUserPhoneRule(ownerUserId, phoneHash);
      if (fromDb) {
        let rules = this.userPhoneRules.get(ownerUserId);
        if (!rules) {
          rules = new Map<string, UserPhoneRule>();
          this.userPhoneRules.set(ownerUserId, rules);
        }
        rules.set(phoneHash, fromDb);
        return fromDb;
      }
    }
    return undefined;
  }

  public hashPhone(rawPhone: string, defaultCountryCode?: string): {
    normalizedPhone: string;
    phoneHash: string;
    hashAlgorithm: 'sha256-salted' | 'sha256-peppered';
  } {
    const normalizedPhone = normalizeE164(rawPhone, defaultCountryCode);
    const phoneHash = hashPhoneNumber(normalizedPhone, this.hashPepper, this.hashSalt);
    return {
      normalizedPhone,
      phoneHash,
      hashAlgorithm: this.hashSalt ? 'sha256-salted' : 'sha256-peppered',
    };
  }

  public blockNumber(input: {
    ownerUserId: string;
    phone: string;
    reason?: string;
    label?: string;
    defaultCountryCode?: string;
  }): UserPhoneRule {
    return this.setPhoneRule({ ...input, ruleType: 'BLOCK' });
  }

  public allowNumber(input: {
    ownerUserId: string;
    phone: string;
    label?: string;
    reason?: string;
    defaultCountryCode?: string;
  }): UserPhoneRule {
    return this.setPhoneRule({ ...input, ruleType: 'ALLOW' });
  }

  public setPhoneRule(input: {
    ownerUserId: string;
    phone: string;
    ruleType: PhoneRuleType;
    label?: string;
    reason?: string;
    defaultCountryCode?: string;
  }): UserPhoneRule {
    if (!input.ownerUserId?.trim()) {
      throw new CallerIdError('INVALID_OWNER', 'ownerUserId is required', 400);
    }
    const { normalizedPhone, phoneHash } = this.hashPhone(input.phone, input.defaultCountryCode);
    const now = this.nowProvider().toISOString();
    const existing = this.getOrLoadUserRule(input.ownerUserId, phoneHash);

    const rule: UserPhoneRule = {
      ownerUserId: input.ownerUserId,
      phoneHash,
      e164Phone: normalizedPhone,
      ruleType: input.ruleType,
      label: input.label?.trim() || undefined,
      reason: input.reason?.trim() || undefined,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    let map = this.userPhoneRules.get(input.ownerUserId);
    if (!map) {
      map = new Map<string, UserPhoneRule>();
      this.userPhoneRules.set(input.ownerUserId, map);
    }
    map.set(phoneHash, rule);
    this.store?.upsertUserPhoneRule(rule);
    return structuredClone(rule);
  }

  public removePhoneRule(
    ownerUserId: string,
    phone: string,
    defaultCountryCode?: string,
  ): boolean {
    if (!ownerUserId?.trim()) {
      throw new CallerIdError('INVALID_OWNER', 'ownerUserId is required', 400);
    }
    const { phoneHash } = this.hashPhone(phone, defaultCountryCode);
    const deletedMem = this.userPhoneRules.get(ownerUserId)?.delete(phoneHash) ?? false;
    const deletedDb = this.store?.deleteUserPhoneRule(ownerUserId, phoneHash) ?? false;
    return deletedMem || deletedDb;
  }

  public listPhoneRules(ownerUserId: string, ruleType?: PhoneRuleType): UserPhoneRule[] {
    if (!ownerUserId?.trim()) {
      throw new CallerIdError('INVALID_OWNER', 'ownerUserId is required', 400);
    }
    if (this.store) {
      return this.store.listUserPhoneRules(ownerUserId, ruleType);
    }
    const map = this.userPhoneRules.get(ownerUserId);
    if (!map) return [];
    const list = Array.from(map.values()).filter((r) => !ruleType || r.ruleType === ruleType);
    return structuredClone(list);
  }

  public registerTrustedContact(input: {
    ownerUserId: string;
    contactId: string;
    displayName: string;
    phone: string;
    isVip?: boolean;
    relationship?: string;
    defaultCountryCode?: string;
  }): TrustedContactEntry {
    if (!input.ownerUserId?.trim()) {
      throw new CallerIdError('INVALID_OWNER', 'ownerUserId is required', 400);
    }
    const { normalizedPhone, phoneHash } = this.hashPhone(input.phone, input.defaultCountryCode);

    let ownerBook = this.trustedContacts.get(input.ownerUserId);
    if (!ownerBook) {
      ownerBook = new Map<string, TrustedContactEntry>();
      this.trustedContacts.set(input.ownerUserId, ownerBook);
    }

    const entry: TrustedContactEntry = {
      ownerUserId: input.ownerUserId,
      contactId: input.contactId,
      displayName: input.displayName.trim(),
      e164Phone: normalizedPhone,
      phoneHash,
      isVip: input.isVip ?? false,
      relationship: input.relationship,
    };

    ownerBook.set(phoneHash, entry);
    this.store?.upsertTrustedContact(entry, this.nowProvider().toISOString());
    return structuredClone(entry);
  }

  public unregisterTrustedContact(ownerUserId: string, contactId: string): void {
    const ownerBook = this.trustedContacts.get(ownerUserId);
    if (ownerBook) {
      for (const [phoneHash, entry] of ownerBook.entries()) {
        if (entry.contactId === contactId) {
          ownerBook.delete(phoneHash);
        }
      }
    }
    this.store?.deleteTrustedContactsByContactId(ownerUserId, contactId);
  }

  public registerVerifiedBusiness(input: {
    phone: string;
    businessName: string;
    category: string;
    verifiedBy?: VerifiedBusinessEntry['verifiedBy'];
    defaultCountryCode?: string;
  }): VerifiedBusinessEntry {
    const { normalizedPhone, phoneHash } = this.hashPhone(input.phone, input.defaultCountryCode);
    const entry: VerifiedBusinessEntry = {
      e164Phone: normalizedPhone,
      phoneHash,
      businessName: input.businessName.trim(),
      category: input.category.trim(),
      verifiedBy: input.verifiedBy ?? 'QUANT_KYB',
      registeredAt: this.nowProvider().toISOString(),
    };
    this.verifiedBusinesses.set(phoneHash, entry);
    this.store?.upsertVerifiedBusiness(entry);
    return structuredClone(entry);
  }

  public submitReport(input: SpamReportInput): {
    report: SpamReportRecord;
    lookup: CallerIdLookupResult;
  } {
    if (!input.reporterUserId?.trim()) {
      throw new CallerIdError('INVALID_REPORTER', 'reporterUserId is required', 400);
    }
    const { normalizedPhone, phoneHash } = this.hashPhone(input.phone, input.defaultCountryCode);
    const clampedTrust = Math.max(0.1, Math.min(2.0, input.reporterTrustScore ?? 1.0));

    let reporters = this.reportsByPhoneHash.get(phoneHash);
    if (!reporters) {
      reporters = new Map<string, SpamReportRecord>();
      this.reportsByPhoneHash.set(phoneHash, reporters);
    }

    const report: SpamReportRecord = {
      id: `rep_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
      phoneHash,
      reporterUserId: input.reporterUserId,
      category: input.category,
      reporterTrustScore: clampedTrust,
      note: input.note,
      reportedAt: input.reportedAt ?? this.nowProvider().toISOString(),
    };

    // Deduplicate per reporterUserId to prevent spam-bombing / brigading
    reporters.set(input.reporterUserId, report);
    this.store?.upsertSpamReport(report);

    const lookup = this.lookup(normalizedPhone);
    this.store?.upsertReputationSnapshot({
      phoneHash: lookup.phoneHash,
      spamScore: lookup.spamScore,
      scamConfidence: lookup.scamConfidence,
      verdict: lookup.verdict,
      reportCount: lookup.reportCount,
      uniqueReporterCount: lookup.uniqueReporterCount,
      topCategory: lookup.topCategory,
      updatedAt: this.nowProvider().toISOString(),
    });

    return { report: structuredClone(report), lookup };
  }

  public lookup(
    rawPhone: string,
    ownerUserId?: string,
    defaultCountryCode?: string,
  ): CallerIdLookupResult {
    const { normalizedPhone, phoneHash, hashAlgorithm } = this.hashPhone(rawPhone, defaultCountryCode);

    // 1. Personal blocklist / allowlist rules take absolute precedence for this user
    if (ownerUserId) {
      const rule = this.getOrLoadUserRule(ownerUserId, phoneHash);
      if (rule?.ruleType === 'BLOCK') {
        return {
          normalizedPhone,
          phoneHash,
          hashAlgorithm,
          verdict: 'USER_BLOCKED',
          recommendedAction: 'block',
          userRule: 'BLOCK',
          spamScore: 100,
          scamConfidence: 1,
          reportCount: 0,
          uniqueReporterCount: 0,
          displayName: rule.label,
          isVip: false,
          reason: rule.reason
            ? `Blocked by user rule (${rule.reason})`
            : 'Number is on user personal blocklist',
        };
      }
      if (rule?.ruleType === 'ALLOW') {
        return {
          normalizedPhone,
          phoneHash,
          hashAlgorithm,
          verdict: 'USER_ALLOWED',
          recommendedAction: 'allow',
          userRule: 'ALLOW',
          spamScore: 0,
          scamConfidence: 0,
          reportCount: 0,
          uniqueReporterCount: 0,
          displayName: rule.label,
          isVip: false,
          reason: rule.label
            ? `Allowlisted caller (${rule.label})`
            : 'Number is on user personal allowlist',
        };
      }

      // 2. Personal trusted / VIP address book
      const trusted = this.trustedContacts.get(ownerUserId)?.get(phoneHash);
      if (trusted) {
        return {
          normalizedPhone,
          phoneHash,
          hashAlgorithm,
          verdict: 'TRUSTED_CONTACT',
          recommendedAction: 'allow',
          spamScore: 0,
          scamConfidence: 0,
          reportCount: 0,
          uniqueReporterCount: 0,
          displayName: trusted.displayName,
          isVip: trusted.isVip,
          reason: trusted.isVip
            ? `Saved VIP contact (${trusted.displayName})`
            : `Saved trusted contact (${trusted.displayName})`,
        };
      }
    }

    // 3. Community reputation reports using time-decayed weighted scoring
    const reporters = this.reportsByPhoneHash.get(phoneHash);
    const reportList = reporters ? Array.from(reporters.values()) : [];
    const nowMs = this.nowProvider().getTime();

    let rawWeightedScore = 0;
    let scamWeightedScore = 0;
    let severeScamReporters = 0;
    const categoryTotals = new Map<SpamReportCategory, number>();

    for (const report of reportList) {
      const ageDays = Math.max(0, (nowMs - Date.parse(report.reportedAt)) / 86_400_000);
      const decay = Math.pow(0.5, ageDays / 90);
      const weight = CATEGORY_WEIGHTS[report.category] * report.reporterTrustScore * decay;
      rawWeightedScore += weight;

      if (report.category === 'SCAM' || report.category === 'FRAUD_IMPERSONATION') {
        scamWeightedScore += weight;
        severeScamReporters += 1;
      }

      if (report.category !== 'SAFE_VOUCH') {
        categoryTotals.set(
          report.category,
          (categoryTotals.get(report.category) ?? 0) + Math.abs(weight),
        );
      }
    }

    const spamScore = Math.max(0, Math.min(100, Math.round(rawWeightedScore)));
    const scamConfidence = Number(Math.max(0, Math.min(1, scamWeightedScore / 100)).toFixed(3));

    let topCategory: SpamReportCategory | undefined;
    let topWeight = 0;
    for (const [cat, weight] of categoryTotals.entries()) {
      if (weight > topWeight) {
        topWeight = weight;
        topCategory = cat;
      }
    }

    const verifiedBusiness = this.verifiedBusinesses.get(phoneHash);

    const isConfirmedScam =
      spamScore >= 75 || (severeScamReporters >= 2 && scamWeightedScore >= 65);

    if (isConfirmedScam) {
      return {
        normalizedPhone,
        phoneHash,
        hashAlgorithm,
        verdict: 'CONFIRMED_SCAM',
        recommendedAction: 'block',
        spamScore,
        scamConfidence,
        reportCount: reportList.length,
        uniqueReporterCount: reportList.length,
        topCategory: topCategory ?? 'SCAM',
        isVip: false,
        reason: `Confirmed scam/fraud caller (score=${spamScore}, reporters=${reportList.length})`,
      };
    }

    if (spamScore >= 35) {
      return {
        normalizedPhone,
        phoneHash,
        hashAlgorithm,
        verdict: 'SUSPECT_SPAM',
        recommendedAction: 'screen',
        spamScore,
        scamConfidence,
        reportCount: reportList.length,
        uniqueReporterCount: reportList.length,
        topCategory,
        displayName: verifiedBusiness?.businessName,
        isVip: false,
        verifiedBusiness: verifiedBusiness
          ? {
              businessName: verifiedBusiness.businessName,
              category: verifiedBusiness.category,
              verifiedBy: verifiedBusiness.verifiedBy,
            }
          : undefined,
        reason: `Suspected spam/telemarketer (score=${spamScore}, category=${topCategory ?? 'TELEMARKETER'})`,
      };
    }

    if (verifiedBusiness) {
      return {
        normalizedPhone,
        phoneHash,
        hashAlgorithm,
        verdict: 'VERIFIED_BUSINESS',
        recommendedAction: 'allow',
        spamScore,
        scamConfidence,
        reportCount: reportList.length,
        uniqueReporterCount: reportList.length,
        displayName: verifiedBusiness.businessName,
        isVip: false,
        verifiedBusiness: {
          businessName: verifiedBusiness.businessName,
          category: verifiedBusiness.category,
          verifiedBy: verifiedBusiness.verifiedBy,
        },
        reason: `Verified business (${verifiedBusiness.businessName} · ${verifiedBusiness.verifiedBy})`,
      };
    }

    return {
      normalizedPhone,
      phoneHash,
      hashAlgorithm,
      verdict: 'UNKNOWN',
      recommendedAction: 'screen',
      spamScore,
      scamConfidence,
      reportCount: reportList.length,
      uniqueReporterCount: reportList.length,
      topCategory,
      isVip: false,
      reason: 'Unrecognized caller not in contacts or verified directory',
    };
  }
}
