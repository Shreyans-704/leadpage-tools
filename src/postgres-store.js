// Postgres (Supabase) store adapter. Selected when DATABASE_URL is set;
// otherwise server.js falls back to MemoryStore/FileStore. All queries are
// parameterized. Schema is applied idempotently on first use so a fresh
// Supabase project works as soon as DATABASE_URL is set in Vercel — no
// manual psql step required (db/schema.sql holds the same DDL for review).
import pg from 'pg';
import { randomUUID } from 'node:crypto';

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
ALTER TABLE pages ADD COLUMN IF NOT EXISTS owner_user_id TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS company TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS city TEXT;
ALTER TABLE leads ADD COLUMN IF NOT EXISTS source TEXT;
CREATE INDEX IF NOT EXISTS idx_pages_owner_user ON pages (owner_user_id);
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
CREATE TABLE IF NOT EXISTS analytics_events (
  id TEXT PRIMARY KEY, type TEXT NOT NULL
    CHECK (type IN ('page_view','tool_click','tool_view','signup_click','signup_completed')),
  path TEXT, tool TEXT, session_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_analytics_created ON analytics_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_analytics_type_created ON analytics_events (type, created_at DESC);
ALTER TABLE analytics_events ENABLE ROW LEVEL SECURITY;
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
ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS company TEXT;
ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS city TEXT;
ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS source TEXT;
ALTER TABLE enquiries ADD COLUMN IF NOT EXISTS business_name TEXT;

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

-- ===== Smart digital menu / restaurant ordering =====
CREATE TABLE IF NOT EXISTS restaurant_menus (
  id UUID PRIMARY KEY, user_id TEXT NOT NULL, business_id UUID REFERENCES businesses(id) ON DELETE SET NULL,
  slug TEXT NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  restaurant_name TEXT NOT NULL, description TEXT, logo_url TEXT, cover_image_url TEXT,
  address TEXT, phone TEXT, opening_hours TEXT, currency TEXT NOT NULL DEFAULT 'INR',
  order_types JSONB NOT NULL DEFAULT '{"dineIn":true,"pickup":false,"delivery":false}'::jsonb,
  tax_percent NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (tax_percent>=0 AND tax_percent<=40),
  menu_status TEXT NOT NULL DEFAULT 'published' CHECK (menu_status IN ('draft','published','paused')),
  is_demo BOOLEAN NOT NULL DEFAULT false, rating NUMERIC(2,1), rating_count TEXT,
  price_for_two TEXT, cuisine TEXT, deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_restaurant_menus_user ON restaurant_menus(user_id) WHERE deleted_at IS NULL;
CREATE TABLE IF NOT EXISTS menu_categories (
  id UUID PRIMARY KEY, menu_id UUID NOT NULL REFERENCES restaurant_menus(id) ON DELETE CASCADE,
  name TEXT NOT NULL, description TEXT, display_order INT NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_menu_categories_menu ON menu_categories(menu_id, display_order);
CREATE TABLE IF NOT EXISTS menu_items (
  id UUID PRIMARY KEY, menu_id UUID NOT NULL REFERENCES restaurant_menus(id) ON DELETE CASCADE,
  category_id UUID NOT NULL REFERENCES menu_categories(id) ON DELETE CASCADE,
  name TEXT NOT NULL, description TEXT, image_url TEXT,
  price NUMERIC(12,2) NOT NULL CHECK (price>=0),
  discounted_price NUMERIC(12,2) CHECK (discounted_price IS NULL OR discounted_price>=0),
  food_type TEXT NOT NULL DEFAULT 'veg' CHECK (food_type IN ('veg','non-veg','egg')),
  is_available BOOLEAN NOT NULL DEFAULT true, is_bestseller BOOLEAN NOT NULL DEFAULT false,
  is_recommended BOOLEAN NOT NULL DEFAULT false, preparation_time INT,
  display_order INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_menu_items_menu ON menu_items(menu_id, display_order);
CREATE TABLE IF NOT EXISTS restaurant_tables (
  id UUID PRIMARY KEY, menu_id UUID NOT NULL REFERENCES restaurant_menus(id) ON DELETE CASCADE,
  business_id UUID, table_number TEXT NOT NULL, is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (menu_id, table_number));
CREATE SEQUENCE IF NOT EXISTS restaurant_order_number_seq START 1042;
CREATE TABLE IF NOT EXISTS restaurant_orders (
  id UUID PRIMARY KEY, order_number BIGINT NOT NULL DEFAULT nextval('restaurant_order_number_seq'),
  menu_id UUID NOT NULL REFERENCES restaurant_menus(id) ON DELETE CASCADE,
  business_id UUID, user_id TEXT, table_id UUID REFERENCES restaurant_tables(id) ON DELETE SET NULL,
  table_number TEXT, customer_name TEXT, customer_phone TEXT,
  order_type TEXT NOT NULL DEFAULT 'dine-in' CHECK (order_type IN ('dine-in','pickup','delivery')),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','accepted','preparing','ready','served','completed','cancelled')),
  subtotal NUMERIC(12,2) NOT NULL CHECK (subtotal>=0), tax_amount NUMERIC(12,2) NOT NULL DEFAULT 0,
  total_amount NUMERIC(12,2) NOT NULL CHECK (total_amount>=0),
  special_instructions TEXT, is_demo BOOLEAN NOT NULL DEFAULT false, status_token_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_restaurant_orders_menu ON restaurant_orders(menu_id, created_at DESC);
CREATE TABLE IF NOT EXISTS restaurant_order_items (
  id UUID PRIMARY KEY, order_id UUID NOT NULL REFERENCES restaurant_orders(id) ON DELETE CASCADE,
  menu_item_id UUID, item_name TEXT NOT NULL, quantity INT NOT NULL CHECK (quantity>=1 AND quantity<=20),
  unit_price NUMERIC(12,2) NOT NULL CHECK (unit_price>=0), total_price NUMERIC(12,2) NOT NULL,
  special_instructions TEXT);
CREATE INDEX IF NOT EXISTS idx_restaurant_order_items_order ON restaurant_order_items(order_id);
CREATE TABLE IF NOT EXISTS restaurant_staff (
  id UUID PRIMARY KEY, menu_id UUID NOT NULL REFERENCES restaurant_menus(id) ON DELETE CASCADE,
  business_id UUID, user_id TEXT, email TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'waiter' CHECK (role IN ('waiter','manager')),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_restaurant_staff_email ON restaurant_staff(lower(email)) WHERE is_active;
ALTER TABLE restaurant_menus ENABLE ROW LEVEL SECURITY;
ALTER TABLE menu_categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE menu_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurant_tables ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurant_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurant_order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE restaurant_staff ENABLE ROW LEVEL SECURITY;

-- ===== Abuse safeguards: public QR reports + admin QR blocks =====
CREATE TABLE IF NOT EXISTS qr_reports (
  id TEXT PRIMARY KEY, qr_key TEXT NOT NULL, tool TEXT NOT NULL
    CHECK (tool IN ('whatsapp','review','menu','bio','offer','enquiry')),
  reason TEXT NOT NULL CHECK (reason IN ('spam','scam','fake_reviews','impersonation','harassment','other')),
  details TEXT, reporter_email TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','reviewed','dismissed','actioned')),
  reviewed_by TEXT, reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_qr_reports_status ON qr_reports(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_qr_reports_key ON qr_reports(qr_key);
CREATE TABLE IF NOT EXISTS qr_blocks (
  qr_key TEXT PRIMARY KEY, tool TEXT NOT NULL
    CHECK (tool IN ('whatsapp','review','menu','bio','offer','enquiry')),
  reason TEXT, source TEXT NOT NULL DEFAULT 'admin'
    CHECK (source IN ('admin','report','user_suspended')),
  owner_id TEXT, blocked_by TEXT,
  blocked_at TIMESTAMPTZ NOT NULL DEFAULT now());
ALTER TABLE qr_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE qr_blocks ENABLE ROW LEVEL SECURITY;

-- ===== Contact Us / customer support inbox =====
-- Every public contact-form submission is stored here first, then email
-- delivery is attempted (Resend or SMTP, server env only). email_status
-- stays 'not_configured' until a provider is configured; an admin can
-- retry delivery from the Support inbox. RLS on, no anon policies.
CREATE TABLE IF NOT EXISTS support_messages (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 2 AND 80),
  email TEXT NOT NULL CHECK (char_length(email) <= 254),
  subject TEXT NOT NULL CHECK (char_length(subject) BETWEEN 3 AND 120),
  category TEXT NOT NULL CHECK (category IN (
    'Technical Issue / Bug Report','Payment & Subscription Issues',
    'Account & Login Issues','QR Code Issues','QR Code Not Working',
    'Feature Request','General Enquiry','Other')),
  message TEXT NOT NULL CHECK (char_length(message) BETWEEN 10 AND 4000),
  source TEXT NOT NULL DEFAULT 'https://leadpage-tools.vercel.app/',
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new','read','replied','closed')),
  email_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (email_status IN ('pending','sent','failed','not_configured')),
  email_provider TEXT, email_error TEXT,
  email_attempts INT NOT NULL DEFAULT 0 CHECK (email_attempts >= 0),
  email_sent_at TIMESTAMPTZ,
  idempotency_key TEXT UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS idx_support_status_created ON support_messages(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_support_email_status_created ON support_messages(email_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_support_created ON support_messages(created_at DESC);
ALTER TABLE support_messages ENABLE ROW LEVEL SECURITY;

-- ===== Payments: Razorpay (India/INR) + PayPal (international/USD) =====
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS next_billing_date TIMESTAMPTZ;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS provider_subscription_id TEXT;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancel_at_period_end BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancellation_reason TEXT;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS billing_country TEXT;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS currency TEXT;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS amount_minor BIGINT;
ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS product TEXT;
CREATE TABLE IF NOT EXISTS payment_transactions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(clerk_user_id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('razorpay','paypal')),
  product TEXT NOT NULL CHECK (product IN ('pro_monthly','setup','founding_setup')),
  amount_minor BIGINT NOT NULL CHECK (amount_minor > 0),
  currency TEXT NOT NULL CHECK (currency IN ('INR','USD')),
  status TEXT NOT NULL DEFAULT 'created'
    CHECK (status IN ('created','pending','paid','failed','refunded','cancelled')),
  billing_country TEXT NOT NULL,
  provider_order_id TEXT, provider_payment_id TEXT,
  provider_customer_id TEXT, provider_subscription_id TEXT,
  refund_status TEXT, refund_id TEXT, refund_amount_minor BIGINT,
  failure_reason TEXT, idempotency_key TEXT, checkout JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_at TIMESTAMPTZ, refunded_at TIMESTAMPTZ);
CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_user_idem
  ON payment_transactions(user_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_user_created ON payment_transactions(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_payments_provider_order ON payment_transactions(provider, provider_order_id);
CREATE INDEX IF NOT EXISTS idx_payments_provider_payment ON payment_transactions(provider, provider_payment_id);
ALTER TABLE payment_transactions ENABLE ROW LEVEL SECURITY;
CREATE TABLE IF NOT EXISTS email_notifications (
  id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE,
  recipient TEXT NOT NULL, subject TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','sent','failed','not_configured')),
  provider TEXT, error TEXT, attempts INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), sent_at TIMESTAMPTZ);
ALTER TABLE email_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_messages DROP CONSTRAINT IF EXISTS support_messages_category_check;
ALTER TABLE support_messages ADD CONSTRAINT support_messages_category_check
  CHECK (category IN ('Technical Issue / Bug Report','Payment & Subscription Issues',
    'Account & Login Issues','QR Code Issues','QR Code Not Working',
    'Feature Request','General Enquiry','Other'));
`;

const iso = v => (v == null ? null : v instanceof Date ? v.toISOString() : new Date(v).toISOString());
const pageRow = r => r && ({ slug: r.slug, type: r.type, businessName: r.business_name,
  whatsappPhone: r.whatsapp_phone, services: r.services || [], links: r.links || [],
  offer: r.offer || null, plan: r.plan, ownerTokenHash: r.owner_token_hash,
  ownerEmail: r.owner_email || null, ownerUserId: r.owner_user_id || null, createdAt: iso(r.created_at) });
const leadRow = r => r && ({ id: r.id, pageSlug: r.page_slug, name: r.name, phone: r.phone,
  company: r.company||null, city: r.city||null, source: r.source||null,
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

const reportRow = r => r && ({ id:r.id, key:r.qr_key, tool:r.tool, reason:r.reason,
  details:r.details, reporterEmail:r.reporter_email, status:r.status,
  reviewedBy:r.reviewed_by, reviewedAt:iso(r.reviewed_at), createdAt:iso(r.created_at) });
const blockRow = r => r && ({ key:r.qr_key, tool:r.tool, reason:r.reason, source:r.source,
  ownerId:r.owner_id, blockedBy:r.blocked_by, blockedAt:iso(r.blocked_at) });
const supportRow = r => r && ({ id:r.id, name:r.name, email:r.email, subject:r.subject,
  category:r.category, message:r.message, source:r.source, status:r.status,
  emailStatus:r.email_status, emailProvider:r.email_provider, emailError:r.email_error,
  emailAttempts:Number(r.email_attempts) || 0, emailSentAt:iso(r.email_sent_at),
  idempotencyKey:r.idempotency_key, createdAt:iso(r.created_at), updatedAt:iso(r.updated_at) });
const bizRow = r => r && ({ id:r.id, userId:r.user_id, businessName:r.business_name, category:r.category,
  description:r.description, logoUrl:r.logo_url, phone:r.phone, email:r.email, address:r.address,
  website:r.website, instagramUrl:r.instagram_url, whatsappNumber:r.whatsapp_number,
  googleReviewUrl:r.google_review_url, createdAt:iso(r.created_at), updatedAt:iso(r.updated_at) });
const enqRow = r => r && ({ id:r.id, userId:r.user_id, businessId:r.business_id, qrId:r.qr_id, pageSlug:r.page_slug,
  customerName:r.customer_name, customerEmail:r.customer_email, customerPhone:r.customer_phone,
  company:r.company||null, city:r.city||null, source:r.source||null, businessName:r.business_name||null,
  message:r.message, service:r.service, status:r.status, createdAt:iso(r.created_at), updatedAt:iso(r.updated_at) });
const offerRow = r => r && ({ id:r.id, userId:r.user_id, businessId:r.business_id, title:r.title,
  description:r.description, originalPrice:r.original_price==null?null:+r.original_price,
  discountedPrice:r.discounted_price==null?null:+r.discounted_price, imageUrl:r.image_url,
  startDate:r.start_date?iso(r.start_date).slice(0,10):null, endDate:r.end_date?iso(r.end_date).slice(0,10):null,
  availableSlots:r.available_slots||[], status:r.status, createdAt:iso(r.created_at), updatedAt:iso(r.updated_at) });
const bookingRow = r => r && ({ id:r.id, userId:r.user_id, businessId:r.business_id, offerId:r.offer_id,
  customerName:r.customer_name, customerEmail:r.customer_email, customerPhone:r.customer_phone,
  bookingDate:iso(r.booking_date).slice(0,10), bookingTime:String(r.booking_time).slice(0,5),
  bookingStatus:r.booking_status, createdAt:iso(r.created_at), updatedAt:iso(r.updated_at) });


const rMenuRow=r=>r&&({id:r.id,userId:r.user_id,businessId:r.business_id,slug:r.slug,
 restaurantName:r.restaurant_name,description:r.description,logoUrl:r.logo_url,coverImageUrl:r.cover_image_url,
 address:r.address,phone:r.phone,openingHours:r.opening_hours,currency:r.currency,orderTypes:r.order_types,
 taxPercent:+r.tax_percent,menuStatus:r.menu_status,isDemo:Boolean(r.is_demo),
 rating:r.rating==null?null:+r.rating,ratingCount:r.rating_count,priceForTwo:r.price_for_two,cuisine:r.cuisine,
 createdAt:iso(r.created_at),updatedAt:iso(r.updated_at)});
const rCatRow=r=>r&&({id:r.id,menuId:r.menu_id,name:r.name,description:r.description,
 displayOrder:r.display_order,isActive:Boolean(r.is_active),createdAt:iso(r.created_at),updatedAt:iso(r.updated_at)});
const rItemRow=r=>r&&({id:r.id,menuId:r.menu_id,categoryId:r.category_id,name:r.name,description:r.description,
 imageUrl:r.image_url,price:+r.price,discountedPrice:r.discounted_price==null?null:+r.discounted_price,
 foodType:r.food_type,isAvailable:Boolean(r.is_available),isBestseller:Boolean(r.is_bestseller),
 isRecommended:Boolean(r.is_recommended),preparationTime:r.preparation_time,displayOrder:r.display_order,
 createdAt:iso(r.created_at),updatedAt:iso(r.updated_at)});
const rTableRow=r=>r&&({id:r.id,menuId:r.menu_id,businessId:r.business_id,tableNumber:r.table_number,
 isActive:Boolean(r.is_active),createdAt:iso(r.created_at),updatedAt:iso(r.updated_at)});
const rOrderRow=r=>r&&({id:r.id,orderNumber:Number(r.order_number),menuId:r.menu_id,businessId:r.business_id,
 userId:r.user_id,tableId:r.table_id,tableNumber:r.table_number,customerName:r.customer_name,
 customerPhone:r.customer_phone,orderType:r.order_type,status:r.status,subtotal:+r.subtotal,
 taxAmount:+r.tax_amount,totalAmount:+r.total_amount,specialInstructions:r.special_instructions,
 isDemo:Boolean(r.is_demo),statusTokenHash:r.status_token_hash,createdAt:iso(r.created_at),updatedAt:iso(r.updated_at)});
const rOrderItemRow=r=>r&&({id:r.id,orderId:r.order_id,menuItemId:r.menu_item_id,itemName:r.item_name,
 quantity:r.quantity,unitPrice:+r.unit_price,totalPrice:+r.total_price,specialInstructions:r.special_instructions});
const rStaffRow=r=>r&&({id:r.id,menuId:r.menu_id,businessId:r.business_id,userId:r.user_id,email:r.email,
 role:r.role,isActive:Boolean(r.is_active),createdAt:iso(r.created_at),updatedAt:iso(r.updated_at)});

const subRow = r => r && ({ id:r.id, userId:r.user_id, planName:r.plan_name,
  subscriptionStatus:r.subscription_status, startDate:iso(r.start_date),
  expiryDate:iso(r.expiry_date), nextBillingDate:iso(r.next_billing_date),
  paymentProvider:r.payment_provider, paymentReference:r.payment_reference,
  providerSubscriptionId:r.provider_subscription_id || null,
  autoRenewal:Boolean(r.auto_renewal), cancelAtPeriodEnd:Boolean(r.cancel_at_period_end),
  cancellationReason:r.cancellation_reason || null, cancelledAt:iso(r.cancelled_at),
  billingCountry:r.billing_country || null, currency:r.currency || null,
  amountMinor:r.amount_minor==null?null:Number(r.amount_minor), product:r.product || null,
  source:r.source, createdAt:iso(r.created_at), updatedAt:iso(r.updated_at) });
const payRow = r => r && ({ id:r.id, userId:r.user_id, provider:r.provider,
  product:r.product, amountMinor:Number(r.amount_minor), currency:r.currency,
  status:r.status, billingCountry:r.billing_country,
  providerOrderId:r.provider_order_id, providerPaymentId:r.provider_payment_id,
  providerCustomerId:r.provider_customer_id,
  providerSubscriptionId:r.provider_subscription_id,
  refundStatus:r.refund_status, refundId:r.refund_id,
  refundAmountMinor:r.refund_amount_minor==null?null:Number(r.refund_amount_minor),
  failureReason:r.failure_reason, idempotencyKey:r.idempotency_key,
  checkout:r.checkout || null, createdAt:iso(r.created_at),
  updatedAt:iso(r.updated_at), paidAt:iso(r.paid_at), refundedAt:iso(r.refunded_at) });
const emailRow = r => r && ({ id:r.id, dedupeKey:r.dedupe_key, recipient:r.recipient,
  subject:r.subject, status:r.status, provider:r.provider, error:r.error,
  attempts:Number(r.attempts)||0, createdAt:iso(r.created_at),
  updatedAt:iso(r.updated_at), sentAt:iso(r.sent_at) });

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
  async pagesForUser(userId) {
    const { rows } = await this.q('SELECT * FROM pages WHERE owner_user_id=$1 ORDER BY created_at', [userId]);
    return rows.map(pageRow);
  }
  async setPageOwner(slug, userId) {
    const { rows } = await this.q('UPDATE pages SET owner_user_id=$2, updated_at=now() WHERE slug=$1 RETURNING *', [slug, userId]);
    return pageRow(rows[0]) || null;
  }
  async updatePagePlan(slug, plan) {
    const { rows } = await this.q(
      'UPDATE pages SET plan=$2, updated_at=now() WHERE slug=$1 RETURNING *', [slug, plan]);
    return pageRow(rows[0]) || null;
  }
  async addLead(l) {
    const { rows } = await this.q(
      `INSERT INTO leads (id,page_slug,name,phone,service,message,status,created_at,company,city,source)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [l.id, l.pageSlug, l.name, l.phone, l.service, l.message, l.status || 'new', l.createdAt,
       l.company||null, l.city||null, l.source||'Enquiry page']);
    await this.q(`INSERT INTO enquiries (id,user_id,page_slug,customer_name,customer_phone,message,service,status,consent,created_at,updated_at,company,city,source,business_name)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,$9,$9,$10,$11,$12,$13)`,
      [randomUUID(), l.userId||null, l.pageSlug, l.name, l.phone, l.message, l.service, l.status||'new', l.createdAt,
       l.company||null, l.city||null, l.source||'Enquiry page', l.businessName||null]).catch(()=>{});
    return leadRow(rows[0]);
  }
  async addQrLead(l) {
    const { rows } = await this.q(
      `INSERT INTO enquiries (id,user_id,qr_id,page_slug,customer_name,customer_phone,message,service,status,consent,created_at,updated_at,company,city,source,business_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'new',true,$9,$9,$10,$11,$12,$13) RETURNING *`,
      [randomUUID(), l.userId||null, l.qrId||null, 'qr:' + l.qrKey, l.name, l.phone, l.message,
       l.service, l.createdAt, l.company||null, l.city||null, l.source||'Enquiry page', l.businessName||null]);
    return enqRow(rows[0]);
  }
  async leadsForQrKey(key) {
    const { rows } = await this.q(
      'SELECT * FROM enquiries WHERE page_slug=$1 ORDER BY created_at', ['qr:' + key]);
    return rows.map(r => ({ ...enqRow(r), phone: r.customer_phone }));
  }
  async savedQrByDest(tool, dest, biz) {
    const { rows } = await this.q(
      `SELECT * FROM saved_qrs WHERE dest=$1 AND tool IN ('enquiry','builder')
       ORDER BY updated_at DESC LIMIT 20`, [dest]);
    const recs = rows.map(qrRow);
    return recs.find(r => biz && (r.biz === biz || r.fields?.bBiz === biz)) || recs[0] || null;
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
  async addAnalyticsEvent(ev) {
    await this.q('INSERT INTO analytics_events (id,type,path,tool,session_hash,created_at) VALUES ($1,$2,$3,$4,$5,$6)',
      [ev.id, ev.type, ev.path, ev.tool, ev.sessionHash, ev.createdAt]);
    await this.q("DELETE FROM analytics_events WHERE created_at < now() - interval '365 days'");
    return ev;
  }
  async listAnalyticsEvents(sinceMs=0) {
    const { rows } = await this.q(
      'SELECT * FROM analytics_events WHERE created_at >= $1 ORDER BY created_at',
      [new Date(sinceMs).toISOString()]);
    return rows.map(r => ({ id:r.id, type:r.type, path:r.path, tool:r.tool,
      sessionHash:r.session_hash, createdAt:iso(r.created_at) }));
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
         expires_at=CASE WHEN $5 THEN EXCLUDED.expires_at
           ELSE GREATEST(qr_renewals.expires_at, EXCLUDED.expires_at) END,
         updated_at=EXCLUDED.updated_at`,
      [rec.key, rec.tool, rec.expiresAt, rec.updatedAt, Boolean(rec.force)]);
    return this.getQrRenewal(rec.key);
  }
  async getUser(id) {
    const { rows } = await this.q('SELECT * FROM users WHERE clerk_user_id=$1', [id]);
    return userRow(rows[0]) || null;
  }
  async upsertUser(u) {
    const { rows } = await this.q(
      `INSERT INTO users (clerk_user_id,email,email_verified,name,image_url,auth_methods,role,status,
         super_admin_via,paid_pro_until,business,banned,locked,clerk_created_at,last_login_at,last_sign_in_at,created_at,updated_at,full_name,profile_image,auth_provider,account_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,now(),$18,$19,$20,$21)
       ON CONFLICT (clerk_user_id) DO UPDATE SET email=EXCLUDED.email,
         email_verified=EXCLUDED.email_verified, name=EXCLUDED.name, image_url=EXCLUDED.image_url,
         auth_methods=EXCLUDED.auth_methods, role=EXCLUDED.role, status=EXCLUDED.status,
         super_admin_via=EXCLUDED.super_admin_via, paid_pro_until=EXCLUDED.paid_pro_until,
         business=EXCLUDED.business, banned=EXCLUDED.banned, locked=EXCLUDED.locked,
         clerk_created_at=EXCLUDED.clerk_created_at, last_login_at=EXCLUDED.last_login_at,
         last_sign_in_at=EXCLUDED.last_sign_in_at, full_name=EXCLUDED.full_name, profile_image=EXCLUDED.profile_image, auth_provider=EXCLUDED.auth_provider, account_status=EXCLUDED.account_status, updated_at=now()
       RETURNING *`,
      [u.clerkUserId, u.email || null, Boolean(u.emailVerified), u.name || null, u.imageUrl || null,
       JSON.stringify(u.authMethods || []), u.role || 'free', u.status || 'active',
       u.superAdminVia || null, u.paidProUntil || null,
       u.business ? JSON.stringify(u.business) : null, Boolean(u.banned), Boolean(u.locked),
       u.clerkCreatedAt || null, u.lastLoginAt || null, u.lastSignInAt || null,
       u.createdAt || new Date().toISOString(), u.name || null, u.imageUrl || null,
       (u.authMethods || []).includes('google') ? 'google' : (u.authMethods || [])[0] || 'clerk',
       u.status || 'active']);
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
    await this.q(`INSERT INTO user_permissions (id,user_id,feature_name,access_granted,granted_by,access_type,start_date,expiry_date,created_at,updated_at)
      VALUES ($1,$2,$3,true,$4,$5,$6,$7,$6,$6) ON CONFLICT (id) DO NOTHING`,
      [g.id,g.userId,g.feature,g.grantedBy||null,g.source||'manual',g.createdAt,g.expiresAt||null]).catch(()=>{});
    if (g.feature==='pro' && g.source!=='paid') await this.q(`INSERT INTO subscriptions (id,user_id,plan_name,subscription_status,start_date,expiry_date,source,created_at,updated_at)
      VALUES ($1,$2,'pro','active',$3,$4,$5,$3,$3)`,
      [randomUUID(),g.userId,g.createdAt,g.expiresAt||null,g.source||'manual']).catch(()=>{});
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
    await this.q('UPDATE user_permissions SET access_granted=false, revoked_at=now(), updated_at=now() WHERE id=$1',[id]).catch(()=>{});
    return grantRow(rows[0]) || null;
  }
  async addAudit(e) {
    await this.q(
      `INSERT INTO audit_log (id,actor_id,actor_email,action,target_id,detail,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [e.id, e.actorId, e.actorEmail, e.action, e.targetId,
       JSON.stringify(e.detail || {}), e.createdAt]);
    await this.q(`INSERT INTO activity_logs (id,actor_user_id,target_user_id,action,entity_type,entity_id,new_values,detail,created_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$7,$8) ON CONFLICT (id) DO NOTHING`,
      [e.id,e.actorId,e.targetId,e.action,e.detail?.entityType||null,e.detail?.entityId||null,
       JSON.stringify(e.detail||{}),e.createdAt]).catch(()=>{});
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
    await this.q(`INSERT INTO qr_codes (id,user_id,qr_name,qr_type,qr_content,customization,status,expires_at,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO UPDATE SET qr_name=EXCLUDED.qr_name,
      qr_type=EXCLUDED.qr_type, qr_content=EXCLUDED.qr_content, customization=EXCLUDED.customization,
      status=EXCLUDED.status, expires_at=EXCLUDED.expires_at, updated_at=EXCLUDED.updated_at`,
      [rec.id,rec.userId,rec.label||rec.biz,rec.tool,rec.link||rec.dest||null,
       JSON.stringify({fields:rec.fields||{},dest:rec.dest||null,booking:Boolean(rec.booking)}),
       rec.expiry && rec.expiry*1000<Date.now()?'expired':'active',
       rec.expiry?new Date(rec.expiry*1000).toISOString():null,rec.createdAt,rec.updatedAt]).catch(()=>{});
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
    await this.q('DELETE FROM qr_codes WHERE id=$1', [id]).catch(()=>{});
    const r = await this.q('DELETE FROM saved_qrs WHERE id=$1', [id]);
    return r.rowCount > 0;
  }
  // ---- normalized architecture ----
  async upsertBusiness(b){
    const {rows}=await this.q(`INSERT INTO businesses (id,user_id,business_name,category,description,logo_url,phone,email,address,website,instagram_url,whatsapp_number,google_review_url,created_at,updated_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
      ON CONFLICT (id) DO UPDATE SET business_name=EXCLUDED.business_name,category=EXCLUDED.category,
      description=EXCLUDED.description,logo_url=EXCLUDED.logo_url,phone=EXCLUDED.phone,email=EXCLUDED.email,
      address=EXCLUDED.address,website=EXCLUDED.website,instagram_url=EXCLUDED.instagram_url,
      whatsapp_number=EXCLUDED.whatsapp_number,google_review_url=EXCLUDED.google_review_url,updated_at=EXCLUDED.updated_at RETURNING *`,
      [b.id,b.userId,b.businessName,b.category,b.description,b.logoUrl,b.phone,b.email,b.address,b.website,b.instagramUrl,b.whatsappNumber,b.googleReviewUrl,b.createdAt,b.updatedAt]);
    return bizRow(rows[0]); }
  async getBusiness(id){ const {rows}=await this.q('SELECT * FROM businesses WHERE id=$1 AND deleted_at IS NULL',[id]); return bizRow(rows[0])||null; }
  async businessesForUser(userId){ const {rows}=await this.q('SELECT * FROM businesses WHERE user_id=$1 AND deleted_at IS NULL ORDER BY created_at',[userId]); return rows.map(bizRow); }
  async deleteBusiness(id){ const r=await this.q('UPDATE businesses SET deleted_at=now(),updated_at=now() WHERE id=$1 AND deleted_at IS NULL',[id]); return r.rowCount>0; }
  async enquiriesForUser(userId){ const {rows}=await this.q('SELECT * FROM enquiries WHERE user_id=$1 ORDER BY created_at DESC LIMIT 500',[userId]); return rows.map(enqRow); }
  async updateEnquiryStatus(id,status){ const {rows}=await this.q('UPDATE enquiries SET status=$2,updated_at=now() WHERE id=$1 RETURNING *',[id,status]); return enqRow(rows[0])||null; }
  async addOffer(o){ const {rows}=await this.q(`INSERT INTO offers (id,user_id,business_id,title,description,original_price,discounted_price,image_url,start_date,end_date,available_slots,status,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`,
    [o.id,o.userId,o.businessId,o.title,o.description,o.originalPrice,o.discountedPrice,o.imageUrl,o.startDate,o.endDate,JSON.stringify(o.availableSlots||[]),o.status||'active',o.createdAt,o.updatedAt]);
    return offerRow(rows[0]); }
  async getOffer(id){ const {rows}=await this.q('SELECT * FROM offers WHERE id=$1 AND deleted_at IS NULL',[id]); return offerRow(rows[0])||null; }
  async offersForUser(userId){ const {rows}=await this.q('SELECT * FROM offers WHERE user_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC',[userId]); return rows.map(offerRow); }
  async updateOffer(id,p){ const cur=await this.getOffer(id); if(!cur) return null;
    const o={...cur,...p}; const {rows}=await this.q(`UPDATE offers SET title=$2,description=$3,original_price=$4,discounted_price=$5,image_url=$6,start_date=$7,end_date=$8,available_slots=$9,status=$10,updated_at=now() WHERE id=$1 RETURNING *`,
    [id,o.title,o.description,o.originalPrice,o.discountedPrice,o.imageUrl,o.startDate,o.endDate,JSON.stringify(o.availableSlots||[]),o.status]); return offerRow(rows[0]); }
  async deleteOffer(id){ const r=await this.q("UPDATE offers SET deleted_at=now(),status='deleted',updated_at=now() WHERE id=$1 AND deleted_at IS NULL",[id]); return r.rowCount>0; }
  async addBooking(b){ const {rows}=await this.q(`INSERT INTO bookings (id,user_id,business_id,offer_id,customer_name,customer_email,customer_phone,booking_date,booking_time,booking_status,consent,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
    [b.id,b.userId,b.businessId,b.offerId,b.customerName,b.customerEmail,b.customerPhone,b.bookingDate,b.bookingTime,b.bookingStatus||'pending',Boolean(b.consent),b.createdAt,b.updatedAt]);
    return bookingRow(rows[0]); }
  async bookingsForUser(userId){ const {rows}=await this.q('SELECT * FROM bookings WHERE user_id=$1 ORDER BY booking_date,booking_time LIMIT 500',[userId]); return rows.map(bookingRow); }
  async getBooking(id){ const {rows}=await this.q('SELECT * FROM bookings WHERE id=$1',[id]); return bookingRow(rows[0])||null; }
  async updateBookingStatus(id,status){ const {rows}=await this.q('UPDATE bookings SET booking_status=$2,updated_at=now() WHERE id=$1 RETURNING *',[id,status]); return bookingRow(rows[0])||null; }
  async slotTaken(offerId,date,time){ const {rows}=await this.q(
    "SELECT 1 FROM bookings WHERE offer_id=$1 AND booking_date=$2 AND booking_time=$3 AND booking_status IN ('pending','confirmed')",[offerId,date,time]);
    return rows.length>0; }
  async subscriptionsForUser(userId){ const {rows}=await this.q('SELECT * FROM subscriptions WHERE user_id=$1 ORDER BY created_at DESC',[userId]);
    return rows.map(subRow); }
  async addQrScan(s){ await this.q('INSERT INTO qr_scans (id,qr_id,business_id,qr_key,tool,scanned_at,device_type,referrer,country) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
    [s.id||randomUUID(),s.qrId||null,s.businessId||null,s.qrKey||null,s.tool||null,s.scannedAt,s.deviceType||null,s.referrer||null,s.country||null]); return s; }
  async qrScansForUser(userId){ const {rows}=await this.q(
    'SELECT s.* FROM qr_scans s JOIN qr_codes q ON q.id=s.qr_id WHERE q.user_id=$1 ORDER BY s.scanned_at DESC LIMIT 500',[userId]);
    return rows.map(r=>({id:r.id,qrId:r.qr_id,tool:r.tool,scannedAt:iso(r.scanned_at),deviceType:r.device_type,country:r.country})); }
  async qrScansForKeys(keys, limit=500){ if(!keys?.length) return [];
    const {rows}=await this.q(
    'SELECT * FROM qr_scans WHERE qr_key = ANY($1) ORDER BY scanned_at DESC LIMIT $2',
    [keys, Math.min(Math.max(Number(limit)||500,1),20000)]);
    return rows.map(r=>({id:r.id,qrId:r.qr_id,qrKey:r.qr_key,tool:r.tool,scannedAt:iso(r.scanned_at),deviceType:r.device_type,country:r.country})); }
  async addQrReport(r){ const {rows}=await this.q(
    `INSERT INTO qr_reports (id,qr_key,tool,reason,details,reporter_email,status,created_at)
     VALUES ($1,$2,$3,$4,$5,$6,'open',$7) RETURNING *`,
    [r.id,r.key,r.tool,r.reason,r.details||null,r.reporterEmail||null,r.createdAt]);
    return reportRow(rows[0]); }
  async listQrReports(status){ const {rows}=status
    ? await this.q('SELECT * FROM qr_reports WHERE status=$1 ORDER BY created_at DESC LIMIT 500',[status])
    : await this.q('SELECT * FROM qr_reports ORDER BY created_at DESC LIMIT 500');
    return rows.map(reportRow); }
  async getQrReport(id){ const {rows}=await this.q('SELECT * FROM qr_reports WHERE id=$1',[id]);
    return reportRow(rows[0])||null; }
  async updateQrReport(id,p){ const cur=await this.getQrReport(id); if(!cur) return null;
    const r={...cur,...p}; const {rows}=await this.q(
    `UPDATE qr_reports SET status=$2,reviewed_by=$3,reviewed_at=$4 WHERE id=$1 RETURNING *`,
    [id,r.status,r.reviewedBy||null,r.reviewedAt||null]); return reportRow(rows[0]); }
  async setQrBlock(rec){ const {rows}=await this.q(
    `INSERT INTO qr_blocks (qr_key,tool,reason,source,owner_id,blocked_by,blocked_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (qr_key) DO UPDATE SET tool=EXCLUDED.tool,
       reason=EXCLUDED.reason, source=EXCLUDED.source, owner_id=EXCLUDED.owner_id,
       blocked_by=EXCLUDED.blocked_by, blocked_at=EXCLUDED.blocked_at RETURNING *`,
    [rec.key,rec.tool,rec.reason||null,rec.source||'admin',rec.ownerId||null,
     rec.blockedBy||null,rec.blockedAt]); return blockRow(rows[0]); }
  async getQrBlock(key){ const {rows}=await this.q('SELECT * FROM qr_blocks WHERE qr_key=$1',[key]);
    return blockRow(rows[0])||null; }
  async listQrBlocks(){ const {rows}=await this.q('SELECT * FROM qr_blocks ORDER BY blocked_at DESC LIMIT 500');
    return rows.map(blockRow); }
  async removeQrBlock(key){ const r=await this.q('DELETE FROM qr_blocks WHERE qr_key=$1',[key]);
    return r.rowCount>0; }
  async hasWebhookEvent(id){ const {rows}=await this.q('SELECT 1 FROM webhook_events WHERE id=$1',[id]); return rows.length>0; }
  async markWebhookEvent(id,provider='clerk',type='unknown'){ await this.q(
    'INSERT INTO webhook_events (id,provider,event_type) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',[id,provider,type]); }

  // ---- Contact Us / customer support inbox ----
  async addSupportMessage(m){
    const {rows}=await this.q(
      `INSERT INTO support_messages (id,name,email,subject,category,message,source,status,
         email_status,email_provider,email_error,email_attempts,email_sent_at,idempotency_key,
         created_at,updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
      [m.id,m.name,m.email,m.subject,m.category,m.message,m.source,m.status||'new',
       m.emailStatus||'pending',m.emailProvider||null,m.emailError||null,m.emailAttempts||0,
       m.emailSentAt||null,m.idempotencyKey||null,m.createdAt,m.updatedAt||m.createdAt]);
    if (rows[0]) return supportRow(rows[0]);
    // Idempotent replay: return the original record, store nothing new.
    return this.getSupportMessageByIdempotencyKey(m.idempotencyKey); }
  async listSupportMessages(filters = {}){
    const where=[], params=[];
    const add=(clause,value)=>{ params.push(value); where.push(clause.replace('?', '$'+params.length)); };
    if (filters.status) add('status = ?', filters.status);
    if (filters.emailStatus) add('email_status = ?', filters.emailStatus);
    if (filters.category) add('category = ?', filters.category);
    if (filters.q) add("(name ILIKE ? OR email ILIKE ? OR subject ILIKE ? OR category ILIKE ? OR message ILIKE ? OR id ILIKE ?)",
      '%'+String(filters.q).replace(/[%_\\]/g, '\\$&')+'%');
    // q reuses one parameter position six times; expand placeholders.
    let sql='SELECT * FROM support_messages';
    if (where.length) {
      sql += ' WHERE ' + where.join(' AND ');
      if (filters.q) {
        const pos='$'+params.length;
        sql = sql.replace(/\?/g, pos);
      }
    }
    sql += ' ORDER BY created_at DESC LIMIT 500';
    const {rows}=await this.q(sql, params);
    return rows.map(supportRow); }
  async getSupportMessage(id){
    const {rows}=await this.q('SELECT * FROM support_messages WHERE id=$1',[id]);
    return supportRow(rows[0])||null; }
  async getSupportMessageByIdempotencyKey(key){
    if (!key) return null;
    const {rows}=await this.q('SELECT * FROM support_messages WHERE idempotency_key=$1',[key]);
    return supportRow(rows[0])||null; }
  async updateSupportMessage(id, patch){
    const cur=await this.getSupportMessage(id); if(!cur) return null;
    const m={...cur,...patch};
    const {rows}=await this.q(
      `UPDATE support_messages SET name=$2,email=$3,subject=$4,category=$5,message=$6,source=$7,
         status=$8,email_status=$9,email_provider=$10,email_error=$11,email_attempts=$12,
         email_sent_at=$13,updated_at=$14 WHERE id=$1 RETURNING *`,
      [id,m.name,m.email,m.subject,m.category,m.message,m.source,m.status,m.emailStatus,
       m.emailProvider||null,m.emailError||null,m.emailAttempts||0,m.emailSentAt||null,
       patch.updatedAt||new Date().toISOString()]);
    return supportRow(rows[0])||null; }

  // ---- restaurant ordering ----
  async upsertRestaurantMenu(m){const {rows}=await this.q(`INSERT INTO restaurant_menus
    (id,user_id,business_id,slug,restaurant_name,description,logo_url,cover_image_url,address,phone,opening_hours,currency,order_types,tax_percent,menu_status,is_demo,rating,rating_count,price_for_two,cuisine,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
    ON CONFLICT (id) DO UPDATE SET restaurant_name=EXCLUDED.restaurant_name,description=EXCLUDED.description,
    logo_url=EXCLUDED.logo_url,cover_image_url=EXCLUDED.cover_image_url,address=EXCLUDED.address,phone=EXCLUDED.phone,
    opening_hours=EXCLUDED.opening_hours,currency=EXCLUDED.currency,order_types=EXCLUDED.order_types,
    tax_percent=EXCLUDED.tax_percent,menu_status=EXCLUDED.menu_status,cuisine=EXCLUDED.cuisine,updated_at=EXCLUDED.updated_at
    RETURNING *`,[m.id,m.userId,m.businessId||null,m.slug,m.restaurantName,m.description||null,m.logoUrl||null,
    m.coverImageUrl||null,m.address||null,m.phone||null,m.openingHours||null,m.currency||'INR',
    JSON.stringify(m.orderTypes||{dineIn:true}),m.taxPercent||0,m.menuStatus||'published',Boolean(m.isDemo),
    m.rating??null,m.ratingCount||null,m.priceForTwo||null,m.cuisine||null,m.createdAt,m.updatedAt]);
    return rMenuRow(rows[0]);}
  async getRestaurantMenu(id){const {rows}=await this.q('SELECT * FROM restaurant_menus WHERE id=$1 AND deleted_at IS NULL',[id]);return rMenuRow(rows[0])||null;}
  async getRestaurantMenuBySlug(slug){const {rows}=await this.q('SELECT * FROM restaurant_menus WHERE slug=$1 AND deleted_at IS NULL',[slug]);return rMenuRow(rows[0])||null;}
  async restaurantMenusForUser(userId){const {rows}=await this.q('SELECT * FROM restaurant_menus WHERE user_id=$1 AND deleted_at IS NULL ORDER BY created_at',[userId]);return rows.map(rMenuRow);}
  async upsertMenuCategory(c){const {rows}=await this.q(`INSERT INTO menu_categories (id,menu_id,name,description,display_order,is_active,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,
    display_order=EXCLUDED.display_order,is_active=EXCLUDED.is_active,updated_at=EXCLUDED.updated_at RETURNING *`,
    [c.id,c.menuId,c.name,c.description||null,c.displayOrder||0,c.isActive!==false,c.createdAt,c.updatedAt]);return rCatRow(rows[0]);}
  async menuCategoriesForMenu(menuId){const {rows}=await this.q('SELECT * FROM menu_categories WHERE menu_id=$1 ORDER BY display_order,created_at',[menuId]);return rows.map(rCatRow);}
  async deleteMenuCategory(id){const r=await this.q('DELETE FROM menu_categories WHERE id=$1',[id]);return r.rowCount>0;}
  async upsertMenuItem(it){const {rows}=await this.q(`INSERT INTO menu_items
    (id,menu_id,category_id,name,description,image_url,price,discounted_price,food_type,is_available,is_bestseller,is_recommended,preparation_time,display_order,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
    ON CONFLICT (id) DO UPDATE SET category_id=EXCLUDED.category_id,name=EXCLUDED.name,description=EXCLUDED.description,
    image_url=EXCLUDED.image_url,price=EXCLUDED.price,discounted_price=EXCLUDED.discounted_price,food_type=EXCLUDED.food_type,
    is_available=EXCLUDED.is_available,is_bestseller=EXCLUDED.is_bestseller,is_recommended=EXCLUDED.is_recommended,
    preparation_time=EXCLUDED.preparation_time,display_order=EXCLUDED.display_order,updated_at=EXCLUDED.updated_at RETURNING *`,
    [it.id,it.menuId,it.categoryId,it.name,it.description||null,it.imageUrl||null,it.price,it.discountedPrice??null,
    it.foodType||'veg',it.isAvailable!==false,Boolean(it.isBestseller),Boolean(it.isRecommended),
    it.preparationTime??null,it.displayOrder||0,it.createdAt,it.updatedAt]);return rItemRow(rows[0]);}
  async menuItemsForMenu(menuId){const {rows}=await this.q('SELECT * FROM menu_items WHERE menu_id=$1 ORDER BY display_order,created_at',[menuId]);return rows.map(rItemRow);}
  async deleteMenuItem(id){const r=await this.q('DELETE FROM menu_items WHERE id=$1',[id]);return r.rowCount>0;}
  async upsertRestaurantTable(t){const {rows}=await this.q(`INSERT INTO restaurant_tables (id,menu_id,business_id,table_number,is_active,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO UPDATE SET table_number=EXCLUDED.table_number,
    is_active=EXCLUDED.is_active,updated_at=EXCLUDED.updated_at RETURNING *`,
    [t.id,t.menuId,t.businessId||null,t.tableNumber,t.isActive!==false,t.createdAt,t.updatedAt]);return rTableRow(rows[0]);}
  async restaurantTablesForMenu(menuId){const {rows}=await this.q('SELECT * FROM restaurant_tables WHERE menu_id=$1 ORDER BY table_number',[menuId]);return rows.map(rTableRow);}
  async deleteRestaurantTable(id){const r=await this.q('DELETE FROM restaurant_tables WHERE id=$1',[id]);return r.rowCount>0;}
  async addRestaurantOrder(o,items){
    // Transaction: order + snapshot items atomically; order_number from sequence.
    await this.init(); const client=await this.pool.connect();
    try{ await client.query('BEGIN');
      const {rows}=await client.query(`INSERT INTO restaurant_orders
        (id,menu_id,business_id,user_id,table_id,table_number,customer_name,customer_phone,order_type,status,subtotal,tax_amount,total_amount,special_instructions,is_demo,status_token_hash,created_at,updated_at)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
        [o.id,o.menuId,o.businessId||null,o.userId||null,o.tableId||null,o.tableNumber||null,o.customerName||null,
        o.customerPhone||null,o.orderType,o.status,o.subtotal,o.taxAmount,o.totalAmount,o.specialInstructions||null,
        Boolean(o.isDemo),o.statusTokenHash||null,o.createdAt,o.updatedAt]);
      for(const it of items) await client.query(`INSERT INTO restaurant_order_items
        (id,order_id,menu_item_id,item_name,quantity,unit_price,total_price,special_instructions)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,[it.id,o.id,it.menuItemId||null,it.itemName,it.quantity,it.unitPrice,it.totalPrice,it.specialInstructions||null]);
      await client.query('COMMIT'); return rOrderRow(rows[0]);
    }catch(e){ await client.query('ROLLBACK').catch(()=>{}); throw e; }
    finally{ client.release(); } }
  async getRestaurantOrder(id){const {rows}=await this.q('SELECT * FROM restaurant_orders WHERE id=$1',[id]);return rOrderRow(rows[0])||null;}
  async restaurantOrdersForMenu(menuId){const {rows}=await this.q('SELECT * FROM restaurant_orders WHERE menu_id=$1 ORDER BY created_at DESC LIMIT 500',[menuId]);return rows.map(rOrderRow);}
  async restaurantOrderItemsFor(orderId){const {rows}=await this.q('SELECT * FROM restaurant_order_items WHERE order_id=$1',[orderId]);return rows.map(rOrderItemRow);}
  async restaurantOrderItemsForMenu(menuId){const {rows}=await this.q(
    'SELECT i.* FROM restaurant_order_items i JOIN restaurant_orders o ON o.id=i.order_id WHERE o.menu_id=$1',[menuId]);return rows.map(rOrderItemRow);}
  async updateRestaurantOrderStatus(id,status){const {rows}=await this.q(
    'UPDATE restaurant_orders SET status=$2,updated_at=now() WHERE id=$1 RETURNING *',[id,status]);return rOrderRow(rows[0])||null;}
  async upsertRestaurantStaff(st){const {rows}=await this.q(`INSERT INTO restaurant_staff (id,menu_id,business_id,user_id,email,role,is_active,created_at,updated_at)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO UPDATE SET role=EXCLUDED.role,is_active=EXCLUDED.is_active,updated_at=EXCLUDED.updated_at RETURNING *`,
    [st.id,st.menuId,st.businessId||null,st.userId||null,st.email,st.role||'waiter',st.isActive!==false,st.createdAt,st.updatedAt]);return rStaffRow(rows[0]);}
  async restaurantStaffForMenu(menuId){const {rows}=await this.q('SELECT * FROM restaurant_staff WHERE menu_id=$1 ORDER BY created_at',[menuId]);return rows.map(rStaffRow);}
  async restaurantStaffForEmail(email){const {rows}=await this.q(
    'SELECT * FROM restaurant_staff WHERE lower(email)=lower($1) AND is_active',[email]);return rows.map(rStaffRow);}
  async deleteRestaurantStaff(id){const r=await this.q('DELETE FROM restaurant_staff WHERE id=$1',[id]);return r.rowCount>0;}

  // ---- payments + transactional email ----
  async addPaymentTransaction(t){
    const {rows}=await this.q(`INSERT INTO payment_transactions
      (id,user_id,provider,product,amount_minor,currency,status,billing_country,
       provider_order_id,provider_payment_id,provider_customer_id,provider_subscription_id,
       refund_status,refund_id,refund_amount_minor,failure_reason,idempotency_key,checkout,
       created_at,updated_at,paid_at,refunded_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22)
      ON CONFLICT (user_id,idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
      RETURNING *`,
      [t.id,t.userId,t.provider,t.product,t.amountMinor,t.currency,t.status||'created',
       t.billingCountry,t.providerOrderId||null,t.providerPaymentId||null,
       t.providerCustomerId||null,t.providerSubscriptionId||null,t.refundStatus||null,
       t.refundId||null,t.refundAmountMinor||null,t.failureReason||null,
       t.idempotencyKey||null,t.checkout?JSON.stringify(t.checkout):null,
       t.createdAt,t.updatedAt||t.createdAt,t.paidAt||null,t.refundedAt||null]);
    if(rows[0]) return payRow(rows[0]);
    return this.getPaymentByIdempotencyKey(t.userId,t.idempotencyKey); }
  async getPaymentTransaction(id){ const {rows}=await this.q('SELECT * FROM payment_transactions WHERE id=$1',[id]); return payRow(rows[0])||null; }
  async getPaymentByIdempotencyKey(userId,key){ if(!key) return null;
    const {rows}=await this.q('SELECT * FROM payment_transactions WHERE user_id=$1 AND idempotency_key=$2',[userId,key]); return payRow(rows[0])||null; }
  async getPaymentByProviderOrder(provider,orderId){ if(!orderId) return null;
    const {rows}=await this.q('SELECT * FROM payment_transactions WHERE provider=$1 AND (provider_order_id=$2 OR provider_subscription_id=$2) ORDER BY created_at DESC LIMIT 1',[provider,orderId]); return payRow(rows[0])||null; }
  async getPaymentByProviderPayment(provider,paymentId){ if(!paymentId) return null;
    const {rows}=await this.q('SELECT * FROM payment_transactions WHERE provider=$1 AND provider_payment_id=$2 ORDER BY created_at DESC LIMIT 1',[provider,paymentId]); return payRow(rows[0])||null; }
  async updatePaymentTransaction(id,patch){ const cur=await this.getPaymentTransaction(id); if(!cur) return null;
    const t={...cur,...patch};
    const {rows}=await this.q(`UPDATE payment_transactions SET status=$2,provider_order_id=$3,
      provider_payment_id=$4,provider_customer_id=$5,provider_subscription_id=$6,refund_status=$7,
      refund_id=$8,refund_amount_minor=$9,failure_reason=$10,checkout=$11,paid_at=$12,
      refunded_at=$13,updated_at=$14 WHERE id=$1 RETURNING *`,
      [id,t.status,t.providerOrderId||null,t.providerPaymentId||null,t.providerCustomerId||null,
       t.providerSubscriptionId||null,t.refundStatus||null,t.refundId||null,
       t.refundAmountMinor||null,t.failureReason||null,
       t.checkout?JSON.stringify(t.checkout):null,t.paidAt||null,t.refundedAt||null,
       patch.updatedAt||new Date().toISOString()]);
    return payRow(rows[0])||null; }
  async allPaymentTransactions(){ const {rows}=await this.q("SELECT * FROM payment_transactions WHERE product='founding_setup' AND status='paid' LIMIT 10"); return rows.map(payRow); }
  async paymentTransactionsForUser(userId){ const {rows}=await this.q('SELECT * FROM payment_transactions WHERE user_id=$1 ORDER BY created_at DESC LIMIT 200',[userId]); return rows.map(payRow); }
  async listPaymentTransactions(){ const {rows}=await this.q('SELECT * FROM payment_transactions ORDER BY created_at DESC LIMIT 500'); return rows.map(payRow); }
  async upsertSubscription(rec){
    const {rows}=await this.q(`INSERT INTO subscriptions
      (id,user_id,plan_name,subscription_status,start_date,expiry_date,payment_provider,
       payment_reference,auto_renewal,source,created_at,updated_at,next_billing_date,
       provider_subscription_id,cancel_at_period_end,cancellation_reason,cancelled_at,
       billing_country,currency,amount_minor,product)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21)
      ON CONFLICT (id) DO UPDATE SET subscription_status=EXCLUDED.subscription_status,
        expiry_date=EXCLUDED.expiry_date,payment_provider=EXCLUDED.payment_provider,
        payment_reference=EXCLUDED.payment_reference,auto_renewal=EXCLUDED.auto_renewal,
        next_billing_date=EXCLUDED.next_billing_date,
        provider_subscription_id=EXCLUDED.provider_subscription_id,
        cancel_at_period_end=EXCLUDED.cancel_at_period_end,
        cancellation_reason=EXCLUDED.cancellation_reason,cancelled_at=EXCLUDED.cancelled_at,
        billing_country=EXCLUDED.billing_country,currency=EXCLUDED.currency,
        amount_minor=EXCLUDED.amount_minor,product=EXCLUDED.product,updated_at=EXCLUDED.updated_at
      RETURNING *`,
      [rec.id,rec.userId,rec.planName||'pro',rec.subscriptionStatus||'active',
       rec.startDate,rec.expiryDate||null,rec.paymentProvider||null,
       rec.paymentReference||null,Boolean(rec.autoRenewal),rec.source||'paid',
       rec.createdAt,rec.updatedAt||rec.createdAt,rec.nextBillingDate||null,
       rec.providerSubscriptionId||null,Boolean(rec.cancelAtPeriodEnd),
       rec.cancellationReason||null,rec.cancelledAt||null,rec.billingCountry||null,
       rec.currency||null,rec.amountMinor||null,rec.product||null]);
    return subRow(rows[0]); }
  async updateSubscription(id,patch){
    const {rows:cur}=await this.q('SELECT * FROM subscriptions WHERE id=$1',[id]);
    if(!cur[0]) return null;
    return this.upsertSubscription({...subRow(cur[0]),...patch,id}); }
  async getSubscriptionByProviderRef(provider,ref){ if(!ref) return null;
    const {rows}=await this.q('SELECT * FROM subscriptions WHERE payment_provider=$1 AND (provider_subscription_id=$2 OR payment_reference=$2) ORDER BY created_at DESC LIMIT 1',[provider,ref]);
    return subRow(rows[0])||null; }
  async addEmailNotification(rec){
    const {rows}=await this.q(`INSERT INTO email_notifications
      (id,dedupe_key,recipient,subject,status,provider,error,attempts,created_at,updated_at,sent_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (dedupe_key) DO NOTHING RETURNING *`,
      [rec.id,rec.dedupeKey,rec.recipient,rec.subject,rec.status||'pending',
       rec.provider||null,rec.error||null,rec.attempts||0,rec.createdAt,
       rec.updatedAt||rec.createdAt,rec.sentAt||null]);
    if(rows[0]) return emailRow(rows[0]);
    return this.getEmailNotificationByKey(rec.dedupeKey); }
  async listEmailNotifications(){ const {rows}=await this.q('SELECT * FROM email_notifications ORDER BY created_at DESC LIMIT 100'); return rows.map(emailRow); }
  async getEmailNotificationByKey(key){ const {rows}=await this.q('SELECT * FROM email_notifications WHERE dedupe_key=$1',[key]); return emailRow(rows[0])||null; }
  async updateEmailNotification(id,patch){
    const {rows:cur}=await this.q('SELECT * FROM email_notifications WHERE id=$1',[id]);
    if(!cur[0]) return null; const r={...emailRow(cur[0]),...patch};
    const {rows}=await this.q(`UPDATE email_notifications SET status=$2,provider=$3,error=$4,
      attempts=$5,sent_at=$6,updated_at=$7 WHERE id=$1 RETURNING *`,
      [id,r.status,r.provider||null,r.error||null,r.attempts||0,r.sentAt||null,
       patch.updatedAt||new Date().toISOString()]);
    return emailRow(rows[0])||null; }

  async counts(){ const {rows}=await this.q(`SELECT
    (SELECT count(*) FROM businesses WHERE deleted_at IS NULL) businesses,
    (SELECT count(*) FROM qr_codes) qr_codes, (SELECT count(*) FROM enquiries) enquiries,
    (SELECT count(*) FROM offers WHERE deleted_at IS NULL) offers,
    (SELECT count(*) FROM bookings) bookings, (SELECT count(*) FROM subscriptions) subscriptions,
    (SELECT count(*) FROM qr_scans) qr_scans, (SELECT count(*) FROM restaurant_menus WHERE deleted_at IS NULL) restaurant_menus, (SELECT count(*) FROM restaurant_orders WHERE NOT is_demo) restaurant_orders,
    (SELECT count(*) FROM qr_reports WHERE status='open') open_reports, (SELECT count(*) FROM qr_blocks) blocked_qrs, (SELECT count(*) FROM support_messages WHERE status IN ('new','read')) open_support`);
    const r=rows[0]; return { businesses:+r.businesses, qrCodes:+r.qr_codes, enquiries:+r.enquiries,
      offers:+r.offers, bookings:+r.bookings, subscriptions:+r.subscriptions, qrScans:+r.qr_scans, restaurantMenus:+r.restaurant_menus, restaurantOrders:+r.restaurant_orders, openReports:+r.open_reports, blockedQrs:+r.blocked_qrs, openSupport:+r.open_support }; }
}
