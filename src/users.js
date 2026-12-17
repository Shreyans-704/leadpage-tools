// User management, RBAC, entitlements, admin APIs, cloud QR sync.
// Authorization is enforced here on the backend from the verified Clerk
// subject + stored role. Frontend visibility is never trusted.
import { newId } from './store.js';
import { cleanText, validateEmail } from './validate.js';

export const ROLES = ['super_admin', 'admin', 'pro', 'free'];
export const FEATURES = ['pro', 'permanent_qr', 'inbox', 'analytics', 'no_branding',
  'tool_whatsapp', 'tool_review', 'tool_menu', 'tool_bio', 'tool_offer', 'tool_enquiry'];
const QR_TOOLS = new Set(['whatsapp', 'review', 'menu', 'bio', 'offer', 'enquiry', 'builder']);
const DURATIONS = { '30d': 30, '3m': 90, '6m': 180, '1y': 365, lifetime: null };

export function createUserService({ store, auth, config = {}, fail, sendJson, readJson, clientIp, limiter }) {
  const superAdminId = config.superAdminClerkUserId ?? process.env.SUPER_ADMIN_CLERK_USER_ID ?? '';
  const superAdminEmail = (config.superAdminEmail ?? process.env.SUPER_ADMIN_EMAIL ?? '').toLowerCase();

  const nowIso = () => new Date().toISOString();
  const activeGrants = async userId => (await store.grantsForUser(userId)).filter(g =>
    !g.revokedAt && (!g.expiresAt || Date.parse(g.expiresAt) > Date.now()));
  async function effective(user) {
    const grants = await activeGrants(user.clerkUserId);
    const paidActive = user.paidProUntil && Date.parse(user.paidProUntil) > Date.now();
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
    return { ...rest, isPro: e.isPro, paidActive: e.paidActive, manualPro: e.manualPro,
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
    if (/[<>"'\\]/.test(dest) || /^[a-z][a-z0-9+.-]*:/i.test(dest) &&
        !/^https:\/\/(wa\.me|www\.instagram\.com|instagram\.com|g\.page|maps\.app\.goo\.gl)\//.test(dest)) return null;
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
      const saved = [];
      for (const item of items) {
        const v = validateSavedQr(item);
        if (!v) { fail(res, 400, 'qr_invalid'); return true; }
        const id = user.clerkUserId + ':' + v.tool; // one cloud record per tool, claim is idempotent
        const existing = await store.getSavedQr(id);
        saved.push(await store.putSavedQr({ id, userId: user.clerkUserId, ...v,
          createdAt: existing?.createdAt || nowIso(), updatedAt: nowIso() }));
      }
      if (path.endsWith('/claim')) await audit(user, 'guest_qrs.claimed', user.clerkUserId, { count: saved.length });
      return sendJson(res, 200, { ok: true, qrs: saved }), true;
    }
    const qrMatch = path.match(/^\/api\/me\/qrs\/(.+)$/);
    if (qrMatch && method === 'DELETE') {
      const user = await requireUser(req, res); if (!user) return true;
      const rec = await store.getSavedQr(decodeURIComponent(qrMatch[1]));
      if (!rec || rec.userId !== user.clerkUserId) { fail(res, 404, 'qr_not_found'); return true; }
      await store.deleteSavedQr(rec.id);
      return sendJson(res, 200, { ok: true }), true;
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
        recentActivity: (await store.listAudit()).slice(0, 20) } }), true;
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
        await audit(actor, 'user.status_changed', targetId, { from: prev, to: body.status });
        return sendJson(res, 200, { ok: true, user: await publicUser(target) }), true;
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
  return { handle, authenticate, effective, publicUser, audit };
}
