// Smart digital menu + restaurant ordering.
// Owner APIs are Clerk-authenticated and owner-scoped; public customer
// endpoints only ever read a published menu and create orders whose
// prices/totals are recomputed here from stored menu items (frontend
// totals are never trusted). Demo menu/orders are flagged isDemo and
// never mixed with real orders.
import { randomBytes } from 'node:crypto';
import { newUuid, hashToken, tokenMatches } from './store.js';
import { cleanText, validateSlug, slugify, validatePhone, validateEmail } from './validate.js';

export const ORDER_STATUSES = ['new', 'accepted', 'preparing', 'ready', 'served', 'completed', 'cancelled'];
const TRANSITIONS = {
  new: ['accepted', 'preparing', 'cancelled'],
  accepted: ['preparing', 'cancelled'],
  preparing: ['ready', 'cancelled'],
  ready: ['served', 'completed', 'cancelled'],
  served: ['completed'],
  completed: [], cancelled: []
};
export const DEMO_SLUG = 'indian-accent-demo';

// Demo menu supplied by the owner (Indian Accent tasting menus, 4.7 stars,
// 7.9K reviews, Rs 2,000+ for two, Fine Dining). Course prices are DEMO
// sample prices only, labelled as such in the UI; they are not the
// restaurant's actual prices and LeadPage is not affiliated with it.
const DEMO_CATEGORIES = [
  { name: "Chef's Tasting Menu - Vegetarian", items: [
    ['Dahi Vada, Luxardo Cherries, Chironji', '', 449],
    ['Khari Kachori, Gujrati Kadhi, Daikon', '', 399],
    ['Chhole Bhature, Indian Accent', 'Glera, Vino Bianco, Spumante, Prosecco DOC Pitars Extra Dry Millesimato - Friuli, Italy', 549],
    ['Pumpkin Bitterballen, Mustard Coconut, Appalam', 'Sauvignon Blanc, Ujva - South Africa', 499],
    ['Dahi Goat Cheese Kebab, Methi Kishmish Launji, Fresh Figs', 'Pinot Noir, Salentein Portillo - Argentina', 649],
    ['Lotus Root Dumpling, Water Chestnut, Yakhni', 'Sangiovese - Chianti DOCG, Barone Ricasoli - Tuscany, Italy', 599],
    ['Nagpur Orange and Tulsi Sorbet', '', 299],
    ['Apple Eggplant Bhaja, Panch Phoran Orzo, Kasundi Malai', 'Malbec, Salentein Barrel Selection - Argentina', 649],
    ['Beetroot Terrine, Vadai, Vegetable Istoo', 'Viura, Beronia Rioja DOCG - Spain', 599],
    ['Black Dairy Dal, Anar Avocado Raita, Indian Accent Kulcha', '', 549],
    ['Motichoor Ladoo, Custard Apple Cream, Salted Makhana Chikki, Berries', 'Chenin Blanc, Fratelli, Late Harvest - Nashik, India', 449]
  ]},
  { name: "Chef's Tasting Menu - Non Vegetarian", items: [
    ['Dahi Gujiya, Luxardo Cherries, Chironji', '', 449],
    ['Khari Kachori, Gujrati Kadhi, Daikon', '', 399],
    ['Chhole Bhature, Indian Accent', '', 549],
    ['Kanyakumari Crab, Mustard Coconut, Appalam', '', 899],
    ['Spiced Confit Duck, Popcorn Upma', '', 849],
    ['Lamb Dumpling, Aab Gosht', '', 799],
    ['Nagpur Orange and Tulsi Sorbet', '', 299],
    ['Poshto Chicken, Panch Phoran Orzo, Kasundi Malai', '', 749],
    ['Scallops, Seabass, Prawn, Kerala Istoo, Asparagus', '', 999],
    ['Black Dairy Dal, Anar Avocado Raita, Indian Accent Kulcha', '', 549],
    ['Motichoor Ladoo, Custard Apple Cream', '', 449]
  ]}
];

export function createRestaurantService({ store, userService, fail, sendJson, readJson, clientIp, limiter, orderLimiter }) {
  const nowIso = () => new Date().toISOString();
  const httpsUrl = v => {
    if (v === undefined || v === null || v === '') return null;
    try { const u = new URL(String(v));
      return u.protocol === 'https:' && !u.username && !u.password && !u.port ? u.href : undefined;
    } catch { return undefined; }
  };
  const money = v => (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1000000)
    ? Math.round(v * 100) / 100 : undefined;
  const bool = (v, dflt) => v === undefined ? dflt : v === true;
  const intIn = (v, lo, hi, dflt) => v === undefined ? dflt
    : (Number.isInteger(v) && v >= lo && v <= hi ? v : undefined);

  async function ensureDemo() {
    let menu = await store.getRestaurantMenuBySlug(DEMO_SLUG);
    if (menu) return menu;
    const t = nowIso();
    menu = await store.upsertRestaurantMenu({
      id: newUuid(), userId: 'demo', businessId: null, slug: DEMO_SLUG,
      restaurantName: 'Indian Accent', description: 'Fine Dining - demo menu with sample prices. Not affiliated with the restaurant.',
      logoUrl: null, coverImageUrl: null, address: null, phone: null,
      openingHours: 'Demo - open now', currency: 'INR',
      orderTypes: { dineIn: true, pickup: true, delivery: false },
      taxPercent: 5, menuStatus: 'published', isDemo: true,
      rating: 4.7, ratingCount: '7.9K', priceForTwo: '₹2,000+', cuisine: 'Fine Dining',
      createdAt: t, updatedAt: t
    });
    let ci = 0;
    for (const cat of DEMO_CATEGORIES) {
      const c = await store.upsertMenuCategory({ id: newUuid(), menuId: menu.id, name: cat.name,
        description: null, displayOrder: ci++, isActive: true, createdAt: t, updatedAt: t });
      let ii = 0;
      for (const [name, desc, price] of cat.items) {
        await store.upsertMenuItem({ id: newUuid(), menuId: menu.id, categoryId: c.id, name,
          description: desc || null, imageUrl: null, price, discountedPrice: null,
          foodType: cat.name.includes('Non Vegetarian') && !/Dahi|Khari|Chhole|Sorbet|Dal|Ladoo/.test(name) ? 'non-veg' : 'veg',
          isAvailable: true, isBestseller: ii === 2, isRecommended: ii === 0,
          preparationTime: 20, displayOrder: ii++, createdAt: t, updatedAt: t });
      }
    }
    for (const n of ['1', '2', '3']) {
      await store.upsertRestaurantTable({ id: newUuid(), menuId: menu.id, businessId: null,
        tableNumber: n, isActive: true, createdAt: t, updatedAt: t });
    }
    return menu;
  }

  async function fullMenu(menu, { publicOnly = false } = {}) {
    const [categories, items, tables] = await Promise.all([
      store.menuCategoriesForMenu(menu.id), store.menuItemsForMenu(menu.id),
      store.restaurantTablesForMenu(menu.id)]);
    const cats = categories.filter(c => !publicOnly || c.isActive);
    const catIds = new Set(cats.map(c => c.id));
    return {
      menu: publicOnly ? publicMenu(menu) : menu,
      categories: cats,
      items: items.filter(i => catIds.has(i.categoryId)),
      tables: tables.filter(t => t.isActive)
    };
  }
  const publicMenu = m => ({
    id: m.id, slug: m.slug, restaurantName: m.restaurantName, description: m.description,
    logoUrl: m.logoUrl, coverImageUrl: m.coverImageUrl, address: m.address, phone: m.phone,
    openingHours: m.openingHours, currency: m.currency, orderTypes: m.orderTypes,
    taxPercent: m.taxPercent, isDemo: Boolean(m.isDemo), rating: m.rating ?? null,
    ratingCount: m.ratingCount ?? null, priceForTwo: m.priceForTwo ?? null, cuisine: m.cuisine ?? null
  });
  const publicOrder = (o, items) => ({
    id: o.id, orderNumber: o.orderNumber, menuId: o.menuId, tableNumber: o.tableNumber,
    customerName: o.customerName, orderType: o.orderType, status: o.status,
    subtotal: o.subtotal, taxAmount: o.taxAmount, totalAmount: o.totalAmount,
    specialInstructions: o.specialInstructions, isDemo: Boolean(o.isDemo),
    createdAt: o.createdAt, updatedAt: o.updatedAt, items
  });

  function menuFields(body, base = {}) {
    const out = { ...base };
    if (body.restaurantName !== undefined) {
      out.restaurantName = cleanText(body.restaurantName, 80);
      if (!out.restaurantName) return null;
    }
    for (const [f, max] of [['description', 500], ['address', 200], ['phone', 20], ['openingHours', 120], ['cuisine', 60]]) {
      if (body[f] !== undefined) out[f] = cleanText(body[f], max) || null;
    }
    for (const f of ['logoUrl', 'coverImageUrl']) {
      if (body[f] !== undefined) { const u = httpsUrl(body[f]); if (u === undefined) return null; out[f] = u; }
    }
    if (body.currency !== undefined) {
      if (!/^[A-Z]{3}$/.test(body.currency || '')) return null;
      out.currency = body.currency;
    }
    if (body.taxPercent !== undefined) {
      if (typeof body.taxPercent !== 'number' || !(body.taxPercent >= 0 && body.taxPercent <= 40)) return null;
      out.taxPercent = body.taxPercent;
    }
    if (body.orderTypes !== undefined) {
      const ot = body.orderTypes || {};
      out.orderTypes = { dineIn: ot.dineIn !== false, pickup: ot.pickup === true, delivery: ot.delivery === true };
      if (!out.orderTypes.dineIn && !out.orderTypes.pickup && !out.orderTypes.delivery) return null;
    }
    if (body.menuStatus !== undefined) {
      if (!['draft', 'published', 'paused'].includes(body.menuStatus)) return null;
      out.menuStatus = body.menuStatus;
    }
    return out;
  }

  async function ownedMenu(req, res, menuId) {
    const user = await userService.requireUser(req, res);
    if (!user) return {};
    const menu = /^[0-9a-f-]{36}$/i.test(menuId || '') ? await store.getRestaurantMenu(menuId) : null;
    if (!menu || menu.userId !== user.clerkUserId) { fail(res, 404, 'menu_not_found'); return {}; }
    return { user, menu };
  }

  async function placeOrder(req, res, menu, body) {
    if (body.website) return sendJson(res, 202, { ok: true }); // honeypot
    if (!orderLimiter.allow('order:' + clientIp(req) + ':' + menu.slug)) return fail(res, 429, 'rate_limited');
    if (!Array.isArray(body.items) || !body.items.length || body.items.length > 50) return fail(res, 400, 'cart_empty');
    const orderType = body.orderType || 'dine-in';
    const allowed = { 'dine-in': menu.orderTypes?.dineIn, pickup: menu.orderTypes?.pickup, delivery: menu.orderTypes?.delivery };
    if (!(orderType in allowed) || !allowed[orderType]) return fail(res, 400, 'order_type_not_supported');
    const items = await store.menuItemsForMenu(menu.id);
    const byId = new Map(items.map(i => [i.id, i]));
    const lines = []; let subtotal = 0;
    const seen = new Set();
    for (const line of body.items) {
      const item = byId.get(line?.menuItemId);
      if (!item) return fail(res, 400, 'item_not_found');
      if (seen.has(item.id)) return fail(res, 400, 'item_duplicate');
      seen.add(item.id);
      if (!item.isAvailable) return fail(res, 409, 'item_unavailable:' + item.name);
      const qty = line.quantity;
      if (!Number.isInteger(qty) || qty < 1 || qty > 20) return fail(res, 400, 'quantity_invalid');
      const unit = item.discountedPrice != null && item.discountedPrice < item.price
        ? item.discountedPrice : item.price;
      const total = Math.round(unit * qty * 100) / 100;
      subtotal += total;
      lines.push({ id: newUuid(), menuItemId: item.id, itemName: item.name, quantity: qty,
        unitPrice: unit, totalPrice: total,
        specialInstructions: cleanText(line.specialInstructions, 200) || null });
    }
    subtotal = Math.round(subtotal * 100) / 100;
    const taxAmount = Math.round(subtotal * (menu.taxPercent || 0)) / 100;
    let table = null, tableNumber = cleanText(body.tableNumber, 20) || null;
    if (body.tableId) {
      table = (await store.restaurantTablesForMenu(menu.id)).find(t => t.id === body.tableId && t.isActive);
      if (!table) return fail(res, 400, 'table_invalid');
      tableNumber = table.tableNumber;
    }
    if (orderType === 'dine-in' && !tableNumber) return fail(res, 400, 'table_number_required');
    const phone = body.customerPhone ? validatePhone(body.customerPhone) : null;
    if (phone && !phone.ok) return fail(res, 400, phone.error);
    const token = 'lp_ord_' + randomBytes(18).toString('base64url');
    const t = nowIso();
    const order = await store.addRestaurantOrder({
      id: newUuid(), orderNumber: null, menuId: menu.id, businessId: menu.businessId || null,
      userId: menu.userId, tableId: table?.id || null, tableNumber,
      customerName: cleanText(body.customerName, 80) || null,
      customerPhone: phone?.e164 || null, orderType, status: 'new',
      subtotal, taxAmount, totalAmount: Math.round((subtotal + taxAmount) * 100) / 100,
      specialInstructions: cleanText(body.specialInstructions, 500) || null,
      isDemo: Boolean(menu.isDemo), statusTokenHash: hashToken(token),
      createdAt: t, updatedAt: t
    }, lines.map(l => ({ ...l, orderId: undefined })));
    // order items need the order id; store assigned it via the order object
    return sendJson(res, 201, { ok: true, order: publicOrder(order, lines), statusToken: token,
      note: menu.isDemo ? 'DEMO order - no real order was sent to the restaurant.'
        : 'Pay at the counter/restaurant. No online payment was taken.' });
  }

  async function analytics(menu, days) {
    const since = Date.now() - days * 86400000;
    const orders = (await store.restaurantOrdersForMenu(menu.id))
      .filter(o => Date.parse(o.createdAt) >= since && o.status !== 'cancelled');
    const today = new Date().toDateString();
    const items = await store.restaurantOrderItemsForMenu(menu.id);
    const orderIds = new Set(orders.map(o => o.id));
    const pop = new Map();
    for (const i of items) if (orderIds.has(i.orderId))
      pop.set(i.itemName, (pop.get(i.itemName) || 0) + i.quantity);
    return {
      days, totalOrders: orders.length,
      todayOrders: orders.filter(o => new Date(o.createdAt).toDateString() === today).length,
      pendingOrders: orders.filter(o => ['new', 'accepted', 'preparing', 'ready'].includes(o.status)).length,
      completedOrders: orders.filter(o => o.status === 'completed').length,
      totalOrderValue: Math.round(orders.reduce((s, o) => s + o.totalAmount, 0) * 100) / 100,
      popularItems: [...pop.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
        .map(([name, quantity]) => ({ name, quantity }))
    };
  }

  async function handle(req, res, url) {
    const path = url.pathname, method = req.method;
    const isOwner = path.startsWith('/api/me/restaurant');
    if (!isOwner && !path.startsWith('/api/restaurant')) return false;
    if (limiter && !limiter.allow('restapi:' + clientIp(req))) { fail(res, 429, 'rate_limited'); return true; }

    // ---------- public ----------
    if (path === '/api/restaurant/demo' && method === 'GET') {
      const menu = await ensureDemo();
      return sendJson(res, 200, { ok: true, ...(await fullMenu(menu, { publicOnly: true })) }), true;
    }
    if (path === '/api/restaurant/demo/orders' && method === 'GET') {
      const menu = await ensureDemo();
      const orders = await store.restaurantOrdersForMenu(menu.id);
      const withItems = await Promise.all(orders.slice(0, 50).map(async o =>
        publicOrder(o, await store.restaurantOrderItemsFor(o.id))));
      return sendJson(res, 200, { ok: true, demo: true, orders: withItems }), true;
    }
    const demoStatus = path.match(/^\/api\/restaurant\/demo\/orders\/([0-9a-f-]{36})\/status$/i);
    if (demoStatus && method === 'PATCH') {
      const menu = await ensureDemo();
      const order = await store.getRestaurantOrder(demoStatus[1]);
      if (!order || order.menuId !== menu.id || !order.isDemo) { fail(res, 404, 'order_not_found'); return true; }
      const body = await readJson(req);
      if (!TRANSITIONS[order.status]?.includes(body.status)) { fail(res, 400, 'status_transition_invalid'); return true; }
      const updated = await store.updateRestaurantOrderStatus(order.id, body.status);
      return sendJson(res, 200, { ok: true, order: publicOrder(updated, await store.restaurantOrderItemsFor(order.id)) }), true;
    }
    const pubMenu = path.match(/^\/api\/restaurant\/menus\/([a-z0-9-]+)(\/orders)?$/);
    if (pubMenu) {
      const menu = pubMenu[1] === DEMO_SLUG ? await ensureDemo()
        : await store.getRestaurantMenuBySlug(pubMenu[1]);
      if (!menu || menu.menuStatus !== 'published') { fail(res, 404, 'menu_not_found'); return true; }
      if (!pubMenu[2] && method === 'GET') {
        return sendJson(res, 200, { ok: true, ...(await fullMenu(menu, { publicOnly: true })) }), true;
      }
      if (pubMenu[2] && method === 'POST') {
        const body = await readJson(req);
        await placeOrder(req, res, menu, body);
        return true;
      }
      fail(res, 405, 'method_not_allowed'); return true;
    }
    const statusMatch = path.match(/^\/api\/restaurant\/orders\/([0-9a-f-]{36})\/status$/i);
    if (statusMatch && method === 'GET') {
      const order = await store.getRestaurantOrder(statusMatch[1]);
      const token = url.searchParams.get('token') || '';
      if (!order || !tokenMatches(token, order.statusTokenHash)) { fail(res, 404, 'order_not_found'); return true; }
      return sendJson(res, 200, { ok: true,
        order: publicOrder(order, await store.restaurantOrderItemsFor(order.id)) }), true;
    }

    // ---------- owner ----------
    if (path === '/api/me/restaurant' && method === 'GET') {
      const user = await userService.requireUser(req, res); if (!user) return true;
      const menus = await store.restaurantMenusForUser(user.clerkUserId);
      const staff = user.email ? await store.restaurantStaffForEmail(user.email) : [];
      return sendJson(res, 200, { ok: true, menus,
        staffMenus: await Promise.all(staff.map(async s => {
          const m = await store.getRestaurantMenu(s.menuId);
          return m ? { menuId: m.id, restaurantName: m.restaurantName, slug: m.slug, role: s.role } : null;
        })).then(x => x.filter(Boolean)) }), true;
    }
    if (path === '/api/me/restaurant' && method === 'POST') {
      const user = await userService.requireUser(req, res); if (!user) return true;
      const body = await readJson(req);
      const fields = menuFields({ currency: 'INR', taxPercent: 0, menuStatus: 'published', ...body });
      if (!fields || !fields.restaurantName) { fail(res, 400, 'restaurant_invalid'); return true; }
      const slugCheck = validateSlug(body.slug || slugify(fields.restaurantName) || '');
      if (!slugCheck.ok) { fail(res, 400, slugCheck.error); return true; }
      if (slugCheck.slug === DEMO_SLUG || await store.getRestaurantMenuBySlug(slugCheck.slug)) {
        fail(res, 409, 'slug_taken'); return true;
      }
      const t = nowIso();
      const biz = await store.upsertBusiness({ id: newUuid(), userId: user.clerkUserId,
        businessName: fields.restaurantName, category: 'restaurant',
        description: fields.description || null, logoUrl: fields.logoUrl || null,
        phone: fields.phone || null, email: null, address: fields.address || null,
        website: null, instagramUrl: null, whatsappNumber: fields.phone || null,
        googleReviewUrl: null, createdAt: t, updatedAt: t });
      const menu = await store.upsertRestaurantMenu({ id: newUuid(), userId: user.clerkUserId,
        businessId: biz.id, slug: slugCheck.slug, isDemo: false,
        rating: null, ratingCount: null, priceForTwo: null, cuisine: fields.cuisine || null,
        orderTypes: { dineIn: true, pickup: false, delivery: false },
        ...fields, createdAt: t, updatedAt: t });
      await userService.audit(user, 'restaurant.created', user.clerkUserId,
        { entityType: 'restaurant_menu', entityId: menu.id });
      return sendJson(res, 201, { ok: true, ...(await fullMenu(menu)) }), true;
    }

    const m = path.match(/^\/api\/me\/restaurant\/menus\/([0-9a-f-]{36})(\/.*)?$/i);
    if (m) {
      const rest = m[2] || '';
      // staff may read/update orders only
      if (rest === '/orders' || /^\/orders\/[0-9a-f-]{36}\/status$/i.test(rest)) {
        const user = await userService.requireUser(req, res); if (!user) return true;
        const menu = await store.getRestaurantMenu(m[1]);
        const isOwnerUser = menu && menu.userId === user.clerkUserId;
        const isStaff = menu && user.email &&
          (await store.restaurantStaffForEmail(user.email)).some(s => s.menuId === menu.id);
        if (!menu || (!isOwnerUser && !isStaff)) { fail(res, 404, 'menu_not_found'); return true; }
        if (rest === '/orders' && method === 'GET') {
          const orders = await store.restaurantOrdersForMenu(menu.id);
          const withItems = await Promise.all(orders.slice(0, 200).map(async o =>
            ({ ...publicOrder(o, await store.restaurantOrderItemsFor(o.id)),
               customerPhone: o.customerPhone })));
          return sendJson(res, 200, { ok: true, orders: withItems, role: isOwnerUser ? 'owner' : 'staff' }), true;
        }
        if (method === 'PATCH') {
          const orderId = rest.split('/')[2];
          const order = await store.getRestaurantOrder(orderId);
          if (!order || order.menuId !== menu.id) { fail(res, 404, 'order_not_found'); return true; }
          const body = await readJson(req);
          if (!TRANSITIONS[order.status]?.includes(body.status)) { fail(res, 400, 'status_transition_invalid'); return true; }
          const updated = await store.updateRestaurantOrderStatus(order.id, body.status);
          return sendJson(res, 200, { ok: true,
            order: publicOrder(updated, await store.restaurantOrderItemsFor(order.id)) }), true;
        }
        fail(res, 405, 'method_not_allowed'); return true;
      }

      const { user, menu } = await ownedMenu(req, res, m[1]);
      if (!menu) return true;
      const t = nowIso();
      if (rest === '' && method === 'GET') {
        return sendJson(res, 200, { ok: true, ...(await fullMenu(menu)),
          staff: await store.restaurantStaffForMenu(menu.id),
          analytics: await analytics(menu, 30) }), true;
      }
      if (rest === '' && method === 'PATCH') {
        const body = await readJson(req);
        const fields = menuFields(body, menu);
        if (!fields) { fail(res, 400, 'restaurant_invalid'); return true; }
        const updated = await store.upsertRestaurantMenu({ ...fields, id: menu.id,
          userId: menu.userId, slug: menu.slug, isDemo: false, updatedAt: t });
        return sendJson(res, 200, { ok: true, menu: updated }), true;
      }
      if (rest === '/analytics' && method === 'GET') {
        const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get('days') || '30', 10) || 30));
        return sendJson(res, 200, { ok: true, analytics: await analytics(menu, days) }), true;
      }
      // categories
      if (rest === '/categories' && method === 'POST') {
        const body = await readJson(req);
        const name = cleanText(body.name, 60);
        if (!name) { fail(res, 400, 'category_name_required'); return true; }
        const cats = await store.menuCategoriesForMenu(menu.id);
        const cat = await store.upsertMenuCategory({ id: newUuid(), menuId: menu.id, name,
          description: cleanText(body.description, 200) || null,
          displayOrder: intIn(body.displayOrder, 0, 999, cats.length),
          isActive: bool(body.isActive, true), createdAt: t, updatedAt: t });
        if (cat.displayOrder === undefined) { fail(res, 400, 'display_order_invalid'); return true; }
        return sendJson(res, 201, { ok: true, category: cat }), true;
      }
      const catM = rest.match(/^\/categories\/([0-9a-f-]{36})$/i);
      if (catM && (method === 'PATCH' || method === 'DELETE')) {
        const cat = (await store.menuCategoriesForMenu(menu.id)).find(c => c.id === catM[1]);
        if (!cat) { fail(res, 404, 'category_not_found'); return true; }
        if (method === 'DELETE') { await store.deleteMenuCategory(cat.id);
          return sendJson(res, 200, { ok: true }), true; }
        const body = await readJson(req);
        const patch = { ...cat, updatedAt: t };
        if (body.name !== undefined) patch.name = cleanText(body.name, 60) || cat.name;
        if (body.description !== undefined) patch.description = cleanText(body.description, 200) || null;
        if (body.isActive !== undefined) patch.isActive = body.isActive === true;
        if (body.displayOrder !== undefined) {
          patch.displayOrder = intIn(body.displayOrder, 0, 999);
          if (patch.displayOrder === undefined) { fail(res, 400, 'display_order_invalid'); return true; }
        }
        return sendJson(res, 200, { ok: true, category: await store.upsertMenuCategory(patch) }), true;
      }
      // items
      const itemFields = (body, base = {}) => {
        const out = { ...base };
        if (body.name !== undefined) { out.name = cleanText(body.name, 100); if (!out.name) return null; }
        if (body.description !== undefined) out.description = cleanText(body.description, 300) || null;
        if (body.imageUrl !== undefined) { const u = httpsUrl(body.imageUrl);
          if (u === undefined) return null; out.imageUrl = u; }
        if (body.price !== undefined) { out.price = money(body.price); if (out.price === undefined) return null; }
        if (body.discountedPrice !== undefined) {
          out.discountedPrice = body.discountedPrice === null ? null : money(body.discountedPrice);
          if (out.discountedPrice === undefined) return null;
        }
        if (body.foodType !== undefined) {
          if (!['veg', 'non-veg', 'egg'].includes(body.foodType)) return null;
          out.foodType = body.foodType;
        }
        for (const f of ['isAvailable', 'isBestseller', 'isRecommended'])
          if (body[f] !== undefined) out[f] = body[f] === true;
        if (body.preparationTime !== undefined) {
          out.preparationTime = body.preparationTime === null ? null : intIn(body.preparationTime, 1, 240);
          if (out.preparationTime === undefined) return null;
        }
        if (body.displayOrder !== undefined) {
          out.displayOrder = intIn(body.displayOrder, 0, 9999);
          if (out.displayOrder === undefined) return null;
        }
        return out;
      };
      if (rest === '/items' && method === 'POST') {
        const body = await readJson(req);
        const cat = (await store.menuCategoriesForMenu(menu.id)).find(c => c.id === body.categoryId);
        if (!cat) { fail(res, 400, 'category_not_found'); return true; }
        const fields = itemFields({ isAvailable: true, foodType: 'veg', ...body });
        if (!fields || !fields.name || fields.price === undefined) { fail(res, 400, 'item_invalid'); return true; }
        const items = await store.menuItemsForMenu(menu.id);
        const item = await store.upsertMenuItem({ id: newUuid(), menuId: menu.id, categoryId: cat.id,
          description: null, imageUrl: null, discountedPrice: null, isBestseller: false,
          isRecommended: false, preparationTime: null, displayOrder: items.length,
          ...fields, createdAt: t, updatedAt: t });
        return sendJson(res, 201, { ok: true, item }), true;
      }
      const itemM = rest.match(/^\/items\/([0-9a-f-]{36})$/i);
      if (itemM && (method === 'PATCH' || method === 'DELETE')) {
        const item = (await store.menuItemsForMenu(menu.id)).find(i => i.id === itemM[1]);
        if (!item) { fail(res, 404, 'item_not_found'); return true; }
        if (method === 'DELETE') { await store.deleteMenuItem(item.id);
          return sendJson(res, 200, { ok: true }), true; }
        const body = await readJson(req);
        if (body.categoryId !== undefined &&
            !(await store.menuCategoriesForMenu(menu.id)).some(c => c.id === body.categoryId)) {
          fail(res, 400, 'category_not_found'); return true;
        }
        const fields = itemFields(body, item);
        if (!fields) { fail(res, 400, 'item_invalid'); return true; }
        if (body.categoryId !== undefined) fields.categoryId = body.categoryId;
        return sendJson(res, 200, { ok: true,
          item: await store.upsertMenuItem({ ...fields, id: item.id, menuId: menu.id, updatedAt: t }) }), true;
      }
      // tables
      if (rest === '/tables' && method === 'POST') {
        const body = await readJson(req);
        const tableNumber = cleanText(body.tableNumber, 20);
        if (!tableNumber) { fail(res, 400, 'table_number_required'); return true; }
        const existing = await store.restaurantTablesForMenu(menu.id);
        if (existing.some(x => x.tableNumber.toLowerCase() === tableNumber.toLowerCase())) {
          fail(res, 409, 'table_exists'); return true;
        }
        const table = await store.upsertRestaurantTable({ id: newUuid(), menuId: menu.id,
          businessId: menu.businessId, tableNumber, isActive: true, createdAt: t, updatedAt: t });
        return sendJson(res, 201, { ok: true, table,
          menuUrl: '/menu.html?slug=' + menu.slug + '&table=' + table.id }), true;
      }
      const tableM = rest.match(/^\/tables\/([0-9a-f-]{36})$/i);
      if (tableM && (method === 'PATCH' || method === 'DELETE')) {
        const table = (await store.restaurantTablesForMenu(menu.id)).find(x => x.id === tableM[1]);
        if (!table) { fail(res, 404, 'table_not_found'); return true; }
        if (method === 'DELETE') { await store.deleteRestaurantTable(table.id);
          return sendJson(res, 200, { ok: true }), true; }
        const body = await readJson(req);
        const patch = { ...table, updatedAt: t };
        if (body.isActive !== undefined) patch.isActive = body.isActive === true;
        if (body.tableNumber !== undefined) patch.tableNumber = cleanText(body.tableNumber, 20) || table.tableNumber;
        return sendJson(res, 200, { ok: true, table: await store.upsertRestaurantTable(patch) }), true;
      }
      // staff (email-based; staff sign in with Clerk using that email and
      // only ever see orders for this menu)
      if (rest === '/staff' && method === 'POST') {
        const body = await readJson(req);
        const email = validateEmail(body.email);
        if (!email.ok) { fail(res, 400, email.error); return true; }
        if (!['waiter', 'manager'].includes(body.role || 'waiter')) { fail(res, 400, 'role_invalid'); return true; }
        const staff = await store.upsertRestaurantStaff({ id: newUuid(), menuId: menu.id,
          businessId: menu.businessId, userId: null, email: email.email,
          role: body.role || 'waiter', isActive: true, createdAt: t, updatedAt: t });
        return sendJson(res, 201, { ok: true, staff,
          note: 'Ask them to sign in on LeadPage with this email, then open Restaurant orders.' }), true;
      }
      const staffM = rest.match(/^\/staff\/([0-9a-f-]{36})$/i);
      if (staffM && (method === 'PATCH' || method === 'DELETE')) {
        const staff = (await store.restaurantStaffForMenu(menu.id)).find(s => s.id === staffM[1]);
        if (!staff) { fail(res, 404, 'staff_not_found'); return true; }
        if (method === 'DELETE') { await store.deleteRestaurantStaff(staff.id);
          return sendJson(res, 200, { ok: true }), true; }
        const body = await readJson(req);
        const patch = { ...staff, updatedAt: t };
        if (body.isActive !== undefined) patch.isActive = body.isActive === true;
        if (body.role !== undefined) {
          if (!['waiter', 'manager'].includes(body.role)) { fail(res, 400, 'role_invalid'); return true; }
          patch.role = body.role;
        }
        return sendJson(res, 200, { ok: true, staff: await store.upsertRestaurantStaff(patch) }), true;
      }
      fail(res, 404, 'not_found'); return true;
    }
    fail(res, 404, 'not_found'); return true;
  }
  return { handle, ensureDemo };
}
