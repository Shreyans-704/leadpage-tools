import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createApp } from '../src/app.js';
import { buildAnalytics } from '../src/analytics.js';
import { qrStableKey } from '../src/users.js';

const DAY = 86400000;
const now = Date.parse('2026-12-19T12:00:00Z');
const iso = ms => new Date(ms).toISOString();

test('analytics aggregation: funnel, trend, backlog, insights from real events', () => {
  const a = buildAnalytics({ days: 7, now, isPro: false,
    qrs: [
      { id: '1', tool: 'whatsapp', label: 'WhatsApp QR', biz: 'Cafe', key: 'k1', expiry: 0 },
      { id: '2', tool: 'review', label: 'Review QR', biz: 'Cafe', key: 'k2', expiry: 0 },
      { id: '3', tool: 'bio', label: 'Instagram QR', biz: 'Cafe', key: 'k3',
        expiry: Math.floor((now - DAY) / 1000) }
    ],
    scans: [
      { qrKey: 'k1', tool: 'whatsapp', scannedAt: iso(now - DAY), deviceType: 'mobile' },
      { qrKey: 'k1', tool: 'whatsapp', scannedAt: iso(now - DAY), deviceType: 'mobile' },
      { qrKey: 'k2', tool: 'review', scannedAt: iso(now - 2 * DAY), deviceType: 'desktop' },
      { qrKey: 'k1', tool: 'whatsapp', scannedAt: iso(now - 10 * DAY) }
    ],
    enquiries: [
      { customerPhone: '+919999999999', status: 'new', createdAt: iso(now - 2 * DAY) },
      { customerPhone: '+919999999999', status: 'contacted', createdAt: iso(now - DAY) }
    ],
    bookings: [{ customerPhone: '+918888888888', bookingStatus: 'confirmed', createdAt: iso(now - DAY) }],
    orders: [{ customerPhone: '+917777777777', status: 'completed', totalAmount: 499, createdAt: iso(now - DAY) },
      { status: 'cancelled', totalAmount: 999, createdAt: iso(now - DAY) }]
  });
  assert.equal(a.kpis.scans, 3);
  assert.equal(a.kpis.leads, 4);
  assert.equal(a.trend.length, 7);
  assert.equal(a.trend.reduce((s, t) => s + t.scans, 0), 3);
  assert.equal(a.perTool[0].tool, 'whatsapp');
  assert.equal(a.topQr.tool, 'whatsapp');
  assert.equal(a.kpis.waitingEnquiries, 1);
  assert.equal(a.kpis.expiredQrs, 1);
  assert.equal(a.kpis.returningCustomers, 1);
  assert.equal(a.kpis.reviewScans, 1);
  assert.ok(a.insights.some(i => /waiting for a reply/.test(i)));
  assert.ok(a.insights.some(i => /expired/.test(i)));
});

test('analytics aggregation: empty data is honest zeros, no fabricated history', () => {
  const a = buildAnalytics({ days: 30, now, isPro: true });
  assert.equal(a.kpis.scans, 0);
  assert.equal(a.kpis.conversionPct, null);
  assert.equal(a.trend.length, 30);
  assert.equal(a.topQr, null);
  assert.deepEqual(a.insights, []);
});

async function start() {
  const { server, store } = createApp({ clerk: { verifyFn: async token =>
    ({ 'tok-user': { sub: 'user_1', email: 'one@example.com' },
       'tok-pro': { sub: 'user_pro', email: 'pro@example.com' },
       'tok-other': { sub: 'user_2', email: 'two@example.com' } }[token] || null) } });
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, token, opts = {}) => {
    const r = await fetch(base + path, { ...opts, headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}) } });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  return { server, store, call, base };
}

test('GET /api/me/analytics: auth required, Starter scan numbers locked, inbox visible', async () => {
  const { server, store, call } = await start();
  try {
    assert.equal((await call('/api/me/analytics', null)).status, 401);
    await call('/api/me', 'tok-user');
    const dest = 'https://wa.me/919999999999';
    store.putSavedQr({ id: 'user_1:whatsapp', userId: 'user_1', tool: 'whatsapp',
      label: 'WhatsApp QR', biz: 'Cafe', link: '', dest, expiry: 0, fields: {},
      booking: false, createdAt: iso(Date.now()), updatedAt: iso(Date.now()) });
    store.addQrScan({ id: 's1', qrKey: qrStableKey('whatsapp', dest), tool: 'whatsapp',
      scannedAt: iso(Date.now()), deviceType: 'mobile' });
    store.enquiries.push({ id: '11111111-1111-4111-8111-111111111111', userId: 'user_1',
      customerName: 'Asha', customerPhone: '+919999999999', service: 'Cake',
      status: 'new', createdAt: iso(Date.now()), updatedAt: iso(Date.now()) });
    // Another user's enquiry must never leak in.
    store.enquiries.push({ id: '22222222-2222-4222-8222-222222222222', userId: 'user_2',
      customerName: 'Other', customerPhone: '+918888888888', status: 'new',
      createdAt: iso(Date.now()), updatedAt: iso(Date.now()) });

    const r = await call('/api/me/analytics?days=7', 'tok-user');
    assert.equal(r.status, 200);
    assert.equal(r.body.plan, 'starter');
    assert.equal(r.body.analytics.kpis.scans, null);
    assert.equal(r.body.analytics.perQr[0].scans, null);
    assert.deepEqual(r.body.analytics.trend, []);
    assert.equal(r.body.analytics.kpis.enquiries, 1);
    assert.equal(r.body.waiting, 1);
    assert.equal(r.body.inbox.length, 1);
    assert.equal(r.body.inbox[0].name, 'Asha');
  } finally { server.close(); }
});

test('GET /api/me/analytics: Pro sees real scans, trend, conversion', async () => {
  const { server, store, call } = await start();
  try {
    await call('/api/me', 'tok-pro');
    const user = await store.getUser('user_pro');
    user.role = 'pro'; await store.upsertUser(user);
    const dest = 'https://wa.me/919999999999';
    store.putSavedQr({ id: 'user_pro:whatsapp', userId: 'user_pro', tool: 'whatsapp',
      label: 'WhatsApp QR', biz: 'Cafe', link: '', dest, expiry: 0, fields: {},
      booking: false, createdAt: iso(Date.now()), updatedAt: iso(Date.now()) });
    for (let i = 0; i < 4; i++) store.addQrScan({ id: 's' + i,
      qrKey: qrStableKey('whatsapp', dest), tool: 'whatsapp',
      scannedAt: iso(Date.now() - i * 3600000), deviceType: 'mobile' });
    store.enquiries.push({ id: '33333333-3333-4333-8333-333333333333', userId: 'user_pro',
      customerName: 'Ravi', customerPhone: '+917777777777', status: 'new',
      createdAt: iso(Date.now()), updatedAt: iso(Date.now()) });
    const r = await call('/api/me/analytics?days=30', 'tok-pro');
    assert.equal(r.body.plan, 'pro');
    assert.equal(r.body.analytics.kpis.scans, 4);
    assert.equal(r.body.analytics.kpis.conversionPct, 25);
    assert.equal(r.body.analytics.trend.length, 30);
    assert.equal(r.body.analytics.topQr.tool, 'whatsapp');
  } finally { server.close(); }
});

test('page claim links leads into owner inbox; wrong token rejected', async () => {
  const { server, store, call } = await start();
  try {
    const created = await call('/api/pages', null, { method: 'POST', body: JSON.stringify({
      businessName: 'Claim Cafe', whatsappPhone: '+919999999999', slug: 'claim-cafe' }) });
    assert.equal(created.status, 201);
    const bad = await call('/api/me/pages/claim', 'tok-user', { method: 'POST',
      body: JSON.stringify({ slug: 'claim-cafe', ownerToken: 'wrong' }) });
    assert.equal(bad.status, 401);
    const ok = await call('/api/me/pages/claim', 'tok-user', { method: 'POST',
      body: JSON.stringify({ slug: 'claim-cafe', ownerToken: created.body.ownerToken }) });
    assert.equal(ok.status, 200);
    const lead = await call('/api/pages/claim-cafe/enquiries', null, { method: 'POST',
      body: JSON.stringify({ name: 'Meera', phone: '+918888888888',
        service: 'Table', consent: true }) });
    assert.equal(lead.status, 201);
    const r = await call('/api/me/analytics', 'tok-user');
    assert.equal(r.body.inbox.length, 1);
    assert.equal(r.body.inbox[0].name, 'Meera');
    const other = await call('/api/me/analytics', 'tok-other');
    assert.equal(other.body.inbox.length, 0);
    assert.ok(store.pagesForUser('user_1').length === 1);
  } finally { server.close(); }
});

test('analytics page: separate dashboard page, nav linked, no fake numbers', async () => {
  const page = readFileSync(new URL('../public/analytics.html', import.meta.url), 'utf8');
  const dash = readFileSync(new URL('../public/dashboard.html', import.meta.url), 'utf8');
  assert.match(page, /Analytics &amp; inbox/);
  assert.match(page, /\/api\/me\/analytics/);
  assert.match(page, /data-days="7"/);
  assert.match(page, /data-days="30"/);
  assert.match(dash, /href="\/analytics\.html">Analytics</);
  // Clerk scripts are deferred: page must wait for Clerk (like dashboard),
  // not check once and fall through to guest sign-in for signed-in users.
  assert.match(page, /\(function wait\(n\)\{/);
  assert.match(page, /setTimeout\(\(\)=>wait\(n\+1\),150\)/);
  const { server, base } = await start();
  try {
    for (const path of ['/analytics.html', '/dashboard/analytics', '/analytics']) {
      const r = await fetch(base + path);
      assert.equal(r.status, 200, path);
      assert.match(await r.text(), /Analytics &amp; inbox/);
    }
  } finally { server.close(); }
});

test('E2E chain: signed-in QR creation -> public scan -> owner analytics only', async () => {
  const { server, store, call, base } = await start();
  try {
    await call('/api/me', 'tok-pro');
    const user = await store.getUser('user_pro');
    user.role = 'pro'; await store.upsertUser(user);
    // Mint the same token the tools page mints (v/tool/dest/iat/exp/key).
    const dest = 'https://wa.me/919876543210';
    const iat = Math.floor(Date.now() / 1000);
    const payload = { v: 1, tool: 'whatsapp', d: dest, i: iat, e: iat + 7 * 86400,
      k: qrStableKey('whatsapp', dest) };
    const token = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const link = 'https://leadpage-tools.vercel.app/q?t=' + token;
    // 1) Signed-in creation saves QR under the Clerk owner.
    const saved = await call('/api/me/qrs', 'tok-pro', { method: 'POST',
      body: JSON.stringify({ id: 'whatsapp', label: 'WhatsApp QR', biz: 'E2E Cafe',
        link, dest, expiry: payload.e, fields: {} }) });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.qrs[0].userId, 'user_pro');
    // 2) Customer scans the printed QR (public, no auth).
    const scan = await fetch(base + '/q?t=' + token, { redirect: 'manual' });
    assert.equal(scan.status, 302);
    assert.equal(scan.headers.get('location'), dest);
    // 3) Owner analytics reflects exactly that scan.
    const mine = await call('/api/me/analytics?days=7', 'tok-pro');
    assert.equal(mine.body.analytics.kpis.scans, 1);
    assert.equal(mine.body.analytics.perQr[0].scans, 1);
    assert.equal(mine.body.analytics.perTool[0].tool, 'whatsapp');
    // 4) Another signed-in user sees none of it.
    await call('/api/me', 'tok-other');
    const other = await call('/api/me/analytics?days=7', 'tok-other');
    assert.equal(other.body.analytics.kpis.totalQrs, 0);
    assert.equal(other.body.inbox.length, 0);
  } finally { server.close(); }
});
