# oc-timebudget

**OC Time Budget Plugin** — give [OpenCode](https://opencode.ai) agents continuous awareness of how much time is left before a deadline, without spending a single extra LLM call.

A lightweight, self-contained OpenCode plugin: start a budget for a session with `/timebox 3h`, and before **every** agent inference the model receives an updated `[TIME BUDGET]` notice computed from the real system clock. The guidance adapts as the deadline approaches, so the agent knows when to work normally, when to prioritize implementation, when to switch to verification, and when to stop and deliver.

Built for **OpenCode V2** (CLI and Desktop), with an adapter for **OpenCode V1**.

```
[TIME BUDGET]
Automatic notice from the OpenCode host, computed from the system clock just before this model call. This is not a user message.
Allocated: 3h
Elapsed: 1h 52m 14s
Remaining: 1h 07m 46s
Budget consumed: 62.3%
Deadline: 2026-12-22 17:30:00 UTC+01:00 (2026-12-22T16:30:00.000Z)
Phase: prioritize implementation and completion

Adapt your strategy to the remaining time. Prioritize implementation and completion: focus on the core deliverables, cut optional polish, and keep enough time for verification and a final report.
```

## Why it behaves well

- **Zero extra LLM calls.** The notice is computed inside OpenCode's native pre-dispatch hook (`ctx.session.hook("context")` in V2; `experimental.chat.messages.transform` in V1). Commands update local state directly and never prompt the model.
- **Never accumulates in history.** Injection edits only the outgoing model request. Conversation storage is untouched; a session can run for hours without a single countdown message being saved.
- **Late in the prompt.** The notice is the very last message of the request, and the latest persisted message keeps the conversation's cache breakpoint. Static tools, system prompt and conversation history stay cacheable; only the small volatile notice is uncached.
- **Real clock, not model estimates.** Elapsed/remaining/percentage are computed from `Date.now()` each inference and are durable across app restarts.
- **Explicit activation.** Creating a session or launching OpenCode starts no timer. Only `/timebox <duration>` starts one.
- **Per-session and concurrency-safe.** Every session owns its own record (`budget:v1:<sessionID>` in OpenCode's plugin KV store). Parallel sessions never share or overwrite timers.
- **Subagents inherit; they do not reset.** A child session without its own record resolves its nearest ancestor's timer by walking `parentID`, so it shares the parent's start time and absolute deadline. Extensions made on the parent reach running subagents automatically.
- **Compaction- and restart-safe.** The timer is keyed by session ID, not by message history, and lives in OpenCode's persistent KV store. Compaction and server restarts leave it untouched.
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
    ["E:/path/to/oc-timebudget", { "timezone": "UTC", "hardStop": false }]
  ]
}
```

A cloned copy of the repository works as the local path; the default export exposes both `setup` (V2) and `server` (V1).

## Commands

Type these in the OpenCode prompt. They work in the V2 CLI TUI and Desktop (both send the same `session.command` invocation to the server the plugin runs in).

| Command | What it does |
| --- | --- |
| `/timebox 3h` | Start a fresh budget of 3h for this session (replaces any existing timer on it). |
| `/timebox extend 30m` | Add 30m to the current budget. Allocation and deadline both grow; consumed percentage is recomputed against the new allocation. |
| `/timebox status` | Show remaining time, allocation, consumed percentage, deadline and current phase. |
| `/timebox cancel` | Remove this session's timer. |
| `/timebox` or `/timebox help` | Show usage, plus the current status if a budget is active. |

Durations accept `ms`, `s`, `m`, `h`, `d`, compound values (`1h 30m`, `1h30m`), decimals (`1.5h`), word forms (`2 hours 15 minutes`) and bare numbers as minutes (`/timebox 90`). Maximum is 365 days. `/timebox set 2h`, `/timebox add 15m`, `/timebox +30m`, `/timebox show`, `/timebox clear` and `/timebox off` also work as aliases.

Command results appear immediately in the session timeline as a notice row and do **not** start a model turn. The notice is delivered with the next prompt so the model also knows the user changed the budget.

Subagent note: `/timebox status` reports an inherited budget and where it comes from. `/timebox extend` inside an inheriting session creates an independent copy for that session only. `/timebox cancel` there is refused with a pointer to the parent (cancel or extend it at the owner).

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
| `thresholds` | `{ "prioritize": 50, "verify": 80, "finalize": 95 }` | Consumed-percentage boundaries for the adaptive tiers. Accepts an object or a tuple `[prioritize, verify, finalize]`. Values must be strictly ascending percentages in (0, 100); invalid input logs one warning and falls back to defaults. |
| `hardStop` | `false` | When `true`, tool calls from an exhausted session (and its inheriting subagents) are rejected with an explanatory error until the budget is extended, reset or cancelled. |
| `timezone` | `"local"` | Time zone for the human-readable deadline. `"local"`, `"utc"`, or any IANA name such as `"Europe/Paris"`. The UTC ISO instant is always included too. |
| `inheritToSubagents` | `true` | Whether sessions without their own timer inherit their nearest ancestor's budget. |

## How it works

### OpenCode V2

The plugin is a Promise-form V2 plugin (`Plugin.define({ id: "oc-timebudget", setup })`):

- **`ctx.session.hook("context")`** is the agent-loop model-request hook. It runs before the first step, every tool-driven continuation, and retries after compaction. When the session has an effective budget, the hook renders the notice and appends it to `event.messages` as a trailing user message. That array and the `system` parts belong to the outgoing request only.
- **Prompt-cache handling.** Appending at the tail keeps the static prefix (tools + system + persisted conversation) intact for implicit prefix caches (OpenAI, DeepSeek, Gemini, ...). OpenCode's automatic cache policy for explicit-breakpoint protocols (Anthropic-style) normally places the conversation-tail breakpoint on the last message; left alone, that would become the volatile notice every turn. The plugin instead places the same ephemeral cache hint on the last persisted message, exactly where the automatic policy would have put it. The notice after it stays unmarked and is the only uncached suffix. Verified live against an Anthropic-format provider: the request carries the breakpoint on the latest persisted message, none on `[TIME BUDGET]`, and respects OpenCode's four-breakpoint cap.
- **Storage.** One record per session: `ctx.storage` key `budget:v1:<sessionID>` → `{ v: 1, allocatedMs, startedAt, deadlineAt, updatedAt }`. `deadlineAt` is always `startedAt + allocatedMs`. Invalid or corrupt records are treated as absent. `/timebox` mutations are serialized per session in-process. A `session.deleted` subscription removes the record.
- **Subagents.** Resolution checks the session's own key, then walks `parentID` via `ctx.session.get`. No copy is made, so the child always sees the parent's current allocation/deadline. Grandchildren work naturally.
- **Compaction.** The summarization call uses its own `compaction` hook, which this plugin leaves alone. The timer is keyed by session ID, so after compaction the next `context` hook injects the same deadline with the updated elapsed time.
- **Hard stop.** Only when `hardStop: true` does the plugin register `ctx.tool.hook("execute.before")`. Once the snapshot is at 100%+ it throws an error naming the blocked tool and the overtime; OpenCode returns that text to the model as the tool result so the model can still write a final summary. Default mode never installs this hook.
- **Cleanup.** `setup` returns a cleanup function that aborts the event subscription when the plugin unloads.

### OpenCode V1

V1 has no executable command registry and no plugin KV store, so `src/v1.ts` maps the same core logic onto V1's hooks:

- `experimental.chat.messages.transform` appends the same notice as a trailing ephemeral user message before every V1 model call (this includes V1 compaction calls). Nothing is persisted.
- `config` registers the `timebox` prompt-template command. `command.execute.before` intercepts it, applies the command deterministically to the V1 file store, and replaces the command parts with the result for the model to relay. **Because V1 always sends a model turn for a command, V1 commands consume that one normal V1 turn; the timer change itself happens before it and does not depend on the model.** V2 commands add zero model calls.
- `tool.execute.before` throws when `hardStop` is enabled and the budget is exhausted.
- Subagents inherit through `parentID` read with the V1 client.
- State lives in `$XDG_STATE_HOME/opencode-timebox/v1-state.json` (default `~/.local/state/opencode-timebox/v1-state.json`) with atomic writes and a short-lived lock; override with `OPENCODE_TIMEBOX_STATE=/absolute/path.json`. V1 and V2 stores are intentionally separate.

## Validation

All validation runs against real OpenCode servers with isolated XDG directories and a local mock model provider. Assertions inspect the actual HTTP request bodies received by the model provider, not UI state.

```sh
bun test            # 130 unit tests across parsing, timer math, guidance, options, commands, injection, V1 adapter
bun run typecheck   # tsc --noEmit
bun run validate    # 9 live V2 scenarios (uses opencode on PATH or $OPENCODE_BIN; or pass --bin <path>)
bun run validate:v1 --bin <path-to-opencode-v1>   # live V1 adapter smoke
```

Live V2 scenarios (`scripts/validate-live.ts`):

| Scenario | What it proves |
| --- | --- |
| `multistep-short-deadline` | One 12s budget; a 6s long-running `shell` tool and a deliberately slow model response drive 4 inferences in one run through normal → prioritize → exhausted → exhausted. Every inference ends with a fresh notice; deadline stays fixed; elapsed/consumed grow; remaining never grows; the model is told to stop and deliver; a tool requested *after* 100% still runs in default guide mode; history contains no `[TIME BUDGET]`. |
| `concurrent-sessions` | Two sessions run overlapping tool steps on one server, with independent 10m and 25m budgets. Each sees only its own allocation/deadline. Extending A by 5m moves only A's deadline; B is unchanged. |
| `subagent-inheritance` | Parent has a 10m budget; after 2.2s it spawns a `subagent` child. The child's inference carries the parent's `10m`, the exact same deadline, and an elapsed time that already includes the pre-spawn wait (not reset). It names the parent in a `Timer: inherited ...` line. The parent's inferences before and after the child round-trip keep their own budget and increasing elapsed. |
| `compaction` | After two budgeted inferences, a real compaction runs. The pre-compaction history is summarized; the next inference still carries `15m`, the same absolute deadline, and larger elapsed/consumed values. |
| `restart-persistence` | Server process is stopped, time passes, server restarts on the same data directory. The existing session's next inference still has the same `10m` allocation and absolute deadline, with elapsed reflecting the downtime. |
| `commands` | `status` before activation; no timer at session start; `set`, `extend`, `status`, reset, `cancel` all update state without any model call (total model calls == prompts); invalid inputs return actionable errors; notices appear in the timeline; records persist in plugin KV; deleting a session removes its record; no countdown in history. |
| `hard-stop` | With `hardStop: true`, a 2s budget expires; the notice says `Hard stop: ACTIVE`; a requested shell command does not run and the model receives the blocking explanation in the next inference. Extending by 5m lifts the block and the tool runs. |
| `custom-thresholds-timezone` | Options `{ thresholds: { prioritize: 10, verify: 20, finalize: 30 }, timezone: "America/New_York" }`: at ~13% consumed the notice switches to the prioritize tier early and renders the deadline with `UTC-05:00`. |
| `anthropic-cache-anchor` | Anthropic Messages protocol: the outgoing body ends with the uncached `[TIME BUDGET]` user block; the latest persisted user message carries `cache_control: { type: "ephemeral" }`; the last tool definition keeps its breakpoint; total breakpoints stay within the cap of four. |

Verified live on 2026-12-22:

- **OpenCode 2.5.1** CLI server: 9/9 scenarios pass.
- **OpenCode 2.6.7** bundled server (`opencode-cli.exe` from OpenCode Desktop): 9/9 scenarios pass.
- **OpenCode 1.19.6**: V1 live smoke passes — command registration and execution, per-call notice injection through `experimental.chat.messages.transform`, no persisted countdowns (checked through the V1 messages API), file-state survival across a V1 server restart, and hard-stop blocking/lifting through `tool.execute.before`.
- **Install modes**: configured local directory (all scenarios), a global auto-discovery copy under `~/.config/opencode/plugins/oc-timebudget`, a real `opencode plugin add github:wodnerpie/oc-timebudget` install, and the README's object form `{ "package": "github:wodnerpie/oc-timebudget", "options": { ... } }` (exercised with `custom-thresholds-timezone`, so the options are verified too). Reproduce with `bun run validate --only commands --plugin-source install:github:wodnerpie/oc-timebudget`, `--plugin-source discovered`, or `bun run validate --only custom-thresholds-timezone --plugin-source package:github:wodnerpie/oc-timebudget`.

## Notes and limits

- Hard stop blocks tool **calls** once the deadline has passed; it does not cancel a model response that is already streaming. With hard stop enabled, any tool call the model attempts after expiry is rejected and explained to the model.
- A budget belongs to the OpenCode data store that created it. CLI and Desktop use separate databases, so a timer started in one is not visible in the other.
- Forks (`session.fork`) are separate root sessions with no `parentID`, so they do not inherit a timer. Start one explicitly if the forked work should be time-boxed.
- `/timebox` is a server-side command; type `/timebox` in the prompt like any other slash command. The notices appear in the session timeline in both CLI and Desktop.
- V1 commands consume one normal V1 model turn because V1 has no way to execute a command without prompting (see above). All V2 behavior is unaffected.

## Repository layout

```
index.ts                 local-directory/package entrypoint (re-exports src/index.ts)
src/
  index.ts               default export: V2 { id, setup } + V1 server()
  v2.ts                  V2 registrations: context hook, /timebox command, hard stop, cleanup
  v1.ts                  V1 server(): config, command.execute.before, messages transform, hard stop
  v1-store.ts            V1 file-backed store (atomic writes, lock)
  budget.ts              pure timer record/snapshot/tier/guidance/notice rendering, deadline formatting
  commands.ts            /timebox parsing and mutations over a store (shared by V1 and V2)
  duration.ts            duration parser/formatter and percent formatter
  options.ts             option validation with safe fallbacks
  inject.ts              V2 trailing notice injection + prompt-cache anchor
  store.ts               store interface, V2 storage adapter, parentID resolution, keyed queue
test/                    Bun unit tests
scripts/
  validate-live.ts       V2 live validation harness (mock provider + isolated opencode servers)
  validate-v1-live.ts    V1 live smoke validation
  live/                  mock providers (OpenAI-compatible, Anthropic), isolated server harness, notice parser
```

## License

MIT — see [LICENSE](LICENSE).
