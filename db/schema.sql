-- LeadPage Tools — Postgres schema (production persistence).
-- Apply with: psql "$DATABASE_URL" -f db/schema.sql
-- The in-memory adapter in src/store.js mirrors these tables for local dev.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS pages (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  slug            TEXT NOT NULL UNIQUE
                    CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(slug) BETWEEN 3 AND 40),
  type            TEXT NOT NULL DEFAULT 'enquiry' CHECK (type IN ('enquiry','menu','bio','offer')),
  business_name   TEXT NOT NULL CHECK (char_length(business_name) BETWEEN 1 AND 80),
  whatsapp_phone  TEXT NOT NULL CHECK (whatsapp_phone ~ '^\+[1-9][0-9]{7,14}$'),
  services        JSONB NOT NULL DEFAULT '[]'::jsonb,
  links           JSONB NOT NULL DEFAULT '[]'::jsonb,
  offer           JSONB,
  plan            TEXT NOT NULL DEFAULT 'free' CHECK (plan IN ('free', 'pro')),
  owner_token_hash TEXT NOT NULL,  -- SHA-256 of the owner token; token itself never stored
  owner_email     TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pages_owner ON pages (owner_token_hash);

CREATE TABLE IF NOT EXISTS leads (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  page_slug   TEXT NOT NULL REFERENCES pages (slug) ON DELETE CASCADE,
  name        TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  phone       TEXT NOT NULL CHECK (phone ~ '^\+[1-9][0-9]{7,14}$'),
  service     TEXT CHECK (service IS NULL OR char_length(service) <= 60),
  message     TEXT CHECK (message IS NULL OR char_length(message) <= 500),
  status      TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'contacted', 'converted', 'lost')),
  consent_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_leads_page_created ON leads (page_slug, created_at);
CREATE INDEX IF NOT EXISTS idx_leads_duplicate ON leads (page_slug, phone, service, created_at);

CREATE TABLE IF NOT EXISTS events (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type       TEXT NOT NULL CHECK (type IN ('page_view','generator_used','qr_downloaded','enquiry_started','reserve_clicked')),
  page_slug  TEXT REFERENCES pages (slug) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_events_page_type ON events (page_slug, type);

CREATE TABLE IF NOT EXISTS reserve_intents (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_name TEXT NOT NULL,
  phone         TEXT,
  email         TEXT,
  plan          TEXT NOT NULL DEFAULT 'founding_setup' CHECK (plan IN ('founding_setup', 'pro')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (phone IS NOT NULL OR email IS NOT NULL)
);

-- Razorpay webhook idempotency: one row per processed payment id.
CREATE TABLE IF NOT EXISTS processed_payments (
  payment_id TEXT PRIMARY KEY,
  event      TEXT,
  page_slug  TEXT REFERENCES pages (slug) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS magic_tokens (
  token_hash TEXT PRIMARY KEY,  -- SHA-256 only
  email      TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Starter QR 7-day validity: one row per stable QR key (hash of tool +
-- destination). Renewal extends expires_at; the printed poster keeps
-- working because /q checks this row after the token expiry.
CREATE TABLE IF NOT EXISTS qr_renewals (
  qr_key     TEXT PRIMARY KEY,
  tool       TEXT NOT NULL CHECK (tool IN ('whatsapp','review','menu','bio','offer','enquiry')),
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_qr_renewals_expiry ON qr_renewals (expires_at);

-- User management / RBAC / entitlements (Clerk user id is the identity)
CREATE TABLE IF NOT EXISTS users (
  clerk_user_id TEXT PRIMARY KEY,
  email TEXT, email_verified BOOLEAN NOT NULL DEFAULT false,
  name TEXT, image_url TEXT, auth_methods JSONB NOT NULL DEFAULT '[]'::jsonb,
  role TEXT NOT NULL DEFAULT 'free' CHECK (role IN ('super_admin','admin','pro','free')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','disabled')),
  paid_pro_until TIMESTAMPTZ, business JSONB,
  clerk_created_at TIMESTAMPTZ, last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (lower(email)) WHERE email IS NOT NULL;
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
