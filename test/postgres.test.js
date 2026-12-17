import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PostgresStore, SCHEMA_SQL } from '../src/postgres-store.js';
import { MemoryStore } from '../src/store.js';

// Fake pg pool: records queries, returns canned rows by table match.
function fakePool() {
  const calls = [];
  return { calls, async query(text, params) {
    calls.push({ text, params });
    if (/CREATE TABLE/.test(text)) return { rows: [], rowCount: 0 };
    if (/INSERT INTO users/.test(text)) return { rows: [{ clerk_user_id: params[0], email: params[1],
      email_verified: params[2], name: params[3], image_url: params[4], auth_methods: JSON.parse(params[5]),
      role: params[6], status: params[7], super_admin_via: params[8], paid_pro_until: params[9],
      business: params[10] ? JSON.parse(params[10]) : null, banned: params[11], locked: params[12],
      clerk_created_at: params[13], last_login_at: params[14], last_sign_in_at: params[15],
      created_at: params[16] }], rowCount: 1 };
    if (/SELECT \* FROM users WHERE/.test(text)) return { rows: [], rowCount: 0 };
    if (/INSERT INTO qr_renewals/.test(text)) return { rows: [], rowCount: 1 };
    if (/SELECT \* FROM qr_renewals/.test(text)) return { rows: [{ qr_key: 'k1', tool: 'whatsapp',
      expires_at: '1893456000', updated_at: new Date('2026-12-17T00:00:00Z') }], rowCount: 1 };
    if (/DELETE FROM saved_qrs/.test(text)) return { rows: [], rowCount: 1 };
    return { rows: [], rowCount: 0 };
  }, async end() {} };
}

test('PostgresStore auto-applies schema once, RLS enabled, parameterized upserts', async () => {
  const pool = fakePool();
  const store = new PostgresStore(null, { pool });
  const user = await store.upsertUser({ clerkUserId: 'user_1', email: 'a@b.com', emailVerified: true,
    name: 'A', authMethods: ['google'], role: 'free', status: 'active',
    createdAt: '2026-12-17T00:00:00.000Z', lastLoginAt: '2026-12-17T00:00:00.000Z' });
  assert.equal(user.clerkUserId, 'user_1');
  assert.equal(user.emailVerified, true);
  await store.getUser('user_1');
  const schemaCalls = pool.calls.filter(c => /CREATE TABLE/.test(c.text));
  assert.equal(schemaCalls.length, 1, 'schema applied exactly once');
  assert.match(SCHEMA_SQL, /ALTER TABLE users ENABLE ROW LEVEL SECURITY/);
  assert.match(SCHEMA_SQL, /CREATE TABLE IF NOT EXISTS saved_qrs/);
  const insert = pool.calls.find(c => /INSERT INTO users/.test(c.text));
  assert.ok(!insert.text.includes('a@b.com'), 'values are parameters, not interpolated');
  assert.equal(insert.params[1], 'a@b.com');
});

test('PostgresStore QR renewal never shortens expiry (GREATEST) and maps bigint', async () => {
  const pool = fakePool();
  const store = new PostgresStore(null, { pool });
  const rec = await store.setQrRenewal({ key: 'k1', tool: 'whatsapp', expiresAt: 1893456000,
    updatedAt: '2026-12-17T00:00:00.000Z' });
  assert.equal(rec.expiresAt, 1893456000);
  assert.match(pool.calls.find(c => /INSERT INTO qr_renewals/.test(c.text)).text, /GREATEST/);
  assert.equal(await store.deleteSavedQr('user_1:whatsapp'), true);
});

test('memory fallback: no DATABASE_URL means MemoryStore semantics unchanged', async () => {
  const store = new MemoryStore();
  await store.upsertUser({ clerkUserId: 'u1', role: 'free', status: 'active' });
  assert.equal((await store.getUser('u1')).clerkUserId, 'u1');
  await store.createPage({ slug: 'cafe-one', plan: 'free', ownerTokenHash: 'h' });
  assert.equal((await store.updatePagePlan('cafe-one', 'pro')).plan, 'pro');
  await store.addLead({ id: 'lead_1', pageSlug: 'cafe-one', status: 'new' });
  assert.equal((await store.updateLeadStatus('lead_1', 'contacted')).status, 'contacted');
});
