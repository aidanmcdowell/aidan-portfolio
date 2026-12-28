import { readSession, makeSession, sessionCookie, tokenOk } from "./_lib.js";

// Gate: every page on aidanmcdowell.com needs Aidan's sign-in.
// Signed out page visit -> straight to /sign-in with the original page kept
// in ?next=, and sign-in sends him back there. API calls answer 401 instead.
// The sign-in page and the auth endpoints are not gated here.
export async function onRequest(context) {
  const { request, env, next } = context;
  const url = new URL(request.url);
  const path = url.pathname;

  if (path === "/sign-in" || path === "/sign-in.html") return next();
  if (path.startsWith("/api/auth/")) return next();
  if (path.startsWith("/api/editphoto/") && tokenOk(env, request)) return next();
  if (path === "/signin.js" || path === "/favicon.svg" || path === "/favicon.ico") return next();

  const session = await readSession(env, request);
  if (session) {
    const res = await next();
    const remaining = session.exp - Math.floor(Date.now() / 1000);
    if (remaining < 90 * 86400) {
      const fresh = await makeSession(env, session.email);
      const copy = new Response(res.body, res);
      copy.headers.append("Set-Cookie", sessionCookie(fresh.token, fresh.exp));
      return copy;
    }
    return res;
  }

  const isApi = path.startsWith("/api/");
  const wantsHtml = (request.headers.get("Accept") || "").includes("text/html");
  if (isApi && !wantsHtml) {
    return new Response(JSON.stringify({ error: "not_signed_in" }), {
      status: 401, headers: { "Content-Type": "application/json" }
    });
  }
  const dest = path + url.search;
  return Response.redirect(url.origin + "/sign-in?next=" + encodeURIComponent(dest), 302);
}
