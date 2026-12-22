# oc-timebudget

**OC Time Budget Plugin** — give [OpenCode](https://opencode.ai) agents continuous awareness of how much time is left before a deadline, with **predictive reminder scheduling** that decides at each inference whether sending the next scheduled reminder early is more accurate than waiting.

A lightweight, self-contained OpenCode plugin: start a budget for a session with `/timebox 30m --reminders 6`, and before **every** agent inference the model receives an updated `[TIME BUDGET]` notice computed from the real system clock. The guidance adapts as the deadline approaches, and scheduled reminders are delivered on the inference closest to each ideal milestone — never by timer callbacks, never with extra LLM calls.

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

(Every inference gets the live time budget and adaptive guidance. The `Reminder:` line appears only on inferences that deliver a scheduled reminder; the remaining time shown in it is always the actual clock value, not the theoretical milestone.)

## Why it behaves well

- **Zero extra LLM calls.** The notice is computed inside OpenCode's native pre-dispatch hook (`ctx.session.hook("context")` in V2; `experimental.chat.messages.transform` in V1). Commands update local state directly and never prompt the model.
- **Never accumulates in history.** Injection edits only the outgoing model request. Conversation storage is untouched; a session can run for hours without a single countdown message being saved.
- **Late in the prompt.** The notice is the very last message of the request, and the latest persisted message keeps the conversation's cache breakpoint. Static tools, system prompt and conversation history stay cacheable; only the small volatile notice is uncached.
- **Real clock, not model estimates.** Elapsed/remaining/percentage are computed from `Date.now()` each inference and are durable across app restarts.
- **Explicit activation.** Creating a session or launching OpenCode starts no timer. Only `/timebox <duration>` starts one.
- **Predictive scheduled reminders.** `/timebox 30m --reminders 6` plans six milestones at remaining times 30m, 25m, 20m, 15m, 10m and 5m. The scheduler measures model durations, tool durations, parallel vs sequential tool phases and — most importantly — actual inter-inference intervals, then predicts when the next inference will occur. At each inference it either delivers the next reminder early (when waiting would be later in absolute error) or waits. For example: target 5:00 remaining, now 5:10 remaining, predicted next inference in 3 minutes → sending now is 10s early while waiting is 2m50s late, so the reminder is sent now.
- **Timing error as the objective.** Rolling estimates weight recent observations, uncertainty makes the predicted next inference more pessimistic, and late delivery is weighted 25% higher than early delivery, so borderline or high-uncertainty cases lean slightly early. Duplicate milestones are impossible; a long execution that crosses several milestones delivers only the latest and marks the older ones skipped instead of emitting a stale burst. Every reminder reports the **actual remaining time** alongside the ideal target and timing error.
- **Per-session and concurrency-safe.** Every session owns its own timer and reminder state (`budget:v1:<sessionID>` in OpenCode's plugin KV store). Parallel sessions never share or overwrite timers.
- **Subagents inherit; they do not reset.** A child session without its own record resolves its nearest ancestor's timer by walking `parentID`, so it shares the parent's start time, absolute deadline, reminder progress and statistics. Extensions and delivered reminders propagate; no milestone is duplicated across parent and subagent.
- **Compaction- and restart-safe.** Timer, reminder progress and rolling statistics live in OpenCode's persistent KV store. Compaction and server restarts leave them untouched; an already delivered reminder is never re-delivered.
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
    ["E:/path/to/oc-timebudget", { "timezone": "UTC", "reminders": 6, "hardStop": false }]
  ]
}
```

A cloned copy of the repository works as the local path; the default export exposes both `setup` (V2) and `server` (V1).

## Commands

Type these in the OpenCode prompt. They work in the V2 CLI TUI and Desktop (both send the same `session.command` invocation to the server the plugin runs in).

| Command | What it does |
| --- | --- |
| `/timebox 30m --reminders 6` | Start a fresh budget of 30m with 6 scheduled reminders for this session (replaces any existing timer). Without `--reminders`, the `reminders` option (default 6) is used. |
| `/timebox 3h` | Same as above using the default reminder count. |
| `/timebox extend 30m` | Add 30m to the current budget. Allocation and deadline both grow; consumed percentage is recomputed against the new allocation and unresolved reminder milestones shift with the new allocation. |
| `/timebox status` | Show remaining time, allocation, consumed percentage, deadline, phase and reminder progress (delivered, skipped, next ideal remaining). |
| `/timebox cancel` | Remove this session's timer and reminder schedule. |
| `/timebox` or `/timebox help` | Show usage, plus the current status if a budget is active. |

Reminder flag forms: `--reminders 6`, `--reminders=6`, `--reminders off`, `--no-reminders` (0 to 100 planned reminders; 0 disables scheduled reminders while every-inference guidance still works).

Durations accept `ms`, `s`, `m`, `h`, `d`, compound values (`1h 30m`, `1h30m`), decimals (`1.5h`), word forms (`2 hours 15 minutes`) and bare numbers as minutes (`/timebox 90`). Maximum is 365 days. `/timebox set 2h`, `/timebox add 15m`, `/timebox +30m`, `/timebox show`, `/timebox clear` and `/timebox off` also work as aliases. `--reminders` may only be used when setting a budget.

Command results appear immediately in the session timeline as a notice row and do **not** start a model turn. The notice is delivered with the next prompt so the model also knows the user changed the budget.

Subagent note: `/timebox status` reports an inherited budget and its reminder progress. `/timebox extend` inside an inheriting session creates an independent copy for that session only. `/timebox cancel` there is refused with a pointer to the parent (cancel or extend it at the owner).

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

The reminder itself is carried by the existing per-inference `[TIME BUDGET]` notice. When an inference delivers a scheduled reminder, the notice gains:

```
Reminder: 2 of 6 delivered — ideal remaining 25m; actual remaining 28m 02s; 990ms early
```

`Remaining` and `actual remaining` always come from the real clock at that inference, never from the milestone. At most one scheduled reminder is delivered per inference.

### What is measured

Measurements start when `/timebox` activates the timer and are stored with the session's durable budget record:

- **Inter-inference intervals (most important).** Start-to-start time between consecutive inference requests in the same execution, recorded at each `context` hook call. Execution-end events (V1: `chat.message` turn boundaries) break the chain so idle time between user turns is never mistaken for a tool-loop interval; gaps over 15 minutes are also discarded.
- **Model inference durations.** V2 listens to `session.step.started` → `session.step.streamed` (fallback `session.step.ended` / `session.step.failed`) and measures dispatch-to-response duration. V1 reads completed assistant timestamps from `message.updated`.
- **Individual tool execution durations.** V2 and V1 `tool.execute.before` / `tool.execute.after` hooks time every tool call. Blocked hard-stop calls are not recorded as executed.
- **Parallel versus sequential tool executions.** A tool phase opens when the first active tool starts and closes when the last overlapping tool finishes. Phases are classified as parallel when maximum concurrency was at least 2 and sequential otherwise. Individual durations are summed for the tool-duration statistic, while wall time (`last end − first start`) is attributed to the inter-inference interval — so two 10s tools run in parallel contribute about 10s of wall time, not 20s.

All rolling statistics are exponentially weighted moving averages with `α = 0.35` (about 35% weight on the newest observation, 65% on history). Each statistic also tracks an EWMA of absolute deviation as its uncertainty; a first observation starts at 35% uncertainty.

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

In the brief's example (30m budget, 6 reminders, target remaining 5:00, current remaining 5:10, predicted next inference 3m away): `d = 10s`, `p ≈ 3m`, so waiting would be about 2m50s late versus 10s early now → deliver immediately. Conversely, if the next inference is predicted to land 8s before the target, waiting is clearly closer → wait.

### Guarantees and edge cases

- **No duplicate reminders.** Each milestone has an index; advancing `next`, `delivered` and `skipped` is persisted before the notice is injected. Later inferences, parent/subagent handoffs, compaction and restarts all read the persisted progress.
- **No stale bursts.** If a long tool or slow model crosses several milestones, only the latest crossed milestone is delivered at the next inference; the intervening milestones are marked skipped and listed in the notice (`Skipped reminders: 3, 4 …`).
- **Fewer inferences than reminders is a physical limit.** Reminders are only injected into actual model inferences — never by waking the session or making an extra LLM call. If the agent makes fewer inferences than planned reminders (or the final answer ends the run before the next inference), the remaining milestones are delivered on the next inference after they cross or skipped once overtaken. Exactly `N` reminders cannot be guaranteed when fewer than `N` inferences occur.
- **Actual time, always.** The reminder line repeats the live `Remaining` value from the snapshot at that inference, not the milestone's theoretical remaining time.
- **Extend.** Extending grows `allocatedMs` and moves the deadline; ideal times for unresolved milestones follow the new allocation. Already delivered/skipped milestones and statistics are preserved. Changing the reminder count requires setting a new budget (`/timebox … --reminders N`).
- **Status.** `/timebox status` shows `reminders delivered/total delivered`, skipped count if any, and the next ideal remaining time (or `schedule complete` / `reminders off`).

## Adaptive guidance

| Budget consumed | Default boundary | Phase | What the agent is told |
| --- | --- | --- | --- |
| 0% – <50% | `prioritize: 50` | normal pace | Work normally and keep the deadline in mind; aim for a complete, verified result without rushing yet. |
| 50% – <80% | `verify: 80` | prioritize implementation and completion | Focus on core deliverables, cut optional polish, and keep enough time for verification and a final report. |
| 80% – <95% | `finalize: 95` | verification, bug fixes and deliverables | Finish the working result, run focused checks, and fix only issues that block delivery. |
| 95% – <100% | — | finalize and report | Stop starting new work, wrap up the current step, and report done / remaining / risks. |
| 100%+ | — | budget exhausted | Stop further unnecessary work and deliver current results now. |

The three thresholds are configurable. In **hard-stop mode** the 100%+ tier additionally says tool calls are blocked, and they really are.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `reminders` | `6` | Default number of scheduled reminders per budget (including the initial one), integer 0–100. `0` disables scheduled reminders; `--reminders N` on `/timebox` overrides the option for that budget. |
| `thresholds` | `{ "prioritize": 50, "verify": 80, "finalize": 95 }` | Consumed-percentage boundaries for the adaptive guidance tiers. Accepts an object or a tuple `[prioritize, verify, finalize]`. Values must be strictly ascending percentages in (0, 100); invalid input logs one warning and falls back to defaults. |
| `hardStop` | `false` | When `true`, tool calls from an exhausted session (and its inheriting subagents) are rejected with an explanatory error until the budget is extended, reset or cancelled. |
| `timezone` | `"local"` | Time zone for the human-readable deadline. `"local"`, `"utc"`, or any IANA name such as `"Europe/Paris"`. The UTC ISO instant is always included too. |
| `inheritToSubagents` | `true` | Whether sessions without their own timer inherit their nearest ancestor's budget, reminder schedule and statistics. |

Invalid option values log a warning and fall back to defaults; they never prevent the plugin from loading.

## How it works

### OpenCode V2

The plugin is a Promise-form V2 plugin (`Plugin.define({ id: "oc-timebudget", setup })`):

- **`ctx.session.hook("context")`** is the agent-loop model-request hook. It runs before the first step, every tool-driven continuation, and retries after compaction. When the session has an effective budget, the hook measures the interval, folds in pending observations (model durations, tool calls, tool phases), runs the reminder planner, persists progress/statistics, renders the notice and appends it to `event.messages` as a trailing user message. That array belongs to the outgoing request only.
- **Prompt-cache handling.** Appending at the tail keeps the static prefix (tools + system + persisted conversation) intact for implicit prefix caches (OpenAI, DeepSeek, Gemini, ...). OpenCode's automatic cache policy for explicit-breakpoint protocols (Anthropic-style) normally places the conversation-tail breakpoint on the last message; left alone, that would become the volatile notice every turn. The plugin instead places the same ephemeral cache hint on the last persisted message, exactly where the automatic policy would have put it. The notice after it stays unmarked and is the only uncached suffix. Verified live against an Anthropic-format provider: the request carries the breakpoint on the latest persisted message, none on `[TIME BUDGET]`, and respects OpenCode's four-breakpoint cap.
- **Storage.** One V2 record per session: `ctx.storage` key `budget:v1:<sessionID>` → `{ v: 2, allocatedMs, startedAt, deadlineAt, updatedAt, reminder: { count, next, delivered, skipped, stats } }`. `deadlineAt` is always `startedAt + allocatedMs`. Legacy V1 records load without losing their deadline and start with scheduled reminders off. Invalid or corrupt records are treated as absent. `/timebox` mutations and reminder planning are serialized per owning session in-process. A `session.deleted` subscription removes the record.
- **Subagents.** Resolution checks the session's own key, then walks `parentID` via `ctx.session.get`. No copy is made, so the child always sees the parent's current allocation, deadline, reminder progress and statistics. Grandchildren work naturally; child observations feed the shared rolling statistics. Extending in an inheriting session creates a cloned independent record.
- **Compaction.** The summarization call uses its own `compaction` hook, which this plugin leaves alone. The timer and reminder state are keyed by session ID, so after compaction the next `context` hook injects the same deadline with updated elapsed time and continues the schedule.
- **Tool hooks + events.** `execute.before` / `execute.after` measure tool durations and concurrency (and enforce the optional hard stop); `session.execution.*` events close observation windows; `session.step.*` events measure model durations. In default mode tool hooks never reject a call.
- **Cleanup.** `setup` returns a cleanup function that aborts the event subscription when the plugin unloads.

### OpenCode V1

V1 has no executable command registry and no plugin KV store, so `src/v1.ts` maps the same core logic onto V1's hooks:

- `experimental.chat.messages.transform` appends the same notice (including reminder delivery) as a trailing ephemeral user message before every V1 model call (this includes V1 compaction calls). Nothing is persisted.
- `config` registers the `timebox` prompt-template command. `command.execute.before` intercepts it, applies the command deterministically to the V1 file store, and replaces the command parts with the result for the model to relay. **Because V1 always sends a model turn for a command, V1 commands consume that one normal V1 turn; the timer change itself happens before it and does not depend on the model.** V2 commands add zero model calls.
- `tool.execute.before` / `tool.execute.after` measure tool durations/phases (and `execute.before` throws when `hardStop` is enabled and the budget is exhausted). `event` (`message.updated`) records model durations; `chat.message` marks new user turns so idle gaps do not enter the interval estimate.
- Subagents inherit through `parentID` read with the V1 client.
- State lives in `$XDG_STATE_HOME/opencode-timebox/v1-state.json` (default `~/.local/state/opencode-timebox/v1-state.json`) with atomic writes and a short-lived lock; override with `OPENCODE_TIMEBOX_STATE=/absolute/path.json`. V1 and V2 stores are intentionally separate.

## Validation

All validation runs against real OpenCode servers with isolated XDG directories and a local mock model provider. Assertions inspect the actual HTTP request bodies received by the model provider and, where relevant, the persisted plugin KV row — not UI state.

```sh
bun test            # 175 unit tests: parsing, timer math, scheduler/EWMA, planner, observer, guidance, options, commands, injection, V1 adapter
bun run typecheck   # tsc --noEmit
bun run validate    # 10 live V2 scenarios (uses opencode on PATH or $OPENCODE_BIN; or pass --bin <path>)
bun run validate:v1 --bin <path-to-opencode-v1>   # live V1 adapter smoke
```

Live V2 scenarios (`scripts/validate-live.ts`):

| Scenario | What it proves |
| --- | --- |
| `multistep-short-deadline` | One 20s budget; a 9s long-running `shell` tool and a deliberately slow model response drive 4 inferences in one run through normal → prioritize → exhausted → exhausted. Every inference ends with a fresh notice; deadline stays fixed; elapsed/consumed grow; remaining never grows; the model is told to stop and deliver; a tool requested *after* 100% still runs in default guide mode; history contains no `[TIME BUDGET]`. |
| `concurrent-sessions` | Two sessions run overlapping tool steps on one server, with independent 10m and 25m budgets. Each sees only its own allocation/deadline. Extending A by 5m moves only A's deadline; B is unchanged. |
| `subagent-inheritance` | Parent has a 10m budget; after 2.2s it spawns a `subagent` child. The child's inference carries the parent's `10m`, the exact same deadline, and an elapsed time that already includes the pre-spawn wait (not reset). It names the parent in a `Timer: inherited ...` line. The parent's inferences before and after the child round-trip keep their own budget and increasing elapsed. |
| `compaction` | After two budgeted inferences, a real compaction runs. The pre-compaction history is summarized; the next inference still carries `15m`, the same absolute deadline, and larger elapsed/consumed values. |
| `restart-persistence` | Server process is stopped, time passes, server restarts on the same data directory. The existing session's next inference still has the same `10m` allocation and absolute deadline, with elapsed reflecting the downtime; the already delivered reminder is not delivered again. |
| `commands` | `status` before activation; no timer at session start; `set`, `extend`, `status`, reset, `cancel` all update state without any model call (total model calls == prompts); invalid inputs return actionable errors; notices appear in the timeline; records persist in plugin KV; deleting a session removes its record; no countdown in history. |
| `hard-stop` | With `hardStop: true`, a 2s budget expires; the notice says `Hard stop: ACTIVE`; a requested shell command does not run and the model receives the blocking explanation in the next inference. Extending by 5m lifts the block and the tool runs. |
| `custom-thresholds-timezone` | Options `{ thresholds: { prioritize: 10, verify: 20, finalize: 30 }, timezone: "America/New_York" }`: at ~13% consumed the notice switches to the prioritize tier early and renders the deadline with `UTC-05:00`. |
| `anthropic-cache-anchor` | Anthropic Messages protocol: the outgoing body ends with the uncached `[TIME BUDGET]` user block; the latest persisted user message carries `cache_control: { type: "ephemeral" }`; the last tool definition keeps its breakpoint; total breakpoints stay within the cap of four. |
| `predictive-reminders` | `/timebox 30s --reminders 10` with a fixed mock script: slow model + fast tool → reminder 2 delivered early using the first interval prediction; another fast step → request 3 waits (no reminder); two **parallel** 9.5s shell calls then cross milestones 3, 4 and 5 → request 4 delivers only reminder 5, skips 3 and 4, and reports actual remaining/lateness. Every reminder line reports actual remaining, no milestone repeats, and the persisted KV row proves interval/model/tool/tool-wall observations (`interval`, `inference`, `toolCall`, `toolWall` stats) plus sequential=2 and parallel=1 tool phases with max concurrency 2. |

Verified live on 2026-12-22 (plugin 0.2.0):

- **OpenCode 2.5.1** CLI server: 10/10 live scenarios pass.
- **OpenCode 2.6.7** bundled server (`opencode-cli.exe` from OpenCode Desktop): 10/10 live scenarios pass.
- **OpenCode 1.19.6**: V1 live smoke passes — command registration and execution, per-call notice injection through `experimental.chat.messages.transform` (including delivery of the initial scheduled reminder on V1's command turn and no re-delivery after restart), no persisted countdowns (checked through the V1 messages API), file-state survival across a V1 server restart, and hard-stop blocking/lifting through `tool.execute.before`. V1 prediction and tool/model measurements are covered by unit tests (early-cancel behavior, tool/model/interval statistics via hooks and `message.updated`, turn-boundary handling).
- **Install modes**: configured local directory (all scenarios), a global auto-discovery copy under `~/.config/opencode/plugins/oc-timebudget`, a real `opencode plugin add github:wodnerpie/oc-timebudget` install, and the README's object form `{ "package": "github:wodnerpie/oc-timebudget", "options": { ... } }` (exercised with `custom-thresholds-timezone`, so the options are verified too). Reproduce with `bun run validate --only commands --plugin-source install:github:wodnerpie/oc-timebudget`, `--plugin-source discovered`, or `bun run validate --only custom-thresholds-timezone --plugin-source package:github:wodnerpie/oc-timebudget`.

## Notes and limits

- Hard stop blocks tool **calls** once the deadline has passed; it does not cancel a model response that is already streaming. With hard stop enabled, any tool call the model attempts after expiry is rejected and explained to the model.
- Reminders are delivered on model inferences only. They cannot be guaranteed to hit exact ideal times (inference timing is not under the plugin's control) and exactly `N` reminders cannot be guaranteed if fewer than `N` inferences happen in the budget; the scheduler minimizes absolute timing error and reports skips caused by long executions.
- A budget belongs to the OpenCode data store that created it. CLI and Desktop use separate databases, so a timer started in one is not visible in the other.
- Forks (`session.fork`) are separate root sessions with no `parentID`, so they do not inherit a timer. Start one explicitly if the forked work should be time-boxed.
- `/timebox` is a server-side command; type `/timebox` in the prompt like any other slash command. The notices appear in the session timeline in both CLI and Desktop.
- V1 commands consume one normal V1 model turn because V1 has no way to execute a command without prompting (see above). All V2 behavior is unaffected.

## Repository layout

```
index.ts                 local-directory/package entrypoint (re-exports src/index.ts)
src/
  index.ts               default export: V2 { id, setup } + V1 server()
  v2.ts                  V2 registrations: context hook + reminder delivery, /timebox command, tool/event observation, hard stop, cleanup
  v1.ts                  V1 server(): config, command.execute.before, messages transform + planner, tool/event observation, hard stop
  v1-store.ts            V1 file-backed store (atomic writes, lock)
  budget.ts              budget record v2 (timer + reminder state), snapshot/tier/guidance/notice rendering, deadline formatting
  scheduler.ts           pure EWMA prediction, milestone math, wait-vs-early planner, validation
  observe.ts             per-session runtime observation collector (intervals, model steps, tool phases)
  commands.ts            /timebox parsing (durations, --reminders), mutations, status/description text
  duration.ts            duration parser/formatter and percent formatter
  options.ts             option validation with safe fallbacks
  inject.ts              V2 trailing notice injection + prompt-cache anchor
  store.ts               store interface, V2 storage adapter, parentID resolution, keyed queue
test/                    Bun unit tests (175)
scripts/
  validate-live.ts       V2 live validation harness (mock providers + isolated opencode servers)
  validate-v1-live.ts    V1 live smoke validation
  live/                  mock providers (OpenAI-compatible incl. parallel tool calls, Anthropic), isolated server harness, notice parser
```

## License

MIT — see [LICENSE](LICENSE).
