-- LeadPage Tools Postgres schema (Supabase). Same DDL the app auto-applies
-- on first use when DATABASE_URL is set; apply manually with:
--   psql "$DATABASE_URL" -f db/schema.sql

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
