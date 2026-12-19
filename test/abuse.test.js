import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { readFileSync } from 'node:fs';

function qrKey(tool, dest) {
  const str = tool + '|' + dest; let h1 = 0x811c9dc5, h2 = 5381;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193); h2 = Math.imul(h2, 33) ^ c;
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}
const nowSec = () => Math.floor(Date.now() / 1000);
function qrToken(tool, dest, issued = nowSec()) {
  return Buffer.from(JSON.stringify(
    { v: 1, k: qrKey(tool, dest), tool, d: dest, i: issued, e: issued + 7 * 86400 }),
    'utf8').toString('base64url');
}

async function start() {
  const { server, store } = createApp({
    superAdminClerkUserId: 'user_super',
    clerk: { verifyFn: async token => ({
      'tok-super': { sub: 'user_super', email: 'owner@example.com' },
      'tok-user': { sub: 'user_1', email: 'one@example.com' }
    }[token] || null) }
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
const DEST = 'https://wa.me/919999999999?text=spam';

test('abuse: public report -> admin disables QR -> scan + renew blocked, audit kept', async () => {
  const { server, base, call } = await start();
  try {
    await call('/api/me', 'tok-super');
    const token = qrToken('whatsapp', DEST);
    let r = await fetch(base + '/q?t=' + token, { redirect: 'manual' });
    assert.equal(r.status, 302, 'QR works before report');

    // Report page renders; bad token / bad reason rejected.
    r = await fetch(base + '/report?t=' + token);
    assert.equal(r.status, 200);
    assert.match(await r.text(), /Report this QR/);
    let res = await call('/api/qr/report', null, { method: 'POST',
      body: JSON.stringify({ token: 'garbage', reason: 'spam' }) });
    assert.equal(res.status, 400);
    res = await call('/api/qr/report', null, { method: 'POST',
      body: JSON.stringify({ token, reason: 'nonsense' }) });
    assert.equal(res.status, 400);

    res = await call('/api/qr/report', null, { method: 'POST',
      body: JSON.stringify({ token, reason: 'spam', details: 'bulk messages',
        email: 'victim@example.com' }) });
    assert.equal(res.status, 201);
    const reportId = res.body.reportId;

    // Regular user cannot see reports or block QRs.
    await call('/api/me', 'tok-user');
    assert.equal((await call('/api/admin/reports', 'tok-user')).status, 403);
    assert.equal((await call('/api/admin/qr/block', 'tok-user',
      { method: 'POST', body: '{}' })).status, 403);

    res = await call('/api/admin/reports', 'tok-super');
    assert.equal(res.body.reports.length, 1);
    assert.equal(res.body.reports[0].status, 'open');

    res = await call('/api/admin/qr/block', 'tok-super', { method: 'POST',
      body: JSON.stringify({ key: qrKey('whatsapp', DEST), tool: 'whatsapp', reportId }) });
    assert.equal(res.status, 200);

    r = await fetch(base + '/q?t=' + token, { redirect: 'manual' });
    assert.equal(r.status, 403, 'disabled QR never redirects');
    assert.match(await r.text(), /disabled/);
    res = await call('/q/renew?t=' + token, null, { method: 'POST' });
    assert.equal(res.status, 403, 'disabled QR cannot renew');

    res = await call('/api/admin/reports', 'tok-super');
    assert.equal(res.body.reports[0].status, 'actioned');
    assert.equal(res.body.blocks.length, 1);
    res = await call('/api/admin/audit', 'tok-super');
    const actions = res.body.entries.map(e => e.action);
    assert.ok(actions.includes('qr.reported') && actions.includes('qr.blocked'));

    // Re-enable restores the same QR (still inside its 7 days).
    res = await call('/api/admin/qr/unblock', 'tok-super', { method: 'POST',
      body: JSON.stringify({ key: qrKey('whatsapp', DEST), tool: 'whatsapp' }) });
    assert.equal(res.status, 200);
    r = await fetch(base + '/q?t=' + token, { redirect: 'manual' });
    assert.equal(r.status, 302);
  } finally { server.close(); }
});

test('abuse: suspending a user disables all their QRs; reactivating lifts only those', async () => {
  const { server, base, call } = await start();
  try {
    await call('/api/me', 'tok-super');
    await call('/api/me', 'tok-user');
    const token = qrToken('whatsapp', DEST);
    let r = await call('/api/me/qrs', 'tok-user', { method: 'POST',
      body: JSON.stringify({ tool: 'whatsapp', biz: 'Spam Cafe', dest: DEST,
        link: 'https://leadpage-tools.vercel.app/q?t=' + token,
        expiry: nowSec() + 7 * 86400, fields: {} }) });
    assert.equal(r.status, 200);

    r = await call('/api/admin/users/user_1/status', 'tok-super',
      { method: 'POST', body: JSON.stringify({ status: 'suspended' }) });
    assert.equal(r.body.qrBlocks, 1);
    let scan = await fetch(base + '/q?t=' + token, { redirect: 'manual' });
    assert.equal(scan.status, 403, 'suspended user QR stops redirecting');
    assert.equal((await call('/api/me', 'tok-user')).status, 403);

    r = await call('/api/admin/users/user_1/status', 'tok-super',
      { method: 'POST', body: JSON.stringify({ status: 'active' }) });
    assert.equal(r.body.qrBlocks, 1);
    scan = await fetch(base + '/q?t=' + token, { redirect: 'manual' });
    assert.equal(scan.status, 302, 'reactivation restores QR inside 7 days');
  } finally { server.close(); }
});

test('expiry lock: expired Starter QR cannot be edited/re-saved until Pro', async () => {
  const { server, call } = await start();
  try {
    await call('/api/me', 'tok-super');
    await call('/api/me', 'tok-user');
    const save = expiry => call('/api/me/qrs', 'tok-user', { method: 'POST',
      body: JSON.stringify({ tool: 'whatsapp', biz: 'Cafe', dest: DEST,
        link: 'https://leadpage-tools.vercel.app/q?t=abc123', expiry, fields: {} }) });
    assert.equal((await save(nowSec() - 86400)).status, 200, 'first save stored');
    const locked = await save(nowSec() + 7 * 86400);
    assert.equal(locked.status, 403);
    assert.equal(locked.body.error, 'qr_expired_upgrade_required');
    // Admin grants Pro -> lock lifts.
    await call('/api/admin/users/user_1/grant', 'tok-super',
      { method: 'POST', body: JSON.stringify({ feature: 'pro', duration: '30d' }) });
    assert.equal((await save(nowSec() + 7 * 86400)).status, 200);
  } finally { server.close(); }
});

test('expiry UI: short label beside QR, dashboard countdown + lock', () => {
  const tools = readFileSync(new URL('../public/tools.html', import.meta.url), 'utf8');
  assert.equal((tools.match(/expiry-pill">Valid 7 days only</g) || []).length, 6);
  const dash = readFileSync(new URL('../public/dashboard.html', import.meta.url), 'utf8');
  assert.match(dash, /Valid 7 days only/);
  assert.match(dash, /qrCountdown/);
  assert.match(dash, /Locked until Pro/);
  assert.match(dash, /Upgrade to Pro/);
  const admin = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
  assert.match(admin, /Abuse Reports/);
  assert.match(admin, /Disable all QRs/);
  const terms = readFileSync(new URL('../public/terms.html', import.meta.url), 'utf8');
  assert.match(terms, /Abuse reports and takedowns/);
  assert.match(terms, /valid 7 days only/);
});

test('Analytics: consent-gated, hashed session, admin funnel', async () => {
  const { server, store, call } = await start();
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const post = (body) => fetch(base + '/api/analytics', { method:'POST',
      headers:{'content-type':'application/json'}, body: JSON.stringify(body) });
    // no consent -> rejected, nothing stored
    let r = await post({ type:'page_view', path:'/', sessionId:'a'.repeat(32) });
    assert.equal(r.status, 403);
    assert.equal(store.analyticsEvents.length, 0);
    r = await post({ type:'page_view', path:'/', sessionId:'a'.repeat(32), consent:true });
    assert.equal(r.status, 202);
    r = await post({ type:'tool_click', path:'/', tool:'whatsapp', sessionId:'a'.repeat(32), consent:true });
    assert.equal(r.status, 202);
    r = await post({ type:'signup_completed', path:'/', sessionId:'a'.repeat(32), consent:true });
    assert.equal(r.status, 202);
    r = await post({ type:'evil', path:'/', sessionId:'a'.repeat(32), consent:true });
    assert.equal(r.status, 400);
    // raw session id never stored
    assert.ok(store.analyticsEvents.every(e => e.sessionHash && e.sessionHash !== 'a'.repeat(32)));
    // admin view requires admin; funnel math correct
    const anon = await fetch(base + '/api/admin/analytics');
    assert.equal(anon.status, 401);
    const d = (await call('/api/admin/analytics', 'tok-super')).body;
    assert.equal(d.analytics.last7d.visits, 1);
    assert.equal(d.analytics.last7d.signups, 1);
    assert.equal(d.analytics.last7d.conversionPct, 100);
    assert.equal(d.analytics.last7d.byTool.whatsapp, 1);
    assert.equal(d.analytics.byDay.length, 14);
    // frontend: tracking gated on Accept all, privacy accurate
    const { readFileSync } = await import('node:fs');
    for (const f of ['index.html','tools.html']) {
      const html = readFileSync(new URL('../public/' + f, import.meta.url), 'utf8');
      assert.ok(html.includes('cookieChoice === "accepted"'), f);
      assert.ok(html.includes('signup_completed'), f);
      assert.ok(html.includes('first-party analytics'), f);
      assert.ok(html.includes('/_vercel/insights/script.js'), f);
      assert.ok(html.includes('Vercel Web Analytics'), f);
      assert.ok(!html.includes('no advertising or analytics cookies'), f);
    }
    for (const f of ['about.html','privacy.html','terms.html','menu.html',
        'tools/bio-link.html','tools/menu-qr.html','tools/offer-booking.html']) {
      const html = readFileSync(new URL('../public/' + f, import.meta.url), 'utf8');
      assert.ok(html.includes('<script defer src="/_vercel/insights/script.js"></script>'), f);
    }
    const privacy = readFileSync(new URL('../public/privacy.html', import.meta.url), 'utf8');
    assert.ok(privacy.includes('cookieless aggregate visit counter'));
    assert.ok(privacy.includes('Vercel Web Analytics sets no cookies'));
    const admin = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
    assert.ok(admin.includes('/api/admin/analytics'));
    assert.ok(admin.includes('"Analytics"'));
  } finally { server.close(); }
});
