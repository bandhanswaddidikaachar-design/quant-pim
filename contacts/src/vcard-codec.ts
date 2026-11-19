import { normalizeE164 } from './caller-id-graph.js';

export interface VCardPhone {
  value: string; // Normalized E.164
  types: string[]; // e.g. ['cell', 'voice']
}

export interface VCardEmail {
  value: string;
  types: string[]; // e.g. ['work']
}

export interface VCardStructuredName {
  family: string;
  given: string;
  additional?: string;
  prefix?: string;
  suffix?: string;
}

export interface VCardContact {
  uid: string;
  fn: string;
  n?: VCardStructuredName;
  phones: VCardPhone[];
  emails: VCardEmail[];
  org?: string;
  title?: string;
  note?: string;
  categories: string[];
  isVip: boolean;
  rev?: string;
}

export class VCardError extends Error {
  public readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'VCardError';
    this.code = code;
  }
}

function escapeVCardText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

function unescapeVCardText(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\' && i + 1 < value.length) {
      const next = value[i + 1];
      if (next === 'n' || next === 'N') {
        out += '\n';
        i += 1;
        continue;
      }
      if (next === ',' || next === ';' || next === '\\') {
        out += next;
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * Splits escaped delimiter sequences without splitting on `\,` or `\;`.
 */
function splitUnescaped(value: string, delimiter: ',' | ';'): string[] {
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\' && i + 1 < value.length) {
      current += ch + value[i + 1];
      i += 1;
      continue;
    }
    if (ch === delimiter) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  parts.push(current);
  return parts;
}

/**
 * RFC 6350 §3.2 line folding: lines SHOULD be folded at 75 octets using CRLF + single space.
 */
function foldVCardLine(line: string): string {
  const maxBytes = 75;
  if (Buffer.byteLength(line, 'utf8') <= maxBytes) {
    return line;
  }
  const segments: string[] = [];
  let current = '';
  let limit = maxBytes;

  for (const ch of line) {
    const candidate = current + ch;
    if (Buffer.byteLength(candidate, 'utf8') > limit) {
      segments.push(current);
      current = ch;
      limit = maxBytes - 1; // account for leading space on continuation line
    } else {
      current = candidate;
    }
  }
  if (current) {
    segments.push(current);
  }
  return segments.join('\r\n ');
}

function unfoldVCardLines(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const rawLines = normalized.split('\n');
  const unfolded: string[] = [];

  for (const line of rawLines) {
    if ((line.startsWith(' ') || line.startsWith('\t')) && unfolded.length > 0) {
      const prevIdx = unfolded.length - 1;
      unfolded[prevIdx] = (unfolded[prevIdx] ?? '') + line.slice(1);
    } else if (line.length > 0) {
      unfolded.push(line);
    }
  }
  return unfolded;
}

/**
 * Serializes a QuantContacts record into a strictly compliant RFC 6350 vCard 4.0
 * string for CardDAV (`emersion/go-webdav`) interoperability.
 */
export function serializeVCard(
  contact: VCardContact,
  options?: { defaultCountryCode?: string },
): string {
  if (!contact.uid?.trim()) {
    throw new VCardError('MISSING_UID', 'vCard contact requires a non-empty uid');
  }
  if (!contact.fn?.trim()) {
    throw new VCardError('MISSING_FN', 'vCard 4.0 requires a non-empty FN (formatted name)');
  }

  const lines: string[] = ['BEGIN:VCARD', 'VERSION:4.0'];
  lines.push(`UID:urn:uuid:${escapeVCardText(contact.uid.replace(/^urn:uuid:/i, ''))}`);
  lines.push(`FN:${escapeVCardText(contact.fn.trim())}`);

  if (contact.n) {
    const nParts = [
      contact.n.family ?? '',
      contact.n.given ?? '',
      contact.n.additional ?? '',
      contact.n.prefix ?? '',
      contact.n.suffix ?? '',
    ].map(escapeVCardText);
    lines.push(`N:${nParts.join(';')}`);
  }

  for (const phone of contact.phones) {
    const normalized = normalizeE164(phone.value, options?.defaultCountryCode);
    const typeList = phone.types.length > 0 ? phone.types.map((t) => t.toLowerCase()) : ['cell', 'voice'];
    const typeParam = `TYPE="${typeList.join(',')}"`;
    lines.push(`TEL;VALUE=uri;${typeParam}:tel:${normalized}`);
  }

  for (const email of contact.emails) {
    const trimmedEmail = email.value.trim();
    if (!trimmedEmail) {
      continue;
    }
    const typeParam =
      email.types.length > 0
        ? `;TYPE=${email.types.map((t) => t.toLowerCase()).join(',')}`
        : '';
    lines.push(`EMAIL${typeParam}:${escapeVCardText(trimmedEmail)}`);
  }

  if (contact.org?.trim()) {
    lines.push(`ORG:${escapeVCardText(contact.org.trim())}`);
  }
  if (contact.title?.trim()) {
    lines.push(`TITLE:${escapeVCardText(contact.title.trim())}`);
  }
  if (contact.note?.trim()) {
    lines.push(`NOTE:${escapeVCardText(contact.note)}`);
  }

  const categorySet = new Set(contact.categories.map((c) => c.trim()).filter(Boolean));
  if (contact.isVip) {
    categorySet.add('VIP');
  }
  if (categorySet.size > 0) {
    const serializedCats = Array.from(categorySet).map(escapeVCardText).join(',');
    lines.push(`CATEGORIES:${serializedCats}`);
  }

  if (contact.isVip) {
    lines.push('X-QUANT-VIP:true');
  }

  const rev = contact.rev ?? new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  lines.push(`REV:${rev}`);
  lines.push('END:VCARD');

  return `${lines.map(foldVCardLine).join('\r\n')}\r\n`;
}

/**
 * Parses an RFC 6350 vCard 4.0 document and normalizes all TEL properties to E.164.
 */
export function parseVCard(
  rawVCard: string,
  options?: { defaultCountryCode?: string },
): VCardContact {
  const lines = unfoldVCardLines(rawVCard);
  if (lines.length === 0 || lines[0]?.toUpperCase() !== 'BEGIN:VCARD') {
    throw new VCardError('INVALID_VCARD', 'vCard must begin with BEGIN:VCARD');
  }
  if (lines[lines.length - 1]?.toUpperCase() !== 'END:VCARD') {
    throw new VCardError('INVALID_VCARD', 'vCard must terminate with END:VCARD');
  }

  let version = '';
  let uid = '';
  let fn = '';
  let n: VCardStructuredName | undefined;
  const phones: VCardPhone[] = [];
  const emails: VCardEmail[] = [];
  let org: string | undefined;
  let title: string | undefined;
  let note: string | undefined;
  const categories: string[] = [];
  let isVip = false;
  let rev: string | undefined;

  for (let i = 1; i < lines.length - 1; i++) {
    const line = lines[i] ?? '';
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) {
      continue;
    }

    const header = line.slice(0, colonIdx);
    const rawValue = line.slice(colonIdx + 1);
    const headerParts = header.split(';');
    // Strip optional property group prefix like "item1.TEL"
    const propNameRaw = headerParts[0] ?? '';
    const dotIdx = propNameRaw.indexOf('.');
    const propName = (dotIdx >= 0 ? propNameRaw.slice(dotIdx + 1) : propNameRaw).toUpperCase();

    const params = new Map<string, string[]>();
    for (let p = 1; p < headerParts.length; p++) {
      const part = headerParts[p] ?? '';
      const eqIdx = part.indexOf('=');
      if (eqIdx !== -1) {
        const key = part.slice(0, eqIdx).trim().toUpperCase();
        const val = part.slice(eqIdx + 1).trim().replace(/^"|"$/g, '');
        const existing = params.get(key) ?? [];
        for (const item of val.split(',')) {
          if (item.trim()) {
            existing.push(item.trim().toLowerCase());
          }
        }
        params.set(key, existing);
      }
    }

    switch (propName) {
      case 'VERSION':
        version = rawValue.trim();
        break;
      case 'UID':
        uid = unescapeVCardText(rawValue.trim()).replace(/^urn:uuid:/i, '');
        break;
      case 'FN':
        fn = unescapeVCardText(rawValue.trim());
        break;
      case 'N': {
        const parts = splitUnescaped(rawValue, ';').map(unescapeVCardText);
        n = {
          family: parts[0] ?? '',
          given: parts[1] ?? '',
          additional: parts[2] || undefined,
          prefix: parts[3] || undefined,
          suffix: parts[4] || undefined,
        };
        break;
      }
      case 'TEL': {
        const normalizedPhone = normalizeE164(rawValue.trim(), options?.defaultCountryCode);
        const types = params.get('TYPE') ?? ['cell'];
        phones.push({ value: normalizedPhone, types });
        break;
      }
      case 'EMAIL': {
        const types = params.get('TYPE') ?? [];
        emails.push({ value: unescapeVCardText(rawValue.trim()), types });
        break;
      }
      case 'ORG':
        org = unescapeVCardText(rawValue.trim());
        break;
      case 'TITLE':
        title = unescapeVCardText(rawValue.trim());
        break;
      case 'NOTE':
        note = unescapeVCardText(rawValue);
        break;
      case 'CATEGORIES': {
        const parsedCats = splitUnescaped(rawValue, ',').map((c) => unescapeVCardText(c.trim()));
        for (const cat of parsedCats) {
          if (cat) {
            categories.push(cat);
            if (cat.toUpperCase() === 'VIP') {
              isVip = true;
            }
          }
        }
        break;
      }
      case 'X-QUANT-VIP':
        if (rawValue.trim().toLowerCase() === 'true') {
          isVip = true;
        }
        break;
      case 'REV':
        rev = rawValue.trim();
        break;
      default:
        break;
    }
  }

  if (version !== '4.0') {
    throw new VCardError(
      'UNSUPPORTED_VCARD_VERSION',
      `Expected RFC 6350 vCard VERSION:4.0, received '${version || 'missing'}'`,
    );
  }
  if (!fn) {
    throw new VCardError('MISSING_FN', 'vCard 4.0 document is missing mandatory FN property');
  }

  return {
    uid: uid || `vcard-${fn.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
    fn,
    n,
    phones,
    emails,
    org,
    title,
    note,
    categories,
    isVip,
    rev,
  };
}
