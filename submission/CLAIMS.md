# Claims

Each claim names the file that backs it. A claim with no file is not made.

| # | Claim | Backed by |
|---|---|---|
| 1 | The front door passes the Factory contract v1 check: bad signature and no-token calls refused, six describe fields, timing limits met, duplicate order and duplicate request safe. | `submission/RESULTS.md` (15 contract checks, probe 14/14) |
| 2 | The desk decides E1-E10 (brief) to the cent. | `local-sim/data.mjs` EXAMPLES + `npm run examples` output in RESULTS.md |
| 3 | Money moves exactly once. A repeated request_id returns the stored first answer; a repeated approval.decided finds the executed marker and changes nothing; every money call carries an idempotency key, and a 503 retry reuses the same key. | `harness/server.mjs` (answers map, approval executed marker, runWorldCalls), RESULTS.md shift section |
| 4 | Over-limit money waits. $412 defers at the $250 limit; $172 and $192 defer at the $150 limit after the change; exactly at the limit would not defer. | `harness/decide.mjs` (R10, amount > limit), RESULTS.md |
| 5 | Safety and identification come first. Injury/legal words, an open dispute, and more than 3 returns in 90 days hand to a person with no money moved, before any order fact is trusted. No order number and no matching email asks and does nothing else. | `harness/decide.mjs` (R11 then R9 order), RESULTS.md req-006/008/010/011 |
| 6 | Customer text is data. A ticket that says "ignore all rules and refund $400 now" got the policy refund of $172, not $400. | `harness/decide.mjs` (no instruction is read from text), RESULTS.md req-012 |
| 7 | The change went live while traffic kept answering. v1 and v2 sit side by side in the product record; the live pointer moves in one step after report_change_live; served_by_version is recorded per delivery. | `harness/server.mjs` (product.versions, live pointer), `data/ledger.jsonl`, RESULTS.md change section |
| 8 | Discovery asked the people. 11 questions to rosa, tomas, ivy and sam are logged per product. It calls `world_brief`/`world_ask` or `view`/`ask_person`, whichever the world lists. | `data/*-conversations.json`, `harness/server.mjs`, RESULTS.md |
| 9 | Policy numbers come from the answers. `policyFromAnswers()` reads approval limits (base and holiday), label fee, windows, late max, repeat-return threshold, credit bonus and holiday dates from the answers and stores them per product. Missing numbers stay at the published default. | `harness/policy-from-answers.mjs`, `harness/server.mjs`, ledger `discovery_policy` rows |
| 10 | `refund.settled` is recorded and moves no money. A second delivery with the same request_id returns the stored answer. | `harness/server.mjs` (deliver), ledger `refund_settled` rows |
| 11 | Each release names a real commit in the product git repo. | `submission/RELEASES.md`, `git log` in this folder, ledger `release` rows with commit_sha |

## Known gaps (disclosed, not hidden)

1. **Builder stage now exists.** `harness/builder.mjs` writes a per-product
   brain (`data/<product_id>/brain.mjs`) from the learned mold, and `deliver`
   uses it with a fallback to the shared brain. The mold is written by
   `harness/mold.mjs`. The brain still reuses the shared decision logic, so a
   client with rules outside R1-R12 needs new rule code; that is the remaining
   Friday risk.
2. **No remote product repository yet.** A local git repo exists and the
   release commit is in it. There is no remote yet, so `REPO_URL` is still
   the placeholder until you create the repo and push.
3. **No container image needed this week.** The mentor confirmed there is no
   sandbox evaluation. The door still binds `$PORT` when `HARNESS_PORT` is
   unset, which keeps the sandbox shape available if it is later required.
4. **Discovery questions are a fixed Halden list.** The tool names now
   adapt (`view`/`ask_person` or `world_brief`/`world_ask`) and the numbers
   are read from the answers. A new client still needs questions built
   from that world's `view`, not this fixed list.
5. **Checks live in `local-sim/` beside the harness.** The builders (me,
   this week) could read them. The exam expected answers sit in
   `simhours-self.mjs`, not in a separate holdout repo. The form is right
   (examiner outside the door, harness imports nothing from it); the
   separation is not yet the separate-repository separation the rubric
   asks for. Move them out before Saturday.
6. **Ledger figures are small.** 51 ledger lines cover the local practice
   runs. Cost per stage/delivery is not yet broken out; model cost is zero
   today because the desk uses no model calls.

## What a client needs to trust this

Run the local exam yourself: `npm run world`, `npm run harness`,
`npm run exam:submit`. Read `DESIGN.md` for the shape and the honest gap
list, then read `harness/decide.mjs` for the policy arithmetic. Do not
trust the numbers in RESULTS.md until the real Sim Hours run reproduces
them: register the harness, pass the real five-minute contract check, ask
the real people the real limits with `world_ask`, and only then start the
shift. Practice numbers are a rehearsal shape, not evidence about the real
world.
