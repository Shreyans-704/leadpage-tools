import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createApp } from '../src/app.js';

// Enquiry QR customer flow: scan opens a real form page (not wa.me),
// submission persists to the signed-in owner's inbox, survives reload.

function qrKey(tool, dest) {
  const str = tool + '|' + dest; let h1 = 0x811c9dc5, h2 = 5381;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193); h2 = Math.imul(h2, 33) ^ c;
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}
const nowSec = () => Math.floor(Date.now() / 1000);
function enquiryToken(dest, issued, extra = {}) {
  const payload = { v: 1, k: qrKey('enquiry', dest), tool: 'enquiry', d: dest,
    i: issued, e: issued + 7 * 86400, ...extra };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

async function start() {
  const { server, store } = createApp({
    publicDir: join(process.cwd(), 'public'),
    clerk: { verifyFn: async token =>
      token === 'tok-owner' ? { sub: 'user_owner', email: 'owner@example.com' } : null }
  });
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, token, opts = {}) => {
    const r = await fetch(base + path, { ...opts, headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}) } });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  return { server, store, base, call };
}

const DEST = 'https://wa.me/919876500001?text=Hi%20Demo%20Machinery%20Vadodara!%20I%20have%20an%20enquiry.';
const EXTRA = { b: 'Demo Machinery Vadodara',
  sv: [{ n: 'Machine enquiry', p: 'Price on request' }, { n: 'Service visit', p: '' }] };

async function seedOwner(call) {
  await call('/api/me', 'tok-owner');
  const token = enquiryToken(DEST, nowSec(), EXTRA);
  const r = await call('/api/me/qrs', 'tok-owner', { method: 'POST',
    body: JSON.stringify({ id: 'builder', tool: 'builder', label: 'Enquiry page QR',
      biz: 'Demo Machinery Vadodara',
      link: 'https://leadpage-tools.vercel.app/q?t=' + token, dest: DEST,
      expiry: nowSec() + 7 * 86400,
      fields: { bBiz: 'Demo Machinery Vadodara', bPhone: '+91 98765 00001' } }) });
  assert.equal(r.status, 200);
  return token;
}

test('enquiry QR scan opens customer form page, not WhatsApp redirect', async () => {
  const { server, base, call } = await start();
  try {
    const token = await seedOwner(call);
    const res = await fetch(base + '/q?t=' + token, { redirect: 'manual' });
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Demo Machinery Vadodara/);
    assert.match(html, /Machine enquiry/);
    assert.match(html, /Your name/);
    assert.match(html, /Company \/ shop/);
    assert.match(html, /WhatsApp number/);
    assert.match(html, /City/);
    assert.match(html, /What are you interested in/);
    assert.match(html, /Your requirement/);
    assert.match(html, /Send enquiry/);
    assert.match(html, /Message on WhatsApp/); // secondary option
    assert.match(html, /Made with LeadPage Tools/); // Starter branding
  } finally { server.close(); }
});

test('customer form lists "Something else" exactly once', async () => {
  const { server, base, call } = await start();
  try {
    await call('/api/me', 'tok-owner');
    for (const sv of [
      [{ n: 'Machine enquiry', p: '' }, { n: 'Something else', p: 'Included' }],
      [{ n: 'Machine enquiry', p: '' }, { n: ' something ELSE ', p: '' }],
      [{ n: 'Machine enquiry', p: '' }]
    ]) {
      const token = enquiryToken(DEST, nowSec(), { b: 'Demo Machinery Vadodara', sv });
      const html = await (await fetch(base + '/q?t=' + token)).text();
      const options = html.match(/<option value="Something else">Something else<\/option>/g) || [];
      assert.equal(options.length, 1);
    }
  } finally { server.close(); }
});

test('enquiry submission persists to owner inbox and survives reload', async () => {
  const { server, base, call } = await start();
  try {
    const token = await seedOwner(call);
    const submit = await call('/api/qr/enquiries', null, { method: 'POST',
      body: JSON.stringify({ token, name: 'Test Customer', company: 'Test Traders',
        phone: '9812345678', city: 'Vadodara', service: 'Machine enquiry',
        message: 'Need a quotation (TEST)', consent: true }) });
    assert.equal(submit.status, 201);

    const inbox = await call('/api/me/enquiries', 'tok-owner');
    assert.equal(inbox.body.enquiries.length, 1);
    const lead = inbox.body.enquiries[0];
    assert.equal(lead.customerName, 'Test Customer');
    assert.equal(lead.customerPhone, '+919812345678');
    assert.equal(lead.company, 'Test Traders');
    assert.equal(lead.city, 'Vadodara');
    assert.equal(lead.service, 'Machine enquiry');
    assert.equal(lead.message, 'Need a quotation (TEST)');
    assert.equal(lead.source, 'Enquiry page');
    assert.equal(lead.status, 'new');

    // Dashboard + analytics counts/inbox read the same persisted lead.
    const dash = await call('/api/me/dashboard', 'tok-owner');
    assert.equal(dash.body.counts.enquiries, 1);
    const analytics = await call('/api/me/analytics?days=30', 'tok-owner');
    assert.equal(analytics.body.analytics.kpis.enquiries, 1);
    assert.equal(analytics.body.inbox.length, 1);
    assert.match(analytics.body.inbox[0].detail, /Machine enquiry/);
    assert.match(analytics.body.inbox[0].detail, /Test Traders/);

    // Reload: still there. Mark contacted persists too.
    const patch = await call('/api/me/enquiries/' + lead.id, 'tok-owner',
      { method: 'PATCH', body: JSON.stringify({ status: 'contacted' }) });
    assert.equal(patch.status, 200);
    const again = await call('/api/me/enquiries', 'tok-owner');
    assert.equal(again.body.enquiries.length, 1);
    assert.equal(again.body.enquiries[0].status, 'contacted');
    void base;
  } finally { server.close(); }
});

test('enquiry submission guards: consent, phone, service, duplicate, honeypot', async () => {
  const { server, call } = await start();
  try {
    const token = await seedOwner(call);
    const post = body => call('/api/qr/enquiries', null,
      { method: 'POST', body: JSON.stringify({ token, ...body }) });
    assert.equal((await post({ name: 'A', phone: '9812345678' })).body.error,
      'consent_required');
    assert.equal((await post({ name: 'A', phone: '123', consent: true })).status, 400);
    assert.equal((await post({ name: 'A', phone: '9812345678',
      service: 'Not a service', consent: true })).body.error, 'service_invalid');
    const honeypot = await post({ name: 'Bot', phone: '9812345678',
      consent: true, website: 'http://spam.example' });
    assert.equal(honeypot.status, 202);
    const ok = await post({ name: 'Asha', phone: '9812345678',
      service: 'Service visit', consent: true });
    assert.equal(ok.status, 201);
    const dup = await post({ name: 'Asha', phone: '+91 98123 45678',
      service: 'Service visit', consent: true });
    assert.equal(dup.status, 409);
    const inbox = await call('/api/me/enquiries', 'tok-owner');
    assert.equal(inbox.body.enquiries.length, 1); // honeypot stored nothing
  } finally { server.close(); }
});

test('expired enquiry QR shows expired page and rejects submission', async () => {
  const { server, base, call } = await start();
  try {
    await call('/api/me', 'tok-owner');
    const old = enquiryToken(DEST, nowSec() - 8 * 86400, EXTRA);
    const res = await fetch(base + '/q?t=' + old, { redirect: 'manual' });
    assert.equal(res.status, 410);
    assert.match(await res.text(), /expired/);
    const submit = await call('/api/qr/enquiries', null, { method: 'POST',
      body: JSON.stringify({ token: old, name: 'A', phone: '9812345678',
        service: 'Machine enquiry', consent: true }) });
    assert.equal(submit.status, 410);
    assert.equal(submit.body.error, 'qr_expired');
  } finally { server.close(); }
});

test('malformed enquiry display data in token is rejected', async () => {
  const { server, base } = await start();
  try {
    const bad = enquiryToken(DEST, nowSec(), { b: 'X'.repeat(200) });
    assert.equal((await fetch(base + '/q?t=' + bad)).status, 400);
    const badSv = enquiryToken(DEST, nowSec(), { sv: [{ n: 42 }] });
    assert.equal((await fetch(base + '/q?t=' + badSv)).status, 400);
  } finally { server.close(); }
});
