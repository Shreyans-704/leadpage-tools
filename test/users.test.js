import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';
import { readFileSync } from 'node:fs';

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
    // Delete own QR: stays gone on re-read (refresh), no resurrection.
    r = await call('/api/me/qrs/' + encodeURIComponent('user_1:whatsapp'), 'tok-user', { method: 'DELETE' });
    assert.equal(r.status, 200);
    r = await call('/api/me/qrs', 'tok-user');
    assert.equal(r.body.qrs.length, 0);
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

test('URL tampering: anon/regular cannot reach admin data or other users', async () => {
  const { server, call } = await start();
  try {
    await call('/api/me', 'tok-super');
    await call('/api/me', 'tok-user');
    await call('/api/me', 'tok-user2');
    // Every admin read + mutation, with a real target id in the URL,
    // must 401 signed-out and 403 for a regular signed-in user.
    const adminCalls = [
      ['/api/admin/overview', {}],
      ['/api/admin/users', {}],
      ['/api/admin/users?q=one@example.com', {}],
      ['/api/admin/users/user_1', {}],
      ['/api/admin/users/user_super', {}],
      ['/api/admin/audit', {}],
      ['/api/admin/subscriptions', {}],
      ['/api/admin/users/user_1/role', { method: 'POST', body: '{"role":"super_admin"}' }],
      ['/api/admin/users/user_1/status', { method: 'POST', body: '{"status":"active"}' }],
      ['/api/admin/users/user_1/grant', { method: 'POST', body: '{"feature":"pro"}' }],
      ['/api/admin/users/user_1/email', { method: 'POST', body: '{"email":"x@example.com","confirm":true}' }],
      ['/api/admin/users/user_1/sessions/revoke', { method: 'POST', body: '{"confirm":true}' }],
      ['/api/admin/users/user_1', { method: 'DELETE', body: '{"confirm":true}' }]
    ];
    for (const [path, opts] of adminCalls) {
      let r = await call(path, null, opts);
      assert.equal(r.status, 401, 'anon ' + path);
      assert.equal(r.body.users, undefined);
      assert.equal(r.body.user, undefined);
      r = await call(path, 'tok-user2', opts);
      assert.equal(r.status, 403, 'regular ' + path);
      assert.equal(r.body.users, undefined);
      assert.equal(r.body.user, undefined);
    }
    // Forged/unknown bearer tokens get nothing.
    let r = await call('/api/admin/users', 'tok-forged');
    assert.equal(r.status, 401);
    r = await call('/api/me', 'user_1'); // raw user id is not a token
    assert.equal(r.status, 401);
    // User-id injection via query/body/path on /api/me is ignored:
    // identity comes only from the verified token subject.
    r = await call('/api/me?userId=user_1&clerkUserId=user_super', 'tok-user2');
    assert.equal(r.body.user.clerkUserId, 'user_2');
    assert.equal(r.body.user.role, 'free');
    r = await call('/api/me', 'tok-user2', { method: 'PATCH',
      body: JSON.stringify({ clerkUserId: 'user_1', userId: 'user_super', role: 'admin' }) });
    assert.equal(r.body.user.clerkUserId, 'user_2');
    assert.equal(r.body.user.role, 'free');
    // Writing a QR with someone else's userId still lands on the caller.
    const qr = { tool: 'menu', biz: 'Mine', userId: 'user_1',
      link: 'https://leadpage-tools.vercel.app/q?t=xyz789', dest: '', fields: {} };
    r = await call('/api/me/qrs', 'tok-user2', { method: 'POST', body: JSON.stringify(qr) });
    assert.equal(r.body.qrs[0].userId, 'user_2');
    assert.equal(r.body.qrs[0].id, 'user_2:menu');
    r = await call('/api/me/qrs', 'tok-user');
    assert.equal(r.body.qrs.length, 0);
    // Encoded/traversal variants do not route around the checks.
    for (const path of ['/api/admin%2fusers', '/api%2fadmin/users',
        '/api/admin/users%2fuser_1', '/API/ADMIN/USERS', '/api/admin/users/']) {
      r = await call(path, 'tok-user2');
      assert.notEqual(r.status, 200, path);
      assert.equal(r.body.users, undefined, path);
    }
    // The static admin shell contains no user data; data APIs above gate it.
    r = await call('/api/me', 'tok-user');
    assert.equal(r.body.user.email, 'one@example.com'); // own data only
  } finally { server.close(); }
});

test('stored super_admin is revalidated against env designation', async () => {
  const { server, store, call } = await start();
  try {
    await call('/api/me', 'tok-user');
    // Simulate a stale/forged stored role with no manual grant marker.
    store.getUser('user_1').role = 'super_admin';
    let r = await call('/api/me', 'tok-user');
    assert.equal(r.body.user.role, 'free');
    r = await call('/api/admin/users', 'tok-user');
    assert.equal(r.status, 403);
    // Env-designated super admin keeps access; manual grant by super works.
    await call('/api/me', 'tok-super');
    r = await call('/api/admin/users/user_1/role', 'tok-super',
      { method: 'POST', body: '{"role":"super_admin"}' });
    assert.equal(r.status, 200);
    r = await call('/api/me', 'tok-user');
    assert.equal(r.body.user.role, 'super_admin');
    assert.equal(r.body.user.superAdminVia, undefined); // internal, not exposed
    r = await call('/api/admin/overview', 'tok-user');
    assert.equal(r.status, 200);
  } finally { server.close(); }
});

test('Admin nav is hidden except for the verified super-admin email', () => {
  const email = 'shreyansjaiswalgskills704@gmail.com';
  const gate = 'user?.role==="super_admin"&&user.emailVerified===true';
  const dash = readFileSync(new URL('../public/dashboard.html', import.meta.url), 'utf8');
  const admin = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
  const home = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const tools = readFileSync(new URL('../public/tools.html', import.meta.url), 'utf8');
  // Default hidden, and [hidden] must beat the nav link display:flex rule.
  assert.match(dash, /id="adminNav" hidden>Admin<\/a>/);
  assert.ok(dash.includes('[hidden]{display:none!important}'));
  assert.ok(dash.includes(`const SUPER_ADMIN_EMAIL="${email}"`));
  assert.ok(dash.includes(gate));
  assert.ok(dash.includes('$("adminNav").hidden=!canSeeAdmin(user)'));
  assert.ok(!dash.includes('["admin","super_admin"].includes(user.role))$("adminNav")'));
  // Admin page sidebar/menu hidden until /api/me confirms the same gate.
  assert.match(admin, /<aside id="sidebar"[^>]* hidden>/);
  assert.match(admin, /id="menuBtn"[^>]* hidden>/);
  assert.ok(admin.includes('[hidden]{display:none!important}'));
  assert.ok(admin.includes(`const SUPER_ADMIN_EMAIL="${email}"`));
  assert.ok(admin.includes(gate));
  assert.ok(admin.includes('if(!canSeeAdmin(me))'));
  assert.ok(admin.indexOf('await api("/api/me")') < admin.indexOf('$("sidebar").hidden=false'));
  // No Admin link on home/tools at all.
  assert.ok(!home.includes('/admin.html'));
  assert.ok(!tools.includes('/admin.html'));
  // Deleted QRs stay deleted: dashboard delete removes the local
  // copy and tombstones it; claim/sync on every page skip tombstones.
  for (const marker of ['leadpage_deleted_qrs_v1', 'forgetLocalQr(q)',
    '!isDeletedQr(r)']) assert.ok(dash.includes(marker), 'dash delete: ' + marker);
  for (const page of [home, tools])
    for (const marker of ['leadpage_deleted_qrs_v1', 'tombstoneQr(rec)',
      'isDeletedQr(rec)', 'clearTombstone(t.id)'])
      assert.ok(page.includes(marker), 'delete tombstone: ' + marker);
});

test('Dashboard account card omits account detail rows', () => {
  const dash = readFileSync(new URL('../public/dashboard.html', import.meta.url), 'utf8');
  for (const s of ['<dt>Email</dt>', 'Sign-in method', 'Account status',
      '<dt>Role</dt>', 'Member since', '✓ Verified'])
    assert.ok(!dash.includes(s), s);
  assert.ok(dash.includes('id="acctSettings">Account settings</button>'));
  assert.ok(dash.includes('id="signOut2">Sign out</button>'));
});

test('Tools page is signed-in only: guard hides pre-paint, fails closed to demo', () => {
  const tools = readFileSync(new URL('../public/tools.html', import.meta.url), 'utf8');
  const home = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  // Hidden before first paint (head, before <body>), noscript redirect.
  assert.ok(tools.indexOf('document.documentElement.style.visibility="hidden"') > -1);
  assert.ok(tools.indexOf('visibility="hidden"') < tools.indexOf('<body>'), 'guard in head');
  assert.ok(tools.includes('<noscript><meta http-equiv="refresh" content="0;url=/#demo" />'));
  // Reveal only on Clerk-confirmed session; signed-out/failure -> demo.
  for (const s of ['function toolsAuthGuard()', 'toolsAuthGuard();',
      'clerk.user && clerk.session', '__toolsAuthVerified',
      'document.documentElement.style.visibility = ""',
      'window.location.replace("/#demo")'])
    assert.ok(tools.includes(s), s);
  // Sign-out while on tools page leaves immediately.
  assert.ok(tools.includes('if (!currentUser && window.__toolsAuthVerified)'));
  // No hint-only bypass left: Clerk is always checked on tools page.
  assert.ok(!tools.includes('if (hasClerkHint()){\n    syncToolLinks(true);'));
  // Dashboard/admin Tools open the real tools page directly.
  const dash = readFileSync(new URL('../public/dashboard.html', import.meta.url), 'utf8');
  const admin = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
  assert.ok(dash.includes('<a href="/tools.html">Tools</a>'));
  assert.ok(admin.includes('<a href="/tools.html">'));
  assert.ok(tools.includes('clerk.user || hasClerkHint()'));
  // Home stays public.
  assert.ok(!home.includes('toolsAuthGuard'));
});

test('Signed-in no-flash: auth hint reserves bar, My QRs off floating bar', () => {
  for (const f of ['index.html','tools.html']) {
    const html = readFileSync(new URL('../public/' + f, import.meta.url), 'utf8');
    // hint script in head, before body paints
    assert.ok(html.indexOf('leadpage-auth-hint') < html.indexOf('<body>'), f);
    for (const m of ['auth-hint-signed-in','auth-resolved','leadpage-auth-initial',
        '__client_uat=[1-9]','@keyframes authSkeleton','content:"Open"'])
      assert.ok(html.includes(m), f + ' ' + m);
    const header = html.match(/<header[\s\S]*?<\/header>/)[0];
    assert.ok(!header.includes('My QRs') && !header.includes('myQrsBtn'), f + ' floating bar');
  }
  const dash = readFileSync(new URL('../public/dashboard.html', import.meta.url), 'utf8');
  assert.ok(dash.includes('My QRs'), 'dashboard My QRs kept');
});

test('Admin overview: only 4 stat cards, activity, quick actions, real health', () => {
  const admin = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
  const start = admin.indexOf('if(tab==="overview"){');
  const overview = admin.slice(start, admin.indexOf('else if(tab==="users")', start));
  for (const s of ['"Total Users"', '"Active Users"', '"Pro Users"', '"Total QR Codes"',
      'Recent Activity', 'View All', 'Quick Actions', 'Manage Users', 'Grant Pro Access',
      'View QR Codes', 'View Activity Logs', 'Platform Status', 'fetch("/api/health")',
      'stats.recentActivity', '.slice(0,10)'])
    assert.ok(overview.includes(s), s);
  for (const s of ['Starter users', 'Suspended / disabled', '"Admins"', '"Businesses"',
      '"Enquiries"', '"Bookings"', 'class="bar"', 'Recent registrations'])
    assert.ok(!overview.includes(s), s);
  // Secondary data/APIs untouched: overview API fields still consumed elsewhere / tabs remain.
  for (const s of ['["users","Users"', '["audit","Activity Logs"', '["admins","Admin Management"'])
    assert.ok(admin.includes(s), s);
  assert.match(admin, /\.stats\{display:grid;grid-template-columns:repeat\(4,1fr\)/);
  assert.match(admin, /@media\(max-width:1100px\)\{\.stats\{grid-template-columns:repeat\(2,1fr\)\}\}/);
});

test('QA regression: claim saves all six QRs, bad item skipped, stats real', async () => {
  const { server, store, call } = await start();
  try {
    await call('/api/me', 'tok-user');
    const link = t => 'https://leadpage-tools.vercel.app/q?t=' + t;
    const qrs = [
      { id:'whatsapp', biz:'QA Test Café', link:link('a1'), dest:'https://wa.me/919999999999?text=hi', expiry:1999999999 },
      { id:'review', biz:'QA Test Café', link:link('a2'), dest:'https://www.google.com/maps/place/QA+Test+Cafe', expiry:1999999999 },
      { id:'menu', biz:'QA Test Café', link:link('a3'), dest:'QA Test Café — Menu\nQA Cappuccino — ₹149\nOrder: https://wa.me/919999999999', expiry:1999999999 },
      { id:'bio', biz:'QA Test Café', link:link('a4'), dest:'https://www.instagram.com/instagram/', expiry:1999999999 },
      { id:'offer', biz:'QA Test Café', link:link('a5'), dest:'https://wa.me/919999999999?text=offer', expiry:1999999999 },
      { id:'builder', biz:'QA Test Café', link:link('a6'), dest:'https://wa.me/919999999999?text=enquiry', expiry:1999999999 },
      { id:'whatsapp', biz:'Evil', link:link('a7'), dest:'https://evil.example/phish', expiry:1999999999 }
    ];
    let r = await call('/api/me/qrs/claim', 'tok-user', { method:'POST', body:JSON.stringify({ qrs }) });
    assert.equal(r.status, 200);
    assert.equal(r.body.qrs.length, 6);
    assert.equal(r.body.skipped.length, 1);
    r = await call('/api/me/qrs', 'tok-user');
    assert.equal(r.body.qrs.length, 6);
    // scan recorded by stable key counts toward owner stats
    const { qrStableKey } = await import('../src/users.js');
    store.addQrScan({ id:'scan1', qrId:null, qrKey:qrStableKey('whatsapp','https://wa.me/919999999999?text=hi'),
      tool:'whatsapp', scannedAt:new Date().toISOString() });
    r = await call('/api/me/dashboard', 'tok-user');
    assert.equal(r.body.counts.qrs, 6);
    assert.equal(r.body.counts.businesses, 1);
    assert.equal(r.body.counts.offers, 1);
    assert.equal(r.body.counts.qrScans, 1);
  } finally { server.close(); }
});

test('QA regression: stage poster, anchor offset, review block, offer price', () => {
  const home = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const tools = readFileSync(new URL('../public/tools.html', import.meta.url), 'utf8');
  const menu = readFileSync(new URL('../public/menu.html', import.meta.url), 'utf8');
  for (const page of [home, tools]) {
    assert.ok(page.includes('gen-stage'), 'generator stage present');
    assert.ok(page.includes('injectGenStages'), 'stage injection present');
    assert.ok(page.includes('scroll-margin-top:112px'), 'demo anchor offset');
    assert.ok(page.includes('7-Day Trial + Personal Training Session (\\u20B9499)'), 'demo offer price in WhatsApp text');
  }
  assert.ok(tools.includes('does not open your review page'), 'generic Google link blocked');
  assert.ok(tools.includes('$("rvDlPoster").disabled = !link'), 'download disabled when review link invalid');
  assert.ok(tools.includes('syncSavedQrToAccount'), 'signed-in QR cloud sync');
  assert.ok(tools.includes('fmtPrice(price.value)'), 'offer price in WhatsApp text');
  assert.ok(menu.includes('o.customerName') && menu.includes('o.specialInstructions'),
    'demo dashboard shows name and instructions');
});
