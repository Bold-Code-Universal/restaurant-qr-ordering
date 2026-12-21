// Restaurant table-ordering system: server + database
const express = require('express');
const crypto = require('crypto');
const path = require('path');
const QRCode = require('qrcode');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const EDIT_WINDOW_MS = 3 * 60 * 1000; // customers may edit for 3 minutes
const DB_FILE = process.env.DB_FILE || path.join(__dirname, 'restaurant.db');

// ---------- database ----------
const db = new DatabaseSync(DB_FILE);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tables (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  number INTEGER NOT NULL,
  token TEXT NOT NULL UNIQUE,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS menu_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Others',
  price_paise INTEGER NOT NULL CHECK (price_paise >= 0),
  available INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  table_id INTEGER NOT NULL REFERENCES tables(id),
  status TEXT NOT NULL CHECK (status IN ('placed','confirmed','paid','rejected')),
  at_table INTEGER NOT NULL DEFAULT 0,   -- admin checkbox 1: customer is really at the table
  verified INTEGER NOT NULL DEFAULT 0,   -- admin checkbox 2: customer confirmed the printed list
  placed_at INTEGER NOT NULL,
  edited_at INTEGER,
  confirmed_at INTEGER,
  closed_at INTEGER,
  total_paise INTEGER NOT NULL DEFAULT 0
);
-- only one open order per table at a time (also stops double-submit races)
CREATE UNIQUE INDEX IF NOT EXISTS one_open_order_per_table
  ON orders(table_id) WHERE status IN ('placed','confirmed');
CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  price_paise INTEGER NOT NULL,
  qty INTEGER NOT NULL
);
`);

const getSetting = (k, d = null) => {
  const r = db.prepare('SELECT value FROM settings WHERE key=?').get(k);
  return r ? r.value : d;
};
const setSetting = (k, v) =>
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));

// password hashing (scrypt)
function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')) {
  return salt + ':' + crypto.scryptSync(pw, salt, 32).toString('hex');
}
function checkPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  const a = Buffer.from(hash, 'hex');
  const b = crypto.scryptSync(pw, salt, 32);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// first run: seed settings, 2 tables and a sample menu
if (!getSetting('admin_hash')) {
  const initial = process.env.ADMIN_PASSWORD || 'admin123';
  setSetting('admin_hash', hashPassword(initial));
  setSetting('restaurant_name', 'My Restaurant');
  const newToken = () => crypto.randomBytes(12).toString('base64url');
  db.prepare('INSERT INTO tables(number,token) VALUES(1,?)').run(newToken());
  db.prepare('INSERT INTO tables(number,token) VALUES(2,?)').run(newToken());
  const add = db.prepare('INSERT INTO menu_items(name,category,price_paise) VALUES(?,?,?)');
  [['Paneer Tikka', 'Starters', 22000], ['Veg Spring Rolls', 'Starters', 14000],
   ['Dal Makhani', 'Main Course', 24000], ['Butter Naan', 'Breads', 4500],
   ['Veg Biryani', 'Main Course', 21000], ['Masala Chai', 'Drinks', 3000],
   ['Fresh Lime Soda', 'Drinks', 6000], ['Gulab Jamun', 'Desserts', 8000]]
    .forEach(([n, c, p]) => add.run(n, c, p));
  if (!process.env.ADMIN_PASSWORD) {
    console.log('\n*** First run: admin password is "admin123". Log in and change it under Settings. ***\n');
  }
}

// ---------- helpers ----------
const now = () => Date.now();
const newToken = () => crypto.randomBytes(12).toString('base64url');
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

function orderWithItems(o) {
  if (!o) return null;
  const items = db.prepare('SELECT item_id AS id, name, price_paise, qty FROM order_items WHERE order_id=? ORDER BY id').all(o.id);
  return {
    id: o.id, table_id: o.table_id, status: o.status,
    at_table: !!o.at_table, verified: !!o.verified,
    placed_at: o.placed_at, edited_at: o.edited_at, confirmed_at: o.confirmed_at, closed_at: o.closed_at,
    total_paise: o.total_paise, items,
    can_edit: canEdit(o), edit_deadline: o.placed_at + EDIT_WINDOW_MS,
  };
}
// Editing allowed: within 3 minutes of placing AND before the admin starts verifying.
function canEdit(o) {
  return o.status === 'placed' && !o.at_table && now() - o.placed_at < EDIT_WINDOW_MS;
}
const openOrderForTable = (tableId) =>
  db.prepare("SELECT * FROM orders WHERE table_id=? AND status IN ('placed','confirmed')").get(tableId);

// validate cart from client; prices always come from the database
function buildLines(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) throw new HttpError(400, 'Your cart is empty.');
  if (rawItems.length > 60) throw new HttpError(400, 'Too many different items.');
  const merged = new Map();
  for (const r of rawItems) {
    const id = Number(r.id), qty = Number(r.qty);
    if (!Number.isInteger(id) || !Number.isInteger(qty) || qty < 1 || qty > 20)
      throw new HttpError(400, 'Invalid quantity (1-20 per item).');
    merged.set(id, (merged.get(id) || 0) + qty);
  }
  const lines = [];
  for (const [id, qty] of merged) {
    if (qty > 20) throw new HttpError(400, 'Maximum 20 of one item.');
    const m = db.prepare('SELECT * FROM menu_items WHERE id=? AND active=1').get(id);
    if (!m) throw new HttpError(400, 'An item in your cart is no longer on the menu.');
    if (!m.available) throw new HttpError(409, `Sorry, "${m.name}" is currently unavailable. Please remove it.`);
    lines.push({ id: m.id, name: m.name, price_paise: m.price_paise, qty });
  }
  return lines;
}
function writeLines(orderId, lines) {
  db.prepare('DELETE FROM order_items WHERE order_id=?').run(orderId);
  const ins = db.prepare('INSERT INTO order_items(order_id,item_id,name,price_paise,qty) VALUES(?,?,?,?,?)');
  let total = 0;
  for (const l of lines) { ins.run(orderId, l.id, l.name, l.price_paise, l.qty); total += l.price_paise * l.qty; }
  db.prepare('UPDATE orders SET total_paise=? WHERE id=?').run(total, orderId);
}
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

// ---------- app ----------
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', true);
app.use(express.json({ limit: '50kb' }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
  next();
});
// state-changing requests must be JSON (blocks simple cross-site form posts)
app.use((req, res, next) => {
  if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && req.path.startsWith('/api/') && !req.is('application/json') && Number(req.headers['content-length'] || 0) > 0)
    return res.status(415).json({ error: 'JSON only' });
  next();
});

// --- admin sessions ---
const sessions = new Map(); // sid -> expiry
const SESSION_MS = 12 * 60 * 60 * 1000;
const cookie = (req, name) => (req.headers.cookie || '').split(';').map((s) => s.trim().split('=')).find(([k]) => k === name)?.[1];
function requireAdmin(req, res, next) {
  const sid = cookie(req, 'sid');
  const exp = sid && sessions.get(sid);
  if (!exp || exp < now()) { if (sid) sessions.delete(sid); return res.status(401).json({ error: 'Please log in.' }); }
  next();
}
const attempts = new Map(); // ip -> {n, until}
app.post('/api/admin/login', (req, res) => {
  const ip = req.ip;
  const a = attempts.get(ip) || { n: 0, until: 0 };
  if (a.until > now()) return res.status(429).json({ error: 'Too many attempts. Wait a minute and try again.' });
  const pw = String(req.body?.password || '');
  if (!checkPassword(pw, getSetting('admin_hash'))) {
    a.n += 1; if (a.n >= 5) { a.until = now() + 60000; a.n = 0; }
    attempts.set(ip, a);
    return res.status(401).json({ error: 'Wrong password.' });
  }
  attempts.delete(ip);
  const sid = crypto.randomBytes(24).toString('base64url');
  sessions.set(sid, now() + SESSION_MS);
  const secure = req.protocol === 'https' ? '; Secure' : '';
  res.setHeader('Set-Cookie', `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}${secure}`);
  res.json({ ok: true });
});
app.post('/api/admin/logout', (req, res) => {
  sessions.delete(cookie(req, 'sid'));
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  res.json({ ok: true });
});
app.get('/api/admin/me', requireAdmin, (req, res) => res.json({ ok: true, restaurant: getSetting('restaurant_name') }));

// wrap handlers so thrown HttpErrors become JSON
const h = (fn) => (req, res) => {
  try { fn(req, res); }
  catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error(e); res.status(500).json({ error: 'Something went wrong.' });
  }
};

// ---------- customer API ----------
function tableByToken(token) {
  const t = db.prepare('SELECT * FROM tables WHERE token=? AND active=1').get(String(token));
  if (!t) throw new HttpError(404, 'This QR code is not valid.');
  return t;
}
app.get('/api/t/:token', h((req, res) => {
  const t = tableByToken(req.params.token);
  const menu = db.prepare('SELECT id,name,category,price_paise,available FROM menu_items WHERE active=1 ORDER BY category, name').all()
    .map((m) => ({ ...m, available: !!m.available }));
  res.json({
    restaurant: getSetting('restaurant_name'), table: t.number, menu,
    order: orderWithItems(openOrderForTable(t.id)),
    server_now: now(), edit_window_ms: EDIT_WINDOW_MS,
  });
}));
app.post('/api/t/:token/order', h((req, res) => {
  const t = tableByToken(req.params.token);
  const order = tx(() => {
    if (openOrderForTable(t.id)) throw new HttpError(409, 'This table already has an order.');
    const lines = buildLines(req.body?.items);
    const id = Number(db.prepare("INSERT INTO orders(table_id,status,placed_at) VALUES(?,'placed',?)").run(t.id, now()).lastInsertRowid);
    writeLines(id, lines);
    return db.prepare('SELECT * FROM orders WHERE id=?').get(id);
  });
  res.json({ order: orderWithItems(order), server_now: now() });
}));
app.put('/api/t/:token/order', h((req, res) => {
  const t = tableByToken(req.params.token);
  const order = tx(() => {
    const o = openOrderForTable(t.id);
    if (!o) throw new HttpError(404, 'No order to edit.');
    if (!canEdit(o)) throw new HttpError(403, 'Editing is closed for this order.');
    writeLines(o.id, buildLines(req.body?.items));
    db.prepare('UPDATE orders SET edited_at=? WHERE id=?').run(now(), o.id);
    return db.prepare('SELECT * FROM orders WHERE id=?').get(o.id);
  });
  res.json({ order: orderWithItems(order), server_now: now() });
}));

// ---------- admin API ----------
const admin = express.Router();
admin.use(requireAdmin);

admin.get('/tables', h((req, res) => {
  const tables = db.prepare('SELECT id,number,token FROM tables WHERE active=1 ORDER BY number').all();
  res.json({
    server_now: now(),
    tables: tables.map((t) => ({ id: t.id, number: t.number, order: orderWithItems(openOrderForTable(t.id)) })),
  });
}));
admin.get('/tables/list', h((req, res) => {
  res.json({ tables: db.prepare('SELECT id,number,token FROM tables WHERE active=1 ORDER BY number').all(), base_url: getSetting('base_url', '') });
}));
admin.post('/tables', h((req, res) => {
  const max = db.prepare('SELECT COALESCE(MAX(number),0) AS m FROM tables WHERE active=1').get().m;
  const r = db.prepare('INSERT INTO tables(number,token) VALUES(?,?)').run(max + 1, newToken());
  res.json({ id: Number(r.lastInsertRowid), number: max + 1 });
}));
admin.delete('/tables/:id', h((req, res) => {
  const id = Number(req.params.id);
  if (openOrderForTable(id)) throw new HttpError(409, 'This table has an open order. Clear it first.');
  db.prepare('UPDATE tables SET active=0 WHERE id=?').run(id);
  res.json({ ok: true });
}));
admin.get('/tables/:id/qr.svg', async (req, res) => {
  const t = db.prepare('SELECT * FROM tables WHERE id=? AND active=1').get(Number(req.params.id));
  if (!t) return res.status(404).end();
  const base = (getSetting('base_url', '') || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');
  const svg = await QRCode.toString(`${base}/t/${t.token}`, { type: 'svg', margin: 1, width: 300, errorCorrectionLevel: 'M' });
  res.type('image/svg+xml').send(svg);
});
admin.put('/settings/base-url', h((req, res) => {
  const v = String(req.body?.base_url || '').trim();
  if (v && !/^https?:\/\/[^\s]+$/i.test(v)) throw new HttpError(400, 'Enter a full address like https://myrestaurant.com');
  setSetting('base_url', v.replace(/\/+$/, ''));
  res.json({ ok: true });
}));
admin.put('/settings/name', h((req, res) => {
  const v = String(req.body?.name || '').trim().slice(0, 80);
  if (!v) throw new HttpError(400, 'Name is required.');
  setSetting('restaurant_name', v); res.json({ ok: true });
}));
admin.put('/settings/password', h((req, res) => {
  const { current, next } = req.body || {};
  if (!checkPassword(String(current || ''), getSetting('admin_hash'))) throw new HttpError(403, 'Current password is wrong.');
  if (String(next || '').length < 8) throw new HttpError(400, 'New password must be at least 8 characters.');
  setSetting('admin_hash', hashPassword(String(next)));
  res.json({ ok: true });
}));

// order workflow
function getOrder(id) {
  const o = db.prepare('SELECT * FROM orders WHERE id=?').get(Number(id));
  if (!o) throw new HttpError(404, 'Order not found.');
  return o;
}
admin.post('/orders/:id/at-table', h((req, res) => {
  const o = getOrder(req.params.id);
  if (o.status !== 'placed') throw new HttpError(409, 'Order is already confirmed or closed.');
  const v = req.body?.value ? 1 : 0;
  // un-ticking box 1 also clears box 2
  db.prepare('UPDATE orders SET at_table=?, verified=CASE WHEN ?=0 THEN 0 ELSE verified END WHERE id=?').run(v, v, o.id);
  res.json({ order: orderWithItems(getOrder(o.id)) });
}));
admin.post('/orders/:id/verified', h((req, res) => {
  const o = getOrder(req.params.id);
  if (o.status !== 'placed') throw new HttpError(409, 'Order is already confirmed or closed.');
  if (!o.at_table) throw new HttpError(409, 'Tick "Customer is at the table" first.');
  db.prepare('UPDATE orders SET verified=? WHERE id=?').run(req.body?.value ? 1 : 0, o.id);
  res.json({ order: orderWithItems(getOrder(o.id)) });
}));
admin.post('/orders/:id/confirm', h((req, res) => {
  const o = getOrder(req.params.id);
  if (o.status !== 'placed') throw new HttpError(409, 'Order is already confirmed or closed.');
  if (!o.at_table || !o.verified) throw new HttpError(409, 'Both checkboxes must be ticked before confirming.');
  db.prepare("UPDATE orders SET status='confirmed', confirmed_at=? WHERE id=?").run(now(), o.id);
  res.json({ order: orderWithItems(getOrder(o.id)) });
}));
admin.post('/orders/:id/pay', h((req, res) => {
  const o = getOrder(req.params.id);
  if (o.status !== 'confirmed') throw new HttpError(409, 'Only a confirmed order can be paid and cleared.');
  db.prepare("UPDATE orders SET status='paid', closed_at=? WHERE id=?").run(now(), o.id);
  res.json({ ok: true });
}));
admin.post('/orders/:id/reject', h((req, res) => {
  const o = getOrder(req.params.id);
  if (!['placed', 'confirmed'].includes(o.status)) throw new HttpError(409, 'Order is already closed.');
  db.prepare("UPDATE orders SET status='rejected', closed_at=? WHERE id=?").run(now(), o.id);
  res.json({ ok: true });
}));
admin.get('/orders/history', h((req, res) => {
  const rows = db.prepare(`SELECT o.*, t.number AS table_number FROM orders o JOIN tables t ON t.id=o.table_id
    WHERE o.status IN ('paid','rejected') ORDER BY o.placed_at DESC LIMIT 200`).all();
  res.json({ orders: rows.map((o) => ({ ...orderWithItems(o), table_number: o.table_number })) });
}));

// menu management
const menuRow = (m) => ({ id: m.id, name: m.name, category: m.category, price_paise: m.price_paise, available: !!m.available });
function parseMenuBody(b) {
  const name = String(b?.name || '').trim().slice(0, 80);
  const category = String(b?.category || '').trim().slice(0, 40) || 'Others';
  const price = Math.round(Number(b?.price) * 100);
  if (!name) throw new HttpError(400, 'Item name is required.');
  if (!Number.isFinite(price) || price < 0 || price > 10000000) throw new HttpError(400, 'Enter a valid price.');
  return { name, category, price };
}
admin.get('/menu', h((req, res) => {
  res.json({ items: db.prepare('SELECT * FROM menu_items WHERE active=1 ORDER BY category, name').all().map(menuRow) });
}));
admin.post('/menu', h((req, res) => {
  const m = parseMenuBody(req.body);
  const r = db.prepare('INSERT INTO menu_items(name,category,price_paise) VALUES(?,?,?)').run(m.name, m.category, m.price);
  res.json({ id: Number(r.lastInsertRowid) });
}));
admin.put('/menu/:id', h((req, res) => {
  const m = parseMenuBody(req.body);
  db.prepare('UPDATE menu_items SET name=?, category=?, price_paise=? WHERE id=? AND active=1').run(m.name, m.category, m.price, Number(req.params.id));
  res.json({ ok: true });
}));
admin.patch('/menu/:id/availability', h((req, res) => {
  db.prepare('UPDATE menu_items SET available=? WHERE id=? AND active=1').run(req.body?.available ? 1 : 0, Number(req.params.id));
  res.json({ ok: true });
}));
admin.delete('/menu/:id', h((req, res) => {
  // soft delete so old orders keep their item names/prices
  db.prepare('UPDATE menu_items SET active=0 WHERE id=?').run(Number(req.params.id));
  res.json({ ok: true });
}));

// printable slip: table, date, exact time, items
app.get('/admin/slip/:id', (req, res) => {
  const sid = cookie(req, 'sid');
  if (!sid || (sessions.get(sid) || 0) < now()) return res.status(401).send('Please log in at /admin first.');
  const row = db.prepare('SELECT o.*, t.number AS tn FROM orders o JOIN tables t ON t.id=o.table_id WHERE o.id=?').get(Number(req.params.id));
  if (!row) return res.status(404).send('Not found');
  const o = orderWithItems(row);
  const d = new Date(o.placed_at);
  const date = d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  const time = d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: true });
  const rupees = (p) => '₹' + (p / 100).toFixed(2).replace(/\.00$/, '');
  res.type('html').send(`<!doctype html><meta charset="utf-8"><title>Slip - Table ${row.tn}</title>
<style>body{font:16px/1.4 monospace;max-width:300px;margin:12px auto}h1{font-size:22px;margin:0}hr{border:0;border-top:1px dashed #000}
table{width:100%;border-collapse:collapse}td{padding:2px 0;vertical-align:top}td:last-child{text-align:right}.big{font-size:20px;font-weight:bold}
@media print{button{display:none}}</style>
<h1>${esc(getSetting('restaurant_name'))}</h1><hr>
<div class="big">TABLE ${row.tn}</div>
<div>Date: ${esc(date)}</div><div>Time: ${esc(time)}</div><div>Order #${o.id}${o.edited_at ? ' (edited)' : ''}</div><hr>
<table>${o.items.map((i) => `<tr><td>${i.qty} x ${esc(i.name)}</td><td>${rupees(i.price_paise * i.qty)}</td></tr>`).join('')}</table><hr>
<table><tr><td class="big">TOTAL</td><td class="big">${rupees(o.total_paise)}</td></tr></table><hr>
<div>Verified with customer: ______</div><br>
<button onclick="window.print()">Print</button>
<script>window.onload=()=>window.print()</script>`);
});

app.use('/api/admin', admin);

// ---------- pages ----------
app.get('/t/:token', (req, res) => res.sendFile(path.join(__dirname, 'public', 'customer.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/', (req, res) => res.redirect('/admin'));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

if (require.main === module) {
  app.listen(PORT, () => console.log(`Restaurant app running: http://localhost:${PORT}/admin`));
}
module.exports = app;
