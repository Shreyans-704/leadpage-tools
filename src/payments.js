// Central payment service: Razorpay (India, INR) + PayPal
// (international, USD). Official REST APIs only, no SDK dependency.
// Secrets come from server env only. Nothing here activates a plan on a
// frontend redirect alone: activation requires a verified signature /
// server-side provider fetch, or a verified webhook. Recurring billing
// is used only when a provider plan id is configured; otherwise Pro is
// a clearly-labelled one-time 30-day purchase (never simulated renewals).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { newId, newUuid } from './store.js';
import { cleanText } from './validate.js';
import { qrStableKey } from './users.js';

export const PRODUCTS = {
  pro_monthly: { id: 'pro_monthly', name: 'LeadPage Pro', kind: 'pro',
    billing: 'monthly', days: 30,
    prices: { IN: { amountMinor: 49900, currency: 'INR', display: '₹499/month' },
              INTL: { amountMinor: 1900, currency: 'USD', display: '$19/month' } } },
  setup: { id: 'setup', name: 'Done-for-you setup', kind: 'setup',
    billing: 'one_time', days: 0,
    prices: { IN: { amountMinor: 150000, currency: 'INR', display: '₹1,500 one-time' },
              INTL: { amountMinor: 14900, currency: 'USD', display: '$149 one-time' } } },
  founding_setup: { id: 'founding_setup', name: 'Founding done-for-you setup (first month of Pro included)',
    kind: 'setup', billing: 'one_time', days: 30,
    prices: { IN: { amountMinor: 99900, currency: 'INR', display: '₹999 one-time, first month of Pro included' },
              INTL: { amountMinor: 9900, currency: 'USD', display: '$99 one-time, first month of Pro included' } } }
};
export const SUPPORT_EMAIL = 'shreyansjaiswalgskills704@gmail.com';
const DAY = 86400000;

export function routeForCountry(country) {
  const c = String(country || '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(c)) return null;
  // PayPal India cannot be used for domestic Indian payments, so India
  // always routes to Razorpay/INR. International is USD only until the
  // owner approves GBP/EUR pricing (never invent prices).
  return c === 'IN'
    ? { billingCountry: 'IN', region: 'IN', provider: 'razorpay', currency: 'INR' }
    : { billingCountry: c, region: 'INTL', provider: 'paypal', currency: 'USD' };
}
export function priceFor(productId, country) {
  const product = PRODUCTS[productId]; const route = routeForCountry(country);
  if (!product || !route) return null;
  return { product, ...route, ...product.prices[route.region] };
}
const hmacHex = (secret, data) => createHmac('sha256', secret).update(data).digest('hex');
export function safeEqual(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}
export const razorpayCheckoutSignature = (secret, orderId, paymentId) =>
  hmacHex(secret, orderId + '|' + paymentId);
export const razorpaySubscriptionSignature = (secret, paymentId, subscriptionId) =>
  hmacHex(secret, paymentId + '|' + subscriptionId);

export function createPaymentService({ store, userService, mailer, config = {},
  fail, sendJson, readJson, readBody, clientIp }) {
  const env = config.env || process.env;
  const fetchImpl = config.fetchImpl || globalThis.fetch;
  const now = () => (config.now ? config.now() : Date.now());
  const nowIso = () => new Date(now()).toISOString();
  const baseUrl = String(config.baseUrl || env.APP_BASE_URL ||
    'https://leadpage-tools.vercel.app').replace(/\/+$/, '');
  const rz = {
    keyId: config.razorpayKeyId || env.RAZORPAY_KEY_ID || '',
    keySecret: config.razorpayKeySecret || env.RAZORPAY_KEY_SECRET || '',
    webhookSecret: config.razorpayWebhookSecret || env.RAZORPAY_WEBHOOK_SECRET || '',
    proPlanId: config.razorpayProPlanId || env.RAZORPAY_PRO_PLAN_ID || ''
  };
  const pp = {
    clientId: config.paypalClientId || env.PAYPAL_CLIENT_ID || '',
    secret: config.paypalClientSecret || env.PAYPAL_CLIENT_SECRET || '',
    webhookId: config.paypalWebhookId || env.PAYPAL_WEBHOOK_ID || '',
    proPlanId: config.paypalProPlanId || env.PAYPAL_PRO_PLAN_ID || '',
    mode: String(config.paypalMode || env.PAYPAL_MODE || 'sandbox').toLowerCase()
  };
  pp.apiBase = config.paypalApiBase ||
    (pp.mode === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com');
  const razorpayConfigured = Boolean(rz.keyId && rz.keySecret);
  const paypalConfigured = Boolean(pp.clientId && pp.secret);
  const razorpayMode = rz.keyId.startsWith('rzp_live_') ? 'live'
    : rz.keyId.startsWith('rzp_test_') ? 'test' : 'unknown';

  async function audit(actorId, action, targetId, detail = {}) {
    try { await store.addAudit({ id: newId('aud'), actorId: actorId || 'system',
      actorEmail: null, action, targetId, detail, createdAt: nowIso() }); } catch {}
  }
  // Transactional email with dedupe: one record per dedupe key, sent via
  // the shared Resend/SMTP mailer. Not-configured is recorded honestly.
  async function notify({ key, to, subject, text, replyTo }) {
    if (!to || !store.addEmailNotification) return null;
    let rec = await store.getEmailNotificationByKey?.(key);
    if (rec && rec.status === 'sent') return rec;
    if (!rec) {
      rec = await store.addEmailNotification({ id: newId('eml'), dedupeKey: key,
        recipient: to, subject, status: 'pending', provider: null, error: null,
        attempts: 0, createdAt: nowIso(), updatedAt: nowIso(), sentAt: null });
      if (rec.dedupeKey === key && rec.status === 'sent') return rec;
    }
    const result = mailer?.sendMessage
      ? await mailer.sendMessage({ to, subject, text, replyTo: replyTo || SUPPORT_EMAIL })
      : { configured: false, provider: null, status: 'not_configured', error: null };
    return store.updateEmailNotification(rec.id, {
      status: result.status, provider: result.provider || null,
      error: result.error || null,
      attempts: (rec.attempts || 0) + (result.configured ? 1 : 0),
      sentAt: result.status === 'sent' ? nowIso() : rec.sentAt,
      updatedAt: nowIso() });
  }
  const money = txn => (txn.currency === 'INR' ? '₹' : '$') +
    (txn.amountMinor / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 });
  function emailBody(user, txn, lines) {
    return ['LeadPage Tools', '', ...lines, '',
      'Product: ' + (PRODUCTS[txn.product]?.name || txn.product),
      'Amount: ' + money(txn) + ' ' + txn.currency,
      'Provider: ' + txn.provider,
      'Transaction ID: ' + (txn.providerPaymentId || txn.id),
      'Order ID: ' + (txn.providerOrderId || txn.id),
      'Date: ' + nowIso(),
      'Dashboard: ' + baseUrl + '/dashboard.html#subscription',
      'Support: ' + SUPPORT_EMAIL,
      'Operated by Shreyans Jaiswal.'].join('\n');
  }
  async function notifyPayment(user, txn, kind, extraLines = []) {
    if (!user?.email) return;
    const subjects = {
      payment_success: '[LeadPage] Payment successful',
      payment_failed: '[LeadPage] Payment failed',
      refund_processed: '[LeadPage] Refund processed',
      subscription_activated: '[LeadPage] Pro activated',
      subscription_cancelled: '[LeadPage] Subscription cancelled',
      renewal_success: '[LeadPage] Pro renewed',
      renewal_failed: '[LeadPage] Pro renewal failed'
    };
    const lines = {
      payment_success: ['Your payment was successful.'],
      payment_failed: ['Your payment did not complete. No Pro access was activated from this attempt. You can retry from pricing, or contact support.'],
      refund_processed: ['Your refund has been processed by the payment provider. Bank/card timelines are controlled by your bank and the provider.'],
      subscription_activated: ['Your LeadPage Pro is now active.'],
      subscription_cancelled: ['Your subscription is cancelled and will not renew. Your account is now on the Starter plan.'],
      renewal_success: ['Your LeadPage Pro renewal payment was successful.'],
      renewal_failed: ['Your LeadPage Pro renewal payment failed. Please update your payment method with the provider or contact support.']
    }[kind] || [];
    await notify({ key: kind + ':' + txn.id + ':' + (txn.providerPaymentId || ''),
      to: user.email, subject: subjects[kind] || '[LeadPage] Payment update',
      text: emailBody(user, txn, [...lines, ...extraLines]) });
  }

  async function activatePro(user, txn, { recurring = false, providerSubscriptionId = null,
    periodEnd = null, renewal = false } = {}) {
    const days = PRODUCTS[txn.product]?.days || 30;
    if (!days) return null;
    const current = user.paidProUntil && Date.parse(user.paidProUntil) > now()
      ? Date.parse(user.paidProUntil) : now();
    const expiry = periodEnd && Date.parse(periodEnd) > now()
      ? new Date(periodEnd).toISOString()
      : new Date(current + days * DAY).toISOString();
    user.paidProUntil = expiry;
    await store.upsertUser(user);
    // Paid entitlement grant (separate from manual grants).
    const grants = await store.grantsForUser(user.clerkUserId);
    if (!grants.some(g => g.source === 'paid' && !g.revokedAt &&
        g.expiresAt === expiry)) {
      await store.addGrant({ id: newId('grt'), userId: user.clerkUserId,
        feature: 'pro', source: 'paid', grantedBy: txn.provider,
        expiresAt: expiry, revokedAt: null, createdAt: nowIso() });
    }
    let sub = providerSubscriptionId
      ? await store.getSubscriptionByProviderRef?.(txn.provider, providerSubscriptionId)
      : null;
    const subRec = { id: sub?.id || newUuid(), userId: user.clerkUserId,
      planName: 'pro', subscriptionStatus: 'active',
      startDate: sub?.startDate || nowIso(), expiryDate: expiry,
      nextBillingDate: recurring ? expiry : null,
      paymentProvider: txn.provider,
      paymentReference: providerSubscriptionId || txn.providerPaymentId || txn.id,
      providerSubscriptionId: providerSubscriptionId || null,
      autoRenewal: Boolean(recurring), cancelAtPeriodEnd: false,
      cancellationReason: null, cancelledAt: null,
      billingCountry: txn.billingCountry, currency: txn.currency,
      amountMinor: txn.amountMinor, product: txn.product,
      source: 'paid', createdAt: sub?.createdAt || nowIso(), updatedAt: nowIso() };
    sub = store.upsertSubscription
      ? await store.upsertSubscription(subRec)
      : (store.subscriptions.push(subRec), subRec);
    // Pro permanence is server-enforced: extend every saved QR's renewal
    // to the paid period end so printed posters keep working while Pro
    // is active (token itself only carries 7 days).
    try {
      const expSec = Math.floor(Date.parse(expiry) / 1000);
      for (const q of await store.savedQrsForUser(user.clerkUserId)) {
        if (!q.dest) continue;
        const tool = q.tool === 'builder' ? 'enquiry' : q.tool;
        await store.setQrRenewal({ key: qrStableKey(tool, q.dest), tool,
          expiresAt: expSec, updatedAt: nowIso() });
      }
    } catch { /* QR extension must not fail a verified payment */ }
    await notifyPayment(user, txn, renewal ? 'renewal_success' : 'subscription_activated',
      ['Plan: LeadPage Pro', 'Access until: ' + expiry,
       recurring ? 'Next billing: ' + expiry + ' (auto-renews until cancelled)'
         : 'Next billing: none — one-time 30-day purchase, no automatic renewal']);
    return sub;
  }

  async function markPaid(txn, { providerPaymentId, providerCustomerId = null,
    providerSubscriptionId = null, recurring = false, periodEnd = null, renewal = false } = {}) {
    const already = txn.status === 'paid' &&
      (!providerPaymentId || txn.providerPaymentId === providerPaymentId);
    txn = await store.updatePaymentTransaction(txn.id, {
      status: 'paid', providerPaymentId: providerPaymentId || txn.providerPaymentId,
      providerCustomerId: providerCustomerId || txn.providerCustomerId,
      providerSubscriptionId: providerSubscriptionId || txn.providerSubscriptionId,
      paidAt: txn.paidAt || nowIso(), updatedAt: nowIso() }) || txn;
    if (already) return txn;
    const user = await store.getUser(txn.userId);
    if (user) {
      await notifyPayment(user, txn, 'payment_success');
      if (PRODUCTS[txn.product]?.days) {
        await activatePro(user, txn, { recurring, providerSubscriptionId, periodEnd, renewal });
      }
    }
    await audit(txn.userId, 'payment.paid', txn.id,
      { provider: txn.provider, product: txn.product, amountMinor: txn.amountMinor, currency: txn.currency });
    return txn;
  }
  async function markFailed(txn, reason = 'payment_failed') {
    if (txn.status === 'paid') return txn;
    txn = await store.updatePaymentTransaction(txn.id,
      { status: 'failed', failureReason: reason, updatedAt: nowIso() }) || txn;
    const user = await store.getUser(txn.userId);
    if (user) await notifyPayment(user, txn,
      txn.product === 'pro_monthly' && txn.providerSubscriptionId ? 'renewal_failed' : 'payment_failed');
    return txn;
  }
  async function markRefunded(txn, refundId, amountMinor) {
    const full = !amountMinor || amountMinor >= txn.amountMinor;
    txn = await store.updatePaymentTransaction(txn.id, {
      status: full ? 'refunded' : txn.status,
      refundStatus: full ? 'processed' : 'partially_processed',
      refundId: refundId || txn.refundId,
      refundAmountMinor: amountMinor || txn.amountMinor,
      refundedAt: nowIso(), updatedAt: nowIso() }) || txn;
    const user = await store.getUser(txn.userId);
    if (user) {
      await notifyPayment(user, txn, 'refund_processed');
      if (full && PRODUCTS[txn.product]?.days) {
        // Full refund ends paid Pro from the refund date.
        if (user.paidProUntil && Date.parse(user.paidProUntil) > now()) {
          user.paidProUntil = nowIso(); await store.upsertUser(user);
        }
        for (const g of await store.grantsForUser(user.clerkUserId)) {
          if (g.source === 'paid' && !g.revokedAt) await store.revokeGrant(g.id);
        }
        const subs = await store.subscriptionsForUser(user.clerkUserId);
        for (const s of subs) {
          if (s.source === 'paid' && s.subscriptionStatus === 'active' && store.updateSubscription) {
            await store.updateSubscription(s.id, { subscriptionStatus: 'cancelled',
              autoRenewal: false, cancelAtPeriodEnd: false, cancelledAt: nowIso(),
              cancellationReason: 'refunded', updatedAt: nowIso() });
          }
        }
      }
    }
    await audit(txn.userId, 'payment.refunded', txn.id, { refundId, amountMinor });
    return txn;
  }

  // ---- provider HTTP helpers ----
  async function providerFetch(url, opts = {}) {
    const res = await fetchImpl(url, opts);
    let data = null;
    try { data = await res.json(); } catch {}
    return { ok: Boolean(res?.ok), status: res?.status || 0, data };
  }
  const rzAuth = () => 'Basic ' + Buffer.from(rz.keyId + ':' + rz.keySecret).toString('base64');
  async function razorpay(path, method = 'GET', body) {
    return providerFetch('https://api.razorpay.com/v1' + path, {
      method, headers: { authorization: rzAuth(), 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined });
  }
  let ppToken = null, ppTokenExpiry = 0;
  async function paypalToken() {
    if (ppToken && Date.now() < ppTokenExpiry) return ppToken;
    const res = await providerFetch(pp.apiBase + '/v1/oauth2/token', {
      method: 'POST',
      headers: { authorization: 'Basic ' + Buffer.from(pp.clientId + ':' + pp.secret).toString('base64'),
        'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=client_credentials' });
    if (!res.ok || !res.data?.access_token) throw Object.assign(new Error('paypal_auth_failed'), { status: 502 });
    ppToken = res.data.access_token;
    ppTokenExpiry = Date.now() + Math.max(60, (res.data.expires_in || 3600) - 60) * 1000;
    return ppToken;
  }
  async function paypal(path, method = 'GET', body, extraHeaders = {}) {
    const token = await paypalToken();
    return providerFetch(pp.apiBase + path, {
      method, headers: { authorization: 'Bearer ' + token,
        'content-type': 'application/json', ...extraHeaders },
      body: body ? JSON.stringify(body) : undefined });
  }

  function originOk(req) {
    const site = String(req.headers['sec-fetch-site'] || '');
    if (site === 'cross-site') return false;
    const origin = req.headers.origin;
    if (!origin) return true; // bearer-auth API clients; browsers send Origin on POST
    try {
      const o = new URL(origin);
      return o.origin === new URL(baseUrl).origin ||
        o.host === req.headers.host;
    } catch { return false; }
  }
  const publicTxn = t => t && ({ id: t.id, provider: t.provider, product: t.product,
    productName: PRODUCTS[t.product]?.name || t.product,
    amountMinor: t.amountMinor, currency: t.currency, status: t.status,
    billingCountry: t.billingCountry, providerOrderId: t.providerOrderId,
    providerPaymentId: t.providerPaymentId,
    providerSubscriptionId: t.providerSubscriptionId,
    refundStatus: t.refundStatus, refundId: t.refundId,
    refundAmountMinor: t.refundAmountMinor, createdAt: t.createdAt,
    paidAt: t.paidAt, receipt: t.providerPaymentId || t.providerOrderId || t.id });
  const publicSub = s => s && ({ id: s.id, planName: s.planName,
    status: s.subscriptionStatus, subscriptionStatus: s.subscriptionStatus, startDate: s.startDate, expiryDate: s.expiryDate,
    nextBillingDate: s.nextBillingDate || (s.autoRenewal ? s.expiryDate : null),
    provider: s.paymentProvider, paymentProvider: s.paymentProvider, providerSubscriptionId: s.providerSubscriptionId || null,
    autoRenewal: Boolean(s.autoRenewal), cancelAtPeriodEnd: Boolean(s.cancelAtPeriodEnd),
    cancelledAt: s.cancelledAt || null, billingCountry: s.billingCountry || null,
    currency: s.currency || null, amountMinor: s.amountMinor || null,
    product: s.product || null, source: s.source });

  async function createCheckout(req, res, user) {
    if (!originOk(req)) return fail(res, 403, 'origin_not_allowed');
    const body = await readJson(req);
    if (body.acceptTerms !== true) return fail(res, 400, 'terms_agreement_required');
    const priced = priceFor(body.product, body.billingCountry);
    if (!priced) return fail(res, 400, 'product_or_billing_country_invalid');
    // Razorpay Standard Checkout minimum is 100 paise. Prices are
    // server-defined (never client-supplied); guard anyway so a future
    // mis-priced product can never reach the provider below minimum.
    if (priced.provider === 'razorpay' &&
        (!Number.isInteger(priced.amountMinor) || priced.amountMinor < 100)) {
      return fail(res, 400, 'amount_below_minimum');
    }
    const recurringWanted = body.product === 'pro_monthly' && body.recurring !== false;
    const recurring = recurringWanted &&
      (priced.provider === 'razorpay' ? Boolean(rz.proPlanId) : Boolean(pp.proPlanId));
    const configured = priced.provider === 'razorpay' ? razorpayConfigured : paypalConfigured;
    if (!configured) {
      return sendJson(res, 503, { ok: false, error: 'payment_not_configured',
        provider: priced.provider, currency: priced.currency,
        amountMinor: priced.amountMinor, display: priced.display,
        message: 'Online payment is not configured yet. Contact support to arrange payment.' });
    }
    if (body.product === 'founding_setup' && store.paymentTransactionsForUser) {
      // Founding offer is limited to the first 5 paid businesses.
      const all = store.allPaymentTransactions
        ? await store.allPaymentTransactions() : [];
      const paidFounding = all.filter(t => t.product === 'founding_setup' &&
        t.status === 'paid').length;
      if (paidFounding >= 5) return fail(res, 409, 'founding_offer_closed');
    }
    // Idempotent checkout creation per user+key.
    const idem = typeof body.idempotencyKey === 'string' &&
      /^[A-Za-z0-9_-]{8,200}$/.test(body.idempotencyKey) ? body.idempotencyKey : null;
    if (idem && store.getPaymentByIdempotencyKey) {
      const existing = await store.getPaymentByIdempotencyKey(user.clerkUserId, idem);
      if (existing && existing.status === 'created') {
        return sendJson(res, 200, { ok: true, duplicate: true,
          transaction: publicTxn(existing), checkout: existing.checkout || null });
      }
    }
    let txn = await store.addPaymentTransaction({
      id: newId('pay'), userId: user.clerkUserId, provider: priced.provider,
      product: priced.product.id, amountMinor: priced.amountMinor,
      currency: priced.currency, status: 'created',
      billingCountry: priced.billingCountry,
      providerOrderId: null, providerPaymentId: null,
      providerCustomerId: null, providerSubscriptionId: null,
      refundStatus: null, refundId: null, refundAmountMinor: null,
      failureReason: null, idempotencyKey: idem, checkout: null,
      createdAt: nowIso(), updatedAt: nowIso(), paidAt: null, refundedAt: null });
    const notes = { userId: user.clerkUserId, product: txn.product,
      billingCountry: txn.billingCountry, transactionId: txn.id };
    try {
      if (priced.provider === 'razorpay' && recurring) {
        const r = await razorpay('/subscriptions', 'POST', {
          plan_id: rz.proPlanId, total_count: 120, quantity: 1,
          customer_notify: 1, notes });
        if (!r.ok || !r.data?.id) throw Object.assign(
          new Error(r.status === 401 || r.status === 403
            ? 'razorpay_auth_failed' : 'razorpay_subscription_failed'),
          { status: r.status === 401 || r.status === 403 ? 401 : 502 });
        const checkout = { provider: 'razorpay', recurring: true, keyId: rz.keyId,
          subscriptionId: r.data.id, amountMinor: txn.amountMinor, currency: 'INR',
          name: 'LeadPage Tools', description: priced.product.name,
          prefill: { name: user.name || '', email: user.email || '' } };
        txn = await store.updatePaymentTransaction(txn.id, {
          providerSubscriptionId: r.data.id, providerOrderId: r.data.id,
          checkout, updatedAt: nowIso() }) || txn;
        return sendJson(res, 201, { ok: true, transaction: publicTxn(txn), checkout });
      }
      if (priced.provider === 'razorpay') {
        const r = await razorpay('/orders', 'POST', {
          amount: txn.amountMinor, currency: 'INR', receipt: txn.id, notes });
        if (!r.ok || !r.data?.id ||
            (r.data.amount !== undefined && r.data.amount !== txn.amountMinor) ||
            (r.data.currency !== undefined && r.data.currency !== 'INR')) {
          throw Object.assign(
            new Error(r.status === 401 || r.status === 403
              ? 'razorpay_auth_failed' : 'razorpay_order_failed'),
            { status: r.status === 401 || r.status === 403 ? 401 : 502 });
        }
        const checkout = { provider: 'razorpay', recurring: false, keyId: rz.keyId,
          orderId: r.data.id, amountMinor: txn.amountMinor, currency: 'INR',
          name: 'LeadPage Tools', description: priced.product.name,
          prefill: { name: user.name || '', email: user.email || '' } };
        txn = await store.updatePaymentTransaction(txn.id, {
          providerOrderId: r.data.id, checkout, updatedAt: nowIso() }) || txn;
        return sendJson(res, 201, { ok: true, transaction: publicTxn(txn), checkout });
      }
      if (recurring) {
        const r = await paypal('/v1/billing/subscriptions', 'POST', {
          plan_id: pp.proPlanId, custom_id: txn.id,
          subscriber: user.email ? { email_address: user.email } : undefined,
          application_context: { brand_name: 'LeadPage Tools',
            return_url: baseUrl + '/dashboard.html#subscription',
            cancel_url: baseUrl + '/#pricing', user_action: 'SUBSCRIBE_NOW' } },
          { 'paypal-request-id': txn.id });
        const approve = (r.data?.links || []).find(l => l.rel === 'approve')?.href;
        if (!r.ok || !r.data?.id || !approve) throw Object.assign(new Error('paypal_subscription_failed'), { status: 502 });
        const checkout = { provider: 'paypal', recurring: true,
          subscriptionId: r.data.id, approveUrl: approve,
          amountMinor: txn.amountMinor, currency: 'USD' };
        txn = await store.updatePaymentTransaction(txn.id, {
          providerSubscriptionId: r.data.id, providerOrderId: r.data.id,
          checkout, updatedAt: nowIso() }) || txn;
        return sendJson(res, 201, { ok: true, transaction: publicTxn(txn), checkout });
      }
      const r = await paypal('/v2/checkout/orders', 'POST', {
        intent: 'CAPTURE',
        purchase_units: [{ reference_id: txn.id, custom_id: txn.id,
          description: priced.product.name,
          amount: { currency_code: 'USD',
            value: (txn.amountMinor / 100).toFixed(2) } }],
        application_context: { brand_name: 'LeadPage Tools',
          return_url: baseUrl + '/dashboard.html#subscription',
          cancel_url: baseUrl + '/#pricing', user_action: 'PAY_NOW' } },
        { 'paypal-request-id': txn.id });
      const approve = (r.data?.links || []).find(l => l.rel === 'approve')?.href;
      if (!r.ok || !r.data?.id || !approve) throw Object.assign(new Error('paypal_order_failed'), { status: 502 });
      const checkout = { provider: 'paypal', recurring: false, orderId: r.data.id,
        approveUrl: approve, amountMinor: txn.amountMinor, currency: 'USD' };
      txn = await store.updatePaymentTransaction(txn.id, {
        providerOrderId: r.data.id, checkout, updatedAt: nowIso() }) || txn;
      return sendJson(res, 201, { ok: true, transaction: publicTxn(txn), checkout });
    } catch (e) {
      await store.updatePaymentTransaction(txn.id,
        { status: 'failed', failureReason: e.message, updatedAt: nowIso() });
      return fail(res, e.status || 502, e.message || 'checkout_failed');
    }
  }

  async function verifyRazorpay(req, res, user) {
    if (!originOk(req)) return fail(res, 403, 'origin_not_allowed');
    if (!razorpayConfigured) return fail(res, 503, 'payment_not_configured');
    const body = await readJson(req);
    const paymentId = cleanText(body.razorpay_payment_id, 80);
    const orderId = cleanText(body.razorpay_order_id, 80);
    const subscriptionId = cleanText(body.razorpay_subscription_id, 80);
    const signature = String(body.razorpay_signature || '');
    if (!paymentId || (!orderId && !subscriptionId) || !signature) {
      return fail(res, 400, 'payment_fields_required');
    }
    const expected = subscriptionId
      ? razorpaySubscriptionSignature(rz.keySecret, paymentId, subscriptionId)
      : razorpayCheckoutSignature(rz.keySecret, orderId, paymentId);
    if (!safeEqual(signature, expected)) return fail(res, 400, 'invalid_signature');
    let txn = await store.getPaymentByProviderOrder('razorpay', subscriptionId || orderId);
    if (!txn || txn.userId !== user.clerkUserId) return fail(res, 404, 'transaction_not_found');
    // Server-side fetch: amount/currency/status must match our record.
    let r;
    try { r = await razorpay('/payments/' + encodeURIComponent(paymentId)); }
    catch { return fail(res, 502, 'razorpay_verify_failed'); }
    const p = r.data;
    if (!r.ok) {
      return fail(res, r.status === 401 || r.status === 403 ? 401 : 502,
        r.status === 401 || r.status === 403
          ? 'razorpay_auth_failed' : 'razorpay_verify_failed');
    }
    if (!p || p.amount !== txn.amountMinor || p.currency !== txn.currency ||
        !['captured', 'authorized'].includes(p.status)) {
      return fail(res, 400, 'payment_amount_or_status_invalid');
    }
    txn = await markPaid(txn, { providerPaymentId: paymentId,
      providerCustomerId: p.customer_id || null,
      providerSubscriptionId: subscriptionId || null,
      recurring: Boolean(subscriptionId) });
    return sendJson(res, 200, { ok: true, transaction: publicTxn(txn) });
  }

  async function capturePaypal(req, res, user) {
    if (!originOk(req)) return fail(res, 403, 'origin_not_allowed');
    if (!paypalConfigured) return fail(res, 503, 'payment_not_configured');
    const body = await readJson(req);
    const orderId = cleanText(body.orderId, 80);
    if (!orderId) return fail(res, 400, 'order_id_required');
    let txn = await store.getPaymentByProviderOrder('paypal', orderId);
    if (!txn || txn.userId !== user.clerkUserId) return fail(res, 404, 'transaction_not_found');
    if (txn.status === 'paid') return sendJson(res, 200, { ok: true, duplicate: true, transaction: publicTxn(txn) });
    const r = await paypal('/v2/checkout/orders/' + encodeURIComponent(orderId) + '/capture',
      'POST', {}, { 'paypal-request-id': txn.id + '-capture' });
    const unit = r.data?.purchase_units?.[0];
    const capture = unit?.payments?.captures?.[0];
    const amountMinor = capture ? Math.round(parseFloat(capture.amount?.value) * 100) : NaN;
    if (!r.ok || r.data?.status !== 'COMPLETED' || !capture ||
        capture.status !== 'COMPLETED' || amountMinor !== txn.amountMinor ||
        capture.amount?.currency_code !== txn.currency ||
        (unit.custom_id && unit.custom_id !== txn.id)) {
      await markFailed(txn, 'paypal_capture_invalid');
      return fail(res, 400, 'payment_amount_or_status_invalid');
    }
    txn = await markPaid(txn, { providerPaymentId: capture.id,
      providerCustomerId: r.data.payer?.payer_id || null });
    return sendJson(res, 200, { ok: true, transaction: publicTxn(txn) });
  }

  async function verifyPaypalSubscription(req, res, user) {
    if (!originOk(req)) return fail(res, 403, 'origin_not_allowed');
    if (!paypalConfigured) return fail(res, 503, 'payment_not_configured');
    const body = await readJson(req);
    const subscriptionId = cleanText(body.subscriptionId, 80);
    if (!subscriptionId) return fail(res, 400, 'subscription_id_required');
    let txn = await store.getPaymentByProviderOrder('paypal', subscriptionId);
    if (!txn || txn.userId !== user.clerkUserId) return fail(res, 404, 'transaction_not_found');
    const r = await paypal('/v1/billing/subscriptions/' + encodeURIComponent(subscriptionId));
    if (!r.ok || r.data?.status !== 'ACTIVE' ||
        (r.data.custom_id && r.data.custom_id !== txn.id)) {
      return sendJson(res, 202, { ok: true, pending: true,
        providerStatus: r.data?.status || 'unknown', transaction: publicTxn(txn) });
    }
    txn = await markPaid(txn, { providerPaymentId: subscriptionId,
      providerSubscriptionId: subscriptionId, recurring: true,
      periodEnd: r.data.billing_info?.next_billing_time || null });
    return sendJson(res, 200, { ok: true, transaction: publicTxn(txn) });
  }

  // Cancellation downgrades to Starter immediately: paid Pro ends now,
  // paid grants are revoked, and saved QRs fall back to Starter validity
  // (7 days from cancellation) instead of the Pro period end.
  async function endPaidProNow(user) {
    const ts = nowIso();
    if (user.paidProUntil && Date.parse(user.paidProUntil) > now()) {
      user.paidProUntil = ts; await store.upsertUser(user);
    }
    for (const g of await store.grantsForUser(user.clerkUserId)) {
      if (g.source === 'paid' && !g.revokedAt) await store.revokeGrant(g.id);
    }
    try {
      const expSec = Math.floor(now() / 1000) + 7 * 86400;
      for (const q of await store.savedQrsForUser(user.clerkUserId)) {
        if (!q.dest) continue;
        const tool = q.tool === 'builder' ? 'enquiry' : q.tool;
        await store.setQrRenewal({ key: qrStableKey(tool, q.dest), tool,
          expiresAt: expSec, updatedAt: ts, force: true });
      }
    } catch { /* QR fallback must not fail a cancellation */ }
    return ts;
  }

  async function cancelSubscription(req, res, user) {
    if (!originOk(req)) return fail(res, 403, 'origin_not_allowed');
    const body = await readJson(req);
    const reason = cleanText(body.reason, 300) || null;
    const subs = (await store.subscriptionsForUser(user.clerkUserId))
      .filter(s => s.source === 'paid' && s.subscriptionStatus === 'active')
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    const sub = subs[0];
    if (!sub) return fail(res, 404, 'no_active_subscription');
    // Provider cancellation first for true recurring subscriptions; a
    // provider failure must not silently claim cancellation succeeded.
    if (sub.autoRenewal && sub.providerSubscriptionId) {
      try {
        if (sub.paymentProvider === 'razorpay') {
          if (!razorpayConfigured) return fail(res, 503, 'payment_not_configured');
          const r = await razorpay('/subscriptions/' +
            encodeURIComponent(sub.providerSubscriptionId) + '/cancel', 'POST',
            { cancel_at_cycle_end: 0 });
          if (!r.ok) return fail(res, 502, 'provider_cancel_failed');
        } else if (sub.paymentProvider === 'paypal') {
          if (!paypalConfigured) return fail(res, 503, 'payment_not_configured');
          const r = await paypal('/v1/billing/subscriptions/' +
            encodeURIComponent(sub.providerSubscriptionId) + '/cancel', 'POST',
            { reason: reason || 'Customer requested cancellation' });
          if (!r.ok && r.status !== 204) return fail(res, 502, 'provider_cancel_failed');
        }
      } catch { return fail(res, 502, 'provider_cancel_failed'); }
    }
    const cancelledAt = await endPaidProNow(user);
    const updated = store.updateSubscription
      ? await store.updateSubscription(sub.id, { subscriptionStatus: 'cancelled',
          autoRenewal: false, cancelAtPeriodEnd: false, cancelledAt,
          expiryDate: cancelledAt,
          cancellationReason: reason, nextBillingDate: null, updatedAt: nowIso() })
      : Object.assign(sub, { subscriptionStatus: 'cancelled', autoRenewal: false,
          cancelAtPeriodEnd: false, cancelledAt, expiryDate: cancelledAt,
          cancellationReason: reason });
    const txn = (await store.paymentTransactionsForUser(user.clerkUserId))
      .find(t => t.status === 'paid') || { id: sub.id, product: sub.product || 'pro_monthly',
        amountMinor: sub.amountMinor || 0, currency: sub.currency || 'INR',
        provider: sub.paymentProvider || 'manual', providerPaymentId: sub.providerSubscriptionId };
    await notifyPayment(user, txn, 'subscription_cancelled',
      ['Plan: Starter', 'No further charges. Starter QR validity (7 days) and LeadPage branding now apply.']);
    await audit(user.clerkUserId, 'subscription.cancelled', sub.id, { reason });
    return sendJson(res, 200, { ok: true, subscription: publicSub(updated),
      cancelled: true, plan: 'starter',
      message: 'Cancelled. No further charges. Your account is now on Starter.' });
  }

  async function subscriptionView(req, res, user) {
    const [subs, txns, eff] = await Promise.all([
      store.subscriptionsForUser(user.clerkUserId),
      store.paymentTransactionsForUser(user.clerkUserId),
      userService.effective(user)]);
    const sorted = [...subs].sort((a, b) =>
      String(b.createdAt).localeCompare(String(a.createdAt)));
    const paidSub = sorted.find(s => s.source === 'paid') || null;
    const cancelled = paidSub?.subscriptionStatus === 'cancelled';
    return sendJson(res, 200, { ok: true,
      plan: eff.isPro ? 'pro' : 'starter', isPro: eff.isPro,
      cancelled, accessUntil: eff.isPro ? eff.proExpiresAt : null,
      adminAccess: ['admin','super_admin'].includes(user.role),
      manualProAccess: eff.manualPro,
      paidActive: eff.paidActive, manualPro: eff.manualPro,
      proExpiresAt: eff.proExpiresAt, proLifetime: eff.proLifetime,
      effective: { isPro: eff.isPro, paidActive: eff.paidActive,
        manualPro: eff.manualPro, proExpiresAt: eff.proExpiresAt },
      subscription: publicSub(sorted.find(s => s.source === 'paid') || sorted[0] || null),
      subscriptions: sorted.map(publicSub),
      payments: txns.map(publicTxn), transactions: txns.map(publicTxn),
      products: Object.values(PRODUCTS).map(p => ({ id: p.id, name: p.name,
        billing: p.billing, prices: p.prices })),
      providers: { razorpay: { configured: razorpayConfigured, mode: razorpayMode,
          recurringConfigured: Boolean(rz.proPlanId) },
        paypal: { configured: paypalConfigured, mode: pp.mode,
          recurringConfigured: Boolean(pp.proPlanId) } } });
  }

  async function adminRefund(req, res, actor, txnId) {
    const txn = await store.getPaymentTransaction(txnId);
    if (!txn) return fail(res, 404, 'transaction_not_found');
    if (txn.status !== 'paid') return fail(res, 409, 'transaction_not_paid');
    let refundId = null;
    try {
      if (txn.provider === 'razorpay') {
        if (!razorpayConfigured) return fail(res, 503, 'payment_not_configured');
        const r = await razorpay('/payments/' + encodeURIComponent(txn.providerPaymentId) + '/refund',
          'POST', { amount: txn.amountMinor, speed: 'normal',
            notes: { transactionId: txn.id, requestedBy: actor.clerkUserId } });
        if (!r.ok || !r.data?.id) return fail(res, 502, 'provider_refund_failed');
        refundId = r.data.id;
      } else if (txn.provider === 'paypal') {
        if (!paypalConfigured) return fail(res, 503, 'payment_not_configured');
        const r = await paypal('/v2/payments/captures/' +
          encodeURIComponent(txn.providerPaymentId) + '/refund', 'POST',
          { amount: { value: (txn.amountMinor / 100).toFixed(2), currency_code: txn.currency },
            note_to_payer: 'LeadPage Tools refund' },
          { 'paypal-request-id': txn.id + '-refund' });
        if (!r.ok || !r.data?.id) return fail(res, 502, 'provider_refund_failed');
        refundId = r.data.id;
      }
    } catch { return fail(res, 502, 'provider_refund_failed'); }
    const updated = await markRefunded(txn, refundId, txn.amountMinor);
    return sendJson(res, 200, { ok: true, transaction: publicTxn(updated) });
  }

  // ---- webhooks ----
  async function razorpayWebhook(req, res) {
    if (!rz.webhookSecret) return fail(res, 503, 'webhook_not_configured');
    const raw = await readBody(req);
    const signature = req.headers['x-razorpay-signature'] || '';
    if (!safeEqual(signature, hmacHex(rz.webhookSecret, raw))) {
      return fail(res, 400, 'invalid_signature');
    }
    let payload; try { payload = JSON.parse(raw.toString('utf8')); }
    catch { return fail(res, 400, 'invalid_json'); }
    const eventId = req.headers['x-razorpay-event-id'] ||
      'rz:' + payload.event + ':' + (payload.payload?.payment?.entity?.id ||
        payload.payload?.refund?.entity?.id ||
        payload.payload?.subscription?.entity?.id || '') + ':' +
        (payload.created_at || '');
    if (await store.hasWebhookEvent(eventId)) {
      return sendJson(res, 200, { ok: true, duplicate: true });
    }
    const payment = payload.payload?.payment?.entity;
    const link = payload.payload?.payment_link?.entity;
    const subEnt = payload.payload?.subscription?.entity;
    const refund = payload.payload?.refund?.entity;
    const notes = payment?.notes || link?.notes || subEnt?.notes || {};
    let txn = notes.transactionId
      ? await store.getPaymentTransaction(notes.transactionId) : null;
    if (!txn && (subEnt?.id || payment?.subscription_id)) {
      txn = await store.getPaymentByProviderOrder('razorpay',
        subEnt?.id || payment.subscription_id);
    }
    if (!txn && payment?.order_id) {
      txn = await store.getPaymentByProviderOrder('razorpay', payment.order_id);
    }
    const paidEvents = new Set(['payment.captured', 'order.paid',
      'payment_link.paid', 'subscription.charged', 'subscription.activated']);
    let upgraded = null;
    if (paidEvents.has(payload.event)) {
      const amount = payment?.amount ?? link?.amount_paid ?? link?.amount;
      const currency = payment?.currency ?? link?.currency ?? 'INR';
      const status = payment?.status ?? link?.status;
      if (status && !['captured','authorized','paid','active'].includes(status)) {
        return fail(res, 400, 'payment_amount_or_status_invalid');
      }
      if (txn) {
        if (amount !== undefined && (amount !== txn.amountMinor || currency !== txn.currency)) {
          return fail(res, 400, 'payment_amount_or_status_invalid');
        }
        const renewal = payload.event === 'subscription.charged' && txn.status === 'paid' &&
          payment?.id && payment.id !== txn.providerPaymentId;
        if (renewal) {
          // Renewal charge: new transaction row, extends Pro.
          const rtxn = await store.addPaymentTransaction({ ...txn, id: newId('pay'),
            status: 'created', providerPaymentId: null, idempotencyKey: null,
            checkout: null, createdAt: nowIso(), updatedAt: nowIso(),
            paidAt: null, refundStatus: null, refundId: null });
          await markPaid(rtxn, { providerPaymentId: payment.id,
            providerSubscriptionId: subEnt?.id || payment.subscription_id,
            recurring: true, renewal: true,
            periodEnd: subEnt?.current_end ? new Date(subEnt.current_end * 1000).toISOString() : null });
        } else {
          await markPaid(txn, { providerPaymentId: payment?.id || txn.providerPaymentId,
            providerCustomerId: payment?.customer_id || subEnt?.customer_id || null,
            providerSubscriptionId: subEnt?.id || payment?.subscription_id || null,
            recurring: Boolean(subEnt?.id || payment?.subscription_id),
            periodEnd: subEnt?.current_end ? new Date(subEnt.current_end * 1000).toISOString() : null });
        }
      } else if (notes.slug) {
        // Legacy page upgrade via payment link notes.slug.
        const expected = new Set([49900, 99900, 150000]);
        if (!expected.has(amount) || currency !== 'INR') {
          return fail(res, 400, 'payment_amount_or_status_invalid');
        }
        const page = await store.getPage(notes.slug);
        if (page) { await store.updatePagePlan(notes.slug, 'pro'); upgraded = notes.slug; }
      }
    } else if (payload.event === 'payment.failed') {
      if (txn) await markFailed(txn, payment?.error_code || 'payment_failed');
    } else if (['refund.created', 'refund.processed', 'payment.refunded'].includes(payload.event)) {
      const target = txn || (refund?.payment_id
        ? await store.getPaymentByProviderPayment('razorpay', refund.payment_id) : null);
      if (target) await markRefunded(target, refund?.id, refund?.amount);
    } else if (['subscription.cancelled', 'subscription.completed',
        'subscription.halted'].includes(payload.event)) {
      const sub = subEnt?.id
        ? await store.getSubscriptionByProviderRef?.('razorpay', subEnt.id) : null;
      if (sub && store.updateSubscription) {
        await store.updateSubscription(sub.id, {
          subscriptionStatus: payload.event === 'subscription.halted' ? 'past_due' : 'cancelled',
          autoRenewal: false, cancelAtPeriodEnd: false, cancelledAt: nowIso(),
          updatedAt: nowIso() });
      }
    }
    await store.markWebhookEvent(eventId, 'razorpay', payload.event);
    return sendJson(res, 200, { ok: true, upgraded });
  }

  async function paypalWebhook(req, res) {
    if (!paypalConfigured || !pp.webhookId) return fail(res, 503, 'webhook_not_configured');
    const raw = await readBody(req);
    let event; try { event = JSON.parse(raw.toString('utf8')); }
    catch { return fail(res, 400, 'invalid_json'); }
    const verify = await paypal('/v1/notifications/verify-webhook-signature', 'POST', {
      auth_algo: req.headers['paypal-auth-algo'],
      cert_url: req.headers['paypal-cert-url'],
      transmission_id: req.headers['paypal-transmission-id'],
      transmission_sig: req.headers['paypal-transmission-sig'],
      transmission_time: req.headers['paypal-transmission-time'],
      webhook_id: pp.webhookId, webhook_event: event });
    if (!verify.ok || verify.data?.verification_status !== 'SUCCESS') {
      return fail(res, 400, 'invalid_signature');
    }
    const eventId = 'pp:' + (event.id || req.headers['paypal-transmission-id']);
    if (await store.hasWebhookEvent(eventId)) {
      return sendJson(res, 200, { ok: true, duplicate: true });
    }
    const r = event.resource || {};
    const customId = r.custom_id || r.custom || null;
    let txn = customId ? await store.getPaymentTransaction(customId) : null;
    if (!txn && r.billing_agreement_id) {
      txn = await store.getPaymentByProviderOrder('paypal', r.billing_agreement_id);
    }
    if (!txn && r.id) txn = await store.getPaymentByProviderOrder('paypal', r.id);
    if (event.event_type === 'PAYMENT.CAPTURE.COMPLETED') {
      if (txn) {
        const amountMinor = Math.round(parseFloat(r.amount?.value) * 100);
        if (amountMinor !== txn.amountMinor || r.amount?.currency_code !== txn.currency) {
          return fail(res, 400, 'payment_amount_or_status_invalid');
        }
        await markPaid(txn, { providerPaymentId: r.id });
      }
    } else if (event.event_type === 'PAYMENT.SALE.COMPLETED') {
      // Recurring subscription sale.
      if (txn) {
        const amountMinor = Math.round(parseFloat(r.amount?.total) * 100);
        if (Number.isFinite(amountMinor) && amountMinor !== txn.amountMinor) {
          return fail(res, 400, 'payment_amount_or_status_invalid');
        }
        const renewal = txn.status === 'paid' && r.id !== txn.providerPaymentId;
        if (renewal) {
          const rtxn = await store.addPaymentTransaction({ ...txn, id: newId('pay'),
            status: 'created', providerPaymentId: null, idempotencyKey: null,
            checkout: null, createdAt: nowIso(), updatedAt: nowIso(),
            paidAt: null, refundStatus: null, refundId: null });
          await markPaid(rtxn, { providerPaymentId: r.id,
            providerSubscriptionId: r.billing_agreement_id || txn.providerSubscriptionId,
            recurring: true, renewal: true });
        } else {
          await markPaid(txn, { providerPaymentId: r.id,
            providerSubscriptionId: r.billing_agreement_id || txn.providerSubscriptionId,
            recurring: true });
        }
      }
    } else if (event.event_type === 'BILLING.SUBSCRIPTION.ACTIVATED') {
      if (txn) await markPaid(txn, { providerPaymentId: r.id,
        providerSubscriptionId: r.id, recurring: true,
        periodEnd: r.billing_info?.next_billing_time || null });
    } else if (['PAYMENT.CAPTURE.DENIED', 'PAYMENT.CAPTURE.DECLINED'].includes(event.event_type)) {
      if (txn) await markFailed(txn, 'paypal_capture_denied');
    } else if (event.event_type === 'PAYMENT.CAPTURE.REFUNDED') {
      const target = txn || await store.getPaymentByProviderPayment('paypal',
        (r.links || []).find(l => l.rel === 'up')?.href?.split('/').pop());
      if (target) await markRefunded(target, r.id,
        Math.round(parseFloat(r.amount?.value) * 100));
    } else if (['BILLING.SUBSCRIPTION.CANCELLED', 'BILLING.SUBSCRIPTION.SUSPENDED',
        'BILLING.SUBSCRIPTION.EXPIRED'].includes(event.event_type)) {
      const sub = r.id ? await store.getSubscriptionByProviderRef?.('paypal', r.id) : null;
      if (sub && store.updateSubscription) {
        await store.updateSubscription(sub.id, {
          subscriptionStatus: event.event_type.endsWith('SUSPENDED') ? 'past_due'
            : event.event_type.endsWith('EXPIRED') ? 'expired' : 'cancelled',
          autoRenewal: false, cancelAtPeriodEnd: false, cancelledAt: nowIso(),
          updatedAt: nowIso() });
      }
    }
    await store.markWebhookEvent(eventId, 'paypal', event.event_type);
    return sendJson(res, 200, { ok: true });
  }

  async function handle(req, res, url) {
    const path = url.pathname, method = req.method;
    if (path === '/api/payments/config' && method === 'GET') {
      return sendJson(res, 200, { ok: true, baseUrl,
        products: Object.values(PRODUCTS).map(p => ({ id: p.id, name: p.name,
          billing: p.billing, prices: p.prices })),
        providers: {
          razorpay: { configured: razorpayConfigured, mode: razorpayMode,
            keyId: razorpayConfigured ? rz.keyId : null,
            recurringConfigured: Boolean(rz.proPlanId), country: 'IN', currency: 'INR' },
          paypal: { configured: paypalConfigured, mode: pp.mode,
            clientId: paypalConfigured ? pp.clientId : null,
            recurringConfigured: Boolean(pp.proPlanId), currency: 'USD' } },
        taxNote: 'Taxes extra where applicable. The final payable amount shown at checkout is the amount charged for that purchase.' }), true;
    }
    if (path === '/api/webhooks/razorpay' && method === 'POST') {
      await razorpayWebhook(req, res); return true;
    }
    if (path === '/api/webhooks/paypal' && method === 'POST') {
      await paypalWebhook(req, res); return true;
    }
    const adminRefundMatch = path.match(/^\/api\/admin\/payments\/([^/]+)\/refund$/);
    if (adminRefundMatch && method === 'POST') {
      const actor = await userService.requireAdmin(req, res); if (!actor) return true;
      await readJson(req).catch(() => ({}));
      await adminRefund(req, res, actor, decodeURIComponent(adminRefundMatch[1]));
      return true;
    }
    if (path === '/api/admin/payments' && method === 'GET') {
      const actor = await userService.requireAdmin(req, res); if (!actor) return true;
      const txns = store.listPaymentTransactions
        ? await store.listPaymentTransactions() : [];
      const emails = store.listEmailNotifications
        ? await store.listEmailNotifications() : [];
      return sendJson(res, 200, { ok: true, payments: txns.map(publicTxn),
        transactions: txns.map(publicTxn),
        emailNotifications: emails.map(e => ({ id: e.id, recipient: e.recipient,
          subject: e.subject, status: e.status, provider: e.provider,
          error: e.error, attempts: e.attempts, createdAt: e.createdAt,
          sentAt: e.sentAt })) }), true;
    }
    const authed = {
      'POST /api/payments/checkout': createCheckout,
      'POST /api/payments/razorpay/verify': verifyRazorpay,
      'POST /api/payments/paypal/capture': capturePaypal,
      'POST /api/payments/paypal/subscription/verify': verifyPaypalSubscription,
      'GET /api/me/subscription': subscriptionView,
      'POST /api/me/subscription/cancel': cancelSubscription
    }[method + ' ' + path];
    if (authed) {
      const user = await userService.requireUser(req, res); if (!user) return true;
      await authed(req, res, user); return true;
    }
    return false;
  }

  return { handle, notify, activatePro, markPaid, markFailed, markRefunded,
    config: { baseUrl, razorpayConfigured, paypalConfigured, razorpayMode,
      paypalMode: pp.mode } };
}
