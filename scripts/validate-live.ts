#!/usr/bin/env bun
/**
 * Live validation for oc-timebudget against a real OpenCode V2 server.
 *
 * Every scenario boots an isolated `opencode serve` (private XDG dirs and project folder)
 * pointed at a local mock OpenAI-compatible provider. Assertions are made on the actual
 * HTTP request bodies the server sends to the model, not on UI state.
 *
 * Usage:
 *   bun run validate                       # uses OPENCODE_BIN or the `opencode` on PATH
 *   bun run validate --bin "C:/.../opencode.exe"
 *   bun run validate --only multistep-short-deadline,subagent-inheritance
 *   bun run validate --keep                # keep temp databases/logs for inspection
 */
import { Database } from "bun:sqlite"
import fs from "node:fs/promises"
import path from "node:path"
import { anthropicMessageText, type AnthropicContentBlock, type AnthropicMessage } from "./live/anthropic-mock.ts"
import { ScenarioEnv, type ScenarioPluginSource } from "./live/harness.ts"
import { contentText, type CapturedRequest, type MockAction } from "./live/mock-provider.ts"
import { isBudgetNotice, parseNotice, type ParsedNotice } from "./live/notice.ts"

const REPO = path.resolve(import.meta.dir, "..")

interface CliArgs {
  readonly bin?: string
  readonly only?: readonly string[]
  readonly keep: boolean
  readonly pluginSource?: ScenarioPluginSource
}

function parsePluginSource(raw: string | undefined): ScenarioPluginSource | undefined {
  if (raw === undefined || raw === "config") return undefined
  if (raw === "discovered") return "discovered"
  if (raw.startsWith("install:")) return { install: raw.slice("install:".length) }
  if (raw.startsWith("package:")) return { packageSpec: raw.slice("package:".length) }
  throw new Error(
    `--plugin-source must be "config", "discovered", "install:<spec>" or "package:<spec>" (got ${JSON.stringify(raw)})`,
  )
}

function parseArgs(argv: readonly string[]): CliArgs {
  let bin: string | undefined
  let only: string[] | undefined
  let keep = false
  let pluginSource: string | undefined
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--bin") {
      bin = argv[++i]
    } else if (arg.startsWith("--bin=")) {
      bin = arg.slice("--bin=".length)
    } else if (arg === "--only") {
      only = [...(only ?? []), ...(argv[++i] ?? "").split(",")].filter(Boolean)
    } else if (arg.startsWith("--only=")) {
      only = [...(only ?? []), ...arg.slice("--only=".length).split(",")].filter(Boolean)
    } else if (arg === "--plugin-source") {
      pluginSource = argv[++i]
    } else if (arg.startsWith("--plugin-source=")) {
      pluginSource = arg.slice("--plugin-source=".length)
    } else if (arg === "--keep") {
      keep = true
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun run scripts/validate-live.ts [--bin <opencode>] [--only <scenario,...>] [--plugin-source config|discovered|install:<spec>|package:<spec>] [--keep]",
      )
      process.exit(0)
    }
  }
  return { bin, only, keep, pluginSource: parsePluginSource(pluginSource) }
}

async function defaultBin(): Promise<string> {
  const configured = process.env.OPENCODE_BIN
  if (configured !== undefined && configured.trim() !== "") return configured
  const which = Bun.which("opencode")
  if (which === null || which === undefined) {
    throw new Error("opencode binary not found: pass --bin <path> or set OPENCODE_BIN")
  }
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(which)) {
    const exe = path.join(path.dirname(which), "node_modules", "@opencode", "cli", "bin", "opencode.exe")
    try {
      await fs.access(exe)
      return exe
    } catch {
      // Fall back to the shim path below.
    }
  }
  return which
}

// ---- Small assertion helpers -----------------------------------------------------------------

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function checkEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.stat(file)
    return true
  } catch {
    return false
  }
}

function noticeOf(request: CapturedRequest): ParsedNotice {
  return parseNotice(request.lastText)
}

function assertNoPersistedCountdown(context: unknown[]): void {
  check(!JSON.stringify(context).includes("[TIME BUDGET]"), "persisted session history must not contain [TIME BUDGET]")
}

/** Keys in OpenCode's plugin KV table whose key mentions `needle` (read from the isolated server's SQLite DB). */
function kvKeysMentioning(env: ScenarioEnv, needle: string): string[] {
  const db = new Database(path.join(env.homeDir, ".local", "share", "opencode", "opencode.db"), { readonly: true })
  try {
    const rows = db.query("SELECT key FROM kv WHERE key LIKE ?").all(`%${needle}%`) as Array<{ key: string }>
    return rows.map((row) => row.key)
  } finally {
    db.close()
  }
}

/** Parsed budget record (timer + reminder schedule + rolling stats) persisted in plugin KV. */
function kvBudgetRecord(env: ScenarioEnv, sessionID: string): any | undefined {
  const db = new Database(path.join(env.homeDir, ".local", "share", "opencode", "opencode.db"), { readonly: true })
  try {
    const row = db.query("SELECT value FROM kv WHERE key LIKE ?").get(`%budget:v1:${sessionID}`) as
      | { value: unknown }
      | null
    if (row === null) return undefined
    const raw =
      typeof row.value === "string"
        ? row.value
        : row.value instanceof Uint8Array
          ? new TextDecoder().decode(row.value)
          : String(row.value)
    return JSON.parse(raw)
  } finally {
    db.close()
  }
}

// ---- Mock actions -------------------------------------------------------------------------------

const text = (value: string, delayMs?: number): MockAction =>
  delayMs === undefined ? { type: "text", text: value } : { type: "text", text: value, delayMs }
const tool = (name: string, args: Record<string, unknown>, delayMs?: number): MockAction =>
  delayMs === undefined ? { type: "tool", name, args } : { type: "tool", name, args, delayMs }
const tools = (
  calls: ReadonlyArray<{ readonly name: string; readonly args: Record<string, unknown> }>,
  delayMs?: number,
): MockAction => (delayMs === undefined ? { type: "tools", calls } : { type: "tools", calls, delayMs })

/** Cross-platform sleep executed by the shell tool. */
const sleepCommand = (ms: number) => `node -e "setTimeout(() => {}, ${ms})"`

/** Cross-platform file write executed by the shell tool (paths use forward slashes, content has no single quotes). */
function writeFileCommand(file: string, content = "ran"): string {
  const target = file.replaceAll("\\", "/")
  check(!target.includes("'") && !content.includes("'"), "writeFileCommand input must not contain single quotes")
  return `node -e "require('fs').writeFileSync('${target}', '${content}')"`
}

// ---- Scenarios ------------------------------------------------------------------------------------

interface ScenarioContext {
  readonly bin: string
  readonly pluginPath: string
  readonly keep: boolean
  readonly pluginSource?: ScenarioPluginSource
}

interface Scenario {
  readonly name: string
  readonly run: (ctx: ScenarioContext) => Promise<string>
}

const scenarioMultiStep: Scenario = {
  name: "multistep-short-deadline",
  async run(ctx) {
    const env = new ScenarioEnv({
      ...ctx,
      name: "multistep-short-deadline",
      pluginOptions: { timezone: "UTC", expirationNotice: true },
    })
    await env.setup()
    try {
      await env.start()
      const sid = await env.createSession("multistep")
      // 20s / 4 reminders: ideal milestones at elapsed 0s, 5s, 10s, 15s (remaining 20s, 15s, 10s, 5s).
      checkEqual((await env.timebox(sid, "20s --reminders 4")).status, 204, "timebox set")

      let startedAt = 0
      let calls = 0
      env.mock.handler = async (req) => {
        if (req.sessionID !== sid) return text("auxiliary response")
        calls++
        if (calls === 1) {
          startedAt = req.at
          // A long-running tool (10.5s of a 20s budget) puts the next inference in the prioritize band.
          return tool("shell", { command: sleepCommand(10_500) })
        }
        if (calls === 2) {
          // Hold this "model" response until the deadline has passed, then ask for one quick tool.
          const wait = Math.max(0, startedAt + 20_600 - Date.now())
          return tool("shell", { command: sleepCommand(150) }, wait)
        }
        if (calls === 3) {
          // Requested after the model saw the exhausted/expiration notice: guide mode must still allow tools.
          return tool("shell", { command: writeFileCommand(path.join(env.projectDir, "guide-mode-ran.txt")) })
        }
        return text("Finished in guide mode.")
      }

      await env.runPrompt(sid, "Work through this step by step")

      const requests = env.requestsFor(sid)
      checkEqual(requests.length, 4, "main-loop inference count")
      const injected = requests.filter((request) => isBudgetNotice(request.lastText))
      // The full notice is injected only for due reminders / expiration:
      // request 1 initial reminder, request 2 crossed-milestone reminder, request 3 exhausted + expiration; request 4 none.
      checkEqual(injected.length, 3, "countdown injections (only when a reminder/expiration is due)")
      check(isBudgetNotice(requests[0]!.lastText), "request 1 gets the initial reminder notice")
      check(isBudgetNotice(requests[1]!.lastText), "request 2 gets the crossed-milestone reminder notice")
      check(isBudgetNotice(requests[2]!.lastText), "request 3 gets the exhausted + expiration notice")
      check(!isBudgetNotice(requests[3]!.lastText), "request 4 (after expiration was delivered) gets NO countdown injection")

      const notice1 = noticeOf(requests[0]!)
      const notice2 = noticeOf(requests[1]!)
      const notice3 = noticeOf(requests[2]!)
      checkEqual(notice1.phase, "normal pace", "request 1 phase")
      checkEqual(notice1.allocated, "20s", "allocated on request 1")
      checkEqual(notice1.reminder?.ordinal, 1, "initial reminder ordinal")
      check(notice1.reminder?.skippedOrdinals.length === 0, "initial reminder has no skips")

      checkEqual(
        notice2.phase,
        "prioritize implementation and completion",
        `request 2 should be in the prioritize band (consumed ${notice2.consumed}, elapsed ${notice2.elapsed})`,
      )
      checkEqual(notice2.allocated, "20s", "allocated on request 2")
      check(notice2.reminder !== undefined, "request 2 delivers a milestone reminder")
      check(
        notice2.reminder!.ordinal >= 3 && notice2.reminder!.ordinal <= 4,
        `request 2 reminder should be the latest crossed milestone (got ${notice2.reminder!.ordinal})`,
      )
      check(
        notice2.reminder!.skippedOrdinals.length === notice2.reminder!.ordinal - 2,
        `request 2 skipped older crossed milestones after the initial reminder (${notice2.reminder!.skippedOrdinals.join(",")})`,
      )

      checkEqual(notice3.phase, "budget exhausted", "request 3 phase")
      checkEqual(notice3.allocated, "20s", "allocated on request 3")
      check(notice3.remaining.startsWith("0s (over budget by "), `request 3 reports overtime (${notice3.remaining})`)
      check(notice3.expiration, "request 3 carries the optional final expiration notice")
      check(notice3.guidance.includes("Stop further unnecessary work"), "exhausted guidance tells the agent to stop")
      check(notice3.guidance.includes("deliver your current results"), "exhausted guidance asks for current results")
      check(!notice3.hardStop, "hard stop must not be active in the default guide-only mode")
      for (const notice of [notice1, notice2, notice3]) {
        checkEqual(notice.deadlineIso, notice1.deadlineIso, "deadline stays fixed")
      }
      check(notice2.elapsedMs > notice1.elapsedMs, "elapsed grows between request 1 and 2")
      check(notice3.elapsedMs > notice2.elapsedMs, "elapsed grows between request 2 and 3")

      // Guide mode is not restrictive: the tool requested after 100% ran.
      check(
        await exists(path.join(env.projectDir, "guide-mode-ran.txt")),
        "a tool call requested after the deadline should still execute when hardStop is off",
      )
      check(
        requests[3]!.messages.some((message) => message.role === "tool"),
        "request 4 should carry the tool result from the post-deadline tool call",
      )
      assertNoPersistedCountdown(await env.context(sid))

      return `injections ${injected.length}/4; phases normal -> prioritize -> exhausted(+expiration) -> silent; expired tool still ran`
    } finally {
      await env.cleanup()
    }
  },
}

const scenarioConcurrent: Scenario = {
  name: "concurrent-sessions",
  async run(ctx) {
    const env = new ScenarioEnv({ ...ctx, name: "concurrent-sessions", pluginOptions: { timezone: "UTC" } })
    await env.setup()
    try {
      await env.start()
      const a = await env.createSession("concurrent A")
      const b = await env.createSession("concurrent B")
      // 30s / 10 reminders -> 3s cadence; 60s / 6 -> 10s cadence.
      checkEqual((await env.timebox(a, "30s --reminders 10")).status, 204, "set budget on A")
      await Bun.sleep(150)
      checkEqual((await env.timebox(b, "60s --reminders 6")).status, 204, "set budget on B")

      const calls = new Map<string, number>()
      env.mock.handler = async (req) => {
        if (req.sessionID !== a && req.sessionID !== b) return text("auxiliary response")
        const count = (calls.get(req.sessionID) ?? 0) + 1
        calls.set(req.sessionID, count)
        if (req.sessionID === a && count === 1) return tool("shell", { command: sleepCommand(3_200) })
        if (req.sessionID === b && count === 1) return tool("shell", { command: sleepCommand(6_300) })
        return text(`done ${req.sessionID} #${count}`)
      }

      // Both sessions run at the same time on one server.
      await Promise.all([env.prompt(a, "work A"), env.prompt(b, "work B")])
      await Promise.all([env.waitIdle(a), env.waitIdle(b)])

      const aRequests = env.requestsFor(a)
      const bRequests = env.requestsFor(b)
      checkEqual(aRequests.length, 2, "A inference count")
      checkEqual(bRequests.length, 2, "B inference count")
      const aInjected = aRequests.filter((request) => isBudgetNotice(request.lastText))
      const bInjected = bRequests.filter((request) => isBudgetNotice(request.lastText))
      checkEqual(aInjected.length, 2, "A reminder injections (initial + due at ~3s)")
      checkEqual(bInjected.length, 2, "B reminder injections (initial + early reminder for the 10s milestone)")
      const aNotices = aInjected.map(noticeOf)
      const bNotices = bInjected.map(noticeOf)

      for (const notice of aNotices) {
        checkEqual(notice.allocated, "30s", "A allocated")
        check(notice.reminder !== undefined, "A notices carry scheduled reminders")
      }
      for (const notice of bNotices) {
        checkEqual(notice.allocated, "1m", "B allocated")
        check(notice.reminder !== undefined, "B notices carry scheduled reminders")
      }
      for (const notice of aNotices) check(!notice.raw.includes("Allocated: 1m"), "A must never see B's budget")
      for (const notice of bNotices) check(!notice.raw.includes("Allocated: 30s"), "B must never see A's budget")
      const aDeadline = Date.parse(aNotices[0]!.deadlineIso)
      const bDeadline = Date.parse(bNotices[0]!.deadlineIso)
      const deadlineGap = bDeadline - aDeadline
      check(
        deadlineGap >= 30_000 && deadlineGap <= 33_500,
        `B's deadline should be ~30s after A's (got gap ${deadlineGap}ms)`,
      )
      // Prove overlap: both sessions started before either second inference began, and A's
      // second inference happened while B's longer tool run was still in progress.
      check(
        Math.max(aRequests[0]!.at, bRequests[0]!.at) < Math.min(aRequests[1]!.at, bRequests[1]!.at),
        "the two sessions' first inference steps should overlap in time",
      )
      check(aRequests[1]!.at < bRequests[1]!.at, "A's shorter 3.2s tool should finish before B's 6.3s tool")

      const beforeA = kvBudgetRecord(env, a)
      const beforeB = kvBudgetRecord(env, b)
      check(beforeA !== undefined && beforeB !== undefined, "both budget records exist in plugin KV")
      checkEqual(beforeA.schedules[a].delivered.length, 2, "A persisted two delivered milestones")
      checkEqual(beforeB.schedules[b].delivered.length, 2, "B persisted two delivered milestones")

      // Extend only A; B must keep its own allocation/deadline and the follow-up inferences
      // (no reminder due) must not inject countdowns while still collecting statistics.
      checkEqual((await env.timebox(a, "extend 5m")).status, 204, "extend A")
      await Promise.all([env.runPrompt(a, "follow-up A"), env.runPrompt(b, "follow-up B")])

      const aFollow = env.requestsFor(a)
      const bFollow = env.requestsFor(b)
      checkEqual(aFollow.length, 3, "A inference count after follow-up")
      checkEqual(bFollow.length, 3, "B inference count after follow-up")
      check(!isBudgetNotice(aFollow[2]!.lastText), "A follow-up has no reminder due -> no injection")
      check(!isBudgetNotice(bFollow[2]!.lastText), "B follow-up has no reminder due -> no injection")
      checkEqual(env.budgetRequests(a).length, 2, "A total countdown injections unchanged")
      checkEqual(env.budgetRequests(b).length, 2, "B total countdown injections unchanged")

      const afterA = kvBudgetRecord(env, a)
      const afterB = kvBudgetRecord(env, b)
      checkEqual(afterA.allocatedMs, 30_000 + 5 * 60_000, "A allocation extended to 5m30s")
      checkEqual(afterA.deadlineAt - beforeA.deadlineAt, 5 * 60_000, "A deadline moved by exactly +5m")
      checkEqual(afterB.allocatedMs, 60_000, "B allocation unchanged by A's extend")
      checkEqual(afterB.deadlineAt, beforeB.deadlineAt, "B deadline unchanged by A's extend")
      check(
        afterA.schedules[a].stats.inference.n > beforeA.schedules[a].stats.inference.n,
        "A folded pending timing observations on the silent follow-up inference",
      )
      check(
        afterB.schedules[b].stats.inference.n > beforeB.schedules[b].stats.inference.n,
        "B folded pending timing observations on the silent follow-up inference",
      )
      assertNoPersistedCountdown(await env.context(a))
      assertNoPersistedCountdown(await env.context(b))

      return `A 30s->5m30s, B 1m independent; overlapping tools verified; silent follow-ups injected 0 countdowns and still recorded stats`
    } finally {
      await env.cleanup()
    }
  },
}

const scenarioSubagent: Scenario = {
  name: "subagent-inheritance",
  async run(ctx) {
    const env = new ScenarioEnv({ ...ctx, name: "subagent-inheritance", pluginOptions: { timezone: "UTC" } })
    await env.setup()
    try {
      await env.start()
      const parent = await env.createSession("parent session")
      checkEqual((await env.timebox(parent, "10m")).status, 204, "parent budget set")
      // The notice's Elapsed is displayed in whole seconds; wait long enough that a reset to 0s would be obvious.
      await Bun.sleep(2_200)

      let childID = ""
      let parentCalls = 0
      env.mock.handler = async (req) => {
        if (req.sessionID === parent) {
          parentCalls++
          if (parentCalls === 1) {
            return tool("subagent", { agent: "general", description: "child probe", prompt: "Reply with CHILD_OK" })
          }
          if (parentCalls === 2) return text("Waiting for the child.")
          return text("Parent received the child result.")
        }
        if (childID === "" && req.parentSessionID === parent) childID = req.sessionID
        if (childID !== "" && req.sessionID === childID) return text("CHILD_OK", 1_300)
        return text("auxiliary response")
      }

      await env.prompt(parent, "Spawn a child and wait for it")
      await env.waitIdle(parent)
      await env.waitFor(
        () => env.requestsFor(parent).length >= 3 && childID !== "",
        "parent follow-up inference after the subagent finishes",
      )
      await env.waitIdle(parent)
      await env.waitIdle(childID)

      const parentRequests = env.requestsFor(parent)
      const childRequests = env.requestsFor(childID)
      check(parentRequests.length >= 3, `parent should have >= 3 inferences, got ${parentRequests.length}`)
      checkEqual(childRequests.length, 1, "child should have one inference")
      checkEqual(childRequests[0]!.parentSessionID, parent, "child request carries parent session header")
      const childInfo = await env.sessionInfo(childID)
      checkEqual(childInfo.parentID, parent, "child session parentID")

      // Injection only when a reminder is due: the parent's initial reminder is injected on its
      // first inference; the immediate post-spawn inferences (no milestone due for 100s) get none.
      const parentNotices = env.budgetRequests(parent)
      checkEqual(parentNotices.length, 1, "parent countdown injections (initial reminder only)")
      check(isBudgetNotice(parentRequests[0]!.lastText), "parent request 1 carries the initial reminder notice")
      check(!isBudgetNotice(parentRequests[1]!.lastText), "parent request 2 gets no notice (next milestone 100s away)")
      check(!isBudgetNotice(parentRequests[2]!.lastText), "parent request 3 gets no notice")
      const parentNotice = noticeOf(parentRequests[0]!)
      checkEqual(parentNotice.reminder?.ordinal, 1, "parent initial reminder ordinal")

      // The child inherits the timer timeline but owns a fresh schedule: its own first inference
      // delivers the child's initial reminder (late, with the inherited timer line) without
      // consuming the parent's milestones.
      const childInjected = env.budgetRequests(childID)
      checkEqual(childInjected.length, 1, "child countdown injections (its own initial reminder)")
      const childNotice = parseNotice(childRequests[0]!.lastText)
      checkEqual(childNotice.allocated, "10m", "child allocated (inherited, not reset)")
      checkEqual(childNotice.deadlineIso, parentNotice.deadlineIso, "child shares the parent's absolute deadline")
      checkEqual(childNotice.inheritedFrom, parent, "child notice names the parent session")
      checkEqual(childNotice.reminder?.ordinal, 1, "child reminder schedule starts at its own initial reminder")
      checkEqual(childNotice.reminder?.idealRemainingMs, 10 * 60_000, "child reminder ideal remaining")
      check(
        childNotice.elapsedMs >= 2_000,
        `child elapsed should already include the 2.2s before spawn (a reset would show 0s), got ${childNotice.elapsed}`,
      )
      check(childNotice.elapsedMs < 7_000, `child elapsed unexpectedly large: ${childNotice.elapsed}`)
      check(
        childNotice.remainingMs <= 10 * 60_000 - 2_000,
        `child remaining should not be reset to 10m (got ${childNotice.remaining})`,
      )
      check(
        childNotice.raw.includes(`Timer: inherited from parent session ${parent} (shared start time and deadline)`),
        "child notice includes the inheritance line",
      )
      checkEqual(childNotice.phase, "normal pace", "child phase")

      // Persisted schedules and statistics are per session; the child's delivery did not advance
      // or pollute the parent's schedule.
      const record = kvBudgetRecord(env, parent)
      check(record !== undefined, "parent budget record exists")
      const parentSchedule = record.schedules[parent]
      const childSchedule = record.schedules[childID]
      check(parentSchedule !== undefined && childSchedule !== undefined, "separate parent and child schedules persisted")
      checkEqual(parentSchedule.next, 1, "parent next milestone unchanged by child")
      checkEqual(JSON.stringify(parentSchedule.delivered), "[0]", "parent delivered milestones unchanged by child")
      checkEqual(childSchedule.next, 1, "child own next milestone")
      checkEqual(JSON.stringify(childSchedule.delivered), "[0]", "child own delivered milestones")
      check(
        parentSchedule.stats.interval.n >= 1,
        `parent interval stats recorded (n=${parentSchedule.stats.interval.n})`,
      )
      checkEqual(childSchedule.stats.interval.n, 0, "child interval stats are independent (one inference)")
      check(
        parentSchedule.stats.inference.n !== childSchedule.stats.inference.n ||
          parentSchedule.stats.inference.mean !== childSchedule.stats.inference.mean,
        "parent and child model-duration statistics are not pooled",
      )
      assertNoPersistedCountdown(await env.context(parent))
      assertNoPersistedCountdown(await env.context(childID))

      return `parent injected 1/3 (initial only); child injected its own initial reminder at elapsed ${childNotice.elapsed} with same deadline; separate schedules/stats persisted`
    } finally {
      await env.cleanup()
    }
  },
}

const scenarioCompaction: Scenario = {
  name: "compaction",
  async run(ctx) {
    const env = new ScenarioEnv({ ...ctx, name: "compaction", pluginOptions: { timezone: "UTC" } })
    await env.setup()
    try {
      await env.start()
      const sid = await env.createSession("compaction session")
      // 30s / 30 reminders -> 1s cadence, so a reminder is due right after compaction.
      checkEqual((await env.timebox(sid, "30s --reminders 30")).status, 204, "budget set")

      let calls = 0
      env.mock.handler = async (req) => {
        if (req.sessionID !== sid) return text("auxiliary response")
        if (
          req.allText.includes("You MUST summarize the conversation above") ||
          req.allText.includes("structured summary that will be given to another agent")
        ) {
          return text("Compaction summary: the assistant ran a shell command and reported detailed work notes.")
        }
        calls++
        if (calls === 1) return tool("shell", { command: `node -e "console.log('build output '.repeat(40))"` })
        return text(`Completed part ${calls}: ` + "detailed work notes. ".repeat(40))
      }

      await env.runPrompt(sid, "Do the first part of the task")
      const beforeInjected = env.budgetRequests(sid)
      check(beforeInjected.length >= 1, "initial reminder injected before compaction")
      const beforeNotice = noticeOf(beforeInjected[0]!)
      checkEqual(beforeNotice.allocated, "30s", "pre-compaction allocated")

      const compactStartedAt = Date.now()
      const compact = await env.compact(sid)
      check(compact.status === 200 || compact.status === 204, `compact request failed (${compact.status}): ${compact.text}`)
      await env.waitFor(async () => {
        const context = await env.context(sid)
        return context.some((message) => message.type === "compaction" && message.status !== "running")
      }, "completed compaction entry in the session context")
      await env.waitIdle(sid)

      // The compaction summary request is a separate model call; it is not a budget-notice request.
      const compactionRequest = env.requestsFor(sid).find(
        (request) =>
          request.at >= compactStartedAt &&
          (request.allText.includes("You MUST summarize the conversation above") ||
            request.allText.includes("structured summary that will be given to another agent")),
      )
      check(compactionRequest !== undefined, "compaction should have issued a summarization model request")

      // Let over a full 1s reminder interval pass so the post-compaction inference has a due reminder.
      await Bun.sleep(1_300)
      await env.runPrompt(sid, "Continue after compaction")
      const afterInjected = env.budgetRequests(sid)
      check(afterInjected.length > beforeInjected.length, "a reminder due after compaction injected the full notice")
      const postRequest = afterInjected[afterInjected.length - 1]!
      const post = noticeOf(postRequest)
      check(post.reminder !== undefined, "post-compaction notice is a scheduled reminder")
      check(post.reminder!.ordinal > 1, "post-compaction reminder is not a re-delivered initial reminder")
      checkEqual(post.allocated, "30s", "post-compaction allocated")
      checkEqual(post.deadlineIso, beforeNotice.deadlineIso, "deadline preserved across compaction")
      check(
        post.elapsedMs > beforeNotice.elapsedMs,
        `post-compaction elapsed should continue, not reset (${beforeNotice.elapsed} -> ${post.elapsed})`,
      )
      checkEqual(post.inheritedFrom, undefined, "post-compaction notice is not inherited")

      const context = await env.context(sid)
      check(context.some((message) => message.type === "compaction"), "context keeps a compaction record")
      assertNoPersistedCountdown(context)

      return `deadline ${post.deadlineIso} held across compaction; notice injected at reminder ${post.reminder!.ordinal} with elapsed ${post.elapsed}`
    } finally {
      await env.cleanup()
    }
  },
}

const scenarioRestart: Scenario = {
  name: "restart-persistence",
  async run(ctx) {
    const env = new ScenarioEnv({ ...ctx, name: "restart-persistence", pluginOptions: { timezone: "UTC" } })
    await env.setup()
    try {
      await env.start()
      const sid = await env.createSession("restart session")
      checkEqual((await env.timebox(sid, "30s --reminders 30")).status, 204, "budget set")
      env.mock.handler = async (req) => (req.sessionID === sid ? text("working") : text("auxiliary"))

      await env.runPrompt(sid, "Before restart")
      const beforeInjected = env.budgetRequests(sid)
      checkEqual(beforeInjected.length, 1, "pre-restart injection count (initial reminder)")
      const before = noticeOf(beforeInjected[0]!)
      checkEqual(before.reminder?.ordinal, 1, "pre-restart reminder ordinal")

      await env.stop()
      await Bun.sleep(1_250)
      await env.start()

      // Same session still exists after the server process restart.
      const sessions = await env.listSessions()
      check(sessions.some((session) => session.id === sid), "session should survive the restart")

      await env.runPrompt(sid, "After restart")
      const requests = env.requestsFor(sid)
      checkEqual(requests.length, 2, "post-restart inference count")
      check(isBudgetNotice(requests[1]!.lastText), "a due reminder after restart injects the notice")
      const after = noticeOf(requests[1]!)
      checkEqual(after.allocated, "30s", "allocated preserved across restart")
      checkEqual(after.deadlineIso, before.deadlineIso, "absolute deadline preserved across restart")
      check(
        after.elapsedMs > before.elapsedMs,
        `elapsed should keep counting while the app was closed (${before.elapsed} -> ${after.elapsed})`,
      )
      check(after.reminder !== undefined, "post-restart injected notice is a scheduled reminder")
      check(after.reminder!.ordinal > 1, "restart must not re-deliver the already delivered initial reminder")
      check(
        after.reminder!.deltaMs >= 0 || after.reminder!.ordinal > 1,
        "restart reminder progression",
      )
      const record = kvBudgetRecord(env, sid)
      check(record !== undefined, "persisted record exists after restart")
      const schedule = record.schedules[sid]
      check(schedule.delivered.includes(0), "initial milestone remains delivered after restart")
      checkEqual(new Set(schedule.delivered).size, schedule.delivered.length, "no duplicate milestone deliveries after restart")
      assertNoPersistedCountdown(await env.context(sid))

      return `deadline ${after.deadlineIso} survived restart; injected reminder ${after.reminder!.ordinal} (initial not re-delivered); elapsed ${before.elapsed} -> ${after.elapsed}`
    } finally {
      await env.cleanup()
    }
  },
}

const scenarioCommands: Scenario = {
  name: "commands",
  async run(ctx) {
    const env = new ScenarioEnv({ ...ctx, name: "commands", pluginOptions: { timezone: "UTC" } })
    await env.setup()
    try {
      await env.start()
      env.mock.handler = async (req) => (isBudgetNotice(req.lastText) ? text("working") : text("plain reply"))
      const sid = await env.createSession("commands session")

      // 1. /timebox status before any budget: no model call, visible notice.
      checkEqual((await env.timebox(sid, "status")).status, 204, "status before set")
      await Bun.sleep(300)
      checkEqual(env.mock.requests.length, 0, "a command must not trigger a model call")

      // 2. Timer does not start when the session/app starts: no notice without explicit activation.
      await env.runPrompt(sid, "No budget yet")
      const first = env.mock.requests[0]
      check(first !== undefined, "first prompt should reach the model")
      check(!isBudgetNotice(first!.lastText), "no budget notice should be injected before /timebox is activated")
      checkEqual(env.budgetRequests(sid).length, 0, "no budget inference yet")

      // 3. Set, extend and status run without model calls.
      const setStarted = Date.now()
      checkEqual((await env.timebox(sid, "30m")).status, 204, "set 30m")
      const setAt = Math.floor((setStarted + Date.now()) / 2)
      checkEqual((await env.timebox(sid, "extend 15m")).status, 204, "extend 15m")
      checkEqual((await env.timebox(sid, "status")).status, 204, "status")
      await Bun.sleep(300)
      checkEqual(env.mock.requests.length, 1, "set/extend/status must not trigger model calls")

      // 4. Invalid commands fail with actionable messages and leave state untouched.
      const badDuration = await env.timebox(sid, "nonsense")
      checkEqual(badDuration.status, 500, "invalid duration status")
      check(String(badDuration.json?.message ?? badDuration.text).includes("Could not parse"), "invalid duration message")
      const missingExtend = await env.timebox(sid, "extend")
      checkEqual(missingExtend.status, 500, "extend without duration status")
      check(String(missingExtend.json?.message ?? missingExtend.text).includes("extend needs a duration"), "extend message")
      const extraArgs = await env.timebox(sid, "cancel now")
      checkEqual(extraArgs.status, 500, "cancel with extra args status")
      check(String(extraArgs.json?.message ?? extraArgs.text).includes("cancel takes no arguments"), "cancel extra args message")

      // 5. Next inference sees the activated, extended budget (30m + 15m = 45m).
      await env.runPrompt(sid, "Check timer")
      const activated = env.notices(sid)
      checkEqual(activated.length, 1, "budgeted inference count")
      const notice45 = activated[0]!
      checkEqual(notice45.allocated, "45m", "allocated after extend")
      checkEqual(notice45.phase, "normal pace", "phase right after set")
      const deadlineGap45 = Math.abs(Date.parse(notice45.deadlineIso) - (setAt + 45 * 60_000))
      check(deadlineGap45 < 3_000, `deadline should be ~setAt+45m (off by ${deadlineGap45}ms)`)

      const synth = (await env.context(sid))
        .filter((message) => message.type === "synthetic" && message.metadata?.source === "timebox")
        .map((message) => String(message.description ?? ""))
      check(synth.includes("Timebox: no active time budget for this session."), "no-budget status notice persisted")
      check(synth.some((line) => line.startsWith("Timebox set: 30m")), "set notice persisted")
      check(synth.some((line) => line.startsWith("Timebox extended by 15m:") && line.includes("of 45m")), "extend notice persisted")
      check(synth.some((line) => line.startsWith("Timebox: ") && line.includes("of 45m")), "status notice persisted")

      // 6. Setting again starts a fresh 2m budget with a new deadline.
      const resetStarted = Date.now()
      checkEqual((await env.timebox(sid, "2m")).status, 204, "reset to 2m")
      const resetAt = Math.floor((resetStarted + Date.now()) / 2)
      await env.runPrompt(sid, "Reset check")
      const reset = env.notices(sid)
      checkEqual(reset.length, 2, "budgeted inference count after reset")
      const notice2 = reset[1]!
      checkEqual(notice2.allocated, "2m", "allocated after reset")
      check(notice2.deadlineIso !== notice45.deadlineIso, "reset should produce a new deadline")
      const deadlineGap2 = Math.abs(Date.parse(notice2.deadlineIso) - (resetAt + 2 * 60_000))
      check(deadlineGap2 < 3_000, `reset deadline should be ~resetAt+2m (off by ${deadlineGap2}ms)`)

      // 7. Cancel removes the timer for subsequent inferences.
      checkEqual((await env.timebox(sid, "cancel")).status, 204, "cancel")
      await env.runPrompt(sid, "After cancel")
      const lastRequest = env.mock.requests[env.mock.requests.length - 1]!
      check(!isBudgetNotice(lastRequest.lastText), "no budget notice after cancel")
      check(lastRequest.lastText.includes("After cancel"), "last message is the user prompt after cancel")
      checkEqual(env.budgetRequests(sid).length, 2, "only the two budgeted inferences carried a notice")

      const extendAfterCancel = await env.timebox(sid, "extend 5m")
      checkEqual(extendAfterCancel.status, 500, "extend without a budget status")
      check(
        String(extendAfterCancel.json?.message ?? extendAfterCancel.text).includes("no active time budget to extend"),
        "extend without budget message",
      )

      // No command produced an extra model call: exactly 4 prompts = 4 model requests.
      checkEqual(env.mock.requests.length, 4, "total model calls should equal user prompts (commands add zero)")

      // 8. Deleting a session drops its stored timer (session.deleted subscription).
      const doomed = await env.createSession("cleanup session")
      checkEqual((await env.timebox(doomed, "5m")).status, 204, "set budget on doomed session")
      check(
        kvKeysMentioning(env, doomed).length > 0,
        "the timer record should be persisted in OpenCode's plugin KV store",
      )
      const deleted = await env.request("DELETE", `/api/session/${encodeURIComponent(doomed)}`)
      check(deleted.status === 204 || deleted.status === 200, `session delete failed (${deleted.status}): ${deleted.text}`)
      await env.waitFor(
        () => kvKeysMentioning(env, doomed).length === 0,
        "deleted session's time budget record removed from plugin storage",
      )

      const context = await env.context(sid)
      const synthAfter = context
        .filter((message) => message.type === "synthetic" && message.metadata?.source === "timebox")
        .map((message) => String(message.description ?? ""))
      check(synthAfter.some((line) => line.startsWith("Timebox cancelled")), "cancel notice persisted")
      assertNoPersistedCountdown(context)

      return "zero model calls from commands; set/extend/status/reset/cancel verified"
    } finally {
      await env.cleanup()
    }
  },
}

const scenarioHardStop: Scenario = {
  name: "hard-stop",
  async run(ctx) {
    const env = new ScenarioEnv({
      ...ctx,
      name: "hard-stop",
      pluginOptions: { hardStop: true, timezone: "UTC" },
    })
    await env.setup()
    try {
      await env.start()
      const sid = await env.createSession("hard stop session")
      // Default 6 reminders on a 2s budget: all 6 milestones are crossed before the first inference.
      checkEqual((await env.timebox(sid, "2s")).status, 204, "set 2s budget")
      await Bun.sleep(2_300)

      let calls = 0
      env.mock.handler = async (req) => {
        if (req.sessionID !== sid) return text("auxiliary response")
        calls++
        if (calls === 1) return tool("shell", { command: writeFileCommand(path.join(env.projectDir, "hardstop-blocked.txt")) })
        if (calls === 2) return text("Stopped after the blocked tool.")
        if (calls === 3) return tool("shell", { command: writeFileCommand(path.join(env.projectDir, "hardstop-allowed.txt")) })
        return text("Finished after extending.")
      }

      await env.runPrompt(sid, "Try to work now")
      const blockedInferences = env.requestsFor(sid)
      checkEqual(blockedInferences.length, 2, "inferences during the blocked run")
      checkEqual(env.budgetRequests(sid).length, 1, "only the first inference injects the due reminder notice")
      const blockedNotice = noticeOf(blockedInferences[0]!)
      check(blockedNotice.reminder !== undefined, "first inference after expiry delivers the latest crossed reminder")
      checkEqual(blockedNotice.reminder!.ordinal, 6, "latest crossed reminder ordinal after expiry")
      checkEqual(JSON.stringify(blockedNotice.reminder!.skippedOrdinals), "[1,2,3,4,5]", "skipped milestones 1-5")
      checkEqual(blockedNotice.phase, "budget exhausted", "phase before hard-stop block")
      check(blockedNotice.hardStop, "hard-stop notice should say Hard stop: ACTIVE")
      check(
        blockedNotice.guidance.includes("tool calls are blocked"),
        "hard-stop guidance should tell the agent tools are blocked",
      )
      check(
        blockedNotice.remaining.startsWith("0s (over budget by "),
        `exhausted remaining line expected, got ${blockedNotice.remaining}`,
      )
      check(!isBudgetNotice(blockedInferences[1]!.lastText), "the blocked-tool continuation inference gets no countdown")
      check(
        !blockedInferences[1]!.allText.includes("[TIME BUDGET]"),
        "the blocked-tool continuation inference contains no countdown anywhere",
      )
      check(
        !(await exists(path.join(env.projectDir, "hardstop-blocked.txt"))),
        "the shell command must not run when the hard stop blocks it",
      )
      check(
        blockedInferences[1]!.messages.some(
          (message) => message.role === "tool" && contentText(message.content).toLowerCase().includes("hard stop"),
        ),
        "the blocked tool result (naming the hard stop) must reach the model in the next inference",
      )

      // Extending past the overtime re-enables tools without restarting the timer. All scheduled
      // milestones were already consumed/skipped, so the next inferences are silent.
      checkEqual((await env.timebox(sid, "extend 5m")).status, 204, "extend 5m")
      await env.runPrompt(sid, "Try again")
      const allowedInferences = env.requestsFor(sid)
      checkEqual(allowedInferences.length, 4, "inferences after extending")
      checkEqual(calls, 4, "model calls after extending")
      check(!isBudgetNotice(allowedInferences[2]!.lastText), "first inference after extending has no countdown due")
      check(!isBudgetNotice(allowedInferences[3]!.lastText), "tool continuation after extending has no countdown due")
      checkEqual(env.budgetRequests(sid).length, 1, "total countdown injections across the scenario")
      check(
        await exists(path.join(env.projectDir, "hardstop-allowed.txt")),
        "the tool should run again after extending the expired budget",
      )
      check(
        allowedInferences[3]!.messages.some((message) => message.role === "tool"),
        "the allowed tool result should reach the model",
      )
      const record = kvBudgetRecord(env, sid)
      check(record !== undefined, "budget record exists after extending")
      checkEqual(record.allocatedMs, 2_000 + 5 * 60_000, "allocation after extending a 2s budget by 5m")
      checkEqual(record.schedules[sid].next, 6, "reminder schedule remains complete")
      assertNoPersistedCountdown(await env.context(sid))

      return `reminder 6/6 injected once at expiry (skipped 1-5) with Hard stop ACTIVE; blocked tool result reached a silent inference; extend 5m lifted hard stop and allowed the tool; total injections 1`
    } finally {
      await env.cleanup()
    }
  },
}

const scenarioCustom: Scenario = {
  name: "custom-thresholds-timezone",
  async run(ctx) {
    const env = new ScenarioEnv({
      ...ctx,
      name: "custom-thresholds-timezone",
      pluginOptions: { thresholds: { prioritize: 10, verify: 20, finalize: 30 }, timezone: "America/New_York" },
    })
    await env.setup()
    try {
      await env.start()
      env.mock.handler = async (req) => (isBudgetNotice(req.lastText) ? text("working") : text("auxiliary"))
      const sid = await env.createSession("custom options session")
      const setRequestedAt = Date.now()
      checkEqual((await env.timebox(sid, "20s")).status, 204, "set 20s budget")
      const setCompletedAt = Date.now()
      await Bun.sleep(2_600)
      await env.runPrompt(sid, "Check custom threshold")

      const notices = env.notices(sid)
      checkEqual(notices.length, 1, "inference count")
      const notice = notices[0]!
      checkEqual(notice.allocated, "20s", "allocated")
      check(
        notice.consumedPercent >= 10 && notice.consumedPercent < 20,
        `consumed should land in the 10-20% band, got ${notice.consumed} (elapsed ${notice.elapsed})`,
      )
      checkEqual(notice.phase, "prioritize implementation and completion", "custom prioritize threshold (10%)")
      check(
        notice.guidance.includes("Prioritize implementation and completion"),
        "custom-threshold guidance should be the prioritize tier",
      )
      check(notice.deadline.includes("UTC-05:00"), `deadline should use America/New_York offset, got ${notice.deadline}`)
      const deadlineMs = Date.parse(notice.deadlineIso)
      // The timer starts when the command is applied, between request start and completion
      // (first-time package installation can make that gap noticeable).
      check(
        deadlineMs >= setRequestedAt + 20_000 - 50 && deadlineMs <= setCompletedAt + 20_000 + 50,
        `deadline should be ~command time + 20s (deadline ${notice.deadlineIso}, requested ${new Date(setRequestedAt).toISOString()}, completed ${new Date(setCompletedAt).toISOString()})`,
      )
      assertNoPersistedCountdown(await env.context(sid))

      return `thresholds 10/20/30 honored (consumed ${notice.consumed} -> prioritize); deadline ${notice.deadline}`
    } finally {
      await env.cleanup()
    }
  },
}

const scenarioAnthropicCache: Scenario = {
  name: "anthropic-cache-anchor",
  async run(ctx) {
    const env = new ScenarioEnv({
      ...ctx,
      name: "anthropic-cache-anchor",
      protocol: "anthropic",
      pluginOptions: { timezone: "UTC" },
    })
    await env.setup()
    try {
      await env.start()
      env.anthropicMock.replyText = "Hello from mock Anthropic."
      const sid = await env.createSession("anthropic cache session")
      // 30s / 20 reminders = 1.5s milestone cadence, so the second prompt is due reminder 2.
      checkEqual((await env.timebox(sid, "30s --reminders 20")).status, 204, "budget set")
      await env.runPrompt(sid, "Hello there")
      await Bun.sleep(1_700)
      await env.runPrompt(sid, "Second question")

      const captured = env.anthropicMock.requests
      const main = captured.filter((request) => isBudgetNotice(request.lastText))
      checkEqual(main.length, 2, `anthropic main-loop requests with due notices (captured ${captured.length})`)
      for (const request of main) {
        const notice = parseNotice(anthropicMessageText(request.last))
        checkEqual(notice.allocated, "30s", "allocated on the Anthropic wire")
        const blocks = contentBlocks(request.last)
        check(
          blocks.some((block) => block.type === "text" && String(block.text ?? "").startsWith("[TIME BUDGET]")),
          "the trailing Anthropic user message is the [TIME BUDGET] notice",
        )
        check(
          blocks.every((block) => block.cache_control === undefined),
          "the volatile [TIME BUDGET] block must not carry a cache breakpoint",
        )
      }
      const first = main[0]!
      const second = main[1]!
      const firstNotice = parseNotice(anthropicMessageText(first.last))
      const secondNotice = parseNotice(anthropicMessageText(second.last))
      checkEqual(firstNotice.reminder?.ordinal, 1, "first Anthropic request delivers the initial reminder")
      check(secondNotice.reminder !== undefined, "second Anthropic request delivers the reminder due after 1.7s")
      check((secondNotice.reminder?.ordinal ?? 0) >= 2, "second notice is not a repeated initial reminder")
      checkEqual(secondNotice.deadlineIso, firstNotice.deadlineIso, "deadline stable across Anthropic requests")

      const hello = first.messages.find((message) => anthropicMessageText(message).includes("Hello there"))
      check(hello !== undefined, "first request should include the Hello there prompt")
      check(
        contentBlocks(hello).some((block) => block.text === "Hello there" && block.cache_control?.type === "ephemeral"),
        "the conversation tail (Hello there) should carry the ephemeral cache breakpoint",
      )
      const secondQuestion = second.messages.find((message) => anthropicMessageText(message).includes("Second question"))
      check(secondQuestion !== undefined, "second request should include the Second question prompt")
      check(
        contentBlocks(secondQuestion).some(
          (block) => block.text === "Second question" && block.cache_control?.type === "ephemeral",
        ),
        "the newest persisted message should carry the cache breakpoint",
      )
      const secondNoticeBlocks = contentBlocks(second.last)
      check(
        secondNoticeBlocks.every((block) => block.cache_control === undefined),
        "the volatile notice after the anchor has no cache breakpoint in the second request",
      )

      const breakpoints = countCacheControls({
        tools: second.body.tools,
        system: second.body.system,
        messages: second.body.messages,
      })
      check(
        breakpoints >= 3 && breakpoints <= 4,
        `expected 3-4 cache breakpoints in the second request (cap is 4), got ${breakpoints}`,
      )
      const tools = second.body.tools ?? []
      check(
        tools.length > 0 && tools[tools.length - 1]!.cache_control !== undefined,
        "the last tool definition keeps its cache breakpoint",
      )
      assertNoPersistedCountdown(await env.context(sid))

      return `2 due notices (reminders 1 and ${secondNotice.reminder!.ordinal}) uncached; anchor on latest persisted message; ${breakpoints} breakpoints total (cap 4)`
    } finally {
      await env.cleanup()
    }
  },
}

function contentBlocks(message: AnthropicMessage | undefined): ReadonlyArray<AnthropicContentBlock> {
  if (message === undefined) return []
  if (typeof message.content === "string") return [{ type: "text", text: message.content }]
  return Array.isArray(message.content) ? message.content : []
}

const scenarioPredictiveReminders: Scenario = {
  name: "predictive-reminders",
  async run(ctx) {
    const env = new ScenarioEnv({ ...ctx, name: "predictive-reminders", pluginOptions: { timezone: "UTC" } })
    await env.setup()
    try {
      await env.start()
      const fixture = path.join(env.projectDir, "note.txt")
      await fs.writeFile(fixture, "fixture for fast reads\n", "utf8")
      const sid = await env.createSession("predictive reminders")
      checkEqual((await env.timebox(sid, "30s --reminders 10")).status, 204, "set 30s budget with 10 reminders")

      let calls = 0
      env.mock.handler = async (req) => {
        // Gate on the session only: request 3 is intentionally silent (no reminder due), so it
        // still must receive the scripted tool action.
        if (req.sessionID !== sid) return text("auxiliary response")
        calls++
        if (calls === 1) {
          // Slow model response followed by a fast read: the first interval observation is ~1.9s.
          return tool("read", { path: fixture }, 1_800)
        }
        if (calls === 2) {
          // Fast read: the next inference comes quickly, so the scheduler should wait for target 6s.
          return tool("read", { path: fixture })
        }
        if (calls === 3) {
          // Two parallel long shell runs cross the 6s, 9s and 12s milestones before the next inference.
          return tools([
            { name: "shell", args: { command: sleepCommand(9_500) } },
            { name: "shell", args: { command: sleepCommand(9_500) } },
          ])
        }
        return text("predictive run finished")
      }

      await env.runPrompt(sid, "Run the predictive reminder scenario")
      const allRequests = env.requestsFor(sid)
      checkEqual(allRequests.length, 4, "main-loop inference count")
      checkEqual(calls, 4, "scripted model calls")
      const injected = env.budgetRequests(sid)
      checkEqual(injected.length, 3, "countdown injections (requests 1, 2 and 4; request 3 has no reminder due)")
      const silent = allRequests[2]!
      check(!isBudgetNotice(silent.lastText), "request 3 injects no countdown when the scheduler decides to wait")
      check(!silent.allText.includes("[TIME BUDGET]"), "request 3 must not contain [TIME BUDGET] anywhere")
      const notices = injected.map(noticeOf)

      // Request 1: initial reminder (ideal remaining 30s).
      const initial = notices[0]!
      check(initial.reminder !== undefined, "request 1 should deliver the initial reminder")
      checkEqual(initial.reminder!.ordinal, 1, "initial reminder ordinal")
      checkEqual(initial.reminder!.count, 10, "reminder count")
      checkEqual(initial.reminder!.idealRemainingMs, 30_000, "initial ideal remaining")
      check(
        initial.reminder!.deltaMs >= 0 && initial.reminder!.deltaMs < 2_000,
        `initial reminder lateness should be small, got ${initial.reminder!.deltaText}`,
      )
      checkEqual(initial.reminder!.skippedOrdinals.length, 0, "initial reminder skipped list")
      checkEqual(initial.reminder!.actualRemainingText, initial.remaining, "initial reminder reports actual remaining")

      // Request 2: ~1.9s elapsed, still before the 3s milestone; predicted next inference is ~2s away,
      // so waiting would be much later than sending now -> deliver reminder 2 early.
      const early = notices[1]!
      const earlyLine = early.raw.split("\n").find((line) => line.startsWith("Reminder:")) ?? "none"
      check(early.reminder !== undefined, `request 2 should deliver reminder 2 early (line: ${earlyLine})`)
      checkEqual(early.reminder!.ordinal, 2, "early reminder ordinal")
      checkEqual(early.reminder!.idealRemainingMs, 27_000, "reminder 2 ideal remaining")
      check(early.reminder!.deltaMs < 0, `reminder 2 should be early, got ${early.reminder!.deltaText}`)
      check(
        early.reminder!.actualRemainingMs >= early.reminder!.idealRemainingMs,
        `early reminder should report actual remaining >= ideal (${early.reminder!.actualRemainingText})`,
      )
      checkEqual(early.reminder!.actualRemainingText, early.remaining, "early reminder reports actual remaining")
      check(
        early.raw.includes(`Reminder: 2 of 10 delivered — ideal remaining 27s; actual remaining ${early.remaining}; ${early.reminder!.deltaText}`),
        "reminder line shows actual remaining (not the ideal target) alongside the timing error",
      )
      checkEqual(early.reminder!.skippedOrdinals.length, 0, "early reminder skipped list")

      // Request 4: the long tool crossed milestones 3, 4 and 5. Only the latest (5) is delivered;
      // reminders 3 and 4 are skipped instead of arriving as an outdated burst.
      const afterLong = notices[2]!
      check(afterLong.reminder !== undefined, "request 4 should deliver one reminder after the long tool")
      checkEqual(afterLong.reminder!.ordinal, 5, "latest crossed reminder ordinal")
      checkEqual(afterLong.reminder!.idealRemainingMs, 18_000, "reminder 5 ideal remaining")
      check(afterLong.reminder!.deltaMs > 0, `reminder 5 should be late, got ${afterLong.reminder!.deltaText}`)
      checkEqual(JSON.stringify(afterLong.reminder!.skippedOrdinals), "[3,4]", "older crossed reminders skipped")
      check(
        afterLong.reminder!.actualRemainingMs <= afterLong.reminder!.idealRemainingMs,
        `late reminder should report actual remaining <= ideal (${afterLong.reminder!.actualRemainingText})`,
      )
      checkEqual(afterLong.reminder!.actualRemainingText, afterLong.remaining, "late reminder reports actual remaining")
      checkEqual((afterLong.raw.match(/^Reminder: /gm) ?? []).length, 1, "only one reminder line per inference")
      checkEqual((afterLong.raw.match(/^Skipped reminders: /gm) ?? []).length, 1, "skipped milestones reported once")

      for (let index = 1; index < notices.length; index++) {
        checkEqual(notices[index]!.deadlineIso, notices[0]!.deadlineIso, `deadline stable at notice ${index + 1}`)
      }

      // Persisted schedule state and measurements (read straight from OpenCode's plugin KV table).
      const record = kvBudgetRecord(env, sid)
      check(record !== undefined, "budget record should exist in plugin KV")
      checkEqual(record.reminderCount, 10, "persisted reminder count")
      const reminder = record.schedules[sid]
      check(reminder !== undefined, "persisted schedule for this session")
      checkEqual(reminder.count, 10, "persisted reminder count in schedule")
      checkEqual(reminder.next, 5, "persisted next milestone")
      checkEqual(JSON.stringify(reminder.delivered), "[0,1,4]", "persisted delivered milestones")
      checkEqual(JSON.stringify(reminder.skipped), "[2,3]", "persisted skipped milestones")
      const stats = reminder.stats
      check(stats.interval.n >= 3, `expected >=3 interval observations, got ${stats.interval.n}`)
      check(stats.inference.n >= 2, `expected >=2 model duration observations, got ${stats.inference.n}`)
      check(stats.inference.mean > 150, `model duration observations should include the 1.8s call (mean ${stats.inference.mean})`)
      check(stats.toolCall.n >= 2, `expected >=2 tool call observations, got ${stats.toolCall.n}`)
      check(stats.toolWall.n >= 2, `expected >=2 tool wall observations, got ${stats.toolWall.n}`)
      check(stats.phases.total >= 3, `expected >=3 tool phases, got ${stats.phases.total}`)
      check(stats.phases.sequential >= 2, `expected sequential phases recorded, got ${stats.phases.sequential}`)
      check(stats.phases.parallel >= 1, `expected the parallel shell phase recorded, got ${stats.phases.parallel}`)
      check(stats.phases.maxConcurrency >= 2, `expected max tool concurrency 2, got ${stats.phases.maxConcurrency}`)

      assertNoPersistedCountdown(await env.context(sid))
      return `3 injections across 4 inferences (request 3 silent); delivered 1 (late), 2 (early ${early.reminder!.deltaText}), skipped 3-4, delivered 5 (${afterLong.reminder!.deltaText}); stats: interval n=${stats.interval.n} mean=${Math.round(stats.interval.mean)}ms, inference n=${stats.inference.n}, tools=${stats.toolCalls}, phases=${stats.phases.sequential} seq + ${stats.phases.parallel} parallel (max ${stats.phases.maxConcurrency})`
    } finally {
      await env.cleanup()
    }
  },
}

const scenarioInjectionOnlyWhenDue: Scenario = {
  name: "injection-only-when-due",
  async run(ctx) {
    const env = new ScenarioEnv({ ...ctx, name: "injection-only-when-due", pluginOptions: { timezone: "UTC" } })
    await env.setup()
    try {
      await env.start()
      const fixture = path.join(env.projectDir, "note.txt")
      await fs.writeFile(fixture, "fixture for fast reads\n", "utf8")
      const sid = await env.createSession("twenty fast inferences")
      checkEqual((await env.timebox(sid, "30m --reminders 6")).status, 204, "set 30m budget with 6 reminders")

      let calls = 0
      env.mock.handler = async (req) => {
        if (req.sessionID !== sid) return text("auxiliary response")
        calls++
        if (calls < 20) return tool("read", { path: fixture })
        return text("completed 20 inferences")
      }

      await env.runPrompt(sid, "Run twenty quick inference steps")
      checkEqual(calls, 20, "model calls")
      const requests = env.requestsFor(sid)
      checkEqual(requests.length, 20, "twenty main-loop inferences")
      const injected = env.budgetRequests(sid)
      checkEqual(injected.length, 1, "exactly one countdown injection across 20 inferences")
      checkEqual(injected[0], requests[0]!, "the single injection is the first inference (initial reminder)")

      const notice = noticeOf(requests[0]!)
      checkEqual(notice.allocated, "30m", "allocated")
      check(notice.reminder !== undefined, "first inference carries the initial reminder")
      checkEqual(notice.reminder!.ordinal, 1, "initial reminder ordinal")
      checkEqual(notice.reminder!.count, 6, "reminder count")
      checkEqual(notice.reminder!.idealRemainingMs, 30 * 60_000, "initial ideal remaining")

      for (let index = 1; index < requests.length; index++) {
        const request = requests[index]!
        check(!isBudgetNotice(request.lastText), `inference ${index + 1} must not inject a countdown notice`)
        check(!request.allText.includes("[TIME BUDGET]"), `inference ${index + 1} must not contain any countdown text`)
      }

      const record = kvBudgetRecord(env, sid)
      check(record !== undefined, "budget record exists in plugin KV")
      checkEqual(record.reminderCount, 6, "persisted reminder count")
      const schedule = record.schedules[sid]
      check(schedule !== undefined, "persisted schedule for the inference session")
      checkEqual(schedule.next, 1, "only the initial milestone was consumed")
      checkEqual(JSON.stringify(schedule.delivered), "[0]", "persisted delivered milestones")
      checkEqual(JSON.stringify(schedule.skipped), "[]", "no skipped milestones")
      checkEqual(
        schedule.stats.interval.n,
        19,
        "inter-inference observations are still collected on all 19 silent follow-up inferences",
      )
      check(
        schedule.stats.inference.n >= 18,
        `model durations are still collected (n=${schedule.stats.inference.n})`,
      )
      check(
        schedule.stats.toolCalls >= 19,
        `tool durations are still collected (${schedule.stats.toolCalls} calls)`,
      )
      assertNoPersistedCountdown(await env.context(sid))

      return `20 fast inferences -> exactly 1 countdown injection (initial reminder 1/6); 19 silent requests contained no [TIME BUDGET]; schedule next=1, stats interval n=${schedule.stats.interval.n}, inference n=${schedule.stats.inference.n}, toolCalls=${schedule.stats.toolCalls}`
    } finally {
      await env.cleanup()
    }
  },
}

function countCacheControls(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((sum, item) => sum + countCacheControls(item), 0)
  if (value === null || typeof value !== "object") return 0
  let count = 0
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (key === "cache_control") count += 1
    else count += countCacheControls(entry)
  }
  return count
}

const scenarios: readonly Scenario[] = [
  scenarioMultiStep,
  scenarioConcurrent,
  scenarioSubagent,
  scenarioCompaction,
  scenarioRestart,
  scenarioCommands,
  scenarioHardStop,
  scenarioCustom,
  scenarioAnthropicCache,
  scenarioPredictiveReminders,
  scenarioInjectionOnlyWhenDue,
]

async function main(): Promise<void> {
  const args = parseArgs(Bun.argv.slice(2))
  const bin = args.bin ?? (await defaultBin())
  check(await exists(bin), `opencode binary not found at ${bin}`)
  const selected = args.only === undefined ? scenarios : scenarios.filter((scenario) => args.only!.includes(scenario.name))
  if (selected.length === 0) {
    console.error(`No scenario matched --only ${args.only?.join(",")}. Available: ${scenarios.map((s) => s.name).join(", ")}`)
    process.exit(2)
  }
  console.log(`Validating oc-timebudget against ${bin}`)
  console.log(`Plugin: ${REPO}\n`)
  const results: Array<{ name: string; ok: boolean; ms: number }> = []
  for (const scenario of selected) {
    const started = Date.now()
    process.stdout.write(`[ .... ] ${scenario.name} ... `)
    try {
      const detail = await scenario.run({ bin, pluginPath: REPO, keep: args.keep, pluginSource: args.pluginSource })
      const ms = Date.now() - started
      results.push({ name: scenario.name, ok: true, ms })
      console.log(`\r[ PASS ] ${scenario.name} (${(ms / 1000).toFixed(1)}s)${detail === "" ? "" : `\n         ${detail}`}`)
    } catch (error) {
      const ms = Date.now() - started
      results.push({ name: scenario.name, ok: false, ms })
      console.log(`\r[ FAIL ] ${scenario.name} (${(ms / 1000).toFixed(1)}s)`)
      const message = error instanceof Error ? (error.stack ?? error.message) : String(error)
      console.log(
        message
          .split(/\r?\n/)
          .map((line) => `         ${line}`)
          .join("\n"),
      )
    }
  }
  const passed = results.filter((result) => result.ok).length
  console.log(`\n${passed}/${results.length} live scenarios passed`)
  if (passed !== results.length) process.exit(1)
}

await main()
