import { randomUUID } from 'node:crypto';
import { CallerIdGraph, normalizeE164 } from '../../../contacts/src/caller-id-graph.js';
import {
  parseVCard,
  serializeVCard,
  VCardError,
  type VCardContact,
  type VCardEmail,
  type VCardPhone,
  type VCardStructuredName,
} from '../../../contacts/src/vcard-codec.js';
import type { PimSqliteStore } from './sqlite-store.js';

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

export interface UpdateContactRequest {
  displayName?: string;
  fn?: string;
  n?: VCardStructuredName;
  phones?: Array<string | VCardPhone>;
  emails?: Array<string | VCardEmail>;
  org?: string;
  title?: string;
  note?: string;
  categories?: string[];
  isVip?: boolean;
  defaultCountryCode?: string;
}

export interface ListContactsOptions {
  ownerUserId?: string;
  q?: string;
  favorite?: boolean;
  category?: string;
  limit?: number;
}

/**
 * Durable CardDAV vCard 4.0 Contacts store backed by node:sqlite WAL
 * with automatic CallerIdGraph trusted/VIP synchronization.
 */
export class ContactsStore {
  private readonly contacts = new Map<string, StoredContact>();
  private readonly callerIdGraph: CallerIdGraph;
  private readonly store?: PimSqliteStore;

  constructor(callerIdGraph: CallerIdGraph, store?: PimSqliteStore) {
    this.callerIdGraph = callerIdGraph;
    this.store = store;

    if (this.store) {
      for (const c of this.store.listContacts<StoredContact>()) {
        this.contacts.set(c.id, c);
        for (const p of c.phones) {
          this.callerIdGraph.registerTrustedContact({
            ownerUserId: c.ownerUserId,
            contactId: c.id,
            displayName: c.fn,
            phone: p.value,
            isVip: c.isVip,
          });
        }
      }
    }
  }

  public get map(): Map<string, StoredContact> {
    return this.contacts;
  }

  public create(body: CreateContactRequest): StoredContact {
    const fn = (body.displayName ?? body.fn ?? '').trim();
    if (!body.ownerUserId?.trim() || !fn) {
      throw new VCardError('INVALID_CONTACT', 'ownerUserId and displayName (or fn) are required');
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

    this.contacts.set(id, contact);
    const vcardRaw = serializeVCard(contact);
    this.store?.upsertContact(contact, vcardRaw);

    for (const p of contact.phones) {
      this.callerIdGraph.registerTrustedContact({
        ownerUserId: contact.ownerUserId,
        contactId: contact.id,
        displayName: contact.fn,
        phone: p.value,
        isVip: contact.isVip,
      });
    }

    return structuredClone(contact);
  }

  public get(contactId: string): StoredContact | undefined {
    const found = this.contacts.get(contactId);
    return found ? structuredClone(found) : undefined;
  }

  public update(contactId: string, patch: UpdateContactRequest): StoredContact | undefined {
    const existing = this.contacts.get(contactId);
    if (!existing) return undefined;

    const fn = (patch.displayName ?? patch.fn ?? existing.fn).trim();
    if (!fn) {
      throw new VCardError('INVALID_CONTACT', 'displayName (or fn) cannot be empty');
    }

    const phones: VCardPhone[] =
      patch.phones !== undefined
        ? patch.phones.map((item) =>
            typeof item === 'string'
              ? { value: normalizeE164(item, patch.defaultCountryCode), types: ['cell', 'voice'] }
              : {
                  value: normalizeE164(item.value, patch.defaultCountryCode),
                  types: item.types && item.types.length > 0 ? item.types : ['cell', 'voice'],
                },
          )
        : existing.phones;

    const emails: VCardEmail[] =
      patch.emails !== undefined
        ? patch.emails.map((item) =>
            typeof item === 'string'
              ? { value: item.trim(), types: ['work'] }
              : { value: item.value.trim(), types: item.types ?? [] },
          )
        : existing.emails;

    const isVip = patch.isVip !== undefined ? patch.isVip : existing.isVip;
    const baseCats = patch.categories !== undefined ? patch.categories : existing.categories;
    const categories = Array.from(
      new Set([
        ...baseCats.filter((c) => c.toUpperCase() !== 'VIP' || isVip),
        ...(isVip ? ['VIP'] : []),
      ]),
    );

    const now = new Date().toISOString();
    const updated: StoredContact = {
      ...existing,
      fn,
      n: patch.n !== undefined ? patch.n : existing.n,
      phones,
      emails,
      org: patch.org !== undefined ? patch.org : existing.org,
      title: patch.title !== undefined ? patch.title : existing.title,
      note: patch.note !== undefined ? patch.note : existing.note,
      categories,
      isVip,
      rev: now.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z'),
      updatedAt: now,
    };

    this.contacts.set(contactId, updated);
    const vcardRaw = serializeVCard(updated);
    this.store?.upsertContact(updated, vcardRaw);

    this.callerIdGraph.unregisterTrustedContact(updated.ownerUserId, updated.id);
    for (const p of updated.phones) {
      this.callerIdGraph.registerTrustedContact({
        ownerUserId: updated.ownerUserId,
        contactId: updated.id,
        displayName: updated.fn,
        phone: p.value,
        isVip: updated.isVip,
      });
    }

    return structuredClone(updated);
  }

  public delete(contactId: string): boolean {
    const existing = this.contacts.get(contactId);
    if (!existing) return false;
    this.contacts.delete(contactId);
    this.store?.deleteContact(contactId);
    this.callerIdGraph.unregisterTrustedContact(existing.ownerUserId, existing.id);
    return true;
  }

  public list(options: ListContactsOptions = {}): StoredContact[] {
    const q = options.q?.trim().toLowerCase();
    const cat = options.category?.trim().toLowerCase();
    let results = Array.from(this.contacts.values()).filter((c) => {
      if (options.ownerUserId && c.ownerUserId !== options.ownerUserId) return false;
      if (options.favorite !== undefined && c.isVip !== options.favorite) return false;
      if (cat && !c.categories.some((k) => k.toLowerCase() === cat)) return false;
      if (q) {
        const hay = [
          c.fn,
          c.org ?? '',
          c.title ?? '',
          ...c.phones.map((p) => p.value),
          ...c.emails.map((e) => e.value),
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (options.limit && options.limit > 0) {
      results = results.slice(0, options.limit);
    }
    return structuredClone(results);
  }

  public listCategories(ownerUserId?: string): string[] {
    const set = new Set<string>();
    for (const c of this.contacts.values()) {
      if (ownerUserId && c.ownerUserId !== ownerUserId) continue;
      for (const cat of c.categories) set.add(cat);
    }
    return [...set].sort();
  }

  public exportAllVcf(ownerUserId?: string): string {
    return this.list({ ownerUserId })
      .map((c) => serializeVCard(c))
      .join('');
  }

  public importVcf(
    ownerUserId: string,
    vcfText: string,
    defaultCountryCode?: string,
  ): { importedCount: number; contacts: StoredContact[] } {
    const blocks = vcfText
      .split(/(?=BEGIN:VCARD)/i)
      .map((b) => b.trim())
      .filter((b) => b.toUpperCase().startsWith('BEGIN:VCARD'));

    const created: StoredContact[] = [];
    for (const block of blocks) {
      const parsed = parseVCard(block, { defaultCountryCode });
      created.push(
        this.create({
          ownerUserId,
          displayName: parsed.fn,
          n: parsed.n,
          phones: parsed.phones,
          emails: parsed.emails,
          org: parsed.org,
          title: parsed.title,
          note: parsed.note,
          categories: parsed.categories,
          isVip: parsed.isVip,
          defaultCountryCode,
        }),
      );
    }
    return { importedCount: created.length, contacts: created };
  }
}
