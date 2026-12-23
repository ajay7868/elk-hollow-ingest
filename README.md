# elk-hollow-ingest

Idempotent ingest-and-merge service for golden member records and care-manager worklists. **All data is synthetic.**

## Run

```bash
npm ci
export DATABASE_URL=postgres://user:pass@localhost:5432/elk
SEED_ON_START=true DEMO_MODE=true INGEST_KEY=<choose> npm run build && npm start
TEST_DATABASE_URL=$DATABASE_URL npm test   # the end-to-end test truncates tables: use a scratch database
```
Docker: `docker build -t elk .` then `docker run -p 3000:3000 -e DATABASE_URL=... elk`. Render: deploy `render.yaml` as a Blueprint.

## Try it

```bash
BASE=https://<host>
TOKEN=$(curl -s -XPOST $BASE/v1/sessions -d '{"demo":true}' | jq -r .token)
curl -H "Authorization: Bearer $TOKEN" $BASE/v1/members/SYN-M-049078
curl -H "Authorization: Bearer $TOKEN" "$BASE/v1/care-managers/Huang%20J./worklist?gap=CBP"
```

| Route | Purpose |
|---|---|
| `GET /` `/healthz` `/readyz` `/metrics` | Status (counts, last ingest), health, readiness, metrics |
| `POST /v1/sessions` | Session token, 15-minute idle timeout |
| `GET /v1/members?care_manager=&gap=` | Search and filter |
| `GET /v1/members/:id` | Lookup by golden or source ID |
| `GET /v1/care-managers/:name/worklist` | Prioritised worklist |
| `GET /v1/care-managers/:name/today` | Today's 20, deadline-weighted |
| `POST /v1/members/:id/outcomes` | Log contact: `{outcome, contacted_at}`, optional `Idempotency-Key` |
| `POST /v1/ingest/members?source=` `/v1/ingest/claims` | Ingest (ingest role) |
| `GET /v1/match-reviews` | Possible duplicates for a human |

## Choices
- **Node + TypeScript, `node:http`, one dependency (`pg`).** Small surface to review.
- **Postgres.** Transactions make replay safety and tenant scoping simple.
- **Auth.** Service keys for jobs and agents; idle-expiring sessions for people (shared workstations). The demo session exists only so reviewers can try synthetic data; turn `DEMO_MODE` off otherwise. It can log outcomes.
- **Tenancy.** Tenant comes from the credential, never from the request; every query filters on it.

## Rules
- **Replay:** source versions are append-only and keyed by content hash. Golden records are a pure function of that set, so order and repeats do not matter.
- **Merge:** same last name, nickname-mapped first name, birth year, sex and phone. Name and birth year alone goes to review. A false merge is worse than a duplicate.
- **Conflicts:** newest event time, then source rank. **Exceptions for safety:** any source's current opt-out wins, and a death date is never undone by another version.
- **Opt-out:** `n/no/false/0` mean no, blank is `consent_unknown` (listed, flagged), anything else is opted out.
- **Priority:** `risk_tier × open gaps + weeks since last contact (max 12; never = 12)`. Deceased, opted-out and gap-free members are excluded.

## Today's 20
Under 30 days to 31 December: `risk_tier × open gaps × 1.5 + weeks since contact`. Same exclusions as the worklist, plus members already contacted today (America/Los_Angeles). Wrong numbers and unknown consent stay, flagged. Scored on read, so nothing is stale. `DEADLINE_WEIGHT=1` rolls the weighting back.

## Data issues found
| Issue | Handling |
|---|---|
| Same person under two IDs, 3 pairs (Walt/Walter, Peggy/Margaret) | Merged; care-manager disagreement listed in `conflicts` |
| Same names with different birth years; shared phones | Kept separate |
| Opt-out coded `TRUE, Y, yes, 1, N, no, 0, ""` | Normalised as above |
| Deceased members with open gaps (3) | Never on a worklist; outcome logging refused |
| Claims close gaps after the 2026-12-16 snapshot | Gap removed; informational claims ignored |
| No per-record update time | Snapshot date used as event time |
| Null last contact, `wrong_number` | Weeks = 12; flagged `verify_phone` |

## Assumptions
Tier 4 is highest risk. A `closes_gap` claim stays closed even if a later snapshot still lists the gap (claims lag). Corrections arrive as newer versions; there are no deletes.

The files in `data/` were re-serialised from the test page's previews, not downloaded: same fields and values (both member pages verified by checksum), not byte-identical.

## Cut
No scheduled puller or 429 handling (files are pushed or seeded), no practice filter (the data has no practice field), no retention job, no match-review resolution UI, no rate limiting. Merging rebuilds the whole tenant; see [ARCHITECTURE.md](ARCHITECTURE.md).

## AI usage
See the submission note.
