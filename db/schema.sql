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
-- ===== Normalized Supabase architecture (incremental, additive only) =====
-- Existing tables/columns are never dropped or renamed. users keeps
-- clerk_user_id as PK (identity from Clerk); spec fields are added/mapped.
ALTER TABLE users ADD COLUMN IF NOT EXISTS id UUID NOT NULL DEFAULT (md5(random()::text || clock_timestamp()::text)::uuid);
ALTER TABLE users ADD COLUMN IF NOT EXISTS full_name TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_image TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS auth_provider TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS account_status TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_uuid ON users(id);
UPDATE users SET full_name=COALESCE(full_name,name), profile_image=COALESCE(profile_image,image_url),
  account_status=COALESCE(account_status,status) WHERE full_name IS NULL OR profile_image IS NULL OR account_status IS NULL;

CREATE TABLE IF NOT EXISTS businesses (
  id UUID PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(clerk_user_id) ON DELETE CASCADE,
  business_name TEXT NOT NULL CHECK (char_length(business_name) BETWEEN 1 AND 80),
  category TEXT, description TEXT, logo_url TEXT, phone TEXT, email TEXT, address TEXT,
  website TEXT, instagram_url TEXT, whatsapp_number TEXT, google_review_url TEXT,
  deleted_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_businesses_user ON businesses(user_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS qr_codes (
  id TEXT PRIMARY KEY, user_id TEXT REFERENCES users(clerk_user_id) ON DELETE CASCADE,
  business_id UUID REFERENCES businesses(id) ON DELETE SET NULL,
  qr_name TEXT, qr_type TEXT NOT NULL CHECK (qr_type IN ('whatsapp','review','menu','bio','offer','enquiry','builder')),
  qr_content TEXT, qr_image_url TEXT, customization JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','disabled','deleted')),
  expires_at TIMESTAMPTZ, deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_qr_codes_user ON qr_codes(user_id, qr_type);

CREATE TABLE IF NOT EXISTS enquiries (
  id UUID PRIMARY KEY, user_id TEXT REFERENCES users(clerk_user_id) ON DELETE SET NULL,
  business_id UUID REFERENCES businesses(id) ON DELETE SET NULL,
  qr_id TEXT REFERENCES qr_codes(id) ON DELETE SET NULL, page_slug TEXT,
  customer_name TEXT NOT NULL, customer_email TEXT, customer_phone TEXT NOT NULL,
  message TEXT, service TEXT,
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','contacted','resolved','converted','lost')),
  consent BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_enquiries_user_created ON enquiries(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS offers (
  id UUID PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(clerk_user_id) ON DELETE CASCADE,
  business_id UUID REFERENCES businesses(id) ON DELETE SET NULL,
  title TEXT NOT NULL, description TEXT, original_price NUMERIC(12,2) CHECK (original_price IS NULL OR original_price>=0),
  discounted_price NUMERIC(12,2) CHECK (discounted_price IS NULL OR discounted_price>=0),
  image_url TEXT, start_date DATE, end_date DATE, available_slots JSONB NOT NULL DEFAULT '[]'::jsonb,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','paused','expired','deleted')),
  deleted_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_offers_user ON offers(user_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS bookings (
  id UUID PRIMARY KEY, user_id TEXT REFERENCES users(clerk_user_id) ON DELETE SET NULL,
  business_id UUID REFERENCES businesses(id) ON DELETE SET NULL,
  offer_id UUID REFERENCES offers(id) ON DELETE SET NULL,
  customer_name TEXT NOT NULL, customer_email TEXT, customer_phone TEXT NOT NULL,
  booking_date DATE NOT NULL, booking_time TIME NOT NULL,
  booking_status TEXT NOT NULL DEFAULT 'pending' CHECK (booking_status IN ('pending','confirmed','cancelled','completed','no_show')),
  consent BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
-- One active booking per offer slot; cancelled bookings free the slot.
CREATE UNIQUE INDEX IF NOT EXISTS idx_bookings_offer_slot ON bookings(offer_id, booking_date, booking_time)
  WHERE offer_id IS NOT NULL AND booking_status IN ('pending','confirmed');
CREATE INDEX IF NOT EXISTS idx_bookings_user_date ON bookings(user_id, booking_date);

CREATE TABLE IF NOT EXISTS subscriptions (
  id UUID PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(clerk_user_id) ON DELETE CASCADE,
  plan_name TEXT NOT NULL DEFAULT 'starter' CHECK (plan_name IN ('starter','pro')),
  subscription_status TEXT NOT NULL DEFAULT 'active' CHECK (subscription_status IN ('active','cancelled','expired','past_due')),
  start_date TIMESTAMPTZ NOT NULL DEFAULT now(), expiry_date TIMESTAMPTZ,
  payment_provider TEXT, payment_reference TEXT, auto_renewal BOOLEAN NOT NULL DEFAULT false,
  source TEXT NOT NULL DEFAULT 'paid' CHECK (source IN ('paid','manual','system')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id, subscription_status);

CREATE TABLE IF NOT EXISTS user_permissions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(clerk_user_id) ON DELETE CASCADE,
  feature_name TEXT NOT NULL, access_granted BOOLEAN NOT NULL DEFAULT true,
  granted_by TEXT, access_type TEXT NOT NULL DEFAULT 'manual' CHECK (access_type IN ('manual','paid','system')),
  start_date TIMESTAMPTZ NOT NULL DEFAULT now(), expiry_date TIMESTAMPTZ, revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_permissions_user ON user_permissions(user_id, feature_name);

CREATE TABLE IF NOT EXISTS activity_logs (
  id TEXT PRIMARY KEY, actor_user_id TEXT, target_user_id TEXT, action TEXT NOT NULL,
  entity_type TEXT, entity_id TEXT, previous_values JSONB, new_values JSONB,
  detail JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_logs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_target ON activity_logs(target_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS qr_scans (
  id UUID PRIMARY KEY, qr_id TEXT, business_id UUID REFERENCES businesses(id) ON DELETE SET NULL,
  qr_key TEXT, tool TEXT, scanned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  device_type TEXT, referrer TEXT, country TEXT);
CREATE INDEX IF NOT EXISTS idx_qr_scans_key_time ON qr_scans(qr_key, scanned_at DESC);

CREATE TABLE IF NOT EXISTS webhook_events (
  id TEXT PRIMARY KEY, provider TEXT NOT NULL, event_type TEXT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now());
-- RLS on every private table, no anon/authenticated policies: only the
-- trusted server (DATABASE_URL owner connection) reads/writes. Authorization
-- is enforced in the API from the verified Clerk subject. Never expose a
-- Supabase service-role key to the browser.
ALTER TABLE businesses ENABLE ROW LEVEL SECURITY;
ALTER TABLE qr_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE enquiries ENABLE ROW LEVEL SECURITY;
ALTER TABLE offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE bookings ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE activity_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE qr_scans ENABLE ROW LEVEL SECURITY;
ALTER TABLE webhook_events ENABLE ROW LEVEL SECURITY;
