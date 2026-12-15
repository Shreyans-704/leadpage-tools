import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { join } from 'node:path';
import { createApp } from '../src/app.js';
import { validatePhone, validateSlug } from '../src/validate.js';

let base, server, ownerToken;
const WEBHOOK_SECRET = 'test-webhook-secret-not-real';

before(async () => {
  const app = createApp({
    publicDir: join(process.cwd(), 'public'),
    allowManualUpgrade: true,
    razorpayWebhookSecret: WEBHOOK_SECRET,
    rateLimit: { windowMs: 60_000, max: 100 }
  });
  server = app.server;
  await new Promise(r => server.listen(0, r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());

async function req(method, path, body, headers = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, json: await res.json().catch(() => null), headers: res.headers };
}
const auth = () => ({ authorization: `Bearer ${ownerToken}` });

// --- phone unit edge cases ---
test('phone: minus sign rejected', () => {
  assert.equal(validatePhone('-91 98765 43210').ok, false);
  assert.equal(validatePhone('-1').ok, false);
  assert.equal(validatePhone('+-919876543210').ok, false);
});
test('phone: 10-digit Indian without country code gets +91', () => {
  assert.deepEqual(validatePhone('98765 43210'), { ok: true, e164: '+919876543210' });
  assert.deepEqual(validatePhone('09876543210'), { ok: true, e164: '+919876543210' });
  assert.deepEqual(validatePhone('0091 9876543210'), { ok: true, e164: '+919876543210' });
});
test('phone: non-Indian 10-digit without country code rejected', () => {
  assert.equal(validatePhone('4155550132').ok, false); // US number, no +1
  assert.equal(validatePhone('1234567890').ok, false);
});
test('phone: bad +91 / +1 starts, letters, too short/long rejected', () => {
  assert.equal(validatePhone('+91 1234567890').ok, false);
  assert.equal(validatePhone('+1 1234567890').ok, false);
  assert.equal(validatePhone('98765abc10').ok, false);
  assert.equal(validatePhone('123').ok, false);
  assert.equal(validatePhone('+91987654321012345').ok, false);
});
test('phone: Devanagari digits normalised', () => {
  assert.equal(validatePhone('९८७६५४३२१०').e164, '+919876543210');
});
test('slug: reserved and malformed rejected', () => {
  assert.equal(validateSlug('admin').ok, false);
  assert.equal(validateSlug('api').ok, false);
  assert.equal(validateSlug('-bad-').ok, false);
  assert.equal(validateSlug('ab').ok, false);
  assert.equal(validateSlug('chaa-shaa').ok, true);
});

// --- API flow ---
test('health + security headers', async () => {
  const r = await req('GET', '/api/health');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
});
test('create page, token shown once, negative price rejected', async () => {
  const bad = await req('POST', '/api/pages', {
    businessName: 'Test Cafe', whatsappPhone: '9876543210',
    services: [{ name: 'Coffee', price: -1 }]
  });
  assert.equal(bad.status, 400);
  const r = await req('POST', '/api/pages', {
    businessName: 'Test Cafe', slug: 'test-cafe', whatsappPhone: '98765 43210',
    services: [{ name: 'Coffee', price: 199 }]
  });
  assert.equal(r.status, 201);
  assert.equal(r.json.page.whatsappPhone, '+919876543210');
  assert.ok(r.json.ownerToken.startsWith('lp_'));
  ownerToken = r.json.ownerToken;
  const dup = await req('POST', '/api/pages', { businessName: 'Copy', slug: 'test-cafe', whatsappPhone: '9876543211' });
  assert.equal(dup.status, 409);
});
test('free plan: second page blocked at page limit', async () => {
  const r = await req('POST', '/api/pages',
    { businessName: 'Second', slug: 'second-page', whatsappPhone: '9876543212' }, auth());
  assert.equal(r.status, 403);
  assert.equal(r.json.error, 'page_limit_reached');
});
test('enquiry: minus phone, missing consent, honeypot, duplicate', async () => {
  const minus = await req('POST', '/api/pages/test-cafe/enquiries',
    { name: 'A', phone: '-919876543210', consent: true });
  assert.equal(minus.status, 400);
  const noConsent = await req('POST', '/api/pages/test-cafe/enquiries',
    { name: 'A', phone: '9812345678' });
  assert.equal(noConsent.status, 400);
  assert.equal(noConsent.json.error, 'consent_required');
  const honeypot = await req('POST', '/api/pages/test-cafe/enquiries',
    { name: 'Bot', phone: '9812345678', consent: true, website: 'http://spam.example' });
  assert.equal(honeypot.status, 202);
  const ok = await req('POST', '/api/pages/test-cafe/enquiries',
    { name: 'Asha', phone: '9812345678', service: 'Coffee', consent: true });
  assert.equal(ok.status, 201);
  const dup = await req('POST', '/api/pages/test-cafe/enquiries',
    { name: 'Asha', phone: '+91 98123 45678', service: 'Coffee', consent: true });
  assert.equal(dup.status, 409);
});
test('XSS payload stored inert as text', async () => {
  const payload = '<script>alert(1)</script><img src=x onerror=alert(2)>';
  const r = await req('POST', '/api/pages/test-cafe/enquiries',
    { name: payload, phone: '9812345679', message: payload, consent: true });
  assert.equal(r.status, 201);
  const inbox = await req('GET', '/api/pages/test-cafe/leads', undefined, auth());
  const lead = inbox.json.leads.find(l => l.phone === '+919812345679');
  assert.equal(lead.name, payload); // round-trips as data, served as JSON, never HTML
  assert.match(inbox.headers.get('content-type'), /application\/json/);
});
test('inbox requires owner token', async () => {
  assert.equal((await req('GET', '/api/pages/test-cafe/leads')).status, 401);
  assert.equal((await req('GET', '/api/pages/test-cafe/leads', undefined,
    { authorization: 'Bearer lp_wrong' })).status, 401);
});
test('free cap: leads beyond 10 masked server-side, pro unlocks', async () => {
  for (let i = 0; i < 11; i++) {
    const phone = '98123000' + String(i).padStart(2, '0');
    const r = await req('POST', '/api/pages/test-cafe/enquiries',
      { name: 'Lead ' + i, phone, service: 'S' + i, consent: true });
    assert.equal(r.status, 201, 'lead ' + i);
  }
  const inbox = await req('GET', '/api/pages/test-cafe/leads', undefined, auth());
  assert.equal(inbox.json.totalLeads, 13);
  assert.equal(inbox.json.leads.length, 10);
  assert.equal(inbox.json.hiddenCount, 3);
  assert.equal(inbox.json.masked.length, 3);
  assert.ok(!JSON.stringify(inbox.json.masked).includes('98123'));
  const up = await req('POST', '/api/pages/test-cafe/upgrade', { plan: 'pro' }, auth());
  assert.equal(up.status, 200);
  const proInbox = await req('GET', '/api/pages/test-cafe/leads', undefined, auth());
  assert.equal(proInbox.json.leads.length, 13);
  assert.equal(proInbox.json.hiddenCount, 0);
});
test('lead status update validates status', async () => {
  const inbox = await req('GET', '/api/pages/test-cafe/leads', undefined, auth());
  const id = inbox.json.leads[0].id;
  assert.equal((await req('PATCH', `/api/pages/test-cafe/leads/${id}`, { status: 'hacked' }, auth())).status, 400);
  const ok = await req('PATCH', `/api/pages/test-cafe/leads/${id}`, { status: 'contacted' }, auth());
  assert.equal(ok.json.lead.status, 'contacted');
});
test('events + analytics summary', async () => {
  assert.equal((await req('POST', '/api/events', { type: 'page_view', pageSlug: 'test-cafe' })).status, 202);
  assert.equal((await req('POST', '/api/events', { type: 'evil' })).status, 400);
  const a = await req('GET', '/api/pages/test-cafe/analytics', undefined, auth());
  assert.equal(a.json.eventsByType.page_view, 1);
  assert.equal(a.json.totalLeads, 13);
});
test('reserve intent requires terms + contact', async () => {
  assert.equal((await req('POST', '/api/reserve', { businessName: 'Cafe X', phone: '9876543210' })).status, 400);
  const ok = await req('POST', '/api/reserve',
    { businessName: 'Cafe X', phone: '9876543210', agreeTerms: true });
  assert.equal(ok.status, 201);
});
test('razorpay webhook: bad signature rejected, good upgrades, idempotent', async () => {
  // Downgrade first so the webhook upgrade is observable.
  await req('POST', '/api/pages/test-cafe/upgrade', { plan: 'free' }, auth());
  const payload = JSON.stringify({
    event: 'payment.captured',
    payload: { payment: { entity: { id: 'pay_test123', notes: { slug: 'test-cafe' } } } }
  });
  const bad = await fetch(base + '/api/webhooks/razorpay', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': 'deadbeef' }, body: payload
  });
  assert.equal(bad.status, 400);
  const sig = createHmac('sha256', WEBHOOK_SECRET).update(payload).digest('hex');
  const good = await fetch(base + '/api/webhooks/razorpay', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': sig }, body: payload
  });
  assert.equal(good.status, 200);
  assert.equal((await good.json()).upgraded, 'test-cafe');
  const again = await fetch(base + '/api/webhooks/razorpay', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': sig }, body: payload
  });
  assert.equal((await again.json()).duplicate, true);
  const page = await req('GET', '/api/pages/test-cafe');
  assert.equal(page.json.page.plan, 'pro');
  assert.equal(page.json.page.branding, false);
});
test('rate limit kicks in per IP+page', async () => {
  const app = createApp({ publicDir: join(process.cwd(), 'public'), rateLimit: { windowMs: 60_000, max: 2 } });
  await new Promise(r => app.server.listen(0, r));
  const b = `http://127.0.0.1:${app.server.address().port}`;
  const post = (path, body) => fetch(b + path, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body)
  });
  await post('/api/pages', { businessName: 'RL Cafe', slug: 'rl-cafe', whatsappPhone: '9876543210' });
  const mk = n => post('/api/pages/rl-cafe/enquiries',
    { name: 'N' + n, phone: '98123456' + (70 + n), service: 'S' + n, consent: true });
  assert.equal((await mk(1)).status, 201);
  assert.equal((await mk(2)).status, 201);
  assert.equal((await mk(3)).status, 429);
  app.server.close();
});
test('static landing, robots, sitemap, traversal blocked', async () => {
  const home = await fetch(base + '/');
  assert.equal(home.status, 200);
  const html = await home.text();
  assert.match(html, /LeadPage Tools/);
  assert.match(html, /og:title/);
  assert.equal((await fetch(base + '/robots.txt')).status, 200);
  assert.equal((await fetch(base + '/sitemap.xml')).status, 200);
  assert.notEqual((await fetch(base + '/../package.json')).status, 200);
});

test('page types: menu/bio/offer accepted, unknown rejected', async () => {
  for (const [type, slug] of [['menu','menu-page'],['bio','bio-page'],['offer','offer-page']]) {
    const r = await req('POST', '/api/pages',
      { businessName: type + ' biz', slug, type, whatsappPhone: '9876543213' });
    assert.equal(r.status, 201, type);
    assert.equal(r.json.page.type, type);
  }
  const bad = await req('POST', '/api/pages',
    { businessName: 'X', slug: 'x-page', type: 'shop', whatsappPhone: '9876543213' });
  assert.equal(bad.status, 400);
});
test('menu: duplicate items blocked', async () => {
  const r = await req('POST', '/api/pages', {
    businessName: 'Dup Menu', slug: 'dup-menu', type: 'menu', whatsappPhone: '9876543214',
    services: [{ name: 'Chai', price: 99 }, { name: 'chai', price: 109 }]
  });
  assert.equal(r.status, 400);
  assert.equal(r.json.error, 'service_duplicate');
});
test('bio: only clean https links, duplicates blocked', async () => {
  const mk = links => req('POST', '/api/pages', {
    businessName: 'Bio Biz', slug: 'bio-biz-' + Math.random().toString(36).slice(2, 8),
    type: 'bio', whatsappPhone: '9876543215', links
  });
  assert.equal((await mk([{ label: 'Menu', url: 'http://example.com/menu' }])).status, 400);
  assert.equal((await mk([{ label: 'X', url: 'javascript:alert(1)' }])).status, 400);
  assert.equal((await mk([{ label: 'X', url: 'https://user:pass@example.com/' }])).status, 400);
  assert.equal((await mk([
    { label: 'Menu', url: 'https://example.com/menu' },
    { label: 'Menu2', url: 'https://example.com/menu' }
  ])).status, 400);
  const ok = await mk([{ label: 'Menu', url: 'https://example.com/menu' }]);
  assert.equal(ok.status, 201);
  assert.equal(ok.json.page.links[0].url, 'https://example.com/menu');
});
test('offer: negative or >90 discount rejected', async () => {
  const mk = discountPercent => req('POST', '/api/pages', {
    businessName: 'Offer Biz', slug: 'offer-biz-' + Math.random().toString(36).slice(2, 8),
    type: 'offer', whatsappPhone: '9876543216',
    offer: { title: 'Trial week', discountPercent }
  });
  assert.equal((await mk(-10)).status, 400);
  assert.equal((await mk(95)).status, 400);
  assert.equal((await mk(20)).status, 201);
});
test('SEO tool pages served with meta', async () => {
  for (const f of ['menu-qr.html', 'bio-link.html', 'offer-booking.html']) {
    const res = await fetch(base + '/tools/' + f);
    assert.equal(res.status, 200, f);
    const html = await res.text();
    assert.match(html, /og:title/);
    assert.match(html, /canonical/);
  }
  const home = await (await fetch(base + '/')).text();
  // main page: tool flashcards only, no embedded generators
  for (const a of ['whatsapp','review','builder','menu','bio','offer'])
    assert.match(home, new RegExp('/tools\\.html#' + a), a);
  assert.doesNotMatch(home, /id="waPhone"/);
  assert.doesNotMatch(home, /id="leadForm"/);
  // flashcards prominent: right after hero, before how/pricing, each with arrow CTA
  const heroAt = home.indexOf('class="wrap hero"');
  const cardsAt = home.indexOf('class="wrap bento-sec"');
  assert.ok(heroAt > -1 && cardsAt > heroAt, 'cards after hero');
  assert.ok(cardsAt < home.indexOf('id="how"'), 'cards before how-it-works');
  assert.ok(cardsAt < home.indexOf('id="pricing"'), 'cards before pricing');
  assert.equal((home.match(/class="go">Open tool/g) || []).length, 6);
  assert.equal((home.match(/<a class="tile" href="\/tools\.html#/g) || []).length, 6);
  // trimmed main page: no banner/hero image panel/statement/comparison/final/quote tile
  for (const gone of ['id="banner"', 'class="hero-panel"', 'class="wrap statement"',
    'class="wrap versus"', 'class="final"', 'tile big'])
    assert.ok(!home.includes(gone), gone + ' removed');
  assert.ok(home.length < 200000, 'main page trimmed, got ' + home.length);
  // restored editorial design gestures, still clean/minimal
  assert.match(home, /Turn every scan into a <em>WhatsApp enquiry<\/em>/);
  assert.match(home, /\.hero h1\{font-size:clamp\(2\.9rem/);
  assert.match(home, /@keyframes rise/);
  assert.match(home, /\.nav\{[^}]*border-radius:999px/);
  assert.match(home, /\.tile b\{font-family:"Newsreader"/);
  assert.match(home, /a\.tile:hover\{[^}]*translateY\(-5px\)/);
  assert.match(home, /#cookieBar\{position:fixed/);
  assert.match(home, /bottom:calc\(16px/);
  // video-like motion sections on main page only, LeadPage copy
  for (const t of ['Knows your business', 'Connects the enquiries', 'Names the hot leads',
    'Launches the follow-up', 'Your business', 'Three enquiries.', 'One reason to reply.',
    'QR scan', 'WhatsApp enquiry', 'Booking request', 'Follow-up window',
    'Lives where', 'Questions &amp;'])
    assert.ok(home.includes(t), t);
  assert.equal((home.match(/class="acc-row/g) || []).length, 4);
  assert.equal((home.match(/class="app-tile"/g) || []).length, 6);
  assert.match(home, /class="biz-panel reveal" data-step="0"/);
  assert.match(home, /@keyframes dashflow/);
  assert.match(home, /@keyframes windowfill/);
  assert.match(home, /prefers-reduced-motion:reduce/);
  assert.match(home, /pauseAcc/);
  assert.ok(home.indexOf('id="how"') > cardsAt, 'motion after flashcards');
  assert.ok(home.indexOf('id="channels"') < home.indexOf('id="pricing"'), 'motion before pricing');
  // tools page: all six tools anchor-linked, own canonical/meta
  const toolsRes = await fetch(base + '/tools.html');
  assert.equal(toolsRes.status, 200);
  const tools = await toolsRes.text();
  for (const a of ['whatsapp','review','builder','menu','bio','offer'])
    assert.match(tools, new RegExp('id="' + a + '"'), a);
  assert.match(tools, /canonical" href="https:\/\/leadpage\.example\/tools\.html"/);
  assert.match(tools, /og:title/);
  // identical header/footer on both pages
  const grab = (html, tag) => html.match(new RegExp('<' + tag + '>[\\s\\S]*?</' + tag + '>'))[0];
  assert.equal(grab(home, 'header'), grab(tools, 'header'));
  assert.equal(grab(home, 'footer'), grab(tools, 'footer'));
  const sitemap = await (await fetch(base + '/sitemap.xml')).text();
  assert.match(sitemap, /tools\.html/);
});

test('magic-link stub never returns dev token by default', async () => {
  const r = await req('POST', '/api/auth/magic-link', { email: 'owner@example.com' });
  assert.equal(r.status, 202);
  assert.equal('devToken' in r.json, false);
});

test('FileStore persists pages/leads across restart (local only)', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { FileStore } = await import('../src/store.js');
  const dir = mkdtempSync(join(tmpdir(), 'leadpage-test-'));
  const file = join(dir, 'data.json');
  try {
    const first = new FileStore(file);
    first.createPage({ slug: 'persist-cafe', type: 'enquiry', businessName: 'Persist Cafe',
      whatsappPhone: '+919876543210', services: [], links: [], offer: null,
      plan: 'free', ownerTokenHash: 'x'.repeat(64), createdAt: new Date().toISOString() });
    first.addLead({ id: 'lead_1', pageSlug: 'persist-cafe', name: 'Asha',
      phone: '+919812345678', service: null, message: null, status: 'new',
      createdAt: new Date().toISOString() });
    first.markPaymentProcessed('pay_persist_1');
    const second = new FileStore(file); // simulated restart
    assert.equal(second.getPage('persist-cafe').businessName, 'Persist Cafe');
    assert.equal(second.leadsForPage('persist-cafe').length, 1);
    assert.equal(second.hasProcessedPayment('pay_persist_1'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
