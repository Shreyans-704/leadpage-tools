import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { MemoryStore, RateLimiter, newId, newUuid, newOwnerToken, hashToken, tokenMatches } from './store.js';
import { cleanText, validateSlug, slugify, validatePhone, validateEmail } from './validate.js';
import { createClerkAuth } from './auth.js';
import { createUserService } from './users.js';
import { createRestaurantService } from './restaurant.js';
import { createSupportMailer, validateSupportSubmission } from './support.js';
import { createPaymentService } from './payments.js';

export const PLAN_PAGE_LIMIT = { free: 1, pro: 3 };
const LEAD_STATUSES = new Set(['new', 'contacted', 'converted', 'lost']);
const EVENT_TYPES = new Set(['page_view', 'generator_used', 'qr_downloaded', 'enquiry_started', 'reserve_clicked']);
const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 64 * 1024;

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'strict-transport-security': 'max-age=31536000; includeSubDomains'
};
// Clerk sign-in hosts: the frontend API host serves clerk-js@6 + @clerk/ui@1 (Core 3)
// (from the pk_test key) serves session/auth calls, Cloudflare serves
// the captcha, img.clerk.com serves avatars. Keep in sync with the
// CSP meta tag in public/*.html. Vercel Web Analytics
// (/_vercel/insights/script.js + its same-origin view beacon)
// is covered by script-src/connect-src 'self'.
const CLERK_FAPI = 'https://finer-lemming-6773.clerk.accounts.dev';
const HTML_CSP = `default-src 'self'; script-src 'self' 'unsafe-inline' ${CLERK_FAPI} https://challenges.cloudflare.com https://checkout.razorpay.com https://api.razorpay.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://challenges.cloudflare.com https://checkout.razorpay.com https://api.razorpay.com; font-src https://fonts.gstatic.com data:; img-src 'self' data: blob: https: https://img.clerk.com ${CLERK_FAPI}; connect-src 'self' ${CLERK_FAPI} https://clerk-telemetry.com https://challenges.cloudflare.com https://api.razorpay.com https://checkout.razorpay.com https://lumberjack.razorpay.com https://lumberjack-cx.razorpay.com; object-src 'none'; frame-src ${CLERK_FAPI} https://challenges.cloudflare.com https://api.razorpay.com https://checkout.razorpay.com; frame-ancestors 'none'; worker-src 'self' blob:; base-uri 'none'; form-action 'self' ${CLERK_FAPI} https://api.razorpay.com https://checkout.razorpay.com`;
const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";

export function createApp(config = {}) {
  const store = config.store || new MemoryStore();
  const publicDir = config.publicDir || join(process.cwd(), 'public');
  const enquiryLimiter = new RateLimiter(config.rateLimit || { windowMs: 10 * 60 * 1000, max: 20 });
  // Public write endpoints other than enquiries also need abuse limits
  // (slug squatting, reserve/event spam, magic-link flooding, memory growth).
  const publicWriteLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 60 });
  const magicLinkLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 10 });
  // Behind Vercel's proxy the socket address is the proxy, which would put
  // every visitor in one rate-limit bucket. Trust x-forwarded-for only on
  // Vercel (or explicit config), never from arbitrary direct clients.
  const trustProxy = config.trustProxy ?? Boolean(process.env.VERCEL);
  const clientIp = req => {
    if (trustProxy) {
      const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
      if (/^[0-9a-fA-F:.]{3,45}$/.test(fwd)) return fwd;
    }
    return req.socket.remoteAddress || 'unknown';
  };
  const allowManualUpgrade = config.allowManualUpgrade ?? (process.env.ALLOW_MANUAL_UPGRADE === 'true');
  const clerkAuth = createClerkAuth(config.clerk || {});
  const userApiLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 300 });

  function sendJson(res, status, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'content-security-policy': API_CSP,
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    });
    res.end(body);
  }
  const fail = (res, status, error) => sendJson(res, status, { ok: false, error });

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []; let size = 0; let tooLarge = false;
      req.on('data', c => {
        size += c.length;
        // Stop buffering past the cap but keep draining so the client gets
        // a clean 413 instead of a destroyed socket.
        if (size > MAX_BODY_BYTES) tooLarge = true;
        else chunks.push(c);
      });
      req.on('end', () => tooLarge
        ? reject(Object.assign(new Error('body_too_large'), { status: 413 }))
        : resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }
  async function readJson(req) {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.startsWith('application/json')) {
      throw Object.assign(new Error('content_type_must_be_json'), { status: 415 });
    }
    const raw = await readBody(req);
    if (!raw.length) return {};
    try { return JSON.parse(raw.toString('utf8')); }
    catch { throw Object.assign(new Error('invalid_json'), { status: 400 }); }
  }

  // Contact Us / customer support email delivery: provider configured by
  // server env only (Resend or SMTP, see src/support.js). Tests inject
  // config.supportEmail (fake sender / fetchImpl / env override).
  const supportMailer = createSupportMailer(config.supportEmail || {});
  const contactLimiter = new RateLimiter(config.contactRateLimit || { windowMs: 10 * 60 * 1000, max: 5 });
  const userService = createUserService({ store, auth: clerkAuth, config, fail, sendJson, readJson, clientIp, limiter: userApiLimiter, supportMailer });
  const paymentLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 60 });
  const paymentService = createPaymentService({ store, userService,
    mailer: supportMailer, config: config.payments || config,
    fail, sendJson, readJson, readBody, clientIp });
  const orderLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 30 });
  const restaurantService = createRestaurantService({ store, userService, fail, sendJson, readJson, clientIp, limiter: userApiLimiter, orderLimiter });
  function ownerToken(req) {
    const auth = req.headers.authorization || '';
    if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
    return (req.headers['x-owner-token'] || '').trim() || null;
  }
  function requireOwner(req, res, page) {
    const token = ownerToken(req);
    if (!token || !tokenMatches(token, page.ownerTokenHash)) { fail(res, 401, 'unauthorized'); return false; }
    return true;
  }
  const PAGE_TYPES = new Set(['enquiry', 'menu', 'bio', 'offer']);
  const publicPage = p => ({
    slug: p.slug, type: p.type || 'enquiry', businessName: p.businessName,
    whatsappPhone: p.whatsappPhone, services: p.services,
    links: p.links || [], offer: p.offer || null,
    plan: p.plan, branding: p.plan !== 'pro', createdAt: p.createdAt
  });
  // Bio links: clean https only — no http, javascript:, credentials, or ports.
  function validateBioLinks(links) {
    if (links === undefined) return { ok: true, links: [] };
    if (!Array.isArray(links) || links.length > 10) return { ok: false, error: 'links_invalid' };
    const seen = new Set(); const out = [];
    for (const l of links) {
      const label = cleanText(l?.label, 40);
      if (!label || typeof l?.url !== 'string') return { ok: false, error: 'link_invalid' };
      let u;
      try { u = new URL(l.url.trim()); } catch { return { ok: false, error: 'link_invalid' }; }
      if (u.protocol !== 'https:' || u.username || u.password || u.port ||
          !u.hostname.includes('.')) return { ok: false, error: 'link_https_only' };
      if (seen.has(u.href)) return { ok: false, error: 'link_duplicate' };
      seen.add(u.href);
      out.push({ label, url: u.href });
    }
    return { ok: true, links: out };
  }


  // ---- Starter QR 7-day validity (/q redirect + /q/renew) ----
  // Token: base64url(JSON {v:1,k,tool,d,i,e}) minted by the frontend.
  // k is a deterministic hash of tool|destination (stable key), e = i + 7d.
  // The token is unsigned by design (static frontend cannot hold a secret),
  // so the server enforces every invariant itself: exact 7-day window,
  // issued not in the future, k recomputed and compared, destination
  // allowlisted per tool. Forging a token gains nothing beyond what the
  // public generator already mints, and never a longer window.
  const QR_TOOLS = new Set(['whatsapp', 'review', 'menu', 'bio', 'offer', 'enquiry', 'linkedin']);
  const QR_VALID_SEC = 7 * 86400;
  const qrRenewLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 60 });
  // Abuse reports: tight per-IP limit so the report queue itself can't be spammed.
  const qrReportLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 10 });
  const REPORT_REASONS = new Set(['spam','scam','fake_reviews','impersonation','harassment','other']);
  function qrStableKey(tool, dest) {
    const str = tool + '|' + dest;
    let h1 = 0x811c9dc5, h2 = 5381;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2, 33) ^ c;
    }
    return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
  }
  const escHtml = s => String(s).replace(/[&<>"']/g, ch =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  function qrDestinationOk(tool, d) {
    if (typeof d !== 'string' || !d || d.length > 2000) return false;
    if (tool === 'menu') {
      // Plain text rendered as a page; reject control chars except newline.
      return !/[\u0000-\u0008\u000B-\u001F\u007F]/.test(d);
    }
    let u;
    try { u = new URL(d); } catch { return false; }
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
    const h = u.hostname.toLowerCase();
    if (tool === 'linkedin') {
      return (h === 'linkedin.com' || h === 'www.linkedin.com') &&
        /^\/(in|company)\/[A-Za-z0-9][A-Za-z0-9-]{1,99}\/?$/.test(u.pathname) && !u.search && !u.hash;
    }
    if (tool === 'bio') {
      // Instagram tool: scan/copy link goes straight to the profile.
      return (h === 'instagram.com' || h === 'www.instagram.com') &&
        /^\/[A-Za-z0-9._]{1,30}\/?$/.test(u.pathname) && !u.search && !u.hash;
    }
    if (tool === 'whatsapp' || tool === 'offer' || tool === 'enquiry') {
      return h === 'wa.me' && /^\/[1-9][0-9]{7,14}$/.test(u.pathname);
    }
    if (tool === 'review') {
      return h === 'g.page' || h === 'goo.gl' || h === 'maps.app.goo.gl' ||
        /^([a-z0-9-]+\.)?google\.(com|in|co\.in|co\.uk|com\.au|ca|de|fr|ae|com\.sg|co\.jp|com\.br|es|it|nl|ch|be|at|co\.nz|co\.za|com\.mx)$/.test(h);
    }
    return false;
  }
  function parseQrToken(raw) {
    if (typeof raw !== 'string' || !raw || raw.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
    let payload;
    try { payload = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')); }
    catch { return null; }
    if (!payload || payload.v !== 1 || !QR_TOOLS.has(payload.tool)) return null;
    const { k, tool, d, i, e } = payload;
    if (typeof k !== 'string' || !Number.isInteger(i) || !Number.isInteger(e)) return null;
    if (e - i !== QR_VALID_SEC) return null;               // exact 7-day window
    if (i > Math.floor(Date.now() / 1000) + 300) return null; // not from the future
    const expected = qrStableKey(tool, d);
    const a = Buffer.from(k), b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    if (!qrDestinationOk(tool, d)) return null;
    // Enquiry tokens may carry display data for the customer form page:
    // b = business name, sv = [{n: service, p: price}]. Display only —
    // ownership is resolved server-side from the saved QR, never the token.
    if (payload.b !== undefined &&
        (typeof payload.b !== 'string' || payload.b.length > 80)) return null;
    if (payload.sv !== undefined) {
      if (!Array.isArray(payload.sv) || payload.sv.length > 12) return null;
      for (const s of payload.sv) {
        if (!s || typeof s.n !== 'string' || !s.n || s.n.length > 60 ||
            (s.p !== undefined && (typeof s.p !== 'string' || s.p.length > 30))) return null;
      }
    }
    return payload;
  }
  function sendQrPage(res, status, title, bodyHtml) {
    const html = '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1">' +
      '<title>' + escHtml(title) + ' — LeadPage Tools</title>' +
      '<style>body{font-family:system-ui,sans-serif;background:#14110d;color:#f2ecdf;' +
      'display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}' +
      '.card{max-width:520px;background:#1d1913;border:1px solid rgba(242,236,223,.15);' +
      'border-radius:18px;padding:32px}h1{font-size:1.6rem;margin:0 0 12px}' +
      'p{color:#a89f8f;line-height:1.6}a.btn{display:inline-block;margin-top:14px;' +
      'background:#3b8bff;color:#fff;text-decoration:none;padding:12px 22px;' +
      'border-radius:999px;font-weight:600}pre{white-space:pre-wrap;font:inherit;' +
      'color:#f2ecdf;line-height:1.7;margin:0}a{color:#7db4ff}</style></head>' +
      '<body><div class="card">' + bodyHtml + '</div></body></html>';
    res.writeHead(status, {
      ...SECURITY_HEADERS, 'content-security-policy': HTML_CSP,
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store'
    });
    res.end(html);
  }
  const reportLink = token => '<p style="margin-top:18px;font-size:.9rem">' +
    'Something wrong with this QR? <a href="/report?t=' + encodeURIComponent(token || '') +
    '">Report this QR</a></p>';
  function renderQrTextPage(res, payload, token) {
    // Menu destination is plain text. Escape everything, then linkify
    // only allowlisted https URLs (wa.me / Instagram / Google).
    const linked = escHtml(payload.d).replace(/https:\/\/[^\s<]+/g, m => {
      let u; try { u = new URL(m.replace(/&amp;/g, '&')); } catch { return m; }
      const h = u.hostname.toLowerCase();
      const ok = !u.username && !u.password && !u.port &&
        (h === 'wa.me' || h === 'instagram.com' || h === 'www.instagram.com' ||
         h === 'g.page' || h === 'maps.app.goo.gl' || /(^|\.)google\.[a-z.]+$/.test(h));
      return ok ? '<a href="' + m + '" rel="noopener noreferrer">' + m + '</a>' : m;
    });
    const title = 'Menu';
    sendQrPage(res, 200, title, '<h1>' + title + '</h1><pre>' + linked + '</pre>' + reportLink(token));
  }
  // Resolve enquiry QR ownership from the signed-in saved QR (dest +
  // business match), so leads land in that owner's inbox automatically.
  async function enquiryQrOwner(payload) {
    if (!store.savedQrByDest) return null;
    try { return await store.savedQrByDest('enquiry', payload.d, payload.b || null); }
    catch { return null; }
  }
  async function enquiryBranding(payload) {
    const saved = await enquiryQrOwner(payload);
    if (!saved?.userId || !store.getUser) return true;
    try {
      const u = await store.getUser(saved.userId);
      const pro = u && (['pro','admin','super_admin'].includes(u.role) ||
        (u.paidProUntil && Date.parse(u.paidProUntil) > Date.now()));
      return !pro;
    } catch { return true; }
  }
  async function renderEnquiryPage(res, payload, token) {
    const biz = cleanText(payload.b, 80) || 'Enquire';
    const services = Array.isArray(payload.sv) ? payload.sv : [];
    const branding = await enquiryBranding(payload);
    const svcHtml = services.length
      ? '<div style="display:grid;gap:8px;margin:16px 0">' + services.map(s =>
          '<div style="display:flex;justify-content:space-between;gap:12px;background:#262019;' +
          'border:1px solid rgba(242,236,223,.12);border-radius:12px;padding:11px 14px">' +
          '<span>' + escHtml(s.n) + '</span>' +
          (s.p ? '<b>' + escHtml(s.p) + '</b>' : '') + '</div>').join('') + '</div>'
      : '';
    const options = services
      .filter(s => String(s.n).trim().toLowerCase() !== 'something else')
      .map(s => '<option value="' + escHtml(s.n) + '">' + escHtml(s.n) + '</option>').join('') +
      '<option value="Something else">Something else</option>';
    const input = 'width:100%;box-sizing:border-box;padding:12px 14px;border-radius:12px;' +
      'border:1px solid rgba(242,236,223,.22);background:#171410;color:#f2ecdf;font:inherit';
    sendQrPage(res, 200, biz,
      '<h1>' + escHtml(biz) + '</h1>' +
      '<p>Send an enquiry — takes 30 seconds. We reply on WhatsApp.</p>' + svcHtml +
      '<form id="ef" style="display:grid;gap:11px;margin-top:8px">' +
      '<input id="fName" required maxlength="80" autocomplete="name" placeholder="Your name *" style="' + input + '">' +
      '<input id="fCompany" maxlength="80" autocomplete="organization" placeholder="Company / shop (optional)" style="' + input + '">' +
      '<input id="fPhone" required type="tel" inputmode="tel" maxlength="20" autocomplete="tel" placeholder="WhatsApp number *" style="' + input + '">' +
      '<input id="fCity" maxlength="60" autocomplete="address-level2" placeholder="City (optional)" style="' + input + '">' +
      '<label style="color:#a89f8f;font-size:.92rem">What are you interested in?' +
      '<select id="fService" style="' + input + ';margin-top:6px">' + options + '</select></label>' +
      '<textarea id="fMsg" maxlength="500" rows="3" placeholder="Your requirement (optional)" style="' + input + '"></textarea>' +
      '<label style="display:flex;gap:9px;align-items:flex-start;color:#a89f8f;font-size:.92rem;line-height:1.5">' +
      '<input id="fConsent" type="checkbox" required style="margin-top:3px">' +
      '<span>' + escHtml(biz) + ' can contact me on WhatsApp about this enquiry.</span></label>' +
      '<input id="fWebsite" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px" aria-hidden="true">' +
      '<button class="btn" type="submit" style="border:0;cursor:pointer;text-align:center">Send enquiry</button>' +
      '<p id="fMsgOut" role="status" style="margin:0"></p></form>' +
      '<p style="margin-top:16px">Prefer chat? <a href="' + escHtml(payload.d) +
      '" rel="noopener noreferrer">Message on WhatsApp</a></p>' +
      (branding ? '<p style="margin-top:18px;font-size:.85rem;color:#a89f8f">Made with LeadPage Tools</p>' : '') +
      reportLink(token) +
      '<script>var t=' + JSON.stringify(token) + ';' +
      'document.getElementById("ef").addEventListener("submit",async function(e){e.preventDefault();' +
      'var m=document.getElementById("fMsgOut");m.textContent="Sending\u2026";' +
      'var btn=e.target.querySelector("button[type=submit]");btn.disabled=true;' +
      'try{var r=await fetch("/api/qr/enquiries",{method:"POST",headers:{"content-type":"application/json"},' +
      'body:JSON.stringify({token:t,name:document.getElementById("fName").value,' +
      'company:document.getElementById("fCompany").value,phone:document.getElementById("fPhone").value,' +
      'city:document.getElementById("fCity").value,service:document.getElementById("fService").value,' +
      'message:document.getElementById("fMsg").value,consent:document.getElementById("fConsent").checked,' +
      'website:document.getElementById("fWebsite").value})});' +
      'var d=await r.json().catch(function(){return{}});' +
      'if(r.ok){e.target.reset();m.textContent="\u2713 Enquiry sent. ' +
      'The business will reply on WhatsApp.";}' +
      'else{m.textContent=d.error==="duplicate_enquiry"?"That enquiry is already sent. No need to send it twice.":' +
      'd.error==="rate_limited"?"Too many tries. Please wait a few minutes.":' +
      'd.error==="qr_expired"?"This QR has expired. Please ask the business for a fresh one.":' +
      '"Please check your name and WhatsApp number (with country code) and try again.";btn.disabled=false;}}' +
      'catch(_){m.textContent="Could not send. Check your connection and try again.";btn.disabled=false;}});</' + 'script>');
  }
  async function handleQrEnquiry(req, res) {
    const body = await readJson(req);
    if (body.website) return sendJson(res, 202, { ok: true }); // honeypot
    const payload = parseQrToken(typeof body.token === 'string' ? body.token.trim() : '');
    if (!payload || payload.tool !== 'enquiry') return fail(res, 400, 'invalid_token');
    if (await store.getQrBlock(payload.k)) return fail(res, 403, 'qr_disabled');
    const renewal = await store.getQrRenewal(payload.k);
    const validUntil = Math.max(payload.e, renewal ? renewal.expiresAt : 0);
    if (Math.floor(Date.now() / 1000) > validUntil) return fail(res, 410, 'qr_expired');
    if (!enquiryLimiter.allow(clientIp(req) + ':qr:' + payload.k)) return fail(res, 429, 'rate_limited');
    const name = cleanText(body.name, 80);
    if (!name) return fail(res, 400, 'name_required');
    const phone = validatePhone(body.phone);
    if (!phone.ok) return fail(res, 400, phone.error);
    const company = body.company ? cleanText(body.company, 80) : null;
    if (body.company && !company) return fail(res, 400, 'company_invalid');
    const city = body.city ? cleanText(body.city, 60) : null;
    if (body.city && !city) return fail(res, 400, 'city_invalid');
    const allowed = (Array.isArray(payload.sv) ? payload.sv.map(s => s.n) : []).concat(['Something else']);
    const service = body.service === undefined || body.service === '' ? null : cleanText(body.service, 60);
    if (service && !allowed.includes(service)) return fail(res, 400, 'service_invalid');
    const message = body.message === undefined || body.message === '' ? null : cleanText(body.message, 500);
    if (body.message && !message) return fail(res, 400, 'message_invalid');
    if (body.consent !== true) return fail(res, 400, 'consent_required');
    const now = Date.now();
    const existing = store.leadsForQrKey ? await store.leadsForQrKey(payload.k) : [];
    const duplicate = existing.some(l =>
      (l.phone || l.customerPhone) === phone.e164 && l.service === service &&
      now - Date.parse(l.createdAt) < DUPLICATE_WINDOW_MS);
    if (duplicate) return fail(res, 409, 'duplicate_enquiry');
    const saved = await enquiryQrOwner(payload);
    const lead = await store.addQrLead({
      qrKey: payload.k, qrId: saved?.id || null, userId: saved?.userId || null,
      name, phone: phone.e164, company, city, service, message,
      source: 'Enquiry page', businessName: cleanText(payload.b, 80) || saved?.biz || null,
      createdAt: new Date(now).toISOString()
    });
    return sendJson(res, 201, { ok: true, leadId: lead.id });
  }
  async function handleQr(req, res, url) {
    if (url.pathname === '/q/renew') {
      if (req.method !== 'GET' && req.method !== 'POST') return fail(res, 405, 'method_not_allowed');
      if (!qrRenewLimiter.allow('qr-renew:' + clientIp(req))) return fail(res, 429, 'rate_limited');
      if (req.method === 'POST') await readBody(req); // drain, body cap enforced
      const payload = parseQrToken(url.searchParams.get('t'));
      if (!payload) return fail(res, 400, 'invalid_token');
      if (await store.getQrBlock(payload.k)) return fail(res, 403, 'qr_disabled');
      const now = Math.floor(Date.now() / 1000);
      // Fresh token carries its own 7-day expiry; an old token renews from now.
      const expiresAt = Math.max(payload.e, now + QR_VALID_SEC);
      const rec = await store.setQrRenewal({
        key: payload.k, tool: payload.tool, expiresAt,
        updatedAt: new Date().toISOString()
      });
      return sendJson(res, 200, {
        ok: true, key: rec.key, tool: rec.tool, expiresAt: rec.expiresAt,
        expiresAtIso: new Date(rec.expiresAt * 1000).toISOString()
      });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'method_not_allowed');
    const payload = parseQrToken(url.searchParams.get('t'));
    if (!payload) {
      return sendQrPage(res, 400, 'Invalid QR link',
        '<h1>This QR link is not valid</h1><p>The link may be incomplete or ' +
        'changed. Ask the business for a fresh QR, or create your own on LeadPage.</p>' +
        '<a class="btn" href="/tools.html">Open LeadPage tools</a>' +
        reportLink(url.searchParams.get('t')));
    }
    // Admin-disabled QRs never redirect, whatever their expiry.
    if (await store.getQrBlock(payload.k)) {
      return sendQrPage(res, 403, 'QR disabled',
        '<h1>This QR has been disabled</h1><p>LeadPage disabled this QR ' +
        'after an abuse review (spam, scam, fake reviews or impersonation). ' +
        'If this is your business and you believe this is a mistake, contact ' +
        '<a href="mailto:shreyansjaiswalgskills704@gmail.com">shreyansjaiswalgskills704@gmail.com</a>.</p>' +
        '<a class="btn" href="/">Open LeadPage</a>');
    }
    const now = Math.floor(Date.now() / 1000);
    const renewal = await store.getQrRenewal(payload.k);
    const validUntil = Math.max(payload.e, renewal ? renewal.expiresAt : 0);
    if (now > validUntil) {
      const toolLabel = { whatsapp: 'WhatsApp', review: 'Google review', menu: 'Menu',
        bio: 'Bio link', offer: 'Offer booking', enquiry: 'Enquiry', linkedin: 'LinkedIn business card' }[payload.tool];
      return sendQrPage(res, 410, 'QR expired',
        '<h1>This ' + escHtml(toolLabel) + ' QR has expired</h1>' +
        '<p>Starter QR codes stay valid for 7 days. If this is your business, ' +
        'renew or go permanent from pricing — your already-printed poster ' +
        'keeps working, no reprint needed. Pro QR codes stay permanent.</p>' +
        '<a class="btn" href="/#pricing">Renew or go permanent</a>' +
        reportLink(url.searchParams.get('t')));
    }
    // Privacy-minimal scan analytics: no IP, no user agent string stored.
    try { const ua = String(req.headers['user-agent'] || '');
      await store.addQrScan({ id: newUuid(), qrId: null, qrKey: payload.k, tool: payload.tool,
        scannedAt: new Date().toISOString(),
        deviceType: /mobile|android|iphone/i.test(ua) ? 'mobile' : 'desktop',
        referrer: (() => { try { return new URL(req.headers.referer || '').hostname || null; } catch { return null; } })(),
        country: /^[A-Z]{2}$/.test(req.headers['x-vercel-ip-country'] || '') ? req.headers['x-vercel-ip-country'] : null });
    } catch { /* analytics never blocks the scan */ }
    if (payload.tool === 'menu') return renderQrTextPage(res, payload, url.searchParams.get('t'));
    if (payload.tool === 'enquiry') return renderEnquiryPage(res, payload, url.searchParams.get('t'));
    res.writeHead(302, { ...SECURITY_HEADERS, location: payload.d, 'cache-control': 'no-store' });
    return res.end();
  }

  // Public abuse-report page + endpoint. The scanner reports the QR token
  // they scanned (or pastes the QR link); only key/tool/reason are stored,
  // never the destination. Rate-limited + honeypot.
  function handleReportPage(req, res, url) {
    const t = escHtml(url.searchParams.get('t') || '');
    sendQrPage(res, 200, 'Report this QR',
      '<h1>Report this QR</h1><p>If this QR is being used for spam, a scam, ' +
      'fake reviews, impersonation or harassment, tell us. An admin reviews ' +
      'every report and can disable the QR and the account behind it.</p>' +
      '<form id="rf" style="display:grid;gap:12px;margin-top:16px">' +
      '<label>Reason<select id="reason" required style="width:100%;padding:10px;border-radius:10px">' +
      '<option value="spam">Spam</option><option value="scam">Scam / fraud</option>' +
      '<option value="fake_reviews">Fake reviews</option>' +
      '<option value="impersonation">Impersonation</option>' +
      '<option value="harassment">Harassment</option><option value="other">Other</option></select></label>' +
      '<label>Details (optional)<textarea id="details" maxlength="500" rows="3" ' +
      'style="width:100%;padding:10px;border-radius:10px"></textarea></label>' +
      '<label>Your email (optional, for follow-up)<input id="email" type="email" ' +
      'style="width:100%;padding:10px;border-radius:10px"></label>' +
      '<label>QR link (only if not already filled)<input id="link" ' +
      'placeholder="Paste the QR link you scanned" style="width:100%;padding:10px;border-radius:10px"></label>' +
      '<input id="website" tabindex="-1" autocomplete="off" style="position:absolute;left:-9999px" aria-hidden="true">' +
      '<button class="btn" type="submit" style="border:0;cursor:pointer">Send report</button>' +
      '<p id="msg" role="status"></p></form>' +
      '<script>var t=' + JSON.stringify(t) + ';' +
      'document.getElementById("rf").addEventListener("submit",async function(e){e.preventDefault();' +
      'var m=document.getElementById("msg");m.textContent="Sending…";' +
      'try{var r=await fetch("/api/qr/report",{method:"POST",headers:{"content-type":"application/json"},' +
      'body:JSON.stringify({token:t,link:document.getElementById("link").value,' +
      'reason:document.getElementById("reason").value,details:document.getElementById("details").value,' +
      'email:document.getElementById("email").value,website:document.getElementById("website").value})});' +
      'var d=await r.json().catch(function(){return{}});' +
      'm.textContent=r.ok?"Thank you — report received. An admin will review it.":' +
      '(d.error==="rate_limited"?"Too many reports. Please wait a few minutes.":' +
      '"Could not send that report. Check the QR link and try again.");}' +
      'catch(_){m.textContent="Could not send that report. Please try again."}});</' + 'script>');
  }
  async function handleQrReport(req, res) {
    if (!qrReportLimiter.allow('qr-report:' + clientIp(req))) return fail(res, 429, 'rate_limited');
    const body = await readJson(req);
    if (body.website) return sendJson(res, 202, { ok: true }); // honeypot
    let token = typeof body.token === 'string' ? body.token.trim() : '';
    if (!token && typeof body.link === 'string') {
      try { token = new URL(body.link.trim()).searchParams.get('t') || ''; } catch { token = ''; }
    }
    const payload = parseQrToken(token);
    if (!payload) return fail(res, 400, 'invalid_token');
    if (!REPORT_REASONS.has(body.reason)) return fail(res, 400, 'reason_invalid');
    const email = body.email ? validateEmail(body.email) : null;
    if (email && !email.ok) return fail(res, 400, email.error);
    const report = await store.addQrReport({
      id: newId('rep'), key: payload.k, tool: payload.tool, reason: body.reason,
      details: cleanText(body.details, 500) || null,
      reporterEmail: email?.email || null, status: 'open',
      reviewedBy: null, reviewedAt: null, createdAt: new Date().toISOString() });
    try { await store.addAudit({ id: newId('aud'), actorId: 'public-report',
      actorEmail: report.reporterEmail, action: 'qr.reported', targetId: payload.k,
      detail: { tool: payload.tool, reason: body.reason, reportId: report.id },
      createdAt: report.createdAt }); } catch { /* audit never blocks a report */ }
    return sendJson(res, 201, { ok: true, reportId: report.id });
  }

  // Public Contact Us / customer support submission. The message is
  // stored FIRST (admin Support inbox) and only then is email delivery
  // attempted, so a missing/failing email provider never loses a
  // message: email_status records sent / failed / not_configured
  // honestly and an admin can retry from the inbox.
  async function handleContact(req, res) {
    const body = (await readJson(req)) || {};
    if (body.website) return sendJson(res, 202, { ok: true }); // honeypot: pretend success, store nothing
    if (!contactLimiter.allow('contact:' + clientIp(req))) return fail(res, 429, 'rate_limited');
    const check = validateSupportSubmission(body);
    if (!check.ok) {
      return sendJson(res, 400, { ok: false, error: 'validation_failed', errors: check.errors });
    }
    const v = check.value;
    // Idempotency: same client key returns the existing record without a
    // duplicate store or a second email.
    if (v.idempotencyKey && store.getSupportMessageByIdempotencyKey) {
      const existing = await store.getSupportMessageByIdempotencyKey(v.idempotencyKey);
      if (existing) {
        return sendJson(res, 201, { ok: true, id: existing.id, referenceId: existing.id,
          emailStatus: existing.emailStatus, duplicate: true });
      }
    }
    // Duplicate content window: identical email + subject + message
    // inside 10 minutes returns the existing record (double-submit guard).
    const now = Date.now();
    const duplicate = (await store.listSupportMessages({ q: v.email })).find(m =>
      m.email === v.email && m.subject === v.subject && m.message === v.message &&
      now - Date.parse(m.createdAt) < DUPLICATE_WINDOW_MS);
    if (duplicate) {
      return sendJson(res, 201, { ok: true, id: duplicate.id, referenceId: duplicate.id,
        emailStatus: duplicate.emailStatus, duplicate: true });
    }
    const createdAt = new Date(now).toISOString();
    let record;
    try {
      record = await store.addSupportMessage({
        id: newId('sup'), name: v.name, email: v.email, subject: v.subject,
        category: v.category, message: v.message, source: v.source,
        status: 'new', emailStatus: 'pending', emailProvider: null,
        emailError: null, emailAttempts: 0, emailSentAt: null,
        idempotencyKey: v.idempotencyKey, createdAt, updatedAt: createdAt
      });
    } catch {
      // Never claim a message was received when it was not saved.
      return fail(res, 500, 'support_message_not_saved');
    }
    // Store-level idempotent replay (concurrent same-key submit).
    if (record.idempotencyKey && v.idempotencyKey && record.createdAt !== createdAt) {
      return sendJson(res, 201, { ok: true, id: record.id, referenceId: record.id,
        emailStatus: record.emailStatus, duplicate: true });
    }
    try {
      await store.addAudit({ id: newId('aud'), actorId: 'public-contact',
        actorEmail: record.email, action: 'support.message_received',
        targetId: record.id, detail: { category: record.category },
        createdAt });
    } catch { /* audit never blocks a stored support message */ }
    const result = await supportMailer.send(record);
    const emailStatus = result.status;
    try {
      record = await store.updateSupportMessage(record.id, {
        emailStatus,
        emailProvider: result.provider || null,
        emailError: result.error || null,
        // Attempts count real delivery tries; not_configured is not one.
        emailAttempts: (record.emailAttempts || 0) + (result.configured ? 1 : 0),
        emailSentAt: emailStatus === 'sent' ? new Date().toISOString() : record.emailSentAt,
        updatedAt: new Date().toISOString()
      }) || record;
    } catch { /* message is stored; admin retry can reconcile email state */ }
    return sendJson(res, 201, { ok: true, id: record.id, referenceId: record.id, emailStatus });
  }


  // LinkedIn public-profile best-effort fetch: og tags only, never fabricated.
  // LinkedIn often blocks (999/login wall) — then ok:false and manual entry.
  const linkedinLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 20 });
  function linkedinProfileUrl(raw) {
    if (typeof raw !== 'string' || !raw || raw.length > 300) return null;
    let u; try { u = new URL(raw.trim()); } catch { return null; }
    const h = u.hostname.toLowerCase();
    if (u.protocol !== 'https:' || u.username || u.password || u.port ||
        (h !== 'linkedin.com' && h !== 'www.linkedin.com') ||
        !/^\/(in|company)\/[A-Za-z0-9][A-Za-z0-9-]{1,99}\/?$/.test(u.pathname) ||
        u.search || u.hash) return null;
    return 'https://www.linkedin.com' + u.pathname.replace(/\/?$/, '/');
  }
  const decodeEntities = s => String(s || '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n));
  function ogTag(html, prop) {
    const re = new RegExp('<meta[^>]+(?:property|name)=["\']' + prop + '["\'][^>]*>', 'i');
    const tag = html.match(re)?.[0] || '';
    return decodeEntities(tag.match(/content=["']([^"']*)["']/i)?.[1] || '').trim();
  }
  async function handleLinkedinProfile(req, res, url) {
    if (!linkedinLimiter.allow('linkedin:' + clientIp(req))) return fail(res, 429, 'rate_limited');
    const target = linkedinProfileUrl(url.searchParams.get('url') || '');
    if (!target) return fail(res, 400, 'linkedin_url_invalid');
    const fetchImpl = config.linkedinFetch || fetch;
    let current = target, html = '';
    try {
      for (let hop = 0; hop <= 3; hop++) {
        const r = await fetchImpl(current, { redirect: 'manual',
          signal: AbortSignal.timeout(6000),
          headers: { 'user-agent': 'Mozilla/5.0 (compatible; LeadPageTools/1.0; +https://leadpage-tools.vercel.app)',
            accept: 'text/html' } });
        if ([301, 302, 303, 307, 308].includes(r.status)) {
          const loc = r.headers.get('location') || '';
          const next = linkedinProfileUrl(new URL(loc, current).href);
          if (!next || hop === 3) return sendJson(res, 200, { ok: false, reason: 'restricted' });
          current = next; continue;
        }
        if (!r.ok) return sendJson(res, 200, { ok: false, reason: 'restricted', status: r.status });
        const reader = r.body?.getReader?.();
        if (reader) {
          const chunks = []; let size = 0;
          for (;;) { const { done, value } = await reader.read(); if (done) break;
            size += value.length; if (size > 512 * 1024) { await reader.cancel(); break; }
            chunks.push(value); }
          html = Buffer.concat(chunks).toString('utf8');
        } else html = (await r.text()).slice(0, 512 * 1024);
        break;
      }
    } catch { return sendJson(res, 200, { ok: false, reason: 'unreachable' }); }
    if (/authwall|sign in to linkedin|join linkedin/i.test(html.slice(0, 20000)) && !ogTag(html, 'og:title'))
      return sendJson(res, 200, { ok: false, reason: 'restricted' });
    const title = ogTag(html, 'og:title').replace(/\s*[|]\s*LinkedIn\s*$/i, '').trim();
    const desc = ogTag(html, 'og:description');
    let image = ogTag(html, 'og:image');
    try { const iu = new URL(image);
      if (iu.protocol !== 'https:' || !/(^|\.)licdn\.com$|(^|\.)linkedin\.com$/.test(iu.hostname)) image = '';
    } catch { image = ''; }
    if (!title || /^linkedin$/i.test(title))
      return sendJson(res, 200, { ok: false, reason: 'restricted' });
    const dash = title.split(/\s+[-–—]\s+/);
    const name = cleanText(dash[0], 60);
    let headline = cleanText(dash.slice(1).join(' - '), 120);
    if (!headline && desc && !/view .*profile on linkedin|join linkedin/i.test(desc))
      headline = cleanText(desc, 120);
    if (!name) return sendJson(res, 200, { ok: false, reason: 'restricted' });
    return sendJson(res, 200, { ok: true, name, headline: headline || '', image, location: '', url: current });
  }

  async function handleApi(req, res, url) {
    const path = url.pathname;
    const method = req.method;

    if (path.startsWith('/api/restaurant') || path.startsWith('/api/me/restaurant')) {
      return restaurantService.handle(req, res, url);
    }
    if (path === '/api/contact' && method === 'POST') return handleContact(req, res);
    if (path === '/api/linkedin/profile' && method === 'GET') return handleLinkedinProfile(req, res, url);
    if (path === '/api/qr/report' && method === 'POST') return handleQrReport(req, res);
    if (path === '/api/qr/enquiries' && method === 'POST') return handleQrEnquiry(req, res);
    if (path.startsWith('/api/payments') || path.startsWith('/api/webhooks/razorpay') ||
        path.startsWith('/api/webhooks/paypal') || path === '/api/me/subscription' ||
        path === '/api/me/subscription/cancel' || path === '/api/admin/payments' ||
        /^\/api\/admin\/payments\/[^/]+\/refund$/.test(path)) {
      if (!paymentLimiter.allow('payments:' + clientIp(req))) return fail(res, 429, 'rate_limited');
      if (await paymentService.handle(req, res, url)) return;
      return fail(res, 404, 'not_found');
    }
    if (path.startsWith('/api/me') || path.startsWith('/api/admin')) {
      return userService.handle(req, res, url);
    }
    if (path === '/api/health' && method === 'GET') {
      let db = 'memory';
      if (store.ping) { try { await store.ping(); db = 'ok'; }
        catch { return sendJson(res, 503, { ok: false, service: 'leadpage-tools', storage: store.constructor.name, db: 'unavailable', time: new Date().toISOString() }); } }
      return sendJson(res, 200, { ok: true, service: 'leadpage-tools', storage: store.constructor.name, db, time: new Date().toISOString() });
    }

    // Create a business page. Returns owner token ONCE; only its hash is stored.
    if (path === '/api/pages' && method === 'POST') {
      if (!publicWriteLimiter.allow('pages:' + clientIp(req))) return fail(res, 429, 'rate_limited');
      const body = await readJson(req);
      const businessName = cleanText(body.businessName, 80);
      if (!businessName) return fail(res, 400, 'business_name_required');
      const phone = validatePhone(body.whatsappPhone);
      if (!phone.ok) return fail(res, 400, phone.error);
      const slugCheck = validateSlug(body.slug || slugify(businessName) || '');
      if (!slugCheck.ok) return fail(res, 400, slugCheck.error);
      if (await store.getPage(slugCheck.slug)) return fail(res, 409, 'slug_taken');
      const type = body.type === undefined ? 'enquiry' : body.type;
      if (!PAGE_TYPES.has(type)) return fail(res, 400, 'page_type_invalid');
      let services = [];
      if (body.services !== undefined) {
        if (!Array.isArray(body.services) || body.services.length > 50) return fail(res, 400, 'services_invalid');
        const seenNames = new Set();
        for (const s of body.services) {
          const name = cleanText(s?.name, 60);
          const price = s?.price;
          // Negative / minus prices are rejected outright, never stored.
          if (!name || (price !== undefined && price !== null &&
              (typeof price !== 'number' || !Number.isFinite(price) || price < 0 || price > 10000000))) {
            return fail(res, 400, 'service_invalid');
          }
          const key = name.toLowerCase();
          if (seenNames.has(key)) return fail(res, 400, 'service_duplicate');
          seenNames.add(key);
          services.push({ name, price: price ?? null });
        }
      }
      const linksCheck = validateBioLinks(body.links);
      if (!linksCheck.ok) return fail(res, 400, linksCheck.error);
      let offer = null;
      if (body.offer !== undefined && body.offer !== null) {
        const title = cleanText(body.offer?.title, 80);
        const discount = body.offer?.discountPercent;
        const offerPrice = body.offer?.price;
        const quantity = body.offer?.quantity;
        if (!title || (discount !== undefined && discount !== null &&
            (typeof discount !== 'number' || !Number.isFinite(discount) || discount < 0 || discount > 90)) ||
            (offerPrice !== undefined && offerPrice !== null &&
            (typeof offerPrice !== 'number' || !Number.isFinite(offerPrice) || offerPrice < 0 || offerPrice > 10000000)) ||
            (quantity !== undefined && quantity !== null &&
            (!Number.isInteger(quantity) || quantity < 1 || quantity > 10000))) {
          return fail(res, 400, 'offer_invalid');
        }
        offer = { title, discountPercent: discount ?? null,
                  price: offerPrice ?? null, quantity: quantity ?? null };
      }
      // Reuse an existing owner token to attach another page (plan page cap).
      const existing = ownerToken(req);
      let token, hash;
      if (existing) {
        hash = hashToken(existing);
        const owned = await store.listPagesByOwner(hash);
        if (!owned.length) return fail(res, 401, 'unauthorized');
        const plan = owned.some(p => p.plan === 'pro') ? 'pro' : 'free';
        if (owned.length >= PLAN_PAGE_LIMIT[plan]) return fail(res, 403, 'page_limit_reached');
        token = existing;
      } else {
        ({ token, hash } = newOwnerToken());
      }
      const page = await store.createPage({
        slug: slugCheck.slug, type, businessName, whatsappPhone: phone.e164,
        services, links: linksCheck.links, offer,
        plan: 'free', ownerTokenHash: hash, createdAt: new Date().toISOString()
      });
      return sendJson(res, 201, { ok: true, page: publicPage(page), ownerToken: token, note: 'Store this token now; it is shown once and only its hash is kept.' });
    }

    if (path === '/api/pages' && method === 'GET') {
      const token = ownerToken(req);
      if (!token) return fail(res, 401, 'unauthorized');
      const pages = await store.listPagesByOwner(hashToken(token));
      if (!pages.length) return fail(res, 401, 'unauthorized');
      return sendJson(res, 200, { ok: true, pages: pages.map(publicPage) });
    }

    const pageMatch = path.match(/^\/api\/pages\/([a-z0-9-]+)(\/.*)?$/);
    if (pageMatch) {
      const [, slug, rest = ''] = pageMatch;
      const page = await store.getPage(slug);
      if (!page) return fail(res, 404, 'page_not_found');

      if (rest === '' && method === 'GET') return sendJson(res, 200, { ok: true, page: publicPage(page) });

      // Public enquiry submit.
      if (rest === '/enquiries' && method === 'POST') {
        const body = await readJson(req);
        if (body.website) return sendJson(res, 202, { ok: true }); // honeypot: pretend success, store nothing
        const ip = clientIp(req);
        if (!enquiryLimiter.allow(ip + ':' + slug)) return fail(res, 429, 'rate_limited');
        const name = cleanText(body.name, 80);
        if (!name) return fail(res, 400, 'name_required');
        const phone = validatePhone(body.phone);
        if (!phone.ok) return fail(res, 400, phone.error);
        const service = body.service === undefined || body.service === '' ? null : cleanText(body.service, 60);
        if (body.service && !service) return fail(res, 400, 'service_invalid');
        const message = body.message === undefined || body.message === '' ? null : cleanText(body.message, 500);
        if (body.message && !message) return fail(res, 400, 'message_invalid');
        if (body.consent !== true) return fail(res, 400, 'consent_required');
        const now = Date.now();
        const duplicate = (await store.leadsForPage(slug)).some(l =>
          l.phone === phone.e164 && l.service === service &&
          now - Date.parse(l.createdAt) < DUPLICATE_WINDOW_MS);
        if (duplicate) return fail(res, 409, 'duplicate_enquiry');
        // Stored as plain text; JSON encoding keeps markup inert. Never render as HTML.
        const company = body.company ? cleanText(body.company, 80) : null;
        if (body.company && !company) return fail(res, 400, 'company_invalid');
        const city = body.city ? cleanText(body.city, 60) : null;
        if (body.city && !city) return fail(res, 400, 'city_invalid');
        const lead = await store.addLead({
          id: newId('lead'), pageSlug: slug, userId: page.ownerUserId || null,
          name, phone: phone.e164, company, city,
          source: 'Enquiry page', businessName: page.businessName || null,
          service, message, status: 'new', createdAt: new Date(now).toISOString()
        });
        return sendJson(res, 201, { ok: true, leadId: lead.id });
      }

      // Owner lead inbox. Starter limit is QR validity (7 days), not leads.
      if (rest === '/leads' && method === 'GET') {
        if (!requireOwner(req, res, page)) return;
        const leads = await store.leadsForPage(slug);
        return sendJson(res, 200, {
          ok: true, plan: page.plan, totalLeads: leads.length, hiddenCount: 0,
          leads, masked: []
        });
      }

      const leadMatch = rest.match(/^\/leads\/([A-Za-z0-9_]+)$/);
      if (leadMatch && method === 'PATCH') {
        if (!requireOwner(req, res, page)) return;
        const body = await readJson(req);
        if (!LEAD_STATUSES.has(body.status)) return fail(res, 400, 'status_invalid');
        const lead = await store.getLead(leadMatch[1]);
        if (!lead || lead.pageSlug !== slug) return fail(res, 404, 'lead_not_found');
        const updated = await store.updateLeadStatus(lead.id, body.status);
        return sendJson(res, 200, { ok: true, lead: updated });
      }

      if (rest === '/analytics' && method === 'GET') {
        if (!requireOwner(req, res, page)) return;
        const events = await store.eventsForPage(slug);
        const byType = {};
        for (const e of events) byType[e.type] = (byType[e.type] || 0) + 1;
        const leads = await store.leadsForPage(slug);
        const byStatus = {};
        for (const l of leads) byStatus[l.status] = (byStatus[l.status] || 0) + 1;
        return sendJson(res, 200, { ok: true, totalLeads: leads.length, leadsByStatus: byStatus, eventsByType: byType });
      }

      // Plan flag. Real upgrades happen via Razorpay webhook; manual upgrade is
      // a dev/validation stub, disabled unless ALLOW_MANUAL_UPGRADE=true.
      if (rest === '/upgrade' && method === 'POST') {
        if (!requireOwner(req, res, page)) return;
        if (!allowManualUpgrade) return fail(res, 403, 'upgrade_via_payment_only');
        const body = await readJson(req);
        if (body.plan !== 'pro' && body.plan !== 'free') return fail(res, 400, 'plan_invalid');
        const updated = await store.updatePagePlan(page.slug, body.plan);
        return sendJson(res, 200, { ok: true, page: publicPage(updated), note: 'Manual stub upgrade; no payment was taken.' });
      }
      return fail(res, 404, 'not_found');
    }

    // Consent-gated first-party analytics: visits, tool use and
    // signup conversion. Client sends only after "Accept all";
    // server re-checks consent flag, allowlists type/path/tool,
    // stores a SHA-256 hash of the anonymous session id (never
    // the raw id, IP or user agent), pruned after 12 months.
    if (path === '/api/analytics' && method === 'POST') {
      if (!publicWriteLimiter.allow('analytics:' + clientIp(req))) return fail(res, 429, 'rate_limited');
      const body = await readJson(req);
      if (body.consent !== true) return fail(res, 403, 'consent_required');
      const TYPES = new Set(['page_view','tool_click','tool_view','signup_click','signup_completed']);
      if (!TYPES.has(body.type)) return fail(res, 400, 'event_type_invalid');
      const TOOLS = new Set(['whatsapp','review','menu','bio','offer','builder','enquiry','linkedin']);
      const tool = body.tool == null ? null : String(body.tool);
      if (tool !== null && !TOOLS.has(tool)) return fail(res, 400, 'tool_invalid');
      const pathOk = typeof body.path === 'string' &&
        /^\/(index\.html|tools\.html|dashboard\.html|restaurant\.html|menu\.html|about|about\.html)?$/.test(body.path);
      if (!pathOk) return fail(res, 400, 'path_invalid');
      if (typeof body.sessionId !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(body.sessionId))
        return fail(res, 400, 'session_invalid');
      const { createHash } = await import('node:crypto');
      await store.addAnalyticsEvent({ id: newId('an'), type: body.type,
        path: body.path, tool,
        sessionHash: createHash('sha256').update(body.sessionId).digest('hex'),
        createdAt: new Date().toISOString() });
      return sendJson(res, 202, { ok: true });
    }

    if (path === '/api/events' && method === 'POST') {
      if (!publicWriteLimiter.allow('events:' + clientIp(req))) return fail(res, 429, 'rate_limited');
      const body = await readJson(req);
      if (!EVENT_TYPES.has(body.type)) return fail(res, 400, 'event_type_invalid');
      const pageSlug = body.pageSlug === undefined ? null : String(body.pageSlug);
      if (pageSlug !== null && !(await store.getPage(pageSlug))) return fail(res, 404, 'page_not_found');
      await store.addEvent({ id: newId('ev'), type: body.type, pageSlug, createdAt: new Date().toISOString() });
      return sendJson(res, 202, { ok: true });
    }

    // Founding setup / Pro reserve intent (validation stage, no payment here).
    if (path === '/api/reserve' && method === 'POST') {
      if (!publicWriteLimiter.allow('reserve:' + clientIp(req))) return fail(res, 429, 'rate_limited');
      const body = await readJson(req);
      if (body.website) return sendJson(res, 202, { ok: true });
      const businessName = cleanText(body.businessName, 80);
      if (!businessName) return fail(res, 400, 'business_name_required');
      const phone = body.phone ? validatePhone(body.phone) : null;
      if (phone && !phone.ok) return fail(res, 400, phone.error);
      const email = body.email ? validateEmail(body.email) : null;
      if (email && !email.ok) return fail(res, 400, email.error);
      if (!phone && !email) return fail(res, 400, 'contact_required');
      if (body.agreeTerms !== true) return fail(res, 400, 'terms_agreement_required');
      const intent = await store.addReserveIntent({
        id: newId('rsv'), businessName, phone: phone?.e164 || null,
        email: email?.email || null, plan: body.plan === 'pro' ? 'pro' : 'founding_setup',
        createdAt: new Date().toISOString()
      });
      return sendJson(res, 201, { ok: true, reserveId: intent.id, note: 'Intent recorded. Payment happens via Razorpay Payment Link once issued.' });
    }

    // Magic-link login STUB: generates + hashes a token, but no email is sent
    // until an email provider is configured. Token is never returned in prod.
    if (path === '/api/auth/magic-link' && method === 'POST') {
      if (!magicLinkLimiter.allow('magic:' + clientIp(req))) return fail(res, 429, 'rate_limited');
      const body = await readJson(req);
      const email = validateEmail(body.email);
      if (!email.ok) return fail(res, 400, email.error);
      const { token, hash } = newOwnerToken();
      await store.saveMagicToken(hash, { email: email.email, expiresAt: Date.now() + 15 * 60 * 1000 });
      // Never leak the token just because NODE_ENV is unset. Local debugging
      // requires BOTH explicit development mode and an explicit opt-in flag.
      const dev = process.env.NODE_ENV === 'development' &&
        process.env.ALLOW_DEV_MAGIC_TOKEN === 'true';
      return sendJson(res, 202, { ok: true, note: 'If this email has an account, a sign-in link will be sent.', ...(dev ? { devToken: token } : {}) });
    }


    if (path === '/api/webhooks/clerk' && method === 'POST') {
      const raw = await readBody(req);
      return userService.handleClerkWebhook(req, res, raw);
    }

    // Public customer booking against an owner's offer. Slot uniqueness is
    // enforced here and by a partial unique index in Postgres.
    if (path === '/api/bookings' && method === 'POST') {
      if (!enquiryLimiter.allow('booking:' + clientIp(req))) return fail(res, 429, 'rate_limited');
      const body = await readJson(req);
      if (body.website) return sendJson(res, 202, { ok: true }); // honeypot
      const offer = /^[0-9a-f-]{36}$/i.test(body.offerId || '') ? await store.getOffer(body.offerId) : null;
      if (!offer || offer.status !== 'active') return fail(res, 404, 'offer_not_found');
      const name = cleanText(body.name, 80);
      if (!name) return fail(res, 400, 'name_required');
      const phone = validatePhone(body.phone);
      if (!phone.ok) return fail(res, 400, phone.error);
      const email = body.email ? validateEmail(body.email) : null;
      if (email && !email.ok) return fail(res, 400, email.error);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(body.date || '') || Number.isNaN(Date.parse(body.date)))
        return fail(res, 400, 'date_invalid');
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(body.time || '')) return fail(res, 400, 'time_invalid');
      if (body.consent !== true) return fail(res, 400, 'consent_required');
      if (await store.slotTaken(offer.id, body.date, body.time)) return fail(res, 409, 'slot_unavailable');
      try {
        const booking = await store.addBooking({ id: newUuid(), userId: offer.userId,
          businessId: offer.businessId || null, offerId: offer.id, customerName: name,
          customerEmail: email?.email || null, customerPhone: phone.e164,
          bookingDate: body.date, bookingTime: body.time, bookingStatus: 'pending',
          consent: true, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
        return sendJson(res, 201, { ok: true, bookingId: booking.id, status: booking.bookingStatus });
      } catch (e) {
        if (e.code === '23505') return fail(res, 409, 'slot_unavailable');
        throw e;
      }
    }

    return fail(res, 404, 'not_found');
  }

  const MIME = { '.html': 'text/html; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
  async function handleStatic(req, res, url) {
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); }
    catch { res.writeHead(400, SECURITY_HEADERS); return res.end('Bad request'); }
    if (pathname === '/') pathname = '/index.html';
    // /contact moved to /about#contact (About + Contact on one
    // page); old gateway/bookmark links 301 there.
    if (pathname === '/contact' || pathname === '/contact.html') {
      res.writeHead(301, { ...SECURITY_HEADERS, location: '/about#contact',
        'cache-control': 'public, max-age=3600' });
      return res.end(req.method === 'HEAD' ? undefined : 'Moved to /about#contact');
    }
    const cleanRoutes = { '/about': '/about.html', '/terms': '/terms.html',
      '/privacy': '/privacy.html', '/refund': '/terms.html#refunds',
      '/dashboard': '/dashboard.html', '/dashboard/subscription': '/dashboard.html',
      '/dashboard/analytics': '/analytics.html', '/analytics': '/analytics.html' };
    if (cleanRoutes[pathname]) pathname = cleanRoutes[pathname].split('#')[0];
    const baseUrl = String(process.env.APP_BASE_URL || 'https://leadpage-tools.vercel.app').replace(/\/+$/, '');
    if (pathname === '/sitemap.xml' || pathname === '/robots.txt') {
      const body = pathname === '/robots.txt'
        ? 'User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /admin.html\nDisallow: /dashboard.html\nDisallow: /analytics.html\nSitemap: ' + baseUrl + '/sitemap.xml\n'
        : '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
          ['/', '/about', '/tools.html', '/terms.html', '/privacy.html']
            .map(u => '  <url><loc>' + baseUrl + u + '</loc></url>').join('\n') + '\n</urlset>\n';
      res.writeHead(200, { ...SECURITY_HEADERS,
        'content-type': pathname.endsWith('.xml') ? MIME['.xml'] : MIME['.txt'],
        'cache-control': 'public, max-age=3600' });
      return res.end(req.method === 'HEAD' ? undefined : body);
    }
    const root = resolve(publicDir);
    const filePath = resolve(root, '.' + pathname);
    if (filePath !== root && !filePath.startsWith(root + sep)) {
      res.writeHead(403, SECURITY_HEADERS); return res.end('Forbidden');
    }
    try {
      let data = await readFile(filePath);
      const ext = extname(filePath);
      if (ext === '.html' && baseUrl !== 'https://leadpage-tools.vercel.app') {
        data = Buffer.from(data.toString('utf8')
          .split('https://leadpage-tools.vercel.app').join(baseUrl), 'utf8');
      }
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'content-type': MIME[ext] || 'application/octet-stream',
        'content-security-policy': ext === '.html' ? HTML_CSP : API_CSP,
        'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch {
      res.writeHead(404, { ...SECURITY_HEADERS, 'content-type': 'text/plain' });
      res.end('Not found');
    }
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/q' || url.pathname === '/q/renew') await handleQr(req, res, url);
      else if (url.pathname === '/report' && (req.method === 'GET' || req.method === 'HEAD')) handleReportPage(req, res, url);
      else if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
      else if (req.method === 'GET' || req.method === 'HEAD') await handleStatic(req, res, url);
      else { res.writeHead(405, SECURITY_HEADERS); res.end('Method not allowed'); }
    } catch (err) {
      if (!res.headersSent) sendJson(res, err.status || 500, { ok: false, error: err.status ? err.message : 'internal_error' });
      else res.end();
    }
  });
  return { server, store };
}
