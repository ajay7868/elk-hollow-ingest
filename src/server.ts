import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Db } from "./db.js";
import { isContactable, sha, todaysList, worklist } from "./domain.js";
import { log } from "./log.js";

type Role = "care_manager" | "ingest";
interface Auth { tenant: string; role: Role }
export interface Config { demoTenant: string; demoMode: boolean; keys: Map<string, Auth>; idleMinutes: number; deadlineWeight: number }

class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }
const OUTCOMES = ["reached", "voicemail", "no_answer", "wrong_number"];

export function configFromEnv(env = process.env): Config {
  const demoTenant = env.DEMO_TENANT ?? "elk-hollow";
  const keys = new Map<string, Auth>();
  if (env.INGEST_KEY) keys.set(sha(env.INGEST_KEY), { tenant: demoTenant, role: "ingest" });
  for (const entry of (env.API_KEYS ?? "").split(",").filter(Boolean)) {
    const [key, tenant, role] = entry.split(":");
    if (key && tenant && (role === "care_manager" || role === "ingest")) keys.set(sha(key), { tenant, role });
  }
  const weight = Number(env.DEADLINE_WEIGHT ?? 1.5); // set to 1 to roll the deadline weighting back
  return { demoTenant, demoMode: env.DEMO_MODE === "true", keys, idleMinutes: 15, deadlineWeight: weight >= 1 ? weight : 1.5 };
}

async function body(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 5_000_000) throw new HttpError(413, "body too large");
    chunks.push(c);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString() || "{}"); } catch { throw new HttpError(400, "invalid JSON"); }
}

export function app(db: Db, cfg: Config) {
  const counters = new Map<string, number>();

  async function authenticate(req: IncomingMessage): Promise<Auth> {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    if (!token) throw new HttpError(401, "missing bearer token");
    const key = cfg.keys.get(sha(token));
    if (key) return key; // service key (agents, ingestion jobs)
    // People get sessions that expire when idle, because workstations are shared across shifts.
    const r = await db.pool.query(
      `UPDATE session SET last_seen=now() WHERE token_hash=$1 AND last_seen > now() - make_interval(mins => $2) RETURNING tenant, role`,
      [sha(token), cfg.idleMinutes]);
    if (!r.rows[0]) throw new HttpError(401, "invalid or expired token");
    return r.rows[0];
  }

  // [method, pattern, handler]. Logs record the pattern, never the real path.
  type Ctx = { req: IncomingMessage; url: URL; params: string[]; auth: Auth };
  type Route = [string, string, (c: Ctx) => Promise<[number, unknown]>, ("public" | "ingest")?];
  const page = (url: URL) => ({
    limit: Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50)),
    offset: Math.max(0, Number(url.searchParams.get("offset")) || 0),
  });

  const routes: Route[] = [
    ["GET", "/healthz", async () => [200, { status: "ok" }], "public"],
    ["GET", "/readyz", async () => {
      try {
        const s = await db.stats(cfg.demoTenant);
        return s.golden_records ? [200, { status: "ready" }] : [503, { status: "no data ingested yet" }];
      } catch { return [503, { status: "database unavailable" }]; }
    }, "public"],
    ["GET", "/", async () => [200, { service: "elk-hollow-ingest (synthetic data)", status: await db.stats(cfg.demoTenant),
      try_it: "POST /v1/sessions {\"demo\":true}, then send Authorization: Bearer <token>" }], "public"],
    ["GET", "/metrics", async () => [200, [...counters].map(([k, v]) => `http_requests_total{${k}} ${v}`).join("\n") + "\n"], "public"],
    ["POST", "/v1/sessions", async ({ req }) => {
      const b = await body(req);
      let auth: Auth | undefined;
      if (b?.demo === true && cfg.demoMode) auth = { tenant: cfg.demoTenant, role: "care_manager" };
      else if (typeof b?.access_key === "string") auth = cfg.keys.get(sha(b.access_key));
      if (!auth) throw new HttpError(401, "not allowed");
      const token = randomBytes(24).toString("hex");
      await db.pool.query("DELETE FROM session WHERE last_seen < now() - interval '1 day'");
      await db.pool.query("INSERT INTO session(token_hash,tenant,role) VALUES($1,$2,$3)", [sha(token), auth.tenant, auth.role]);
      return [201, { token, idle_timeout_minutes: cfg.idleMinutes, role: auth.role, tenant: auth.tenant }];
    }, "public"],
    ["GET", "/v1/members", async ({ url, auth }) => {
      const { limit, offset } = page(url);
      const members = await db.members(auth.tenant, url.searchParams.get("care_manager"), url.searchParams.get("gap"), limit, offset);
      return [200, { members, limit, offset }];
    }],
    ["GET", "/v1/members/:id", async ({ params, auth }) => {
      const m = await db.member(auth.tenant, params[0]!);
      if (!m) throw new HttpError(404, "member not found");
      return [200, { ...m, do_not_contact: !isContactable(m) }];
    }],
    ["GET", "/v1/care-managers/:careManager/worklist", async ({ url, params, auth }) => {
      const { limit, offset } = page(url);
      const gap = url.searchParams.get("gap");
      const list = worklist(await db.members(auth.tenant, params[0]!, gap, null), new Date());
      return [200, { care_manager: params[0], total: list.length, items: list.slice(offset, offset + limit) }];
    }],
    ["GET", "/v1/care-managers/:careManager/today", async ({ params, auth }) => {
      const members = await db.members(auth.tenant, params[0]!, null, null);
      return [200, { care_manager: params[0], ...todaysList(members, new Date(), cfg.deadlineWeight) }];
    }],
    ["POST", "/v1/members/:id/outcomes", async ({ req, params, auth }) => {
      const b = await body(req);
      const m = await db.member(auth.tenant, params[0]!);
      if (!m) throw new HttpError(404, "member not found");
      if (!isContactable(m)) throw new HttpError(409, "do not contact: member is opted out or deceased");
      if (!OUTCOMES.includes(b?.outcome)) throw new HttpError(400, `outcome must be one of ${OUTCOMES.join(", ")}`);
      const header = req.headers["idempotency-key"];
      const at = typeof b.contacted_at === "string" ? Date.parse(b.contacted_at) : NaN;
      if (Number.isNaN(at)) throw new HttpError(400, "contacted_at (ISO time) is required");
      if (at > Date.now() + 300_000) throw new HttpError(400, "contacted_at is in the future");
      const contactedAt = new Date(at).toISOString();
      const id = m.source_ids[0]!;
      const key = typeof header === "string" && header ? header : sha(`${id}|${b.outcome}|${contactedAt}`);
      const result = await db.logOutcome(auth.tenant, id, key, b.outcome, contactedAt);
      if (result === "conflict") throw new HttpError(409, "Idempotency-Key already used with a different body");
      return [result === "created" ? 201 : 200, { result }];
    }],
    ["POST", "/v1/ingest/members", async ({ req, url, auth }) => {
      const b = await body(req);
      const source = url.searchParams.get("source") ?? "northstar";
      if (!["northstar", "ehr", "claims"].includes(source)) throw new HttpError(400, "unknown source");
      if (!Array.isArray(b?.data) || !/^\d{4}-\d{2}-\d{2}$/.test(b?.snapshot_date ?? "") || Number.isNaN(Date.parse(b.snapshot_date)))
        throw new HttpError(400, "expected {snapshot_date, data: []}");
      return [200, await db.ingestMembers(auth.tenant, source, b.snapshot_date, b.data)];
    }, "ingest"],
    ["POST", "/v1/ingest/claims", async ({ req, auth }) => {
      const b = await body(req);
      if (!Array.isArray(b?.data)) throw new HttpError(400, "expected {data: []}");
      return [200, await db.ingestClaims(auth.tenant, b.data)];
    }, "ingest"],
    ["GET", "/v1/match-reviews", async ({ auth }) => [200, {
      items: (await db.pool.query("SELECT a, b, reason FROM match_review WHERE tenant=$1 ORDER BY a, b", [auth.tenant])).rows,
    }]],
  ];
  const compiled = routes.map((r) => ({ r, re: new RegExp(`^${r[1].replace(/:[A-Za-z]+/g, "([^/]+)")}$`) }));

  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const start = Date.now(), requestId = randomUUID();
    let route = "unmatched", status = 500, tenant: string | undefined, out: unknown;
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      const hit = compiled.find(({ r, re }) => r[0] === req.method && re.test(url.pathname));
      if (!hit) throw new HttpError(404, "not found");
      const [, pattern, handler, access] = hit.r;
      route = pattern;
      const auth = access === "public" ? { tenant: "", role: "care_manager" as Role } : await authenticate(req);
      if (access === "ingest" && auth.role !== "ingest") throw new HttpError(403, "ingest role required");
      tenant = auth.tenant || undefined;
      let params: string[];
      try { params = url.pathname.match(hit.re)!.slice(1).map(decodeURIComponent); } catch { throw new HttpError(400, "bad path"); }
      [status, out] = await handler({ req, url, params, auth });
    } catch (e) {
      status = e instanceof HttpError ? e.status : 500;
      out = { error: e instanceof HttpError ? e.message : "internal error", request_id: requestId };
      // Database error messages can quote row values, so log the code only.
      if (!(e instanceof HttpError)) log("error", "request failed", { requestId, route, code: (e as { code?: string }).code ?? (e as Error).name });
    }
    res.writeHead(status, {
      "content-type": typeof out === "string" ? "text/plain" : "application/json",
      "cache-control": "no-store", "x-request-id": requestId,
    });
    res.end(typeof out === "string" ? out : JSON.stringify(out, null, 2));
    const label = `route="${route}",status="${status}"`;
    counters.set(label, (counters.get(label) ?? 0) + 1);
    log("info", "request", { requestId, method: req.method, route, status, ms: Date.now() - start, tenant });
  });
}

export async function seed(db: Db, tenant: string) {
  const load = async (f: string) => JSON.parse(await readFile(new URL(`../../data/${f}`, import.meta.url), "utf8"));
  for (const f of ["members_page_1.json", "members_page_2.json"]) {
    const p = await load(f);
    log("info", "seed", { file: f, ...(await db.ingestMembers(tenant, "northstar", p.snapshot_date, p.data)) });
  }
  log("info", "seed", { file: "recent_claims.json", ...(await db.ingestClaims(tenant, (await load("recent_claims.json")).data)) });
}

if (process.argv[1]?.endsWith("server.js")) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is required");
  const db = new Db(url), cfg = configFromEnv();
  await db.migrate();
  if (process.env.SEED_ON_START === "true") await seed(db, cfg.demoTenant);
  const port = Number(process.env.PORT) || 3000;
  app(db, cfg).listen(port, () => log("info", "listening", { port }));
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => db.pool.end().finally(() => process.exit(0)));
}
