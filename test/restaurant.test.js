import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/app.js';

async function start() {
  const { server, store } = createApp({
    clerk: { verifyFn: async token => {
      const map = {
        'tok-owner': { sub: 'user_owner', email: 'owner@cafe.example' },
        'tok-other': { sub: 'user_other', email: 'other@cafe.example' },
        'tok-waiter': { sub: 'user_waiter', email: 'waiter@cafe.example' }
      };
      return map[token] || null;
    } }
  });
  await new Promise(r => server.listen(0, r));
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (path, token, opts = {}) => {
    const r = await fetch(base + path, { ...opts, headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: 'Bearer ' + token } : {}) } });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  return { server, store, call };
}
const post = body => ({ method: 'POST', body: JSON.stringify(body) });
const patch = body => ({ method: 'PATCH', body: JSON.stringify(body) });

test('restaurant: owner creates menu, customer orders, server prices, status flow', async () => {
  const { server, call } = await start();
  try {
    await call('/api/me', 'tok-owner');
    let r = await call('/api/me/restaurant', 'tok-owner', post({
      restaurantName: 'Test Cafe', taxPercent: 5,
      orderTypes: { dineIn: true, pickup: true } }));
    assert.equal(r.status, 201);
    const menu = r.body.menu;
    assert.equal(menu.slug, 'test-cafe');
    r = await call(`/api/me/restaurant/menus/${menu.id}/categories`, 'tok-owner', post({ name: 'Mains' }));
    const cat = r.body.category;
    r = await call(`/api/me/restaurant/menus/${menu.id}/items`, 'tok-owner', post({
      categoryId: cat.id, name: 'Butter Chicken', price: 349, foodType: 'non-veg', isBestseller: true }));
    const bc = r.body.item;
    r = await call(`/api/me/restaurant/menus/${menu.id}/items`, 'tok-owner', post({
      categoryId: cat.id, name: 'Garlic Naan', price: 69, discountedPrice: 59 }));
    const naan = r.body.item;
    r = await call(`/api/me/restaurant/menus/${menu.id}/tables`, 'tok-owner', post({ tableNumber: '4' }));
    const table = r.body.table;

    // public menu loads, no owner data
    r = await call('/api/restaurant/menus/test-cafe', null);
    assert.equal(r.status, 200);
    assert.equal(r.body.items.length, 2);
    assert.equal(r.body.menu.userId, undefined);

    // order: frontend totals ignored, discounted price used, tax server-side
    r = await call('/api/restaurant/menus/test-cafe/orders', null, post({
      tableId: table.id, customerName: 'Asha', orderType: 'dine-in', totalAmount: 1,
      items: [{ menuItemId: bc.id, quantity: 2 }, { menuItemId: naan.id, quantity: 3 }] }));
    assert.equal(r.status, 201);
    assert.equal(r.body.order.subtotal, 349 * 2 + 59 * 3);
    assert.equal(r.body.order.taxAmount, Math.round((349 * 2 + 59 * 3) * 5) / 100);
    assert.equal(r.body.order.tableNumber, '4');
    assert.ok(r.body.order.orderNumber >= 1042);
    const orderId = r.body.order.id, token = r.body.statusToken;

    // customer status needs token
    r = await call(`/api/restaurant/orders/${orderId}/status`, null);
    assert.equal(r.status, 404);
    r = await call(`/api/restaurant/orders/${orderId}/status?token=${token}`, null);
    assert.equal(r.body.order.status, 'new');

    // other user cannot see orders; owner can, transitions enforced
    r = await call(`/api/me/restaurant/menus/${menu.id}/orders`, 'tok-other');
    assert.equal(r.status, 404);
    r = await call(`/api/me/restaurant/menus/${menu.id}/orders/${orderId}/status`, 'tok-owner', patch({ status: 'ready' }));
    assert.equal(r.status, 400);
    for (const s of ['accepted', 'preparing', 'ready', 'served', 'completed']) {
      r = await call(`/api/me/restaurant/menus/${menu.id}/orders/${orderId}/status`, 'tok-owner', patch({ status: s }));
      assert.equal(r.body.order.status, s);
    }
    r = await call(`/api/restaurant/orders/${orderId}/status?token=${token}`, null);
    assert.equal(r.body.order.status, 'completed');

    // analytics from real orders
    r = await call(`/api/me/restaurant/menus/${menu.id}/analytics`, 'tok-owner');
    assert.equal(r.body.analytics.totalOrders, 1);
    assert.equal(r.body.analytics.completedOrders, 1);
    assert.equal(r.body.analytics.popularItems[0].name, 'Garlic Naan');
  } finally { server.close(); }
});

test('restaurant: validation, unavailable, staff scope', async () => {
  const { server, call } = await start();
  try {
    await call('/api/me', 'tok-owner'); await call('/api/me', 'tok-waiter');
    let r = await call('/api/me/restaurant', null, post({ restaurantName: 'X Cafe' }));
    assert.equal(r.status, 401);
    r = await call('/api/me/restaurant', 'tok-owner', post({ restaurantName: 'Staff Cafe' }));
    const menu = r.body.menu;
    r = await call(`/api/me/restaurant/menus/${menu.id}/categories`, 'tok-owner', post({ name: 'Mains' }));
    const cat = r.body.category;
    r = await call(`/api/me/restaurant/menus/${menu.id}/items`, 'tok-owner', post({
      categoryId: cat.id, name: 'Sold Out Soup', price: 199, isAvailable: false }));
    const soup = r.body.item;
    r = await call('/api/restaurant/menus/staff-cafe/orders', null, post({
      tableNumber: '1', items: [{ menuItemId: soup.id, quantity: 1 }] }));
    assert.equal(r.status, 409);
    r = await call('/api/restaurant/menus/staff-cafe/orders', null, post({
      tableNumber: '1', items: [{ menuItemId: soup.id, quantity: -1 }] }));
    assert.equal(r.status, 409); // unavailable checked before qty for this item
    r = await call(`/api/me/restaurant/menus/${menu.id}/items`, 'tok-owner', post({
      categoryId: cat.id, name: 'Bad Price', price: -5 }));
    assert.equal(r.status, 400);
    // staff: orders only, no menu edit
    r = await call(`/api/me/restaurant/menus/${menu.id}/staff`, 'tok-owner',
      post({ email: 'waiter@cafe.example', role: 'waiter' }));
    assert.equal(r.status, 201);
    r = await call(`/api/me/restaurant/menus/${menu.id}/orders`, 'tok-waiter');
    assert.equal(r.status, 200); assert.equal(r.body.role, 'staff');
    r = await call(`/api/me/restaurant/menus/${menu.id}`, 'tok-waiter', patch({ restaurantName: 'Hacked' }));
    assert.equal(r.status, 404);
    r = await call('/api/me/restaurant', 'tok-waiter');
    assert.equal(r.body.staffMenus.length, 1);
  } finally { server.close(); }
});

test('demo: Indian Accent seeded, demo order isolated and labelled', async () => {
  const { server, call } = await start();
  try {
    let r = await call('/api/restaurant/demo', null);
    assert.equal(r.status, 200);
    assert.equal(r.body.menu.restaurantName, 'Indian Accent');
    assert.equal(r.body.menu.isDemo, true);
    assert.equal(r.body.menu.rating, 4.7);
    assert.equal(r.body.categories.length, 2);
    assert.ok(r.body.items.some(i => i.name.includes('Kanyakumari Crab')));
    assert.ok(r.body.items.some(i => i.name.includes('Dahi Vada')));
    const item = r.body.items[0];
    r = await call('/api/restaurant/menus/indian-accent-demo/orders', null, post({
      tableNumber: '2', customerName: 'Demo Guest',
      items: [{ menuItemId: item.id, quantity: 1 }] }));
    assert.equal(r.status, 201);
    assert.equal(r.body.order.isDemo, true);
    assert.match(r.body.note, /DEMO/);
    const oid = r.body.order.id;
    r = await call('/api/restaurant/demo/orders', null);
    assert.equal(r.body.orders.length, 1);
    for (const s of ['accepted', 'preparing', 'ready', 'served']) {
      r = await call(`/api/restaurant/demo/orders/${oid}/status`, null, patch({ status: s }));
      assert.equal(r.body.order.status, s);
    }
    // demo slug cannot be claimed by a real owner
    await call('/api/me', 'tok-owner');
    r = await call('/api/me/restaurant', 'tok-owner', post({
      restaurantName: 'Indian Accent Demo', slug: 'indian-accent-demo' }));
    assert.equal(r.status, 409);
  } finally { server.close(); }
});

test('postgres schema: restaurant tables, RLS, order sequence', async () => {
  const { SCHEMA_SQL } = await import('../src/postgres-store.js');
  for (const t of ['restaurant_menus','menu_categories','menu_items','restaurant_tables',
    'restaurant_orders','restaurant_order_items','restaurant_staff']) {
    assert.match(SCHEMA_SQL, new RegExp('CREATE TABLE IF NOT EXISTS ' + t));
    assert.match(SCHEMA_SQL, new RegExp('ALTER TABLE ' + t + ' ENABLE ROW LEVEL SECURITY'));
  }
  assert.match(SCHEMA_SQL, /restaurant_order_number_seq/);
});
