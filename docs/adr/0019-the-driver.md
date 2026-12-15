# ADR 0019 — the driver: one long-lived process is the node's only hands

Date: 2026-12-14 · Ships: PR "the driver"

## Decision

Every command that touches a **node** — anything that can open a pane
and run an agent in it — is issued by one long-lived process, **the
driver** (`bin/driver`, `src/driver/`), and spelled in one
**registration** (`<home>/nodes.toml`, else the built-in default). The
door and the engines never dial a node, and never book a pane dead on
their own.

Three jobs, three owners:

| job | owner |
|---|---|
| decide what should happen | the engine |
| record what was decided and what was observed | the store |
| act on the node, and report what the node said | the driver |

A pane is **gone** only when the node stopped listing it. A node that
could not be asked answers **unknown** — never a death.

## Why

- `whl abort` on a job whose program was already dead closed nothing:
  the decline arm retired no pane. On 2026-12-10, 106 job records read
  `running` with no process behind them [measured].
- When the pane registry (`shep`) refused a retire, abort booked the
  pane dead anyway. #119 made that a loud line; the pane still lived.
- The kill asked a registry that can lose a pane, and booked from
  intent. The registry's own spawn path books no pane id, so some
  panes had nothing to close by.
- The only component that knew a job's fleet was the job's own program
  — exactly what is dead when a kill is needed.

## Consequences

- `whl abort` writes a request into the store (`<home>/node-work/`),
  starts a driver if none is live, waits up to 10 s, and books only
  what the driver observed. A pane the node did not confirm stays
  alive on the record and is named on stderr; the exit is 1.
  `whl abort --all` runs the same law over every running Job.
- The driver outlives Jobs. One per home: `<home>/driver.json` is a
  claim that beats every 2 s and is stale after 15 s. It starts on
  demand, and stops by itself when its home is deleted. Its log is
  `<home>/driver.log`.
- `AGENTIC_OS_DRIVER=0` opts out. The test lane sets it, so no test
  leaves a driver behind.
- `audit`, `sweep` and `doctor` ask the node through the driver (a
  `look`), so the door reads no registry at all. A registry can list
  panes the node no longer has: on 2026-12-14 all 55 of its rows were
  ghosts, and its header lines read as 106 panes more.
- A name is the identity, not a pane id: an id that now hosts another
  agent is a stranger's pane and is spared.
- `abort` asks about **every pane the job ever booked**, not only the
  open ones. Aborts that booked from intent left panes `died` that the
  node still lists (measured 2026-12-14: three review jobs, nine panes,
  receipt `panesRemaining: 0`). A pane the record calls dead is matched
  by name only — its id may belong to someone else now — and one the
  node still lists after the close is booked back alive (`pane.alive`).
- Not in this PR, each its own: the Rail's own pane work (record,
  spawn, retire, prune, verify, wake queue), the rebirth retire in
  `levy.ts` and the front-door spawn argv still use the pane registry;
  the Rail still holds the store's bookkeeping, the window layout and
  the permission judge.
