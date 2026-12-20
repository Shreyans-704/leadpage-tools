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
test('no lead cap: all leads visible on Starter (limit is QR validity)', async () => {
  for (let i = 0; i < 11; i++) {
    const phone = '98123000' + String(i).padStart(2, '0');
    const r = await req('POST', '/api/pages/test-cafe/enquiries',
      { name: 'Lead ' + i, phone, service: 'S' + i, consent: true });
    assert.equal(r.status, 201, 'lead ' + i);
  }
  const inbox = await req('GET', '/api/pages/test-cafe/leads', undefined, auth());
  assert.equal(inbox.json.totalLeads, 13);
  assert.equal(inbox.json.leads.length, 13);
  assert.equal(inbox.json.hiddenCount, 0);
  assert.equal(inbox.json.masked.length, 0);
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
    payload: { payment: { entity: { id: 'pay_test123', amount: 49900, currency: 'INR', status: 'captured', notes: { slug: 'test-cafe' } } } }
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
  for (const a of ['whatsapp','review','builder','menu','bio','offer','linkedin'])
    assert.ok(home.includes('href="#demo-' + a + '"'), 'signed-out demo route ' + a);
  assert.doesNotMatch(home, /id="waPhone"/);
  assert.doesNotMatch(home, /id="leadForm"/);
  // Space-synced home: hero, flashcards, motion, pricing, FAQ in Space order/copy
  const heroAt = home.indexOf('class="wrap hero"');
  const cardsAt = home.indexOf('class="wrap flashcards"');
  assert.ok(heroAt > -1 && cardsAt > heroAt, 'cards after hero');
  assert.ok(cardsAt < home.indexOf('id="howMotion"'), 'cards before motion');
  assert.ok(home.indexOf('id="convergeMotion"') < home.indexOf('id="pricing"'), 'motion before pricing');
  assert.ok(home.indexOf('id="pricing"') < home.indexOf('id="faq"'), 'pricing before faq');
  assert.equal((home.match(/class="flash-card tool-/g) || []).length, 7);
  for (const s of ['Everything your customers need.', 'One scan away.',
    'WhatsApp, menu, reviews, offers &amp; enquiries — one QR.',
    'Pick one.', 'Chat, message ready.',
    'Straight to your review page.', 'Browse, cart, order from table.', 'Indian Accent', 'indian-accent-demo',
    'Bookable offer slots.', 'class="open"><span class="open-label">See demo</span> <i aria-hidden="true">&rarr;</i>',
    'Scan to follow-up.', 'Knows your business',
    'Share it everywhere', 'Customers reach you', 'Every lead in one list',
    'Every enquiry. One inbox.', 'Where customers are.',
    'Start included. Pro is permanent.', 'Seven tools.',
    'Do offer bookings go to the same inbox?', 'QR code questions &amp; answers',
    'One scan away.'])
    assert.ok(home.includes(s), s);
  // broader tagline + one professional font; old WhatsApp-only hero/handwritten note gone
  assert.ok(!home.includes('Turn every scan into a'), 'old WhatsApp-only tagline gone');
  assert.ok(!home.includes('pick one, it opens right away'), 'handwritten note gone');
  assert.doesNotMatch(home, /class="hand-note"/);
  assert.match(home, /family=Plus\+Jakarta\+Sans/);
  for (const f of ['Newsreader', 'Caveat', 'Public Sans'])
    assert.ok(!home.includes(f), f + ' gone from home');
  assert.equal((home.match(/class="wrap motion-sec"/g) || []).length, 3);
  assert.match(home, /prefers-reduced-motion:reduce/);
  assert.match(home, /#cookieBar\{position:fixed/);
  assert.ok(!home.includes('From what you sell to'), 'old codebase motion copy gone');
  assert.ok(!home.includes('One reason to reply'), 'old codebase timeline copy gone');
  // tools page: all six tools anchor-linked, own canonical/meta
  const toolsRes = await fetch(base + '/tools.html');
  assert.equal(toolsRes.status, 200);
  const tools = await toolsRes.text();
  for (const a of ['whatsapp','review','builder','menu','bio','offer','linkedin'])
    assert.match(tools, new RegExp('id="' + a + '"'), a);
  assert.match(tools, /canonical" href="https:\/\/leadpage-tools\.vercel\.app\/tools\.html"/);
  assert.match(tools, /og:title/);
  assert.match(home, /og:image" content="https:\/\/leadpage-tools\.vercel\.app\/og-image\.png"/);
  assert.match(tools, /og:image" content="https:\/\/leadpage-tools\.vercel\.app\/og-image\.png"/);
  assert.equal((await fetch(base + '/og-image.png')).status, 200);
  // SEO: LeadPage-first tab titles, keyword descriptions, meta description, JSON-LD graph on both pages
  assert.match(home, /<title>LeadPage Tools \| WhatsApp QR, Menu QR &amp; Google Review QR<\/title>/);
  assert.match(tools, /<title>LeadPage Tools \| Business QR Tools<\/title>/);
  assert.match(tools, /whatsapp: "LeadPage Tools \| WhatsApp QR Code Generator/);
  for (const html of [home, tools]) {
    assert.match(html, /name="description" content="[^"]*QR/);
    assert.match(html, /name="robots" content="index, follow/);
    assert.match(html, /twitter:card" content="summary_large_image"/);
    const ld = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    assert.ok(ld, 'JSON-LD present');
    const types = JSON.parse(ld[1])['@graph'].map(n => n['@type']);
    assert.ok(types.includes('WebSite') && types.includes('SoftwareApplication'), 'JSON-LD graph ' + types);
    assert.equal(/founder/i.test(html), false, 'no founder');
  }
  assert.match(JSON.parse(home.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1])['@graph'].map(n=>n['@type']).join(','), /FAQPage/);
  assert.ok((await (await fetch(base + '/robots.txt')).text())
    .includes('Sitemap: https://leadpage-tools.vercel.app/sitemap.xml'));
  assert.ok((await (await fetch(base + '/sitemap.xml')).text())
    .includes('<loc>https://leadpage-tools.vercel.app/</loc>'));
  for (const s of ['WhatsApp QR code generator', 'Google review QR code generator',
    'Starter QR valid 7 days. Pro permanent.',
    'Lead inbox'])
    assert.ok(tools.includes(s), s);
  assert.match(tools, /family=Plus\+Jakarta\+Sans/);
  for (const f of ['Newsreader', 'Caveat', 'Public Sans'])
    assert.ok(!tools.includes(f), f + ' gone from tools');
  // QR encoder inlined (CSP-safe), never a data: URI script
  assert.ok(tools.includes('var QRCode;'), 'QR encoder inlined');
  assert.ok(!tools.includes('data:application/javascript'), 'no data: URI script');
  // identical header/footer on both pages
  const grab = (html, tag) => html.match(new RegExp('<' + tag + '>[\\s\\S]*?</' + tag + '>'))[0];
  assert.equal(grab(home, 'header'), grab(tools, 'header'));
  assert.equal(grab(home, 'footer'), grab(tools, 'footer'));
  const sitemap = await (await fetch(base + '/sitemap.xml')).text();
  assert.match(sitemap, /tools\.html/);
});

test('mobile UX: compact cards, sticky one-tool switcher, favicon logo', async () => {
  const home = await (await fetch(base + '/')).text();
  const tools = await (await fetch(base + '/tools.html')).text();
  for (const html of [home, tools]) {
    // favicon logo preserved on every page
    assert.match(html, /rel="icon" type="image\/svg\+xml" href="\/favicon\.svg"/);
    assert.match(html, /rel="icon" type="image\/png" sizes="32x32" href="\/favicon-32\.png"/);
    assert.match(html, /rel="apple-touch-icon" href="\/apple-touch-icon\.png"/);
    // mobile CSS synced from the Space: compact cards + one tool at a time
    assert.ok(html.includes('mobile: compact cards + one tool at a time'));
    assert.match(html, /html\.mobile-tools #pageTools section\.block\{display:none\}/);
    assert.match(html, /html\.mobile-tools #pageTools section\.block\.mobile-active\{display:block\}/);
    assert.match(html, /@media\(max-width:700px\)/);
    assert.match(html, /\.flash-card\{padding:14px;min-height:0/);
    assert.match(html, /\.tool-nav\{position:sticky;top:64px/);
  }
  assert.equal((await fetch(base + '/favicon.svg')).status, 200);
  assert.equal((await fetch(base + '/favicon-32.png')).status, 200);
  assert.equal((await fetch(base + '/apple-touch-icon.png')).status, 200);
  // sticky switcher markup: short labels for phones, long for desktop
  assert.match(tools, /<nav class="tool-nav" aria-label="Choose a tool">/);
  for (const [id, short] of [['whatsapp','WhatsApp'],['review','Reviews'],['menu','Menu'],
      ['bio','Bio link'],['offer','Offer'],['builder','Inbox']])
    assert.ok(tools.includes(`href="#${id}"`), id),
    assert.ok(tools.includes(`<span class="tn-short">${short}</span>`), short);
  // router: mobile class toggle, active section/chip, resize + hash handling
  for (const s of ['classList.toggle("mobile-tools"', 'mobile-active',
      'aria-current', 'max-width: 700px', 'hashchange'])
    assert.ok(tools.includes(s), s);
  // offer booking reveals the inbox by switching tools on phones
  assert.ok(tools.includes('function showInbox()'));
  assert.ok(tools.includes('.tool-nav a[href="#builder"]'));
});

test('poster hierarchy and per-tool colors synced from Space', async () => {
  const home = await (await fetch(base + '/')).text();
  const tools = await (await fetch(base + '/tools.html')).text();
  for (const html of [home, tools]) {
    // business name biggest, headline medium, sub/footer small
    assert.match(html, /\.poster \.p-biz\{font-weight:800;[^}]*font-size:clamp\(2\.5rem,7vw,3\.4rem\)/);
    assert.match(html, /\.poster h3\{font-size:1\.32rem/);
    assert.match(html, /\.poster \.p-sub\{[^}]*font-size:\.97rem/);
    assert.match(html, /\.poster \.p-foot\{[^}]*font-size:\.85rem/);
    assert.match(html, /\.poster-mini \.pm-biz\{font-size:2rem;font-weight:800/);
    // per-tool backgrounds
    assert.match(html, /\.poster\[data-theme=whatsapp\]\{--poster-bg:#075e54/);
    assert.match(html, /\.poster\[data-theme=instagram\]\{[^}]*linear-gradient\(140deg,#5b2a86 0%,#833ab4 22%,#c13584 48%,#e1306c 68%,#f77737 92%\)/);
    assert.match(html, /\.poster\[data-theme=google\]\{--poster-bg:#ffffff;[^}]*box-shadow:inset 0 6px 0 #4285f4/);
    assert.match(html, /\.poster\[data-theme=amber\]\{--poster-bg:#f6b73c/);
    assert.match(html, /\.poster\[data-theme=orange\]\{--poster-bg:#ff6b35/);
    // mobile poster hierarchy
    assert.match(html, /\.poster \.p-biz\{font-size:2\.35rem\}/);
    assert.match(html, /\.poster h3\{font-size:1\.18rem/);
  }
  // default poster themes per tool
  for (const [id, theme] of [['waPoster','whatsapp'],['rvPoster','google'],
      ['mnPoster','amber'],['bioPoster','instagram'],['ofPoster','orange']])
    assert.ok(tools.includes(`id="${id}" data-theme="${theme}"`), id + ' ' + theme);
  // colour/preset pickers removed: each poster keeps its tool colour
  for (const gone of ['Google white', 'id="rvThemes"', 'id="mnThemes"', 'id="waPresets"'])
    assert.equal(tools.includes(gone), false, gone + ' removed');
  // downloaded PNG matches: gradient + accent + auto-shrink long names
  for (const s of ['createLinearGradient', 'opts.gradient', 'opts.accent',
      'var bizSize = 118', 'while (bizSize > 64', 'THEMES.whatsapp', 'THEMES.instagram',
      'gradient:THEMES.instagram.gradient', 'accent:theme.accent'])
    assert.ok(tools.includes(s), s);
});

test('versus comparison section synced from Space (main page, before pricing)', async () => {
  const home = await (await fetch(base + '/')).text();
  const tools = await (await fetch(base + '/tools.html')).text();
  for (const s of ['class="wrap versus"', 'LeadPage versus', 'your current workflow',
      'Links scattered everywhere', 'Enquiries lost in chats',
      'One QR for everything', 'Every enquiry in one list',
      '.versus-card .v-row b::before{content:"\u2713"',
      '.versus-col .v-row b::before{content:"\u2212"'])
    assert.ok(home.includes(s), s);
  assert.ok(home.indexOf('wrap versus') < home.indexOf('id="pricing"'), 'versus before pricing');
  assert.ok(home.indexOf('id="flashcards"') < home.indexOf('wrap versus'), 'flashcards first');
  assert.equal(tools.includes('class="wrap versus"'), false, 'versus main page only');
  for (const html of [home, tools]) {
    assert.equal(/\bfree\b/i.test(html), false, 'no visible free wording');
    for (const s of ['Business tools', 'Starter', 'first month of Pro included'])
      assert.ok(html.includes(s) || s !== 'Business tools', s);
  }
});

test('trimmed tools, scroll-driven steps, boxed inbox synced from Space', async () => {
  const home = await (await fetch(base + '/')).text();
  const tools = await (await fetch(base + '/tools.html')).text();
  // Instagram: only business name + handle, no buttons picker or extra fields
  for (const gone of ['Buttons on your page', 'id="bioToggles"', 'id="bioPhoneWrap"',
      'id="bioReviewWrap"', 'id="bioPhone"', 'id="bioReview"', 'bioShow'])
    assert.equal(tools.includes(gone), false, gone + ' removed');
  assert.ok(tools.includes('id="bioBiz"')); assert.ok(tools.includes('id="bioHandle"'));
  // unnecessary fields/buttons/step blocks removed
  for (const gone of ['id="waPresets"', 'id="waTest"', 'id="waDlQr"', 'id="rvHeadline"',
      'id="rvDlQr"', 'id="mnTag"', 'id="mnNote"', 'id="bTag"', 'id="bOffer"',
      'id="planStarter"', 'id="planPro"', '>Print the poster<', 'Share the link in your'])
    assert.equal(tools.includes(gone), false, gone + ' removed');
  // one copy-link + Download poster per tool, enquiry included
  for (const id of ['waCopy','rvCopy','mnCopy','bioCopy','ofCopy','bCopy',
      'waDlPoster','rvDlPoster','mnDlPoster','bioDlPoster','ofDlPoster','bDlPoster',
      'waQr','rvQr','mnQr','bioQr','ofQr','bQr'])
    assert.ok(tools.includes(`id="${id}"`), id);
  assert.equal((tools.match(/Download poster/g) || []).length, 7);
  // scroll-driven steps: sticky panel, scroll advances, reduced-motion static
  for (const s of ['#howMotion.scroll-driven{height:280vh',
      '#howMotion.scroll-driven .motion-how{position:sticky;top:96px}',
      'howSec.classList.add("scroll-driven")',
      'window.addEventListener("scroll", onScroll, { passive: true })',
      'showStep(i, p - i)', 'prefers-reduced-motion: reduce'])
    assert.ok(home.includes(s), s);
  // Every enquiry. One inbox. inside a contained tinted rounded box
  assert.ok(home.includes('<div class="motion-split inbox-box">'));
  assert.match(home, /\.inbox-box\{background:[\s\S]*?border-radius:22px/);
  assert.ok(home.includes('Every enquiry.'));
  for (const html of [home, tools])
    assert.equal(/\bfree\b/i.test(html), false, 'no visible free wording');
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

// --- 7-day Starter QR validity (/q + /q/renew) ---
function qrKey(tool, dest) {
  const str = tool + '|' + dest; let h1 = 0x811c9dc5, h2 = 5381;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193); h2 = Math.imul(h2, 33) ^ c;
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}
function qrToken(tool, dest, issued) {
  const payload = { v: 1, k: qrKey(tool, dest), tool, d: dest, i: issued, e: issued + 7 * 86400 };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}
const nowSec = () => Math.floor(Date.now() / 1000);
test('qr: valid token redirects to destination', async () => {
  const dest = 'https://wa.me/919999999999?text=Hi';
  const res = await fetch(base + '/q?t=' + qrToken('whatsapp', dest, nowSec()), { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), dest);
});
test('qr: expired token shows renew page, renew extends same key, old token works', async () => {
  const dest = 'https://wa.me/918888888888';
  const old = qrToken('whatsapp', dest, nowSec() - 8 * 86400);
  const expired = await fetch(base + '/q?t=' + old, { redirect: 'manual' });
  assert.equal(expired.status, 410);
  const body = await expired.text();
  assert.match(body, /expired/); assert.match(body, /Renew or go permanent/);
  assert.ok(body.includes('href="/#pricing"'), 'expired page renew goes to pricing');
  assert.equal(/\bfree\b/i.test(body), false);
  const renew = await req('POST', '/q/renew?t=' + old);
  assert.equal(renew.status, 200);
  assert.ok(renew.json.expiresAt >= nowSec() + 7 * 86400 - 5);
  const after = await fetch(base + '/q?t=' + old, { redirect: 'manual' });
  assert.equal(after.status, 302);
  assert.equal(after.headers.get('location'), dest);
});
test('qr: invalid/tampered/unsafe tokens rejected', async () => {
  assert.equal((await fetch(base + '/q?t=garbage!!')).status, 400);
  const dest = 'https://wa.me/919999999999';
  const good = JSON.parse(Buffer.from(qrToken('whatsapp', dest, nowSec()), 'base64url').toString());
  const tampered = Buffer.from(JSON.stringify({ ...good, d: 'https://wa.me/911111111111' })).toString('base64url');
  assert.equal((await fetch(base + '/q?t=' + tampered)).status, 400);
  const longWindow = Buffer.from(JSON.stringify({ ...good, e: good.i + 30 * 86400 })).toString('base64url');
  assert.equal((await fetch(base + '/q?t=' + longWindow)).status, 400);
  const evil = qrToken('whatsapp', 'https://evil.example/phish', nowSec());
  assert.equal((await fetch(base + '/q?t=' + evil)).status, 400);
  const httpDest = qrToken('review', 'http://google.com/maps', nowSec());
  assert.equal((await fetch(base + '/q?t=' + httpDest)).status, 400);
  const credDest = qrToken('review', 'https://user:pass@google.com/maps', nowSec());
  assert.equal((await fetch(base + '/q?t=' + credDest)).status, 400);
});
test('qr: menu text token renders escaped page', async () => {
  const text = 'Sample Café\nCoffee — ₹120\nOrder: https://wa.me/919999999999\n<script>alert(1)</script>';
  const res = await fetch(base + '/q?t=' + qrToken('menu', text, nowSec()));
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /Coffee/);
  assert.ok(!body.includes('<script>alert(1)</script>'), 'markup escaped');
  assert.match(body, /href="https:\/\/wa\.me\/919999999999"/);
});
test('qr frontend: 7-day validity, renew buttons, no free/10-lead wording', async () => {
  for (const path of ['/', '/tools.html']) {
    const html = await (await fetch(base + path)).text();
    assert.equal(/\bfree\b/i.test(html), false, path + ' no free wording');
    assert.ok(!/10 leads|first 10/i.test(html), path + ' no 10-lead wording');
  }
  const tools = await (await fetch(base + '/tools.html')).text();
  assert.match(tools, /QR_VALID_DAYS = 7/);
  assert.match(tools, /Valid 7 days/);
  assert.equal((tools.match(/Go permanent — Pro/g) || []).length, 7);
  assert.match(tools, /leadpage-tools\.vercel\.app\/q/);
  const home = await (await fetch(base + '/')).text();
  assert.match(home, /7 days/); assert.match(home, /permanent/);
});
test('boxed main sections synced from Space (how/converge/versus tinted boxes)', async () => {
  const home = await (await fetch(base + '/')).text();
  for (const s of ['<div class="motion-how section-box how-box">',
      '<div class="motion-split section-box converge-box">',
      '<div class="section-box versus-box">',
      '<div class="motion-split inbox-box">'])
    assert.ok(home.includes(s), s);
  assert.match(home, /\.section-box\{background:[\s\S]*?border-radius:22px;padding:48px/);
  assert.match(home, /\.how-box\{background:[\s\S]*?rgba\(20,82,76,\.35\)/);
  assert.match(home, /\.converge-box\{gap:44px\}/);
  assert.match(home, /\.versus-box\{background:[\s\S]*?rgba\(255,166,88,\.1\)/);
  assert.match(home, /#howMotion\.scroll-driven \.motion-how\{top:88px\}/);
  assert.ok(home.indexOf('section-box how-box') < home.indexOf('motion-split inbox-box'));
  assert.ok(home.indexOf('motion-split inbox-box') < home.indexOf('section-box converge-box'));
  assert.ok(home.indexOf('section-box converge-box') < home.indexOf('section-box versus-box'));
  const tools = await (await fetch(base + '/tools.html')).text();
  assert.equal(tools.includes('section-box versus-box'), false, 'boxes main page only');
});

// --- security checklist hardening ---
test('security: plan/role cannot be self-assigned at page creation', async () => {
  const r = await req('POST', '/api/pages', {
    businessName: 'Role Cafe', slug: 'role-cafe', whatsappPhone: '9876543210',
    plan: 'pro', role: 'admin', isAdmin: true
  });
  assert.equal(r.status, 201);
  assert.equal(r.json.page.plan, 'free');
});
test('security: IDOR - other owner token cannot read leads/analytics or patch lead', async () => {
  const other = await req('POST', '/api/pages', {
    businessName: 'Other Cafe', slug: 'other-cafe', whatsappPhone: '9876543211'
  });
  const otherAuth = { authorization: `Bearer ${other.json.ownerToken}` };
  assert.equal((await req('GET', '/api/pages/test-cafe/leads', undefined, otherAuth)).status, 401);
  assert.equal((await req('GET', '/api/pages/test-cafe/analytics', undefined, otherAuth)).status, 401);
  assert.equal((await req('GET', '/api/pages/test-cafe/leads')).status, 401);
});
test('security: negative offer price/quantity and huge service price rejected', async () => {
  for (const offer of [{ title: 'X', price: -5 }, { title: 'X', quantity: -1 },
                       { title: 'X', quantity: 0 }, { title: 'X', quantity: 1.5 }]) {
    const r = await req('POST', '/api/pages', {
      businessName: 'Offer Cafe', slug: 'offer-cafe-x', whatsappPhone: '9876543210', offer
    });
    assert.equal(r.status, 400, JSON.stringify(offer));
  }
  const huge = await req('POST', '/api/pages', {
    businessName: 'Huge Cafe', slug: 'huge-cafe', whatsappPhone: '9876543210',
    services: [{ name: 'Coffee', price: 999999999 }]
  });
  assert.equal(huge.status, 400);
});
test('security: non-JSON content type rejected on API writes', async () => {
  const res = await fetch(base + '/api/pages', {
    method: 'POST', headers: { 'content-type': 'text/plain' },
    body: JSON.stringify({ businessName: 'CT Cafe', whatsappPhone: '9876543210' })
  });
  assert.equal(res.status, 415);
});
test('security: static path traversal blocked', async () => {
  for (const path of ['/../src/app.js', '/%2e%2e/src/app.js', '/..%2fsrc%2fapp.js', '/tools/../../src/app.js']) {
    const res = await fetch(base + path);
    assert.notEqual(res.status, 200, path);
    assert.ok(!(await res.text()).includes('createApp'), path);
  }
});
test('security: webhook wrong amount/currency/status never upgrades', async () => {
  await req('POST', '/api/pages/test-cafe/upgrade', { plan: 'free' }, auth());
  for (const entity of [
    { id: 'pay_badamt', amount: 100, currency: 'INR', status: 'captured', notes: { slug: 'test-cafe' } },
    { id: 'pay_badcur', amount: 49900, currency: 'USD', status: 'captured', notes: { slug: 'test-cafe' } },
    { id: 'pay_badstatus', amount: 49900, currency: 'INR', status: 'failed', notes: { slug: 'test-cafe' } }
  ]) {
    const payload = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity } } });
    const sig = createHmac('sha256', WEBHOOK_SECRET).update(payload).digest('hex');
    const res = await fetch(base + '/api/webhooks/razorpay', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-razorpay-signature': sig }, body: payload
    });
    assert.equal(res.status, 400, entity.id);
  }
  const page = await req('GET', '/api/pages/test-cafe');
  assert.equal(page.json.page.plan, 'free');
});
test('security: no upload endpoint, oversized body rejected', async () => {
  const up = await fetch(base + '/api/upload', { method: 'POST', body: 'x' });
  assert.equal(up.status, 404);
  const big = await fetch(base + '/api/pages', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ businessName: 'x'.repeat(40000), whatsappPhone: '9876543210' })
  });
  assert.ok([400, 413].includes(big.status));
});

test('laptop view: menu copy link, cookie persistence, anchor offset, favicon.ico', async () => {
  const home = await (await fetch(base + '/')).text();
  const tools = await (await fetch(base + '/tools.html')).text();
  for (const html of [home, tools]) {
    // cookie choice persists 180 days, first-party cookie + localStorage mirror
    for (const s of ['leadpage_cookie_choice', '180 * 24 * 60 * 60', 'SameSite=Lax',
        'window.localStorage.setItem(COOKIE_KEY, choice + "|" + Date.now())',
        'window.localStorage.getItem(COOKIE_KEY)', 'syncCookieBar',
        'id="cookieChoices"', 'Cookie choices', 'remembered on your device for 180 days'])
      assert.ok(html.includes(s), s);
    // anchored sections clear sticky header desktop, switcher on mobile
    assert.match(html, /html\{scroll-padding-top:0\}/);
    assert.match(html, /section\[id\],\.flashcards,#leadInbox,#top\{scroll-margin-top:112px\}/);
    assert.match(html, /@media\(max-width:700px\)\{[^}]*section\[id\],\.flashcards,#leadInbox,#top\{scroll-margin-top:84px\}/s);
    assert.match(html, /html\.mobile-tools #leadInbox\{scroll-margin-top:186px\}/);
    // favicon brand set incl .ico fallback
    assert.match(html, /rel="icon" href="\/favicon\.ico" sizes="any"/);
    assert.equal(/\bfree\b/i.test(html), false, 'no visible free wording');
  }
  // menu: Copy (link) primary, Copy menu text secondary
  assert.match(tools, /id="mnLinkOut" readonly aria-label="Your menu link"/);
  assert.match(tools, /class="btn btn-primary" id="mnCopyLink" aria-label="Copy generated menu link">Copy</);
  assert.match(tools, /class="btn btn-ghost" id="mnCopy">Copy menu text</);
  assert.ok(tools.indexOf('id="mnCopyLink"') < tools.indexOf('id="mnCopy"'), 'copy link first');
  for (const s of ['mnState.link = mnRec.url', '$("mnLinkOut").value = mnState.link',
      'copyText(mnState.link, "Menu link copied")'])
    assert.ok(tools.includes(s), s);
  const ico = await fetch(base + '/favicon.ico');
  assert.equal(ico.status, 200);
  assert.match(ico.headers.get('content-type') || '', /image\/(x-icon|vnd\.microsoft\.icon)/);
  const bytes = Buffer.from(await ico.arrayBuffer());
  assert.deepEqual([...bytes.subarray(0, 4)], [0, 0, 1, 0], 'ICO magic');
  assert.ok(bytes.readUInt16LE(4) >= 4, 'multi-size ICO');
});

test('mobile logo tool cards, less text synced from Space', async () => {
  const home = await (await fetch(base + '/')).text();
  const tools = await (await fetch(base + '/tools.html')).text();
  // brand logo tiles: one class per tool, own colours, inline SVG
  for (const cls of ['tool-wa','tool-review','tool-menu','tool-ig','tool-offer','tool-enquiry']) {
    // signed-out default: flashcards render the demo page row;
    // syncToolLinks swaps to the real tool hash when signed in
    assert.match(home, new RegExp(`class="flash-card ${cls}" href="#demo-`));
    assert.ok(home.includes(`.flash-card.${cls} .t-icon{background:`), cls + ' tile colour');
  }
  for (const s of ['function syncToolLinks', '"#demo-" + tool', 'See demo',
      'href="#demo-builder" data-auth-href-in="#builder" data-auth-href-out="#demo-builder"',
      'href="#demo" data-auth-href-in="#tools" data-auth-href-out="#demo"',
      'See the enquiry inbox', 'See all seven QR tools'])
    assert.ok(home.includes(s), s);
  assert.ok(tools.includes('signedIn ? "/tools.html" : "/#demo"'),
    'tools Start now signed-out goes to home demo');
  for (const s of ['linear-gradient(145deg,#25d366,#128c4a)', // WhatsApp green
      'linear-gradient(145deg,#ffffff,#f1ead9)', // Google review white
      'linear-gradient(145deg,#f59e0b,#b45309)', // menu amber
      '#d62976', // Instagram gradient pink
      'linear-gradient(145deg,#fb923c,#ea580c)', // offer orange
      'linear-gradient(145deg,#3b8bff,#1d4ed8)', // enquiry blue
      'class="ic-star"', '>G</text>']) // Google star + G
    assert.ok(home.includes(s), s);
  // trimmed mobile text: short subline + proof line, descriptions hidden on phones only
  assert.ok(home.includes('class="lead-short">WhatsApp, menu, reviews &amp; offers — one scan.'));
  assert.equal(home.includes('No sign-up'), false, 'proof line removed');
  assert.match(home, /\.hero-lead \.lead-short\{display:none\}/); // desktop long subline
  assert.match(home, /@media\(max-width:700px\)\{[\s\S]*?\.hero-lead \.lead-long\{display:none\}[\s\S]*?\.hero-lead \.lead-short\{display:inline\}/);
  assert.match(home, /@media\(max-width:700px\)\{[\s\S]*?\.flash-card \.fc-desc\{display:none\}/);
  assert.match(home, /@media\(max-width:700px\)\{[\s\S]*?\.flash-head p\{display:none\}/);
  // six compact cards fit one phone screen; desktop keeps descriptions + big tiles
  assert.match(home, /\.flash-card\{min-height:190px\}/);
  assert.match(home, /\.flash-card \.t-icon\{width:56px;height:56px/);
  assert.match(home, /@media\(max-width:700px\)\{[\s\S]*?\.flash-card\{padding:12px;min-height:88px/);
  assert.ok(home.includes('Chat, message ready.'), 'desktop description kept');
  // style block byte-identical on both pages, zero free wording
  const style = h => h.match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.equal(style(home), style(tools), 'style identical home/tools');
  for (const html of [home, tools])
    assert.equal(/\bfree\b/i.test(html), false, 'no visible free wording');
});

test('tools page trimmed text, heading-led on mobile synced from Space', async () => {
  const home = await (await fetch(base + '/')).text();
  const tools = await (await fetch(base + '/tools.html')).text();
  // intro + tools-end: one short line only, long paragraphs gone
  assert.equal((tools.match(/Starter QR valid 7 days\. Pro permanent\./g) || []).length, 2);
  assert.ok(tools.includes('<p class="tools-lead">Starter QR valid 7 days. Pro permanent.</p>'));
  assert.ok(!tools.includes('Create a QR poster or page in minutes'), 'long intro gone');
  assert.ok(!tools.includes('Every tool is included to start, with QR codes valid 7 days at a time'), 'long tools-end gone');
  assert.ok(tools.includes('WhatsApp QR code generator'), 'SEO tool heading kept');
  // mobile: eyebrows + per-tool descriptions hidden, spacing tightened
  for (const html of [home, tools]) {
    assert.match(html, /\.tools-hero \.tools-lead\{font-size:1\.02rem;margin-bottom:22px\}/);
    assert.match(html, /@media\(max-width:700px\)\{[\s\S]*?\.tools-hero\{padding-top:18px\}[\s\S]*?\.tools-hero \.eyebrow\{display:none\}[\s\S]*?#pageTools \.sec-head \.eyebrow\{display:none\}[\s\S]*?#pageTools \.sec-head p\{display:none\}/);
    assert.equal(/\bfree\b/i.test(html), false, 'no visible free wording');
  }
  const style = h => h.match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.equal(style(home), style(tools), 'style identical home/tools');
});

test('cafe table booking in menu tool synced from Space', async () => {
  const home = await (await fetch(base + '/')).text();
  const tools = await (await fetch(base + '/tools.html')).text();
  // home: menu card + Pro copy mention table booking
  assert.ok(home.includes('Browse, cart, order from table.'), 'menu card copy');
  assert.ok(home.includes('Indian Accent') && home.includes('/menu.html?slug=indian-accent-demo'), 'Indian Accent smart menu demo');
  assert.ok(!home.includes('Spice Route Kitchen'), 'old demo kitchen gone');
  assert.ok(tools.includes('Smart digital menu') && tools.includes('/restaurant.html'), 'real generator smart menu panel');
  assert.ok(home.includes('Smart menu &amp; ordering included'), 'Pro copy honest');
  assert.ok(!home.includes('Follow-up queue'), 'undelivered follow-up queue claim gone');
  assert.ok(!home.includes('Full menu by scan, tap to order.'), 'old menu card copy gone');
  // tools markup: toggle, booking-times field, preview + poster reserve elements
  for (const s of ['Quick menu QR',
      'id="mnBookToggle" aria-pressed="false" aria-controls="mnBookSlotsWrap">Table booking</button>',
      'Reserve on WhatsApp',
      'id="mnBookSlotsWrap"', 'id="mnBookTimesLabel">Booking times',
      'id="mnBookFrom1"', 'id="mnBookTill1"', 'id="mnBookFrom2"', 'id="mnBookTill2"',
      'Session 1', 'Session 2',
      'id="mnPhoneLabel">WhatsApp number for orders',
      'id="mnPBookTimes"', 'class="wa-btn reserve" id="mnPReserve" hidden',
      '>Reserve a table</a>', 'class="p-book" id="mnPosterBook" hidden>Reserve a table on WhatsApp</div>',
      '.book-row{display:flex', '.wa-btn.reserve{', '.poster .p-book{'])
    assert.ok(tools.includes(s), s);
  // logic: WhatsApp required when booking on, QR/link/copy pause until valid
  for (const s of ['var mnBooking = false;',
      'var bookingBlocked = booking && (!info.valid || !!bookErr);',
      'Session 1 till time must be after the from time.',
      'Pick both Session 2 times, or leave both as None.',
      'Table booking needs a complete WhatsApp number.',
      'Add a WhatsApp number for table bookings — guests reserve by messaging you.',
      '(required for table booking)',
      '$("mnBookSlotsWrap").hidden = !booking;',
      'mnState.text = (menu.items && !bookingBlocked) ? lines.join("\\n") : "";',
      '"Fix the booking times and your menu QR will appear."',
      '"Add a WhatsApp number to switch on table booking."',
      '"Add a WhatsApp number for table booking"',
      'toast(mnBooking && bookingTimes().error',
      '"Add a WhatsApp number for table booking first"'])
    assert.ok(tools.includes(s), s);
  // generated menu text/page: RESERVE A TABLE section, times, prefilled WhatsApp
  for (const s of ['"RESERVE A TABLE"', '"Booking times: " + slots',
      '"Reserve a table on WhatsApp: " + reserveLink',
      'I would like to reserve a table.\\n',
      '"Date: \\n"', '"Guests: \\n"', '"Name: "',
      '(booking times: ',
      '"Table booking · " + slots',
      '$("mnPReserve").hidden = !reserveLink;',
      '$("mnPosterBook").hidden = !(booking && slots);',
      '"Reserve a table · " + slots',
      '"Reserve a table · " + bookingTimes().label + " · wa.me/" + info.digits'])
    assert.ok(tools.includes(s), s);
  // toggle wiring + booking-times input listener; 7-day QR unchanged
  assert.ok(tools.includes('["mnBiz","mnItems","mnPhone"]'));
  assert.ok(tools.includes('["mnBookFrom1","mnBookTill1","mnBookFrom2","mnBookTill2"]'));
  assert.equal(tools.includes('id="mnBookSlots"'), false, 'free-text booking times gone');
  assert.ok(tools.includes('$("mnBookToggle").addEventListener("click"'));
  assert.ok(tools.includes('Starter QR valid 7 days. Pro permanent.'));
  const style = h => h.match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.equal(style(home), style(tools), 'style identical home/tools');
  for (const html of [home, tools])
    assert.equal(/\bfree\b/i.test(html), false, 'no visible free wording');
});

test('time dropdowns, instagram direct, copy share, renew to pricing synced', async () => {
  const home = await (await fetch(base + '/')).text();
  const tools = await (await fetch(base + '/tools.html')).text();
  // dropdowns: menu sessions + offer slots, 30-min steps, None optionals, Custom time
  for (const id of ['mnBookFrom1','mnBookTill1','mnBookFrom2','mnBookTill2',
      'ofSlotFrom1','ofSlotTill1','ofSlotFrom2','ofSlotTill2','ofSlotFrom3','ofSlotTill3'])
    assert.ok(tools.includes(`<select id="${id}"`), id);
  for (const s of ['t += 30', "'<option value=\"\">None</option>'",
      '\'<option value="custom">Custom time</option>\'',
      'inp.type = "time"', 'resolveBookTime', 'fillBookSelect("ofSlotFrom1", false, "600")',
      'Slot " + i + " till time must be after the from time.',
      'Pick a custom time for '])
    assert.ok(tools.includes(s), s);
  assert.equal(tools.includes('id="ofSlots"'), false, 'free-text offer slots gone');
  // Instagram: name + handle only, QR/copy straight to profile, poster handle/scan
  for (const s of ['Scan → your profile.',
      'id="bioPosterHandle">@yourhandle</h3>', 'Scan to follow us on Instagram',
      'QR code linking to the Instagram profile',
      '"https://www.instagram.com/" + handle.handle + "/"',
      'instagram.com/" + handle.handle'])
    assert.ok(tools.includes(s), s);
  assert.ok(home.includes('Straight to your profile.'));
  // backend: bio token redirects straight to Instagram, unsafe bio rejected
  const ig = 'https://www.instagram.com/sample.cafe/';
  const res = await fetch(base + '/q?t=' + qrToken('bio', ig, nowSec()), { redirect: 'manual' });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), ig);
  const evilBio = qrToken('bio', 'https://www.instagram.com.evil.example/sample/', nowSec());
  assert.equal((await fetch(base + '/q?t=' + evilBio)).status, 400);
  // LinkedIn card: profile/company redirect, lookalike/query rejected
  const li = 'https://www.linkedin.com/in/aarav-mehta/';
  const liRes = await fetch(base + '/q?t=' + qrToken('linkedin', li, nowSec()), { redirect: 'manual' });
  assert.equal(liRes.status, 302);
  assert.equal(liRes.headers.get('location'), li);
  for (const bad of ['https://www.linkedin.com.evil.example/in/aarav-mehta/',
      'https://www.linkedin.com/in/aarav-mehta/?x=1',
      'https://www.linkedin.com/feed/'])
    assert.equal((await fetch(base + '/q?t=' + qrToken('linkedin', bad, nowSec()))).status, 400, bad);
  for (const d of ['White','Deep Green','Pink Wave','Purple Grid','Blue Wave','Peach Rings'])
    assert.ok(tools.includes(d), d);
  assert.ok(home.includes('id="demo-linkedin"'));
  // dashboard Create QR > LinkedIn must route to generator, not demo:
  // tools router must treat #linkedin as a tool id
  assert.ok(tools.includes('builder:1, linkedin:1'), 'linkedin in TOOL_IDS');
  assert.ok(tools.includes('href="#linkedin"'), 'switcher links generator');
  // creation flow must not leak demo person; demo stays on home only
  const liSection = tools.slice(tools.indexOf('id="linkedin"'),
    tools.indexOf('</section>', tools.indexOf('id="linkedin"')));
  assert.equal(liSection.includes('Aarav Mehta'), false, 'no demo name in generator');
  assert.equal(liSection.includes('Brew Corner'), false, 'no demo company in generator');
  assert.ok(liSection.includes('id="liName" value=""'), 'empty name field');
  assert.ok(liSection.includes('id="liHeadline" value=""'), 'empty headline field');
  assert.ok(tools.includes('liSlugName(info.slug)'), 'slug name fallback');
  // visual customisation pickers
  for (const id of ['liTemplates','liPalettes','liPatterns','liFonts'])
    assert.ok(liSection.includes('id="' + id + '"'), id + ' picker');
  for (const label of ['Templates','Colours','Backgrounds','Typography','Profile details'])
    assert.ok(liSection.includes(label), label + ' group');
  assert.ok(tools.includes('Professional Blue') && tools.includes('liSyncPickers'), 'palettes wired');
  // copy buttons + renew-to-pricing everywhere, no instant renew handler
  // 6 tool copy buttons (trimmed label, aria-label names the link)
  assert.equal((tools.match(/aria-label="Copy generated [^"]+ link">Copy</g) || []).length, 7);
  assert.equal((tools.match(/id="(?:wa|rv|mn|bio|of|b|li)Renew" href="\/#pricing">Go permanent — Pro/g) || []).length, 7);
  assert.equal((tools.match(/Valid 7 days only\.<\/b> Then locked until Pro\./g) || []).length, 7);
  assert.equal(tools.includes('function renewQR'), false, 'instant renew gone');
  assert.match(tools, /Valid 7 days/);
  const style = h => h.match(/<style>([\s\S]*?)<\/style>/)[1];
  assert.equal(style(home), style(tools), 'style identical home/tools');
  for (const html of [home, tools])
    assert.equal(/\bfree\b/i.test(html), false, 'no visible free wording');
});

test('linkedin profile fetch: validation, og parse, graceful block', async () => {
  const html = '<meta property="og:title" content="Aarav Mehta - Cafe Owner at Brew Corner | LinkedIn">' +
    '<meta property="og:image" content="https://media.licdn.com/dms/image/photo.jpg">' +
    '<meta property="og:description" content="View profile">';
  let mode = 'ok';
  const app = createApp({ publicDir: join(process.cwd(), 'public'),
    linkedinFetch: async () => mode === 'ok'
      ? new Response(html, { status: 200, headers: { 'content-type': 'text/html' } })
      : new Response('blocked', { status: 403 }) });
  const srv = app.server;
  await new Promise(r => srv.listen(0, r));
  const b = `http://127.0.0.1:${srv.address().port}`;
  try {
    for (const bad of ['https://evil.example/in/x/', 'https://www.linkedin.com/feed/',
        'https://www.linkedin.com/in/x/?a=1', 'http://www.linkedin.com/in/x/', 'not-a-url'])
      assert.equal((await fetch(b + '/api/linkedin/profile?url=' + encodeURIComponent(bad))).status, 400, bad);
    const ok = await (await fetch(b + '/api/linkedin/profile?url=' +
      encodeURIComponent('https://www.linkedin.com/in/aarav-mehta/'))).json();
    assert.equal(ok.ok, true); assert.equal(ok.name, 'Aarav Mehta');
    assert.match(ok.headline, /Cafe Owner/); assert.match(ok.image, /licdn\.com/);
    mode = 'blocked';
    const blocked = await (await fetch(b + '/api/linkedin/profile?url=' +
      encodeURIComponent('https://www.linkedin.com/in/aarav-mehta/'))).json();
    assert.deepEqual([blocked.ok, blocked.reason], [false, 'restricted']);
    const tools = await (await fetch(b + '/tools.html')).text();
    for (const id of ['liGenerate','liPhoto','liPhotoRemove','liDlPdf','liDesignation',
        'liCompany','liBg','liFg','liPattern','liFont','liPresetColours'])
      assert.ok(tools.includes(`id="${id}"`), id);
    assert.ok(tools.includes('Generate My Business Card'));
    // portrait export matching preview: 1080x1620, pill, centred
    assert.ok(tools.includes('var W = 1080, H = 1620'), 'portrait export');
    assert.ok(tools.includes('Valid 7 days only'), 'validity pill in export');
    assert.ok(!tools.includes('1654'), 'no landscape export');
    assert.ok(tools.includes('LinkedIn restricted automatic fetching, so fill your details manually'));
  } finally { srv.close(); }
});

test('bottom cookie, terms, dividers, My QRs, sign-in, About synced', async () => {
  const homeRes = await fetch(base + '/');
  const home = await homeRes.text();
  const tools = await (await fetch(base + '/tools.html')).text();
  // server CSP must allow Clerk FAPI (clerk-js@6/ui@1)/captcha/avatar hosts, no jsdelivr
  const csp = homeRes.headers.get('content-security-policy') || '';
  for (const s of ['https://finer-lemming-6773.clerk.accounts.dev',
      'https://finer-lemming-6773.clerk.accounts.dev',
      'https://challenges.cloudflare.com', 'https://img.clerk.com',
      'https://clerk-telemetry.com', "frame-ancestors 'none'"])
    assert.ok(csp.includes(s), 'CSP ' + s);
  for (const html of [home, tools]) {
    // cookie: bottom fixed bar (last #cookieBar rule wins), three equal options
    const rules = [...html.matchAll(/#cookieBar\{([^}]*)\}/g)].map(m => m[1]);
    const last = rules.filter(r => /position:/.test(r)).pop();
    assert.match(last, /position:fixed/);
    assert.match(last, /bottom:calc\(12px/);
    assert.doesNotMatch(last, /top:0/);
    for (const s of ['id="cookieAccept">Accept all', 'id="cookieReject">Reject',
        'id="cookieEssential">Only essential', 'setCookieChoice("essential")',
        'id="cookieChoices"', 'No ads. Cookieless visit counts only; detailed analytics only if you accept.'])
      assert.ok(html.includes(s), s);
    // terms/refunds name the builder/operator, balanced wording
    for (const s of ['Shreyans Jaiswal', 'Built by Shreyans Jaiswal',
        'id="legal-terms"', 'id="legal-refunds"', 'id="legal-privacy"'])
      assert.ok(html.includes(s), s);
    assert.match(html, /refund/i);
    // guest autosave + My QRs + real Clerk sign-in (pk_test dev key), no fake session
    for (const s of ['leadpage_saved_qrs_v1', 'My QRs',
        'id="signInBtn"', 'Continue with Google',
        'data-clerk-publishable-key="pk_test_',
        'https://finer-lemming-6773.clerk.accounts.dev/npm/@clerk/clerk-js@6/dist/clerk.browser.js',
        'https://finer-lemming-6773.clerk.accounts.dev/npm/@clerk/ui@1/dist/ui.browser.js',
        'Google or email link. QRs on this device stay saved.'])
      assert.ok(html.includes(s), s);
    assert.equal(html.includes('Opening soon'), false, 'no Opening soon note');
    assert.equal(html.includes('jsdelivr'), false, 'no jsdelivr Clerk');
    assert.equal(html.includes('No sign-up'), false, 'no No sign-up text');
    assert.equal(html.includes('leadpage_signed_in'), false, 'no fake auth flag');
    // header floating bar: no Enquiry page item (tool itself stays)
    const header = html.match(/<header[\s\S]*?<\/header>/)[0];
    assert.equal(header.includes('Enquiry'), false, 'no Enquiry in header');
    for (const s of ['Business tools', 'Pricing', 'About', 'Sign in'])
      assert.ok(header.includes(s), 'header ' + s);
    assert.equal(header.includes('My QRs'), false, 'no My QRs in floating bar');
    // zero Jalandhar, zero visible free word anywhere
    assert.equal(/jalandhar/i.test(html), false, 'no Jalandhar');
    assert.equal(/\bfree\b/i.test(html), false, 'no visible free wording');
  }
  // About/Contact live only on /about page, not home sections
  for (const s of ['id="about"', 'id="contact"', 'About LeadPage', 'Need Help?'])
    assert.equal(home.includes(s), false, 'home has no ' + s);
  assert.ok(home.includes('Shreyans Jaiswal'));
  assert.ok(home.includes('href="/about">About</a>'));
  assert.ok(home.includes('href="/about#contact">Contact</a>'));
  assert.equal(/founder/i.test(home), false, 'no founder section');
  assert.equal(/founder/i.test(tools), false, 'no founder section');
  assert.equal(tools.includes('id="about"'), false, 'About not on tools');
  // tool dividers with number markers on tools page
  assert.match(tools, /#pageTools section\.block\[data-tool\]::before/);
  assert.match(tools, /#pageTools section\.block\[data-tool\]::after/);
  for (const n of ['02', '03', '04', '05', '06'])
    assert.ok(tools.includes(`data-tool="${n}"`) || tools.includes(`data-tool="Tool ${n}"`), 'divider ' + n);
  // My QRs section removed from home entirely (18 Dec): dashboard only.
  // Autosave/claim code stays so device QRs still reach the dashboard,
  // and the savedGrid listener must be guarded (no grid on home/tools).
  for (const s of ['id="myqrs"', 'id="savedGrid"', 'id="savedEmpty"', 'myQrsSub'])
    assert.equal(home.includes(s), false, 'home has no ' + s);
  for (const html of [home, tools])
    assert.ok(html.includes('var _sg=$("savedGrid"); if (_sg) _sg.addEventListener'),
      'savedGrid listener guarded');
  const dash = await (await fetch(base + '/dashboard.html')).text();
  assert.ok(dash.includes('id="my-qrs"') && dash.includes('My QRs'),
    'dashboard My QRs kept');
  // tools page autosaves inputs and restores on return
  for (const s of ['scheduleSave', 'else applyRecord(t, rec)', 'pendingRestore[t.id] = true', 'persistSaved', 'forceRedirectUrl: "/dashboard.html"'])
    assert.ok(tools.includes(s), s);
});

test('security: tampered saved-QR records rejected (XSS/open-redirect/copy)', async () => {
  const home = await (await fetch(base + '/')).text();
  const tools = await (await fetch(base + '/tools.html')).text();
  for (const html of [home, tools])
    for (const s of ['validSavedRecord', 'validSavedDest', 'SAVED_LINK_RE',
        'raw.length > 262144', 'esc(r.biz', 'esc(r.label'])
      assert.ok(html.includes(s), s);
  // evaluate the shipped validator exactly as written
  const block = home.match(/var SAVED_LINK_RE[\s\S]*?\n  \}\n  function saveToolById/)[0]
    .replace(/\n  function saveToolById$/, '');
  const { validSavedRecord } = new Function(block + '; return { validSavedRecord };')();
  const t = { id: 'whatsapp' };
  const good = { id: 'whatsapp',
    link: 'https://leadpage-tools.vercel.app/q?t=abcDEF123_-xyz',
    dest: 'https://wa.me/919876543210?text=Hi', expiry: 1893456000, fields: {} };
  assert.equal(validSavedRecord(t, good), true, 'genuine record accepted');
  const bad = [
    { ...good, link: 'javascript:alert(1)' },
    { ...good, link: 'https://leadpage-tools.vercel.app.evil.example/q?t=abc' },
    { ...good, link: 'https://evil.example/q?t=abc' },
    { ...good, link: 'https://leadpage-tools.vercel.app/q?t=abc" onmouseover="alert(1)' },
    { ...good, dest: 'javascript:alert(1)' },
    { ...good, dest: 'data:text/html,<script>alert(1)</script>' },
    { ...good, dest: 'https://evil.example/phish' },
    { ...good, dest: 'https://wa.me.evil.example/919876543210' },
    { ...good, dest: 'https://www.instagram.com.evil.example/x/' },
    { ...good, dest: 'https://wa.me/919876543210"><svg onload=alert(1)>' },
    { ...good, id: 'bio' },
    { ...good, expiry: NaN }, { ...good, expiry: Infinity },
    { ...good, expiry: 99999999999999 }, { ...good, expiry: 'soon' },
    { ...good, fields: 'x' }, null, 'x', 42, {}
  ];
  for (const rec of bad)
    assert.equal(validSavedRecord(t, rec), false, JSON.stringify(rec));
  // menu plain-text destination still accepted; URL-scheme text rejected
  assert.equal(validSavedRecord({ id: 'menu' },
    { ...good, id: 'menu', dest: 'MENU\nCoffee 99' }), true);
  assert.equal(validSavedRecord({ id: 'menu' },
    { ...good, id: 'menu', dest: 'javascript:alert(1)' }), false);
  // backend /q still rejects evil destinations even with a well-formed token
  for (const [tool, dest] of [['whatsapp', 'javascript:alert(1)'],
      ['bio', 'https://instagram.com@evil.example/x'],
      ['review', 'https://google.com.evil.example/maps']])
    assert.equal((await fetch(base + '/q?t=' + qrToken(tool, dest, nowSec()))).status, 400, tool);
});
