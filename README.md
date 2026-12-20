# TRP2 Week 2 — local practice kit

This runs a fake Sim Hours world and a front door on your machine. You test
everything here before Friday. Nothing here touches the real run.

## What is here

| File | What it does |
| --- | --- |
| `local-sim/world.mjs` | Fake Sim Hours world. MCP server with the four people, the clock, the help desk, payments and chat. |
| `local-sim/simhours.mjs` | Plays Sim Hours: sends signed orders and deliveries, and checks your answers. |
| `local-sim/data.mjs` | The practice brief, answers, ten examples and one shift. My copy, not the real one. |
| `local-sim/sign.mjs` | Makes and checks the `X-SimHours-Signature` header. |
| `harness/server.mjs` | The front door: `describe`, `submit_order`, `order_status`, `deliver`. |
| `harness/decide.mjs` | The decision for one ticket. **You write this.** |
| `ARCHITECTURE.md` | The file map: what lives where, and the rules that keep it clean. |

## Run it

Open three terminals in this folder.

```bash
npm run world      # terminal 1: the world on port 7300
npm run harness    # terminal 2: your front door on port 7400
npm run probe      # terminal 3: the contract check
```

Then:

```bash
npm run examples   # the ten worked examples
npm run run        # the full shift and the change order
```

Look at the world after a run: `http://127.0.0.1:7300/state`.
Look at your own decisions: `http://127.0.0.1:7400/ledger`.

## The build order (do it in this order)

1. **Read the wire.** Run `npm run world`, then in a browser open
   `http://127.0.0.1:7300/tools`. That is the tool list Sim Hours expects you
   to call. Say out loud what each one does.
2. **Signature.** Read `local-sim/sign.mjs`. Then run `npm run harness` and
   `npm run probe`. The first two lines must say the bad signature and the
   missing token are refused. If they do not, the door is open to anyone.
3. **`describe`.** Open `http://127.0.0.1:7400/mcp` in a REST client, or read
   `harness/server.mjs`. Find the six fields. Know why `contract_version` is
   `"1"`, not `1`.
4. **`submit_order`.** Read `submitOrder()`. Two things to understand: it
   answers at once and works later, and the same `order_id` gives one product.
   The probe checks both.
5. **`order_status`.** Follow one order in `processOrder()` from `queued` to
   `live`. Run `npm run run` and watch the states change in the log.
6. **`deliver` and the store.** Read `deliver()` in `harness/server.mjs`.
   The `answers` map is the idempotency store. It keeps the first answer for a
   `request_id` and returns it again. Remove that check and run the probe
   again: you will see the duplicate test fail. Put it back.
7. **The rules.** Fill in `harness/decide.mjs`. One rule at a time. Run
   `npm run examples` after each one. E6 works already; copy its shape.
8. **The change.** After `npm run run` passes, open `http://127.0.0.1:7300/state`
   and check `refunds`, `credits` and `change_live`. A 200 dollar refund after
   the change must wait for approval, because the limit is 150.
9. **Break it on purpose.** Send a stale `t` in the signature. Send the same
   `deliver` twice with the same `request_id` and look at `answers`. Do this
   until you can say what happens, in one sentence each.
10. **Write it down.** Copy the run output into `RESULTS.md` and your questions
    into `conversations/`. The rubric gives marks for saying what you found and
    what is still a default.

## Keep the difference clear

The practice world is my reading of the doc summary. The real Halden Trail world
has the real numbers. Before the real run, ask the real people with `world_ask`
and check the limits yourself. Do not carry a practice number into the real run.
