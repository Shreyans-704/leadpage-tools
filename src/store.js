import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';

// Storage interface. MemoryStore is for local/dev/tests ONLY (data resets on
// restart). FileStore (opt-in via DATA_FILE) persists to one local JSON file
// for a single long-lived process — useful locally, NOT production-safe on
// serverless/ephemeral hosts. Production must use Postgres via DATABASE_URL —
// see db/schema.sql and STATUS.md. A Postgres adapter only needs to implement
// these methods.
export class MemoryStore {
  constructor() {
    this.pages = new Map();        // slug -> page
    this.leads = [];               // lead records
    this.events = [];
    this.reserveIntents = [];
    this.processedPayments = new Set(); // Razorpay payment ids (idempotency)
    this.magicTokens = new Map();  // tokenHash -> {email, expiresAt}
    this.qrRenewals = new Map();   // stable QR key -> {key, tool, expiresAt, updatedAt}
  }
  createPage(page) { this.pages.set(page.slug, page); return page; }
  getPage(slug) { return this.pages.get(slug) || null; }
  listPagesByOwner(ownerTokenHash) {
    return [...this.pages.values()].filter(p => p.ownerTokenHash === ownerTokenHash);
  }
  addLead(lead) { this.leads.push(lead); return lead; }
  leadsForPage(slug) { return this.leads.filter(l => l.pageSlug === slug); }
  getLead(id) { return this.leads.find(l => l.id === id) || null; }
  addEvent(ev) { this.events.push(ev); return ev; }
  eventsForPage(slug) { return this.events.filter(e => e.pageSlug === slug); }
  addReserveIntent(intent) { this.reserveIntents.push(intent); return intent; }
  hasProcessedPayment(id) { return this.processedPayments.has(id); }
  markPaymentProcessed(id) { this.processedPayments.add(id); }
  saveMagicToken(hash, rec) { this.magicTokens.set(hash, rec); }
  getMagicToken(hash) { return this.magicTokens.get(hash) || null; }
  getQrRenewal(key) { return this.qrRenewals.get(key) || null; }
  setQrRenewal(rec) { this.qrRenewals.set(rec.key, rec); return rec; }
}

export class FileStore extends MemoryStore {
  constructor(filePath) {
    super();
    if (!filePath) throw new Error('FileStore requires a file path');
    this.filePath = filePath;
    mkdirSync(dirname(filePath), { recursive: true });
    if (existsSync(filePath)) {
      // Fail closed on corrupt data instead of silently wiping it.
      const data = JSON.parse(readFileSync(filePath, 'utf8'));
      for (const page of data.pages || []) this.pages.set(page.slug, page);
      this.leads = data.leads || [];
      this.events = data.events || [];
      this.reserveIntents = data.reserveIntents || [];
      this.processedPayments = new Set(data.processedPayments || []);
      this.magicTokens = new Map(data.magicTokens || []);
      this.qrRenewals = new Map(data.qrRenewals || []);
    } else {
      this.persist();
    }
  }
  persist() {
    const data = {
      pages: [...this.pages.values()], leads: this.leads, events: this.events,
      reserveIntents: this.reserveIntents,
      processedPayments: [...this.processedPayments],
      magicTokens: [...this.magicTokens.entries()],
      qrRenewals: [...this.qrRenewals.entries()]
    };
    const tmp = this.filePath + '.tmp';
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.filePath); // atomic replace on same filesystem
    try { chmodSync(this.filePath, 0o600); } catch {}
  }
  touch() { this.persist(); }
  createPage(page) { const r = super.createPage(page); this.persist(); return r; }
  addLead(lead) { const r = super.addLead(lead); this.persist(); return r; }
  addEvent(ev) { const r = super.addEvent(ev); this.persist(); return r; }
  addReserveIntent(intent) { const r = super.addReserveIntent(intent); this.persist(); return r; }
  markPaymentProcessed(id) { super.markPaymentProcessed(id); this.persist(); }
  saveMagicToken(hash, rec) { super.saveMagicToken(hash, rec); this.persist(); }
  setQrRenewal(rec) { const r = super.setQrRenewal(rec); this.persist(); return r; }
}

export function newId(prefix) {
  return prefix + '_' + randomBytes(12).toString('hex');
}

// Owner auth: a random token is shown to the owner ONCE at page creation;
// only its SHA-256 hash is stored. Compare hashes in constant time.
export function newOwnerToken() {
  const token = 'lp_' + randomBytes(24).toString('base64url');
  return { token, hash: hashToken(token) };
}
export function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}
export function tokenMatches(token, expectedHash) {
  if (!token || !expectedHash) return false;
  const a = Buffer.from(hashToken(token));
  const b = Buffer.from(expectedHash);
  return a.length === b.length && timingSafeEqual(a, b);
}

// Fixed-window rate limiter keyed by caller-supplied key (e.g. ip+slug).
export class RateLimiter {
  constructor({ windowMs = 10 * 60 * 1000, max = 20 } = {}) {
    this.windowMs = windowMs; this.max = max; this.hits = new Map();
  }
  allow(key, now = Date.now()) {
    if (this.hits.size > 10000) { // bound memory under key-spraying
      for (const [k, v] of this.hits) if (now - v.start >= this.windowMs) this.hits.delete(k);
    }
    const rec = this.hits.get(key);
    if (!rec || now - rec.start >= this.windowMs) {
      this.hits.set(key, { start: now, count: 1 });
      return true;
    }
    if (rec.count >= this.max) return false;
    rec.count += 1;
    return true;
  }
}
