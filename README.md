# oc-timebudget

**OC Time Budget Plugin** — give [OpenCode](https://opencode.ai) agents deadline-aware guidance without repeating a countdown on every model call. Start a budget with `/timebox 30m --reminders 6`; the plugin plans predictive reminders from real timing observations and injects the full `[TIME BUDGET]` notice **only when a scheduled reminder — or the optional final expiration notice — is due**.

Between reminders the plugin stays silent in the model request while still collecting timing observations and advancing/persisting the schedule on every inference. It adds **zero extra LLM calls**, never persists countdowns into conversation history, and keeps the existing prompt cache prefix intact.

Built for **OpenCode V2** (CLI and Desktop), with an adapter for **OpenCode V1**.

```
[TIME BUDGET]
Automatic notice from the OpenCode host, computed from the system clock just before this model call. This is not a user message.
Allocated: 30m
Elapsed: 1m 58s
Remaining: 28m 02s
Budget consumed: 6.6%
Deadline: 2026-12-22 18:00:00 UTC+01:00 (2026-12-22T17:00:00.000Z)
Reminder: 2 of 6 delivered — ideal remaining 25m; actual remaining 28m 02s; 990ms early
Phase: normal pace

Adapt your strategy to the remaining time. Work normally and keep the deadline in mind; aim for a complete, verified result without rushing yet.
```

That notice is injected **once per due reminder**. With `expirationNotice: true`, the first inference at or after the deadline additionally receives one notice containing:

```
Expiration: final time-budget expiration notice (outside the scheduled reminder count)
```

A due regular reminder and the expiration notice can share the same injected notice. Inferences where nothing is due receive no `[TIME BUDGET]` text at all; they still fold timing observations into the session's schedule and persist the updated statistics.

## Why it behaves well

- **Injection only when due.** The shared engine (`src/engine.ts`) runs on every inference and always drains pending observations and saves the updated schedule. It returns a rendered notice only when the planner actually delivers a reminder or the optional expiration notice fires. For example, 20 quick inferences immediately after `/timebox 30m --reminders 6` produce **1** countdown injection (the initial reminder) and **19** silent requests, while `stats.interval.n` still reaches 19.
- **Zero extra LLM calls.** Everything is computed inside OpenCode's native pre-dispatch hooks (`ctx.session.hook("context")` in V2; `experimental.chat.messages.transform` in V1). V2 `/timebox` commands update local state directly and never prompt the model.
- **Never accumulates in history.** Injection edits only the outgoing model request. Conversation storage is untouched, so a long session never accumulates countdown messages.
- **Late in the prompt, cache-friendly.** The notice is the very last message of the request only when injected, and the latest persisted message keeps the conversation's cache breakpoint. Static tools, system prompt and conversation history stay cacheable; only the small volatile notice is uncached.
- **Real clock, not model estimates.** Elapsed/remaining/percentage are computed from `Date.now()` and are durable across compaction and app restarts.
- **Explicit activation.** Creating a session or launching OpenCode starts no timer. Only `/timebox <duration>` starts one.
- **Predictive scheduled reminders.** `/timebox 30m --reminders 6` plans milestones at remaining 30m, 25m, 20m, 15m, 10m and 5m. The scheduler measures model durations, tool durations, parallel vs sequential tool phases and actual inter-inference intervals, then predicts when the next inference will occur. It delivers a reminder early when waiting would produce a larger absolute timing error, or waits when the next inference is predicted to be closer to the target. The proven prediction weights are unchanged: 75% inter-inference interval / 25% model + tool components, recent-weighted EWMA statistics, uncertainty nudging predictions earlier, and late error weighted 1.25× relative to early error.
- **Per-session schedules and statistics.** The durable record stores `reminderCount` and a `schedules` map keyed by session ID. The main agent and every subagent own independent reminder progress, delivered/skipped indices and rolling statistics. A subagent cannot consume the main agent's milestones, and its timings never pollute the main agent's stats.
- **Subagents inherit the timer, not the schedule.** A child session without its own record shares its nearest ancestor's start time, allocation and absolute deadline (including extensions), but starts its own fresh schedule and stats under its own session ID. Its notice includes `Timer: inherited from parent session <id>`.
- **Local, reversible cancellation.** `/timebox cancel` always acts locally. Cancelling an owned timer removes that record and writes a local tombstone so the session does not immediately fall back to an inherited parent timer. Cancelling an inherited timer writes only the child's tombstone; the parent is untouched. Tombstones also stop inheritance for descendants until that session starts/extending its own budget.
- **No 15-minute interval discard.** Legitimate long-running inter-inference intervals are kept in full; only clock regressions are ignored. Execution boundaries (V2 execution-end events, V1 `chat.message` turn boundaries) separate idle gaps between turns.
- **Compaction- and restart-safe.** Timer, per-session reminder progress, expiration-delivery state and rolling statistics live in persistent storage. Compaction and server restarts leave them intact, and already delivered reminders are never re-delivered.
- **V1 concurrency-safe storage.** Every V1 state-file read and modification runs under a short-lived exclusive lock file; writes use a unique temporary file and atomic rename (with retry/fallback). Concurrent V1 operations do not lose updates or observe partial JSON.
- **Guidance by default, optional hard stop.** Default mode never restricts tools. Set `"hardStop": true` to reject tool calls once the budget reaches 100%; tools resume as soon as the budget is extended or reset.

## Install

### OpenCode V2 (CLI and Desktop)

Install globally with OpenCode's plugin manager:

```sh
opencode plugin add github:wodnerpie/oc-timebudget
```

This resolves the package from GitHub, installs it, and adds it to your global `opencode.json`. Both the CLI and the Desktop app read the global configuration. Later, `opencode plugin update` checks for a newer commit.

Or add it to your global `~/.config/opencode/opencode.json(c)` yourself:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["github:wodnerpie/oc-timebudget"]
}
```

To pass options, use the object form:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "github:wodnerpie/oc-timebudget",
      "options": {
        "reminders": 6,
        "expirationNotice": false,
        "thresholds": { "prioritize": 50, "verify": 80, "finalize": 95 },
        "hardStop": false,
        "timezone": "local",
        "inheritToSubagents": true
      }
    }
  ]
}
```

Other ways to load the same package:

- **Global auto-discovery** — clone or copy this folder into `~/.config/opencode/plugins/oc-timebudget`. OpenCode loads package directories found there with no config entry.
- **Local path** — `"plugins": ["E:/path/to/oc-timebudget"]` (or a project-relative path) in global or project `opencode.json(c)`.
- **Project-only** — copy the folder to `.opencode/plugins/oc-timebudget` inside a project.

> The npm registry package name `oc-timebudget` is currently unclaimed; install via GitHub or a local path until it is published. If published later, `opencode plugin add oc-timebudget@latest` will work the same way.

### OpenCode V1 (1.18.29+, separate adapter)

V1 uses `plugin` (singular) and takes a `[spec, options]` tuple:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    [
      "E:/path/to/oc-timebudget",
      { "timezone": "UTC", "reminders": 6, "expirationNotice": false, "hardStop": false }
    ]
  ]
}
```

A cloned copy of the repository works as the local path; the default export exposes both `setup` (V2) and `server` (V1).

## Commands

Type these in the OpenCode prompt. They work in the V2 CLI TUI and Desktop (both send the same `session.command` invocation to the server the plugin runs in).

| Command | What it does |
| --- | --- |
| `/timebox 30m --reminders 6` | Start a fresh budget of 30m with 6 scheduled reminders for this session (replaces any existing timer and clears a local cancellation tombstone). Without `--reminders`, the `reminders` option (default 6) is used. |
| `/timebox 3h` | Same as above using the default reminder count. |
| `/timebox extend 30m` | Add 30m to the current budget. Allocation and deadline both grow; consumed percentage is recomputed against the new allocation and unresolved milestones shift with the new allocation. Per-session reminder progress and statistics are preserved, and the session's local cancellation tombstone is cleared. An inheriting session gets its own independent copy of the timer. |
| `/timebox status` | Show remaining time, allocation, consumed percentage, deadline, phase and **this session's** reminder progress (delivered, skipped, next ideal remaining). |
| `/timebox cancel` | Cancel locally. Remove this session's owned timer and mark it locally so it cannot fall back to an ancestor; or, if the session inherited its timer, cancel only this session without touching the parent. Descendants of a cancelled session also stop inheriting through it. Starting or extending a new budget clears the local mark. |
| `/timebox` or `/timebox help` | Show usage, plus the current status if a budget is active. |

Reminder flag forms: `--reminders 6`, `--reminders=6`, `--reminders off`, `--no-reminders` (0 to 100 planned reminders; 0 disables scheduled reminders while timing observations and the optional expiration notice still work). The initial reminder is delivered on the first inference after activation that has an active schedule; with reminders off, no scheduled reminder notices are injected at all.

Durations accept `ms`, `s`, `m`, `h`, `d`, compound values (`1h 30m`, `1h30m`), decimals (`1.5h`), word forms (`2 hours 15 minutes`) and bare numbers as minutes (`/timebox 90`). Maximum is 365 days. `/timebox set 2h`, `/timebox add 15m`, `/timebox +30m`, `/timebox show`, `/timebox clear` and `/timebox off` also work as aliases. `--reminders` may only be used when setting a budget.

V2 command results appear immediately in the session timeline as a notice row and do **not** start a model turn. The command result text enters the conversation so the model learns about the change on its next turn; a `[TIME BUDGET]` notice is still only injected when a reminder or expiration is due.

Subagent note: `/timebox status` reports the inherited timer and **this session's** reminder progress (which starts fresh for a child). `/timebox extend` inside an inheriting session creates an independent copy for that session only. `/timebox cancel` there cancels only that session's inherited timer; the parent and siblings are unaffected. Running `/timebox cancel` in a session that owns its timer also prevents it from accidentally falling back to an ancestor's timer.

## Predictive reminder scheduling

### Ideal schedule

A budget of duration `A` with `N` reminders (`N ≥ 1`) has spacing `A / N` and `N` milestones at elapsed times

```
E_k = k * A / N        for k = 0 .. N-1
```

or equivalently at ideal remaining times `A - k * A / N`. Milestone 0 is the **initial reminder** at activation; the last sits one interval before the deadline.

| `/timebox 30m --reminders 6` | 1 | 2 | 3 | 4 | 5 | 6 |
| --- | --- | --- | --- | --- | --- | --- |
| Ideal elapsed | 0:00 | 5:00 | 10:00 | 15:00 | 20:00 | 25:00 |
| Ideal remaining | 30:00 | 25:00 | 20:00 | 15:00 | 10:00 | 5:00 |

The reminder travels in the full `[TIME BUDGET]` notice, and that notice is injected **only on the inference that delivers the reminder**:

```
Reminder: 2 of 6 delivered — ideal remaining 25m; actual remaining 28m 02s; 990ms early
```

`Remaining` and `actual remaining` always come from the real clock at that inference, never from the milestone. At most one scheduled reminder is delivered per inference. Inferences with no delivery and no expiration have no appends at all.

Optional final expiration (`expirationNotice: true`, default `false`) adds one expiry notice outside the `N` reminder count, delivered once per session schedule on the first inference at/after the deadline. It renders `Expiration: final time-budget expiration notice (outside the scheduled reminder count)` and can be combined with a due regular reminder in the same injected notice. The delivered flag is stored per session schedule and survives extensions/restarts.

### What is measured

Measurements start when `/timebox` activates the timer and are stored with the session's durable schedule. **Observations are collected on every inference even when no reminder is delivered.** With scheduled reminders disabled (`--reminders 0`), statistics and the optional expiration notice still work.

- **Inter-inference intervals (most important).** Start-to-start time between consecutive inference requests in the same execution, recorded at each `context` / transform hook call. Execution-end events (V1: `chat.message` turn boundaries) break the chain so idle time between user turns is never mistaken for a tool-loop interval. **There is no 15-minute cap:** long legitimate tool/model intervals are kept; only non-negative deltas are recorded (clock regressions are ignored).
- **Model inference durations.** V2 listens to `session.step.started` → `session.step.streamed` (fallback `session.step.ended` / `session.step.failed`) and measures dispatch-to-response duration. V1 reads completed assistant timestamps from `message.updated`.
- **Individual tool execution durations.** V2 and V1 `tool.execute.before` / `tool.execute.after` hooks time every tool call. Blocked hard-stop calls are not recorded as executed.
- **Parallel versus sequential tool executions.** A tool phase opens when the first active tool starts and closes when the last overlapping tool finishes. Phases are classified as parallel when maximum concurrency was at least 2 and sequential otherwise. Individual durations are summed for the tool-duration statistic, while wall time (`last end − first start`) is attributed to the inter-inference interval — so two 10s tools run in parallel contribute about 10s of wall time, not 20s.

All rolling statistics are exponentially weighted moving averages with `α = 0.35` (about 35% weight on the newest observation, 65% on history). Each statistic also tracks an EWMA of absolute deviation as its uncertainty; a first observation starts at 35% uncertainty. Statistics and schedules are **per session**: parent and subagents do not pool them.

### Prediction

- **With no inter-inference observation yet:** predicted interval = estimated model duration (EWMA, initially a 6s prior) + estimated tool wall time (EWMA, initially 0) + 300ms overhead; uncertainty = max(60% of the prediction, 3s).
- **Once intervals exist:** predicted interval is dominated by the inter-inference EWMA — 75% interval estimate + 25% component estimate (model duration + tool wall + 300ms overhead), or 100% interval if no component has been observed. Uncertainty = max(EWMA absolute deviation, 12% of the prediction).
- **Pessimistic effective prediction:** `effective = predicted + 0.25 × uncertainty`. Uncertainty therefore pushes the predicted next inference later, favoring an early reminder when confidence is low.

At an inference at time `t`, for the next unresolved milestone with ideal time `M`:

1. **If `t ≥ M` (target reached or passed):** deliver the most recent milestone whose ideal time has passed; any older overdue milestones are marked skipped and never sent as a burst.
2. **If `t < M`:** let `d = M - t` be the time until the target and `p = effective` the pessimistic predicted interval to the next inference.
   - Cost of delivering now: `d` (early by `d`).
   - Predicted cost of waiting: if `p ≥ d`, `1.25 × (p - d)` (late, weighted 25% higher); otherwise `d - p` (still early, but closer).
   - Deliver now when `d ≤ waitCost`; ties go to delivering now.

When the planner returns no delivery (and no expiration is due), the engine returns no notice: the outgoing model request contains no `[TIME BUDGET]` block. Timing observations folded during that silent inference are still saved for the next prediction.

### Guarantees and edge cases

- **No duplicate reminders.** Each session schedule tracks `next`, `delivered` and `skipped` indices and is persisted before the notice is injected. Later inferences, parent/subagent handoffs, compaction and restarts all read the persisted per-session progress.
- **No stale bursts.** If a long tool or slow model crosses several milestones, only the latest crossed milestone is delivered at the next inference; the intervening milestones are marked skipped and listed in the notice (`Skipped reminders: 3, 4 …`).
- **Per-session isolation.** A subagent that inherits a timer gets a fresh schedule and independent statistics under its own session ID. It never consumes the parent's milestones or pollutes the parent's rolling stats; parent and child reminders are advanced independently from the same shared timer.
- **Fewer inferences than reminders is a physical limit.** Reminders are only injected into actual model inferences — never by waking the session or making an extra LLM call. If the agent makes fewer inferences than planned reminders (or the final answer ends the run before the next inference), the remaining milestones are delivered on the next inference after they cross or skipped once overtaken. Exactly `N` reminders cannot be guaranteed when fewer than `N` inferences occur.
- **Actual time, always.** The reminder line repeats the live `Remaining` value from the snapshot at that inference, not the milestone's theoretical remaining time.
- **Extend.** Extending grows `allocatedMs` and moves the deadline; ideal times for unresolved milestones follow the new allocation. Already delivered/skipped milestones, expiration delivery flag and statistics are preserved per session. Changing the reminder count requires setting a new budget (`/timebox … --reminders N`).
- **Status.** `/timebox status` shows `reminders delivered/total delivered`, skipped count if any, and the next ideal remaining time for the calling session (or `schedule complete` / `reminders off`).

## Adaptive guidance

| Budget consumed | Default boundary | Phase | What the agent is told |
| --- | --- | --- | --- |
| 0% – <50% | `prioritize: 50` | normal pace | Work normally and keep the deadline in mind; aim for a complete, verified result without rushing yet. |
| 50% – <80% | `verify: 80` | prioritize implementation and completion | Focus on core deliverables, cut optional polish, and keep enough time for verification and a final report. |
| 80% – <95% | `finalize: 95` | verification, bug fixes and deliverables | Finish the working result, run focused checks, and fix only issues that block delivery. |
| 95% – <100% | — | finalize and report | Stop starting new work, wrap up the current step, and report done / remaining / risks. |
| 100%+ | — | budget exhausted | Stop further unnecessary work and deliver current results now. |

Guidance is carried by the injected notice, so it updates each time a reminder or the optional expiration notice is delivered. The three thresholds are configurable. In **hard-stop mode** the 100%+ tier additionally says tool calls are blocked, and they really are.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `reminders` | `6` | Default number of scheduled reminders per budget (including the initial one), integer 0–100. `0` disables scheduled reminders; timing observations and the optional expiration notice still work. `--reminders N` on `/timebox` overrides the option for that budget. |
| `expirationNotice` | `false` | When `true`, deliver one separate final expiration notice (outside the reminder count) on the first inference at/after the deadline for each session schedule. Once per schedule; preserved across extensions. |
| `thresholds` | `{ "prioritize": 50, "verify": 80, "finalize": 95 }` | Consumed-percentage boundaries for the adaptive guidance tiers. Accepts an object or a tuple `[prioritize, verify, finalize]`. Values must be strictly ascending percentages in (0, 100); invalid input logs one warning and falls back to defaults. |
| `hardStop` | `false` | When `true`, tool calls from an exhausted session (and its inheriting subagents, unless locally cancelled) are rejected with an explanatory error until the budget is extended, reset or cancelled. |
| `timezone` | `"local"` | Time zone for the human-readable deadline. `"local"`, `"utc"`, or any IANA name such as `"Europe/Paris"`. The UTC ISO instant is always included too. |
| `inheritToSubagents` | `true` | Whether sessions without their own timer inherit their nearest ancestor's timer (shared start time/deadline and reminder count), with a fresh reminder schedule and stats per child session. |

Invalid option values log a warning and fall back to defaults; they never prevent the plugin from loading.

## How it works

### OpenCode V2

The plugin is a Promise-form V2 plugin (`Plugin.define({ id: "oc-timebudget", setup })`):

- **`ctx.session.hook("context")`** is the agent-loop model-request hook. It runs before the first step, every tool-driven continuation, and retries after compaction. When the session has an effective budget, the hook measures the interval, drains pending observations (model durations, tool calls, tool phases), runs the shared `advanceInference` engine, persists the updated per-session schedule/statistics, and appends the rendered notice to `event.messages` **only when a reminder or expiration notice is due**. That array belongs to the outgoing request only.
- **Prompt-cache handling.** Only when a notice is injected does the plugin append at the tail and move the cache anchor: static prefix (tools + system + persisted conversation) stays intact for implicit prefix caches (OpenAI, DeepSeek, Gemini, ...). OpenCode's automatic cache policy for explicit-breakpoint protocols (Anthropic-style) normally places the conversation-tail breakpoint on the last message; left alone, that would become the volatile notice. The plugin instead places the same ephemeral cache hint on the last persisted message, exactly where the automatic policy would have put it. The notice after it stays unmarked and is the only uncached suffix. Verified live against an Anthropic-format provider: the request carries the breakpoint on the latest persisted message, none on `[TIME BUDGET]`, and respects OpenCode's four-breakpoint cap.
- **Storage.** One V2 record per session under `ctx.storage` key `budget:v1:<sessionID>`:
  ```ts
  interface BudgetRecord {
    v: 3
    allocatedMs: number
    startedAt: number
    deadlineAt: number      // always startedAt + allocatedMs
    updatedAt: number
    reminderCount: number
    schedules: Record<string, ReminderState>  // keyed by session that made the inference
  }
  ```
  Each `ReminderState` holds `count`, `next`, `delivered`, `skipped`, `expirationDelivered` and rolling `stats`. Local cancellation is stored as `cancelled:v1:<sessionID> = true`. Legacy v2 records (shared `reminder`) migrate when loaded: timer fields and the reminder progress map onto the owner session ID, while any subagent starts its own fresh schedule. Legacy v1 records (pre-reminders) load with reminders off. Invalid or corrupt records are treated as absent. `/timebox` mutations and reminder planning are serialized per owning session in-process. A `session.deleted` subscription removes both the record and any local cancellation marker.
- **Subagents.** Resolution checks the session's own key; if absent, a local cancellation tombstone stops the walk; otherwise it walks `parentID` via `ctx.session.get`. No copy is made for normal inheritance, so the child shares the parent's current allocation/deadline but its `advanceInference` writes a separate `schedules[childSessionID]` entry with fresh progress and independent statistics. Grandchildren work naturally. Extending in an inheriting session creates a cloned independent record for that session.
- **Cancellation.** `/timebox cancel` removes an owned record and sets the local tombstone (so it cannot fall back to a parent), or sets the tombstone on an inheriting session without modifying the parent. `resolveBudget` stops at any node with a tombstone, so descendants also stop inheriting through it. `/timebox set` and `/timebox extend` clear the session's tombstone.
- **Compaction.** The summarization call uses its own `compaction` hook, which this plugin leaves alone. The timer and schedules are keyed by session ID, so after compaction the next `context` hook sees the same deadline with updated elapsed time, folds the compaction-call observations into that session's stats, and continues/reminds according to the persisted schedule.
- **Tool hooks + events.** `execute.before` / `execute.after` measure tool durations and concurrency (and enforce the optional hard stop); `session.execution.*` events close observation windows; `session.step.*` events measure model durations. In default mode tool hooks never reject a call.
- **Cleanup.** `setup` returns a cleanup function that aborts the event subscription when the plugin unloads.

### OpenCode V1

V1 has no executable command registry and no plugin KV store, so `src/v1.ts` maps the same core logic onto V1's hooks:

- `experimental.chat.messages.transform` runs before every V1 model call (including compaction). It calls the same `advanceInference` engine: observations are always drained and saved, but the notice is appended as an ephemeral trailing user message **only when a reminder or the optional expiration notice is due**. Nothing is persisted. When nothing is due, the request is left untouched.
- `config` registers the `timebox` prompt-template command. `command.execute.before` intercepts it, applies the command deterministically to the V1 file store, and replaces the command parts with the result for the model to relay. **Because V1 always sends a model turn for a command, V1 commands consume that one normal V1 turn; the timer change itself happens before it and does not depend on the model.** V2 commands add zero model calls. The command turn may deliver the initial reminder (or an expiration notice) if it is due.
- `tool.execute.before` / `tool.execute.after` measure tool durations/phases (and `execute.before` throws when `hardStop` is enabled and the budget is exhausted). `event` (`message.updated`) records model durations; `chat.message` marks new user turns so idle gaps do not enter the interval estimate.
- Subagents inherit through `parentID` read with the V1 client; per-session schedules work the same as V2.
- State lives in `$XDG_STATE_HOME/opencode-timebox/v1-state.json` (default `~/.local/state/opencode-timebox/v1-state.json`), or `OPENCODE_TIMEBOX_STATE=/absolute/path.json`. The file stores `{ version: 1, sessions: Record<sessionID, BudgetRecord>, cancelled: string[] }`. Every read and read-modify-write operation runs under an exclusive lock file (10s acquire timeout, 5s stale-lock recovery, 15ms retry); writes go to a unique temporary file and are renamed into place (with retry and locked removal fallback). V1 and V2 stores are intentionally separate.

## Validation

All validation runs against real OpenCode servers with isolated XDG directories and a local mock model provider. Assertions inspect the actual HTTP request bodies received by the model provider and, where relevant, the persisted plugin KV row or V1 state file — not UI state.

```sh
bun test            # 192 unit tests: parsing, timer math, scheduler/EWMA, planner, engine injection counts, observer, guidance, options, commands, injection, V1 adapter/store concurrency
bun run typecheck   # tsc --noEmit
bun run validate    # 11 live V2 scenarios (uses opencode on PATH or $OPENCODE_BIN; or pass --bin <path>)
bun run validate:v1 --bin <path-to-opencode-v1>   # live V1 adapter smoke
```

The reviewer-style regression is covered both as a unit test (`test/engine.test.ts`) and as the live `injection-only-when-due` scenario: 20 immediate inferences after `/timebox 30m --reminders 6` must produce exactly **1** full countdown injection (initial `Reminder: 1 of 6`), with the other 19 requests containing no `[TIME BUDGET]` anywhere, while the persisted schedule still shows `next: 1`, `delivered: [0]`, and `stats.interval.n = 19`.

Live V2 scenarios (`scripts/validate-live.ts`):

| Scenario | What it proves |
| --- | --- |
| `multistep-short-deadline` | One 20s budget with 4 reminders and `expirationNotice: true`: a 10.5s shell tool and a delayed model response drive 4 inferences. Exactly 3 injections occur — initial (normal), crossed milestone (prioritize), and exhausted + `Expiration:` line — while request 4 is silent; the tool requested after 100% still runs in default guide mode; deadline stays fixed; history contains no `[TIME BUDGET]`. |
| `concurrent-sessions` | Two sessions run overlapping shell tools on one server: A `30s --reminders 10` (3s cadence) and B `60s --reminders 6` (10s cadence). Each has exactly 2 injections (B receives an early reminder from its first-interval prediction) and sees only its own allocation/deadline. Extending A by 5m moves only A's deadline; both follow-up inferences are silent and still fold pending stats. |
| `subagent-inheritance` | Parent has a 10m budget; after 2.2s it spawns a `subagent`. Parent's 3 inferences contain only 1 countdown injection (initial); the child's single inference gets its own initial reminder (`1 of 6`), shares the parent's exact deadline, names the parent in `Timer: inherited ...`, and shows elapsed ≥2s rather than resetting. KV proves separate `schedules[parent]` and `schedules[child]`: parent remains `next: 1`, child stats start at interval `n: 0`, and parent stats are not polluted. |
| `compaction` | `/timebox 30s --reminders 30` (1s cadence); a real compaction summaries request is observed. After a >1s gap, the post-compaction inference injects a due reminder with ordinal >1 (not initial again), same `30s` allocation and absolute deadline, and larger elapsed; history contains no countdown. |
| `restart-persistence` | `/timebox 30s --reminders 30`: pre-restart first inference gets reminder 1; server stops, time passes, restarts on the same data. Post-restart inference injects a due later reminder (>1, not initial again) with the same allocation/deadline and elapsed including downtime; persisted schedule retains delivered milestones with no duplicates. |
| `commands` | `status` before activation; no timer at session start; `set`, `extend`, `status`, reset, `cancel` all update state without any model call (total model calls == prompts); invalid inputs return actionable errors; synthetic command notices persist; KV records persist and session deletion removes them; history contains no countdown. |
| `hard-stop` | With `hardStop: true`, a 2s budget with default 6 reminders expires before the first inference. That inference injects reminder 6/6 with skipped 1–5 and `Hard stop: ACTIVE`; the requested shell file is not created and the blocked-tool result reaches the next (silent) inference. Extending by 5m lifts the hard stop, the tool runs, both later inferences are silent, and total injections remain 1. |
| `custom-thresholds-timezone` | Options `{ thresholds: { prioritize: 10, verify: 20, finalize: 30 }, timezone: "America/New_York" }`: at ~13% consumed the first inference's notice switches to the prioritize tier and renders `UTC-05:00`. |
| `anthropic-cache-anchor` | Anthropic Messages protocol with `/timebox 30s --reminders 20`: after a 1.7s gap both requests carry due notices (reminders 1 and ≥2). Each outgoing body ends with the uncached `[TIME BUDGET]` user block; the latest persisted user message carries `cache_control: { type: "ephemeral" }`; the last tool definition keeps its breakpoint; total breakpoints stay within the cap of four. |
| `predictive-reminders` | `/timebox 30s --reminders 10` with a fixed mock script: slow model + fast read → request 2 delivers reminder 2 early; fast read → request 3 **contains no `[TIME BUDGET]` anywhere** (scheduler waits); two parallel 9.5s shell calls then cross milestones 3, 4 and 5 → request 4 delivers only reminder 5, skips 3 and 4, and reports actual remaining/lateness. 3 injections across 4 inferences; persisted KV `schedules[sid]` proves interval/model/tool/tool-wall observations and sequential=2 + parallel=1 phases with max concurrency 2. |
| `injection-only-when-due` | `/timebox 30m --reminders 6` followed by 20 immediate scripted inferences (19 read tools + final text). Exactly 1 countdown is injected (request 1, reminder 1/6); the other 19 requests contain no `[TIME BUDGET]` anywhere; KV shows `schedules[sid]` with `next: 1`, `delivered: [0]`, `stats.interval.n = 19`, inference `n = 19`, and toolCalls = 19. |

Verified live on 2026-12-22 (plugin 0.3.0):

- **OpenCode 2.5.1** CLI server: 11/11 live scenarios pass.
- **OpenCode 2.6.7** bundled server (`opencode-cli.exe` from OpenCode Desktop): 11/11 live scenarios pass.
- **OpenCode 1.19.6**: V1 live smoke passes — command registration and execution, due-reminder-only injection through `experimental.chat.messages.transform` (command turn delivers initial reminder; after a 1.7s milestone gap the next prompt gets a later reminder; silent prompts contain no `[TIME BUDGET]`), v3 file state with per-session schedule, no persisted countdowns (checked through the V1 messages API), restart persistence with later reminder delivery, extend reflecting in status without injection, optional expiration notice with `Hard stop: ACTIVE` and tool blocking, then extend lifting the hard stop while later inferences remain silent (2 tool calls requested: blocked + allowed).
- **Install modes**: configured local directory (all scenarios), a global auto-discovery copy under `~/.config/opencode/plugins/oc-timebudget`, a real `opencode plugin add github:wodnerpie/oc-timebudget` install, and the README's object form `{ "package": "github:wodnerpie/oc-timebudget", "options": { ... } }` (exercised with `custom-thresholds-timezone`, so options are verified too). Reproduce with `bun run validate --only commands --plugin-source install:github:wodnerpie/oc-timebudget`, `--plugin-source discovered`, or `bun run validate --only custom-thresholds-timezone --plugin-source package:github:wodnerpie/oc-timebudget`.

## Notes and limits

- The countdown is injected **only on due reminders or the optional expiration notice**. Between them the model has no live remaining-time line; `/timebox status` can be used to inspect the timer, and the next reminder carries the current clock values. Timing observations are still collected silently on every inference.
- Hard stop blocks tool **calls** once the deadline has passed; it does not cancel a model response that is already streaming. With hard stop enabled, any tool call the model attempts after expiry is rejected and explained to the model.
- Reminders are delivered on model inferences only. They cannot be guaranteed to hit exact ideal times (inference timing is not under the plugin's control) and exactly `N` reminders cannot be guaranteed if fewer than `N` inferences happen in the budget; the scheduler minimizes absolute timing error and reports skips caused by long executions. The optional expiration notice is also delivered on the first inference at/after the deadline, not by a background timer.
- A budget belongs to the OpenCode data store that created it. CLI and Desktop use separate databases, so a timer started in one is not visible in the other. V1's file store is also separate from V2.
- Forks (`session.fork`) are separate root sessions with no `parentID`, so they do not inherit a timer. Start one explicitly if the forked work should be time-boxed.
- `/timebox` is a server-side command; type `/timebox` in the prompt like any other slash command. The notices appear in the session timeline in both CLI and Desktop.
- V1 commands consume one normal V1 model turn because V1 has no way to execute a command without prompting (see above). All V2 behavior is unaffected.
- Legacy V2 records migrate onto the owner session on first load; a legacy shared reminder schedule cannot be split retroactively for subagents, so any subagent session starts with a fresh schedule under the v3 model.

## Repository layout

```
index.ts                 local-directory/package entrypoint (re-exports src/index.ts)
src/
  index.ts               default export: V2 { id, setup } + V1 server()
  engine.ts              shared ahead-of-inference engine: always fold/persist; return a notice only when due
  v2.ts                  V2 registrations: context hook + reminder delivery, /timebox command, tool/event observation, hard stop, cleanup
  v1.ts                  V1 server(): config, command.execute.before, messages transform + engine, tool/event observation, hard stop
  v1-store.ts            V1 file-backed store (locked read-modify-write, atomic writes, cancellation markers)
  budget.ts              budget record v3 (timer + per-session schedules), snapshot/tier/guidance/notice rendering, deadline formatting, legacy decode
  scheduler.ts           pure EWMA prediction, milestone math, wait-vs-early planner, expiration flag, validation
  observe.ts             per-session runtime observation collector (intervals without 15m discard, model steps, tool phases)
  commands.ts            /timebox parsing (durations, --reminders), mutations, local cancellation, per-session status text
  duration.ts            duration parser/formatter and percent formatter
  options.ts             option validation with safe fallbacks
  inject.ts              V2 trailing notice injection + prompt-cache anchor
  store.ts               store interface (budget + cancellation), V2 storage adapter, parentID resolution, keyed queue
test/                    Bun unit tests (192)
scripts/
  validate-live.ts       V2 live validation harness (mock providers + isolated opencode servers)
  validate-v1-live.ts    V1 live smoke validation
  live/                  mock providers (OpenAI-compatible incl. parallel tool calls, Anthropic), isolated server harness, notice parser
```

## License

MIT — see [LICENSE](LICENSE).
