// Shared helpers: auth + sessions for aidanmcdowell.com properties.
export const OWNER_EMAIL = "aidanm617@gmail.com";
const SESSION_COOKIE = "aidan_session";
const SESSION_DAYS = 180;

function b64urlEncode(bytes) {
  let s = btoa(String.fromCharCode(...new Uint8Array(bytes)));
  return s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(str) {
  str = str.replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
async function hmac(secret, data) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]
  );
  return crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
}

export async function makeSession(env, email) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  const payload = b64urlEncode(new TextEncoder().encode(JSON.stringify({ email, exp })));
  const sig = b64urlEncode(await hmac(env.SESSION_SECRET, payload));
  return { token: payload + "." + sig, exp };
}

export async function readSession(env, request) {
  const cookie = request.headers.get("Cookie") || "";
  const m = cookie.match(new RegExp(SESSION_COOKIE + "=([^;]+)"));
  if (!m) return null;
  const token = decodeURIComponent(m[1]);
  const dot = token.lastIndexOf(".");
  if (dot < 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = b64urlEncode(await hmac(env.SESSION_SECRET, payload));
  if (sig !== expected) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(b64urlDecode(payload)));
    if (!data.exp || data.exp < Math.floor(Date.now() / 1000)) return null;
    if (data.email !== OWNER_EMAIL) return null;
    return data;
  } catch { return null; }
}

export function sessionCookie(token, exp) {
  const maxAge = Math.max(0, exp - Math.floor(Date.now() / 1000));
  return SESSION_COOKIE + "=" + encodeURIComponent(token) +
    "; Path=/; Domain=.aidanmcdowell.com; HttpOnly; Secure; SameSite=Lax; Max-Age=" + maxAge;
}
export function clearCookie() {
  return SESSION_COOKIE + "=; Path=/; Domain=.aidanmcdowell.com; HttpOnly; Secure; SameSite=Lax; Max-Age=0";
}

// Password hashing: PBKDF2-SHA256, stored in settings as saltHex:hashHex
export async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await derive(password, salt);
  return hex(salt) + ":" + hex(hash);
}
export async function verifyPassword(password, stored) {
  const [saltHex, hashHex] = (stored || "").split(":");
  if (!saltHex || !hashHex) return false;
  const hash = await derive(password, unhex(saltHex));
  return hex(hash) === hashHex;
}
async function derive(password, salt) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations: 120000, hash: "SHA-256" }, key, 256);
  return new Uint8Array(bits);
}
function hex(bytes) { return [...bytes].map(b => b.toString(16).padStart(2, "0")).join(""); }
function unhex(s) { const out = new Uint8Array(s.length / 2); for (let i = 0; i < out.length; i++) out[i] = parseInt(s.substr(i * 2, 2), 16); return out; }

export async function getSetting(env, key) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? row.value : null;
}
export async function setSetting(env, key, value) {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, value).run();
}

export function tokenOk(env, request) {
  const auth = request.headers.get("Authorization") || "";
  const t = auth.startsWith("Bearer ") ? auth.slice(7) : (request.headers.get("X-Board-Token") || "");
  return !!env.BOARD_API_TOKEN && t.length > 0 && t === env.BOARD_API_TOKEN;
}

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status, headers: { "Content-Type": "application/json", ...extraHeaders }
  });
}

// Full board read: audits with items and latest verdicts; completion derived.
export async function readBoard(env) {
  const audits = (await env.DB.prepare("SELECT * FROM audits ORDER BY id").all()).results;
  const items = (await env.DB.prepare("SELECT * FROM items ORDER BY audit_id, sort_order, id").all()).results;
  const verdictRows = (await env.DB.prepare("SELECT * FROM verdicts ORDER BY id").all()).results;
  const latest = {};
  for (const v of verdictRows) latest[v.item_id] = v;
  const byAudit = {};
  for (const a of audits) byAudit[a.id] = { ...a, items: [] };
  for (const it of items) {
    const v = latest[it.id] || null;
    byAudit[it.audit_id].items.push({
      id: it.id, slug: it.slug, sortOrder: it.sort_order, category: it.category,
      title: it.title, sourceLabel: it.source_label, what: it.what, why: it.why,
      whenLabel: it.when_label, provenStatus: it.proven_status, whatToTest: it.what_to_test,
      nextSteps: it.next_steps, status: it.status, isCompletion: !!it.is_completion,
      verdict: v ? { verdict: v.verdict, note: v.note, createdAt: v.created_at } : null
    });
  }
  const auditList = audits.map(a => byAudit[a.id]);
  for (const a of auditList) {
    const others = a.items.filter(i => !i.isCompletion);
    const doneCount = others.filter(i => i.status === "done" || (i.verdict && i.verdict.verdict === "pass")).length;
    a.totalOthers = others.length;
    a.doneOthers = doneCount;
    a.complete = others.length > 0 && doneCount === others.length;
    for (const i of a.items) if (i.isCompletion) i.status = a.complete ? "done" : "open";
    a.isCurrent = !a.complete;
  }
  const current = auditList.filter(a => a.isCurrent).pop() || auditList[auditList.length - 1] || null;
  return { audits: auditList, currentAuditId: current ? current.id : null };
}

export function slugify(s) {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80) || "item";
}
