import { neon } from '@neondatabase/serverless';

const json = (data, status=200, headers={}) => new Response(JSON.stringify(data), {status, headers:{'content-type':'application/json; charset=utf-8','cache-control':'no-store',...headers}});
const now = () => Date.now();
const enc = new TextEncoder();
const b64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/=/g,'').replace(/\+/g,'-').replace(/\//g,'_');
const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g,'+').replace(/_/g,'/')+'='.repeat((4-s.length%4)%4)),c=>c.charCodeAt(0));
async function sign(payload, secret){const h=b64(enc.encode(JSON.stringify({alg:'HS256',typ:'JWT'})));const p=b64(enc.encode(JSON.stringify(payload)));const key=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign']);const sig=b64(await crypto.subtle.sign('HMAC',key,enc.encode(`${h}.${p}`)));return `${h}.${p}.${sig}`;}
async function verify(token,secret){try{const [h,p,s]=token.split('.');const key=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['verify']);if(!await crypto.subtle.verify('HMAC',key,unb64(s),enc.encode(`${h}.${p}`)))return null;const v=JSON.parse(new TextDecoder().decode(unb64(p)));return v.exp>Date.now()?v:null;}catch{return null;}}
async function hash(s){return b64(await crypto.subtle.digest('SHA-256',enc.encode(s)));}
const cookie=(name,value,maxAge)=>`${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
function body(req){return req.json().catch(()=>({}));}
function routeParts(path){return path.replace(/^\/api\/?/,'').split('/').filter(Boolean);}
async function getAuth(req,env){const raw=(req.headers.get('cookie')||'').split(';').map(x=>x.trim()).find(x=>x.startsWith('admin_session='))?.slice(14);return raw?verify(raw,env.APP_SECRET):null;}
async function getCustomer(token,env,sql){const c=await verify(token,env.APP_SECRET);if(!c||c.kind!=='table')return null;const rows=await sql`SELECT table_id,session_no,token_hash,active,expires_at,locked_order_id FROM table_sessions WHERE table_id=${c.table_id}`;if(!rows.length||!rows[0].active||rows[0].session_no!==c.session_no||rows[0].token_hash!==await hash(token))return null;const s=rows[0];if(s.expires_at&&Number(s.expires_at)<now()&&!s.locked_order_id)return null;return c;}
function requireEnv(env){if(!env.DATABASE_URL||!env.APP_SECRET)throw new Error('Missing DATABASE_URL or APP_SECRET Cloudflare secret.');return neon(env.DATABASE_URL);}
async function audit(sql,action,tableId=null,orderId=null,detail={}){await sql`INSERT INTO admin_audit(action,table_id,order_id,detail,created_at) VALUES(${action},${tableId},${orderId},${JSON.stringify(detail)},${now()})`;}

export async function onRequest({request,env}){
 try{
  const sql=requireEnv(env);const u=new URL(request.url);const p=routeParts(u.pathname);const method=request.method;
  // Admin authentication
  if(p[0]==='admin'&&p[1]==='login'&&method==='POST'){
   const b=await body(request);if(!env.ADMIN_USERNAME||!env.ADMIN_PASSWORD) return json({error:'Set ADMIN_USERNAME and ADMIN_PASSWORD in Cloudflare environment variables.'},503);
   if(String(b.username||'')!==env.ADMIN_USERNAME||String(b.password||'')!==env.ADMIN_PASSWORD)return json({error:'Invalid username or password.'},401);
   const token=await sign({kind:'admin',sub:env.ADMIN_USERNAME,exp:now()+12*60*60*1000},env.APP_SECRET);return json({ok:true,username:env.ADMIN_USERNAME},200,{'set-cookie':cookie('admin_session',token,43200)});
  }
  if(p[0]==='admin'&&p[1]==='logout'&&method==='POST')return json({ok:true},200,{'set-cookie':cookie('admin_session','',0)});
  if(p[0]==='admin'&&p[1]==='me'&&method==='GET'){const a=await getAuth(request,env);return a?json({ok:true,username:a.sub}):json({error:'Unauthorized'},401);}
  const admin=await getAuth(request,env);
  const isAdmin=p[0]==='admin'&&p[1]!=='login'&&p[1]!=='logout'&&p[1]!=='me';
  if(isAdmin&&!admin)return json({error:'Admin login required.'},401);

  if(p[0]==='public'&&p[1]==='menu'&&method==='GET'){
   const items=await sql`SELECT id,name,category,price::float AS price,available,sort FROM menu_items WHERE available=true ORDER BY sort,id`;
   return json({items});
  }
  if(p[0]==='table'&&p[1]&&p[2]==='claim'&&method==='POST'){
   const id=Number(p[1]);if(!Number.isInteger(id)||id<1)return json({error:'Invalid table.'},400);
   const t=await sql`SELECT id,name,session_no,is_active FROM dining_tables WHERE id=${id}`;if(!t.length||!t[0].is_active)return json({error:'This table is not available.'},404);
   const token=await sign({kind:'table',table_id:id,session_no:t[0].session_no,jti:crypto.randomUUID(),exp:now()+24*60*60*1000},env.APP_SECRET);const tokenHash=await hash(token);const expiry=now()+5*60*1000;
   const claim=await sql`INSERT INTO table_sessions(table_id,session_no,token_hash,claimed_at,last_activity_at,expires_at,active,updated_at) VALUES(${id},${t[0].session_no},${tokenHash},${now()},${now()},${expiry},true,${now()}) ON CONFLICT(table_id) DO UPDATE SET session_no=EXCLUDED.session_no,token_hash=EXCLUDED.token_hash,claimed_at=EXCLUDED.claimed_at,last_activity_at=EXCLUDED.last_activity_at,expires_at=EXCLUDED.expires_at,locked_order_id=NULL,active=true,updated_at=EXCLUDED.updated_at WHERE table_sessions.active=false OR (table_sessions.expires_at IS NOT NULL AND table_sessions.expires_at<${now()} AND table_sessions.locked_order_id IS NULL) RETURNING table_id`;
   if(!claim.length)return json({error:'Table already in process. Please contact restaurant staff.'},409);
   return json({token,table:t[0].name,sessionNo:t[0].session_no});
  }
  if(p[0]==='table'&&p[1]&&p[2]==='state'&&method==='GET'){
   const token=u.searchParams.get('token')||'';const c=await getCustomer(token,env,sql);if(!c)return json({error:'Session expired or revoked. Please scan the table QR again.'},401);
   const orders=await sql`SELECT o.id,o.slip_code,o.status,o.created_at,o.total_amount::float AS total_amount,o.guest_at_table,o.order_verified,COALESCE(json_agg(json_build_object('name',oi.name,'price',oi.price,'qty',oi.qty)) FILTER(WHERE oi.id IS NOT NULL),'[]') AS items FROM orders o LEFT JOIN order_items oi ON oi.order_id=o.id WHERE o.table_id=${c.table_id} AND o.session_no=${c.session_no} AND o.status<>'cancelled' GROUP BY o.id ORDER BY o.created_at DESC LIMIT 1`;
   await sql`UPDATE table_sessions SET last_activity_at=${now()},updated_at=${now()} WHERE table_id=${c.table_id}`;return json({order:orders[0]||null});
  }
  if(p[0]==='table'&&p[1]&&p[2]==='orders'&&method==='POST'){
   const b=await body(request);const c=await getCustomer(b.token,env,sql);if(!c)return json({error:'Your table session is no longer active.'},401);
   const items=Array.isArray(b.items)?b.items:[];if(!items.length||items.length>40)return json({error:'Add at least one menu item.'},400);
   const ids=[...new Set(items.map(x=>Number(x.id)).filter(Number.isInteger))];const menu=await sql`SELECT id,name,price,available FROM menu_items WHERE id=ANY(${ids})`;
   if(menu.length!==ids.length||menu.some(x=>!x.available))return json({error:'One or more items are unavailable. Refresh the menu.'},409);
   const normalized=items.map(x=>{const m=menu.find(y=>y.id===Number(x.id));const qty=Math.max(1,Math.min(30,Math.floor(Number(x.qty)||1)));return {id:m.id,name:m.name,price:Number(m.price),qty};});const total=normalized.reduce((s,x)=>s+x.price*x.qty,0);
   const active=await sql`SELECT id,status FROM orders WHERE table_id=${c.table_id} AND session_no=${c.session_no} AND status<>'cancelled' ORDER BY created_at DESC LIMIT 1`;
   if(active.length)return json({error:'An order already exists for this table. Use the existing order page.'},409);
   const slip=`ORD-${new Date().toISOString().replace(/[-:TZ.]/g,'').slice(0,14)}-${crypto.randomUUID().slice(0,5).toUpperCase()}`;
   const created=await sql`INSERT INTO orders(table_id,session_no,slip_code,status,created_at,device_id,edit_token,total_amount) VALUES(${c.table_id},${c.session_no},${slip},'pending',${now()},${c.jti},${c.jti},${total}) RETURNING id,slip_code,status,created_at,total_amount`;
   const order=created[0];for(const item of normalized)await sql`INSERT INTO order_items(order_id,menu_item_id,name,price,qty) VALUES(${order.id},${item.id},${item.name},${item.price},${item.qty})`;
   await sql`UPDATE table_sessions SET locked_order_id=${order.id},expires_at=NULL,last_activity_at=${now()},updated_at=${now()} WHERE table_id=${c.table_id}`;
   return json({order:{...order,total_amount:Number(order.total_amount),items:normalized},editUntil:order.created_at+180000},201);
  }
  if(p[0]==='table'&&p[1]&&p[2]==='orders'&&p[3]&&method==='PATCH'){
   const b=await body(request);const c=await getCustomer(b.token,env,sql);if(!c)return json({error:'Session expired or revoked.'},401);const oid=Number(p[3]);
   const orders=await sql`SELECT id,created_at,status,order_verified FROM orders WHERE id=${oid} AND table_id=${c.table_id} AND session_no=${c.session_no}`;if(!orders.length)return json({error:'Order not found.'},404);const o=orders[0];if(o.status!=='pending'||o.order_verified||now()>Number(o.created_at)+180000)return json({error:'The 3-minute editing period has ended.'},403);
   const items=Array.isArray(b.items)?b.items:[];const ids=[...new Set(items.map(x=>Number(x.id)).filter(Number.isInteger))];const menu=await sql`SELECT id,name,price,available FROM menu_items WHERE id=ANY(${ids})`;if(!items.length||menu.length!==ids.length||menu.some(x=>!x.available))return json({error:'Invalid or unavailable items.'},400);
   const normalized=items.map(x=>{const m=menu.find(y=>y.id===Number(x.id));return {m,qty:Math.max(1,Math.min(30,Math.floor(Number(x.qty)||1)))}});const total=normalized.reduce((s,x)=>s+Number(x.m.price)*x.qty,0);
   await sql`DELETE FROM order_items WHERE order_id=${oid}`;for(const x of normalized)await sql`INSERT INTO order_items(order_id,menu_item_id,name,price,qty) VALUES(${oid},${x.m.id},${x.m.name},${x.m.price},${x.qty})`;await sql`UPDATE orders SET total_amount=${total},edited_at=${now()} WHERE id=${oid}`;return json({ok:true,total});
  }

  // Admin dashboard and management
  if(isAdmin&&p[1]==='dashboard'&&method==='GET'){
   const tables=await sql`SELECT t.id,t.name,t.session_no,t.is_active, s.active AS session_active,s.claimed_at,s.last_activity_at,o.id AS order_id,o.slip_code,o.status,o.created_at,o.total_amount::float AS total_amount,o.guest_at_table,o.order_verified,o.confirmed_at,o.paid_at,COALESCE((SELECT json_agg(json_build_object('name',oi.name,'price',oi.price,'qty',oi.qty)) FROM order_items oi WHERE oi.order_id=o.id),'[]') AS items FROM dining_tables t LEFT JOIN table_sessions s ON s.table_id=t.id LEFT JOIN LATERAL(SELECT * FROM orders WHERE table_id=t.id AND session_no=t.session_no AND status<>'cancelled' ORDER BY created_at DESC LIMIT 1)o ON true WHERE t.is_active=true ORDER BY t.id`;
   return json({tables});
  }
  if(isAdmin&&p[1]==='tables'&&method==='POST'){
   const rows=await sql`INSERT INTO dining_tables(name,session_no,is_active) VALUES(${`Table ${Number((await sql`SELECT COALESCE(MAX(id),0)+1 AS n FROM dining_tables`))[0].n}`},1,true) RETURNING id,name,session_no`;await audit(sql,'table_created',rows[0].id);return json({table:rows[0]},201);
  }
  if(isAdmin&&p[1]==='tables'&&p[2]&&method==='PATCH'){
   const id=Number(p[2]);const b=await body(request);if(b.action==='rename'){const r=await sql`UPDATE dining_tables SET name=${String(b.name||'').slice(0,60)} WHERE id=${id} RETURNING id,name`;return json({table:r[0]});}return json({error:'Unknown action.'},400);
  }
  if(isAdmin&&p[1]==='tables'&&p[2]&&p[3]==='fake-reset'&&method==='POST'){
   const id=Number(p[2]);const active=await sql`SELECT id FROM orders WHERE table_id=${id} AND status='pending' AND order_verified=false ORDER BY created_at DESC LIMIT 1`;if(active.length){await sql`UPDATE orders SET status='cancelled',cancel_reason='Admin cleared suspected fake order' WHERE id=${active[0].id}`;await sql`INSERT INTO audit_log(at,table_id,order_id,action,detail) VALUES(${now()},${id},${active[0].id},'fake_order_reset','Admin revoked unverified order')`;}await sql`INSERT INTO table_sessions(table_id,session_no,active,updated_at) SELECT id,session_no,false,${now()} FROM dining_tables WHERE id=${id} ON CONFLICT(table_id) DO UPDATE SET token_hash=NULL,active=false,expires_at=NULL,locked_order_id=NULL,updated_at=${now()}`;await audit(sql,'fake_session_reset',id,active[0]?.id||null);return json({ok:true,message:'Session revoked. The real customer can scan again.'});
  }
  if(isAdmin&&p[1]==='tables'&&p[2]&&p[3]==='clear'&&method==='POST'){
   const id=Number(p[2]);const b=await body(request);const unpaid=await sql`SELECT id,status FROM orders WHERE table_id=${id} AND status IN ('pending','confirmed') ORDER BY created_at DESC LIMIT 1`;if(unpaid.length&&!b.force)return json({error:'A pending or unpaid confirmed order must be resolved before clearing this table.'},409);
   await sql`UPDATE dining_tables SET session_no=session_no+1,cleared_at=${now()} WHERE id=${id}`;await sql`UPDATE table_sessions SET active=false,token_hash=NULL,expires_at=NULL,locked_order_id=NULL,session_no=(SELECT session_no FROM dining_tables WHERE id=${id}),updated_at=${now()} WHERE table_id=${id}`;await audit(sql,'table_cleared',id);return json({ok:true});
  }
  if(isAdmin&&p[1]==='orders'&&p[2]&&p[3]==='verify'&&method==='POST'){
   const id=Number(p[2]);const b=await body(request);if(!b.present||!b.verified)return json({error:'Both physical checks must be completed.'},400);
   const r=await sql`UPDATE orders SET guest_at_table=true,guest_checked_at=${now()},order_verified=true,verified_at=${now()},confirmed_at=${now()},status='confirmed',kitchen_sent_at=${now()} WHERE id=${id} AND status='pending' AND created_at+180000<=${now()} RETURNING id,table_id`;if(!r.length)return json({error:'Order not found, already processed, or editing window has not ended.'},409);await audit(sql,'order_verified',r[0].table_id,id);return json({ok:true});
  }
  if(isAdmin&&p[1]==='orders'&&p[2]&&p[3]==='cancel'&&method==='POST'){
   const id=Number(p[2]);const b=await body(request);const r=await sql`UPDATE orders SET status='cancelled',cancel_reason=${String(b.reason||'Admin cancellation').slice(0,250)} WHERE id=${id} AND status IN ('pending','confirmed') RETURNING id,table_id`;if(!r.length)return json({error:'Order cannot be cancelled.'},409);await audit(sql,'order_cancelled',r[0].table_id,id,{reason:b.reason});return json({ok:true});
  }
  if(isAdmin&&p[1]==='orders'&&p[2]&&p[3]==='print'&&method==='POST'){const id=Number(p[2]);await sql`UPDATE orders SET printed_at=${now()} WHERE id=${id}`;return json({ok:true});}
  if(isAdmin&&p[1]==='orders'&&p[2]&&p[3]==='pay'&&method==='POST'){
   const id=Number(p[2]);const b=await body(request);if(!['cash','card','upi'].includes(b.method))return json({error:'Choose cash, card or UPI.'},400);const o=await sql`SELECT id,table_id,total_amount,status FROM orders WHERE id=${id} AND status='confirmed'`;if(!o.length)return json({error:'Only confirmed orders can be paid.'},409);await sql`INSERT INTO payments(order_id,table_id,amount,method,received_at) VALUES(${id},${o[0].table_id},${o[0].total_amount},${b.method},${now()})`;await sql`UPDATE orders SET status='paid',paid_at=${now()},payment_method=${b.method} WHERE id=${id}`;await audit(sql,'payment_received',o[0].table_id,id,{method:b.method,amount:o[0].total_amount});return json({ok:true});
  }
  if(isAdmin&&p[1]==='menu'&&method==='GET'){const items=await sql`SELECT id,name,category,price::float AS price,available,sort FROM menu_items ORDER BY category,sort,id`;return json({items});}
  if(isAdmin&&p[1]==='menu'&&method==='POST'){const b=await body(request);if(!b.name||!Number.isFinite(Number(b.price))||Number(b.price)<0)return json({error:'Enter item name and valid price.'},400);const r=await sql`INSERT INTO menu_items(name,category,price,available,sort) VALUES(${String(b.name).slice(0,100)},${String(b.category||'Food').slice(0,60)},${Number(b.price)},${b.available!==false},${Number(b.sort)||0}) RETURNING *`;return json({item:r[0]},201);}
  if(isAdmin&&p[1]==='menu'&&p[2]&&method==='PATCH'){const id=Number(p[2]);const b=await body(request);const r=await sql`UPDATE menu_items SET name=COALESCE(${b.name??null},name),category=COALESCE(${b.category??null},category),price=COALESCE(${b.price==null?null:Number(b.price)},price),available=COALESCE(${b.available??null},available),sort=COALESCE(${b.sort??null},sort) WHERE id=${id} RETURNING *`;return r.length?json({item:r[0]}):json({error:'Item not found.'},404);}
  if(isAdmin&&p[1]==='menu'&&p[2]&&method==='DELETE'){await sql`UPDATE menu_items SET available=false WHERE id=${Number(p[2])}`;return json({ok:true});}
  if(isAdmin&&p[1]==='history'&&method==='GET'){const rows=await sql`SELECT o.id,o.slip_code,o.table_id,o.status,o.created_at,o.total_amount::float AS total_amount,o.payment_method,o.paid_at,COALESCE(json_agg(json_build_object('name',oi.name,'qty',oi.qty,'price',oi.price)) FILTER(WHERE oi.id IS NOT NULL),'[]') AS items FROM orders o LEFT JOIN order_items oi ON oi.order_id=o.id GROUP BY o.id ORDER BY o.created_at DESC LIMIT 200`;return json({orders:rows});}
  if(isAdmin&&p[1]==='payments'&&method==='GET'){const rows=await sql`SELECT p.id,p.order_id,p.table_id,p.amount::float AS amount,p.method,p.received_at FROM payments p ORDER BY received_at DESC LIMIT 200`;return json({payments:rows});}
  return json({error:'Not found.'},404);
 }catch(e){console.error(e);return json({error:e.message||'Server error.'},500);}
}
