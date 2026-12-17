import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';

async function start() {
  const { server, store } = createApp({
    superAdminClerkUserId: 'user_super',
    clerk: { verifyFn: async token => {
      const map = {
        'tok-super': { sub: 'user_super', email: 'owner@example.com' },
        'tok-admin': { sub: 'user_admin', email: 'admin@example.com' },
        'tok-user': { sub: 'user_1', email: 'one@example.com' },
        'tok-user2': { sub: 'user_2', email: 'two@example.com' }
      };
      return map[token] || null;
    } }
  });
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, token, opts = {}) => {
    const r = await fetch(base + path, { ...opts, headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}) } });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  return { server, store, call };
}

test('RBAC: super admin via env id, regular user blocked from admin', async () => {
  const { server, call } = await start();
  try {
    let r = await call('/api/me', 'tok-super');
    assert.equal(r.body.user.role, 'super_admin');
    r = await call('/api/me', 'tok-user');
    assert.equal(r.body.user.role, 'free');
    assert.equal(r.body.user.isPro, false);
    r = await call('/api/admin/users', 'tok-user');
    assert.equal(r.status, 403);
    r = await call('/api/admin/users', null);
    assert.equal(r.status, 401);
    r = await call('/api/admin/overview', 'tok-super');
    assert.equal(r.status, 200);
    assert.equal(r.body.stats.total, 2);
  } finally { server.close(); }
});

test('client cannot self-assign role or plan', async () => {
  const { server, call } = await start();
  try {
    await call('/api/me', 'tok-user');
    const r = await call('/api/me', 'tok-user', { method: 'PATCH',
      body: JSON.stringify({ role: 'super_admin', status: 'active', business: { name: 'Cafe' } }) });
    assert.equal(r.body.user.role, 'free');
    assert.equal(r.body.user.business.name, 'Cafe');
  } finally { server.close(); }
});

test('manual Pro grant with expiry, revoke, audit, separate from paid', async () => {
  const { server, call } = await start();
  try {
    await call('/api/me', 'tok-user');
    let r = await call('/api/admin/users/user_1/grant', 'tok-super', { method: 'POST',
      body: JSON.stringify({ feature: 'pro', duration: '30d' }) });
    assert.equal(r.status, 201);
    assert.equal(r.body.user.isPro, true);
    assert.equal(r.body.user.manualPro, true);
    assert.equal(r.body.user.paidActive, false);
    const grantId = r.body.grant.id;
    r = await call('/api/me', 'tok-user');
    assert.equal(r.body.user.isPro, true);
    r = await call('/api/admin/users/user_1/grant/' + grantId + '/revoke', 'tok-super',
      { method: 'POST', body: '{}' });
    assert.equal(r.body.user.isPro, false);
    r = await call('/api/admin/audit', 'tok-super');
    assert.ok(r.body.entries.some(e => e.action === 'access.granted'));
    assert.ok(r.body.entries.some(e => e.action === 'access.revoked'));
    // expired grant does not count
    r = await call('/api/admin/users/user_1/grant', 'tok-super', { method: 'POST',
      body: JSON.stringify({ feature: 'pro', expiresAt: '2020-01-01T00:00:00Z' }) });
    assert.equal(r.body.user.isPro, false);
  } finally { server.close(); }
});

test('suspension blocks backend, admin cannot modify super admin', async () => {
  const { server, call } = await start();
  try {
    await call('/api/me', 'tok-super');
    await call('/api/me', 'tok-admin');
    await call('/api/me', 'tok-user');
    let r = await call('/api/admin/users/user_admin/role', 'tok-super', { method: 'POST',
      body: JSON.stringify({ role: 'admin' }) });
    assert.equal(r.body.user.role, 'admin');
    r = await call('/api/admin/users/user_super/status', 'tok-admin', { method: 'POST',
      body: JSON.stringify({ status: 'suspended' }) });
    assert.equal(r.status, 403);
    r = await call('/api/admin/users/user_1/status', 'tok-admin', { method: 'POST',
      body: JSON.stringify({ status: 'suspended' }) });
    assert.equal(r.status, 200);
    r = await call('/api/me', 'tok-user');
    assert.equal(r.status, 403);
    assert.equal(r.body.error, 'account_suspended');
  } finally { server.close(); }
});

test('cloud QR sync isolation (IDOR) and guest claim idempotent', async () => {
  const { server, call } = await start();
  try {
    const qr = { id: 'whatsapp', tool: 'whatsapp', biz: 'Cafe', label: 'WhatsApp QR',
      link: 'https://leadpage-tools.vercel.app/q?t=abc123', dest: 'https://wa.me/919999999999',
      expiry: 1999999999, fields: { waBiz: 'Cafe' } };
    let r = await call('/api/me/qrs/claim', 'tok-user', { method: 'POST', body: JSON.stringify({ qrs: [qr] }) });
    assert.equal(r.status, 200);
    r = await call('/api/me/qrs/claim', 'tok-user', { method: 'POST', body: JSON.stringify({ qrs: [qr] }) });
    assert.equal(r.body.qrs.length, 1);
    r = await call('/api/me/qrs', 'tok-user2');
    assert.equal(r.body.qrs.length, 0);
    r = await call('/api/me/qrs/' + encodeURIComponent('user_1:whatsapp'), 'tok-user2', { method: 'DELETE' });
    assert.equal(r.status, 404);
    r = await call('/api/me/qrs', 'tok-user', { method: 'POST',
      body: JSON.stringify({ ...qr, dest: 'javascript:alert(1)' }) });
    assert.equal(r.status, 400);
  } finally { server.close(); }
});

test('email/session/delete require Clerk secret config, not mock success', async () => {
  const { server, call } = await start();
  try {
    await call('/api/me', 'tok-user');
    let r = await call('/api/admin/users/user_1/email', 'tok-super', { method: 'POST',
      body: JSON.stringify({ email: 'new@example.com', confirm: true }) });
    assert.equal(r.status, 503);
    r = await call('/api/admin/users/user_1/sessions/revoke', 'tok-super', { method: 'POST',
      body: JSON.stringify({ confirm: true }) });
    assert.equal(r.status, 503);
    r = await call('/api/admin/users/user_1', 'tok-super', { method: 'DELETE',
      body: JSON.stringify({}) });
    assert.equal(r.status, 400); // confirmation required
  } finally { server.close(); }
});

test('Clerk issuer/JWKS derived from publishable key, no secret or env needed', async () => {
  const { createClerkAuth, issuerFromPublishableKey, DEFAULT_CLERK_PUBLISHABLE_KEY } =
    await import('../src/auth.js');
  assert.equal(issuerFromPublishableKey(DEFAULT_CLERK_PUBLISHABLE_KEY),
    'https://finer-lemming-6773.clerk.accounts.dev');
  const auth = createClerkAuth({});
  assert.equal(auth.configured, true);
  assert.equal(auth.issuer, 'https://finer-lemming-6773.clerk.accounts.dev');
  assert.equal(auth.hasSecret, false);
});

test('real RS256 JWT verified via JWKS; profile from session enables super-admin email', async () => {
  const { generateKeyPairSync, createSign } = await import('node:crypto');
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test-kid', alg: 'RS256', use: 'sig' };
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: 'RS256', kid: 'test-kid', typ: 'JWT' });
  const body = b64({ sub: 'user_owner', iss: 'https://finer-lemming-6773.clerk.accounts.dev',
    iat: now, exp: now + 600 });
  const sig = createSign('RSA-SHA256').update(head + '.' + body)
    .sign(privateKey).toString('base64url');
  const token = head + '.' + body + '.' + sig;
  const fetchFn = async url => url.endsWith('/v1/me')
    ? { ok: true, json: async () => ({ response: { id: 'user_owner', first_name: 'Owner',
        primary_email_address_id: 'em1',
        email_addresses: [{ id: 'em1', email_address: 'owner@example.com',
          verification: { status: 'verified' } }],
        external_accounts: [{ provider: 'oauth_google' }] } }) }
    : { ok: false, json: async () => ({}) };
  const { server, call } = await (async () => {
    const { createApp } = await import('../src/app.js');
    const app = createApp({ superAdminEmail: 'owner@example.com',
      clerk: { jwks: { keys: [jwk] }, fetchFn } });
    await new Promise(r => app.server.listen(0, r));
    const base = 'http://127.0.0.1:' + app.server.address().port;
    return { server: app.server, call: async path => {
      const r = await fetch(base + path, { headers: { authorization: 'Bearer ' + token } });
      return { status: r.status, body: await r.json() }; } };
  })();
  try {
    const r = await call('/api/me');
    assert.equal(r.status, 200);
    assert.equal(r.body.user.email, 'owner@example.com');
    assert.equal(r.body.user.emailVerified, true);
    assert.equal(r.body.user.role, 'super_admin');
    assert.deepEqual(r.body.user.authMethods, ['oauth_google', 'email']);
    const a = await call('/api/admin/overview');
    assert.equal(a.status, 200);
    assert.equal(a.body.stats.active, 1);
  } finally { server.close(); }
});
