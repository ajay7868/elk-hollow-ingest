// Pure merge, identity and priority rules. No I/O, so results depend only on the set of inputs, never on arrival order.
import { createHash } from "node:crypto";

export interface MemberPayload {
  member_id: string; first_name: string; last_name: string; sex: string; birth_year: number;
  preferred_language: string | null; phone: string | null; care_manager: string | null; risk_tier: number;
  open_gaps: string[]; last_contact_at: string | null; last_contact_outcome: string | null;
  outreach_opt_out: string | null; deceased_date: string | null;
}
export interface SourceVersion { source: string; eventTime: string; hash: string; payload: MemberPayload }
export interface Claim { member_id: string; code: string; service_date: string; received_date: string; note: string }
export interface Outcome { member_id: string; outcome: string; contacted_at: string }
export type OptOut = "yes" | "no" | "unknown";

export interface Golden {
  golden_id: string; source_ids: string[]; first_name: string; last_name: string; sex: string; birth_year: number;
  preferred_language: string | null; phone: string | null; care_manager: string | null; risk_tier: number;
  open_gaps: string[]; closed_by_claim: string[]; last_contact_at: string | null; last_contact_outcome: string | null;
  opt_out: OptOut; deceased_date: string | null; conflicts: string[];
}
export interface Review { a: string; b: string; reason: string }

export const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** Key-order independent JSON, so the same record always hashes the same. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

/** Fails closed: a value we do not recognise counts as opted out. Blank is "unknown". */
export function parseOptOut(raw: unknown): OptOut {
  const v = String(raw ?? "").trim().toLowerCase();
  if (v === "") return "unknown";
  return ["n", "no", "false", "0"].includes(v) ? "no" : "yes";
}

const NICKNAMES: Record<string, string> = {
  walt: "walter", bill: "william", will: "william", billy: "william", peggy: "margaret", meg: "margaret", maggie: "margaret",
  bob: "robert", rob: "robert", liz: "elizabeth", beth: "elizabeth", betty: "elizabeth", kate: "katherine", kathy: "katherine",
  pat: "patricia", trish: "patricia", mike: "michael", jon: "jonathan", ray: "raymond", frank: "francisco", pancho: "francisco",
  alex: "alejandro", hal: "harold", harry: "harold", lupe: "guadalupe", stan: "stanley", cliff: "clifford", curt: "curtis",
};
const letters = (s: string) => s.normalize("NFKD").toLowerCase().replace(/[^a-z]/g, "");
export const canonicalFirst = (s: string) => NICKNAMES[letters(s)] ?? letters(s);
const digits = (s: string | null) => (s ?? "").replace(/\D/g, "");

/** merge: name + birth year + sex + phone agree. review: same name and birth year only. */
export function compare(a: MemberPayload, b: MemberPayload): "merge" | "review" | "distinct" {
  if (letters(a.last_name) !== letters(b.last_name) || canonicalFirst(a.first_name) !== canonicalFirst(b.first_name)) return "distinct";
  if (a.birth_year !== b.birth_year) return "distinct";
  return digits(a.phone) !== "" && digits(a.phone) === digits(b.phone) && a.sex === b.sex ? "merge" : "review";
}

const RANK: Record<string, number> = { ehr: 3, northstar: 2, claims: 1 };
/** Newest event first; ties by source rank, then content hash. Total order, so deterministic. */
const newer = (a: SourceVersion, b: SourceVersion) =>
  b.eventTime.localeCompare(a.eventTime) || (RANK[b.source] ?? 0) - (RANK[a.source] ?? 0) ||
  a.payload.member_id.localeCompare(b.payload.member_id) || b.hash.localeCompare(a.hash);

export function buildGolden(tenant: string, versions: SourceVersion[], claims: Claim[], outcomes: Outcome[]): { golden: Golden[]; reviews: Review[] } {
  const history = new Map<string, SourceVersion[]>();
  for (const v of versions) {
    const key = `${v.source}|${v.payload.member_id}`;
    history.set(key, [...(history.get(key) ?? []), v]);
  }
  const current = [...history.values()].map((h) => [...h].sort(newer)[0]!).sort((a, b) =>
    a.payload.member_id.localeCompare(b.payload.member_id) || a.source.localeCompare(b.source));

  const parent = current.map((_, i) => i);
  const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i]!)));
  const reviews: Review[] = [];
  for (let i = 0; i < current.length; i++)
    for (let j = i + 1; j < current.length; j++) {
      const a = current[i]!.payload, b = current[j]!.payload;
      const verdict = a.member_id === b.member_id ? "merge" : compare(a, b);
      if (verdict === "merge") parent[find(j)] = find(i);
      else if (verdict === "review") reviews.push({ a: a.member_id, b: b.member_id, reason: "same name and birth year; phone or sex differ" });
    }
  const clusters = new Map<number, SourceVersion[]>();
  current.forEach((v, i) => clusters.set(find(i), [...(clusters.get(find(i)) ?? []), v]));

  const golden = [...clusters.values()].map((members): Golden => {
    const sorted = [...members].sort(newer);
    const top = sorted[0]!.payload;
    const ids = [...new Set(members.map((m) => m.payload.member_id))].sort();
    const pick = <K extends keyof MemberPayload>(k: K) =>
      (sorted.find((m) => m.payload[k] != null && m.payload[k] !== "")?.payload[k] ?? null) as MemberPayload[K] | null;
    const closed = new Set(claims.filter((c) => c.note === "closes_gap" && ids.includes(c.member_id)).map((c) => c.code));
    const gaps = [...new Set(members.flatMap((m) => m.payload.open_gaps))].sort();
    const contacts = [
      ...members.map((m) => ({ at: m.payload.last_contact_at, outcome: m.payload.last_contact_outcome })),
      ...outcomes.filter((o) => ids.includes(o.member_id)).map((o) => ({ at: o.contacted_at, outcome: o.outcome })),
    ].filter((c): c is { at: string; outcome: string | null } => !!c.at)
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || String(a.outcome).localeCompare(String(b.outcome)));
    const opts = members.map((m) => parseOptOut(m.payload.outreach_opt_out));
    // Death is sticky across every version ever seen, so a stale or partial resend cannot undo it.
    const deaths = members.flatMap((m) => history.get(`${m.source}|${m.payload.member_id}`)!.map((v) => v.payload.deceased_date))
      .filter((d): d is string => !!d).sort();
    return {
      golden_id: `g_${sha(`${tenant}|${ids[0]}`).slice(0, 16)}`,
      source_ids: ids, first_name: top.first_name, last_name: top.last_name, sex: top.sex, birth_year: top.birth_year,
      preferred_language: pick("preferred_language"), phone: pick("phone"), care_manager: pick("care_manager"),
      risk_tier: top.risk_tier,
      open_gaps: gaps.filter((g) => !closed.has(g)), closed_by_claim: gaps.filter((g) => closed.has(g)),
      last_contact_at: contacts[0]?.at ?? null, last_contact_outcome: contacts[0]?.outcome ?? null,
      opt_out: opts.includes("yes") ? "yes" : opts.includes("unknown") ? "unknown" : "no",
      deceased_date: deaths[0] ?? null,
      conflicts: (["care_manager", "risk_tier", "phone"] as const).filter((k) => new Set(members.map((m) => m.payload[k])).size > 1),
    };
  });
  return { golden: golden.sort((a, b) => a.golden_id.localeCompare(b.golden_id)), reviews };
}

export const isContactable = (g: Golden) => !g.deceased_date && g.opt_out !== "yes";

/** Whole weeks since last logged contact, capped at 12. Never contacted counts as 12. */
export function weeksSince(at: string | null, now: Date): number {
  if (!at) return 12;
  return Math.min(12, Math.max(0, Math.floor((now.getTime() - Date.parse(at)) / 604_800_000)));
}
export const priority = (g: Golden, now: Date) => g.risk_tier * g.open_gaps.length + weeksSince(g.last_contact_at, now);

export function worklist(members: Golden[], now: Date) {
  return members.filter((g) => isContactable(g) && g.open_gaps.length > 0)
    .map((g) => ({
      ...g, priority: priority(g, now),
      flags: [...(g.opt_out === "unknown" ? ["consent_unknown"] : []), ...(g.last_contact_outcome === "wrong_number" ? ["verify_phone"] : [])],
    }))
    .sort((a, b) => b.priority - a.priority || b.risk_tier - a.risk_tier || a.golden_id.localeCompare(b.golden_id));
}

/** Calendar date where the members live, so "today" does not flip in the middle of the afternoon. */
export const localDate = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles" }).format(d);

/** Days from today to 31 December, the end of the measure year. */
export function daysLeftInMeasureYear(now: Date): number {
  const today = localDate(now);
  return Math.round((Date.parse(`${today.slice(0, 4)}-12-31`) - Date.parse(today)) / 86_400_000);
}

/** Deadline-weighted call list. Built from the worklist, so the same exclusions apply; scored on read, so never stale. */
export function todaysList(members: Golden[], now: Date, weight = 1.5, size = 20) {
  const daysLeft = daysLeftInMeasureYear(now);
  const multiplier = daysLeft < 30 ? weight : 1;
  const today = localDate(now);
  const items = worklist(members, now)
    .filter((g) => !g.last_contact_at || localDate(new Date(g.last_contact_at)) !== today)
    .map((g) => ({ ...g, score: g.risk_tier * g.open_gaps.length * multiplier + weeksSince(g.last_contact_at, now) }))
    .sort((a, b) => b.score - a.score || b.risk_tier - a.risk_tier || a.golden_id.localeCompare(b.golden_id))
    .slice(0, size);
  return { date: today, days_left: daysLeft, deadline_multiplier: multiplier, items };
}

/** Returns a reason when a record cannot be trusted enough to ingest. */
export function validateMember(m: any): string | null {
  if (!m || typeof m !== "object") return "not an object";
  if (typeof m.member_id !== "string" || !m.member_id) return "missing member_id";
  if (typeof m.first_name !== "string" || typeof m.last_name !== "string") return "missing name";
  if (!Number.isInteger(m.birth_year)) return "bad birth_year";
  if (!Number.isInteger(m.risk_tier)) return "bad risk_tier";
  if (!Array.isArray(m.open_gaps) || !m.open_gaps.every((g: unknown) => typeof g === "string")) return "bad open_gaps";
  for (const k of ["last_contact_at", "deceased_date"])
    if (m[k] != null && Number.isNaN(Date.parse(m[k]))) return `bad ${k}`;
  return null;
}
