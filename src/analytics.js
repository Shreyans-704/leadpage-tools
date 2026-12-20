// Owner analytics: funnel aggregation over real recorded events only.
// Scans come from qr_scans (timestamped on every /q redirect); leads are
// enquiries + bookings + restaurant orders owned by the signed-in user.
// Nothing here invents history: empty input yields zeros/empty states.
export const TOOL_LABELS = { whatsapp: 'WhatsApp', review: 'Google review',
  menu: 'Smart menu', bio: 'Instagram', offer: 'Offer booking',
  enquiry: 'Enquiry page', builder: 'Enquiry page', linkedin: 'LinkedIn card' };

const istDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata',
  year: 'numeric', month: '2-digit', day: '2-digit' });
const istHour = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata',
  hour: '2-digit', hour12: false });
const istWeekday = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata',
  weekday: 'long' });
export const dayKey = ms => istDay.format(new Date(ms));
const pct = (a, b) => b > 0 ? Math.round((a / b) * 1000) / 10 : null;
const deltaPct = (cur, prev) => prev > 0
  ? Math.round(((cur - prev) / prev) * 1000) / 10 : (cur > 0 ? null : 0);

export function buildAnalytics({ days = 30, now = Date.now(), isPro = false,
  qrs = [], scans = [], enquiries = [], bookings = [], orders = [] } = {}) {
  const rangeMs = days * 86400000;
  const from = now - rangeMs, prevFrom = now - 2 * rangeMs;
  const inRange = t => { const ms = Date.parse(t); return ms > from && ms <= now; };
  const inPrev = t => { const ms = Date.parse(t); return ms > prevFrom && ms <= from; };

  const qrStatus = qrs.map(q => {
    const expMs = q.expiry ? Number(q.expiry) * 1000 : 0;
    return { id: q.id, tool: q.tool, label: q.label || TOOL_LABELS[q.tool] || q.tool,
      biz: q.biz || '', key: q.key || null,
      status: expMs && expMs <= now && !isPro ? 'expired' : 'active',
      expiresAt: expMs ? new Date(expMs).toISOString() : null, scans: 0 };
  });
  const byKey = new Map(qrStatus.filter(q => q.key).map(q => [q.key, q]));

  const curScans = scans.filter(s => inRange(s.scannedAt));
  const prevScans = scans.filter(s => inPrev(s.scannedAt));
  for (const s of curScans) { const q = byKey.get(s.qrKey); if (q) q.scans++; }

  // Daily trend (IST calendar days, zero-filled so gaps stay honest).
  const trendMap = new Map();
  for (let i = days - 1; i >= 0; i--) trendMap.set(dayKey(now - i * 86400000), 0);
  for (const s of curScans) {
    const k = dayKey(Date.parse(s.scannedAt));
    if (trendMap.has(k)) trendMap.set(k, trendMap.get(k) + 1);
  }
  const trend = [...trendMap].map(([date, count]) => ({ date, scans: count }));

  const toolMap = new Map();
  for (const s of curScans) {
    const tool = s.tool || byKey.get(s.qrKey)?.tool || 'other';
    toolMap.set(tool, (toolMap.get(tool) || 0) + 1);
  }
  const perTool = [...toolMap].map(([tool, count]) => ({ tool,
    label: TOOL_LABELS[tool] || tool, scans: count,
    sharePct: pct(count, curScans.length) }))
    .sort((a, b) => b.scans - a.scans);

  const hourMap = new Map(), weekdayMap = new Map(), deviceMap = new Map();
  for (const s of curScans) {
    const ms = Date.parse(s.scannedAt);
    const h = Number(istHour.format(new Date(ms))) % 24;
    hourMap.set(h, (hourMap.get(h) || 0) + 1);
    const w = istWeekday.format(new Date(ms));
    weekdayMap.set(w, (weekdayMap.get(w) || 0) + 1);
    if (s.deviceType) deviceMap.set(s.deviceType, (deviceMap.get(s.deviceType) || 0) + 1);
  }
  const peak = m => m.size ? [...m].sort((a, b) => b[1] - a[1])[0] : null;
  const peakHour = peak(hourMap), peakDay = peak(weekdayMap);

  const curEnq = enquiries.filter(e => inRange(e.createdAt));
  const curBook = bookings.filter(b => inRange(b.createdAt) && b.bookingStatus !== 'cancelled');
  const curOrders = orders.filter(o => inRange(o.createdAt) && o.status !== 'cancelled' && !o.isDemo);
  const prevLeads = enquiries.filter(e => inPrev(e.createdAt)).length +
    bookings.filter(b => inPrev(b.createdAt) && b.bookingStatus !== 'cancelled').length +
    orders.filter(o => inPrev(o.createdAt) && o.status !== 'cancelled' && !o.isDemo).length;
  const leads = curEnq.length + curBook.length + curOrders.length;
  const orderValue = curOrders.reduce((sum, o) => sum + (Number(o.totalAmount) || 0), 0);

  // Response backlog: enquiries still 'new', oldest first.
  const waiting = enquiries.filter(e => (e.status || 'new') === 'new')
    .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  const oldestWaitingHours = waiting.length
    ? Math.round(((now - Date.parse(waiting[0].createdAt)) / 3600000) * 10) / 10 : null;

  // Returning customers: same phone seen more than once across leads.
  const phones = new Map();
  for (const p of [...enquiries.map(e => e.customerPhone),
    ...bookings.map(b => b.customerPhone), ...orders.map(o => o.customerPhone)]) {
    if (p) phones.set(p, (phones.get(p) || 0) + 1);
  }
  const returningCustomers = [...phones.values()].filter(n => n > 1).length;

  const rankedQrs = [...qrStatus].sort((a, b) => b.scans - a.scans);
  const reviewScans = toolMap.get('review') || 0;

  const insights = [];
  if (waiting.length) insights.push(waiting.length + ' enquir' +
    (waiting.length === 1 ? 'y' : 'ies') + ' waiting for a reply' +
    (oldestWaitingHours >= 24 ? ' — oldest is ' + Math.floor(oldestWaitingHours / 24) + ' day(s) old.' : '.'));
  const expired = qrStatus.filter(q => q.status === 'expired');
  if (expired.length) insights.push(expired.length + ' QR' + (expired.length === 1 ? ' is' : 's are') +
    ' expired and not taking scans — renew or go Pro so the printed poster keeps working.');
  if (curScans.length && leads === 0) insights.push(curScans.length +
    ' scans but no enquiries, bookings or orders yet — check the offer/message on your best QR.');
  if (rankedQrs.length > 1 && rankedQrs[0].scans > 0) {
    const worst = rankedQrs[rankedQrs.length - 1];
    if (worst.scans === 0 && worst.status === 'active') insights.push(
      (TOOL_LABELS[rankedQrs[0].tool] || rankedQrs[0].label) + ' QR brings the most scans (' +
      rankedQrs[0].scans + '); your ' + (TOOL_LABELS[worst.tool] || worst.label) +
      ' QR got none — try moving it where customers wait or pay.');
  }
  if (peakDay && curScans.length >= 5) insights.push('Most scans land on ' + peakDay[0] +
    (peakHour ? ' around ' + String(peakHour[0]).padStart(2, '0') + ':00' : '') +
    ' — staff your replies then.');

  return {
    rangeDays: days,
    generatedAt: new Date(now).toISOString(),
    kpis: {
      scans: curScans.length, scansDeltaPct: deltaPct(curScans.length, prevScans.length),
      leads, leadsDeltaPct: deltaPct(leads, prevLeads),
      conversionPct: pct(leads, curScans.length),
      enquiries: curEnq.length, bookings: curBook.length, orders: curOrders.length,
      orderValue: Math.round(orderValue * 100) / 100,
      waitingEnquiries: waiting.length, oldestWaitingHours,
      returningCustomers,
      activeQrs: qrStatus.filter(q => q.status === 'active').length,
      expiredQrs: expired.length, totalQrs: qrStatus.length,
      reviewScans, reviewSharePct: pct(reviewScans, curScans.length)
    },
    funnel: [
      { stage: 'Scans', count: curScans.length },
      { stage: 'Enquiries', count: curEnq.length },
      { stage: 'Bookings', count: curBook.length },
      { stage: 'Orders', count: curOrders.length }
    ],
    trend, perTool,
    perQr: rankedQrs.map(({ key, ...q }) => q),
    topQr: rankedQrs[0]?.scans ? (({ key, ...q }) => q)(rankedQrs[0]) : null,
    peak: { weekday: peakDay ? { day: peakDay[0], scans: peakDay[1] } : null,
      hour: peakHour ? { hour: peakHour[0], scans: peakHour[1] } : null,
      devices: [...deviceMap].map(([device, count]) => ({ device, scans: count })) },
    insights: insights.slice(0, 3)
  };
}
