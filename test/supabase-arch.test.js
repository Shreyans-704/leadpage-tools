import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createApp } from '../src/app.js';
import { SCHEMA_SQL } from '../src/postgres-store.js';

async function start(extra = {}) {
  const { server, store } = createApp({
    superAdminClerkUserId: 'user_super',
    clerk: { verifyFn: async token => ({
      'tok-super': { sub: 'user_super', email: 'owner@example.com' },
      'tok-user': { sub: 'user_1', email: 'one@example.com' },
      'tok-user2': { sub: 'user_2', email: 'two@example.com' }
    })[token] || null },
    ...extra
  });
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, token, opts = {}) => {
    const r = await fetch(base + path, { ...opts, headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}), ...(opts.headers || {}) } });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  return { server, store, call, base };
}

test('schema has normalized tables, RLS everywhere, no anon policies, additive only', () => {
  for (const t of ['businesses','qr_codes','enquiries','offers','bookings','subscriptions',
    'user_permissions','activity_logs','qr_scans','webhook_events']) {
    assert.match(SCHEMA_SQL, new RegExp(`CREATE TABLE IF NOT EXISTS ${t} \\(`), t);
    assert.match(SCHEMA_SQL, new RegExp(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`), t);
  }
  assert.doesNotMatch(SCHEMA_SQL, /CREATE POLICY/i);
  assert.doesNotMatch(SCHEMA_SQL, /DROP TABLE|DROP COLUMN/i);
  const file = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  for (const t of ['businesses','qr_codes','bookings','qr_scans'])
    assert.match(file, new RegExp(`CREATE TABLE IF NOT EXISTS ${t} \\(`), 'file ' + t);
});

test('businesses/offers/bookings: owner isolation, slot uniqueness, dashboard counts', async () => {
  const { server, store, call } = await start();
  try {
    await call('/api/me', 'tok-user'); await call('/api/me', 'tok-user2');
    let r = await call('/api/me/businesses', 'tok-user', { method: 'POST',
      body: JSON.stringify({ businessName: 'Cafe One', category: 'cafe', website: 'https://example.com' }) });
    assert.equal(r.status, 201);
    const bizId = r.body.business.id;
    r = await call('/api/me/businesses', 'tok-user2');
    assert.equal(r.body.businesses.length, 0);
    r = await call('/api/me/businesses/' + bizId, 'tok-user2', { method: 'DELETE' });
    assert.equal(r.status, 404); // other user cannot touch it
    r = await call('/api/me/offers', 'tok-user', { method: 'POST',
      body: JSON.stringify({ title: 'Haircut', businessId: bizId, originalPrice: 500, discountedPrice: 399 }) });
    assert.equal(r.status, 201);
    const offerId = r.body.offer.id;
    const booking = { offerId, name: 'Cust', phone: '9876543210', date: '2027-01-10', time: '10:00', consent: true };
    r = await call('/api/bookings', null, { method: 'POST', body: JSON.stringify(booking) });
    assert.equal(r.status, 201);
    r = await call('/api/bookings', null, { method: 'POST', body: JSON.stringify(booking) });
    assert.equal(r.status, 409); // same slot taken
    r = await call('/api/me/bookings', 'tok-user');
    assert.equal(r.body.bookings.length, 1);
    r = await call('/api/me/bookings', 'tok-user2');
    assert.equal(r.body.bookings.length, 0);
    r = await call('/api/me/dashboard', 'tok-user');
    assert.equal(r.body.counts.businesses, 1);
    assert.equal(r.body.counts.offers, 1);
    assert.equal(r.body.counts.bookings, 1);
    r = await call('/api/admin/overview', 'tok-super');
    assert.equal(r.body.stats.businesses, 1);
    assert.equal(r.body.stats.bookings, 1);
    assert.equal(store.activityLogs.length > 0, true);
  } finally { server.close(); }
});

test('grant mirrors user_permissions + manual subscription, never paid', async () => {
  const { server, store, call } = await start();
  try {
    await call('/api/me', 'tok-user');
    const r = await call('/api/admin/users/user_1/grant', 'tok-super', { method: 'POST',
      body: JSON.stringify({ feature: 'pro', duration: '30d' }) });
    assert.equal(r.status, 201);
    assert.equal(store.userPermissions[0].accessType, 'manual');
    assert.equal(store.subscriptions[0].source, 'manual');
    assert.equal(store.subscriptions[0].paymentProvider, null);
  } finally { server.close(); }
});

test('clerk webhook: svix verified, idempotent, user sync + delete', async () => {
  const secret = 'whsec_' + Buffer.from('test-secret-key-123456').toString('base64');
  const { server, store, base } = await start({ clerkWebhookSecret: secret });
  try {
    const send = async (id, payload) => {
      const body = JSON.stringify(payload);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64'))
        .update(`${id}.${ts}.${body}`).digest('base64');
      const r = await fetch(base + '/api/webhooks/clerk', { method: 'POST', body, headers: {
        'content-type': 'application/json', 'svix-id': id, 'svix-timestamp': ts,
        'svix-signature': 'v1,' + sig } });
      return { status: r.status, body: await r.json() };
    };
    const created = { type: 'user.created', data: { id: 'user_hook', first_name: 'Hook',
      email_addresses: [{ id: 'e1', email_address: 'hook@example.com', verification: { status: 'verified' } }],
      primary_email_address_id: 'e1' } };
    let r = await send('msg_1', created);
    assert.equal(r.status, 200);
    assert.equal((await store.getUser('user_hook')).email, 'hook@example.com');
    r = await send('msg_1', created);
    assert.equal(r.body.duplicate, true);
    r = await send('msg_2', { type: 'user.deleted', data: { id: 'user_hook' } });
    assert.equal(r.status, 200);
    assert.equal(await store.getUser('user_hook'), null);
    // Bad signature rejected
    const bad = await fetch(base + '/api/webhooks/clerk', { method: 'POST', body: '{}', headers: {
      'content-type': 'application/json', 'svix-id': 'msg_3',
      'svix-timestamp': String(Math.floor(Date.now() / 1000)), 'svix-signature': 'v1,bad' } });
    assert.equal(bad.status, 400);
  } finally { server.close(); }
});

test('clerk webhook without secret is 503, never fake success', async () => {
  const { server, base } = await start();
  try {
    const r = await fetch(base + '/api/webhooks/clerk', { method: 'POST', body: '{}',
      headers: { 'content-type': 'application/json' } });
    assert.equal(r.status, 503);
  } finally { server.close(); }
});
