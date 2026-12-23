// End-to-end against a real Postgres. Skipped when TEST_DATABASE_URL is not set.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { Db } from "../src/db.js";
import { app, configFromEnv, seed } from "../src/server.js";

const url = process.env.TEST_DATABASE_URL;
test("ingest replay, tenant isolation, outcomes", { skip: !url }, async () => {
  const db = new Db(url!);
  await db.migrate();
  await db.pool.query("TRUNCATE source_version, claim, outcome, golden, xref, match_review, merge_audit, dead_letter, ingest_run, session");
  const cfg = configFromEnv({ DEMO_MODE: "true", API_KEYS: "other:other-tenant:care_manager" });
  await seed(db, "elk-hollow");
  const first = await db.members("elk-hollow", null, null, null);
  await seed(db, "elk-hollow");
  assert.deepEqual(await db.members("elk-hollow", null, null, null), first, "replay changes nothing");

  const server = app(db, cfg).listen(0);
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const session: any = await (await fetch(`${at}/v1/sessions`, { method: "POST", body: '{"demo":true}' })).json();
  const call = (path: string, token = session.token, init: RequestInit = {}) =>
    fetch(at + path, { ...init, headers: { authorization: `Bearer ${token}`, ...init.headers } });

  assert.equal((await call("/v1/members/SYN-M-049078")).status, 200);
  assert.equal((await call("/v1/members/SYN-M-049078", "other")).status, 404, "other tenant sees nothing");
  assert.equal((await call("/v1/members/SYN-M-049078", "nope")).status, 401);
  assert.equal((await call("/v1/ingest/claims", session.token, { method: "POST", body: '{"data":[]}' })).status, 403);

  const list: any = await (await call(`/v1/care-managers/${encodeURIComponent("Huang J.")}/worklist?limit=200`)).json();
  assert.ok(list.items.length > 0);
  assert.ok(list.items.every((m: any) => !m.deceased_date && m.opt_out !== "yes"));

  const id = list.items[0].golden_id;
  const post = (outcome: string) => call(`/v1/members/${id}/outcomes`, session.token,
    { method: "POST", headers: { "idempotency-key": "k1" }, body: JSON.stringify({ outcome, contacted_at: "2026-12-23T10:00:00Z" }) });
  assert.equal((await post("reached")).status, 201);
  assert.equal((await post("reached")).status, 200);
  assert.equal((await post("voicemail")).status, 409);
  assert.equal((await db.stats("elk-hollow")).contact_outcomes, 1);
  assert.equal((await call("/v1/members/SYN-M-925070/outcomes", session.token, { method: "POST", body: "{}" })).status, 409);

  server.closeAllConnections();
  server.close();
  await db.pool.end();
});
