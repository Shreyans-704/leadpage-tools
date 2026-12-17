# LeadPage Tools

**Everything your customers need. One scan away.**

QR posters and pages for WhatsApp chat, menus, Google reviews, offers,
bookings and enquiries — all in one place, feeding one paid product: an
enquiry page + lead inbox. Every enquiry lands in one list the business
can follow up, instead of getting lost in chat scroll.

## 🚀 Live demo

**👉 [leadpage-tools.vercel.app](https://leadpage-tools.vercel.app)** — live
on Vercel since 16 Dec 2026. Business tools: [leadpage-tools.vercel.app/tools.html](https://leadpage-tools.vercel.app/tools.html)

![LeadPage Tools home page — hero and business-tool flashcards](docs/screenshots/home.png)

> **Status: live demo, pre-revenue.** Deployed to Vercel on 16 Dec 2026 at
> [leadpage-tools.vercel.app](https://leadpage-tools.vercel.app) for
> validation. There are no paying customers and no revenue yet. Backend
> storage on Vercel is **in-memory** (no production database wired), so API
> data does not persist across serverless instances/restarts — do not store
> real customer leads yet. Payments, email, custom domain, and legal details
> are not connected. See [Honest status](#honest-status--limitations)
> and [`STATUS.md`](STATUS.md) before quoting anything from this README.

---

## Screenshots

In product-flow order: main page first, then the full main page, then the
business tools page the flashcards open, then the mobile views.

### 1. Main page — hero and business-tool flashcards

The clean main website. Six flashcards sit right under the headline; tapping
any card opens that exact tool on the tools page.

![LeadPage Tools main page — hero and six business-tool flashcards](docs/screenshots/home.png)

### 2. Full main page — motion and comparison sections

The complete main page: flashcards, then the animated product story
(steps accordion with live visual panel, three-enquiries timeline, channels
flowing into LeadPage), pricing, and Questions & answers.

![LeadPage Tools full main page — flashcards, motion and comparison sections, pricing and questions](docs/screenshots/home-full.png)

### 3. Business tools page — all six generators

Where every flashcard lands: WhatsApp QR, Google review QR, menu/price QR,
Instagram bio link, offer booking, and the enquiry page + lead inbox.

![LeadPage Tools business tools page — all six generators](docs/screenshots/tools.png)

### 4. Mobile main page — compact tool cards

On phones the hero and all six compact tool cards fit about one screen;
tapping a card opens that exact tool.

![LeadPage Tools mobile main page — hero and six compact tool cards](docs/screenshots/home-mobile.png)

### 5. Mobile tools page — sticky switcher, one tool at a time

On phones the tool nav becomes a sticky switcher pinned under the header
(WhatsApp / Reviews / Menu / Bio link / Offer / Inbox); only the selected
tool shows, so switching tools never means scrolling past the other five.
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

## The six business tools

All six live on `/tools.html`, anchor-linked from flashcards on the home
page. Each one ends at the same place: the enquiry page + lead inbox.

| # | Tool | What it does | Route |
|---|---|---|---|
| 1 | WhatsApp link + QR | Validated `wa.me` link + downloadable QR poster with a pre-filled message | `/tools.html#whatsapp` |
| 2 | Google review QR poster | QR poster that lands customers straight on the review page (Google https links only) | `/tools.html#review` |
| 3 | Enquiry page + lead inbox | Menu, prices, today's offer and a form; every enquiry in one list | `/tools.html#builder` |
| 4 | Menu / price-list QR | Menu page + QR poster, tap-to-order items, optional café table booking on WhatsApp | `/tools.html#menu` |
| 5 | Instagram bio link | Business name + handle only; QR/copy link go straight to the Instagram profile | `/tools.html#bio` |
| 6 | Offer / booking page | Offer with price, savings, slots and validity; claim on WhatsApp | `/tools.html#offer` |

Standalone SEO pages also exist for menu QR, bio link, and offer booking
under `/tools/*.html`. See screenshot 3 above for the tools page.

## Pricing and paywall

| Plan | Price | Includes |
|---|---|---|
| Starter | ₹0 | All generators, unlimited uses · QR valid 7 days, renewable with same poster · 1 enquiry page · LeadPage branding |
| Pro (India) | ₹999/month | Permanent QR codes · lead inbox + status · WhatsApp follow-up queue · analytics · no branding · 3 pages |
| Pro (global) | $19/month | Same as Pro India |
| Founding setup | ₹2,999 + ₹999 first month = **₹3,998** | Done-for-you setup for the first founding businesses |

7-day validity is enforced **server-side**: every Starter QR and copied link
points at `GET /q?t=<token>` (destination + issued/expiry + stable key of
tool+destination). The backend validates the exact 7-day window, recomputes
the stable key, allowlists the destination per tool, redirects while valid,
shows an expired page after day 7, and `POST /q/renew?t=<token>` extends the
same stable key another 7 days so the already-printed poster works again.
Honest caveat: renewal records live in the store — in production that is
in-memory until Postgres is wired, so a renewal may not survive a serverless
restart yet. Token expiry itself is stateless and always enforced.

> Payments are **not connected yet**. Planned route: Razorpay Payment Link
> for the ₹3,998 founding offer first, then Razorpay Subscriptions (UPI
> AutoPay + cards) after validation deposits. The Razorpay webhook handler
> (HMAC verification + idempotency) is built and tested; keys/KYC are not
> configured.

## Features

- **Clean marketing home page** — serif/italic editorial hero, six tool
  flashcards on the first screen deep-linking to each tool, video-like
  motion and comparison sections (auto-advancing steps accordion synced to a visual panel,
  enquiry timeline, channel tiles converging into the LeadPage mark),
  pricing, and Questions & answers. CSS/JS/SVG only, no video files,
  `prefers-reduced-motion` safe.
- **Separate tools page** — all six generators with jump-to-tool chips,
  same header/footer and design language as the home page.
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
  Reject / Only essential. Contact address/email/phone are still placeholders.
- **Guest autosave + My QRs** — tool inputs and created QRs autosave to
  browser local storage on the device (no sign-up, nothing sent to the
  server); My QRs lists them with restore/copy/renew/delete. Saved records
  are validated against a link/destination allowlist before render, copy or
  restore, so a tampered local-storage record cannot become a malicious
  copied link or open redirect. Sign-in is real Clerk (Google + email link) with a pk_test
  development publishable key; production instance/domain still to set up.
  Guest QRs stay on-device and show under the account on that device;
  cross-device sync needs the backend database.

## Architecture

Dependency-light Node.js (≥20). No framework, no build step, **zero npm
install** — `node server.js` runs the whole thing.

```
leadpage-tools/
├── server.js              entry point (PORT, optional DATA_FILE)
├── src/
│   ├── app.js             HTTP server: static pages + REST API + security headers
│   ├── validate.js        phone / slug / text / email validation (strict, reject-first)
│   └── store.js           storage interface: MemoryStore + optional FileStore,
│                          owner-token auth, rate limiter
├── public/
│   ├── index.html         home page: hero, flashcards, motion and comparison sections, pricing, FAQ
│   ├── tools.html         all six business tools, anchor-linked
│   ├── tools/             standalone SEO pages (menu-qr, bio-link, offer-booking)
│   ├── robots.txt
│   └── sitemap.xml        (placeholder domain — replace before launch)
├── db/schema.sql          Postgres schema for production persistence
├── docs/screenshots/      current UI screenshots (captured locally, 16 Dec 2026)
├── test/                  node:test suites (api, users, postgres)
├── STATUS.md              honest works / stubbed / blocked breakdown
├── SCRATCHPAD.md          review scratchpad and decision log
└── vercel.json            Vercel config (live: leadpage-tools.vercel.app)
```

### Storage — read this before trusting "saved"

| Mode | How | Survives restart? | Use |
|---|---|---|---|
| `MemoryStore` (default) | In-process maps/arrays | **No — data resets** | Dev, tests, demos |
| `FileStore` (opt-in) | Set `DATA_FILE=./data/leadpage.json` | Yes, on one long-lived process with a real disk | Local persistence only |
| Postgres / Supabase | Set `DATABASE_URL` (adapter: `src/postgres-store.js`, schema auto-applies) | Yes | **Required for production** |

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
5. Until `DATABASE_URL` is set, production stays on `MemoryStore` and data
   resets on restart — no real customer data until step 4 is verified.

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
| `DATABASE_URL` | Supabase Postgres pooler connection string | Production persistence |
| `RAZORPAY_WEBHOOK_SECRET` | Webhook HMAC secret | Before taking payments |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` | Razorpay API keys | Before taking payments |
| `RAZORPAY_FOUNDING_PAYMENT_LINK` | ₹3,998 founding Payment Link | Validation deposits |
| `EMAIL_PROVIDER_API_KEY` / `EMAIL_FROM` | Magic links + lead alerts | Before real accounts |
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
| POST | `/api/auth/magic-link` | – | Stub; no email sent until provider configured |
| GET | `/q?t=<token>` | – | Starter QR redirect: valid → destination (menu renders as page, bio redirects to Instagram), expired → renew page linking to /#pricing, invalid → 400 |
| GET/POST | `/q/renew?t=<token>` | – | Extend same stable QR key +7 days, rate limited |
| POST | `/api/webhooks/razorpay` | HMAC signature | Payment captured → page upgraded to Pro, idempotent by payment id |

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
magic-link token non-leakage, and `FileStore` persistence across restart.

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
- No admin dashboard, OTP, AI feature, coupons, orders, or file uploads exist,
  so those checklist areas are not applicable yet; negative/huge prices and
  negative/fractional quantities are rejected server-side.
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
- Rate limiting is in-process and per-instance; production needs a shared
  limiter (or platform/WAF rules) once Postgres lands.
- No captcha yet; honeypot + rate limit + duplicate checks are the current
  spam layer for live leads.
- Legal pages name Shreyans Jaiswal as builder/operator and grievance
  officer, with support/grievance contact by email only
  (shreyansjaiswalgskills704@gmail.com); no phone number or postal address is published. Lawyer
  review still needed before charging.
- Canonical/OG/sitemap/robots use https://leadpage-tools.vercel.app;
  OG image at /og-image.png (1200x630). Update if a custom domain lands.

## Honest status / limitations

**Works now (locally, tested):** home + tools pages, six generators,
flashcard routing, motion and comparison sections, REST API, validation, cap enforcement,
webhook verification, optional local file persistence.

**Stubbed / not real yet:**

- Production persistence — Postgres schema ready, adapter not wired.
  Default storage resets on restart.
- Payments — no Razorpay account/KYC/keys/Payment Link configured; reserve
  endpoint records intent only. No money has been taken.
- Email — magic-link login generates hashed tokens but sends nothing;
  owner-token auth is the working path.
- Generators run client-side and are not yet wired to save pages/leads
  through the API; hosted public enquiry pages are not live.
- No custom domain yet (live on leadpage-tools.vercel.app), no analytics/Search Console, no backups
  or error monitoring.

**Validation gate before building further:** 20 qualified offers → 8+
replies, 5+ sample acceptances, 3+ deposits. Below 3 deposits after 20
offers + 5 demos, kill/pivot instead of adding features.

## Roadmap

1. ~~Push to GitHub~~ — done 16 Dec 2026: https://github.com/Shreyans-704/leadpage-tools (public, MIT).
   ~~Deploy to Vercel~~ — done 16 Dec 2026: https://leadpage-tools.vercel.app (in-memory storage caveat above).
2. Validation sprint with local businesses; collect founding deposits via
   Razorpay Payment Link.
3. Postgres adapter + production persistence, email provider, real domain.
4. Wire generators to the API (saved pages, hosted enquiry pages, lead
   alerts).
5. Razorpay Subscriptions for Pro; analytics + Search Console.
6. Custom domains, multi-location, team roles — only after paying users ask.

## License

MIT — see [LICENSE](LICENSE). Copyright (c) 2026 Shreyans Jaiswal.

## Author

Built by [Shreyans Jaiswal](https://github.com/Shreyans-704).

---

*Screenshots recaptured 16 December 2026 from the codebase after syncing it
to the current Space (same markup/CSS/copy split across `/` and
`/tools.html`: broader tagline, concise copy, one professional font —
Plus Jakarta Sans — across the whole site including posters; poster
business name biggest with per-tool background colours; "LeadPage versus
your current workflow" comparison section before Pricing; no removed-word
wording anywhere visible — Business tools / Starter plan / Included to
start / first month of Pro included; tools trimmed to necessary fields
with one copy-link + Download poster each, scroll-driven "From first
scan to follow-up" steps, and the "Every enquiry. One inbox." section
inside a tinted rounded box), and
visually verified against the Space. Captured in a network-isolated
sandbox, so Google Fonts fell back in the captures; the live site loads
the real font. Full-page capture:
[`docs/screenshots/home-full.png`](docs/screenshots/home-full.png).*
