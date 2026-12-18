# LeadPage database architecture (Supabase Postgres + Clerk)

Clerk is the only auth provider. Supabase Postgres is the data layer.
The browser never talks to Supabase directly: all reads/writes go through
the trusted server API, which derives identity from the verified Clerk
JWT subject (never from frontend-supplied user ids) and enforces RBAC
and ownership on every protected operation.

## Tables

Existing tables are kept (additive migrations only, nothing dropped):
`pages`, `leads`, `events`, `reserve_intents`, `processed_payments`,
`magic_tokens`, `qr_renewals`, `users`, `entitlement_grants`,
`audit_log`, `saved_qrs`.

Normalized tables added 17 Dec 2026 (`db/schema.sql`, auto-applied
idempotently on first DB request when `DATABASE_URL` is set):

| Table | Purpose / key relationships |
|---|---|
| `users` | Clerk identity mirror. PK `clerk_user_id` (unique), plus `id` UUID, `full_name`, `profile_image`, `auth_provider`, `account_status` mapped from existing columns. Role/status/paid-until live here. No passwords/tokens. |
| `businesses` | Many per user (`user_id` FK, cascade). Name, category, logo, phone, email, address, website, Instagram, WhatsApp, Google review URL. Soft delete via `deleted_at`. |
| `qr_codes` | Mirror of cloud-saved QRs: owner, optional business, type (six tools), content/link, `customization` JSONB (fields/destination), status, expiry. QR images are regenerated from config, not stored. |
| `enquiries` | Customer enquiries (mirrored from page leads + future direct): owner/business/QR links, customer name/email/phone, message, status new/contacted/resolved, consent flag. |
| `offers` | Owner offers: prices, image URL, dates, `available_slots` JSONB, status, soft delete. |
| `bookings` | Customer bookings against offers. Partial unique index = one active booking per offer/date/time; cancelled frees the slot. Backend also checks before insert. |
| `subscriptions` | Starter/Pro records. `source` = paid/manual/system — admin-granted Pro is recorded as manual, never as a payment. |
| `user_permissions` | Mirror of entitlement grants: feature, granted_by, access_type, expiry, revoked_at. Backend-enforced. |
| `activity_logs` | Mirror of audit log: actor, target, action, entity, previous/new values JSONB. No update/delete API for ordinary users or admins. |
| `qr_scans` | Privacy-minimal analytics: QR key/tool, time, device type (mobile/desktop), referrer hostname, country code. No IP, no user-agent string. |
| `webhook_events` | Idempotency keys for Clerk (Svix) webhooks. |
| `support_messages` | Contact Us / customer support inbox (added 18 Dec 2026). Every public submission is stored first: name/email/subject/category (CHECK, exact 7 categories)/message/source, workflow status new/read/replied/closed, and email delivery state (`email_status` pending/sent/failed/not_configured, provider, sanitized error code, attempts, sent-at). `idempotency_key` UNIQUE for safe client retries; indexes on status, email_status and created_at. RLS enabled, no anon policies — admin API only. |

Restaurant ordering tables added 17 Dec 2026: `restaurant_menus`
(owner Clerk id, unique stable slug, order types, tax %, demo flag),
`menu_categories`, `menu_items` (price/discount/veg/availability),
`restaurant_tables` (unique table number per menu), `restaurant_orders`
(sequence order numbers from 1042, server-computed totals, status,
demo flag, hashed customer status token), `restaurant_order_items`
(name/price snapshots), `restaurant_staff` (email + role; staff sign in
via Clerk and only access orders for their menu). Public order creation
goes through the server API with rate limiting, honeypot, availability
and price verification; owners/staff are authorized from the verified
Clerk subject/email. RLS enabled, no public policies, same model as
below.

Not created (not needed by current functionality): business memberships,
consent table
(consent flag on enquiries/bookings), payment transactions beyond
`processed_payments` idempotency, notification preferences, export/
deletion request tables. Add only when a feature needs them.

## RLS / authorization model

RLS is enabled on every table with **no anon/authenticated policies**, so
Supabase Data API roles can read nothing. The server connects as table
owner via `DATABASE_URL` (transaction pooler) and enforces authorization
in code: verified Clerk subject → stored role → ownership checks
(IDOR-tested). This is the trusted-server-API alternative to Clerk JWT
RLS policies; it avoids exposing any Supabase key to the browser.
Never put a Supabase service-role key in frontend code or chat.

## Clerk webhook

Endpoint: `POST /api/webhooks/clerk` (Svix signature verified,
5-minute timestamp window, idempotent by `svix-id`).
Handles `user.created`, `user.updated`, `user.deleted`.
Setup: Clerk Dashboard → Webhooks → add endpoint
`https://leadpage-tools.vercel.app/api/webhooks/clerk`, subscribe to the
three user events, copy the signing secret into Vercel env as
`CLERK_WEBHOOK_SECRET`. Until set, the endpoint returns 503.
Users also sync on every sign-in, so the webhook is a consistency
backstop, not a single point of failure.

## Storage buckets

Not provisioned yet — no upload feature exists in the app (logos/menu/
offer images are URL fields). When uploads ship, create private buckets
`business-logos`, `menu-images`, `offer-images` (skip `qr-images`;
regenerate from config), upload only through the server with type/size
validation, and store object paths on the owning row. This needs the
Supabase service-role key in server env only.

## Environment variables (Vercel, never commit/chat)

- `DATABASE_URL` — Supabase transaction pooler string (port 6543).
- `SUPER_ADMIN_EMAIL` / `SUPER_ADMIN_CLERK_USER_ID` — super admin designation.
- `CLERK_SECRET_KEY` — privileged Clerk ops (email change, session revoke, deletion).
- `CLERK_WEBHOOK_SECRET` — Clerk webhook signing secret.
- `RAZORPAY_WEBHOOK_SECRET` — when payments connect.
- Support email (optional, one provider): `RESEND_API_KEY` +
  `SUPPORT_FROM_EMAIL` (`EMAIL_FROM` fallback) for Resend, or
  `SMTP_HOST`/`SMTP_PORT`/`SMTP_USER`/`SMTP_PASS` (+ `SUPPORT_FROM_EMAIL`
  or `SMTP_FROM_EMAIL`) for SMTP. `SUPPORT_TO_EMAIL` overrides the
  notification inbox (default shreyansjaiswalgskills704@gmail.com).
  Contact-form messages are stored in `support_messages` and listed in
  the admin Support inbox whether or not a provider is configured;
  until one is set in Vercel, `email_status` stays `not_configured`
  and delivery can be retried from the inbox.

## Migration & safety

Schema is additive (`CREATE TABLE IF NOT EXISTS`, `ADD COLUMN IF NOT
EXISTS`, backfill of mapped user fields). No production data is dropped
or overwritten. Apply manually with `psql "$DATABASE_URL" -f db/schema.sql`
or let the app auto-apply on first request. Verify with
`GET /api/health` → `storage:"PostgresStore", db:"ok"`.

## Backup & recovery

Enable Supabase daily backups (Pro plan) or schedule `pg_dump` before
real customer data. Test a restore into a scratch project before
launch. Clerk remains the identity source of truth; user rows can be
rebuilt from Clerk + webhook replay, but businesses/QRs/enquiries/
bookings exist only in Postgres — back those up.
