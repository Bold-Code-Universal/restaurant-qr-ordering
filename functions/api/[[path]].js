import { neon } from "@neondatabase/serverless";

const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" }
});
const fail = (message, status = 400) => json({ error: message }, status);
const hash = async (value) => {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(x => x.toString(16).padStart(2, "0")).join("");
};
const randomToken = () => `${crypto.randomUUID()}${crypto.randomUUID()}`;
const cookie = (request, name) => {
  const raw = request.headers.get("cookie") || "";
  const match = raw.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
  return match ? decodeURIComponent(match[1]) : "";
};
const adminOk = (request, env) => {
  const auth = request.headers.get("authorization") || "";
  if (!auth.startsWith("Basic ")) return false;
  try {
    const [u, p] = atob(auth.slice(6)).split(":");
    return u === env.ADMIN_USERNAME && p === env.ADMIN_PASSWORD;
  } catch { return false; }
};
const body = async (request) => {
  try { return await request.json(); } catch { return {}; }
};

export async function onRequest({ request, env }) {
  if (!env.DATABASE_URL || !env.APP_SECRET) return fail("Server is not configured.", 500);
  const sql = neon(env.DATABASE_URL);
  const url = new URL(request.url);
  const path = url.pathname.replace(/^\/api\/?/, "");
  const method = request.method;

  try {
    if (path === "menu" && method === "GET") {
      const rows = await sql`SELECT id, name, description, category, price FROM menu_items WHERE available = TRUE ORDER BY category, name`;
      return json(rows);
    }

    if (path === "claim" && method === "POST") {
      const b = await body(request);
      const tableId = Number(b.tableId);
      if (!Number.isInteger(tableId) || tableId < 1) return fail("Invalid table.");
      const token = randomToken();
      const tokenHash = await hash(token);
      const rows = await sql`
        SELECT id, session_no, is_active FROM dining_tables WHERE id = ${tableId} FOR UPDATE
      `;
      if (!rows.length || !rows[0].is_active) return fail("This table is not active.", 404);
      const table = rows[0];
      const existing = await sql`SELECT * FROM table_sessions WHERE table_id = ${tableId}`;
      if (existing.length && existing[0].active) {
        const s = existing[0];
        if (s.locked_order_id) return fail("Table already in process. Please ask staff for help.", 409);
        if (new Date(s.expires_at).getTime() > Date.now()) return fail("Table already in process on another phone.", 409);
      }
      const sessionNo = Number(table.session_no) + 1;
      await sql`UPDATE dining_tables SET session_no = ${sessionNo} WHERE id = ${tableId}`;
      await sql`
        INSERT INTO table_sessions(table_id, session_no, token_hash, expires_at, active)
        VALUES (${tableId}, ${sessionNo}, ${tokenHash}, NOW() + INTERVAL '5 minutes', TRUE)
        ON CONFLICT (table_id) DO UPDATE SET session_no = EXCLUDED.session_no,
          token_hash = EXCLUDED.token_hash, claimed_at = NOW(), last_activity_at = NOW(),
          expires_at = NOW() + INTERVAL '5 minutes', locked_order_id = NULL, active = TRUE, updated_at = NOW()
      `;
      return new Response(JSON.stringify({ token, sessionNo }), {
        headers: { "content-type": "application/json", "cache-control": "no-store" }
      });
    }

    if (path === "order" && method === "POST") {
      const b = await body(request);
      const tableId = Number(b.tableId);
      const token = String(b.token || "");
      const items = Array.isArray(b.items) ? b.items : [];
      if (!tableId || !token || !items.length) return fail("Add at least one item.");
      const tokenHash = await hash(token);
      const sessions = await sql`SELECT * FROM table_sessions WHERE table_id = ${tableId} AND token_hash = ${tokenHash} AND active = TRUE`;
      if (!sessions.length || new Date(sessions[0].expires_at).getTime() < Date.now()) return fail("Your table session expired. Please scan the QR again.", 409);
      if (sessions[0].locked_order_id) return fail("An order is already placed for this table.", 409);
      const ids = items.map(x => Number(x.id)).filter(Number.isInteger);
      const menu = await sql`SELECT id, name, price FROM menu_items WHERE available = TRUE AND id = ANY(${ids})`;
      if (menu.length !== ids.length) return fail("One or more menu items are unavailable.");
      let total = 0;
      const normalized = menu.map(m => {
        const q = Math.max(1, Math.min(50, Number(items.find(x => Number(x.id) === Number(m.id))?.quantity || 1)));
        total += Number(m.price) * q;
        return { ...m, quantity: q };
      });
      const slip = `R${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2,6).toUpperCase()}`;
      const orderRows = await sql`
        INSERT INTO orders(table_id, session_no, slip_code, edit_token, total_amount, device_id)
        VALUES (${tableId}, ${sessions[0].session_no}, ${slip}, ${token}, ${total}, ${token.slice(0,20)})
        RETURNING id, slip_code, total_amount, created_at
      `;
      const order = orderRows[0];
      for (const item of normalized) {
        await sql`INSERT INTO order_items(order_id, menu_item_id, item_name, unit_price, quantity)
          VALUES (${order.id}, ${item.id}, ${item.name}, ${item.price}, ${item.quantity})`;
      }
      await sql`UPDATE table_sessions SET locked_order_id = ${order.id}, updated_at = NOW() WHERE table_id = ${tableId}`;
      return json({ ...order, items: normalized.map(x => ({ name: x.name, quantity: x.quantity, price: x.price })) }, 201);
    }

    if (path === "admin/login" && method === "POST") {
      return adminOk(request, env) ? json({ ok: true }) : fail("Invalid login.", 401);
    }

    if (path.startsWith("admin/")) {
      if (!adminOk(request, env)) return fail("Admin login required.", 401);
      if (path === "admin/dashboard" && method === "GET") {
        const tables = await sql`
          SELECT t.id, t.name, t.is_active, s.active AS session_active, s.expires_at,
            s.locked_order_id, o.slip_code, o.status, o.total_amount, o.created_at
          FROM dining_tables t LEFT JOIN table_sessions s ON s.table_id = t.id
          LEFT JOIN orders o ON o.id = s.locked_order_id ORDER BY t.id
        `;
        const orders = await sql`
          SELECT o.*, t.name AS table_name FROM orders o JOIN dining_tables t ON t.id=o.table_id
          ORDER BY o.created_at DESC LIMIT 100
        `;
        const menu = await sql`SELECT * FROM menu_items ORDER BY category, name`;
        return json({ tables, orders, menu });
      }
      if (path === "admin/verify" && method === "POST") {
        const b = await body(request);
        await sql`UPDATE orders SET order_verified=TRUE, verified_at=NOW(), confirmed_at=NOW(), status='verified'
          WHERE id=${Number(b.orderId)} AND status='pending'`;
        await sql`INSERT INTO admin_audit(action, order_id) VALUES ('verify_order', ${Number(b.orderId)})`;
        return json({ ok: true });
      }
      if (path === "admin/pay" && method === "POST") {
        const b = await body(request);
        const id = Number(b.orderId);
        const methodName = ["cash","card","upi"].includes(b.method) ? b.method : "cash";
        const orders = await sql`SELECT id, table_id, total_amount FROM orders WHERE id=${id}`;
        if (!orders.length) return fail("Order not found.", 404);
        const o = orders[0];
        await sql`INSERT INTO payments(order_id, table_id, amount, method, received_by)
          VALUES (${id}, ${o.table_id}, ${o.total_amount}, ${methodName}, ${env.ADMIN_USERNAME})`;
        await sql`UPDATE orders SET status='paid', paid_at=NOW(), payment_method=${methodName} WHERE id=${id}`;
        return json({ ok: true });
      }
      if (path === "admin/clear" && method === "POST") {
        const b = await body(request);
        const tableId = Number(b.tableId);
        await sql`UPDATE table_sessions SET active=FALSE, locked_order_id=NULL, updated_at=NOW() WHERE table_id=${tableId}`;
        await sql`UPDATE dining_tables SET cleared_at=NOW() WHERE id=${tableId}`;
        await sql`INSERT INTO admin_audit(action, table_id) VALUES ('clear_table', ${tableId})`;
        return json({ ok: true });
      }
      if (path === "admin/menu" && method === "POST") {
        const b = await body(request);
        const id = Number(b.id || 0);
        if (id) {
          await sql`UPDATE menu_items SET name=${String(b.name)}, description=${String(b.description||"")},
            category=${String(b.category||"General")}, price=${Number(b.price)}, available=${!!b.available} WHERE id=${id}`;
        } else {
          await sql`INSERT INTO menu_items(name, description, category, price, available)
            VALUES (${String(b.name)}, ${String(b.description||"")}, ${String(b.category||"General")}, ${Number(b.price)}, ${!!b.available})`;
        }
        return json({ ok: true });
      }
      if (path === "admin/table" && method === "POST") {
        const b = await body(request);
        const name = String(b.name || "").trim();
        if (!name) return fail("Enter a table name.");
        await sql`INSERT INTO dining_tables(name, is_active) VALUES (${name}, TRUE) ON CONFLICT (name) DO UPDATE SET is_active=TRUE`;
        return json({ ok: true });
      }
    }
    return fail("Not found.", 404);
  } catch (error) {
    return fail("Request failed. Check server logs and database schema.", 500);
  }
}
