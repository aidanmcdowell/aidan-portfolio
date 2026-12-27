import {
  OWNER_EMAIL, readSession, makeSession, sessionCookie, clearCookie,
  hashPassword, verifyPassword, getSetting, setSetting, json
} from "../_lib.js";

// Auth for aidanmcdowell.com: /api/auth/state|setup|login|logout|me
// One account (Aidan's), regular email + password. The password hash lives
// in the shared settings table, so this is the same sign-in as the board.
export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const parts = url.pathname.split("/").filter(Boolean);
  const rest = parts.slice(1);
  const method = request.method;

  try {
    // ---- auth ----
    if (rest[0] === "auth") {
      const action = rest[1];
      if (action === "state" && method === "GET") {
        const hash = await getSetting(env, "password_hash");
        const session = await readSession(env, request);
        return json({ setupNeeded: !hash, signedIn: !!session, email: OWNER_EMAIL });
      }
      if (action === "setup" && method === "POST") {
        const existing = await getSetting(env, "password_hash");
        if (existing) return json({ error: "already_set" }, 409);
        const body = await request.json();
        if (!body.password || String(body.password).length < 8) {
          return json({ error: "password_too_short" }, 400);
        }
        await setSetting(env, "password_hash", await hashPassword(String(body.password)));
        const s = await makeSession(env, OWNER_EMAIL);
        return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(s.token, s.exp) });
      }
      if (action === "login" && method === "POST") {
        const body = await request.json();
        const hash = await getSetting(env, "password_hash");
        if (!hash) return json({ error: "setup_needed" }, 409);
        const email = String(body.email || "").trim().toLowerCase();
        if (email !== OWNER_EMAIL) return json({ error: "wrong_account" }, 403);
        if (!(await verifyPassword(String(body.password || ""), hash))) {
          return json({ error: "wrong_password" }, 401);
        }
        const s = await makeSession(env, OWNER_EMAIL);
        return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(s.token, s.exp) });
      }
      if (action === "logout" && method === "POST") {
        return json({ ok: true }, 200, { "Set-Cookie": clearCookie() });
      }
      if (action === "me" && method === "GET") {
        const session = await readSession(env, request);
        if (!session) return json({ error: "not_signed_in" }, 401);
        return json({ email: session.email });
      }
      return json({ error: "unknown_auth_action" }, 404);
    }

    return json({ error: "not_found" }, 404);
  } catch (err) {
    return json({ error: "server_error", detail: String(err && err.message || err) }, 500);
  }
}
