# LeadPage Tools — review scratchpad (16 Dec 2026)

**Pushed to GitHub 16 Dec 2026:** https://github.com/Shreyans-704/leadpage-tools
(public, MIT, main branch). **Deployed to Vercel 16 Dec 2026** on
Shreyans's explicit approval: https://leadpage-tools.vercel.app
(production, `dpl_Fhe194h4C7QCYyj8qod5dvMc9YxY`, READY; live smoke:
`/`, `/tools.html`, `/tools/menu-qr.html`, `/api/health` all 200,
security headers present, all six flashcard deep-links present).
Storage in production is in-memory — API data does not persist across
serverless instances/restarts. This file is the honest scratchpad:
what was verified with evidence, what earlier AI claims are cancelled, and
what decisions are still yours.

---

## 1. Verified working (evidence from 16 Dec 2026 run)

### Automated tests — 27/27 pass

`npm test` (`node --test`, zero dependencies):

- Phone: minus sign rejected; 10-digit Indian without country code gets
  `+91`; non-Indian 10-digit without code rejected; bad `+91`/`+1` starts,
  letters, too short/long rejected; Devanagari digits normalised.
- Slug: reserved and malformed rejected.
- Health + security headers; create page, token shown once, negative price
  rejected; free-plan second page blocked at page limit.
- Enquiry: minus phone, missing consent, honeypot, duplicate all handled.
- XSS payload stored inert as text (JSON round-trip, never HTML).
- Inbox requires owner token; free cap masks leads beyond 10 server-side,
  Pro unlocks; lead status validates; events + analytics summary.
- Reserve intent requires terms + contact.
- Razorpay webhook: bad signature rejected, good signature upgrades,
  replay is idempotent.
- Rate limit kicks in per IP+page.
- Static landing, robots, sitemap, path traversal blocked.
- Page types menu/bio/offer accepted, unknown rejected; duplicate menu
  items blocked; bio links clean-https-only + duplicates blocked; offer
  negative/>90 discount rejected.
- SEO tool pages served with meta; flashcard deep-links, motion sections,
  identical header/footer asserted in markup tests.
- **New:** magic-link stub never returns a dev token by default.
- **New:** `FileStore` persists pages/leads/processed payments across a
  simulated restart.

### Live smoke test (server booted, real HTTP) — all pass

- `GET /`, `/tools.html`, `/tools/menu-qr.html`, `/tools/bio-link.html`,
  `/tools/offer-booking.html`, `/robots.txt`, `/sitemap.xml` → 200.
- All six flashcard links present on home (`/tools.html#whatsapp|review|
  builder|menu|bio|offer`); no generator markup embedded on home; all six
  tool IDs present on tools page.
- Create page with `98765 43210` → stored as `+919876543210`.
- Minus phone → 400 `phone_minus_sign`. XSS name/message accepted as inert
  data. Duplicate enquiry → 409. Inbox without token → 401, with owner
  token → leads returned. Status PATCH → `contacted`. Event + analytics
  summary correct. Reserve intent → 201. Magic-link stub → 202, no token
  leaked.
- Webhook: bad signature → 400; correctly signed `payment.captured` →
  page upgraded to Pro; replay → `duplicate: true`.
- Enquiry rate limit → 429 after the per-IP+page budget.

### Backend saving — tested both ways

- **Default (no `DATA_FILE`):** storage is `MemoryStore`. After restart the
  smoke page returned `page_not_found`. **Data does NOT survive restart.**
- **With `DATA_FILE=/tmp/.../data.json`:** storage is `FileStore`. After a
  real server restart, the page (plan `pro`), all leads including status,
  and processed-payment idempotency were still there. Data file written
  with `0600` permissions.
- **Production:** neither mode is production-safe. Vercel/serverless
  filesystem is ephemeral and instances don't share memory or files.
  Postgres schema (`db/schema.sql`) is ready — now including page
  type/links/offer columns — but **no Postgres adapter is wired and no
  `DATABASE_URL` is configured.** That wiring is still required before any
  real customer data.

### Screenshot — real capture, not a mockup

- `docs/screenshots/home.png` (1440×1050), `home-full.png` (full page,
  shows motion sections), `tools.png` — captured 16 Dec 2026 with headless
  Chromium (Playwright) rendering the current `public/index.html` /
  `public/tools.html`, cookie bar dismissed before capture.
- Caveat: captured from local files in a network-isolated sandbox, so
  ~~Google Fonts could not load during capture~~ — superseded 16 Dec:
  screenshots recaptured after Space sync with real fonts, visually
  verified against the Space (scribble, handwritten note, flashcards).
  close to production. Re-capture after deploy for pixel-exact fonts.

---

## 2. Cancelled / retracted AI claims — NOT true yet

Per your instruction ("whatever AI said, keep cancelling and move on"),
these are explicitly struck. Do not quote them anywhere:

- ~~Backend saving is done / data is saved permanently~~ — **CANCELLED.**
  Default storage resets on restart. Optional local `FileStore` survives
  local restarts only. Production Postgres is not wired.
- ~~Payments are connected / you can take money now~~ — **CANCELLED.**
  No Razorpay account/KYC/keys/Payment Link configured. Only the webhook
  handler + reserve-intent endpoint exist. No money has been taken.
- ~~Saved pages / accounts work end to end~~ — **CANCELLED.** Generators
  run client-side and are not wired to save through the API. Magic-link
  login sends no email. Owner-token API auth works; user accounts don't.
- ~~Site is live / deployed~~ — was **CANCELLED**, now **TRUE since
  16 Dec 2026**: https://leadpage-tools.vercel.app (Vercel production).
  Still true: `leadpage.example` canonical/OG/sitemap placeholder, no
  custom domain, in-memory storage only.
- ~~Legal pages make you case-proof~~ — **CANCELLED.** Terms/Privacy/
  Refunds/Cookies exist as drafts with `[fill before launch]` placeholders
  for legal name, address, support contacts, grievance officer. Lawyer
  review still needed before charging.
- ~~Everything is production-ready / secure~~ — **CANCELLED.** See residual
  risks in README: CSP `unsafe-inline`, in-process rate limiting, no
  captcha, no backups/monitoring, placeholder domain.
- ~~Users / revenue / validation done~~ — **CANCELLED.** No users, no
  revenue, no outreach results recorded. Validation gate (20 offers, 8+
  replies, 5+ samples, 3+ deposits) is still pending.

What *is* true: the code above, the 26 passing tests, the smoke results,
and the screenshots — all local, all reproducible with `npm test` /
`npm start`.

---

## 3. Security fixes made in this review pass

1. **Magic-link token leak closed.** Previously the stub returned its token
   whenever `NODE_ENV` was not `production` — including unset, which is how
   a careless deploy would run. Now it requires both
   `NODE_ENV=development` **and** `ALLOW_DEV_MAGIC_TOKEN=true`. Regression
   test added.
2. **Rate limits added to public write endpoints** that had none: page
   creation, events, reserve (60/10 min per IP each), magic-link
   (10/10 min per IP). Enquiries already had per-IP+page limiting.
3. **Postgres schema completed** — added `type`, `links`, `offer` columns
   so the schema actually mirrors the API page model.
4. **Optional `FileStore` persistence** added (atomic write, `0600`,
   fail-closed on corruption), gitignored via `data/`, clearly labelled
   local-only. Status/plan/webhook mutations persist via `store.touch()`.
5. Secrets grep: no real keys/tokens/passwords in repo. Only test webhook
   secret (`test-webhook-secret-not-real`), env var names, and code that
   handles tokens. `.gitignore` covers `.env`, `.env.*` (except example),
   `node_modules/`, `data/`, logs, `.vercel/`.

Residual risks: CSP `unsafe-inline` (inline JS/CSS), per-instance rate
limiting, no captcha, legal placeholders, placeholder domain, generators
not wired to API, no DB/email/payments/monitoring/backups.

---

## 4. Open decisions — yours, Shreyans

- [ ] **Repo visibility:** public or private for `leadpage-tools`?
      (Public = portfolio/build-in-public value; private = safer while
      validation + pricing are unproven. Code contains no secrets either
      way.)
- [x] **License:** MIT chosen by Shreyans (16 Dec 2026). LICENSE file added, README updated.
      pick one (MIT for portfolio openness vs none/proprietary for a
      product you intend to charge for).
- [ ] **Domain + trademark:** check "LeadPage Tools" name/domain before
      buying/printing anything; replace `leadpage.example` everywhere.
- [ ] **Legal details:** legal name, address, support email/phone,
      grievance officer, refund windows; GST/tax position; lawyer review.
- [ ] **Razorpay:** account + KYC, ₹3,998 founding Payment Link, webhook
      secret into env (never into repo).
- [ ] **Postgres:** provider (Neon/Supabase/etc.), apply `db/schema.sql`,
      wire adapter behind `src/store.js` interface.
- [ ] **Email provider:** Resend/Postmark/etc. for magic links + new-lead
      alerts.
- [ ] **Real phone test:** scan a generated QR, download a poster, submit
      an enquiry on your phone (not yet confirmed).
- [ ] **Validation:** run the 20-business sprint before building more.

---

## 5. Push record (done 16 Dec 2026 on Shreyans's explicit go)

Repo: **`leadpage-tools`** under **Shreyans-704**
(`https://github.com/Shreyans-704/leadpage-tools`).

### Pre-push checklist

- [x] `npm test` 27/27 before push.
- [x] No `.env`, no `data/`, no `node_modules`, secrets grep clean.
- [x] Visibility: public. License: MIT.

### Push (git CLI route)

```bash
cd ~/workspace/leadpage-tools
git init -b main
git add .
git status            # eyeball: no .env, no data/, no node_modules
git commit -m "LeadPage Tools: free QR generators + enquiry page/lead inbox MVP"
# Create the empty repo first at github.com/new (name: leadpage-tools,
# no README/license/.gitignore — this folder already has them), then:
git remote add origin https://github.com/Shreyans-704/leadpage-tools.git
git push -u origin main
```

### After push / deploy

- [x] Check README renders on GitHub, screenshot shows, links work.
- [ ] Add repo description + topics (e.g. `whatsapp`, `qr-code`,
      `lead-generation`, `micro-saas`, `nodejs`).
- [x] Deploy to Vercel on Shreyans's explicit go (16 Dec 2026):
      https://leadpage-tools.vercel.app — in-memory storage caveat
      stands; wire Postgres + env vars + real domain before taking
      real customer leads.

---

## 6. Current repo contents

```
.env.example  .gitignore  README.md  SCRATCHPAD.md  STATUS.md
package.json  server.js  vercel.json
db/schema.sql
docs/screenshots/{home.png, home-full.png, tools.png}
public/{index.html, tools.html, robots.txt, sitemap.xml}
public/tools/{menu-qr.html, bio-link.html, offer-booking.html}
src/{app.js, store.js, validate.js}
test/api.test.js
```

Pushed via GitHub API helper; no `node_modules`, no `.env`, no `data/` in repo.

---

## 7. Claim-by-claim audit (16 Dec 2026, Space sync)

Every previously claimed passed test/feature checked against actual code:

| Claim | In code | In tests | Verdict |
|---|---|---|---|
| 27 tests pass | test/api.test.js | `npm test` 27/27 | ✅ |
| APIs: health/pages/enquiries/inbox/status/events/reserve/webhook | src/app.js | API flow tests | ✅ |
| FileStore persistence (local only) | src/store.js FileStore, atomic, 0600 | restart test | ✅ local only |
| Production persistence | schema only, no adapter/DATABASE_URL | — | ❌ not wired, docs say so |
| Rate limits (enquiry 20/10m, public write 60/10m, magic 10/10m) | src/app.js limiters | enquiry 429 test | ✅ |
| Webhook HMAC + timing-safe + idempotency | src/app.js createHmac/timingSafeEqual | bad/good/replay test | ✅ |
| Magic-link leak fix | requires NODE_ENV=development AND ALLOW_DEV_MAGIC_TOKEN=true | no-token test | ✅ |
| Manual upgrade gate | ALLOW_MANUAL_UPGRADE=true only | upgrade test w/ flag | ✅ |
| CSP + security headers | HTML/API CSP, nosniff, DENY, no-referrer, permissions, HSTS | header test + smoke | ✅ |
| Body cap 32KB | MAX_BODY_BYTES, 413 | code | ✅ |
| Owner token hashing | SHA-256 hash only, timing-safe compare | inbox 401 tests | ✅ |
| Minus/negative rejection | validatePhone + price/discount checks | unit + API tests | ✅ |
| Country-code handling | +91 assume, 0/00 prefixes, Devanagari digits | unit tests | ✅ |
| Unsafe links blocked | bio clean-https only; review Google-https only (frontend) | bio API tests | ✅ |
| Duplicate/honeypot/consent | 10-min dup window, honeypot 202, consent required | enquiry tests | ✅ |
| XSS inert | JSON storage, frontend textContent/escaping | XSS round-trip test | ✅ |
| Secrets in repo | grep clean, .env/data gitignored | pre-push check | ✅ |
| Legal/cookie pages | Terms/Privacy/Refunds/Cookies/Contact modal, bottom cookie bar | Space markup | ✅ placeholders remain |
| Generators work | Space generator script verbatim on /tools.html | syntax + smoke + screenshot | ✅ client-side preview |
| Generators save via API | NOT wired | — | ❌ docs say so |
| Payments/email/domain live | NOT connected | — | ❌ docs say so |

Residual risks: CSP unsafe-inline (inline script/style), per-instance
rate limiting, no captcha, legal [fill before launch] placeholders,
leadpage.example domain, no DB/email/payments/monitoring/backups,
real-phone QR test still pending.
