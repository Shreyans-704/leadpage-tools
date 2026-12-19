# LeadPage Tools — honest status (19 Dec 2026)

**Pricing (19 Dec 2026):** Pro ₹499/month India / $19 global; done-for-you setup ₹1,500 India / $149 global; founding setup ₹999 India / $99 global, first month of Pro included. If a Razorpay recurring Plan ID was configured at ₹999/month, owner must recreate the Plan at ₹499/month and update `RAZORPAY_PRO_PLAN_ID` in Vercel.

**Contact Us / customer support backend (18 Dec 2026, not yet deployed):**
`POST /api/contact` validates (name/email/subject/category/message,
header-injection rejected), honeypots, rate-limits 5/10min/IP, dedupes
by idempotency key and duplicate-content window, and stores every
submission first (`support_messages`, RLS on, no anon policies) for the
admin Support inbox (`/admin.html` Support tab: search/filter, status
new/read/replied/closed, mailto reply, email retry). Email delivery is
provider-agnostic server-env only: Resend (`RESEND_API_KEY` +
`SUPPORT_FROM_EMAIL`, `EMAIL_FROM` fallback) or SMTP (`SMTP_HOST/PORT/
USER/PASS` + sender, implicit TLS 465 / STARTTLS, AUTH LOGIN), to
`SUPPORT_TO_EMAIL` (default shreyansjaiswalgskills704@gmail.com),
subject `[LeadPage Support] – {category}`, Reply-To = customer. No
email provider is configured in Vercel yet, so production messages
will show `email_status=not_configured` in the inbox until Resend or
SMTP env vars are set; nothing is lost meanwhile. Tests 99/99
(verified 18 Dec 2026 in a scratch copy with `npm ci`; 84 before +
15 new in `test/contact.test.js`).

**Smart menu ordering (17 Dec 2026):** restaurant menu management,
public customer menu/cart/order/status, live owner orders (polling),
table QRs (PNG poster + SVG), staff-by-email orders-only access,
real analytics, Indian Accent demo (labelled sample prices, separate
demo orders/dashboard). Supabase tables auto-apply; production health
PostgresStore/db ok. Tests 76/76. Limits: pay-at-counter only (no
payment gateway), item/logo images are https URLs (no upload storage),
live updates are 6s polling not Supabase Realtime, Clerk dev instance.

**Pushed to GitHub 16 Dec 2026:** https://github.com/Shreyans-704/leadpage-tools (public, MIT).
**Deployed to Vercel 16 Dec 2026:** https://leadpage-tools.vercel.app
(production, deployment `dpl_Fhe194h4C7QCYyj8qod5dvMc9YxY`, READY).
**Database architecture (17 Dec 2026):** normalized Supabase tables added
additively (businesses, qr_codes, enquiries, offers, bookings,
subscriptions, user_permissions, activity_logs, qr_scans, webhook_events;
users spec fields mapped), RLS on with no anon policies, server-API
authorization from verified Clerk subject, Clerk webhook endpoint
(idempotent, 503 until CLERK_WEBHOOK_SECRET set), public booking with
slot uniqueness, QR scan analytics, dashboard/admin real counts.
See docs/DATABASE.md. Tests 71/71. Storage buckets not provisioned
(no upload feature yet; needs service-role key server-side).
**Persistence caveat:** Postgres/Supabase adapter is wired
(`src/postgres-store.js`, auto-schema, RLS server-only, tests 65/65) but
production still runs in-memory (`MemoryStore` via `/api/health`) until
`DATABASE_URL` (Supabase transaction pooler, port 6543) is set in Vercel
env and redeployed. Demo/validation site only until then. See `SCRATCHPAD.md`
for verification evidence, cancelled claims, and open decisions.

## Space sync (16 Dec 2026)
- Frontend rebuilt from the current Space export verbatim (markup, CSS,
  copy, motion scenes, pricing, FAQ, legal, cookie bar, generators),
  split across `/` (home) and `/tools.html` (tools) with route deep-links
  instead of hash routing. Backend, API, security headers, SEO
  meta/sitemap, favicon logo, mobile sticky tool switcher and the
  inlined CSP-safe QR encoder preserved.
- 16 Dec 2026 (later): broader tagline "Everything your customers need.
  One scan away.", concise copy home + tools, handwritten note removed,
  one professional font (Plus Jakarta Sans) site-wide including posters.
- 16 Dec 2026 (later): every QR poster shows the business name biggest,
  headline medium, sub/footer small; per-tool backgrounds (WhatsApp deep
  green, Instagram purple-pink-orange gradient, Google white with blue top
  bar, menu amber, offer orange); downloaded PNG matches including
  gradient, long names auto-shrink.
- 16 Dec 2026 (later): tools trimmed to necessary fields only
  (Instagram WhatsApp/review fields appear only when toggled on; step
  blocks, presets, colour/headline/tagline/note fields and duplicate
  buttons removed; one copy-link + Download poster per tool including
  enquiry); "From first scan to follow-up" is scroll-driven with a
  sticky panel; "Every enquiry. One inbox." sits in a tinted rounded box.
- Screenshots recaptured from the synced codebase and visually verified
  against the Space before pushing (sandbox captures use fallback fonts;
  live site loads the real Google Font).

## User management / Admin / RBAC (17 Dec 2026, deployed)
- Server-side Clerk JWT verification (RS256/JWKS, `src/auth.js`), user records
  keyed by Clerk ID, roles super_admin/admin/pro/free enforced backend
  (`src/users.js`), entitlements with expiry, manual Pro separate from paid,
  suspension blocks APIs, audit log, admin APIs + `/admin.html`, user
  `/dashboard.html` with cloud QR sync + guest claim, user isolation.
- Super admin only via env `SUPER_ADMIN_CLERK_USER_ID`/`SUPER_ADMIN_EMAIL`.
- 17 Dec 2026 (later): dashboards redesigned (SaaS layout, sidebar admin,
  drawer user management, toasts/dialogs, responsive tables). Fixed
  `clerk_not_configured`: issuer/JWKS now derived from the public
  publishable key, so JWT verification needs no env vars and no secret;
  profile/email/auth-method sync via Clerk Frontend API with the user's
  own session token (enables SUPER_ADMIN_EMAIL matching). Secret key is
  only for email change, session revoke and Clerk deletion (clear 503
  without it, never fake success).
- Blockers before production use: `CLERK_SECRET_KEY` in Vercel env for the
  privileged ops above, `DATABASE_URL` in Vercel env (adapter wired
  17 Dec 2026; runtime Memory until set), Clerk production
  instance/domain, Dodo payments.
- Tests: 58/58 including RBAC/IDOR/grant expiry/suspension/audit and a
  real RS256 JWT verified against JWKS with no secret configured.

## Works now (locally, tested: 58/58)
- Home page: clean marketing page, six tool flashcards on first screen
  deep-linking to `/tools.html#<tool>`, video-like motion sections
  (auto-accordion + business panel, enquiry timeline, channel tiles),
  pricing, Questions & answers, legal modal (Terms / Privacy / Refunds /
  Cookies / Contact), cookie consent bar at the bottom, SEO meta + OG +
  canonical, robots.txt, sitemap.xml. Same header/footer on both pages.
- Tools page: all six generators anchor-linked (WhatsApp QR, Google review
  QR, enquiry builder + lead inbox, menu/price QR, Instagram bio link,
  offer booking) + validation tracker. Standalone SEO pages for menu QR,
  bio link, offer booking under `/tools/*.html`.
- REST API: health, page create/list (types enquiry/menu/bio/offer, slug +
  reserved-slug validation, plan page limits starter (API enum `free`) 1 / pro 3), public
  enquiry submit (strict phone rules incl. minus rejection and
  country-code handling, consent required, honeypot, per-IP+page rate
  limit, 10-minute duplicate window, XSS stored inert), owner lead inbox
  with all leads visible (Starter limit is 7-day QR validity, not leads), lead status updates,
  analytics events + summary, reserve/setup intent, Razorpay webhook with
  HMAC verification and payment-id idempotency.
- Security headers on every response (CSP, nosniff, no-referrer, frame
  deny, HSTS, permissions policy), 32KB body cap, owner tokens stored only
  as SHA-256 hashes, timing-safe comparisons, rate limits on all public
  write endpoints, magic-link token never returned by default.
- Optional local persistence: `DATA_FILE=./data/leadpage.json npm start`
  (`FileStore`, atomic writes, `0600`) survives local restarts — verified
  by rebooting the server mid-smoke-test.
- Starter QR 7-day validity backend: `GET /q?t=<token>` validates exact
  7-day window + stable key + per-tool destination allowlist, redirects
  while valid (menu/bio text renders as escaped page), expired page with
  renew CTA after day 7; `GET/POST /q/renew` extends same stable key +7
  days (rate limited, `qr_renewals` in store + schema.sql). Caveat:
  production renewal records are in-memory until Postgres, so renewal may
  not survive serverless restart; token expiry is stateless/enforced.
- Screenshots in `docs/screenshots/` (16 Dec 2026; validity-note UI added
  after capture, recapture pending headless browser availability).

## Stubbed / not real yet
- **Production storage not yet switched on.** Postgres adapter wired
  17 Dec 2026 (`src/postgres-store.js`, `pg` dep, parameterized queries,
  auto-applied schema + RLS, pg-mem validated, tests 65/65). Default
  `MemoryStore` resets on restart; `FileStore` is local only. Set
  Supabase `DATABASE_URL` in Vercel + redeploy, verify `/api/health`
  shows PostgresStore/db ok. No real customer data until then.
- **Magic-link login is a stub.** Tokens generated + hashed, no email sent
  (no provider connected). Owner-token auth is the working path.
- **Manual upgrade endpoint** only behind `ALLOW_MANUAL_UPGRADE=true`
  (dev/validation). Real upgrades happen via Razorpay webhook.
- **No payment collection yet.** Razorpay Payment Link + webhook secret not
  configured; reserve endpoint records intent only. No money taken.
- Generators run client-side; not yet wired to save pages/leads via API.
  Hosted public enquiry pages are not live.
- Legal contact is email only (shreyansjaiswalgskills704@gmail.com, support + grievance officer
  Shreyans Jaiswal); no phone/address published. Canonical/
  OG/sitemap/robots use https://leadpage-tools.vercel.app, OG image
  /og-image.png exists.
- CSP allows `unsafe-inline` (inline JS/CSS); rate limiting is
  per-instance; no captcha, backups, monitoring, or analytics/Search
  Console yet.

## Needs Shreyans's accounts / decisions
- Repo visibility (public/private) + license choice for `leadpage-tools`
- Supabase project → set `DATABASE_URL` (transaction pooler) in Vercel env; adapter already wired
- Razorpay account + KYC → keys, webhook secret, ₹999 founding link (first month of Pro included)
- Custom domain (optional; update canonical/OG/sitemap/robots) + trademark check
- Email provider (Resend/Postmark) → API key + from-address
- Legal details: legal name, address, support email/phone, grievance
  officer, refund windows; GST position; lawyer review before charging
- Real phone QR scan/download/enquiry test

- Synced 16 Dec 2026: "LeadPage versus your current workflow" comparison
  section on main page before Pricing, and visible "free" wording removed
  everywhere (Business tools / Starter plan / Included to start / first
  month of Pro included). Backend API plan enum remains `free`/`pro` for
  compatibility; only visible copy changed. Tests 29/29 at that sync.

## Hold
- **Live on Vercel** (approved and deployed 16 Dec 2026):
  https://leadpage-tools.vercel.app — in-memory storage, so no real
  customer leads until Postgres + env vars + real domain are sorted.
- Validation still pending: 20 offers → 8+ replies, 5+ samples, 3+
  deposits before building beyond this.
- Synced 16 Dec 2026 (evening): three main sections in contained tinted
  rounded boxes matching the inbox box — From first scan (teal,
  scroll-driven inside box), Where your customers already are (blue),
  LeadPage versus (warm). Tests 36/36 at that sync. Screenshots kept from earlier
  16 Dec capture (headless Chrome policy-blocked in sandbox).

- Synced 16 Dec 2026 (night): menu Copy menu link primary + Copy menu
  text secondary; cookie choice persists 180 days (first-party cookie +
  localStorage, reopen via Cookie choices); scroll-margin anchor offsets
  desktop/mobile/switcher; favicon brand SVG + multi-size favicon.ico.
  Tests 44/44 at that sync.
- Synced 16 Dec 2026 (late night): mobile home trimmed — short hero
  subline, proof line "No sign-up to start" only, tool cards logo tile +
  name + Open on phones (descriptions hidden, six fit one screen);
  brand logo tiles for all six tools (WhatsApp green, Google star/G,
  menu amber, Instagram gradient, offer orange, enquiry blue), desktop
  descriptions kept. Tests 45/45.
- Synced 16 Dec 2026 (late night): tools page text trimmed — intro and
  tools-end one line "Starter QR valid 7 days. Pro permanent.";
  mobile eyebrows + per-tool descriptions hidden (<=700px), spacing
  tightened, heading-led. Tests 46/46.
- Synced 17 Dec 2026 (early morning): café table booking inside the menu
  tool — toggle reveals booking times, WhatsApp required while on (QR/link/
  copy pause with a clear message until a valid number), preview booking
  times + Reserve a table button, poster "Reserve a table on WhatsApp",
  generated menu link/page + copied text carry a RESERVE A TABLE section
  with times and a WhatsApp message prefilled for date/time/guests/name;
  toggle off unchanged. Home menu card "Menu by scan. Order or book a
  table.", Pro copy hosted menu with table booking. Tests 48/48.
- Synced 17 Dec 2026: menu table-booking + offer slots use From/Till
  dropdowns (30-min steps, optional sessions/slots as None, Custom time
  reveals a native picker, invalid range pauses QR/link); Instagram tool
  asks only business name + handle and QR/copy link redirect straight to
  instagram.com/<handle> via /q; copy buttons read "Copy link to share";
  every Renew QR button and the backend expired-QR page go to /#pricing
  instead of instant renew. Tests 48/48.
- Synced 17 Dec 2026: bottom
  cookie bar with Accept all / Reject / Only essential, Terms/Refunds naming
  Shreyans Jaiswal as builder/operator with balanced wording, tool divider
  lines with number markers, guest autosave + My QRs (restore/copy/renew/
  delete), real Clerk Google/email-link sign-in (pk_test dev mode), About section with
  problems solved and no location mention; founder section removed, name
  appears only in legal pages and footer. Security: saved local-storage
  records validated (LeadPage /q link + destination allowlist, expiry and
  size caps) before render/copy/restore; tampered-record negative tests
  added. Tests 50/50.

- 18 Dec 2026: payment-gateway readiness (phases 1-7). Dedicated /contact
  page, 4-section footer, checkout modal with billing-country routing
  (India Razorpay INR / international PayPal USD only), central payment
  service with transaction/subscription records, signature + webhook
  verification, dashboard subscription + cancel, admin payments + refund,
  transactional email dedupe, legal processor consistency, APP_BASE_URL
  domain prep. No live payments: keys/merchant approval/email provider
  still owner configuration; checkout returns honest not-configured.
  Founding price Rs999 incl. first month (older scripts quoting
  Rs3,998 are outdated). Tests 112/112 (fake providers,
  not sandbox). Detail: docs/PAYMENT_GATEWAY_READINESS.md.
- 19 Dec 2026: Razorpay Standard Checkout audit against Razorpay's
  integration prompt — existing order/subscription creation, checkout.js
  modal, HMAC signature verify and webhook kept (no duplicate code, no
  SDK dependency; official REST API). Gaps fixed: frontend
  `payment.failed` handler with provider description, explicit
  100-paise minimum guard, missing verify fields (incl. signature) 400,
  provider auth failure 401 vs other provider failure 502, order
  amount/currency echo checked. Live config then reported Razorpay
  configured in test mode (recurring plan not configured); no real or
  sandbox payment run yet. Tests 117/117.
