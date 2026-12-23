// User management, RBAC, entitlements, admin APIs, cloud QR sync.
// Authorization is enforced here on the backend from the verified Clerk
// subject + stored role. Frontend visibility is never trusted.
import { newId, newUuid } from './store.js';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { cleanText, validateEmail } from './validate.js';
import { SUPPORT_CATEGORIES, SUPPORT_STATUSES, SUPPORT_EMAIL_STATUSES } from './support.js';
import { buildAnalytics } from './analytics.js';
import { tokenMatches } from './store.js';

export const ROLES = ['super_admin', 'admin', 'pro', 'free'];
export const FEATURES = ['pro', 'permanent_qr', 'inbox', 'analytics', 'no_branding',
  'tool_whatsapp', 'tool_review', 'tool_menu', 'tool_bio', 'tool_offer', 'tool_enquiry', 'tool_linkedin'];
const QR_TOOLS = new Set(['whatsapp', 'review', 'menu', 'bio', 'offer', 'enquiry', 'builder', 'linkedin']);
// Same stable-key hash the /q redirect uses (tool|destination).
export function qrStableKey(tool, dest) {
  const str = tool + '|' + dest;
  let h1 = 0x811c9dc5, h2 = 5381;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2, 33) ^ c;
  }
  return (h1 >>> 0).toString(36) + (h2 >>> 0).toString(36);
}
const DURATIONS = { '30d': 30, '3m': 90, '6m': 180, '1y': 365, lifetime: null };

export function createUserService({ store, auth, config = {}, fail, sendJson, readJson, clientIp, limiter, supportMailer }) {
  const superAdminId = config.superAdminClerkUserId ?? process.env.SUPER_ADMIN_CLERK_USER_ID ?? '';
  const superAdminEmail = (config.superAdminEmail ?? process.env.SUPER_ADMIN_EMAIL ?? '').toLowerCase();

  const nowIso = () => new Date().toISOString();
  const activeGrants = async userId => (await store.grantsForUser(userId)).filter(g =>
    !g.revokedAt && (!g.expiresAt || Date.parse(g.expiresAt) > Date.now()));
  async function effective(user) {
    const grants = await activeGrants(user.clerkUserId);
    // Only two plans: Starter or Pro. A cancelled paid subscription ends
    // paid Pro immediately, even if an old paidProUntil date remains.
    let latestPaidCancelled = false;
    try {
      const subs = store.subscriptionsForUser
        ? await store.subscriptionsForUser(user.clerkUserId) : [];
      const paid = [...subs].filter(s => s.source === 'paid')
        .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
      latestPaidCancelled = paid?.subscriptionStatus === 'cancelled';
    } catch { /* fall back to paidProUntil */ }
    const paidActive = !latestPaidCancelled && user.paidProUntil &&
      Date.parse(user.paidProUntil) > Date.now();
    const manualPro = grants.some(g => g.feature === 'pro' && g.source === 'manual');
    const isPro = user.role === 'super_admin' || user.role === 'admin' || user.role === 'pro' || paidActive || manualPro;
    const features = new Set(grants.map(g => g.feature));
    if (isPro) for (const f of FEATURES) features.add(f);
    // Soonest Pro expiry; null expiry on an active grant = lifetime.
    let proExpiresAt = paidActive ? user.paidProUntil : null, lifetime = false;
    for (const g of grants) {
      if (g.feature !== 'pro') continue;
      if (!g.expiresAt) lifetime = true;
      else if (!proExpiresAt || Date.parse(g.expiresAt) > Date.parse(proExpiresAt)) proExpiresAt = g.expiresAt;
    }
    if (lifetime || user.role === 'super_admin' || user.role === 'admin') proExpiresAt = null;
    return { isPro, paidActive: Boolean(paidActive), manualPro, proExpiresAt,
      proLifetime: Boolean(isPro && !proExpiresAt), features: [...features], grants };
  }
  const publicUser = async user => {
    const e = await effective(user);
    const { superAdminVia, ...rest } = user; // internal designation source
    return { ...rest, isPro: e.isPro, plan: e.isPro ? 'pro' : 'starter',
      paidActive: e.paidActive, manualPro: e.manualPro,
      proExpiresAt: e.proExpiresAt, proLifetime: e.proLifetime,
      features: e.features, grants: e.grants };
  };
  async function audit(actor, action, targetId, detail = {}) {
    return store.addAudit({ id: newId('aud'), actorId: actor?.clerkUserId || 'system',
      actorEmail: actor?.email || null, action, targetId: targetId || null,
      detail, createdAt: nowIso() });
  }

  async function authenticate(req) {
    const h = req.headers.authorization || '';
    if (!h.startsWith('Bearer ')) return null;
    const token = h.slice(7).trim();
    const payload = await auth.verifyToken(token);
    if (!payload?.sub) return null;
    let user = await store.getUser(payload.sub);
    const isNew = !user;
    if (!user) {
      user = { clerkUserId: payload.sub, email: payload.email || null,
        emailVerified: payload.email_verified === true,
        name: payload.name || null, imageUrl: null, authMethods: [], role: 'free',
        status: 'active', paidProUntil: null, business: null,
        createdAt: nowIso(), lastLoginAt: nowIso(), clerkCreatedAt: null };
    }
    // Refresh profile: Backend API when secret configured, otherwise the
    // Frontend API with the user's own session token (no secret needed).
    // Skip the round-trip once we already hold a verified profile.
    // Super admins always re-verify profile so an email change away from
    // SUPER_ADMIN_EMAIL is picked up instead of trusting the stored copy.
    if (auth.hasSecret || !user.email || !user.emailVerified || !user.name ||
        user.role === 'super_admin') {
      try {
        const profile = auth.hasSecret
          ? auth.profileFromClerk(await auth.clerkApi('/users/' + encodeURIComponent(payload.sub)))
          : await auth.profileFromSession?.(token, payload.sub);
        if (profile) Object.assign(user, profile);
      } catch { /* keep stored profile; auth already verified */ }
    }
    // Super admin designation: env only, verified server-side, and
    // revalidated on every sign-in. A stored super_admin that no longer
    // matches the env id / verified env email is demoted, unless another
    // super admin granted it manually (superAdminVia === 'manual').
    const designatedVia = (superAdminId && payload.sub === superAdminId) ? 'env_id'
      : (superAdminEmail && user.email && user.email.toLowerCase() === superAdminEmail && user.emailVerified)
        ? 'env_email' : null;
    if (designatedVia) {
      user.role = 'super_admin';
      user.superAdminVia = designatedVia;
    } else if (user.role === 'super_admin' && user.superAdminVia !== 'manual') {
      user.role = 'free';
      delete user.superAdminVia;
    }
    user.lastLoginAt = nowIso();
    await store.upsertUser(user);
    if (isNew) await audit(user, 'user.registered', user.clerkUserId, { email: user.email });
    return user;
  }

  async function requireUser(req, res) {
    let user;
    try { user = await authenticate(req); }
    catch (e) { fail(res, e.status || 503, e.message); return null; }
    if (!user) { fail(res, 401, 'unauthorized'); return null; }
    if (user.status === 'suspended' || user.status === 'disabled') {
      fail(res, 403, 'account_' + user.status); return null;
    }
    return user;
  }
  async function requireAdmin(req, res, superOnly = false) {
    const user = await requireUser(req, res);
    if (!user) return null;
    if (superOnly ? user.role !== 'super_admin'
                  : !['admin', 'super_admin'].includes(user.role)) {
      fail(res, 403, 'admin_required'); return null;
    }
    return user;
  }
  const canModify = (actor, target) =>
    actor.role === 'super_admin' || target.role !== 'super_admin';

  function validateSavedQr(body) {
    if (!body || typeof body !== 'object') return null;
    const tool = body.tool || body.id;
    if (!QR_TOOLS.has(tool)) return null;
    const link = typeof body.link === 'string' ? body.link : '';
    if (link && !/^https:\/\/leadpage-tools\.vercel\.app\/q\?t=[A-Za-z0-9_-]+$/.test(link) &&
        !/^\/q\?t=[A-Za-z0-9_-]+$/.test(link)) return null;
    const dest = typeof body.dest === 'string' ? body.dest.slice(0, 4000) : '';
    if (/[<>"'\\]/.test(dest)) return null;
    // URL destinations must be on the same allowlist /q enforces
    // (incl. Google review hosts); menu destinations are plain
    // text that may contain an allowlisted order link inside.
    if (tool !== 'menu' && /^[a-z][a-z0-9+.-]*:/i.test(dest) &&
        !/^https:\/\/(wa\.me|www\.instagram\.com|instagram\.com|www\.linkedin\.com|linkedin\.com|g\.page|goo\.gl|maps\.app\.goo\.gl|([a-z0-9-]+\.)?google\.(com|in|co\.in|co\.uk|com\.au|ca|de|fr|ae|com\.sg|co\.jp|com\.br|es|it|nl|ch|be|at|co\.nz|co\.za|com\.mx))\//.test(dest)) return null;
    const fields = {};
    if (body.fields && typeof body.fields === 'object') {
      for (const [k, v] of Object.entries(body.fields).slice(0, 30)) {
        if (typeof v === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(k)) fields[k] = v.slice(0, 4000);
      }
    }
    return { tool, label: cleanText(body.label, 60) || tool, biz: cleanText(body.biz, 80) || 'Your business',
      link, dest, expiry: Number.isFinite(body.expiry) ? body.expiry : 0, fields,
      booking: Boolean(body.booking) };
  }

  // Stable QR keys for a user's saved QRs (builder tool = enquiry token).
  async function userQrKeys(userId) {
    const qrs = await store.savedQrsForUser(userId);
    return qrs.filter(q => q.dest).map(q => ({
      key: qrStableKey(q.tool === 'builder' ? 'enquiry' : q.tool, q.dest),
      tool: q.tool === 'builder' ? 'enquiry' : q.tool, qrId: q.id }));
  }
  async function blockUserQrs(actor, target, source, reason) {
    let n = 0;
    for (const { key, tool } of await userQrKeys(target.clerkUserId)) {
      await store.setQrBlock({ key, tool, reason, source,
        ownerId: target.clerkUserId, blockedBy: actor.clerkUserId, blockedAt: nowIso() });
      n++;
    }
    return n;
  }
  async function unblockUserQrs(target, source) {
    let n = 0;
    for (const { key } of await userQrKeys(target.clerkUserId)) {
      const b = await store.getQrBlock(key);
      if (b && (!source || b.source === source)) { await store.removeQrBlock(key); n++; }
    }
    return n;
  }

  async function handle(req, res, url) {
    const path = url.pathname, method = req.method;
    if (!path.startsWith('/api/me') && !path.startsWith('/api/admin')) return false;
    if (limiter && !limiter.allow('userapi:' + clientIp(req))) { fail(res, 429, 'rate_limited'); return true; }

    // ---- current user ----
    if (path === '/api/me' && method === 'GET') {
      const user = await requireUser(req, res); if (!user) return true;
      return sendJson(res, 200, { ok: true, user: await publicUser(user),
        storage: store.constructor.name }), true;
    }
    if (path === '/api/me' && method === 'PATCH') {
      const user = await requireUser(req, res); if (!user) return true;
      const body = await readJson(req);
      // Role/status/plan fields from clients are ignored by design.
      if (body.business !== undefined) {
        user.business = { name: cleanText(body.business?.name, 80) || null,
          phone: cleanText(body.business?.phone, 20) || null,
          category: cleanText(body.business?.category, 40) || null };
      }
      if (body.name !== undefined) user.name = cleanText(body.name, 80) || user.name;
      await store.upsertUser(user);
      return sendJson(res, 200, { ok: true, user: await publicUser(user) }), true;
    }
    if (path === '/api/me/qrs' && method === 'GET') {
      const user = await requireUser(req, res); if (!user) return true;
      return sendJson(res, 200, { ok: true, qrs: await store.savedQrsForUser(user.clerkUserId) }), true;
    }
    if ((path === '/api/me/qrs' || path === '/api/me/qrs/claim') && method === 'POST') {
      const user = await requireUser(req, res); if (!user) return true;
      const body = await readJson(req);
      const items = path.endsWith('/claim') ? (Array.isArray(body.qrs) ? body.qrs.slice(0, 50) : null) : [body];
      if (!items) { fail(res, 400, 'qrs_required'); return true; }
      const saved = [], skipped = [];
      for (const item of items) {
        const v = validateSavedQr(item);
        // One bad record must not block the rest of the claim
        // (QA: a rejected review QR stopped menu/offer/enquiry
        // from ever reaching the dashboard).
        if (!v) {
          if (!path.endsWith('/claim')) { fail(res, 400, 'qr_invalid'); return true; }
          skipped.push(item?.tool || item?.id || 'unknown'); continue;
        }
        const id = user.clerkUserId + ':' + v.tool; // one cloud record per tool, claim is idempotent
        const existing = await store.getSavedQr(id);
        // Starter expiry lock: once a saved QR passes day 7 it cannot be
        // edited/re-saved (or downloaded from the dashboard) until Pro.
        // Deleting it stays allowed. Pro users are never locked.
        if (existing?.expiry && existing.expiry * 1000 <= Date.now() &&
            !(await effective(user)).isPro) {
          if (!path.endsWith('/claim')) { fail(res, 403, 'qr_expired_upgrade_required'); return true; }
          skipped.push(v.tool); continue;
        }
        saved.push(await store.putSavedQr({ id, userId: user.clerkUserId, ...v,
          createdAt: existing?.createdAt || nowIso(), updatedAt: nowIso() }));
        // Pro permanence: extend this QR server-side to Pro period end
        // (lifetime/admin = far future) so the printed poster never
        // expires while Pro is active.
        const eff = await effective(user);
        if (eff.isPro && v.dest && store.setQrRenewal) {
          const tool = v.tool === 'builder' ? 'enquiry' : v.tool;
          const expSec = eff.proExpiresAt
            ? Math.floor(Date.parse(eff.proExpiresAt) / 1000) : 4102444800;
          await store.setQrRenewal({ key: qrStableKey(tool, v.dest), tool,
            expiresAt: expSec, updatedAt: nowIso() });
        }
      }
      if (path.endsWith('/claim')) await audit(user, 'guest_qrs.claimed', user.clerkUserId, { count: saved.length });
      return sendJson(res, 200, { ok: true, qrs: saved, skipped }), true;
    }
    const qrMatch = path.match(/^\/api\/me\/qrs\/(.+)$/);
    if (qrMatch && method === 'DELETE') {
      const user = await requireUser(req, res); if (!user) return true;
      const rec = await store.getSavedQr(decodeURIComponent(qrMatch[1]));
      if (!rec || rec.userId !== user.clerkUserId) { fail(res, 404, 'qr_not_found'); return true; }
      await store.deleteSavedQr(rec.id);
      return sendJson(res, 200, { ok: true }), true;
    }


    // ---- normalized architecture: businesses / enquiries / offers / bookings ----
    const httpsUrl = v => { if (!v) return null; try { const u=new URL(String(v));
      return u.protocol==='https:' && !u.username && !u.password ? u.href : undefined; } catch { return undefined; } };
    if (path === '/api/me/dashboard' && method === 'GET') {
      const user = await requireUser(req, res); if (!user) return true;
      const [businesses, enquiries, offers, bookings, subscriptions, savedQrs, menus] = await Promise.all([
        store.businessesForUser(user.clerkUserId), store.enquiriesForUser(user.clerkUserId),
        store.offersForUser(user.clerkUserId), store.bookingsForUser(user.clerkUserId),
        store.subscriptionsForUser(user.clerkUserId), store.savedQrsForUser(user.clerkUserId),
        store.restaurantMenusForUser ? store.restaurantMenusForUser(user.clerkUserId) : []]);
      // Scans are recorded by stable QR key (tool|destination),
      // so count scans for this user's saved QR keys.
      const keys = savedQrs.filter(q => q.dest).map(q => qrStableKey(q.tool === 'builder' ? 'enquiry' : q.tool, q.dest));
      const scans = store.qrScansForKeys ? await store.qrScansForKeys(keys)
        : await store.qrScansForUser(user.clerkUserId);
      // Real counts from what the owner actually created: QR
      // generators and restaurant menus count as businesses /
      // offers even before normalized rows exist for them.
      const bizNames = new Set([
        ...businesses.map(b => (b.businessName || '').toLowerCase()),
        ...savedQrs.map(q => (q.biz || '').toLowerCase()),
        ...menus.map(m => (m.restaurantName || '').toLowerCase()),
        ...(user.business?.name ? [user.business.name.toLowerCase()] : [])
      ].filter(Boolean));
      const offerCount = offers.length + (savedQrs.some(q => q.tool === 'offer') ? 1 : 0);
      let orderCount = 0;
      if (store.restaurantOrdersForMenu) {
        for (const m of menus) orderCount += (await store.restaurantOrdersForMenu(m.id))
          .filter(o => o.status !== 'cancelled').length;
      }
      return sendJson(res, 200, { ok: true, user: await publicUser(user),
        counts: { businesses: bizNames.size, enquiries: enquiries.length, offers: offerCount,
          bookings: bookings.length, qrScans: scans.length,
          qrs: savedQrs.length, orders: orderCount },
        businesses, enquiries: enquiries.slice(0,50), offers, bookings: bookings.slice(0,50),
        subscriptions }), true;
    }
    // ---- owner analytics + inbox (separate dashboard page) ----
    // Scan analytics is the Pro feature sold in pricing ("QR scan count
    // in dashboard"); Starter still sees QR status + their inbox, with
    // scan numbers locked server-side (never sent, not just hidden).
    if (path === '/api/me/analytics' && method === 'GET') {
      const user = await requireUser(req, res); if (!user) return true;
      const days = [7, 30].includes(Number(url.searchParams.get('days')))
        ? Number(url.searchParams.get('days')) : 30;
      const eff = await effective(user);
      const [savedQrs, enquiries, bookings, menus, pages] = await Promise.all([
        store.savedQrsForUser(user.clerkUserId), store.enquiriesForUser(user.clerkUserId),
        store.bookingsForUser(user.clerkUserId),
        store.restaurantMenusForUser ? store.restaurantMenusForUser(user.clerkUserId) : [],
        store.pagesForUser ? store.pagesForUser(user.clerkUserId) : []]);
      // Leads from enquiry pages this account has claimed, merged with
      // Clerk-linked enquiries and de-duplicated (same phone + time).
      const seen = new Set(enquiries.map(e => e.customerPhone + '|' + e.createdAt));
      const inbox = [...enquiries];
      for (const page of pages) {
        for (const l of await store.leadsForPage(page.slug)) {
          const k = l.phone + '|' + l.createdAt;
          if (seen.has(k)) continue; seen.add(k);
          inbox.push({ id: l.id, pageSlug: l.pageSlug, customerName: l.name,
            customerPhone: l.phone, customerEmail: null, service: l.service,
            company: l.company||null, city: l.city||null, source: l.source||'Enquiry page',
            message: l.message, status: l.status, createdAt: l.createdAt });
        }
      }
      inbox.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      let orders = [];
      if (store.restaurantOrdersForMenu) {
        for (const m of menus) orders.push(...(await store.restaurantOrdersForMenu(m.id))
          .map(o => ({ ...o, restaurantName: m.restaurantName })));
      }
      const qrs = savedQrs.map(q => ({ ...q,
        key: q.dest ? qrStableKey(q.tool === 'builder' ? 'enquiry' : q.tool, q.dest) : null }));
      const keys = qrs.filter(q => q.key).map(q => q.key);
      const scans = eff.isPro && store.qrScansForKeys
        ? await store.qrScansForKeys(keys, 20000) : [];
      const analytics = buildAnalytics({ days, isPro: eff.isPro, qrs,
        scans, enquiries: inbox, bookings, orders });
      if (!eff.isPro) {
        // Starter: keep inbox/QR-status truth, lock every scan number.
        analytics.kpis.scans = null; analytics.kpis.scansDeltaPct = null;
        analytics.kpis.conversionPct = null; analytics.kpis.reviewScans = null;
        analytics.kpis.reviewSharePct = null;
        analytics.funnel[0].count = null; analytics.trend = [];
        analytics.perTool = []; analytics.topQr = null; analytics.peak = null;
        analytics.perQr = analytics.perQr.map(q => ({ ...q, scans: null }));
        analytics.insights = analytics.insights.filter(i => !/scan/i.test(i));
      }
      const recent = [
        ...inbox.slice(0, 30).map(e => ({ kind: 'enquiry', id: e.id,
          name: e.customerName, phone: e.customerPhone,
          detail: [e.service, e.company, e.city, e.message].filter(Boolean).join(' · '),
          company: e.company||null, city: e.city||null, service: e.service||null,
          message: e.message||null, source: e.source||'Enquiry page',
          status: e.status || 'new', createdAt: e.createdAt })),
        ...bookings.slice(0, 30).map(b => ({ kind: 'booking', id: b.id,
          name: b.customerName, phone: b.customerPhone,
          detail: (b.bookingDate || '') + ' ' + (b.bookingTime || ''),
          status: b.bookingStatus, createdAt: b.createdAt })),
        ...orders.filter(o => !o.isDemo).slice(0, 30).map(o => ({ kind: 'order', id: o.id,
          name: o.customerName || ('Order #' + o.orderNumber), phone: o.customerPhone || '',
          detail: (o.restaurantName || '') + ' · ₹' + Number(o.totalAmount || 0).toLocaleString('en-IN'),
          status: o.status, createdAt: o.createdAt }))
      ].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, 30);
      return sendJson(res, 200, { ok: true, plan: eff.isPro ? 'pro' : 'starter',
        isPro: eff.isPro, analytics, inbox: recent,
        waiting: inbox.filter(e => (e.status || 'new') === 'new').length }), true;
    }
    // Claim an enquiry page into this account by proving its owner token,
    // so its leads land in this user's inbox from then on.
    if (path === '/api/me/pages/claim' && method === 'POST') {
      const user = await requireUser(req, res); if (!user) return true;
      const body = await readJson(req);
      const page = typeof body.slug === 'string' ? await store.getPage(body.slug) : null;
      if (!page || !body.ownerToken || !tokenMatches(String(body.ownerToken), page.ownerTokenHash)) {
        fail(res, 401, 'unauthorized'); return true;
      }
      if (page.ownerUserId && page.ownerUserId !== user.clerkUserId) {
        fail(res, 409, 'page_already_claimed'); return true;
      }
      await store.setPageOwner(page.slug, user.clerkUserId);
      await audit(user, 'page.claimed', user.clerkUserId, { slug: page.slug });
      return sendJson(res, 200, { ok: true, slug: page.slug }), true;
    }
    if (path === '/api/me/businesses' && method === 'GET') {
      const user = await requireUser(req, res); if (!user) return true;
      return sendJson(res, 200, { ok: true, businesses: await store.businessesForUser(user.clerkUserId) }), true;
    }
    if (path === '/api/me/businesses' && method === 'POST') {
      const user = await requireUser(req, res); if (!user) return true;
      const body = await readJson(req);
      const businessName = cleanText(body.businessName, 80);
      if (!businessName) { fail(res, 400, 'business_name_required'); return true; }
      const urls = {};
      for (const [k, f] of [['logoUrl','logoUrl'],['website','website'],['instagramUrl','instagramUrl'],['googleReviewUrl','googleReviewUrl']]) {
        urls[k] = httpsUrl(body[f]); if (urls[k] === undefined) { fail(res, 400, f + '_https_only'); return true; }
      }
      const email = body.email ? validateEmail(body.email) : null;
      if (email && !email.ok) { fail(res, 400, email.error); return true; }
      const biz = await store.upsertBusiness({ id: newUuid(), userId: user.clerkUserId, businessName,
        category: cleanText(body.category,40)||null, description: cleanText(body.description,500)||null,
        ...urls, phone: cleanText(body.phone,20)||null, email: email?.email||null,
        address: cleanText(body.address,200)||null, whatsappNumber: cleanText(body.whatsappNumber,20)||null,
        createdAt: nowIso(), updatedAt: nowIso() });
      await audit(user, 'business.created', user.clerkUserId, { entityType:'business', entityId: biz.id });
      return sendJson(res, 201, { ok: true, business: biz }), true;
    }
    const bizMatch = path.match(/^\/api\/me\/businesses\/([0-9a-f-]{36})$/i);
    if (bizMatch && (method === 'PATCH' || method === 'DELETE')) {
      const user = await requireUser(req, res); if (!user) return true;
      const existing = await store.getBusiness(bizMatch[1]);
      if (!existing || existing.userId !== user.clerkUserId) { fail(res, 404, 'business_not_found'); return true; }
      if (method === 'DELETE') { await store.deleteBusiness(existing.id);
        await audit(user, 'business.deleted', user.clerkUserId, { entityType:'business', entityId: existing.id });
        return sendJson(res, 200, { ok: true }), true; }
      const body = await readJson(req);
      const patch = { ...existing, updatedAt: nowIso() };
      if (body.businessName !== undefined) patch.businessName = cleanText(body.businessName,80) || existing.businessName;
      for (const f of ['category','description','phone','address','whatsappNumber'])
        if (body[f] !== undefined) patch[f] = cleanText(body[f], f==='description'?500:200) || null;
      for (const f of ['logoUrl','website','instagramUrl','googleReviewUrl'])
        if (body[f] !== undefined) { const u=httpsUrl(body[f]);
          if (u===undefined) { fail(res,400,f+'_https_only'); return true; } patch[f]=u; }
      const biz = await store.upsertBusiness(patch);
      return sendJson(res, 200, { ok: true, business: biz }), true;
    }
    if (path === '/api/me/enquiries' && method === 'GET') {
      const user = await requireUser(req, res); if (!user) return true;
      return sendJson(res, 200, { ok: true, enquiries: await store.enquiriesForUser(user.clerkUserId) }), true;
    }
    const enqMatch = path.match(/^\/api\/me\/enquiries\/([0-9a-f-]{36})$/i);
    if (enqMatch && method === 'PATCH') {
      const user = await requireUser(req, res); if (!user) return true;
      const body = await readJson(req);
      if (!['new','contacted','resolved'].includes(body.status)) { fail(res,400,'status_invalid'); return true; }
      const mine = (await store.enquiriesForUser(user.clerkUserId)).find(e => e.id === enqMatch[1]);
      if (!mine) { fail(res,404,'enquiry_not_found'); return true; }
      return sendJson(res, 200, { ok: true, enquiry: await store.updateEnquiryStatus(mine.id, body.status) }), true;
    }
    const price = v => v===undefined||v===null ? null :
      (typeof v==='number' && Number.isFinite(v) && v>=0 && v<=10000000 ? v : undefined);
    if (path === '/api/me/offers' && method === 'GET') {
      const user = await requireUser(req, res); if (!user) return true;
      return sendJson(res, 200, { ok: true, offers: await store.offersForUser(user.clerkUserId) }), true;
    }
    if (path === '/api/me/offers' && method === 'POST') {
      const user = await requireUser(req, res); if (!user) return true;
      const body = await readJson(req);
      const title = cleanText(body.title, 80);
      const originalPrice = price(body.originalPrice), discountedPrice = price(body.discountedPrice);
      if (!title || originalPrice===undefined || discountedPrice===undefined) { fail(res,400,'offer_invalid'); return true; }
      let businessId = null;
      if (body.businessId) { const b = await store.getBusiness(body.businessId);
        if (!b || b.userId !== user.clerkUserId) { fail(res,404,'business_not_found'); return true; } businessId = b.id; }
      const slots = Array.isArray(body.availableSlots) ? body.availableSlots.slice(0,50)
        .filter(x => /^\d{2}:\d{2}$/.test(x?.time||'') ) : [];
      const offer = await store.addOffer({ id: newUuid(), userId: user.clerkUserId, businessId, title,
        description: cleanText(body.description,500)||null, originalPrice, discountedPrice,
        imageUrl: httpsUrl(body.imageUrl) ?? null,
        startDate: /^\d{4}-\d{2}-\d{2}$/.test(body.startDate||'') ? body.startDate : null,
        endDate: /^\d{4}-\d{2}-\d{2}$/.test(body.endDate||'') ? body.endDate : null,
        availableSlots: slots, status: 'active', createdAt: nowIso(), updatedAt: nowIso() });
      await audit(user, 'offer.created', user.clerkUserId, { entityType:'offer', entityId: offer.id });
      return sendJson(res, 201, { ok: true, offer }), true;
    }
    const offerMatch = path.match(/^\/api\/me\/offers\/([0-9a-f-]{36})$/i);
    if (offerMatch && (method === 'PATCH' || method === 'DELETE')) {
      const user = await requireUser(req, res); if (!user) return true;
      const existing = await store.getOffer(offerMatch[1]);
      if (!existing || existing.userId !== user.clerkUserId) { fail(res,404,'offer_not_found'); return true; }
      if (method === 'DELETE') { await store.deleteOffer(existing.id); return sendJson(res,200,{ok:true}), true; }
      const body = await readJson(req); const patch = {};
      if (body.title !== undefined) patch.title = cleanText(body.title,80) || existing.title;
      if (body.description !== undefined) patch.description = cleanText(body.description,500) || null;
      if (body.status !== undefined) { if (!['active','paused','expired'].includes(body.status)) { fail(res,400,'status_invalid'); return true; } patch.status = body.status; }
      for (const f of ['originalPrice','discountedPrice']) if (body[f] !== undefined) {
        const v = price(body[f]); if (v===undefined) { fail(res,400,'offer_invalid'); return true; } patch[f]=v; }
      return sendJson(res, 200, { ok: true, offer: await store.updateOffer(existing.id, patch) }), true;
    }
    if (path === '/api/me/bookings' && method === 'GET') {
      const user = await requireUser(req, res); if (!user) return true;
      return sendJson(res, 200, { ok: true, bookings: await store.bookingsForUser(user.clerkUserId) }), true;
    }
    const bookMatch = path.match(/^\/api\/me\/bookings\/([0-9a-f-]{36})$/i);
    if (bookMatch && method === 'PATCH') {
      const user = await requireUser(req, res); if (!user) return true;
      const body = await readJson(req);
      if (!['pending','confirmed','cancelled','completed','no_show'].includes(body.status)) { fail(res,400,'status_invalid'); return true; }
      const mine = (await store.bookingsForUser(user.clerkUserId)).find(b => b.id === bookMatch[1]);
      if (!mine) { fail(res,404,'booking_not_found'); return true; }
      return sendJson(res, 200, { ok: true, booking: await store.updateBookingStatus(mine.id, body.status) }), true;
    }

    // ---- admin ----
    if (path === '/api/admin/overview' && method === 'GET') {
      const actor = await requireAdmin(req, res); if (!actor) return true;
      const users = await store.listUsers();
      const pub = await Promise.all(users.map(publicUser));
      return sendJson(res, 200, { ok: true, stats: {
        total: users.length, active: users.filter(u => u.status === 'active').length,
        pro: pub.filter(u => u.isPro).length,
        free: pub.filter(u => !u.isPro).length,
        suspended: users.filter(u => u.status !== 'active').length,
        admins: users.filter(u => ['admin', 'super_admin'].includes(u.role)).length,
        recent: await Promise.all([...users].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 10).map(publicUser)),
        recentActivity: (await store.listAudit()).slice(0, 20), ...(await store.counts()) } }), true;
    }
    if (path === '/api/admin/analytics' && method === 'GET') {
      const actor = await requireAdmin(req, res); if (!actor) return true;
      const now = Date.now(), day = 24*60*60*1000;
      const all = await store.listAnalyticsEvents(now - 365*day);
      const agg = (evs) => {
        const byType = {}, sessions = new Set(), byTool = {};
        for (const e of evs) { byType[e.type] = (byType[e.type]||0)+1;
          sessions.add(e.sessionHash);
          if (e.tool) byTool[e.tool] = (byTool[e.tool]||0)+1; }
        const visits = byType.page_view||0, signups = byType.signup_completed||0;
        return { visits, uniqueSessions: sessions.size,
          toolClicks: byType.tool_click||0, toolViews: byType.tool_view||0,
          signupClicks: byType.signup_click||0, signups,
          conversionPct: visits ? Math.round(signups/visits*1000)/10 : 0, byTool };
      };
      const byDay = [];
      for (let i = 13; i >= 0; i--) {
        const start = new Date(now - i*day); start.setHours(0,0,0,0);
        const evs = all.filter(e => { const t = Date.parse(e.createdAt);
          return t >= start.getTime() && t < start.getTime()+day; });
        byDay.push({ date: start.toISOString().slice(0,10), ...agg(evs) });
      }
      return sendJson(res, 200, { ok: true, analytics: {
        last7d: agg(all.filter(e => Date.parse(e.createdAt) >= now-7*day)),
        last30d: agg(all.filter(e => Date.parse(e.createdAt) >= now-30*day)),
        byDay, note: 'Consent-gated first-party events only (Accept all). Sessions are hashed; no IP or user agent stored.' } }), true;
    }
    if (path === '/api/admin/users' && method === 'GET') {
      const actor = await requireAdmin(req, res); if (!actor) return true;
      const q = (url.searchParams.get('q') || '').toLowerCase();
      const role = url.searchParams.get('role'), status = url.searchParams.get('status');
      let users = await Promise.all((await store.listUsers()).map(publicUser));
      if (q) users = users.filter(u => [u.name, u.email, u.clerkUserId].join(' ').toLowerCase().includes(q));
      if (role) users = users.filter(u => u.role === role);
      if (status) users = users.filter(u => u.status === status);
      return sendJson(res, 200, { ok: true, users }), true;
    }
    if (path === '/api/admin/audit' && method === 'GET') {
      const actor = await requireAdmin(req, res); if (!actor) return true;
      const q = (url.searchParams.get('q') || '').toLowerCase();
      let entries = await store.listAudit();
      if (q) entries = entries.filter(e => JSON.stringify(e).toLowerCase().includes(q));
      return sendJson(res, 200, { ok: true, entries: entries.slice(0, 500) }), true;
    }
    if (path === '/api/admin/subscriptions' && method === 'GET') {
      const actor = await requireAdmin(req, res); if (!actor) return true;
      return sendJson(res, 200, { ok: true, users: await Promise.all((await store.listUsers()).map(publicUser)) }), true;
    }

    if (path === '/api/admin/reports' && method === 'GET') {
      const actor = await requireAdmin(req, res); if (!actor) return true;
      const status = url.searchParams.get('status') || '';
      if (status && !['open','reviewed','dismissed','actioned'].includes(status)) {
        fail(res, 400, 'status_invalid'); return true; }
      return sendJson(res, 200, { ok: true,
        reports: await store.listQrReports(status || undefined),
        blocks: await store.listQrBlocks() }), true;
    }
    const repMatch = path.match(/^\/api\/admin\/reports\/([^/]+)$/);
    if (repMatch && method === 'PATCH') {
      const actor = await requireAdmin(req, res); if (!actor) return true;
      const body = await readJson(req);
      if (!['open','reviewed','dismissed','actioned'].includes(body.status)) {
        fail(res, 400, 'status_invalid'); return true; }
      const report = await store.getQrReport(decodeURIComponent(repMatch[1]));
      if (!report) { fail(res, 404, 'report_not_found'); return true; }
      const updated = await store.updateQrReport(report.id,
        { status: body.status, reviewedBy: actor.clerkUserId, reviewedAt: nowIso() });
      await audit(actor, 'qr.report_' + body.status, report.key, { reportId: report.id });
      return sendJson(res, 200, { ok: true, report: updated }), true;
    }
    if (path === '/api/admin/qr/blocks' && method === 'GET') {
      const actor = await requireAdmin(req, res); if (!actor) return true;
      return sendJson(res, 200, { ok: true, blocks: await store.listQrBlocks() }), true;
    }
    if ((path === '/api/admin/qr/block' || path === '/api/admin/qr/unblock') && method === 'POST') {
      const actor = await requireAdmin(req, res); if (!actor) return true;
      const body = await readJson(req);
      let key = typeof body.key === 'string' ? body.key : '';
      let tool = typeof body.tool === 'string' ? body.tool : '';
      let ownerId = null;
      if (body.savedQrId) {
        const rec = await store.getSavedQr(String(body.savedQrId));
        if (!rec || !rec.dest) { fail(res, 404, 'qr_not_found'); return true; }
        tool = rec.tool === 'builder' ? 'enquiry' : rec.tool;
        key = qrStableKey(tool, rec.dest); ownerId = rec.userId;
      }
      if (!/^[a-z0-9]{4,32}$/.test(key) || !['whatsapp','review','menu','bio','offer','enquiry'].includes(tool)) {
        fail(res, 400, 'qr_key_invalid'); return true; }
      if (path.endsWith('/unblock')) {
        const removed = await store.removeQrBlock(key);
        await audit(actor, 'qr.unblocked', key, { tool });
        return sendJson(res, 200, { ok: true, key, removed }), true;
      }
      const block = await store.setQrBlock({ key, tool,
        reason: cleanText(body.reason, 200) || 'Disabled by admin after abuse review',
        source: body.reportId ? 'report' : 'admin', ownerId,
        blockedBy: actor.clerkUserId, blockedAt: nowIso() });
      if (body.reportId) {
        const report = await store.getQrReport(String(body.reportId));
        if (report) await store.updateQrReport(report.id,
          { status: 'actioned', reviewedBy: actor.clerkUserId, reviewedAt: nowIso() });
      }
      await audit(actor, 'qr.blocked', key, { tool, reason: block.reason, reportId: body.reportId || null });
      return sendJson(res, 200, { ok: true, block }), true;
    }

    // ---- admin Support inbox (Contact Us messages) ----
    if (path === '/api/admin/support' && method === 'GET') {
      const actor = await requireAdmin(req, res); if (!actor) return true;
      const status = url.searchParams.get('status') || '';
      const emailStatus = url.searchParams.get('emailStatus') || '';
      const category = url.searchParams.get('category') || '';
      const q = (url.searchParams.get('q') || '').slice(0, 200);
      if (status && !SUPPORT_STATUSES.includes(status)) { fail(res, 400, 'status_invalid'); return true; }
      if (emailStatus && !SUPPORT_EMAIL_STATUSES.includes(emailStatus)) { fail(res, 400, 'email_status_invalid'); return true; }
      if (category && !SUPPORT_CATEGORIES.includes(category)) { fail(res, 400, 'category_invalid'); return true; }
      const messages = await store.listSupportMessages({
        status: status || undefined, emailStatus: emailStatus || undefined,
        category: category || undefined, q: q || undefined });
      const all = await store.listSupportMessages();
      return sendJson(res, 200, { ok: true, messages, total: messages.length,
        open: all.filter(m => m.status === 'new' || m.status === 'read').length,
        categories: SUPPORT_CATEGORIES }), true;
    }
    const supportMatch = path.match(/^\/api\/admin\/support\/([^/]+)(\/retry-email)?$/);
    if (supportMatch && (method === 'PATCH' || method === 'POST')) {
      const actor = await requireAdmin(req, res); if (!actor) return true;
      const message = await store.getSupportMessage(decodeURIComponent(supportMatch[1]));
      if (!message) { fail(res, 404, 'support_message_not_found'); return true; }
      if (supportMatch[2] && method === 'POST') {
        // Retry delivery only when the email has not already been sent.
        if (message.emailStatus === 'sent') { fail(res, 409, 'email_already_sent'); return true; }
        if (!supportMailer) { fail(res, 503, 'email_not_configured'); return true; }
        const result = await supportMailer.send(message);
        const updated = await store.updateSupportMessage(message.id, {
          emailStatus: result.status,
          emailProvider: result.provider || null,
          emailError: result.error || null,
          emailAttempts: (message.emailAttempts || 0) + (result.configured ? 1 : 0),
          emailSentAt: result.status === 'sent' ? new Date().toISOString() : message.emailSentAt,
          updatedAt: nowIso() });
        await audit(actor, 'support.email_retry', message.id,
          { emailStatus: result.status, provider: result.provider || null });
        return sendJson(res, 200, { ok: true, message: updated,
          emailStatus: result.status }), true;
      }
      if (!supportMatch[2] && method === 'PATCH') {
        const body = await readJson(req);
        if (!SUPPORT_STATUSES.includes(body.status)) { fail(res, 400, 'status_invalid'); return true; }
        const prev = message.status;
        const updated = await store.updateSupportMessage(message.id,
          { status: body.status, updatedAt: nowIso() });
        await audit(actor, 'support.status_changed', message.id,
          { from: prev, to: body.status });
        return sendJson(res, 200, { ok: true, message: updated }), true;
      }
      fail(res, 404, 'not_found'); return true;
    }

    const m = path.match(/^\/api\/admin\/users\/([^/]+)(\/.*)?$/);
    if (m) {
      const actor = await requireAdmin(req, res); if (!actor) return true;
      const targetId = decodeURIComponent(m[1]), rest = m[2] || '';
      let target = await store.getUser(targetId);
      if (!target && auth.hasSecret && rest === '' && method === 'GET') {
        try {
          const profile = auth.profileFromClerk(await auth.clerkApi('/users/' + encodeURIComponent(targetId)));
          target = await store.upsertUser({ ...profile, role: 'free', status: 'active', paidProUntil: null, business: null, createdAt: profile.clerkCreatedAt || nowIso(), lastLoginAt: profile.lastSignInAt });
        } catch { /* fall through 404 */ }
      }
      if (!target) { fail(res, 404, 'user_not_found'); return true; }
      if (rest === '' && method === 'GET') {
        return sendJson(res, 200, { ok: true, user: await publicUser(target),
          qrs: await store.savedQrsForUser(targetId) }), true;
      }
      if (!canModify(actor, target)) { fail(res, 403, 'cannot_modify_super_admin'); return true; }
      const body = method === 'GET' ? {} : await readJson(req);
      const confirm = () => body.confirm === true;

      if (rest === '/role' && method === 'POST') {
        if (!ROLES.includes(body.role)) { fail(res, 400, 'role_invalid'); return true; }
        if (body.role === 'super_admin' && actor.role !== 'super_admin') { fail(res, 403, 'super_admin_required'); return true; }
        if (target.clerkUserId === actor.clerkUserId && body.role !== 'super_admin') { fail(res, 400, 'cannot_demote_self'); return true; }
        const prev = target.role; target.role = body.role;
        if (body.role === 'super_admin') target.superAdminVia = 'manual';
        else delete target.superAdminVia;
        await store.upsertUser(target);
        await audit(actor, 'user.role_changed', targetId, { from: prev, to: body.role });
        return sendJson(res, 200, { ok: true, user: await publicUser(target) }), true;
      }
      if (rest === '/status' && method === 'POST') {
        if (!['active', 'suspended', 'disabled'].includes(body.status)) { fail(res, 400, 'status_invalid'); return true; }
        if (target.clerkUserId === actor.clerkUserId) { fail(res, 400, 'cannot_suspend_self'); return true; }
        const prev = target.status; target.status = body.status; await store.upsertUser(target);
        // True admin power: suspending/disabling also disables every QR
        // the user saved (scans stop redirecting immediately). Reactivating
        // lifts only the suspension blocks, never manual/report blocks.
        let qrBlocks = 0;
        if (body.status !== 'active')
          qrBlocks = await blockUserQrs(actor, target, 'user_suspended',
            'Account ' + body.status + ' by admin');
        else qrBlocks = await unblockUserQrs(target, 'user_suspended');
        await audit(actor, 'user.status_changed', targetId,
          { from: prev, to: body.status, qrBlocks });
        return sendJson(res, 200, { ok: true, user: await publicUser(target), qrBlocks }), true;
      }
      if ((rest === '/qrs/disable' || rest === '/qrs/enable') && method === 'POST') {
        const n = rest.endsWith('/disable')
          ? await blockUserQrs(actor, target, 'admin',
              cleanText(body.reason, 200) || 'All QRs disabled by admin')
          : await unblockUserQrs(target, null);
        await audit(actor, rest.endsWith('/disable') ? 'user.qrs_disabled' : 'user.qrs_enabled',
          targetId, { count: n });
        return sendJson(res, 200, { ok: true, count: n }), true;
      }
      if (rest === '/grant' && method === 'POST') {
        const feature = body.feature || 'pro';
        if (!FEATURES.includes(feature)) { fail(res, 400, 'feature_invalid'); return true; }
        let expiresAt = null;
        if (body.duration) {
          if (!(body.duration in DURATIONS)) { fail(res, 400, 'duration_invalid'); return true; }
          if (DURATIONS[body.duration]) expiresAt = new Date(Date.now() + DURATIONS[body.duration] * 86400000).toISOString();
        } else if (body.expiresAt) {
          if (Number.isNaN(Date.parse(body.expiresAt))) { fail(res, 400, 'expiry_invalid'); return true; }
          expiresAt = new Date(body.expiresAt).toISOString();
        }
        const grant = await store.addGrant({ id: newId('grt'), userId: targetId, feature,
          source: 'manual', grantedBy: actor.clerkUserId, expiresAt, revokedAt: null, createdAt: nowIso() });
        await audit(actor, 'access.granted', targetId, { feature, expiresAt, grantId: grant.id });
        return sendJson(res, 201, { ok: true, grant, user: await publicUser(target) }), true;
      }
      const revokeMatch = rest.match(/^\/grant\/([^/]+)\/revoke$/);
      if (revokeMatch && method === 'POST') {
        const g = (await store.grantsForUser(targetId)).find(x => x.id === revokeMatch[1]);
        if (!g) { fail(res, 404, 'grant_not_found'); return true; }
        await store.revokeGrant(g.id);
        await audit(actor, 'access.revoked', targetId, { feature: g.feature, grantId: g.id });
        return sendJson(res, 200, { ok: true, user: await publicUser(target) }), true;
      }
      if (rest === '/sessions/revoke' && method === 'POST') {
        if (!confirm()) { fail(res, 400, 'confirmation_required'); return true; }
        try {
          const sessions = await auth.clerkApi('/users/' + encodeURIComponent(targetId) + '/sessions');
          let count = 0;
          for (const s of sessions.data || sessions || []) {
            if (s.status === 'active') { await auth.clerkApi('/sessions/' + s.id + '/revoke', { method: 'POST', body: '{}' }); count++; }
          }
          await audit(actor, 'sessions.revoked', targetId, { count });
          return sendJson(res, 200, { ok: true, revoked: count }), true;
        } catch (e) { fail(res, e.status || 502, e.message); return true; }
      }
      if (rest === '/email' && method === 'POST') {
        if (!confirm()) { fail(res, 400, 'confirmation_required'); return true; }
        const email = validateEmail(body.email);
        if (!email.ok) { fail(res, 400, email.error); return true; }
        if ((await store.listUsers()).some(u => u.clerkUserId !== targetId && u.email?.toLowerCase() === email.email)) {
          fail(res, 409, 'email_in_use'); return true;
        }
        try {
          const created = await auth.clerkApi('/email_addresses', { method: 'POST',
            body: JSON.stringify({ user_id: targetId, email_address: email.email, verified: false, primary: true }) });
          const prev = target.email;
          target.email = email.email; target.emailVerified = false; await store.upsertUser(target);
          await audit(actor, 'user.email_changed', targetId, { from: prev, to: email.email, clerkEmailId: created.id });
          return sendJson(res, 200, { ok: true, user: await publicUser(target),
            note: 'New email added as primary in Clerk; user must verify it.' }), true;
        } catch (e) { fail(res, e.status || 502, e.message); return true; }
      }
      if (rest === '' && method === 'DELETE') {
        if (!confirm()) { fail(res, 400, 'confirmation_required'); return true; }
        if (target.clerkUserId === actor.clerkUserId) { fail(res, 400, 'cannot_delete_self'); return true; }
        if (body.deleteFromClerk) {
          try { await auth.clerkApi('/users/' + encodeURIComponent(targetId), { method: 'DELETE' }); }
          catch (e) { fail(res, e.status || 502, e.message); return true; }
        }
        await audit(actor, 'user.deleted', targetId, { email: target.email, deleteFromClerk: Boolean(body.deleteFromClerk) });
        await store.deleteUser(targetId);
        return sendJson(res, 200, { ok: true }), true;
      }
      fail(res, 404, 'not_found'); return true;
    }
    fail(res, 404, 'not_found'); return true;
  }

  // Clerk webhook (Svix-signed). Idempotent by svix-id via webhook_events.
  // 503 until CLERK_WEBHOOK_SECRET is set in Vercel env — never fake success.
  async function handleClerkWebhook(req, res, raw) {
    const secret = config.clerkWebhookSecret ?? process.env.CLERK_WEBHOOK_SECRET ?? '';
    if (!secret) { fail(res, 503, 'clerk_webhook_not_configured'); return true; }
    const id = req.headers['svix-id'], ts = req.headers['svix-timestamp'], sig = req.headers['svix-signature'];
    if (!id || !ts || !sig) { fail(res, 400, 'webhook_headers_missing'); return true; }
    if (Math.abs(Date.now()/1000 - Number(ts)) > 300) { fail(res, 400, 'webhook_stale'); return true; }
    const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
    const expected = createHmac('sha256', key).update(`${id}.${ts}.${raw.toString('utf8')}`).digest('base64');
    const ok = String(sig).split(' ').some(part => {
      const v = part.split(',')[1] || '';
      const a = Buffer.from(v), b = Buffer.from(expected);
      return a.length === b.length && timingSafeEqual(a, b);
    });
    if (!ok) { fail(res, 400, 'invalid_signature'); return true; }
    let payload; try { payload = JSON.parse(raw.toString('utf8')); }
    catch { fail(res, 400, 'invalid_json'); return true; }
    if (await store.hasWebhookEvent(id)) { sendJson(res, 200, { ok: true, duplicate: true }); return true; }
    const type = payload.type, data = payload.data || {};
    if ((type === 'user.created' || type === 'user.updated') && data.id) {
      const profile = auth.profileFromClerk(data);
      const existing = await store.getUser(data.id);
      await store.upsertUser({ ...(existing || { role:'free', status:'active', paidProUntil:null,
        business:null, createdAt: profile.clerkCreatedAt || nowIso(), lastLoginAt:null }), ...profile });
      await audit({ clerkUserId:'clerk-webhook' }, 'clerk.' + type, data.id, {});
    } else if (type === 'user.deleted' && data.id) {
      await audit({ clerkUserId:'clerk-webhook' }, 'clerk.user.deleted', data.id, {});
      await store.deleteUser(data.id);
    }
    await store.markWebhookEvent(id, 'clerk', type || 'unknown');
    sendJson(res, 200, { ok: true }); return true;
  }
  return { handle, authenticate, requireUser, requireAdmin, effective, publicUser, audit, handleClerkWebhook };
}
