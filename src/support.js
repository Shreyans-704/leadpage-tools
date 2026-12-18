// Contact Us / Customer Support: submission validation + email delivery.
//
// Every submission is stored first (see src/store.js / postgres-store.js)
// and shown in the admin Support inbox. Email delivery is provider-
// agnostic and configured ONLY through server environment variables —
// never frontend code:
//   - Resend HTTPS API when RESEND_API_KEY + SUPPORT_FROM_EMAIL are set
//     (EMAIL_FROM accepted as a fallback sender), or
//   - SMTP (node:net / node:tls, AUTH LOGIN, implicit TLS on 465 and
//     STARTTLS otherwise) when SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS
//     plus SUPPORT_FROM_EMAIL (or SMTP_FROM_EMAIL) are set.
// With neither configured, send() honestly reports
// { configured: false, status: 'not_configured' } and the stored message
// waits in the admin inbox until a provider is configured and an admin
// retries delivery. No new dependencies.
import net from 'node:net';
import tls from 'node:tls';
import { validateEmail } from './validate.js';

export const SUPPORT_CATEGORIES = [
  'Technical Issue / Bug Report',
  'Payment & Subscription Issues',
  'Account & Login Issues',
  'QR Code Issues',
  'Feature Request',
  'General Enquiry',
  'Other'
];
// Legacy category from the first contact form; accepted and normalised.
export const LEGACY_SUPPORT_CATEGORIES = { 'QR Code Not Working': 'QR Code Issues' };
export const SUPPORT_STATUSES = ['new', 'read', 'replied', 'closed'];
export const SUPPORT_EMAIL_STATUSES = ['pending', 'sent', 'failed', 'not_configured'];
export const DEFAULT_SUPPORT_TO_EMAIL = 'shreyansjaiswalgskills704@gmail.com';
export const DEFAULT_SUPPORT_SOURCE = 'https://leadpage-tools.vercel.app/';
const SITE_ORIGIN = 'https://leadpage-tools.vercel.app';

// Control chars, bidi overrides and zero-width tricks (same set cleanText
// strips in validate.js).
const INVISIBLE = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;
const hasHeaderInjection = v => typeof v === 'string' && /[\r\n]/.test(v);

function cleanSingleLine(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(INVISIBLE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || null;
}

function cleanMessage(value) {
  if (typeof value !== 'string') return null;
  // Preserve paragraphs (newlines), strip other control/bidi/zero-width
  // characters, normalise CRLF, collapse 3+ blank lines to one blank line.
  const cleaned = value
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(INVISIBLE, '')
    .replace(/\t/g, ' ')
    .split('\n').map(line => line.replace(/ +$/g, '')).join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return cleaned || null;
}

// Allowlist-ish source page: a path on this site or a full URL on this
// site's origin. Anything else (foreign hosts, credentials, control
// characters, junk) falls back to the site home page, so the value that
// lands in the admin inbox / notification email is always one of ours.
export function sanitizeSourcePage(raw) {
  if (typeof raw !== 'string') return DEFAULT_SUPPORT_SOURCE;
  const s = raw.trim();
  if (!s || s.length > 500 || /[\u0000-\u001F\u007F\s]/.test(s)) return DEFAULT_SUPPORT_SOURCE;
  const pageNames = {
    home: '/', index: '/', landing: '/', about: '/about', contact: '/about#contact', support: '/about#contact',
    tools: '/tools.html', dashboard: '/dashboard.html'
  };
  if (pageNames[s.toLowerCase()]) return SITE_ORIGIN + pageNames[s.toLowerCase()];
  if (/^\/(?:[A-Za-z0-9._~/-]*)?(?:\?[A-Za-z0-9._~=&%+-]*)?(?:#[A-Za-z0-9_-]*)?$/.test(s)
      && !s.startsWith('//')) {
    return SITE_ORIGIN + s;
  }
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' && u.hostname === 'leadpage-tools.vercel.app'
        && !u.username && !u.password && !u.port) return u.href;
  } catch { /* fall through to default */ }
  return DEFAULT_SUPPORT_SOURCE;
}

function cleanIdempotencyKey(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  // Opaque client-generated key (UUID etc.). Malformed keys are ignored
  // rather than failing the whole submission; duplicate-content checks
  // still apply.
  return /^[A-Za-z0-9_-]{8,200}$/.test(s) ? s : null;
}

/**
 * Validate + sanitize a public contact-form submission.
 * Returns { ok: true, value } or { ok: false, errors: { field: code } }.
 */
export function validateSupportSubmission(body) {
  const b = body && typeof body === 'object' ? body : {};
  const errors = {};

  let name = null;
  if (hasHeaderInjection(b.name)) errors.name = 'name_invalid';
  else {
    name = cleanSingleLine(b.name);
    if (!name) errors.name = 'name_required';
    else if (name.length < 2 || name.length > 80) errors.name = 'name_length_2_80';
  }

  let email = null;
  if (hasHeaderInjection(b.email)) errors.email = 'email_invalid';
  else {
    const check = validateEmail(typeof b.email === 'string' ? b.email.trim() : b.email);
    if (!check.ok) errors.email = check.error;
    else email = check.email;
  }

  let subject = null;
  if (hasHeaderInjection(b.subject)) errors.subject = 'subject_invalid';
  else {
    subject = cleanSingleLine(b.subject);
    if (!subject) errors.subject = 'subject_required';
    else if (subject.length < 3 || subject.length > 120) errors.subject = 'subject_length_3_120';
  }

  const rawCategory = typeof b.category === 'string' ? b.category.trim() : '';
  const category = LEGACY_SUPPORT_CATEGORIES[rawCategory] || rawCategory;
  if (!category) errors.category = 'category_required';
  else if (!SUPPORT_CATEGORIES.includes(category)) errors.category = 'category_invalid';

  const message = cleanMessage(b.message);
  if (!message) errors.message = 'message_required';
  else if (message.length < 10 || message.length > 4000) errors.message = 'message_length_10_4000';

  if (Object.keys(errors).length) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name, email, subject, category, message,
      source: sanitizeSourcePage(b.source),
      idempotencyKey: cleanIdempotencyKey(b.idempotencyKey)
    }
  };
}

export function formatIst(dateLike) {
  const d = dateLike instanceof Date ? dateLike : new Date(dateLike);
  const formatted = new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true
  }).format(d);
  return formatted + ' IST (Asia/Kolkata)';
}

// The notification email. From is always the configured sender (never the
// customer); the customer address is Reply-To so the inbox owner can
// answer directly.
export function buildSupportEmail(record, { to, from } = {}) {
  const text = [
    'Customer Name: ' + record.name,
    'Customer Email: ' + record.email,
    'Issue Category: ' + record.category,
    'Subject: ' + record.subject,
    'Message:',
    record.message,
    '',
    'Submission Date & Time: ' + formatIst(record.createdAt),
    'Website Source: ' + (record.source || DEFAULT_SUPPORT_SOURCE),
    'Reference ID: ' + record.id
  ].join('\n');
  return {
    to: to || DEFAULT_SUPPORT_TO_EMAIL,
    from: from || null,
    replyTo: record.email,
    subject: '[LeadPage Support] \u2013 ' + record.category,
    text
  };
}

// Parse a configured sender: bare address or "Display Name <address>".
// Returns { address, header } or null when invalid / header-unsafe.
export function parseSender(raw) {
  if (typeof raw !== 'string' || hasHeaderInjection(raw)) return null;
  const s = raw.trim();
  const match = s.match(/^(.*?)\s*<([^<>]+)>$/);
  const addressRaw = match ? match[2] : s;
  const check = validateEmail(addressRaw.trim());
  if (!check.ok) return null;
  let display = match ? cleanSingleLine(match[1].replace(/["\\]/g, '')) : null;
  if (display && display.length > 80) display = display.slice(0, 80).trim();
  return {
    address: check.email,
    header: display ? display + ' <' + check.email + '>' : check.email
  };
}

// SMTP dot-stuffing: any line starting with '.' gets an extra dot so the
// DATA terminator can never be forged by message content.
export function dotStuff(text) {
  return String(text).split(/\r\n|\r|\n/)
    .map(line => (line.startsWith('.') ? '.' + line : line))
    .join('\r\n');
}

function encodeHeader(value) {
  const s = String(value).replace(/[\r\n]+/g, ' ');
  // eslint-disable-next-line no-control-regex
  if (/^[\u0000-\u007F]*$/.test(s)) return s;
  return '=?UTF-8?B?' + Buffer.from(s, 'utf8').toString('base64') + '?=';
}

const sanitizeErrorCode = code =>
  (typeof code === 'string' && /^[a-z0-9_]{3,64}$/.test(code) ? code : 'email_send_failed');

async function sendViaResend(email, { apiKey, fetchImpl, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        authorization: 'Bearer ' + (apiKey || ''),
        'content-type': 'application/json'
      },
      body: JSON.stringify({
        from: email.from,
        to: [email.to],
        reply_to: email.replyTo,
        subject: email.subject,
        text: email.text
      }),
      signal: controller.signal
    });
    if (!res || !res.ok) {
      return { status: 'failed', error: 'resend_http_' + (res?.status || 'error') };
    }
    let providerMessageId = null;
    try { providerMessageId = (await res.json())?.id || null; } catch { /* body optional */ }
    return { status: 'sent', providerMessageId };
  } catch (err) {
    return { status: 'failed', error: err?.name === 'AbortError' ? 'resend_timeout' : 'resend_network_error' };
  } finally {
    clearTimeout(timer);
  }
}

// Minimal SMTP client (AUTH LOGIN). Implicit TLS for port 465 (or
// secure:true); STARTTLS upgrade when advertised. Plaintext AUTH is
// refused except to localhost relays, so credentials never travel
// unencrypted to a remote server.
function sendViaSmtp(email, smtp, timeoutMs) {
  return new Promise(resolve => {
    const host = smtp.host;
    const port = Number(smtp.port);
    const implicitTls = smtp.secure === true || port === 465;
    const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1';
    let socket = null;
    let buffer = '';
    let settled = false;
    let extensions = new Set();
    const waiters = [];

    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      try { socket?.destroy(); } catch { /* already closed */ }
      resolve(result);
    };
    const deadline = setTimeout(() => finish({ status: 'failed', error: 'smtp_timeout' }), timeoutMs);

    function onData(chunk) {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const waiter = waiters[0];
        if (!waiter) continue;
        waiter.lines.push(line);
        // Final line of a (possibly multiline) reply: "250 text".
        if (/^\d{3}( |$)/.test(line)) {
          waiters.shift();
          waiter.resolve({ code: Number(line.slice(0, 3)), lines: waiter.lines });
        }
      }
    }
    function attach(sock) {
      socket = sock;
      sock.setTimeout(timeoutMs, () => finish({ status: 'failed', error: 'smtp_timeout' }));
      sock.on('data', onData);
      sock.on('error', () => finish({ status: 'failed', error: 'smtp_network_error' }));
    }
    const readReply = () => new Promise(res => waiters.push({ lines: [], resolve: res }));
    async function command(line, expected, errorCode) {
      const replyPromise = readReply();
      socket.write(line + '\r\n');
      const reply = await replyPromise;
      if (!expected.includes(reply.code)) {
        throw Object.assign(new Error(errorCode), { smtpCode: reply.code });
      }
      return reply;
    }
    async function ehlo() {
      const reply = await command('EHLO leadpage-tools.vercel.app', [250], 'smtp_ehlo_failed');
      extensions = new Set(reply.lines.map(l => l.slice(4).trim().split(/\s+/)[0].toUpperCase()));
    }

    (async () => {
      try {
        if (implicitTls) {
          await new Promise((res, rej) => {
            const sock = tls.connect({ host, port, servername: host }, res);
            sock.once('error', rej);
            attach(sock);
          });
        } else {
          await new Promise((res, rej) => {
            const sock = net.connect({ host, port }, res);
            sock.once('error', rej);
            attach(sock);
          });
        }
        const greeting = await readReply();
        if (greeting.code !== 220) throw Object.assign(new Error('smtp_greeting_failed'), { smtpCode: greeting.code });
        await ehlo();

        let encrypted = implicitTls;
        if (!encrypted && extensions.has('STARTTLS')) {
          await command('STARTTLS', [220], 'smtp_starttls_failed');
          const plain = socket;
          plain.removeAllListeners('data');
          await new Promise((res, rej) => {
            const sock = tls.connect({ socket: plain, servername: host }, res);
            sock.once('error', rej);
            attach(sock);
          });
          encrypted = true;
          await ehlo();
        }
        if (!encrypted && !isLocal) {
          return finish({ status: 'failed', error: 'smtp_tls_unavailable' });
        }

        await command('AUTH LOGIN', [334], 'smtp_auth_failed');
        await command(Buffer.from(smtp.user, 'utf8').toString('base64'), [334], 'smtp_auth_failed');
        await command(Buffer.from(smtp.pass, 'utf8').toString('base64'), [235], 'smtp_auth_failed');

        const from = parseSender(email.from);
        await command('MAIL FROM:<' + from.address + '>', [250], 'smtp_sender_rejected');
        await command('RCPT TO:<' + email.to + '>', [250, 251], 'smtp_recipient_rejected');
        await command('DATA', [354], 'smtp_data_rejected');

        const headers = [
          'From: ' + encodeHeader(from.header),
          'To: ' + email.to,
          'Reply-To: ' + email.replyTo,
          'Subject: ' + encodeHeader(email.subject),
          'Date: ' + new Date().toUTCString(),
          'MIME-Version: 1.0',
          'Content-Type: text/plain; charset=utf-8',
          'Content-Transfer-Encoding: base64'
        ].join('\r\n');
        const body = Buffer.from(email.text, 'utf8').toString('base64')
          .replace(/.{1,76}/g, '$&\r\n').trimEnd();
        const dataReplyPromise = readReply();
        socket.write(dotStuff(headers + '\r\n\r\n' + body) + '\r\n.\r\n');
        const dataReply = await dataReplyPromise;
        if (dataReply.code !== 250) {
          throw Object.assign(new Error('smtp_send_rejected'), { smtpCode: dataReply.code });
        }
        try { socket.write('QUIT\r\n'); } catch { /* ignore */ }
        finish({ status: 'sent', providerMessageId: null });
      } catch (err) {
        const known = ['smtp_greeting_failed', 'smtp_ehlo_failed', 'smtp_starttls_failed',
          'smtp_auth_failed', 'smtp_sender_rejected', 'smtp_recipient_rejected',
          'smtp_data_rejected', 'smtp_send_rejected'];
        finish({
          status: 'failed',
          error: known.includes(err?.message) ? err.message : 'smtp_network_error'
        });
      }
    })();
  });
}

/**
 * Build the support email sender.
 *
 * Production: pass nothing (or config.supportEmail from createApp) and
 * configuration comes from environment variables only.
 * Tests may inject config.supportEmail as:
 *   - a function (email, record) => result, or { send } / { sender }
 *   - { fetchImpl, resendApiKey, fromEmail, toEmail } for the Resend path
 *   - { smtp: { host, port, user, pass, secure }, fromEmail, toEmail }
 *   - { env: {...} } to isolate from the real process environment
 *
 * send(record) never throws. It returns one of:
 *   { configured: false, provider: null, status: 'not_configured', error: null }
 *   { configured: true, provider, status: 'sent', error: null, providerMessageId }
 *   { configured: true, provider, status: 'failed', error: '<sanitized code>' }
 */
export function createSupportMailer(options = {}, env = process.env) {
  const opts = options && typeof options === 'object' ? options : {};
  const envVars = opts.env && typeof opts.env === 'object' ? opts.env : env;

  const customSender = typeof options === 'function' ? options
    : typeof opts.send === 'function' ? opts.send
    : typeof opts.sender === 'function' ? opts.sender
    : typeof opts.sendEmail === 'function' ? opts.sendEmail
    : null;

  const toCheck = validateEmail(String(
    opts.toEmail || opts.to || envVars.SUPPORT_TO_EMAIL || DEFAULT_SUPPORT_TO_EMAIL).trim());
  const to = toCheck.ok ? toCheck.email : DEFAULT_SUPPORT_TO_EMAIL;

  const smtpOpts = opts.smtp && typeof opts.smtp === 'object' ? opts.smtp : {};
  const smtp = {
    host: smtpOpts.host || opts.smtpHost || envVars.SMTP_HOST || '',
    port: smtpOpts.port || opts.smtpPort || envVars.SMTP_PORT || '',
    user: smtpOpts.user || opts.smtpUser || envVars.SMTP_USER || '',
    pass: smtpOpts.pass || opts.smtpPass || envVars.SMTP_PASS || '',
    secure: smtpOpts.secure ?? opts.smtpSecure ??
      (String(envVars.SMTP_SECURE || '').toLowerCase() === 'true' ? true : undefined)
  };
  const fromRaw = opts.fromEmail || opts.from || smtpOpts.fromEmail ||
    envVars.SUPPORT_FROM_EMAIL || envVars.EMAIL_FROM || envVars.SMTP_FROM_EMAIL || '';
  const from = parseSender(fromRaw);
  const resendApiKey = opts.resendApiKey || envVars.RESEND_API_KEY || '';
  const fetchImpl = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : globalThis.fetch;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 10000;

  // Provider selection: injected sender, then Resend, then SMTP. A
  // half-configured provider (key without sender, SMTP without password)
  // counts as not configured rather than failing every message.
  let provider = null;
  if (customSender) provider = 'custom';
  else if (from && (resendApiKey || typeof opts.fetchImpl === 'function')) provider = 'resend';
  else if (from && smtp.host && Number(smtp.port) > 0 && smtp.user && smtp.pass) provider = 'smtp';

  async function deliver(email, record) {
      if (!provider) {
        return { configured: false, provider: null, status: 'not_configured', error: null };
      }
      try {
        let result;
        if (provider === 'custom') {
          const returned = await customSender(email, record);
          result = returned && typeof returned === 'object' ? returned : { status: 'sent' };
          if (result.status === 'failed' || result.ok === false) {
            return { configured: true, provider, status: 'failed',
              error: sanitizeErrorCode(result.error) };
          }
          return { configured: true, provider, status: 'sent', error: null,
            providerMessageId: result.providerMessageId || result.id || null };
        }
        result = provider === 'resend'
          ? await sendViaResend(email, { apiKey: resendApiKey, fetchImpl, timeoutMs })
          : await sendViaSmtp(email, smtp, timeoutMs);
        if (result.status === 'sent') {
          return { configured: true, provider, status: 'sent', error: null,
            providerMessageId: result.providerMessageId || null };
        }
        return { configured: true, provider, status: 'failed',
          error: sanitizeErrorCode(result.error) };
      } catch (err) {
        return { configured: true, provider, status: 'failed',
          error: sanitizeErrorCode(err?.code) };
      }
  }
  return {
    configured: provider !== null,
    provider,
    to,
    from: from?.header || null,
    async send(record) {
      if (!provider) {
        return { configured: false, provider: null, status: 'not_configured', error: null };
      }
      return deliver(buildSupportEmail(record, { to, from: from?.header || to }), record);
    },
    // Generic transactional email (payments/subscriptions/account).
    async sendMessage({ to: recipient, subject, text, replyTo }) {
      if (!provider) {
        return { configured: false, provider: null, status: 'not_configured', error: null };
      }
      const check = validateEmail(String(recipient || '').trim());
      if (!check.ok || hasHeaderInjection(subject)) {
        return { configured: true, provider, status: 'failed', error: 'email_invalid' };
      }
      return deliver({ to: check.email, from: from?.header || to,
        replyTo: replyTo || to, subject: cleanSingleLine(subject) || 'LeadPage Tools',
        text: String(text || '') }, null);
    }
  };
}
