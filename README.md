# LeadPage Tools

**Everything your customers need. One scan away.**

QR posters and pages for WhatsApp chat, menus, Google reviews, offers,
bookings, enquiries and LinkedIn business cards — all in one place, feeding one paid product: an
enquiry page + lead inbox. Every enquiry lands in one list the business
can follow up, instead of getting lost in chat scroll.

## 🚀 Live demo

**👉 [leadpage-tools.vercel.app](https://leadpage-tools.vercel.app)** — live
on Vercel since 16 Dec 2026, with Clerk sign-in and Supabase Postgres
connected in production (`/api/health` → `PostgresStore`, `db:"ok"`,
verified 17 Dec 2026).

![LeadPage Tools — one platform, seven powerful tools](docs/screenshots/demo-video-70.jpg)

> **Status: live, pre-revenue (20 Dec 2026).** No paying customers or
> revenue are confirmed yet; the product is in validation. Sign-in (Clerk),
> the user dashboard, analytics, the admin dashboard, and Supabase Postgres
> persistence are live. Razorpay (India/INR) and PayPal (international/USD)
> are live with recurring billing configured; a custom domain is not
> connected yet. See
> [Honest status](#honest-status--limitations) and
> [`STATUS.md`](STATUS.md) before quoting anything from this README.

## ✨ Highlights (20 Dec 2026)

- **LinkedIn Business Card QR (tool 07).** Paste a LinkedIn profile/company
  URL, generate the card, edit name/headline/designation/company/location,
  upload a photo (client-side only), and customise with visual template
  thumbnails, colour palettes (plus custom colours), patterns and fonts with
  live preview. Download a portrait PNG or print PDF that matches the
  preview. Generating/downloading saves the card to **My QRs** in the
  dashboard, where Edit restores the saved details/design, and Download /
  Copy link / Delete are available. Public-profile auto-fetch is attempted
  where possible, but LinkedIn often restricts server fetches, so manual
  entry is the honest fallback — details are never fabricated.
- **Dashboard, My QRs and analytics.** Saved QRs appear in the dashboard
  with Edit (restores saved fields/design), Download, Copy link and Delete.
  On mobile the dashboard/analytics navigation is a hamburger slide-out
  drawer (backdrop, close on item/backdrop/Escape, scroll lock) instead of
  a horizontally scrolling tab row. The analytics page
  ([`/analytics.html`](https://leadpage-tools.vercel.app/analytics.html))
  shows real scan trends, per-tool/per-QR breakdowns and the enquiry inbox;
  scan analytics are Pro-only server-side, with no fake numbers.
- **Payments live (configured 19–20 Dec 2026).** Razorpay for India/INR and
  PayPal for international/USD, both live with recurring Pro billing
  configured, routed by billing country. Signed-out checkout opens sign-in
  first and resumes after. No completed real-money customer payment is
  confirmed yet.
- **Smart digital menu & restaurant ordering.** The Menu / Price QR is now
  a real ordering system: owners manage categories/items (price, discount,
  veg/non-veg, bestseller, availability, prep time, reorder), tables and
  staff at [`/restaurant.html`](https://leadpage-tools.vercel.app/restaurant.html);
  customers scan one stable QR to a mobile menu
  (`/menu.html?slug=<restaurant>`, table QRs pre-select the table), search,
  add to cart and order dine-in/pickup/delivery. Prices, tax and totals are
  recomputed on the server from stored items; orders land in the owner
  dashboard live (6-second polling, optional sound + browser
  notifications) with status flow new → accepted → preparing → ready →
  served → completed, and the customer tracks status from their
  confirmation. Waiter staff (by email) see orders only. Analytics are
  computed from real orders. Payment is at the counter — no online payment
  gateway is connected yet, and item images are https URLs (no upload
  storage yet). **Demo:** [Indian Accent demo menu](https://leadpage-tools.vercel.app/menu.html?slug=indian-accent-demo)
  (4.7 stars, 7.9K reviews, tasting menus as supplied) with clearly
  labelled sample prices and a separate demo order dashboard — demo orders
  never mix with real ones and nothing is sent to the real restaurant.

- **Signed-out demo, signed-in tools — kept separate.** A first-time or
  signed-out visitor who clicks **Business tools**, any of the seven tool
  flashcards, "See the enquiry inbox", "See all seven QR tools" or Start now
  lands on the **demo page**, not the real generators. After Clerk
  sign-in the user goes straight to their **dashboard**, and the seven real
  tools open at [`/tools.html`](https://leadpage-tools.vercel.app/tools.html).
  Signed-in users keep a separate **View demo** link that opens the demo
  without signing out; clicking the LeadPage logo keeps the signed-in home.
- **75-second demo video with autoplay + sound.** Clicking Business tools
  (or View demo / a flashcard) opens the demo and starts the video playing
  with sound inside that same click — the user gesture browsers require.
  If a browser blocks sound it falls back to muted playback with a
  "Tap for sound" pill; arriving by a bare `/#demo` link shows the poster
  and Play button instead.
- **Redesigned demo QR stages.** Six ready-made, read-only examples — café,
  salon, kitchen, boutique, gym, clinic — each a big colourful stage in its
  own category gradient with floating orbs, a drifting category motif
  (coffee cup, scissors, cloche, tag, dumbbell, clinic cross), dotted
  texture, and a large gently floating tilted QR poster. No long-link rows;
  locked details sit in a small glass panel, and tapping/scanning the QR
  opens the demo destination. On mobile the big poster comes first.
- **Clerk authentication.** Email, Google and Facebook sign-in (no passwords stored
  here), avatar in the floating bar opens the dashboard directly, fresh
  sign-in redirects to `/dashboard.html`, and user records sync to the
  database on sign-in plus via an idempotent, signature-verified Clerk
  webhook (`user.created/updated/deleted`).
- **Supabase Postgres connected.** Normalized schema (users, businesses,
  qr_codes, enquiries, offers, bookings, subscriptions, user_permissions,
  activity_logs, qr_scans, webhook_events) auto-applies on first request,
  RLS enabled on every table with no public policies — all access goes
  through the server API authorized from the verified Clerk session.
  See [`docs/DATABASE.md`](docs/DATABASE.md).
- **Clean admin overview.** Only four cards — Total Users, Active Users,
  Pro Users, Total QR Codes — plus Recent Activity (latest real audit
  records), Quick Actions, and a Platform Status check from real health
  endpoints. Secondary stats live in their own admin sections; nothing was
  deleted. The Admin button is visible only to the Super Admin account.
- **Security guards.** Signed-out direct visits to `/tools.html` (any hash
  or query) fail closed to the demo with no flash of the tools; changing the
  URL to `/admin.html` or admin APIs exposes no data without the Super
  Admin session (401/403, IDOR-tested); identity always comes from the
  verified Clerk JWT, never from URL/body user ids.

---

## Screenshots

In product-flow order: demo video first, then the main page, the full main
page, the signed-in tools page, then the mobile views. Page screenshots
below predate the 17 Dec demo/auth redesign and are being recaptured; the
video frames are from the current 75-second demo.

### 1. Demo video — tools, one platform

Frames from the autoplay demo video on the signed-out demo page.

![Demo video frame — tool cards](docs/screenshots/demo-video-12.jpg)

![Demo video frame — LeadPage Tools brand reveal](docs/screenshots/demo-video-70.jpg)

### 2. Main page — hero and business-tool flashcards

The clean main website. Tool flashcards sit right under the headline (screenshots predate the seventh, LinkedIn, card).
Signed-out, tapping a card opens that tool's demo stage; signed-in, it
opens the real tool.

![LeadPage Tools main page — hero and business-tool flashcards](docs/screenshots/home.png)

### 3. Full main page — motion and comparison sections

The complete main page: flashcards, then the animated product story
(steps accordion with live visual panel, three-enquiries timeline, channels
flowing into LeadPage), pricing, and Questions & answers.

![LeadPage Tools full main page — flashcards, motion and comparison sections, pricing and questions](docs/screenshots/home-full.png)

### 4. Business tools page — all seven generators (signed-in)

Where signed-in users land: WhatsApp QR, Google review QR, menu/price QR,
Instagram bio link, offer booking, enquiry page + lead inbox, and the LinkedIn business card.

![LeadPage Tools business tools page — all seven generators](docs/screenshots/tools.png)

### 5. Mobile main page — compact tool cards

On phones the hero and the compact tool cards fit about one screen;
tapping a card opens that tool's demo (signed-out) or the real tool (signed-in).

![LeadPage Tools mobile main page — hero and compact tool cards](docs/screenshots/home-mobile.png)

### 6. Mobile tools page — sticky switcher, one tool at a time

On phones the tool nav becomes a sticky switcher pinned under the header
(WhatsApp / Reviews / Menu / Bio link / Offer / Inbox); only the selected
tool shows, so switching tools never means scrolling past the others.
Desktop keeps every tool on the page.

![LeadPage Tools mobile tools page — sticky switcher with Menu tool open](docs/screenshots/tools-mobile.png)

---

## What it is

LeadPage Tools is a starter-to-paid micro-SaaS for cafés, salons, clinics,
coaching institutes, and other local businesses — India first, with global
pricing ready.

1. **Generators get discovered** — businesses search for a WhatsApp QR
   or Google review QR, use the tool with unlimited uses, and share the
   poster/page publicly. Every shared output advertises the product.
2. **The paid core captures the value** — an enquiry page with menu/prices,
   offer, WhatsApp button, and a lead inbox with status and one-tap WhatsApp
   follow-up.
3. **The paywall hits after proof, not before** — generators are never
   metered. Starter QR codes stay valid 7 days, then the owner revisits
   LeadPage to renew the same printed poster; Pro QR codes stay permanent.

## The seven business tools

All seven live on `/tools.html`, anchor-linked from flashcards on the home
page. Saved QRs land in the dashboard My QRs list for edit/download/delete.

| # | Tool | What it does | Route |
|---|---|---|---|
| 1 | WhatsApp link + QR | Validated `wa.me` link + downloadable QR poster with a pre-filled message | `/tools.html#whatsapp` |
| 2 | Google review QR poster | QR poster that lands customers straight on the review page (Google https links only) | `/tools.html#review` |
| 3 | Enquiry page + lead inbox | Menu, prices, today's offer and a form; every enquiry in one list | `/tools.html#builder` |
| 4 | Menu / price-list QR | Menu page + QR poster, tap-to-order items, optional café table booking on WhatsApp | `/tools.html#menu` |
| 5 | Instagram bio link | Business name + handle only; QR/copy link go straight to the Instagram profile | `/tools.html#bio` |
| 6 | Offer / booking page | Offer with price, savings, slots and validity; claim on WhatsApp | `/tools.html#offer` |
| 7 | LinkedIn business card QR | Profile/company URL, editable details + photo, visual designs/palettes/patterns/fonts, live preview, PNG + print PDF; saves to My QRs, Edit restores | `/tools.html#linkedin` |

Standalone SEO pages also exist for menu QR, bio link, and offer booking
under `/tools/*.html`. See screenshot 4 above for the tools page.

## Pricing and paywall

| Plan | Price | Includes |
|---|---|---|
| Starter | ₹0 | All generators, unlimited uses · each QR valid 7 days per QR (not a quota), then locked until Pro · “Made with LeadPage Tools” branding on posters/downloads |
| Pro (India) | ₹499/month | QR permanent while Pro is active · lead inbox + status · scan analytics · smart menu · no branding |
| Pro (global) | $19/month | Same as Pro India |
| Done-for-you setup | ₹1,500 / $149 one-time | Page, menu, offers, posters + training |
| Founding setup | ₹999 / $99, first month of Pro included | Done-for-you setup, capped at 5 paid founding customers |

7-day validity is enforced **server-side**: every Starter QR and copied link
points at `GET /q?t=<token>` (destination + issued/expiry + stable key of
tool+destination). The backend validates the exact 7-day window, recomputes
the stable key, allowlists the destination per tool, redirects while valid,
shows an expired page after day 7, and `POST /q/renew?t=<token>` extends the
same stable key another 7 days so the already-printed poster works again.
Renewal records persist in Supabase Postgres in production, so renewing
keeps the same printed poster working across restarts. Token expiry itself
is stateless and always enforced server-side.

> **Payments are live and recurring-configured (19–20 Dec 2026):**
> Razorpay for India/INR and PayPal for international/USD ($19/month Pro
> plan), routed by billing country. Cancellation returns the account to
> Starter immediately (no “Pro (cancelled)” state). No completed
> real-money customer payment is confirmed yet, and the Razorpay webhook
> secret/events are still unconfigured (see limitations).

## Features

- **Clean marketing home page** — LeadPage logo first in the floating bar,
  seven tool flashcards on the first screen, scroll-driven motion and
  comparison sections, pricing, Questions & answers, About, dark/light
  theme toggle, `prefers-reduced-motion` safe.
- **Signed-out demo page** — autoplay-with-sound 75-second video plus six
  big redesigned read-only QR stages (category gradients, floating motifs,
  large tilted posters); every signed-out tool entry point routes here.
- **Separate signed-in tools page** — all seven generators with jump-to-tool
  chips, same header/footer and design language; auth-guarded so signed-out
  direct URL visits fail closed to the demo with no tools flash.
- **User dashboard** — My QRs with previews/status and Edit (restores saved
  details/design) / Download / Copy link / Delete, business profile,
  plan/entitlements, tool shortcuts, real counts from the database; mobile
  hamburger slide-out navigation drawer.
- **Analytics page** — `/analytics.html`: real scan trend (IST), funnel,
  per-tool and per-QR breakdowns, insights from real data, enquiry inbox
  with WhatsApp reply / Mark contacted. Scan analytics Pro-only server-side.
- **Admin dashboard** — clean 4-card overview, recent activity, quick
  actions, platform status, user/role/permission/subscription management
  with audit logs; visible only to the Super Admin account.
- **Strict input validation** — minus-sign phone numbers rejected, missing
  country code handled (10-digit Indian mobile → `+91`, non-Indian without
  code rejected with guidance), Devanagari/full-width digits normalised,
  negative prices and >90% discounts rejected, duplicate services/links/
  leads blocked, bio links clean-https-only (no `javascript:`, credentials,
  or custom ports).
- **Lead inbox API** — owner-token auth (token shown once, only its SHA-256
  hash stored), lead status (`new/contacted/converted/lost`), analytics
  events + summary, reserve/setup intent with terms gate.
- **Spam controls** — honeypot fields, per-IP rate limits on public write
  endpoints, 10-minute duplicate-enquiry window, consent required.
- **Legal + cookie layer** — Terms, Privacy (DPDP), Cancellation & Refunds,
  Cookie Notice, and Contact in a legal modal naming Shreyans Jaiswal as
  builder/operator; cookie consent bar fixed at the bottom with Accept all /
  Reject / Only essential. Support/grievance contact is email-only (see Security).
- **Clerk sign-in + saved QRs** — email, Google and Facebook; fresh sign-in
  lands on the dashboard; avatar opens the dashboard directly. Tool inputs
  autosave on-device and saved QRs sync to Supabase under the account for
  cross-device access. Saved records are validated against a
  link/destination allowlist before render, copy or restore, so a tampered
  record cannot become a malicious copied link or open redirect. Clerk is
  still on a development (pk_test) instance; production instance + custom
  domain are pending before real customers.

## Architecture

Dependency-light Node.js (≥20). No framework, no build step, one runtime
dependency (`pg`) — `node server.js` runs the whole thing.

```
leadpage-tools/
├── server.js              entry point (PORT, DATABASE_URL / DATA_FILE selection)
├── src/
│   ├── app.js             HTTP server: static pages + REST API + security headers
│   ├── auth.js            Clerk JWT verification (JWKS) + profile sync
│   ├── users.js           users, RBAC, entitlements, audit, cloud QR sync
│   ├── validate.js        phone / slug / text / email validation (strict, reject-first)
│   ├── postgres-store.js  Supabase Postgres adapter (parameterized queries)
│   ├── payments.js        Razorpay (India) + PayPal (international) checkout/webhooks
│   ├── analytics.js       scan analytics + inbox queries
│   ├── support.js         Contact Us validation + Resend/SMTP email delivery
│   └── store.js           storage interface: MemoryStore + optional FileStore,
│                          owner-token auth, rate limiter
├── public/
│   ├── index.html         home + signed-out demo page (video, QR stages)
│   ├── tools.html         all seven business tools (signed-in, auth-guarded)
│   ├── dashboard.html     user dashboard (My QRs, mobile drawer nav)
│   ├── analytics.html     scan analytics + enquiry inbox
│   ├── admin.html         admin dashboard (Super Admin only)
│   ├── privacy.html / terms.html   standalone legal pages
│   ├── leadpage-demo.mp4  75-second demo video (+ poster)
│   ├── tools/             standalone SEO pages (menu-qr, bio-link, offer-booking)
│   ├── robots.txt
│   └── sitemap.xml
├── db/schema.sql          Postgres schema (auto-applies; RLS, no public policies)
├── docs/DATABASE.md       tables, relationships, RLS, webhooks, backups
├── docs/screenshots/      UI screenshots + demo video frames
├── test/                  node:test suites (api, users, postgres, supabase-arch, abuse, restaurant, contact)
├── STATUS.md              honest works / stubbed / blocked breakdown
├── SCRATCHPAD.md          review scratchpad and decision log
└── vercel.json            Vercel config (live: leadpage-tools.vercel.app)
```

### Storage — read this before trusting "saved"

| Mode | How | Survives restart? | Use |
|---|---|---|---|
| `MemoryStore` (default) | In-process maps/arrays | **No — data resets** | Dev, tests, demos |
| `FileStore` (opt-in) | Set `DATA_FILE=./data/leadpage.json` | Yes, on one long-lived process with a real disk | Local persistence only |
| Postgres / Supabase | Set `DATABASE_URL` (adapter: `src/postgres-store.js`, schema auto-applies) | Yes | **Production — connected 17 Dec 2026** |

`FileStore` writes atomically (temp file + rename, `0600` permissions) and
fails closed on a corrupt file instead of wiping it. It is **not**
production-safe on Vercel/serverless, where the filesystem is ephemeral and
instances don't share state.

### Supabase setup (production persistence)

1. Create a project at supabase.com (free tier is fine to start).
2. Supabase Dashboard → **Connect** → copy the **Transaction pooler**
   connection string (host `*.pooler.supabase.com`, port `6543`) and fill in
   your database password.
3. Vercel → leadpage-tools → Settings → Environment Variables: add
   `DATABASE_URL` with that string (Production + Preview). Never commit it
   or send it in chat.
4. Redeploy. The app creates all tables itself on first request
   (`db/schema.sql`, RLS enabled with no public policies — server-only),
   and `/api/health` then reports `"storage":"PostgresStore","db":"ok"`.
5. Done for production on 17 Dec 2026: `/api/health` reports
   `PostgresStore` / `db:"ok"`. If `DATABASE_URL` is ever unset, the app
   falls back to `MemoryStore` and data resets on restart.

## Quick start

```bash
git clone https://github.com/Shreyans-704/leadpage-tools.git
cd leadpage-tools
cp .env.example .env     # fill values; never commit .env
npm test                 # node:test suite (one runtime dep: pg)
npm start                # http://localhost:3000
```

Optional local persistence across restarts:

```bash
DATA_FILE=./data/leadpage.json npm start
```

## Environment variables

See [`.env.example`](.env.example). Summary:

| Variable | Purpose | Needed when |
|---|---|---|
| `PORT` | HTTP port (default 3000) | Always (optional) |
| `DATA_FILE` | Local JSON persistence path | Local only, optional |
| `DATABASE_URL` | Supabase Postgres pooler connection string | Production persistence (set) |
| `SUPER_ADMIN_EMAIL` / `SUPER_ADMIN_CLERK_USER_ID` | Super Admin designation | Admin access |
| `CLERK_SECRET_KEY` | Clerk backend ops (email change, session revoke, deletion) | Admin user ops |
| `CLERK_WEBHOOK_SECRET` | Clerk webhook signature verification | User sync webhook |
| `RAZORPAY_WEBHOOK_SECRET` | Webhook HMAC secret | **Still unconfigured** — set with webhook events |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` | Razorpay live API keys | India billing (configured) |
| `PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET` / `PAYPAL_MODE=live` / `PAYPAL_WEBHOOK_ID` / `PAYPAL_PRO_PLAN_ID` | PayPal live app, webhook and $19/month Pro plan | International billing (configured) |
| `RESEND_API_KEY` + `SUPPORT_FROM_EMAIL` (`EMAIL_FROM` fallback) | Support email via Resend | Before support email sends |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` (+ `SUPPORT_FROM_EMAIL` or `SMTP_FROM_EMAIL`) | Support email via SMTP instead of Resend | Alternative to Resend |
| `SUPPORT_TO_EMAIL` | Support notification inbox (default shreyansjaiswalgskills704@gmail.com) | Optional override |
| `APP_BASE_URL` | Public base URL (real domain) | Launch |
| `ALLOW_MANUAL_UPGRADE` | Dev-only manual plan upgrade | Keep `false` in production |
| `ALLOW_DEV_MAGIC_TOKEN` | Local magic-link debugging | Keep `false` everywhere else |

## API

Owner auth: `Authorization: Bearer <owner-token>` (or `x-owner-token`).
Only the SHA-256 hash of the token is stored; comparisons are timing-safe.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/api/health` | – | Health + active storage type |
| POST | `/api/pages` | optional token | Create page (types: enquiry/menu/bio/offer); owner token returned once |
| GET | `/api/pages` | owner token | List own pages |
| GET | `/api/pages/:slug` | – | Public page view |
| POST | `/api/pages/:slug/enquiries` | – | Public enquiry (honeypot, rate limit, duplicate window, consent required) |
| GET | `/api/pages/:slug/leads` | owner token | Lead inbox; starter plan masks leads beyond 10 server-side |
| PATCH | `/api/pages/:slug/leads/:id` | owner token | Status: new / contacted / converted / lost |
| GET | `/api/pages/:slug/analytics` | owner token | Lead + event summary |
| POST | `/api/pages/:slug/upgrade` | owner token | Manual stub, only if `ALLOW_MANUAL_UPGRADE=true` |
| POST | `/api/events` | – | Allowlisted analytics events |
| POST | `/api/reserve` | – | Founding setup / Pro intent (terms agreement required) |
| POST | `/api/contact` | – | Contact Us / support message: validated, honeypot, 5/10min/IP rate limit, idempotency key + duplicate window; stored first, then email attempted |
| GET | `/api/admin/support` | admin JWT | Support inbox, newest first (`status`/`emailStatus`/`category`/`q` filters) |
| PATCH | `/api/admin/support/:id` | admin JWT | Set status: new / read / replied / closed |
| POST | `/api/admin/support/:id/retry-email` | admin JWT | Retry email delivery when not yet sent |
| POST | `/api/auth/magic-link` | – | Stub; no email sent until provider configured |
| GET | `/q?t=<token>` | – | Starter QR redirect: valid → destination (menu renders as page, bio redirects to Instagram), expired → renew page linking to /#pricing, invalid → 400 |
| GET/POST | `/q/renew?t=<token>` | – | Extend same stable QR key +7 days, rate limited |
| POST | `/api/webhooks/razorpay` | HMAC signature | Payment/subscription events → plan update, idempotent (secret/events still unconfigured) |
| POST | `/api/webhooks/paypal` | PayPal signature verification | Capture/subscription events → plan update, idempotent |
| GET | `/api/linkedin/profile?url=` | Clerk JWT | Best-effort public LinkedIn profile fetch (allowlisted, rate-limited); often `restricted`, manual fallback |
| GET | `/api/me` + `/api/me/dashboard` | Clerk JWT | Own profile, plan, counts, businesses/enquiries/offers/bookings |
| GET/POST | `/api/me/qrs` | Clerk JWT | Cloud saved-QR sync (owner-isolated) |
| POST | `/api/bookings` | – | Public booking (consent, honeypot, rate limit, slot uniqueness) |
| GET/POST/PATCH | `/api/admin/*` | Super Admin / admin JWT | Overview, users, roles, grants, subscriptions, audit (401 anon / 403 non-admin) |
| POST | `/api/webhooks/clerk` | Svix signature | user.created/updated/deleted sync, idempotent |

## Testing

```bash
npm test
```

Tests (`node:test`) covering: phone edge cases (minus
sign, missing country code, Devanagari digits), slug rules, page creation
and plan limits, enquiry honeypot/duplicate/consent, XSS payloads stored
inert, no lead cap, QR 7-day redirect/expired/renew/tamper/unsafe-destination, lead status, analytics,
reserve terms gate, Razorpay webhook bad/good signature + idempotency,
rate limiting, static pages/robots/sitemap/traversal, page types, menu/bio/
offer validation, flashcard deep-links and motion-section markup, mobile compact-card/
sticky-switcher markup and favicon links,
magic-link token non-leakage, `FileStore` persistence across restart, and
Contact Us/support: field validation + header-injection rejection,
honeypot, rate limit, stored-with-`not_configured` honesty, fake-provider
and Resend/SMTP delivery shape, failure + admin retry, idempotency,
admin-only inbox/status, schema CHECKs/RLS. Suite: 128/128 passing
(verified 20 Dec 2026).

## Security

Built in:

- Security headers on every response: CSP, `nosniff`, `no-referrer`,
  frame-deny, HSTS, permissions policy; stricter CSP for API JSON.
- 32 KB request body cap; invalid JSON rejected.
- Owner tokens: 192-bit random, shown once, SHA-256 hash stored,
  timing-safe comparison.
- Razorpay webhook: HMAC-SHA256 over the raw body, timing-safe compare,
  server-side amount (paise allowlist) + currency + status verification,
  payment/link/subscription id idempotency, returns `503` when no secret
  is configured. Client-supplied plan/role fields are ignored; plan changes
  only via verified webhook or the disabled-by-default manual gate.
- API authorization: owner-token required for leads/analytics/status/upgrade;
  another owner's token gets `401` (IDOR-tested). JSON content-type enforced
  on API writes (`415` otherwise); static path traversal blocked.
- Admin dashboard is backend-RBAC gated: identity only from the verified
  Clerk JWT subject, URL/body user ids never trusted, admin APIs return
  401 signed-out / 403 non-admin with no data or existence leak, stored
  Super Admin role revalidated against the env designation on sign-in, and
  the Admin button renders only for the Super Admin account. The tools page
  fails closed to the demo for signed-out direct URL visits. No OTP, AI
  feature, coupons, orders, or file uploads exist yet; negative/huge prices
  and negative/fractional quantities are rejected server-side.
- Rate limits on enquiries (per IP+page), page creation, events, reserve,
  and magic-link requests; honeypots; duplicate window.
- XSS: user text stored as data and served as JSON; frontend rendering
  escapes HTML (`esc()`) or uses `textContent`; external links use
  `rel="noopener noreferrer"`.
- Manual plan upgrade is disabled unless explicitly enabled by env flag.
- Magic-link stub never returns its token unless both
  `NODE_ENV=development` and `ALLOW_DEV_MAGIC_TOKEN=true` are set.
- `.env`, `data/`, logs, and `.vercel/` are gitignored; no secrets in repo.

Known residual risks (honest list):

- CSP still allows `'unsafe-inline'` scripts/styles because the pages use
  inline JS/CSS. Moving to external files + nonces/hashes is future work.
- Rate limiting is in-process and per-instance; a shared limiter (or
  platform/WAF rules) is still future work.
- The tools-page guard is client-side on a static page: the HTML is
  delivered but never rendered visible/usable without a Clerk session, and
  all data APIs are backend-gated. True server-side page protection would
  need authenticated routing/middleware.
- No captcha yet; honeypot + rate limit + duplicate checks are the current
  spam layer for live leads.
- Legal pages name Shreyans Jaiswal as builder/operator and grievance
  officer, with support/grievance contact by email only
  (shreyansjaiswalgskills704@gmail.com); no phone number or postal address is published. Lawyer
  review still needed before charging.
- Canonical/OG/sitemap/robots use https://leadpage-tools.vercel.app;
  OG image at /og-image.png (1200x630). Update if a custom domain lands.

## Honest status / limitations

**Works now (live, tested):** home + signed-out demo (autoplay video,
redesigned QR stages), signed-in tools page with auth guard, seven
generators (incl. LinkedIn business card with designs/customisation,
PNG/PDF, save-to-My-QRs and Edit restore), Clerk email/Google/Facebook
sign-in → dashboard with My QRs edit/download/delete and mobile drawer
navigation, analytics page, admin dashboard, Supabase Postgres
persistence, REST API, validation, Razorpay + PayPal live/recurring
checkout configuration. Search Console ownership verified 19 Dec 2026
(sitemap submitted successfully).

**Stubbed / not real yet:**

- Pre-revenue: no paying customers and no completed real-money customer
  payment are confirmed yet, despite live payment configuration.
- Clerk still runs on a development instance, so Google sign-in can show
  an `accounts.dev` host; production instance, custom domain and the Clerk
  webhook secret (`CLERK_WEBHOOK_SECRET`) are pending setup. Google
  branding re-verification was still showing the previous ownership issue
  on retry (20 Dec 2026).
- Razorpay webhook secret/events are still unconfigured. Purchase,
  cancellation and contact emails are built and recorded honestly as
  `not_configured`, but are **not sent** until Resend/SMTP is configured.
- Support email delivery is not configured in production yet: the
  contact form stores every submission and the admin Support inbox
  lists them, but email sends only once Resend (`RESEND_API_KEY` +
  `SUPPORT_FROM_EMAIL`) or SMTP (`SMTP_*`) env vars are set in Vercel.
  Until then each message honestly shows `email_status=not_configured`
  and can be retried from the inbox after configuration.
- Storage buckets (logos/menu/offer images) not provisioned — no upload
  feature yet; image fields are URLs.
- Enquiry-page claim UI is missing: enquiry-page leads reach the account
  inbox only after a claim via `POST /api/me/pages/claim`, which has no
  user-facing claim flow yet.
- LinkedIn profile auto-fetch is best-effort: LinkedIn often restricts
  server fetches (login wall / blocked), so name/headline/photo may need
  manual entry. The QR itself is still generated from the validated URL.
- No custom domain yet (live on leadpage-tools.vercel.app); no error
  monitoring. Facebook OAuth completion still needs an end-to-end tap
  through a real Facebook account to confirm.

**Validation gate before building further:** 20 qualified offers → 8+
replies, 5+ sample acceptances, 3+ deposits. Below 3 deposits after 20
offers + 5 demos, kill/pivot instead of adding features.

## Roadmap

1. ~~Push to GitHub~~ — done 16 Dec 2026: https://github.com/Shreyans-704/leadpage-tools (public, MIT).
   ~~Deploy to Vercel~~ — done 16 Dec 2026: https://leadpage-tools.vercel.app (Supabase Postgres connected 17 Dec 2026).
2. Validation sprint with local businesses; collect founding deposits.
3. ~~Supabase Postgres + Clerk + dashboards~~ — done 17 Dec 2026.
   Next: Clerk production instance + custom domain (removes accounts.dev), webhook secrets.
4. Wire generators/pages to Clerk-owned accounts (dashboard enquiries,
   hosted enquiry pages, lead alerts).
5. ~~Configure Razorpay + PayPal~~ — live/recurring configured 19–20 Dec 2026. Next: Razorpay webhook secret/events, Clerk webhook secret, Resend email so purchase/cancel/contact emails actually send.
6. Custom domains, multi-location, team roles — only after paying users ask.

## Payments

Razorpay for billing in India (INR), PayPal for international billing (USD), routed by billing-country selection. Both are live with recurring Pro billing configured (19–20 Dec 2026): Pro ₹499/month India / $19/month global, setup ₹1,500 / $149, founding ₹999 / $99 with first month of Pro included. Starter QRs are valid 7 days per QR with LeadPage branding; Pro QRs are permanent while Pro is active with no branding. No completed real-money customer payment is confirmed yet, and the Razorpay webhook secret/events remain unconfigured. Full checklist: [docs/PAYMENT_GATEWAY_READINESS.md](docs/PAYMENT_GATEWAY_READINESS.md). Contact: [/about#contact](https://leadpage-tools.vercel.app/about#contact).

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 Shreyans Jaiswal.

## Author

Built by [Shreyans Jaiswal](https://github.com/Shreyans-704).

---

*Demo video frames extracted 17 December 2026 from
`public/leadpage-demo.mp4`. Page screenshots captured 16 December 2026
(network-isolated sandbox, so Google Fonts fell back in the captures; the
live site loads Plus Jakarta Sans) and predate the 17 Dec demo/auth
redesign — recapture pending. Full-page capture:
[`docs/screenshots/home-full.png`](docs/screenshots/home-full.png).*
