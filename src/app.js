import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { MemoryStore, RateLimiter, newId, newOwnerToken, hashToken, tokenMatches } from './store.js';
import { cleanText, validateSlug, slugify, validatePhone, validateEmail } from './validate.js';

export const FREE_LEAD_CAP = 10;
export const PLAN_PAGE_LIMIT = { free: 1, pro: 3 };
const LEAD_STATUSES = new Set(['new', 'contacted', 'converted', 'lost']);
const EVENT_TYPES = new Set(['page_view', 'generator_used', 'qr_downloaded', 'enquiry_started', 'reserve_clicked']);
const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 32 * 1024;

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'strict-transport-security': 'max-age=31536000; includeSubDomains'
};
const HTML_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const API_CSP = "default-src 'none'; frame-ancestors 'none'; base-uri 'none'";

export function createApp(config = {}) {
  const store = config.store || new MemoryStore();
  const publicDir = config.publicDir || join(process.cwd(), 'public');
  const enquiryLimiter = new RateLimiter(config.rateLimit || { windowMs: 10 * 60 * 1000, max: 20 });
  // Public write endpoints other than enquiries also need abuse limits
  // (slug squatting, reserve/event spam, magic-link flooding, memory growth).
  const publicWriteLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 60 });
  const magicLinkLimiter = new RateLimiter({ windowMs: 10 * 60 * 1000, max: 10 });
  const clientIp = req => req.socket.remoteAddress || 'unknown';
  const allowManualUpgrade = config.allowManualUpgrade ?? (process.env.ALLOW_MANUAL_UPGRADE === 'true');
  const razorpayWebhookSecret = config.razorpayWebhookSecret ?? process.env.RAZORPAY_WEBHOOK_SECRET ?? '';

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
      const chunks = []; let size = 0;
      req.on('data', c => {
        size += c.length;
        if (size > MAX_BODY_BYTES) { reject(Object.assign(new Error('body_too_large'), { status: 413 })); req.destroy(); }
        else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }
  async function readJson(req) {
    const raw = await readBody(req);
    if (!raw.length) return {};
    try { return JSON.parse(raw.toString('utf8')); }
    catch { throw Object.assign(new Error('invalid_json'), { status: 400 }); }
  }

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

  async function handleApi(req, res, url) {
    const path = url.pathname;
    const method = req.method;

    if (path === '/api/health' && method === 'GET') {
      return sendJson(res, 200, { ok: true, service: 'leadpage-tools', storage: store.constructor.name, time: new Date().toISOString() });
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
      if (store.getPage(slugCheck.slug)) return fail(res, 409, 'slug_taken');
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
              (typeof price !== 'number' || !Number.isFinite(price) || price < 0))) {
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
        if (!title || (discount !== undefined && discount !== null &&
            (typeof discount !== 'number' || !Number.isFinite(discount) || discount < 0 || discount > 90))) {
          return fail(res, 400, 'offer_invalid');
        }
        offer = { title, discountPercent: discount ?? null };
      }
      // Reuse an existing owner token to attach another page (plan page cap).
      const existing = ownerToken(req);
      let token, hash;
      if (existing) {
        hash = hashToken(existing);
        const owned = store.listPagesByOwner(hash);
        if (!owned.length) return fail(res, 401, 'unauthorized');
        const plan = owned.some(p => p.plan === 'pro') ? 'pro' : 'free';
        if (owned.length >= PLAN_PAGE_LIMIT[plan]) return fail(res, 403, 'page_limit_reached');
        token = existing;
      } else {
        ({ token, hash } = newOwnerToken());
      }
      const page = store.createPage({
        slug: slugCheck.slug, type, businessName, whatsappPhone: phone.e164,
        services, links: linksCheck.links, offer,
        plan: 'free', ownerTokenHash: hash, createdAt: new Date().toISOString()
      });
      return sendJson(res, 201, { ok: true, page: publicPage(page), ownerToken: token, note: 'Store this token now; it is shown once and only its hash is kept.' });
    }

    if (path === '/api/pages' && method === 'GET') {
      const token = ownerToken(req);
      if (!token) return fail(res, 401, 'unauthorized');
      const pages = store.listPagesByOwner(hashToken(token));
      if (!pages.length) return fail(res, 401, 'unauthorized');
      return sendJson(res, 200, { ok: true, pages: pages.map(publicPage) });
    }

    const pageMatch = path.match(/^\/api\/pages\/([a-z0-9-]+)(\/.*)?$/);
    if (pageMatch) {
      const [, slug, rest = ''] = pageMatch;
      const page = store.getPage(slug);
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
        const duplicate = store.leadsForPage(slug).some(l =>
          l.phone === phone.e164 && l.service === service &&
          now - Date.parse(l.createdAt) < DUPLICATE_WINDOW_MS);
        if (duplicate) return fail(res, 409, 'duplicate_enquiry');
        // Stored as plain text; JSON encoding keeps markup inert. Never render as HTML.
        const lead = store.addLead({
          id: newId('lead'), pageSlug: slug, name, phone: phone.e164,
          service, message, status: 'new', createdAt: new Date(now).toISOString()
        });
        return sendJson(res, 201, { ok: true, leadId: lead.id });
      }

      // Owner lead inbox with server-side free-plan cap.
      if (rest === '/leads' && method === 'GET') {
        if (!requireOwner(req, res, page)) return;
        const leads = store.leadsForPage(slug);
        const visible = page.plan === 'pro' ? leads : leads.slice(0, FREE_LEAD_CAP);
        const hiddenCount = leads.length - visible.length;
        return sendJson(res, 200, {
          ok: true, plan: page.plan, totalLeads: leads.length, hiddenCount,
          leads: visible,
          masked: Array.from({ length: hiddenCount }, () => ({ masked: true, reason: 'free_plan_cap' }))
        });
      }

      const leadMatch = rest.match(/^\/leads\/([A-Za-z0-9_]+)$/);
      if (leadMatch && method === 'PATCH') {
        if (!requireOwner(req, res, page)) return;
        const body = await readJson(req);
        if (!LEAD_STATUSES.has(body.status)) return fail(res, 400, 'status_invalid');
        const lead = store.getLead(leadMatch[1]);
        if (!lead || lead.pageSlug !== slug) return fail(res, 404, 'lead_not_found');
        lead.status = body.status;
        store.touch?.();
        return sendJson(res, 200, { ok: true, lead });
      }

      if (rest === '/analytics' && method === 'GET') {
        if (!requireOwner(req, res, page)) return;
        const events = store.eventsForPage(slug);
        const byType = {};
        for (const e of events) byType[e.type] = (byType[e.type] || 0) + 1;
        const leads = store.leadsForPage(slug);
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
        page.plan = body.plan;
        store.touch?.();
        return sendJson(res, 200, { ok: true, page: publicPage(page), note: 'Manual stub upgrade; no payment was taken.' });
      }
      return fail(res, 404, 'not_found');
    }

    if (path === '/api/events' && method === 'POST') {
      if (!publicWriteLimiter.allow('events:' + clientIp(req))) return fail(res, 429, 'rate_limited');
      const body = await readJson(req);
      if (!EVENT_TYPES.has(body.type)) return fail(res, 400, 'event_type_invalid');
      const pageSlug = body.pageSlug === undefined ? null : String(body.pageSlug);
      if (pageSlug !== null && !store.getPage(pageSlug)) return fail(res, 404, 'page_not_found');
      store.addEvent({ id: newId('ev'), type: body.type, pageSlug, createdAt: new Date().toISOString() });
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
      const intent = store.addReserveIntent({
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
      store.saveMagicToken(hash, { email: email.email, expiresAt: Date.now() + 15 * 60 * 1000 });
      // Never leak the token just because NODE_ENV is unset. Local debugging
      // requires BOTH explicit development mode and an explicit opt-in flag.
      const dev = process.env.NODE_ENV === 'development' &&
        process.env.ALLOW_DEV_MAGIC_TOKEN === 'true';
      return sendJson(res, 202, { ok: true, note: 'If this email has an account, a sign-in link will be sent.', ...(dev ? { devToken: token } : {}) });
    }

    // Razorpay webhook: HMAC-SHA256 over the RAW body, timing-safe compare,
    // idempotent by payment id. Upgrades the page named in notes.slug.
    if (path === '/api/webhooks/razorpay' && method === 'POST') {
      if (!razorpayWebhookSecret) return fail(res, 503, 'webhook_not_configured');
      const raw = await readBody(req);
      const signature = req.headers['x-razorpay-signature'] || '';
      const expected = createHmac('sha256', razorpayWebhookSecret).update(raw).digest('hex');
      const a = Buffer.from(String(signature)); const b = Buffer.from(expected);
      if (a.length !== b.length || !timingSafeEqual(a, b)) return fail(res, 400, 'invalid_signature');
      let payload;
      try { payload = JSON.parse(raw.toString('utf8')); } catch { return fail(res, 400, 'invalid_json'); }
      const payment = payload?.payload?.payment?.entity;
      const paymentId = payment?.id;
      if (paymentId && store.hasProcessedPayment(paymentId)) {
        return sendJson(res, 200, { ok: true, duplicate: true });
      }
      if (paymentId) store.markPaymentProcessed(paymentId);
      const paidEvents = new Set(['payment.captured', 'payment_link.paid', 'subscription.charged']);
      let upgraded = null;
      if (paidEvents.has(payload.event)) {
        const slug = payment?.notes?.slug || payload?.payload?.payment_link?.entity?.notes?.slug;
        const page = slug ? store.getPage(slug) : null;
        if (page) { page.plan = 'pro'; upgraded = slug; store.touch?.(); }
      }
      return sendJson(res, 200, { ok: true, upgraded });
    }

    return fail(res, 404, 'not_found');
  }

  const MIME = { '.html': 'text/html; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.xml': 'application/xml; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript', '.png': 'image/png', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
  async function handleStatic(req, res, url) {
    let pathname = decodeURIComponent(url.pathname);
    if (pathname === '/') pathname = '/index.html';
    const safe = normalize(pathname).replace(/^(\.\.[/\\])+/, '');
    const filePath = join(publicDir, safe);
    if (!filePath.startsWith(publicDir)) { res.writeHead(403, SECURITY_HEADERS); return res.end('Forbidden'); }
    try {
      const data = await readFile(filePath);
      const ext = extname(filePath);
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
      if (url.pathname.startsWith('/api/')) await handleApi(req, res, url);
      else if (req.method === 'GET' || req.method === 'HEAD') await handleStatic(req, res, url);
      else { res.writeHead(405, SECURITY_HEADERS); res.end('Method not allowed'); }
    } catch (err) {
      if (!res.headersSent) sendJson(res, err.status || 500, { ok: false, error: err.status ? err.message : 'internal_error' });
      else res.end();
    }
  });
  return { server, store };
}
