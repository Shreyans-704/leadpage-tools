import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createApp } from '../src/app.js';
import { routeForCountry, priceFor } from '../src/payments.js';

const RZ_SECRET = 'rz_test_secret';
const RZ_WEBHOOK = 'rz_webhook_secret';
const jsonRes = (data, status = 200) => ({
  ok: status < 300, status,
  json: async () => data, text: async () => JSON.stringify(data)
});

// Fake Razorpay + PayPal. No real sandbox credentials exist yet, so these
// tests prove our server logic only — they are NOT sandbox verification.
function fakeFetch(state) {
  return async (url, opts = {}) => {
    const u = String(url); const method = opts.method || 'GET';
    let body = {}; try { body = opts.body ? JSON.parse(opts.body) : {}; } catch {}
    state.calls.push({ u, method, body });
    if (u.includes('api.razorpay.com/v1/orders') && method === 'POST') {
      if (state.rzOrderStatus) return jsonRes({ error: {} }, state.rzOrderStatus);
      return jsonRes({ id: 'order_' + (++state.seq), amount: body.amount, currency: 'INR' });
    }
    if (u.includes('api.razorpay.com/v1/subscriptions') && method === 'POST' && !u.includes('/cancel'))
      return jsonRes({ id: 'sub_rz_' + (++state.seq), status: 'created' });
    if (u.includes('/cancel') && u.includes('razorpay'))
      return state.cancelFails ? jsonRes({ error: {} }, 400)
        : jsonRes({ id: 'sub_rz_1', status: 'cancelled' });
    if (u.match(/razorpay\.com\/v1\/payments\/[^/]+\/refund/))
      return jsonRes({ id: 'rfnd_1', amount: body.amount, status: 'processed' });
    if (u.includes('api.razorpay.com/v1/payments/'))
      return state.rzPaymentStatus
        ? jsonRes({ error: {} }, state.rzPaymentStatus)
        : jsonRes(state.rzPayment);
    if (u.includes('/v1/oauth2/token'))
      return jsonRes({ access_token: 'pp-token', expires_in: 3600 });
    if (u.includes('/v2/checkout/orders') && u.endsWith('/capture'))
      return jsonRes(state.ppCapture);
    if (u.includes('/v2/checkout/orders') && method === 'POST')
      return jsonRes({ id: 'PPORDER' + (++state.seq), status: 'CREATED',
        links: [{ rel: 'approve', href: 'https://www.sandbox.paypal.com/checkoutnow?token=X' }] });
    if (u.includes('/v1/billing/subscriptions/') && u.endsWith('/cancel'))
      return state.cancelFails ? jsonRes({}, 422) : jsonRes({}, 204);
    if (u.includes('/v1/billing/subscriptions') && method === 'POST')
      return jsonRes({ id: 'I-PPSUB' + (++state.seq), status: 'APPROVAL_PENDING',
        links: [{ rel: 'approve', href: 'https://www.sandbox.paypal.com/webapps/billing/subscriptions?ba_token=Y' }] });
    if (u.includes('/v1/billing/subscriptions/'))
      return jsonRes(state.ppSubscription);
    if (u.includes('/v2/payments/captures/') && u.endsWith('/refund'))
      return jsonRes({ id: 'PPRFND1', status: 'COMPLETED' });
    if (u.includes('/v1/notifications/verify-webhook-signature'))
      return jsonRes({ verification_status: state.ppWebhookOk ? 'SUCCESS' : 'FAILURE' });
    return jsonRes({ error: 'unhandled ' + u }, 404);
  };
}

async function start(payments = {}, supportEmail) {
  const state = { seq: 0, calls: [], cancelFails: false, ppWebhookOk: true,
    rzPayment: { id: 'pay_1', amount: 49900, currency: 'INR', status: 'captured', customer_id: 'cust_1' },
    ppCapture: null, ppSubscription: null };
  const { server, store } = createApp({
    superAdminClerkUserId: 'user_super',
    clerk: { verifyFn: async token => ({
      'tok-super': { sub: 'user_super', email: 'owner@example.com' },
      'tok-user': { sub: 'user_1', email: 'one@example.com' },
      'tok-user2': { sub: 'user_2', email: 'two@example.com' }
    })[token] || null },
    payments: { env: {}, fetchImpl: fakeFetch(state),
      razorpayKeyId: 'rzp_test_123', razorpayKeySecret: RZ_SECRET,
      razorpayWebhookSecret: RZ_WEBHOOK,
      paypalClientId: 'pp-client', paypalClientSecret: 'pp-secret',
      paypalWebhookId: 'WH-1', paypalMode: 'sandbox', ...payments },
    ...(supportEmail ? { supportEmail } : {})
  });
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, token, opts = {}) => {
    const r = await fetch(base + path, { ...opts, headers: {
      'content-type': 'application/json', ...(opts.headers || {}),
      ...(token ? { authorization: 'Bearer ' + token } : {}) } });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const checkout = (token, body) => call('/api/payments/checkout', token,
    { method: 'POST', body: JSON.stringify({ acceptTerms: true, ...body }) });
  await call('/api/me', 'tok-user'); await call('/api/me', 'tok-user2');
  await call('/api/me', 'tok-super');
  return { server, store, base, call, checkout, state };
}
const rzSig = (order, pay) =>
  createHmac('sha256', RZ_SECRET).update(order + '|' + pay).digest('hex');

test('routing: India Razorpay INR, international PayPal USD only', () => {
  assert.deepEqual(routeForCountry('IN'),
    { billingCountry: 'IN', region: 'IN', provider: 'razorpay', currency: 'INR' });
  for (const c of ['US', 'GB', 'DE', 'AE', 'QA']) {
    const r = routeForCountry(c);
    assert.equal(r.provider, 'paypal', c); assert.equal(r.currency, 'USD', c);
  }
  assert.equal(routeForCountry('India'), null);
  assert.equal(routeForCountry(''), null);
  assert.equal(priceFor('pro_monthly', 'IN').amountMinor, 49900);
  assert.equal(priceFor('pro_monthly', 'GB').amountMinor, 1900);
  assert.equal(priceFor('setup', 'IN').amountMinor, 150000);
  assert.equal(priceFor('founding_setup', 'IN').amountMinor, 99900);
  assert.equal(priceFor('nope', 'IN'), null);
});

test('checkout requires auth + terms; not-configured is honest 503', async () => {
  const a = await start();
  try {
    assert.equal((await a.checkout(null,
      { product: 'pro_monthly', billingCountry: 'IN' })).status, 401);
    const noTerms = await a.call('/api/payments/checkout', 'tok-user',
      { method: 'POST', body: JSON.stringify({ product: 'pro_monthly', billingCountry: 'IN' }) });
    assert.equal(noTerms.status, 400);
    assert.equal((await a.checkout('tok-user',
      { product: 'pro_monthly', billingCountry: 'XX1' })).status, 400);
    const cfg = await a.call('/api/payments/config', null);
    assert.equal(cfg.body.providers.razorpay.configured, true);
    assert.equal(cfg.body.providers.razorpay.mode, 'test');
    assert.equal(cfg.body.providers.paypal.mode, 'sandbox');
  } finally { a.server.close(); }
  const b = await start({ razorpayKeyId: '', razorpayKeySecret: '',
    paypalClientId: '', paypalClientSecret: '' });
  try {
    const r = await b.checkout('tok-user', { product: 'pro_monthly', billingCountry: 'IN' });
    assert.equal(r.status, 503);
    assert.equal(r.body.error, 'payment_not_configured');
    assert.equal(r.body.provider, 'razorpay');
    assert.equal(r.body.checkout, undefined);
    const r2 = await b.checkout('tok-user', { product: 'pro_monthly', billingCountry: 'US' });
    assert.equal(r2.body.provider, 'paypal');
    assert.equal((await b.store.listPaymentTransactions()).length, 0);
  } finally { b.server.close(); }
});

test('razorpay one-time Pro: order, signature verify, activation, idempotent', async () => {
  const a = await start();
  try {
    const co = await a.checkout('tok-user',
      { product: 'pro_monthly', billingCountry: 'IN', idempotencyKey: 'idem-key-1' });
    assert.equal(co.status, 201);
    assert.equal(co.body.checkout.recurring, false);
    assert.equal(co.body.checkout.currency, 'INR');
    const orderId = co.body.checkout.orderId;
    const dup = await a.checkout('tok-user',
      { product: 'pro_monthly', billingCountry: 'IN', idempotencyKey: 'idem-key-1' });
    assert.equal(dup.body.duplicate, true);
    // bad signature never activates
    let r = await a.call('/api/payments/razorpay/verify', 'tok-user', { method: 'POST',
      body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: 'pay_1',
        razorpay_signature: 'deadbeef' }) });
    assert.equal(r.status, 400);
    assert.equal((await a.call('/api/me', 'tok-user')).body.user.isPro, false);
    // another user cannot verify someone else's order
    r = await a.call('/api/payments/razorpay/verify', 'tok-user2', { method: 'POST',
      body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: 'pay_1',
        razorpay_signature: rzSig(orderId, 'pay_1') }) });
    assert.equal(r.status, 404);
    // good signature + server fetch match activates
    r = await a.call('/api/payments/razorpay/verify', 'tok-user', { method: 'POST',
      body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: 'pay_1',
        razorpay_signature: rzSig(orderId, 'pay_1') }) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const me = await a.call('/api/me', 'tok-user');
    assert.equal(me.body.user.isPro, true);
    assert.equal(me.body.user.paidActive, true);
    const view = await a.call('/api/me/subscription', 'tok-user');
    assert.equal(view.body.transactions[0].status, 'paid');
    assert.equal(view.body.transactions[0].billingCountry, 'IN');
    assert.equal(view.body.subscriptions.length, 1);
    assert.equal(view.body.subscriptions[0].autoRenewal, false);
    // duplicate verify is idempotent, no double extension
    const expiry1 = view.body.subscriptions[0].expiryDate;
    r = await a.call('/api/payments/razorpay/verify', 'tok-user', { method: 'POST',
      body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: 'pay_1',
        razorpay_signature: rzSig(orderId, 'pay_1') }) });
    assert.equal(r.status, 200);
    const view2 = await a.call('/api/me/subscription', 'tok-user');
    assert.equal(view2.body.subscriptions[0].expiryDate, expiry1);
    // cross-site origin blocked
    r = await a.call('/api/me/subscription/cancel', 'tok-user', { method: 'POST',
      headers: { origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
      body: '{}' });
    assert.equal(r.status, 403);
  } finally { a.server.close(); }
});

test('razorpay verify missing fields 400; provider auth failure 401, never paid', async () => {
  const a = await start();
  try {
    const co = await a.checkout('tok-user', { product: 'pro_monthly', billingCountry: 'IN' });
    const orderId = co.body.checkout.orderId;
    for (const body of [{}, { razorpay_order_id: orderId },
      { razorpay_order_id: orderId, razorpay_payment_id: 'pay_1' },
      { razorpay_payment_id: 'pay_1', razorpay_signature: 'x' }]) {
      const r = await a.call('/api/payments/razorpay/verify', 'tok-user',
        { method: 'POST', body: JSON.stringify(body) });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.error, 'payment_fields_required');
    }
    a.state.rzPaymentStatus = 401;
    const r = await a.call('/api/payments/razorpay/verify', 'tok-user',
      { method: 'POST', body: JSON.stringify({ razorpay_order_id: orderId,
        razorpay_payment_id: 'pay_1', razorpay_signature: rzSig(orderId, 'pay_1') }) });
    assert.equal(r.status, 401);
    assert.equal(r.body.error, 'razorpay_auth_failed');
    assert.equal((await a.call('/api/me', 'tok-user')).body.user.isPro, false);
    // order creation: provider auth failure surfaces as 401, no checkout
    a.state.rzOrderStatus = 401;
    const co2 = await a.checkout('tok-user2', { product: 'setup', billingCountry: 'IN' });
    assert.equal(co2.status, 401);
    assert.equal(co2.body.error, 'razorpay_auth_failed');
    assert.equal(co2.body.checkout, undefined);
    // every INR product price clears Razorpay's 100-paise minimum
    for (const id of ['pro_monthly', 'setup', 'founding_setup'])
      assert.ok(priceFor(id, 'IN').amountMinor >= 100, id);
  } finally { a.server.close(); }
});

test('razorpay amount mismatch on server fetch never activates', async () => {
  const a = await start();
  try {
    a.state.rzPayment = { id: 'pay_9', amount: 100, currency: 'INR', status: 'captured' };
    const co = await a.checkout('tok-user', { product: 'pro_monthly', billingCountry: 'IN' });
    const orderId = co.body.checkout.orderId;
    const r = await a.call('/api/payments/razorpay/verify', 'tok-user', { method: 'POST',
      body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: 'pay_9',
        razorpay_signature: rzSig(orderId, 'pay_9') }) });
    assert.equal(r.status, 400);
    assert.equal((await a.call('/api/me', 'tok-user')).body.user.isPro, false);
  } finally { a.server.close(); }
});

test('paypal order capture verifies amount/custom id; wrong amount fails', async () => {
  const a = await start();
  try {
    const co = await a.checkout('tok-user', { product: 'pro_monthly', billingCountry: 'US' });
    assert.equal(co.status, 201);
    assert.equal(co.body.checkout.provider, 'paypal');
    assert.equal(co.body.checkout.currency, 'USD');
    const txnId = co.body.transaction.id, orderId = co.body.checkout.orderId;
    a.state.ppCapture = { id: orderId, status: 'COMPLETED', payer: { payer_id: 'PAYER1' },
      purchase_units: [{ custom_id: txnId, payments: { captures: [
        { id: 'CAP1', status: 'COMPLETED', amount: { value: '19.00', currency_code: 'USD' } }] } }] };
    // other user cannot capture
    assert.equal((await a.call('/api/payments/paypal/capture', 'tok-user2',
      { method: 'POST', body: JSON.stringify({ orderId }) })).status, 404);
    const r = await a.call('/api/payments/paypal/capture', 'tok-user',
      { method: 'POST', body: JSON.stringify({ orderId }) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await a.call('/api/me', 'tok-user')).body.user.isPro, true);
    // wrong amount
    const co2 = await a.checkout('tok-user2', { product: 'setup', billingCountry: 'GB' });
    a.state.ppCapture = { id: co2.body.checkout.orderId, status: 'COMPLETED',
      purchase_units: [{ custom_id: co2.body.transaction.id, payments: { captures: [
        { id: 'CAP2', status: 'COMPLETED', amount: { value: '1.00', currency_code: 'USD' } }] } }] };
    const r2 = await a.call('/api/payments/paypal/capture', 'tok-user2',
      { method: 'POST', body: JSON.stringify({ orderId: co2.body.checkout.orderId }) });
    assert.equal(r2.status, 400);
  } finally { a.server.close(); }
});

test('setup does not grant Pro; founding grants one month', async () => {
  const a = await start();
  try {
    a.state.rzPayment = { id: 'pay_s', amount: 150000, currency: 'INR', status: 'captured' };
    let co = await a.checkout('tok-user', { product: 'setup', billingCountry: 'IN' });
    let orderId = co.body.checkout.orderId;
    await a.call('/api/payments/razorpay/verify', 'tok-user', { method: 'POST',
      body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: 'pay_s',
        razorpay_signature: rzSig(orderId, 'pay_s') }) });
    assert.equal((await a.call('/api/me', 'tok-user')).body.user.isPro, false);
    a.state.rzPayment = { id: 'pay_f', amount: 99900, currency: 'INR', status: 'captured' };
    co = await a.checkout('tok-user', { product: 'founding_setup', billingCountry: 'IN' });
    orderId = co.body.checkout.orderId;
    await a.call('/api/payments/razorpay/verify', 'tok-user', { method: 'POST',
      body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: 'pay_f',
        razorpay_signature: rzSig(orderId, 'pay_f') }) });
    assert.equal((await a.call('/api/me', 'tok-user')).body.user.isPro, true);
  } finally { a.server.close(); }
});

test('cancel: one-time access till period end; provider failure is honest', async () => {
  const a = await start({ razorpayProPlanId: 'plan_rz_1' });
  try {
    const co = await a.checkout('tok-user', { product: 'pro_monthly', billingCountry: 'IN' });
    assert.equal(co.body.checkout.recurring, true);
    const subId = co.body.checkout.subscriptionId;
    a.state.rzPayment = { id: 'pay_sub', amount: 49900, currency: 'INR', status: 'captured' };
    const sig = createHmac('sha256', RZ_SECRET).update('pay_sub|' + subId).digest('hex');
    const r = await a.call('/api/payments/razorpay/verify', 'tok-user', { method: 'POST',
      body: JSON.stringify({ razorpay_payment_id: 'pay_sub',
        razorpay_subscription_id: subId, razorpay_signature: sig }) });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    let view = await a.call('/api/me/subscription', 'tok-user');
    assert.equal(view.body.subscriptions[0].autoRenewal, true);
    a.state.cancelFails = true;
    let c = await a.call('/api/me/subscription/cancel', 'tok-user',
      { method: 'POST', body: JSON.stringify({ reason: 'test' }) });
    assert.equal(c.status, 502);
    view = await a.call('/api/me/subscription', 'tok-user');
    assert.equal(view.body.subscriptions[0].subscriptionStatus, 'active');
    a.state.cancelFails = false;
    c = await a.call('/api/me/subscription/cancel', 'tok-user',
      { method: 'POST', body: JSON.stringify({ reason: 'Too expensive' }) });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    assert.ok(c.body.accessUntil);
    view = await a.call('/api/me/subscription', 'tok-user');
    assert.equal(view.body.subscriptions[0].subscriptionStatus, 'cancelled');
    assert.equal(view.body.subscriptions[0].autoRenewal, false);
    assert.equal(view.body.subscriptions[0].cancelAtPeriodEnd, true);
    // still Pro until period end, clearly cancelled in the view
    const meAfter = (await a.call('/api/me', 'tok-user')).body.user;
    assert.equal(meAfter.isPro, true);
    // single source of truth: main dashboard header/Plan & access use /api/me
    assert.equal(meAfter.subscriptionCancelled, true);
    assert.equal(meAfter.accessUntil, view.body.accessUntil);
    assert.equal(meAfter.planAfterAccessEnds, 'starter');
    assert.equal(view.body.cancelled, true);
    assert.ok(view.body.accessUntil);
    assert.equal(view.body.planAfterAccessEnds, 'starter');
    // cancellation email recorded with access-until (dedupe log)
    const emails = a.store.emailNotifications.filter(e =>
      e.subject.includes('cancelled'));
    assert.equal(emails.length, 1);
  } finally { a.server.close(); }
});

test('razorpay webhook: signature, duplicate, refund revokes', async () => {
  const a = await start();
  try {
    const co = await a.checkout('tok-user', { product: 'pro_monthly', billingCountry: 'IN' });
    const txnId = co.body.transaction.id;
    const payload = JSON.stringify({ event: 'payment.captured', created_at: 1766000000,
      payload: { payment: { entity: { id: 'pay_wh', order_id: co.body.checkout.orderId,
        amount: 49900, currency: 'INR', status: 'captured',
        notes: { transactionId: txnId } } } } });
    const post = (body, sig) => fetch(a.base + '/api/webhooks/razorpay', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-razorpay-signature': sig,
        'x-razorpay-event-id': 'evt_1' }, body });
    assert.equal((await post(payload, 'bad')).status, 400);
    const sig = createHmac('sha256', RZ_WEBHOOK).update(payload).digest('hex');
    assert.equal((await post(payload, sig)).status, 200);
    assert.equal((await a.call('/api/me', 'tok-user')).body.user.isPro, true);
    const dup = await (await post(payload, sig)).json();
    assert.equal(dup.duplicate, true);
    // refund webhook revokes paid Pro
    const refund = JSON.stringify({ event: 'refund.processed', created_at: 1766000100,
      payload: { refund: { entity: { id: 'rfnd_wh', payment_id: 'pay_wh', amount: 49900 } },
        payment: { entity: { id: 'pay_wh', amount: 49900, currency: 'INR',
          notes: { transactionId: txnId } } } } });
    const rsig = createHmac('sha256', RZ_WEBHOOK).update(refund).digest('hex');
    const rr = await fetch(a.base + '/api/webhooks/razorpay', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-razorpay-signature': rsig,
        'x-razorpay-event-id': 'evt_2' }, body: refund });
    assert.equal(rr.status, 200);
    assert.equal((await a.call('/api/me', 'tok-user')).body.user.paidActive, false);
    const view = await a.call('/api/me/subscription', 'tok-user');
    assert.equal(view.body.transactions[0].status, 'refunded');
  } finally { a.server.close(); }
});

test('paypal webhook: verification failure rejected, capture completes, duplicate ignored', async () => {
  const a = await start();
  try {
    const co = await a.checkout('tok-user', { product: 'pro_monthly', billingCountry: 'US' });
    const txnId = co.body.transaction.id;
    const event = { id: 'WH-EVT-1', event_type: 'PAYMENT.CAPTURE.COMPLETED',
      resource: { id: 'CAPWH', status: 'COMPLETED', custom_id: txnId,
        amount: { value: '19.00', currency_code: 'USD' } } };
    const post = () => fetch(a.base + '/api/webhooks/paypal', { method: 'POST',
      headers: { 'content-type': 'application/json',
        'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': 'https://api.paypal.com/cert',
        'paypal-transmission-id': 't1', 'paypal-transmission-sig': 'sig',
        'paypal-transmission-time': new Date().toISOString() },
      body: JSON.stringify(event) });
    a.state.ppWebhookOk = false;
    assert.equal((await post()).status, 400);
    assert.equal((await a.call('/api/me', 'tok-user')).body.user.isPro, false);
    a.state.ppWebhookOk = true;
    assert.equal((await post()).status, 200);
    assert.equal((await a.call('/api/me', 'tok-user')).body.user.isPro, true);
    const dup = await (await post()).json();
    assert.equal(dup.duplicate, true);
  } finally { a.server.close(); }
});

test('admin payments list + refund; regular user blocked', async () => {
  const a = await start();
  try {
    const co = await a.checkout('tok-user', { product: 'pro_monthly', billingCountry: 'IN' });
    const orderId = co.body.checkout.orderId;
    await a.call('/api/payments/razorpay/verify', 'tok-user', { method: 'POST',
      body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: 'pay_1',
        razorpay_signature: rzSig(orderId, 'pay_1') }) });
    assert.equal((await a.call('/api/admin/payments', 'tok-user')).status, 403);
    assert.equal((await a.call('/api/admin/payments', null)).status, 401);
    const list = await a.call('/api/admin/payments', 'tok-super');
    assert.equal(list.status, 200);
    assert.equal(list.body.transactions.length, 1);
    const r = await a.call('/api/admin/payments/' + co.body.transaction.id + '/refund',
      'tok-super', { method: 'POST', body: '{}' });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal((await a.call('/api/me', 'tok-user')).body.user.paidActive, false);
  } finally { a.server.close(); }
});

test('email notifications dedupe and record not-configured honestly', async () => {
  const sent = [];
  const a = await start({}, { env: { RESEND_API_KEY: 're_test', SUPPORT_FROM_EMAIL: 'support@example.com' },
    fetchImpl: async (url, opts) => { sent.push(JSON.parse(opts.body)); return jsonRes({ id: 'em1' }); } });
  try {
    const co = await a.checkout('tok-user', { product: 'pro_monthly', billingCountry: 'IN' });
    const orderId = co.body.checkout.orderId;
    const verify = () => a.call('/api/payments/razorpay/verify', 'tok-user', { method: 'POST',
      body: JSON.stringify({ razorpay_order_id: orderId, razorpay_payment_id: 'pay_1',
        razorpay_signature: rzSig(orderId, 'pay_1') }) });
    await verify(); await verify();
    const subjects = sent.map(m => m.subject);
    assert.equal(subjects.filter(s => /Payment successful/.test(s)).length, 1);
    assert.ok(sent[0].text.includes('LeadPage Tools'));
    assert.ok(sent[0].text.includes('shreyansjaiswalgskills704@gmail.com'));
  } finally { a.server.close(); }
});

test('about/contact page, footer, checkout and legal markers; no invented business info', async () => {
  const a = await start();
  try {
    const get = async p => { const r = await fetch(a.base + p);
      return { status: r.status, text: await r.text(),
        csp: r.headers.get('content-security-policy') || '' }; };
    const contact = await get('/about');
    assert.equal(contact.status, 200);
    const moved = await fetch(a.base + '/contact', { redirect: 'manual' });
    assert.equal(moved.status, 301);
    assert.equal(moved.headers.get('location'), '/about#contact');
    for (const s of ['Get in Touch',
      "Have a question, need assistance, or experiencing an issue with LeadPage?",
      'Technical Issue / Bug Report', 'Payment &amp; Subscription Issues',
      'Account &amp; Login Issues', 'QR Code Issues', 'Feature Request',
      'General Enquiry', 'Operated By:</b> Shreyans Jaiswal',
      'Within 2 business days', '2026 LeadPage Tools. All rights reserved.'])
      assert.ok(contact.text.includes(s), s);
    const home = await get('/');
    for (const s of ['>Product<', '>Company<', '>Legal<', '>Support<',
      'Refund &amp; Cancellation', 'Cookie Policy', 'Grievance Redressal',
      '2026 LeadPage Tools. All rights reserved.', 'Billing country',
      'Razorpay (India, INR)', 'PayPal (international, USD)',
      '₹499', '$19', '₹1,500', '₹999 + first month of Pro included',
      'href="/about#contact"', 'href="/about">About</a>'])
      assert.ok(home.text.includes(s), s);
    assert.ok(!home.text.includes('No payment today'));
    assert.ok(home.csp.includes('checkout.razorpay.com'));
    // Meta CSP is enforced in addition to the header: it must allow Razorpay too,
    // and checkout.js loads via a static script tag (Razorpay Standard Checkout).
    const metaCsp = (home.text.match(/http-equiv="Content-Security-Policy" content="([^"]*)"/) || [])[1] || '';
    assert.ok(metaCsp.includes('script-src') && metaCsp.includes('https://checkout.razorpay.com'),
      'meta CSP allows checkout.js');
    assert.ok(home.text.includes('<script src="https://checkout.razorpay.com/v1/checkout.js"></script>'),
      'static checkout.js tag');
    assert.ok(!home.text.includes('loadRazorpay'), 'no dynamic Razorpay loader');
    for (const s of ['checkout.razorpay.com/v1/checkout.js', 'ondismiss',
      'payment.failed', '/api/payments/razorpay/verify',
      'Checkout closed. Nothing was charged.'])
      assert.ok(home.text.includes(s), s);
    assert.ok(!home.text.includes('RAZORPAY_KEY_SECRET'));
    const dash = await get('/dashboard/subscription');
    assert.equal(dash.status, 200);
    for (const s of ['id="subscription"', 'Payment history', 'Cancel subscription',
      'access continues until the end of the paid period'])
      assert.ok(dash.text.includes(s), s);
    assert.ok(dash.text.includes('t.status==="paid"||t.status==="refunded"'), 'history shows completed only');
    assert.ok(!dash.text.includes('Receipt: keep the provider'), 'no receipt clutter');
    assert.ok(!dash.text.includes('Transaction ${esc(t.providerPaymentId'), 'no transaction IDs in history');
    const terms = await get('/terms.html');
    for (const s of ['Razorpay', 'PayPal', '₹499/month', '$19/month',
      '7–10 business days', 'Operated by <b>Shreyans Jaiswal</b>'])
      assert.ok(terms.text.includes(s), s);
    const privacy = await get('/privacy.html');
    for (const s of ['Razorpay', 'PayPal', 'Clerk', 'Supabase', 'Vercel',
      'never receive or store card numbers'])
      assert.ok(privacy.text.includes(s), s);
    for (const html of [contact.text, home.text, terms.text, privacy.text]) {
      assert.ok(!/GSTIN|CIN|Private Limited|LLP/.test(html.replace(/no registered/gi, '')),
        'no invented registration');
    }
    const robots = await get('/robots.txt');
    assert.ok(robots.text.includes('Sitemap: https://leadpage-tools.vercel.app/sitemap.xml'));
    const sitemap = await get('/sitemap.xml');
    assert.ok(sitemap.text.includes('/about'));
    assert.ok(!sitemap.text.includes('/contact</loc>'));
  } finally { a.server.close(); }
});

test('postgres schema carries payment tables, RLS and category check', () => {
  const schema = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  const store = readFileSync(new URL('../src/postgres-store.js', import.meta.url), 'utf8');
  for (const s of ['payment_transactions', 'email_notifications',
    'ALTER TABLE payment_transactions ENABLE ROW LEVEL SECURITY',
    'ALTER TABLE email_notifications ENABLE ROW LEVEL SECURITY',
    "'QR Code Issues'", 'provider_subscription_id', 'cancel_at_period_end',
    'billing_country', 'idx_payments_user_idem']) {
    assert.ok(schema.includes(s), 'schema: ' + s);
    assert.ok(store.includes(s), 'store: ' + s);
  }
});

test('pipeline states: starter -> pro -> cancelled until date -> starter', async () => {
  const a = await start();
  try {
    // new user, no subscription: Starter
    let me = (await a.call('/api/me', 'tok-user')).body.user;
    assert.equal(me.isPro, false);
    assert.equal(me.subscriptionCancelled, false);
    // buys Pro (one-time month, no recurring plan configured)
    const co = await a.checkout('tok-user', { product: 'pro_monthly', billingCountry: 'IN' });
    const orderId = co.body.checkout.orderId;
    const sig = createHmac('sha256', RZ_SECRET)
      .update(orderId + '|pay_1').digest('hex');
    const v = await a.call('/api/payments/razorpay/verify', 'tok-user',
      { method: 'POST', body: JSON.stringify({ razorpay_order_id: orderId,
        razorpay_payment_id: 'pay_1', razorpay_signature: sig }) });
    assert.equal(v.status, 200, JSON.stringify(v.body));
    me = (await a.call('/api/me', 'tok-user')).body.user;
    assert.equal(me.isPro, true);
    assert.equal(me.subscriptionCancelled, false);
    // cancels: Pro (cancelled) until access date, then Starter
    const c = await a.call('/api/me/subscription/cancel', 'tok-user',
      { method: 'POST', body: JSON.stringify({}) });
    assert.equal(c.status, 200, JSON.stringify(c.body));
    me = (await a.call('/api/me', 'tok-user')).body.user;
    assert.equal(me.isPro, true);
    assert.equal(me.subscriptionCancelled, true);
    assert.ok(Date.parse(me.accessUntil) > Date.now());
    assert.equal(me.planAfterAccessEnds, 'starter');
    // expired: period passes -> Starter
    const user = await a.store.getUser('user_1');
    user.paidProUntil = new Date(Date.now() - 86400000).toISOString();
    await a.store.upsertUser(user);
    const sub = a.store.subscriptions.find(s => s.userId === 'user_1');
    sub.expiryDate = user.paidProUntil;
    me = (await a.call('/api/me', 'tok-user')).body.user;
    assert.equal(me.isPro, false);
    assert.equal(me.subscriptionCancelled, true);
    assert.ok(Date.parse(me.accessUntil) < Date.now());
    // dashboard + tools branding markers: Starter shows, Pro hides
    const dash = readFileSync(new URL('../public/dashboard.html', import.meta.url), 'utf8');
    assert.ok(dash.includes('Pro (cancelled)'));
    assert.ok(dash.includes('Made with LeadPage Tools'));
    assert.ok(!dash.includes('Enquiry inbox & follow-up'));
    const tools = readFileSync(new URL('../public/tools.html', import.meta.url), 'utf8');
    assert.equal((tools.match(/class="madewith"/g) || []).length, 6);
    assert.ok(tools.includes('if (!window.__lpPro)'));
  } finally { a.server.close(); }
});
