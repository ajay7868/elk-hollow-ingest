import pg from "pg";
import { buildGolden, canonical, sha, validateMember, type Golden, type SourceVersion } from "./domain.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS source_version(tenant text, source text, member_id text, event_time timestamptz, hash text, payload jsonb,
  received_at timestamptz DEFAULT now(), PRIMARY KEY(tenant, source, member_id, event_time, hash));
CREATE TABLE IF NOT EXISTS claim(tenant text, member_id text, code text, service_date date, received_date date, note text,
  PRIMARY KEY(tenant, member_id, code, service_date, note));
CREATE TABLE IF NOT EXISTS outcome(tenant text, idem_key text, member_id text, outcome text, contacted_at timestamptz, body_hash text,
  created_at timestamptz DEFAULT now(), PRIMARY KEY(tenant, idem_key));
CREATE TABLE IF NOT EXISTS golden(tenant text, golden_id text, care_manager text, data jsonb, PRIMARY KEY(tenant, golden_id));
CREATE INDEX IF NOT EXISTS golden_cm ON golden(tenant, care_manager);
CREATE TABLE IF NOT EXISTS xref(tenant text, member_id text, golden_id text, PRIMARY KEY(tenant, member_id));
CREATE TABLE IF NOT EXISTS match_review(tenant text, a text, b text, reason text, PRIMARY KEY(tenant, a, b));
CREATE TABLE IF NOT EXISTS merge_audit(tenant text, golden_id text, source_ids text[], merged_at timestamptz DEFAULT now(),
  PRIMARY KEY(tenant, golden_id, source_ids));
CREATE TABLE IF NOT EXISTS dead_letter(tenant text, hash text, reason text, record jsonb, received_at timestamptz DEFAULT now(), PRIMARY KEY(tenant, hash));
CREATE TABLE IF NOT EXISTS ingest_run(id bigserial PRIMARY KEY, tenant text, kind text, received int, inserted int, duplicates int,
  rejected int, at timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS session(token_hash text PRIMARY KEY, tenant text, role text, last_seen timestamptz DEFAULT now());
`;

export class Db {
  pool: pg.Pool;
  constructor(url: string) {
    this.pool = new pg.Pool({ connectionString: url, max: 10 });
    this.pool.on("error", () => {});
  }
  async migrate() { await this.pool.query(SCHEMA); }

  private async tx<T>(tenant: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      // One writer per tenant at a time, so a rebuild never works from a half-applied batch.
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [tenant]);
      const out = await fn(c);
      await c.query("COMMIT");
      return out;
    } catch (e) {
      await c.query("ROLLBACK");
      throw e;
    } finally { c.release(); }
  }

  private async rebuild(c: pg.PoolClient, tenant: string) {
    const versions = (await c.query("SELECT source, event_time, hash, payload FROM source_version WHERE tenant=$1", [tenant])).rows
      .map((r): SourceVersion => ({ source: r.source, eventTime: r.event_time.toISOString(), hash: r.hash, payload: r.payload }));
    const claims = (await c.query("SELECT member_id, code, service_date::text, received_date::text, note FROM claim WHERE tenant=$1", [tenant])).rows;
    const outcomes = (await c.query("SELECT member_id, outcome, contacted_at FROM outcome WHERE tenant=$1", [tenant])).rows
      .map((o) => ({ member_id: o.member_id, outcome: o.outcome, contacted_at: o.contacted_at.toISOString() }));
    const { golden, reviews } = buildGolden(tenant, versions, claims, outcomes);
    for (const t of ["golden", "xref", "match_review"]) await c.query(`DELETE FROM ${t} WHERE tenant=$1`, [tenant]);
    for (const g of golden) {
      await c.query("INSERT INTO golden VALUES($1,$2,$3,$4)", [tenant, g.golden_id, g.care_manager, g]);
      for (const id of g.source_ids) await c.query("INSERT INTO xref VALUES($1,$2,$3)", [tenant, id, g.golden_id]);
      if (g.source_ids.length > 1)
        await c.query("INSERT INTO merge_audit(tenant,golden_id,source_ids) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [tenant, g.golden_id, g.source_ids]);
    }
    for (const r of reviews) await c.query("INSERT INTO match_review VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [tenant, r.a, r.b, r.reason]);
  }

  async ingestMembers(tenant: string, source: string, snapshotDate: string, records: unknown[]) {
    const eventTime = `${snapshotDate}T00:00:00Z`;
    return this.tx(tenant, async (c) => {
      let inserted = 0, duplicates = 0, rejected = 0;
      for (const rec of records) {
        const hash = sha(canonical(rec)), reason = validateMember(rec);
        if (reason) {
          await c.query("INSERT INTO dead_letter(tenant,hash,reason,record) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
            [tenant, hash, reason, JSON.stringify(rec)]);
          rejected++;
          continue;
        }
        const r = await c.query("INSERT INTO source_version(tenant,source,member_id,event_time,hash,payload) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
          [tenant, source, (rec as { member_id: string }).member_id, eventTime, hash, rec]);
        r.rowCount ? inserted++ : duplicates++;
      }
      return this.finish(c, tenant, "members", records.length, inserted, duplicates, rejected);
    });
  }

  async ingestClaims(tenant: string, claims: any[]) {
    return this.tx(tenant, async (c) => {
      let inserted = 0, duplicates = 0, rejected = 0;
      for (const x of claims) {
        if (!x?.member_id || !x.code || Number.isNaN(Date.parse(x.service_date)) || Number.isNaN(Date.parse(x.received_date))) {
          await c.query("INSERT INTO dead_letter(tenant,hash,reason,record) VALUES($1,$2,'bad claim',$3) ON CONFLICT DO NOTHING",
            [tenant, sha(canonical(x)), JSON.stringify(x)]);
          rejected++;
          continue;
        }
        const r = await c.query("INSERT INTO claim VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
          [tenant, x.member_id, x.code, x.service_date, x.received_date, x.note ?? ""]);
        r.rowCount ? inserted++ : duplicates++;
      }
      return this.finish(c, tenant, "claims", claims.length, inserted, duplicates, rejected);
    });
  }

  private async finish(c: pg.PoolClient, tenant: string, kind: string, received: number, inserted: number, duplicates: number, rejected: number) {
    if (inserted) await this.rebuild(c, tenant);
    await c.query("INSERT INTO ingest_run(tenant,kind,received,inserted,duplicates,rejected) VALUES($1,$2,$3,$4,$5,$6)",
      [tenant, kind, received, inserted, duplicates, rejected]);
    return { received, inserted, duplicates, rejected };
  }

  async member(tenant: string, id: string): Promise<Golden | null> {
    const r = await this.pool.query(
      `SELECT data FROM golden WHERE tenant=$1 AND golden_id = COALESCE((SELECT golden_id FROM xref WHERE tenant=$1 AND member_id=$2), $2)`, [tenant, id]);
    return r.rows[0]?.data ?? null;
  }
  async members(tenant: string, careManager: string | null, gap: string | null, limit: number | null, offset = 0): Promise<Golden[]> {
    const r = await this.pool.query(
      `SELECT data FROM golden WHERE tenant=$1 AND ($2::text IS NULL OR care_manager=$2) AND ($3::text IS NULL OR data->'open_gaps' ? $3)
       ORDER BY golden_id LIMIT $4 OFFSET $5`, [tenant, careManager, gap, limit, offset]);
    return r.rows.map((x) => x.data);
  }

  async logOutcome(tenant: string, memberId: string, key: string, outcome: string, contactedAt: string) {
    const body = sha(canonical({ memberId, outcome, contactedAt }));
    return this.tx(tenant, async (c) => {
      const r = await c.query("INSERT INTO outcome(tenant,idem_key,member_id,outcome,contacted_at,body_hash) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING",
        [tenant, key, memberId, outcome, contactedAt, body]);
      if (r.rowCount) { await this.rebuild(c, tenant); return "created" as const; }
      const old = await c.query("SELECT body_hash FROM outcome WHERE tenant=$1 AND idem_key=$2", [tenant, key]);
      return old.rows[0].body_hash === body ? "replayed" as const : "conflict" as const;
    });
  }

  async stats(tenant: string) {
    const n = async (t: string) => Number((await this.pool.query(`SELECT count(*) FROM ${t} WHERE tenant=$1`, [tenant])).rows[0].count);
    const last = await this.pool.query("SELECT kind, received, inserted, duplicates, rejected, at FROM ingest_run WHERE tenant=$1 ORDER BY id DESC LIMIT 1", [tenant]);
    return { golden_records: await n("golden"), source_ids: await n("xref"), match_reviews: await n("match_review"),
      dead_letters: await n("dead_letter"), contact_outcomes: await n("outcome"), last_ingest: last.rows[0] ?? null };
  }
}
