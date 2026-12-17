// Postgres (Supabase) store adapter. Selected when DATABASE_URL is set;
// otherwise server.js falls back to MemoryStore/FileStore. All queries are
// parameterized. Schema is applied idempotently on first use so a fresh
// Supabase project works as soon as DATABASE_URL is set in Vercel — no
// manual psql step required (db/schema.sql holds the same DDL for review).
import pg from 'pg';

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS pages (
  slug TEXT PRIMARY KEY CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(slug) BETWEEN 3 AND 40),
  type TEXT NOT NULL DEFAULT 'enquiry' CHECK (type IN ('enquiry','menu','bio','offer')),
  business_name TEXT NOT NULL CHECK (char_length(business_name) BETWEEN 1 AND 80),
  whatsapp_phone TEXT NOT NULL,
  services JSONB NOT NULL DEFAULT '[]'::jsonb,
  links JSONB NOT NULL DEFAULT '[]'::jsonb,
  offer JSONB,
  plan TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free','pro')),
  owner_token_hash TEXT NOT NULL,
  owner_email TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pages_owner ON pages (owner_token_hash);
CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  page_slug TEXT NOT NULL REFERENCES pages (slug) ON DELETE CASCADE,
  name TEXT NOT NULL, phone TEXT NOT NULL, service TEXT, message TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted','converted','lost')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_leads_page_created ON leads (page_slug, created_at);
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY, type TEXT NOT NULL,
  page_slug TEXT REFERENCES pages (slug) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_events_page_type ON events (page_slug, type);
CREATE TABLE IF NOT EXISTS reserve_intents (
  id TEXT PRIMARY KEY, business_name TEXT NOT NULL, phone TEXT, email TEXT,
  plan TEXT NOT NULL DEFAULT 'founding_setup',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS processed_payments (
  payment_id TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS magic_tokens (
  token_hash TEXT PRIMARY KEY, email TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS qr_renewals (
  qr_key TEXT PRIMARY KEY,
  tool TEXT NOT NULL CHECK (tool IN ('whatsapp','review','menu','bio','offer','enquiry')),
  expires_at BIGINT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS users (
  clerk_user_id TEXT PRIMARY KEY,
  email TEXT, email_verified BOOLEAN NOT NULL DEFAULT false,
  name TEXT, image_url TEXT, auth_methods JSONB NOT NULL DEFAULT '[]'::jsonb,
  role TEXT NOT NULL DEFAULT 'free' CHECK (role IN ('super_admin','admin','pro','free')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','disabled')),
  super_admin_via TEXT, paid_pro_until TIMESTAMPTZ, business JSONB,
  banned BOOLEAN NOT NULL DEFAULT false, locked BOOLEAN NOT NULL DEFAULT false,
  clerk_created_at TIMESTAMPTZ, last_login_at TIMESTAMPTZ, last_sign_in_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_users_email ON users (lower(email)) WHERE email IS NOT NULL;
CREATE TABLE IF NOT EXISTS entitlement_grants (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(clerk_user_id) ON DELETE CASCADE,
  feature TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','paid','system')),
  granted_by TEXT, expires_at TIMESTAMPTZ, revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_grants_user ON entitlement_grants(user_id, feature);
CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, actor_email TEXT,
  action TEXT NOT NULL, target_id TEXT, detail JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at DESC);
CREATE TABLE IF NOT EXISTS saved_qrs (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(clerk_user_id) ON DELETE CASCADE,
  tool TEXT NOT NULL, label TEXT, biz TEXT, link TEXT, dest TEXT,
  expiry BIGINT NOT NULL DEFAULT 0, fields JSONB NOT NULL DEFAULT '{}'::jsonb,
  booking BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_saved_qrs_user ON saved_qrs(user_id);
-- Server-only tables: enable RLS with no policies so Supabase anon/authenticated
-- API roles cannot read them. The app connects as the table owner via
-- DATABASE_URL, which bypasses RLS.
ALTER TABLE pages ENABLE ROW LEVEL SECURITY;
ALTER TABLE leads ENABLE ROW LEVEL SECURITY;
ALTER TABLE events ENABLE ROW LEVEL SECURITY;
ALTER TABLE reserve_intents ENABLE ROW LEVEL SECURITY;
ALTER TABLE processed_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE magic_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE qr_renewals ENABLE ROW LEVEL SECURITY;
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE entitlement_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE saved_qrs ENABLE ROW LEVEL SECURITY;
`;

const iso = v => (v == null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString());
const pageRow = r => r && ({ slug: r.slug, type: r.type, businessName: r.business_name,
  whatsappPhone: r.whatsapp_phone, services: r.services || [], links: r.links || [],
  offer: r.offer || null, plan: r.plan, ownerTokenHash: r.owner_token_hash,
  ownerEmail: r.owner_email || null, createdAt: iso(r.created_at) });
const leadRow = r => r && ({ id: r.id, pageSlug: r.page_slug, name: r.name, phone: r.phone,
  service: r.service, message: r.message, status: r.status, createdAt: iso(r.created_at) });
const userRow = r => r && ({ clerkUserId: r.clerk_user_id, email: r.email,
  emailVerified: Boolean(r.email_verified), name: r.name, imageUrl: r.image_url,
  authMethods: r.auth_methods || [], role: r.role, status: r.status,
  ...(r.super_admin_via ? { superAdminVia: r.super_admin_via } : {}),
  paidProUntil: iso(r.paid_pro_until), business: r.business || null,
  banned: Boolean(r.banned), locked: Boolean(r.locked),
  clerkCreatedAt: iso(r.clerk_created_at), lastLoginAt: iso(r.last_login_at),
  lastSignInAt: iso(r.last_sign_in_at), createdAt: iso(r.created_at) });
const grantRow = r => r && ({ id: r.id, userId: r.user_id, feature: r.feature, source: r.source,
  grantedBy: r.granted_by, expiresAt: iso(r.expires_at), revokedAt: iso(r.revoked_at),
  createdAt: iso(r.created_at) });
const qrRow = r => r && ({ id: r.id, userId: r.user_id, tool: r.tool, label: r.label, biz: r.biz,
  link: r.link, dest: r.dest, expiry: Number(r.expiry), fields: r.fields || {},
  booking: Boolean(r.booking), createdAt: iso(r.created_at), updatedAt: iso(r.updated_at) });

export class PostgresStore {
  constructor(connectionString, { pool } = {}) {
    if (!connectionString && !pool) throw new Error('PostgresStore requires DATABASE_URL');
    this.pool = pool || new pg.Pool({
      connectionString,
      max: 3, // serverless: keep per-instance connections small; use Supabase pooler URL
      idleTimeoutMillis: 10000,
      connectionTimeoutMillis: 10000,
      ssl: /sslmode=disable/.test(connectionString || '') ? false
        : { rejectUnauthorized: false }
    });
    this.ready = null;
  }
  async init() {
    if (!this.ready) {
      this.ready = this.pool.query(SCHEMA_SQL).then(() => true)
        .catch(err => { this.ready = null; throw err; });
    }
    return this.ready;
  }
  async q(text, params) { await this.init(); return this.pool.query(text, params); }
  async ping() { await this.q('SELECT 1'); return true; }
  async close() { await this.pool.end?.(); }

  async createPage(p) {
    const { rows } = await this.q(
      `INSERT INTO pages (slug,type,business_name,whatsapp_phone,services,links,offer,plan,owner_token_hash,owner_email,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [p.slug, p.type || 'enquiry', p.businessName, p.whatsappPhone,
       JSON.stringify(p.services || []), JSON.stringify(p.links || []),
       p.offer ? JSON.stringify(p.offer) : null, p.plan || 'free',
       p.ownerTokenHash, p.ownerEmail || null, p.createdAt || new Date().toISOString()]);
    return pageRow(rows[0]);
  }
  async getPage(slug) {
    const { rows } = await this.q('SELECT * FROM pages WHERE slug=$1', [slug]);
    return pageRow(rows[0]) || null;
  }
  async listPagesByOwner(hash) {
    const { rows } = await this.q('SELECT * FROM pages WHERE owner_token_hash=$1 ORDER BY created_at', [hash]);
    return rows.map(pageRow);
  }
  async updatePagePlan(slug, plan) {
    const { rows } = await this.q(
      'UPDATE pages SET plan=$2, updated_at=now() WHERE slug=$1 RETURNING *', [slug, plan]);
    return pageRow(rows[0]) || null;
  }
  async addLead(l) {
    const { rows } = await this.q(
      `INSERT INTO leads (id,page_slug,name,phone,service,message,status,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [l.id, l.pageSlug, l.name, l.phone, l.service, l.message, l.status || 'new', l.createdAt]);
    return leadRow(rows[0]);
  }
  async leadsForPage(slug) {
    const { rows } = await this.q('SELECT * FROM leads WHERE page_slug=$1 ORDER BY created_at', [slug]);
    return rows.map(leadRow);
  }
  async getLead(id) {
    const { rows } = await this.q('SELECT * FROM leads WHERE id=$1', [id]);
    return leadRow(rows[0]) || null;
  }
  async updateLeadStatus(id, status) {
    const { rows } = await this.q('UPDATE leads SET status=$2 WHERE id=$1 RETURNING *', [id, status]);
    return leadRow(rows[0]) || null;
  }
  async addEvent(ev) {
    await this.q('INSERT INTO events (id,type,page_slug,created_at) VALUES ($1,$2,$3,$4)',
      [ev.id, ev.type, ev.pageSlug, ev.createdAt]);
    return ev;
  }
  async eventsForPage(slug) {
    const { rows } = await this.q('SELECT * FROM events WHERE page_slug=$1 ORDER BY created_at', [slug]);
    return rows.map(r => ({ id: r.id, type: r.type, pageSlug: r.page_slug, createdAt: iso(r.created_at) }));
  }
  async addReserveIntent(i) {
    await this.q('INSERT INTO reserve_intents (id,business_name,phone,email,plan,created_at) VALUES ($1,$2,$3,$4,$5,$6)',
      [i.id, i.businessName, i.phone, i.email, i.plan, i.createdAt]);
    return i;
  }
  async hasProcessedPayment(id) {
    const { rows } = await this.q('SELECT 1 FROM processed_payments WHERE payment_id=$1', [id]);
    return rows.length > 0;
  }
  async markPaymentProcessed(id) {
    await this.q('INSERT INTO processed_payments (payment_id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
  }
  async saveMagicToken(hash, rec) {
    await this.q(
      `INSERT INTO magic_tokens (token_hash,email,expires_at) VALUES ($1,$2,$3)
       ON CONFLICT (token_hash) DO UPDATE SET email=EXCLUDED.email, expires_at=EXCLUDED.expires_at`,
      [hash, rec.email, new Date(rec.expiresAt).toISOString()]);
  }
  async getMagicToken(hash) {
    const { rows } = await this.q('SELECT * FROM magic_tokens WHERE token_hash=$1', [hash]);
    return rows[0] ? { email: rows[0].email, expiresAt: Date.parse(rows[0].expires_at) } : null;
  }
  async getQrRenewal(key) {
    const { rows } = await this.q('SELECT * FROM qr_renewals WHERE qr_key=$1', [key]);
    return rows[0] ? { key: rows[0].qr_key, tool: rows[0].tool,
      expiresAt: Number(rows[0].expires_at), updatedAt: iso(rows[0].updated_at) } : null;
  }
  async setQrRenewal(rec) {
    await this.q(
      `INSERT INTO qr_renewals (qr_key,tool,expires_at,updated_at) VALUES ($1,$2,$3,$4)
       ON CONFLICT (qr_key) DO UPDATE SET tool=EXCLUDED.tool,
         expires_at=GREATEST(qr_renewals.expires_at, EXCLUDED.expires_at), updated_at=EXCLUDED.updated_at`,
      [rec.key, rec.tool, rec.expiresAt, rec.updatedAt]);
    return this.getQrRenewal(rec.key);
  }
  async getUser(id) {
    const { rows } = await this.q('SELECT * FROM users WHERE clerk_user_id=$1', [id]);
    return userRow(rows[0]) || null;
  }
  async upsertUser(u) {
    const { rows } = await this.q(
      `INSERT INTO users (clerk_user_id,email,email_verified,name,image_url,auth_methods,role,status,
         super_admin_via,paid_pro_until,business,banned,locked,clerk_created_at,last_login_at,last_sign_in_at,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,now())
       ON CONFLICT (clerk_user_id) DO UPDATE SET email=EXCLUDED.email,
         email_verified=EXCLUDED.email_verified, name=EXCLUDED.name, image_url=EXCLUDED.image_url,
         auth_methods=EXCLUDED.auth_methods, role=EXCLUDED.role, status=EXCLUDED.status,
         super_admin_via=EXCLUDED.super_admin_via, paid_pro_until=EXCLUDED.paid_pro_until,
         business=EXCLUDED.business, banned=EXCLUDED.banned, locked=EXCLUDED.locked,
         clerk_created_at=EXCLUDED.clerk_created_at, last_login_at=EXCLUDED.last_login_at,
         last_sign_in_at=EXCLUDED.last_sign_in_at, updated_at=now()
       RETURNING *`,
      [u.clerkUserId, u.email || null, Boolean(u.emailVerified), u.name || null, u.imageUrl || null,
       JSON.stringify(u.authMethods || []), u.role || 'free', u.status || 'active',
       u.superAdminVia || null, u.paidProUntil || null,
       u.business ? JSON.stringify(u.business) : null, Boolean(u.banned), Boolean(u.locked),
       u.clerkCreatedAt || null, u.lastLoginAt || null, u.lastSignInAt || null,
       u.createdAt || new Date().toISOString()]);
    return userRow(rows[0]);
  }
  async deleteUser(id) { await this.q('DELETE FROM users WHERE clerk_user_id=$1', [id]); }
  async listUsers() {
    const { rows } = await this.q('SELECT * FROM users ORDER BY created_at');
    return rows.map(userRow);
  }
  async addGrant(g) {
    const { rows } = await this.q(
      `INSERT INTO entitlement_grants (id,user_id,feature,source,granted_by,expires_at,revoked_at,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [g.id, g.userId, g.feature, g.source || 'manual', g.grantedBy || null,
       g.expiresAt || null, g.revokedAt || null, g.createdAt]);
    return grantRow(rows[0]);
  }
  async grantsForUser(userId) {
    const { rows } = await this.q(
      'SELECT * FROM entitlement_grants WHERE user_id=$1 ORDER BY created_at', [userId]);
    return rows.map(grantRow);
  }
  async revokeGrant(id) {
    const { rows } = await this.q(
      'UPDATE entitlement_grants SET revoked_at=now() WHERE id=$1 RETURNING *', [id]);
    return grantRow(rows[0]) || null;
  }
  async addAudit(e) {
    await this.q(
      `INSERT INTO audit_log (id,actor_id,actor_email,action,target_id,detail,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [e.id, e.actorId, e.actorEmail, e.action, e.targetId,
       JSON.stringify(e.detail || {}), e.createdAt]);
    return e;
  }
  async listAudit() {
    const { rows } = await this.q('SELECT * FROM audit_log ORDER BY created_at DESC LIMIT 1000');
    return rows.map(r => ({ id: r.id, actorId: r.actor_id, actorEmail: r.actor_email,
      action: r.action, targetId: r.target_id, detail: r.detail || {}, createdAt: iso(r.created_at) }));
  }
  async putSavedQr(rec) {
    const { rows } = await this.q(
      `INSERT INTO saved_qrs (id,user_id,tool,label,biz,link,dest,expiry,fields,booking,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       ON CONFLICT (id) DO UPDATE SET tool=EXCLUDED.tool, label=EXCLUDED.label, biz=EXCLUDED.biz,
         link=EXCLUDED.link, dest=EXCLUDED.dest, expiry=EXCLUDED.expiry, fields=EXCLUDED.fields,
         booking=EXCLUDED.booking, updated_at=EXCLUDED.updated_at
       RETURNING *`,
      [rec.id, rec.userId, rec.tool, rec.label, rec.biz, rec.link, rec.dest, rec.expiry || 0,
       JSON.stringify(rec.fields || {}), Boolean(rec.booking), rec.createdAt, rec.updatedAt]);
    return qrRow(rows[0]);
  }
  async getSavedQr(id) {
    const { rows } = await this.q('SELECT * FROM saved_qrs WHERE id=$1', [id]);
    return qrRow(rows[0]) || null;
  }
  async savedQrsForUser(userId) {
    const { rows } = await this.q('SELECT * FROM saved_qrs WHERE user_id=$1 ORDER BY created_at', [userId]);
    return rows.map(qrRow);
  }
  async deleteSavedQr(id) {
    const r = await this.q('DELETE FROM saved_qrs WHERE id=$1', [id]);
    return r.rowCount > 0;
  }
}
