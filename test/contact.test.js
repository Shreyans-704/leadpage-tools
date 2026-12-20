import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { createApp } from '../src/app.js';
import { MemoryStore, FileStore } from '../src/store.js';
import { SCHEMA_SQL } from '../src/postgres-store.js';
import {
  SUPPORT_CATEGORIES, validateSupportSubmission, sanitizeSourcePage,
  createSupportMailer, dotStuff
} from '../src/support.js';

const VALID = {
  name: 'Asha Rao',
  email: 'asha@example.com',
  subject: 'QR not opening',
  category: 'QR Code Issues',
  message: 'Hello team,\n\nMy printed QR stopped opening today. Please help.',
  source: '/tools.html'
};

async function start(extra = {}) {
  const { server, store } = createApp({
    superAdminClerkUserId: 'user_super',
    // Isolate from any real provider env: no provider configured by default.
    supportEmail: { env: {} },
    clerk: { verifyFn: async token => ({
      'tok-super': { sub: 'user_super', email: 'owner@example.com' },
      'tok-user': { sub: 'user_1', email: 'one@example.com' }
    }[token] || null) },
    ...extra
  });
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, token, opts = {}) => {
    const r = await fetch(base + path, { ...opts, headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}) } });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const contact = (body, token = null) =>
    call('/api/contact', token, { method: 'POST', body: JSON.stringify(body) });
  return { server, store, base, call, contact };
}

test('support validation: categories exact, sanitization, source allowlist', () => {
  assert.deepEqual(SUPPORT_CATEGORIES, [
    'Technical Issue / Bug Report', 'Payment & Subscription Issues',
    'Account & Login Issues', 'QR Code Issues',
    'Feature Request', 'General Enquiry', 'Other']);
  const ok = validateSupportSubmission({
    ...VALID,
    message: 'First line\u200B with tricks.\r\n\r\nSecond paragraph\u202E here, thanks!'
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.message,
    'First line with tricks.\n\nSecond paragraph here, thanks!');
  assert.equal(ok.value.source, 'https://leadpage-tools.vercel.app/tools.html');
  assert.equal(sanitizeSourcePage(undefined), 'https://leadpage-tools.vercel.app/');
  assert.equal(sanitizeSourcePage('https://evil.example/phish'),
    'https://leadpage-tools.vercel.app/');
  assert.equal(sanitizeSourcePage('https://leadpage-tools.vercel.app/dashboard.html'),
    'https://leadpage-tools.vercel.app/dashboard.html');
  assert.equal(sanitizeSourcePage('javascript:alert(1)'),
    'https://leadpage-tools.vercel.app/');
});

test('contact validation errors: fields, lengths, header injection', async () => {
  const { server, store, contact } = await start({
    contactRateLimit: { windowMs: 60_000, max: 100 } });
  try {
    const cases = [
      [{ ...VALID, name: '' }, 'name'],
      [{ ...VALID, name: 'A' }, 'name'],
      [{ ...VALID, name: 'A'.repeat(81) }, 'name'],
      [{ ...VALID, name: 'Asha\r\nBcc: victim@example.com' }, 'name'],
      [{ ...VALID, email: '' }, 'email'],
      [{ ...VALID, email: 'not-an-email' }, 'email'],
      [{ ...VALID, email: 'asha@example.com\r\nBcc: victim@example.com' }, 'email'],
      [{ ...VALID, subject: '' }, 'subject'],
      [{ ...VALID, subject: 'Hi' }, 'subject'],
      [{ ...VALID, subject: 'S'.repeat(121) }, 'subject'],
      [{ ...VALID, subject: 'Help\r\nBcc: victim@example.com' }, 'subject'],
      [{ ...VALID, category: '' }, 'category'],
      [{ ...VALID, category: 'Billing' }, 'category'],
      [{ ...VALID, message: '' }, 'message'],
      [{ ...VALID, message: 'too short' }, 'message'],
      [{ ...VALID, message: 'M'.repeat(4001) }, 'message']
    ];
    for (const [body, field] of cases) {
      const r = await contact(body);
      assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
      assert.equal(r.body.error, 'validation_failed');
      assert.ok(r.body.errors[field], 'expected error for ' + field);
    }
    assert.equal(store.supportMessages.length, 0, 'invalid submissions store nothing');
  } finally { server.close(); }
});

test('contact honeypot pretends success and stores nothing', async () => {
  const { server, store, call, contact } = await start();
  try {
    const r = await contact({ ...VALID, website: 'https://spam.example' });
    assert.equal(r.status, 202);
    assert.equal(store.supportMessages.length, 0);
    await call('/api/me', 'tok-super');
    const list = await call('/api/admin/support', 'tok-super');
    assert.equal(list.body.messages.length, 0);
  } finally { server.close(); }
});

test('contact rate limit: 5 per 10 minutes per IP, then 429', async () => {
  const { server, store, contact } = await start();
  try {
    for (let i = 0; i < 5; i++) {
      const r = await contact({ ...VALID, subject: 'Issue number ' + i,
        message: 'Message body number ' + i + ' with enough detail.' });
      assert.equal(r.status, 201);
    }
    const sixth = await contact({ ...VALID, subject: 'One too many',
      message: 'This sixth message should be rate limited.' });
    assert.equal(sixth.status, 429);
    assert.equal(sixth.body.error, 'rate_limited');
    assert.equal(store.supportMessages.length, 5);
  } finally { server.close(); }
});

test('contact with no email provider: stored, not_configured, admin-only inbox', async () => {
  const { server, store, call, contact } = await start();
  try {
    const r = await contact(VALID);
    assert.equal(r.status, 201);
    assert.equal(r.body.ok, true);
    assert.ok(r.body.id.startsWith('sup_'));
    assert.equal(r.body.referenceId, r.body.id);
    assert.equal(r.body.emailStatus, 'not_configured');

    // Admin inbox: anon 401, regular user 403 with no data leak.
    const anon = await call('/api/admin/support', null);
    assert.equal(anon.status, 401);
    assert.equal(anon.body.messages, undefined);
    await call('/api/me', 'tok-user');
    const user = await call('/api/admin/support', 'tok-user');
    assert.equal(user.status, 403);
    assert.equal(user.body.messages, undefined);
    assert.ok(!JSON.stringify(user.body).includes(VALID.message));

    await call('/api/me', 'tok-super');
    const list = await call('/api/admin/support', 'tok-super');
    assert.equal(list.status, 200);
    assert.equal(list.body.messages.length, 1);
    const msg = list.body.messages[0];
    assert.equal(msg.id, r.body.id);
    assert.equal(msg.status, 'new');
    assert.equal(msg.emailStatus, 'not_configured');
    assert.equal(msg.emailAttempts, 0);
    assert.equal(msg.source, 'https://leadpage-tools.vercel.app/tools.html');
    assert.equal(list.body.open, 1);

    // Audit records receipt without the message body.
    const audit = await call('/api/admin/audit', 'tok-super');
    const entry = audit.body.entries.find(e => e.action === 'support.message_received');
    assert.ok(entry);
    assert.ok(!JSON.stringify(entry).includes('printed QR stopped'));
    assert.equal(store.supportMessages.length, 1);
  } finally { server.close(); }
});

test('contact with fake provider: exact subject/body/Reply-To, email sent', async () => {
  const sent = [];
  const { server, call, contact } = await start({
    supportEmail: {
      env: {},
      fromEmail: 'LeadPage Support <support@example.com>',
      send: async email => { sent.push(email); return { status: 'sent', id: 'fake_1' }; }
    } });
  try {
    const r = await contact(VALID);
    assert.equal(r.status, 201);
    assert.equal(r.body.emailStatus, 'sent');
    assert.equal(sent.length, 1);
    const email = sent[0];
    assert.equal(email.to, 'shreyansjaiswalgskills704@gmail.com');
    assert.equal(email.from, 'LeadPage Support <support@example.com>');
    assert.equal(email.replyTo, 'asha@example.com');
    assert.equal(email.subject, '[LeadPage Support] \u2013 QR Code Issues');
    for (const line of [
      'Customer Name: Asha Rao',
      'Customer Email: asha@example.com',
      'Issue Category: QR Code Issues',
      'Subject: QR not opening',
      'Message:',
      'My printed QR stopped opening today. Please help.',
      'Website Source: https://leadpage-tools.vercel.app/tools.html',
      'Reference ID: ' + r.body.id
    ]) assert.ok(email.text.includes(line), 'body missing: ' + line);
    assert.match(email.text, /Submission Date & Time: .+ IST \(Asia\/Kolkata\)/);

    await call('/api/me', 'tok-super');
    const msg = (await call('/api/admin/support', 'tok-super')).body.messages[0];
    assert.equal(msg.emailStatus, 'sent');
    assert.equal(msg.emailProvider, 'custom');
    assert.equal(msg.emailAttempts, 1);
    assert.ok(msg.emailSentAt);

    // Retry after a successful send is refused.
    const retry = await call('/api/admin/support/' + msg.id + '/retry-email',
      'tok-super', { method: 'POST', body: '{}' });
    assert.equal(retry.status, 409);
    assert.equal(sent.length, 1);
  } finally { server.close(); }
});

test('Resend provider via injected fetch: request shape + failure status', async () => {
  const calls = [];
  let failNext = false;
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (failNext) return { ok: false, status: 401, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ id: 're_123' }) };
  };
  const { server, call, contact } = await start({
    supportEmail: { env: {}, resendApiKey: 'test-key',
      fromEmail: 'support@example.com', fetchImpl } });
  try {
    const r = await contact(VALID);
    assert.equal(r.body.emailStatus, 'sent');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://api.resend.com/emails');
    assert.equal(calls[0].opts.method, 'POST');
    assert.equal(calls[0].opts.headers.authorization, 'Bearer test-key');
    const payload = JSON.parse(calls[0].opts.body);
    assert.equal(payload.from, 'support@example.com');
    assert.deepEqual(payload.to, ['shreyansjaiswalgskills704@gmail.com']);
    assert.equal(payload.reply_to, 'asha@example.com');
    assert.equal(payload.subject, '[LeadPage Support] \u2013 QR Code Issues');

    failNext = true;
    const r2 = await contact({ ...VALID, subject: 'Second issue',
      message: 'A second distinct message that will fail to send.' });
    assert.equal(r2.status, 201, 'stored even when email fails');
    assert.equal(r2.body.emailStatus, 'failed');
    await call('/api/me', 'tok-super');
    const list = await call('/api/admin/support?emailStatus=failed', 'tok-super');
    assert.equal(list.body.messages.length, 1);
    assert.equal(list.body.messages[0].emailProvider, 'resend');
    assert.equal(list.body.messages[0].emailError, 'resend_http_401');
  } finally { server.close(); }
});

test('email failure is stored honestly; admin retry then succeeds', async () => {
  let attempts = 0;
  const { server, call, contact } = await start({
    supportEmail: {
      env: {}, fromEmail: 'support@example.com',
      send: async () => {
        attempts++;
        if (attempts === 1) throw new Error('provider down');
        return { status: 'sent' };
      }
    } });
  try {
    const r = await contact(VALID);
    assert.equal(r.status, 201);
    assert.equal(r.body.emailStatus, 'failed');

    // Retry is admin-only.
    assert.equal((await call('/api/admin/support/' + r.body.id + '/retry-email',
      null, { method: 'POST', body: '{}' })).status, 401);
    await call('/api/me', 'tok-user');
    assert.equal((await call('/api/admin/support/' + r.body.id + '/retry-email',
      'tok-user', { method: 'POST', body: '{}' })).status, 403);

    await call('/api/me', 'tok-super');
    const retry = await call('/api/admin/support/' + r.body.id + '/retry-email',
      'tok-super', { method: 'POST', body: '{}' });
    assert.equal(retry.status, 200);
    assert.equal(retry.body.emailStatus, 'sent');
    assert.equal(retry.body.message.emailAttempts, 2);
    assert.ok(retry.body.message.emailSentAt);
    const audit = await call('/api/admin/audit', 'tok-super');
    assert.ok(audit.body.entries.some(e => e.action === 'support.email_retry'));
  } finally { server.close(); }
});

test('idempotency key and duplicate content return the existing record', async () => {
  let sends = 0;
  const { server, store, contact } = await start({
    contactRateLimit: { windowMs: 60_000, max: 100 },
    supportEmail: { env: {}, fromEmail: 'support@example.com',
      send: async () => { sends++; return { status: 'sent' }; } } });
  try {
    const body = { ...VALID, idempotencyKey: 'submit-key-1234' };
    const first = await contact(body);
    const replay = await contact(body);
    assert.equal(first.status, 201);
    assert.equal(replay.status, 201);
    assert.equal(replay.body.id, first.body.id);
    assert.equal(replay.body.duplicate, true);
    assert.equal(store.supportMessages.length, 1);
    assert.equal(sends, 1, 'no second email for an idempotent replay');

    // Same content, no key, inside the duplicate window.
    const dup = await contact(VALID);
    assert.equal(dup.body.id, first.body.id);
    assert.equal(store.supportMessages.length, 1);
    assert.equal(sends, 1);
  } finally { server.close(); }
});

test('admin support: status patch, filters, validation, 404', async () => {
  const { server, call, contact } = await start({
    contactRateLimit: { windowMs: 60_000, max: 100 } });
  try {
    const a = await contact(VALID);
    await contact({ ...VALID, email: 'rohit@example.com', subject: 'Billing question',
      category: 'Payment & Subscription Issues',
      message: 'My payment went through but Pro is not active yet.' });
    await call('/api/me', 'tok-super');
    await call('/api/me', 'tok-user');

    // Newest first + filters.
    let list = await call('/api/admin/support', 'tok-super');
    assert.equal(list.body.messages.length, 2);
    assert.equal(list.body.messages[0].subject, 'Billing question');
    list = await call('/api/admin/support?q=rohit', 'tok-super');
    assert.equal(list.body.messages.length, 1);
    list = await call('/api/admin/support?category=' +
      encodeURIComponent('QR Code Issues'), 'tok-super');
    assert.equal(list.body.messages.length, 1);
    assert.equal((await call('/api/admin/support?status=bogus', 'tok-super')).status, 400);

    // Status lifecycle + audit; regular user cannot patch.
    assert.equal((await call('/api/admin/support/' + a.body.id, 'tok-user',
      { method: 'PATCH', body: JSON.stringify({ status: 'closed' }) })).status, 403);
    for (const status of ['read', 'replied', 'closed', 'new']) {
      const r = await call('/api/admin/support/' + a.body.id, 'tok-super',
        { method: 'PATCH', body: JSON.stringify({ status }) });
      assert.equal(r.status, 200);
      assert.equal(r.body.message.status, status);
    }
    assert.equal((await call('/api/admin/support/' + a.body.id, 'tok-super',
      { method: 'PATCH', body: JSON.stringify({ status: 'bogus' }) })).status, 400);
    assert.equal((await call('/api/admin/support/sup_missing', 'tok-super',
      { method: 'PATCH', body: JSON.stringify({ status: 'read' }) })).status, 404);
    const audit = await call('/api/admin/audit', 'tok-super');
    assert.ok(audit.body.entries.some(e => e.action === 'support.status_changed'));
  } finally { server.close(); }
});

test('contact store failure returns 500 and never claims receipt', async () => {
  class BrokenStore extends MemoryStore {
    addSupportMessage() { throw new Error('disk on fire'); }
  }
  const { server, contact } = await start({ store: new BrokenStore() });
  try {
    const r = await contact(VALID);
    assert.equal(r.status, 500);
    assert.equal(r.body.ok, false);
    assert.equal(r.body.error, 'support_message_not_saved');
    assert.equal(r.body.id, undefined);
  } finally { server.close(); }
});

test('FileStore persists support messages across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'leadpage-support-'));
  const file = join(dir, 'data.json');
  try {
    const first = await start({ store: new FileStore(file) });
    const r = await first.contact(VALID);
    assert.equal(r.status, 201);
    first.server.close();

    const reopened = new FileStore(file);
    const messages = reopened.listSupportMessages();
    assert.equal(messages.length, 1);
    assert.equal(messages[0].id, r.body.id);
    assert.equal(messages[0].emailStatus, 'not_configured');
    reopened.updateSupportMessage(r.body.id, { status: 'replied' });
    assert.equal(new FileStore(file).getSupportMessage(r.body.id).status, 'replied');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('SMTP delivery: AUTH LOGIN, headers, dot-stuffing helper', async () => {
  assert.equal(dotStuff('.hello\n..world\nplain'), '..hello\r\n...world\r\nplain');
  const received = [];
  let dataMode = false;
  const smtpServer = net.createServer(socket => {
    socket.write('220 fake.local ESMTP\r\n');
    let buf = '';
    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, idx); buf = buf.slice(idx + 2);
        received.push(line);
        if (dataMode) {
          if (line === '.') { dataMode = false; socket.write('250 queued\r\n'); }
          continue;
        }
        if (line.startsWith('EHLO')) socket.write('250 fake.local\r\n');
        else if (line === 'AUTH LOGIN') socket.write('334 VXNlcm5hbWU6\r\n');
        else if (line === Buffer.from('smtp-user').toString('base64')) socket.write('334 UGFzc3dvcmQ6\r\n');
        else if (line === Buffer.from('smtp-pass').toString('base64')) socket.write('235 authenticated\r\n');
        else if (line.startsWith('MAIL FROM:')) socket.write('250 ok\r\n');
        else if (line.startsWith('RCPT TO:')) socket.write('250 ok\r\n');
        else if (line === 'DATA') { dataMode = true; socket.write('354 go ahead\r\n'); }
        else if (line === 'QUIT') socket.end('221 bye\r\n');
        else socket.write('250 ok\r\n');
      }
    });
  });
  await new Promise(r => smtpServer.listen(0, '127.0.0.1', r));
  try {
    const mailer = createSupportMailer({
      env: {}, fromEmail: 'LeadPage Support <support@example.com>',
      smtp: { host: '127.0.0.1', port: smtpServer.address().port,
        user: 'smtp-user', pass: 'smtp-pass' } });
    assert.equal(mailer.provider, 'smtp');
    const result = await mailer.send({
      id: 'sup_test123', ...VALID, source: 'https://leadpage-tools.vercel.app/tools.html',
      createdAt: new Date().toISOString() });
    assert.equal(result.status, 'sent');
    const transcript = received.join('\n');
    assert.ok(transcript.includes('MAIL FROM:<support@example.com>'));
    assert.ok(transcript.includes('RCPT TO:<shreyansjaiswalgskills704@gmail.com>'));
    assert.ok(transcript.includes('Reply-To: asha@example.com'));
    // Subject carries an en dash, so it travels RFC 2047 encoded.
    const subjectLine = received.find(l => l.startsWith('Subject: '));
    const decoded = Buffer.from(
      subjectLine.match(/=\?UTF-8\?B\?(.+)\?=/)[1], 'base64').toString('utf8');
    assert.equal(decoded, '[LeadPage Support] \u2013 QR Code Issues');
    const bodyB64 = received.slice(received.indexOf('') + 1)
      .filter(l => /^[A-Za-z0-9+/=]+$/.test(l)).join('');
    const body = Buffer.from(bodyB64, 'base64').toString('utf8');
    assert.ok(body.includes('Customer Name: Asha Rao'));
    assert.ok(body.includes('Reference ID: sup_test123'));
  } finally { smtpServer.close(); }
});

test('postgres schema: support_messages table, CHECKs, indexes, RLS', () => {
  const fileSql = readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
  for (const sql of [SCHEMA_SQL, fileSql]) {
    assert.match(sql, /CREATE TABLE IF NOT EXISTS support_messages/);
    assert.match(sql, /ALTER TABLE support_messages ENABLE ROW LEVEL SECURITY/);
    assert.match(sql, /idempotency_key TEXT UNIQUE/);
    assert.match(sql, /status IN \('new','read','replied','closed'\)/);
    assert.match(sql, /email_status IN \('pending','sent','failed','not_configured'\)/);
    for (const category of SUPPORT_CATEGORIES) {
      assert.ok(sql.includes("'" + category + "'"), 'missing category ' + category);
    }
    assert.match(sql, /idx_support_status_created/);
    assert.match(sql, /idx_support_email_status_created/);
    assert.match(sql, /idx_support_created/);
  }
});

test('admin UI: Support tab after Abuse Reports with real actions', () => {
  const admin = readFileSync(new URL('../public/admin.html', import.meta.url), 'utf8');
  assert.ok(admin.indexOf('"Abuse Reports"') < admin.indexOf('"Support"'),
    'Support tab sits after Abuse Reports');
  for (const marker of ['/api/admin/support', 'Support inbox', 'Retry email',
    'Mark read', 'Mark replied', 'Reopen', 'Reply by email', 'mailto:',
    'data-support-status', 'data-support-retry', 'Email not configured']) {
    assert.ok(admin.includes(marker), 'admin UI missing: ' + marker);
  }
});

// ---- About + Contact on /about (18 Dec): same floating bar and
// footer as the main page, signed in and out; /contact redirects.
const readPublic = name =>
  readFileSync(new URL('../public/' + name, import.meta.url), 'utf8');
const slice = (s, a, b) => s.slice(s.indexOf(a), s.indexOf(b) + b.length);

test('about page: floating bar and footer exactly match main page', () => {
  const home = readPublic('index.html');
  const about = readPublic('about.html');
  // Header identical except aria-current="page" on About.
  assert.equal(
    slice(about, '<header>', '</header>')
      .replace(' aria-current="page"', ''),
    slice(home, '<header>', '</header>'),
    'floating bar must match index.html exactly');
  assert.equal(slice(about, '<footer>', '</footer>'),
    slice(home, '<footer>', '</footer>'),
    'footer must match index.html exactly');
  assert.equal(slice(about, '<div id="cookieBar"', '</header>')
    .slice(0, slice(about, '<div id="cookieBar"', '</header>').indexOf('<header>')).trim(),
    slice(home, '<div id="cookieBar"', '</header>')
    .slice(0, slice(home, '<div id="cookieBar"', '</header>').indexOf('<header>')).trim(),
    'cookie bar must match index.html');
  // LeadPage first, then the signed-out/signed-in entries in order.
  const nav = slice(about, '<div class="nav">', '</header>');
  const order = ['class="brand"', 'id="navDemo">Business tools',
    'href="/#pricing">Pricing', 'href="/#faq">Questions',
    'href="/about" aria-current="page">About',
    'href="/about#contact">Contact', 'id="navViewDemo" hidden>View demo',
    'id="signInBtn">Sign in', 'id="themeToggle"', 'id="startNow"'];
  let at = -1;
  for (const marker of order) {
    const i = nav.indexOf(marker);
    assert.ok(i > at, 'nav order wrong at: ' + marker);
    at = i;
  }
  assert.ok(nav.includes('class="icon-moon"') && nav.includes('class="icon-sun"'),
    'theme toggle sun/moon icons');
  // Footer tool links + legal modal buttons + cookie choices.
  for (const marker of ['/tools.html#whatsapp', '/tools.html#review',
    '/tools.html#menu', '/tools.html#bio', '/tools.html#offer',
    '/tools.html#builder', 'id="footerViewDemo" hidden>View demo',
    'data-legal="refunds"', 'data-legal="cookies"',
    'id="cookieChoices">Cookie choices', 'data-legal="contact"',
    'href="/about">About Us', 'href="/about#contact">Contact Us',
    'href="/about#contact">Contact Support']) {
    assert.ok(about.includes(marker), 'about footer missing: ' + marker);
  }
  for (const marker of ['id="legalBack"', 'id="legalClose"',
    'id="legal-terms"', 'id="legal-privacy"', 'id="legal-refunds"',
    'id="legal-cookies"', 'id="legal-contact"', 'id="cookieAccept"',
    'id="cookieReject"', 'id="cookieEssential"', 'id="toast"',
    'id="signInBack"', 'id="googleSignIn"']) {
    assert.ok(about.includes(marker), 'about modal/cookie missing: ' + marker);
  }
});

test('about page: Clerk, auth-hint no-flash, avatar and Start-now logic', () => {
  const home = readPublic('index.html');
  const about = readPublic('about.html');
  const clerkTags = s => s.match(/<script defer[^>]*clerk[^>]*><\/script>/g);
  assert.deepEqual(clerkTags(about), clerkTags(home),
    'Clerk script tags must match index.html');
  assert.ok(about.indexOf('leadpage-auth-hint') < about.indexOf('<body>'),
    'auth hint must run in head, before first paint');
  assert.ok(about.indexOf('leadpage-theme') < about.indexOf('<body>'),
    'theme must be set in head, before first paint');
  for (const marker of [
    'auth-hint-signed-in', 'auth-resolved', 'leadpage-auth-initial',
    'function syncAuthUI', 'navDemo.hidden = !!currentUser',
    'navViewDemo.hidden = !currentUser',
    'footerViewDemo.hidden = !currentUser',
    'btn.classList.add("is-avatar")', 'avatar-initial',
    'currentUser.imageUrl', '"Open dashboard for "',
    'function openDashboard', 'window.location.assign("/dashboard.html")',
    'if (currentUser) openDashboard()',
    'function clerkAppearance', 'window.Clerk.load',
    '__internal_ClerkUICtor', 'clerk.openSignIn',
    'forceRedirectUrl: "/dashboard.html"',
    'signUpForceRedirectUrl: "/dashboard.html"',
    'function hasClerkHint', '__client_uat',
    'signedIn ? "/tools.html" : "/#demo"',
    'id="startNow" href="/#demo"',
    'function openLegal', 'leadpage_cookie_choice',
    'cookieChoice === "accepted"', 'path: "/about"',
    'html[data-theme="dark"] .theme-toggle .icon-sun',
    '.nav button.signin.is-avatar',
    'html.auth-hint-signed-in:not(.auth-resolved) #navDemo',
    'color:transparent!important;font-size:0!important',
    'never leave the squeezed'
  ]) assert.ok(about.includes(marker), 'about auth missing: ' + marker);
});

test('about page: About content plus contact form and business info', () => {
  const about = readPublic('about.html');
  for (const marker of [
    '<title>LeadPage Tools | About &amp; Contact</title>',
    '<link rel="canonical" href="https://leadpage-tools.vercel.app/about"',
    'id="about"', 'About LeadPage',
    'One scan to chat, see the menu, book, review or enquire',
    'Problems it solves', 'Missed WhatsApp enquiries',
    'Bookings scattered everywhere', 'Stale menus',
    'Reviews forgotten', 'Bio with no next step',
    'function clerkName(u)', 'function clerkEmail(u)',
    'How it works', 'The solution', 'The seven tools', 'Who it is for',
    'Why is it called LeadPage?', 'Sign in.', 'Pick a tool.',
    'Enter your details.', 'Print or share.', 'Customer scans.',
    'The lead lands with you.', 'Manage from the dashboard.',
    'Starter 7 days, Pro permanent.', 'Starter — valid 7 days per QR', 'not a limit of 7 QRs',
    'no creation-count limit',
    'Pro — permanent', 'WhatsApp QR', 'Google Review QR',
    'Menu / Price QR', 'Instagram QR', 'Offer Booking QR',
    'Enquiry Page + Inbox',
    'id="contact"', 'Get in Touch',
    'Brand:</b> LeadPage Tools', 'Operated By:</b> Shreyans Jaiswal',
    'Support Email:</b>', 'shreyansjaiswalgskills704@gmail.com',
    'Support Response Time:</b> Within 2 business days',
    'Grievance Officer:</b> Shreyans Jaiswal',
    'id="contactForm"', 'id="contactName"', 'id="contactEmail"',
    'id="contactSubject"', 'id="contactCategory"', 'id="contactMessage"',
    'id="contactWebsite"', 'id="contactSubmit">Send Message',
    '/api/contact', 'idempotencyKey', 'source: "/about#contact"',
    ...SUPPORT_CATEGORIES.map(c => c.replace('&', '&amp;'))
  ]) assert.ok(about.includes(marker), 'about content missing: ' + marker);
  assert.ok(about.indexOf('id="about"') < about.indexOf('id="contact"'),
    'About section comes before the contact form');
});

test('about/contact links updated site-wide; /contact redirects', async () => {
  for (const name of ['index.html', 'tools.html', 'privacy.html',
    'terms.html', 'dashboard.html', 'about.html']) {
    const s = readPublic(name);
    assert.ok(!s.includes('href="/#about"'), name + ' still links /#about');
    assert.ok(!s.includes('href="/contact"'), name + ' still links /contact');
  }
  for (const name of ['index.html', 'tools.html']) {
    const s = readPublic(name);
    assert.ok(s.includes('href="/about">About</a>'), name + ' nav About');
    assert.ok(s.includes('href="/about#contact">Contact</a>'),
      name + ' nav Contact');
    assert.ok(s.includes('href="/about">About Us</a>'), name + ' footer About');
    assert.ok(s.includes('href="/about#contact">Contact Us</a>'),
      name + ' footer Contact');
    // About/Contact sections only on /about page.
    assert.equal(s.includes('id="about"'), false, name + ' about section');
    assert.equal(s.includes('id="contact"'), false, name + ' contact section');
  }
  const fallback = readPublic('contact.html');
  assert.ok(fallback.includes('url=/about#contact'));
  assert.ok(fallback.includes('window.location.replace("/about#contact")'));
  assert.ok(fallback.includes('rel="canonical" href="https://leadpage-tools.vercel.app/about"'));
  const sitemap = readPublic('sitemap.xml');
  assert.ok(sitemap.includes('https://leadpage-tools.vercel.app/about</loc>'));
  assert.ok(!sitemap.includes('vercel.app/contact'));

  const { server, base } = await start();
  try {
    for (const path of ['/contact', '/contact.html']) {
      const r = await fetch(base + path, { redirect: 'manual' });
      assert.equal(r.status, 301, path);
      assert.equal(r.headers.get('location'), '/about#contact', path);
    }
    const aboutRes = await fetch(base + '/about');
    assert.equal(aboutRes.status, 200);
    const aboutBody = await aboutRes.text();
    assert.ok(aboutBody.includes('About LeadPage'));
    assert.ok(aboutBody.includes('id="contactForm"'));
    const sm = await (await fetch(base + '/sitemap.xml')).text();
    assert.ok(sm.includes('/about</loc>') && !sm.includes('/contact</loc>'));
    // Consent-gated analytics accepts the /about path.
    const an = await fetch(base + '/api/analytics', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'page_view', path: '/about',
        sessionId: 'a'.repeat(32), consent: true }) });
    assert.equal(an.status, 202);
  } finally { server.close(); }
  assert.equal(sanitizeSourcePage('/about#contact'),
    'https://leadpage-tools.vercel.app/about#contact');
  assert.equal(sanitizeSourcePage('contact'),
    'https://leadpage-tools.vercel.app/about#contact');
});
