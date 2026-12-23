import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGolden, canonical, parseOptOut, priority, sha, weeksSince, worklist, type MemberPayload, type SourceVersion } from "../src/domain.js";

const base: MemberPayload = {
  member_id: "A", first_name: "Walter", last_name: "Test", sex: "F", birth_year: 1958, preferred_language: "en",
  phone: "(602) 555-0100", care_manager: "Dube N.", risk_tier: 3, open_gaps: ["COL-E"], last_contact_at: null,
  last_contact_outcome: null, outreach_opt_out: "N", deceased_date: null,
};
const v = (p: Partial<MemberPayload>, eventTime = "2026-12-16T00:00:00Z"): SourceVersion => {
  const payload = { ...base, ...p };
  return { source: "northstar", eventTime, hash: sha(canonical(payload)), payload };
};
const build = (versions: SourceVersion[], claims: any[] = [], outcomes: any[] = []) => buildGolden("t1", versions, claims, outcomes).golden;

test("replaying and reordering inputs gives the same result", () => {
  const a = v({}), b = v({ member_id: "B", first_name: "Walt", outreach_opt_out: "Y" }), c = v({ risk_tier: 4 }, "2026-12-20T00:00:00Z");
  assert.deepEqual(build([a, b, c]), build([c, c, b, a, a, b]));
});
test("merges by event time, not arrival order", () => {
  const [g] = build([v({ risk_tier: 4 }, "2026-12-20T00:00:00Z"), v({ risk_tier: 1 }, "2026-12-01T00:00:00Z")]);
  assert.equal(g!.risk_tier, 4);
});
test("nickname duplicates merge and the opt-out wins", () => {
  const g = build([v({}), v({ member_id: "B", first_name: "Walt", outreach_opt_out: "TRUE" })]);
  assert.equal(g.length, 1);
  assert.equal(g[0]!.opt_out, "yes");
  assert.equal(worklist(g, new Date()).length, 0);
});
test("different birth year never merges; different phone goes to review", () => {
  assert.equal(build([v({}), v({ member_id: "B", birth_year: 1970 })]).length, 2);
  const r = buildGolden("t1", [v({}), v({ member_id: "B", phone: "(602) 555-0199" })], [], []);
  assert.equal(r.golden.length, 2);
  assert.equal(r.reviews.length, 1);
});
test("death survives an older or partial resend", () => {
  const [g] = build([v({ deceased_date: "2026-11-25" }, "2026-12-01T00:00:00Z"), v({}, "2026-12-20T00:00:00Z")]);
  assert.equal(g!.deceased_date, "2026-11-25");
  assert.equal(worklist([g!], new Date()).length, 0);
});
test("closing claim removes the gap once, informational claim does not", () => {
  const claim = { member_id: "A", code: "COL-E", service_date: "2026-12-17", received_date: "2026-12-19", note: "closes_gap" };
  assert.deepEqual(build([v({})], [claim, claim])[0]!.open_gaps, []);
  assert.deepEqual(build([v({})], [{ ...claim, note: "informational" }])[0]!.open_gaps, ["COL-E"]);
});
test("opt-out encodings, unknown values fail closed", () => {
  for (const x of ["Y", "yes", "TRUE", "1", "stop"]) assert.equal(parseOptOut(x), "yes");
  for (const x of ["N", "no", "0"]) assert.equal(parseOptOut(x), "no");
  assert.equal(parseOptOut(""), "unknown");
});
test("priority = tier x gaps + capped weeks", () => {
  const now = new Date("2026-12-23T00:00:00Z");
  assert.equal(weeksSince(null, now), 12);
  assert.equal(weeksSince("2025-01-01T00:00:00Z", now), 12);
  assert.equal(weeksSince("2026-12-09T00:00:00Z", now), 2);
  const [g] = build([v({ risk_tier: 4, open_gaps: ["CBP", "COL-E"], last_contact_at: "2026-12-09T00:00:00Z" })]);
  assert.equal(priority(g!, now), 10);
});
