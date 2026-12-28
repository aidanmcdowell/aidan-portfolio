import {
  OWNER_EMAIL, readSession, makeSession, sessionCookie, clearCookie,
  hashPassword, verifyPassword, getSetting, setSetting, json, tokenOk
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

    // ---- editphoto: design concept picks + in-flow job records ----
    if (rest[0] === "editphoto") {
      const session = await readSession(env, request);
      if (!session && !tokenOk(env, request)) return json({ error: "not_signed_in" }, 401);
      const db = env.DB;

      if (rest[1] === "picks" && method === "GET") {
        const rows = await db.prepare("SELECT concept FROM editphoto_picks ORDER BY concept").all();
        return json({ picks: (rows.results || []).map(r => r.concept) });
      }
      if (rest[1] === "picks" && method === "POST") {
        const body = await request.json();
        const concept = Number(body.concept);
        if (!concept) return json({ error: "bad_concept" }, 400);
        const existing = await db.prepare("SELECT concept FROM editphoto_picks WHERE concept = ?").bind(concept).first();
        if (existing) {
          await db.prepare("DELETE FROM editphoto_picks WHERE concept = ?").bind(concept).run();
        } else {
          await db.prepare("INSERT INTO editphoto_picks (concept, created_at) VALUES (?, ?)").bind(concept, new Date().toISOString()).run();
        }
        const rows = await db.prepare("SELECT concept FROM editphoto_picks ORDER BY concept").all();
        return json({ picks: (rows.results || []).map(r => r.concept) });
      }

      if (rest[1] === "jobs" && !rest[2] && method === "POST") {
        const body = await request.json();
        const now = new Date().toISOString();
        const locks = "panel color and finish; desk and wall; bezel; lighting; geometry; aspect ratio; every other object";
        const res = await db.prepare(
          "INSERT INTO editphoto_jobs (concept, job_type, damage_style, severity, questions, locks, description, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'working', ?, ?)"
        ).bind(Number(body.concept) || 0, String(body.jobType || ""), String(body.damageStyle || ""), String(body.severity || ""),
               body.questions ? 1 : 0, locks, String(body.description || ""), now, now).run();
        const job = await db.prepare("SELECT * FROM editphoto_jobs WHERE id = ?").bind(res.meta.last_row_id).first();
        return json(await jobView(env, job));
      }
      if (rest[1] === "jobs" && rest[2] && method === "GET" && rest[3] !== "reject") {
        let job = await db.prepare("SELECT * FROM editphoto_jobs WHERE id = ?").bind(Number(rest[2])).first();
        if (!job) return json({ error: "no_job" }, 404);
        job = await advanceJob(env, job);
        return json(await jobView(env, job));
      }
      if (rest[1] === "jobs" && rest[2] && rest[3] === "redo" && method === "POST") {
        const body = await request.json();
        const reason = String(body.reason || "").trim();
        if (!reason) return json({ error: "reason_required" }, 400);
        const existing = await db.prepare("SELECT * FROM editphoto_jobs WHERE id = ?").bind(Number(rest[2])).first();
        if (!existing) return json({ error: "no_job" }, 404);
        const now = new Date().toISOString();
        await db.prepare("INSERT INTO editphoto_job_redos (job_id, reason, created_at) VALUES (?, ?, ?)").bind(Number(rest[2]), reason, now).run();
        await db.prepare("UPDATE editphoto_jobs SET status = 'working', updated_at = ? WHERE id = ?").bind(now, Number(rest[2])).run();
        const job = await db.prepare("SELECT * FROM editphoto_jobs WHERE id = ?").bind(Number(rest[2])).first();
        return json(await jobView(env, job));
      }
      return json({ error: "unknown_editphoto_action" }, 404);
    }

    return json({ error: "not_found" }, 404);
  } catch (err) {
    return json({ error: "server_error", detail: String(err && err.message || err) }, 500);
  }
}

const JOB_CHECKS = [
  "Crack physics matches a matte IPS panel",
  "One origin, channels branch from it",
  "Nothing outside the screen changed",
  "Geometry and aspect untouched",
  "Damage sits on the panel, not the scene"
];

function jobStage(job) {
  if (job.status !== "working") return job.status;
  const secs = (Date.now() - new Date(job.updated_at || job.created_at).getTime()) / 1000;
  if (secs < 3) return "research";
  if (secs < 7) return "generate";
  if (secs < 11) return "verify";
  return "completed";
}

async function advanceJob(env, job) {
  if (job.status === "working" && jobStage(job) === "completed") {
    const now = new Date().toISOString();
    await env.DB.prepare("UPDATE editphoto_jobs SET status = 'completed', updated_at = ? WHERE id = ?").bind(now, job.id).run();
    job = await env.DB.prepare("SELECT * FROM editphoto_jobs WHERE id = ?").bind(job.id).first();
  }
  return job;
}

async function jobView(env, job) {
  const stage = job.status === "working" ? jobStage(job) : job.status;
  const rows = await env.DB.prepare("SELECT reason, created_at FROM editphoto_job_redos WHERE job_id = ? ORDER BY id").bind(job.id).all();
  const redos = (rows.results || []).map(r => ({ reason: r.reason, at: r.created_at }));
  return {
    id: job.id, concept: job.concept, status: job.status === "working" && stage === "completed" ? "completed" : job.status,
    stage, job_type: job.job_type, damage_style: job.damage_style, severity: job.severity,
    questions: !!job.questions, description: job.description,
    redos, redo_count: redos.length, created_at: job.created_at,
    checks: (job.status === "completed" || stage === "completed") ? JOB_CHECKS : []
  };
}
