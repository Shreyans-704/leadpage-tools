// Input validation. Everything here is strict-by-default: reject, never guess.
const RESERVED_SLUGS = new Set([
  'api','admin','app','login','signup','dashboard','pricing','terms','privacy',
  'cookies','contact','about','blog','help','support','www','mail','static',
  'public','assets','health','webhooks','reserve','events','pages','leads',
  'leadpage','leadpage-tools','razorpay','checkout','billing','account','settings'
]);

export function cleanText(value, maxLen) {
  if (typeof value !== 'string') return null;
  // Strip control chars, bidi overrides and zero-width tricks; collapse spaces.
  const cleaned = value
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || cleaned.length > maxLen) return null;
  return cleaned;
}

export function validateSlug(slug) {
  if (typeof slug !== 'string') return { ok: false, error: 'slug_required' };
  const s = slug.trim().toLowerCase();
  if (s.length < 3 || s.length > 40) return { ok: false, error: 'slug_length_3_40' };
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s)) return { ok: false, error: 'slug_chars' };
  if (RESERVED_SLUGS.has(s)) return { ok: false, error: 'slug_reserved' };
  return { ok: true, slug: s };
}

export function slugify(name) {
  const base = String(name || '').toLowerCase()
    .normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return base.length >= 3 ? base : null;
}

// Normalise Devanagari / full-width digits to ASCII.
function asciiDigits(s) {
  return s.replace(/[\u0966-\u096F]/g, d => String(d.charCodeAt(0) - 0x0966))
          .replace(/[\uFF10-\uFF19]/g, d => String(d.charCodeAt(0) - 0xFF10));
}

/**
 * Phone rules (mirrors the landing-page generator):
 * - minus sign anywhere (e.g. -91..., -1) is rejected, never treated as formatting
 * - letters / extensions rejected
 * - 10-digit Indian mobile (starts 6-9) without country code -> +91 assumed
 * - 0-trunk Indian and 00 international prefix accepted
 * - +91 must be followed by a valid Indian mobile; +1 must be valid NANP
 * - other +<country> accepted as E.164-ish (8-15 digits total)
 * Returns { ok, e164 } or { ok:false, error }.
 */
export function validatePhone(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return { ok: false, error: 'phone_required' };
  let s = asciiDigits(String(raw)).trim();
  if (!s) return { ok: false, error: 'phone_required' };
  const compact = s.replace(/[\s()]/g, '');
  if (/^-\d/.test(compact) || compact.includes('+-') || compact.includes('-+')) {
    return { ok: false, error: 'phone_minus_sign' };
  }
  if (/[a-zA-Z]/.test(s)) return { ok: false, error: 'phone_letters' };
  const hasPlus = s.startsWith('+');
  const digits = s.replace(/\D/g, '');
  if (!digits) return { ok: false, error: 'phone_required' };
  if (digits.length < 8 || digits.length > 15) return { ok: false, error: 'phone_length' };

  const indianMobile = d => /^[6-9]\d{9}$/.test(d);

  if (hasPlus) {
    if (digits.startsWith('91')) {
      const rest = digits.slice(2);
      return indianMobile(rest) ? { ok: true, e164: '+91' + rest } : { ok: false, error: 'phone_india_invalid' };
    }
    if (digits.startsWith('1')) {
      const rest = digits.slice(1);
      return /^[2-9]\d{2}[2-9]\d{6}$/.test(rest) ? { ok: true, e164: '+1' + rest } : { ok: false, error: 'phone_us_invalid' };
    }
    return { ok: true, e164: '+' + digits };
  }
  if (digits.startsWith('00')) return validatePhone('+' + digits.slice(2));
  if (digits.length === 11 && digits.startsWith('0')) {
    const rest = digits.slice(1);
    return indianMobile(rest) ? { ok: true, e164: '+91' + rest } : { ok: false, error: 'phone_india_invalid' };
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    const rest = digits.slice(2);
    return indianMobile(rest) ? { ok: true, e164: '+91' + rest } : { ok: false, error: 'phone_india_invalid' };
  }
  if (digits.length === 10) {
    // No country code: only safe to assume India for a valid Indian mobile.
    return indianMobile(digits)
      ? { ok: true, e164: '+91' + digits }
      : { ok: false, error: 'phone_needs_country_code' };
  }
  return { ok: false, error: 'phone_needs_country_code' };
}

export function validateEmail(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'email_required' };
  const s = raw.trim().toLowerCase();
  if (s.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s)) return { ok: false, error: 'email_invalid' };
  return { ok: true, email: s };
}
