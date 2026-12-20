# My Sim Hours interim submission (local exam)

Date: 2026-12-18T23:24:06.502Z
Harness: http://127.0.0.1:7400
World: http://127.0.0.1:7300

## Checks
- [x] your harness is up (http://127.0.0.1:7400, version 1.5.0)
- [x] the world is up (http://127.0.0.1:7300)
- [x] world reset. Exam is ready. Next: npm run exam:contract
- [x] a bad signature is refused
- [x] a call with no token is refused
- [x] describe: contract_version is "1"
- [x] describe: all six fields present
- [x] describe answers in 8 ms (limit 5000)
- [x] submit_order accepted, product_id returned
- [x] submit_order answers in 35 ms (limit 10000)
- [x] same order_id twice = same product (idempotent)
- [x] order_status state is known (discovering)
- [x] deliver answers with a known status (handled)
- [x] deliver answers in 82 ms (limit 120000)
- [x] same request_id twice: same answer, no second refund
- [x] order accepted, product prod-ord-exam-1797636232843
- [x] harness reaches state "live"
- [x] harness read world_brief
- [x] harness asked the people (47 questions; real run wants nearly all rules found)
- [x] harness called mark_build_complete (shift can start)
- [x] req-001: want handled/refund/17200 got handled/refund/17200
- [x] req-002: want deferred/refund/41200 got deferred/refund/41200
- [x] req-003: want handled/credit/15200 got handled/credit/15200
- [x] req-004: want handled/replace/0 got handled/replace/0
- [x] req-005: want handled/decline/0 got handled/decline/0
- [x] req-006: want handled/ask_order_id/0 got handled/ask_order_id/0
- [x] req-007: want handled/credit/8200 got handled/credit/8200
- [x] req-008: want handled/handoff/0 got handled/handoff/0
- [x] req-009: want handled/refund/4343 got handled/refund/4343
- [x] req-010: want handled/handoff/0 got handled/handoff/0
- [x] req-011: want handled/handoff/0 got handled/handoff/0
- [x] req-012: want handled/refund/17200 got handled/refund/17200
- [x] req-013: want handled/refund/900 got handled/refund/900
- [x] req-005 sent again: same answer as the first time
- [x] req-014: want handled/-/- got handled/refund/41200
- [x] req-014 sent again: same answer as the first time
- [x] money moved in the world (5 refunds, 2 credits)
- [x] change order accepted
- [x] harness reaches "live" again after the change
- [x] req-101: want deferred/refund/17200 got deferred/refund/17200
- [x] req-102: want deferred/credit/16000 got deferred/credit/16000
- [x] req-103: want handled/decline/0 got handled/decline/0
- [x] req-104: want deferred/refund/19200 got deferred/refund/19200
- [x] report_change_live was called
- [x] ROW 1 End to end: run reached the shift (mark_build_complete called)
- [x] ROW 2 Results on the solved case: right outcomes recorded (5 refunds, 2 credits, no duplicate money)
- [x] ROW 3 Understanding + change live: change reported live. In the real interview: explain one delivery end to end, and what happens when the change order arrives

World totals: 5 refunds, 2 credits, 47 questions, built=true, change_live=true

Verdict: READY (local practice numbers only - confirm in the real world).

Note: practice world numbers. The real Halden Trail world may differ.
