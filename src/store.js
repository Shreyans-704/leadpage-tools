import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
export const newUuid = () => randomUUID();
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';

// Storage interface. MemoryStore is for local/dev/tests ONLY (data resets on
// restart). FileStore (opt-in via DATA_FILE) persists to one local JSON file
// for a single long-lived process — useful locally, NOT production-safe on
// serverless/ephemeral hosts. Production uses Postgres via DATABASE_URL (src/postgres-store.js,
// Supabase-ready). Store methods may return values or promises; callers await.
export class MemoryStore {
  constructor() {
    this.pages = new Map();        // slug -> page
    this.leads = [];               // lead records
    this.events = [];
    this.reserveIntents = [];
    this.processedPayments = new Set(); // Razorpay payment ids (idempotency)
    this.magicTokens = new Map();  // tokenHash -> {email, expiresAt}
    this.qrRenewals = new Map();   // stable QR key -> {key, tool, expiresAt, updatedAt}
    this.users = new Map();        // clerkUserId -> user record (role/status/plan)
    this.grants = [];              // entitlement grants {id,userId,feature,source,expiresAt,...}
    this.auditLog = [];            // admin/system audit entries
    this.savedQrs = new Map();     // id -> {id,userId,tool,...} cloud-synced QRs
    // Normalized Supabase-architecture collections (mirrored in Postgres tables)
    this.businesses = []; this.qrCodes = []; this.enquiries = [];
    this.offers = []; this.bookings = []; this.subscriptions = [];
    this.userPermissions = []; this.activityLogs = []; this.qrScans = [];
    this.webhookEvents = new Set();
  }
  createPage(page) { this.pages.set(page.slug, page); return page; }
  updatePagePlan(slug, plan) { const p=this.pages.get(slug); if(p) p.plan=plan; return p||null; }
  getPage(slug) { return this.pages.get(slug) || null; }
  listPagesByOwner(ownerTokenHash) {
    return [...this.pages.values()].filter(p => p.ownerTokenHash === ownerTokenHash);
  }
  addLead(lead) { this.leads.push(lead);
    this.enquiries.push({ id: newUuid(), userId: lead.userId||null, businessId: lead.businessId||null,
      qrId: lead.qrId||null, pageSlug: lead.pageSlug||null, customerName: lead.name,
      customerEmail: lead.email||null, customerPhone: lead.phone, message: lead.message||null,
      service: lead.service||null, status: lead.status||'new', consent: true,
      createdAt: lead.createdAt, updatedAt: lead.createdAt });
    return lead; }
  leadsForPage(slug) { return this.leads.filter(l => l.pageSlug === slug); }
  getLead(id) { return this.leads.find(l => l.id === id) || null; }
  updateLeadStatus(id, status) { const l=this.getLead(id); if(l) l.status=status;
    const e=this.enquiries.find(x=>x.pageSlug===l?.pageSlug&&x.customerPhone===l?.phone);
    if(e){e.status=status;e.updatedAt=new Date().toISOString();} return l; }
  addEvent(ev) { this.events.push(ev); return ev; }
  eventsForPage(slug) { return this.events.filter(e => e.pageSlug === slug); }
  addReserveIntent(intent) { this.reserveIntents.push(intent); return intent; }
  hasProcessedPayment(id) { return this.processedPayments.has(id); }
  markPaymentProcessed(id) { this.processedPayments.add(id); }
  saveMagicToken(hash, rec) { this.magicTokens.set(hash, rec); }
  getMagicToken(hash) { return this.magicTokens.get(hash) || null; }
  getQrRenewal(key) { return this.qrRenewals.get(key) || null; }
  setQrRenewal(rec) { this.qrRenewals.set(rec.key, rec); return rec; }
  // ---- user management / RBAC / entitlements ----
  getUser(id) { return this.users.get(id) || null; }
  upsertUser(user) { this.users.set(user.clerkUserId, user); return user; }
  deleteUser(id) {
    this.users.delete(id);
    this.businesses=this.businesses.filter(b=>b.userId!==id);
    this.qrCodes=this.qrCodes.filter(b=>b.userId!==id);
    this.offers=this.offers.filter(b=>b.userId!==id);
    this.subscriptions=this.subscriptions.filter(b=>b.userId!==id);
    this.userPermissions=this.userPermissions.filter(b=>b.userId!==id);
    this.grants = this.grants.filter(g => g.userId !== id);
    for (const [k, v] of this.savedQrs) if (v.userId === id) this.savedQrs.delete(k);
  }
  listUsers() { return [...this.users.values()]; }
  addGrant(g) { this.grants.push(g);
    this.userPermissions.push({ id:g.id, userId:g.userId, featureName:g.feature, accessGranted:true,
      grantedBy:g.grantedBy||null, accessType:g.source||'manual', startDate:g.createdAt,
      expiryDate:g.expiresAt||null, revokedAt:null, createdAt:g.createdAt, updatedAt:g.createdAt });
    if(g.feature==='pro') this.subscriptions.push({ id:newUuid(), userId:g.userId, planName:'pro',
      subscriptionStatus:'active', startDate:g.createdAt, expiryDate:g.expiresAt||null,
      paymentProvider:null, paymentReference:null, autoRenewal:false,
      source:g.source||'manual', createdAt:g.createdAt, updatedAt:g.createdAt });
    return g; }
  grantsForUser(userId) { return this.grants.filter(g => g.userId === userId); }
  revokeGrant(id) {
    const g = this.grants.find(x => x.id === id);
    if (g) { g.revokedAt = new Date().toISOString();
      const perm=this.userPermissions.find(x=>x.id===id);
      if(perm){perm.accessGranted=false;perm.revokedAt=g.revokedAt;perm.updatedAt=g.revokedAt;} }
    return g || null;
  }
  addAudit(entry) { this.auditLog.push(entry);
    this.activityLogs.push({ id:entry.id, actorUserId:entry.actorId, targetUserId:entry.targetId,
      action:entry.action, entityType:entry.detail?.entityType||null, entityId:entry.detail?.entityId||null,
      previousValues:entry.detail?.previousValues||null, newValues:entry.detail?.newValues||entry.detail||null,
      detail:entry.detail||{}, createdAt:entry.createdAt });
    return entry; }
  listAudit() { return [...this.auditLog].reverse(); }
  putSavedQr(rec) { this.savedQrs.set(rec.id, rec);
    const row={ id:rec.id, userId:rec.userId, businessId:rec.businessId||null, qrName:rec.label||rec.biz,
      qrType:rec.tool, qrContent:rec.link||rec.dest||null, qrImageUrl:null,
      customization:{fields:rec.fields||{},dest:rec.dest||null,booking:Boolean(rec.booking)},
      status: rec.expiry && rec.expiry*1000<Date.now() ? 'expired':'active',
      expiresAt: rec.expiry?new Date(rec.expiry*1000).toISOString():null,
      createdAt:rec.createdAt, updatedAt:rec.updatedAt };
    const i=this.qrCodes.findIndex(x=>x.id===rec.id);
    if(i>=0) this.qrCodes[i]={...this.qrCodes[i],...row}; else this.qrCodes.push(row);
    return rec; }
  getSavedQr(id) { return this.savedQrs.get(id) || null; }
  savedQrsForUser(userId) { return [...this.savedQrs.values()].filter(r => r.userId === userId); }
  deleteSavedQr(id) { this.qrCodes=this.qrCodes.filter(x=>x.id!==id); return this.savedQrs.delete(id); }
  // ---- normalized architecture ----
  upsertBusiness(b){ const i=this.businesses.findIndex(x=>x.id===b.id);
    if(i>=0) this.businesses[i]={...this.businesses[i],...b}; else this.businesses.push(b); return b; }
  getBusiness(id){ return this.businesses.find(b=>b.id===id&&!b.deletedAt)||null; }
  businessesForUser(userId){ return this.businesses.filter(b=>b.userId===userId&&!b.deletedAt); }
  deleteBusiness(id){ const b=this.businesses.find(x=>x.id===id); if(!b) return false;
    b.deletedAt=new Date().toISOString(); b.updatedAt=b.deletedAt; return true; }
  enquiriesForUser(userId){ return this.enquiries.filter(e=>e.userId===userId); }
  updateEnquiryStatus(id,status){ const e=this.enquiries.find(x=>x.id===id);
    if(e){e.status=status;e.updatedAt=new Date().toISOString();} return e||null; }
  addOffer(o){ this.offers.push(o); return o; }
  getOffer(id){ return this.offers.find(o=>o.id===id&&!o.deletedAt)||null; }
  offersForUser(userId){ return this.offers.filter(o=>o.userId===userId&&!o.deletedAt); }
  updateOffer(id,patch){ const o=this.getOffer(id); if(o) Object.assign(o,patch,{updatedAt:new Date().toISOString()}); return o; }
  deleteOffer(id){ const o=this.offers.find(x=>x.id===id); if(!o) return false;
    o.deletedAt=new Date().toISOString(); o.status='deleted'; return true; }
  addBooking(b){ this.bookings.push(b); return b; }
  bookingsForUser(userId){ return this.bookings.filter(b=>b.userId===userId); }
  getBooking(id){ return this.bookings.find(b=>b.id===id)||null; }
  updateBookingStatus(id,status){ const b=this.getBooking(id);
    if(b){b.bookingStatus=status;b.updatedAt=new Date().toISOString();} return b; }
  slotTaken(offerId,date,time){ return this.bookings.some(b=>b.offerId===offerId&&
    b.bookingDate===date&&b.bookingTime===time&&['pending','confirmed'].includes(b.bookingStatus)); }
  subscriptionsForUser(userId){ return this.subscriptions.filter(s=>s.userId===userId); }
  addQrScan(s){ this.qrScans.push(s); return s; }
  qrScansForUser(userId){ const ids=new Set(this.qrCodes.filter(q=>q.userId===userId).map(q=>q.id));
    return this.qrScans.filter(s=>ids.has(s.qrId)); }
  hasWebhookEvent(id){ return this.webhookEvents.has(id); }
  markWebhookEvent(id){ this.webhookEvents.add(id); }
  async counts(){ return { businesses:this.businesses.filter(b=>!b.deletedAt).length,
    qrCodes:this.qrCodes.length, enquiries:this.enquiries.length,
    offers:this.offers.filter(o=>!o.deletedAt).length, bookings:this.bookings.length,
    subscriptions:this.subscriptions.length, qrScans:this.qrScans.length }; }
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
      this.users = new Map(data.users || []);
      this.grants = data.grants || [];
      this.auditLog = data.auditLog || [];
      this.savedQrs = new Map(data.savedQrs || []);
      for (const k of ['businesses','qrCodes','enquiries','offers','bookings','subscriptions','userPermissions','activityLogs','qrScans']) this[k]=data[k]||[];
      this.webhookEvents = new Set(data.webhookEvents || []);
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
      qrRenewals: [...this.qrRenewals.entries()],
      users: [...this.users.entries()], grants: this.grants,
      auditLog: this.auditLog, savedQrs: [...this.savedQrs.entries()]
    };
    const tmp = this.filePath + '.tmp';
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.filePath); // atomic replace on same filesystem
    try { chmodSync(this.filePath, 0o600); } catch {}
  }
  touch() { this.persist(); }
  createPage(page) { const r = super.createPage(page); this.persist(); return r; }
  updatePagePlan(slug, plan) { const r = super.updatePagePlan(slug, plan); this.persist(); return r; }
  updateLeadStatus(id, status) { const r = super.updateLeadStatus(id, status); this.persist(); return r; }
  addLead(lead) { const r = super.addLead(lead); this.persist(); return r; }
  addEvent(ev) { const r = super.addEvent(ev); this.persist(); return r; }
  addReserveIntent(intent) { const r = super.addReserveIntent(intent); this.persist(); return r; }
  markPaymentProcessed(id) { super.markPaymentProcessed(id); this.persist(); }
  saveMagicToken(hash, rec) { super.saveMagicToken(hash, rec); this.persist(); }
  setQrRenewal(rec) { const r = super.setQrRenewal(rec); this.persist(); return r; }
  upsertUser(u) { const r = super.upsertUser(u); this.persist(); return r; }
  deleteUser(id) { super.deleteUser(id); this.persist(); }
  addGrant(g) { const r = super.addGrant(g); this.persist(); return r; }
  revokeGrant(id) { const r = super.revokeGrant(id); this.persist(); return r; }
  addAudit(e) { const r = super.addAudit(e); this.persist(); return r; }
  putSavedQr(r) { const x = super.putSavedQr(r); this.persist(); return x; }
  deleteSavedQr(id) { const r = super.deleteSavedQr(id); this.persist(); return r; }
  upsertBusiness(b){const r=super.upsertBusiness(b);this.persist();return r;}
  deleteBusiness(id){const r=super.deleteBusiness(id);this.persist();return r;}
  updateEnquiryStatus(id,s){const r=super.updateEnquiryStatus(id,s);this.persist();return r;}
  addOffer(o){const r=super.addOffer(o);this.persist();return r;}
  updateOffer(id,p){const r=super.updateOffer(id,p);this.persist();return r;}
  deleteOffer(id){const r=super.deleteOffer(id);this.persist();return r;}
  addBooking(b){const r=super.addBooking(b);this.persist();return r;}
  updateBookingStatus(id,s){const r=super.updateBookingStatus(id,s);this.persist();return r;}
  addQrScan(s){const r=super.addQrScan(s);this.persist();return r;}
  markWebhookEvent(id){super.markWebhookEvent(id);this.persist();}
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
