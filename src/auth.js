// Server-side Clerk session JWT verification (RS256 via JWKS).
// Never trust frontend claims: signature, issuer, expiry and subject are
// all checked here. Config: CLERK_ISSUER or CLERK_JWKS_URL, CLERK_SECRET_KEY
// (Backend API only, never sent to browsers).
import { createPublicKey, createVerify } from 'node:crypto';

const b64urlJson = s => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

export function createClerkAuth(config = {}) {
  const issuer = (config.issuer ?? process.env.CLERK_ISSUER ?? '').replace(/\/$/, '');
  const jwksUrl = config.jwksUrl ?? process.env.CLERK_JWKS_URL ??
    (issuer ? issuer + '/.well-known/jwks.json' : '');
  const secretKey = config.secretKey ?? process.env.CLERK_SECRET_KEY ?? '';
  const fetchFn = config.fetchFn || fetch;
  let jwksCache = null, jwksAt = 0;

  async function getJwks() {
    if (config.jwks) return config.jwks;
    if (!jwksUrl) throw Object.assign(new Error('clerk_not_configured'), { status: 503 });
    if (jwksCache && Date.now() - jwksAt < 10 * 60 * 1000) return jwksCache;
    const r = await fetchFn(jwksUrl);
    if (!r.ok) throw Object.assign(new Error('clerk_jwks_unavailable'), { status: 503 });
    jwksCache = await r.json(); jwksAt = Date.now();
    return jwksCache;
  }

  async function verifyToken(token) {
    if (config.verifyFn) return config.verifyFn(token); // tests only
    if (!token || typeof token !== 'string' || token.length > 8192) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    let header, payload;
    try { header = b64urlJson(parts[0]); payload = b64urlJson(parts[1]); }
    catch { return null; }
    if (header.alg !== 'RS256' || !header.kid) return null;
    const now = Math.floor(Date.now() / 1000);
    if (!payload.sub || typeof payload.exp !== 'number' || payload.exp <= now) return null;
    if (payload.nbf && payload.nbf > now + 60) return null;
    if (issuer && payload.iss !== issuer) return null;
    const jwks = await getJwks();
    const jwk = (jwks.keys || []).find(k => k.kid === header.kid);
    if (!jwk) return null;
    let key;
    try { key = createPublicKey({ key: jwk, format: 'jwk' }); } catch { return null; }
    const ok = createVerify('RSA-SHA256')
      .update(parts[0] + '.' + parts[1])
      .verify(key, Buffer.from(parts[2], 'base64url'));
    return ok ? payload : null;
  }

  async function clerkApi(path, options = {}) {
    if (!secretKey) throw Object.assign(new Error('clerk_secret_not_configured'), { status: 503 });
    const r = await fetchFn('https://api.clerk.com/v1' + path, {
      ...options,
      headers: { authorization: 'Bearer ' + secretKey, 'content-type': 'application/json', ...(options.headers || {}) }
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data?.errors?.[0]?.message || 'clerk_api_error'), { status: r.status === 404 ? 404 : 502 });
    return data;
  }

  // Normalise a Clerk Backend API user into our profile shape.
  function profileFromClerk(u) {
    const emails = u.email_addresses || [];
    const primary = emails.find(e => e.id === u.primary_email_address_id) || emails[0] || null;
    const methods = [];
    for (const a of u.external_accounts || []) methods.push(a.provider || 'oauth');
    if (emails.length) methods.push('email');
    return {
      clerkUserId: u.id,
      email: primary?.email_address || null,
      emailVerified: primary?.verification?.status === 'verified',
      name: [u.first_name, u.last_name].filter(Boolean).join(' ') || u.username || null,
      imageUrl: u.image_url || null,
      authMethods: [...new Set(methods)],
      clerkCreatedAt: u.created_at ? new Date(u.created_at).toISOString() : null,
      lastSignInAt: u.last_sign_in_at ? new Date(u.last_sign_in_at).toISOString() : null,
      banned: Boolean(u.banned), locked: Boolean(u.locked)
    };
  }

  return { verifyToken, clerkApi, profileFromClerk, configured: Boolean(jwksUrl || config.verifyFn), hasSecret: Boolean(secretKey), issuer };
}
