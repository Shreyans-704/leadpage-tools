# LeadPage payment-gateway readiness — 18 December 2026

Brand: LeadPage Tools. Operated by Shreyans Jaiswal. Support/grievance:
shreyansjaiswalgskills704@gmail.com. No business phone, address, GSTIN, CIN or
registered-company claim is published, because none has been owner-approved.

## Pricing
- Starter ₹0/$0, QR valid 7 days.
- Pro ₹499/month (India) / $19/month (international).
- Done-for-you setup ₹1,500 one-time / $149 one-time.
- Founding setup ₹999 / $99 one-time, first month of Pro included (live-site
  wording preserved; older scripts quoting ₹3,998 are outdated).
- Taxes extra where applicable; final payable amount shown at checkout is the
  amount charged. GST/tax treatment is not invented — owner to confirm.
- International is USD only. GBP/EUR prices were not invented.

## Routing
Billing-country selection at checkout (never IP alone): India → Razorpay INR
(UPI/cards/netbanking as enabled). Every other country → PayPal USD. PayPal is
never used for domestic Indian payments.

## COMPLETED (code, fake-provider tested)
- Dedicated /contact page ("Get in Touch", exact categories incl. QR Code
  Issues), reusing the stored support inbox + admin Support tab; legacy
  "QR Code Not Working" still accepted and normalised.
- Four-section footer (Product/Company/Legal/Support), © 2026, business info.
- Central payment service `src/payments.js`: products, routing, idempotent
  checkout creation, transaction records (provider, transaction/customer/
  order/subscription IDs, amount, currency, status, timestamps, refund
  status, billing country).
- Razorpay Orders + checkout.js + signature verification + server-side payment
  fetch (amount/currency/status) + webhook HMAC verification + idempotency.
  Razorpay Subscriptions only when `RAZORPAY_PRO_PLAN_ID` is set; otherwise
  Pro is a clearly labelled one-time 30-day purchase.
- PayPal Checkout Orders create/capture with server verification
  (status/amount/currency/custom_id) + webhook verification via PayPal's
  verify-webhook-signature API + duplicate-event protection. PayPal Billing
  Subscriptions only when `PAYPAL_PRO_PLAN_ID` is set.
- Activation only after verified signature/server fetch/webhook — never on a
  browser redirect alone. Full refund revokes paid Pro.
- Dashboard subscription section (`/dashboard.html#subscription`, alias
  `/dashboard/subscription`): plan, status, billing type, next billing,
  start/access-until, payment history with transaction IDs, cancel with
  confirmation + optional reason, provider cancel for subscriptions,
  immediate downgrade to Starter, no further charges. PayPal return capture/verify handled.
- Admin → Payments list + full refund action (admin-only APIs).
- Transactional email via existing Resend/SMTP mailer with dedupe records:
  payment success/failed, refund, subscription activated/cancelled, renewal
  success/failed; contact email with Reply-To customer and subject
  `[LeadPage Support] – {category}`.
- Legal consistency: Terms/Privacy/footer/checkout name Razorpay, PayPal,
  Clerk, Supabase, Vercel, email provider (when configured) and consent-gated
  first-party analytics; refund/cancel/expiry/failed-payment wording aligned.
- Security: env-only secrets, origin/CSRF checks on payment POSTs, rate
  limits, auth + ownership checks, webhook signatures, no card storage.
- Custom-domain prep: `APP_BASE_URL` drives canonical rewrite, sitemap,
  robots, payment return URLs and email links.
- Postgres: `payment_transactions`, `email_notifications`, additive
  subscription columns, support category check updated; RLS enabled, no anon
  policies; schema auto-applies. Memory/File stores mirror the same methods.

## NEEDS CONFIGURATION (owner, in Vercel env — never in chat)
- `APP_BASE_URL` (set to custom domain when connected).
- Razorpay: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`,
  `RAZORPAY_WEBHOOK_SECRET`, optional `RAZORPAY_PRO_PLAN_ID`.
  Webhook URL `{APP_BASE_URL}/api/webhooks/razorpay`; enable payment.captured,
  payment.failed, order.paid, refund.processed/created, subscription.*
  events. Create a monthly Plan (₹499) in Razorpay for recurring Pro; if a ₹999 plan ID was already configured, recreate it at ₹499 and update RAZORPAY_PRO_PLAN_ID.
- PayPal: `PAYPAL_CLIENT_ID`, `PAYPAL_CLIENT_SECRET`, `PAYPAL_WEBHOOK_ID`,
  `PAYPAL_MODE=sandbox|live`, optional `PAYPAL_PRO_PLAN_ID`.
  Webhook URL `{APP_BASE_URL}/api/webhooks/paypal`; enable
  PAYMENT.CAPTURE.COMPLETED/DENIED/REFUNDED, BILLING.SUBSCRIPTION.*,
  PAYMENT.SALE.COMPLETED. Create a monthly Billing Plan ($19) for recurring.
- Email: `RESEND_API_KEY` + `SUPPORT_FROM_EMAIL` (verified domain sender), or
  SMTP vars. Until then contact/payment emails are recorded not_configured;
  nothing is lost and support messages stay in Admin → Support.
- After setting env: redeploy, then test in Razorpay Test Mode / PayPal
  Sandbox with test credentials before any live key.

## REQUIRES OWNER INPUT
- Merchant approval/KYC for Razorpay and PayPal (incl. PayPal international
  acceptance). Code does not claim approval; checkout returns an honest
  not-configured message until keys exist.
- Founding price: ₹999 incl. first month (scripts quoting ₹3,998 are outdated).
- Business legal structure, tax/GST treatment and invoicing.
- Business phone/address only if owner approves public display.
- GBP/EUR pricing if wanted; annual pricing if wanted; founding deposit ₹500
  applicability (not implemented — no evidence it is live).
- Custom domain purchase/DNS (not done): add domain in Vercel → Domains,
  create the DNS records Vercel shows at the registrar, set `APP_BASE_URL`,
  update Clerk allowed origins/redirects + Google OAuth authorized domains,
  update Razorpay/PayPal webhook URLs, resubmit sitemap in Search Console.

## NOT IMPLEMENTED / honest limits
- No live payments activated; no sandbox run (no credentials) — tests use
  fake providers and prove server logic only.
- No GBP/EUR, annual plan, founding deposit, partial-refund UI (API supports
  full refund; partial via provider dashboard + webhook), invoice PDFs
  (provider confirmation + transaction ID is the receipt reference), dunning
  beyond provider retries, or grace period after expiry.
- Rate limiting is per-instance; CSP still allows inline scripts (existing).
- Clerk is still the test instance; production Clerk needs the custom domain.

## Test evidence
`npm test` — see STATUS.md for the count at ship time. Payment tests cover
routing, auth/terms, not-configured honesty, Razorpay signature valid/invalid,
amount mismatch, duplicate verify/webhook, PayPal capture verify + wrong
amount, webhook verification failure, subscription cancel + provider failure,
refund revocation, admin auth, email dedupe, contact/footer/legal markers,
Postgres schema/RLS strings.
