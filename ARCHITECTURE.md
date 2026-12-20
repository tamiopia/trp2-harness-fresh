# Architecture: file by file

This file says what lives where and why. `DESIGN.md` says why the harness
works this way. This file says where each file belongs.

## 1. The tree today

```
trp2-verified-delivery-harness/
├─ README.md                 How to run it
├─ package.json              Every command, one place
├─ DESIGN.md                 The design: front door, mold, gate, deploy, gaps
├─ ARCHITECTURE.md           This file: the file map
│
├─ harness/                  THE SUBMISSION. Only this ships.
│  ├─ server.mjs             http server + MCP door + stages + deliveries
│  ├─ decide.mjs             Pure brain: rules R1-R12, no clock, no network
│  ├─ desk.mjs               Learned-desk brain engine (deterministic)
│  ├─ builder.mjs            Mold + brain builder (model or template)
│  ├─ mold.mjs               Mold writer
│  ├─ model.mjs              Model gateway calls
│  ├─ facts.mjs              Transient answer detection
│  ├─ policy-from-answers.mjs  Learned policy parser
│  ├─ smoke.mjs              Gate checks (11 checks)
│  ├─ facts.mjs              Transient error detection
│  ├─ sign.mjs               HMAC make/check
│  ├─ mcp-client.mjs         MCP client for the world
│  ├─ relay.mjs              Relay polling
│  ├─ persist.mjs            State save/load
│  ├─ text.mjs               Text helpers
│  └─ (no imports from local-sim/)
│
├─ local-sim/                Practice world. Never imported by harness/.
│  ├─ world-ai.mjs           Larkspur world with AI people
│  ├─ ai-shift.mjs           Shift runner
│  └─ sign.mjs               HMAC copy
│
├─ data/                     Run output, generated.
│  ├─ ledger.jsonl           One line per stage, order, check, release
│  └─ <product>-conversations.json
│
└─ submission/               Evidence
   ├─ RESULTS.md
   ├─ CLAIMS.md
   ├─ RELEASES.md
   └─ deliveries.jsonl
```

## 2. The rules that keep it clean

1. **`harness/` is the product.** If a file is not needed to serve the
   front door, it does not go in `harness/`. The submission is this folder.
2. **`harness/` never imports from `local-sim/`.** The examiner and its
   expected answers are a holdout. One import would leak them into the
   builders' reach. Check it with:
   `grep -rn "from '.*local-sim" harness/ || echo CLEAN`
   (Comments mention it. An `import` must never.)
3. **`data/` is output, not source.** The harness writes it. Nothing in it
   is edited by hand. It can be deleted and rebuilt by running the exam.
4. **`submission/` is evidence, not code.** Every line there must trace to
   a file or a run. A number with no file behind it must not be written.
5. **One job per file.** A file over about 300 lines is a smell. Split it.
6. **The brain is pure.** `decide.mjs` reads no clock and makes no network
   call. The door fetches the facts and passes them in. That is what makes
   the same ticket give the same answer every time.
7. **Secrets come from env vars only.** `FACTORY_SECRET`, `HARNESS_PORT`.
   No secret is written into a file or returned by a tool.

## 3. Where a new file goes

| You are adding | Put it in |
|---|---|
| A new MCP tool | `harness/server.mjs` now; `harness/tools/` when it grows |
| A new policy rule | `harness/decide.mjs`, and a case in `smokeChecks()` |
| A stage (discover, build, gate, deploy) | `harness/stages/` when split out |
| A helper used by both door and brain | `harness/lib/` |
| A world call | `harness/mcp-client.mjs` callers, never inline fetch |
| A practice ticket or answer | `local-sim/data.mjs` |
| A new check on the harness | `local-sim/simhours-self.mjs` |
| A claim about the harness | `submission/CLAIMS.md` with its file |
| A design reason | `DESIGN.md` |

## 4. The split I would make next (Friday shape)

`harness/server.mjs` does six jobs today. That is fine for the interim and
too much for Friday. The clean split, when the door grows:

```
harness/
├─ server.mjs          http, auth, jsonrpc dispatch only      (~150)
├─ tools/
│  ├─ describe.mjs     the six describe fields
│  ├─ orders.mjs       submit_order, order_status
│  └─ deliver.mjs      deliver, approval.decided
├─ stages/
│  ├─ discover.mjs     world_brief + the questions
│  ├─ build.mjs        the mold and the app for this product
│  ├─ gate.mjs         the checks that must pass first
│  └─ deploy.mjs       blue-green: new version beside old, switch
├─ brain/
│  ├─ decide.mjs       pure decisions
│  └─ policy.mjs       limits, fees, the holiday change
└─ lib/
   ├─ sign.mjs         HMAC
   ├─ mcp-client.mjs   world calls with retry
   ├─ ledger.mjs       one append-only writer
   └─ store.mjs        orders, products, answers, pending
```

Do not do this split before the Wednesday interim. The door passes 47/47
now. Move files after the interim, one module at a time, and run
`npm run exam:submit` after each move. A move that leaves the exam green
is safe; a move that does not is reverted.

## 5. How the pieces talk

```
Sim Hours ──signed POST /mcp──> harness/server.mjs
                                     │
                    ┌────────────────┼─────────────────┐
                    ▼                ▼                 ▼
             describe/submit    decide.mjs        mcp-client.mjs
             order_status       (pure rules)           │
                    │                                  ▼
                    ▼                            world tools
              data/ledger.jsonl              (helpdesk, payments,
              data/*-conversations.json       team chat, mark_build)
```

One direction only. The door calls the brain and the world. The brain calls
nothing. The world calls nothing. That is why a delivery can be replayed and
get the same answer.
