import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createBudgetRecord } from "../src/budget.ts"
import { createV1Server, type V1Hooks, type V1PluginInput } from "../src/v1.ts"
import { createV1FileStore } from "../src/v1-store.ts"

const originalStateEnv = process.env.OPENCODE_TIMEBOX_STATE
let dir: string
let stateFile: string

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-timebudget-v1-"))
  stateFile = path.join(dir, "state.json")
  process.env.OPENCODE_TIMEBOX_STATE = stateFile
})

afterEach(async () => {
  if (originalStateEnv === undefined) delete process.env.OPENCODE_TIMEBOX_STATE
  else process.env.OPENCODE_TIMEBOX_STATE = originalStateEnv
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }).catch(() => {})
})

function inputWithParents(parents: Record<string, string | undefined> = {}): V1PluginInput {
  return {
    directory: dir,
    client: {
      session: {
        get: async ({ path: route }) => ({
          data: { id: route.id, parentID: parents[route.id] },
        }),
      },
    },
  }
}

function chat(sessionID: string) {
  return {
    messages: [
      {
        info: { id: "msg_user_1", sessionID, role: "user" },
        parts: [{ type: "text", text: "hello" }],
      },
    ] as Array<{ info?: Record<string, unknown>; parts?: unknown[] }>,
  }
}

async function writeState(sessions: Record<string, unknown>) {
  await fs.mkdir(path.dirname(stateFile), { recursive: true })
  await fs.writeFile(stateFile, JSON.stringify({ version: 1, sessions }), "utf8")
}

async function readState(): Promise<{ version: number; sessions: Record<string, any> }> {
  return JSON.parse(await fs.readFile(stateFile, "utf8"))
}

async function runTimebox(hooks: V1Hooks, sessionID: string, args: string): Promise<string> {
  const output = { parts: [{ type: "text", text: args }] as unknown[] }
  await hooks["command.execute.before"]!({ command: "timebox", sessionID, arguments: args }, output)
  const part = output.parts[0] as { type: string; text?: string } | undefined
  return String(part?.text ?? "")
}

function noticeText(messages: Array<{ info?: Record<string, unknown>; parts?: unknown[] }>): string {
  const appended = messages[messages.length - 1]
  const part = appended?.parts?.[0] as { text?: string } | undefined
  return String(part?.text ?? "")
}

describe("V1 adapter — config and commands", () => {
  test("config registers /timebox without overriding a user-defined command", async () => {
    const hooks = createV1Server(inputWithParents(), { timezone: "UTC" })
    const config: { command?: Record<string, { template: string; description?: string }> } = {}
    await hooks.config!(config)
    expect(config.command?.timebox?.template).toBe("$ARGUMENTS")
    expect(config.command?.timebox?.description).toContain("time budget")

    const custom = { command: { timebox: { template: "my custom template" } } }
    await hooks.config!(custom)
    expect(custom.command.timebox.template).toBe("my custom template")
  })

  test("/timebox 3h applies deterministically, persists the record and rewrites command parts for the model", async () => {
    const hooks = createV1Server(inputWithParents(), { timezone: "UTC" })
    const text = await runTimebox(hooks, "ses_a", "3h")
    expect(text).toContain("[TIMEBOX COMMAND RESULT]")
    expect(text).toContain("/timebox 3h")
    expect(text).toContain("Timebox set: 3h")
    expect(text).toContain("Do not call tools")
    expect(text).not.toContain("Allocated:") // not the injected block, just the command result

    const state = await readState()
    expect(state.sessions.ses_a.allocatedMs).toBe(3 * 3_600_000)
    expect(state.sessions.ses_a.deadlineAt).toBe(state.sessions.ses_a.startedAt + 3 * 3_600_000)
  })

  test("extend, status and cancel work through the V1 command hook", async () => {
    const hooks = createV1Server(inputWithParents(), { timezone: "UTC" })
    await runTimebox(hooks, "ses_a", "1h")
    const extended = await runTimebox(hooks, "ses_a", "extend 30m")
    expect(extended).toContain("Timebox extended by 30m")
    expect((await readState()).sessions.ses_a.allocatedMs).toBe(90 * 60_000)

    const status = await runTimebox(hooks, "ses_a", "status")
    expect(status).toContain("left of 1h 30m")
    expect(status).toContain("deadline ")
    expect(status).toContain("used)")

    const cancelled = await runTimebox(hooks, "ses_a", "cancel")
    expect(cancelled).toContain("Timebox cancelled")
    expect((await readState()).sessions.ses_a).toBeUndefined()

    const help = await runTimebox(hooks, "ses_a", "")
    expect(help).toContain("/timebox <duration>")
  })

  test("invalid commands reject with a user-correctable error and do not change state", async () => {
    const hooks = createV1Server(inputWithParents(), { timezone: "UTC" })
    await expect(runTimebox(hooks, "ses_a", "extend 30m")).rejects.toThrow("no active time budget to extend")
    await expect(runTimebox(hooks, "ses_a", "banana")).rejects.toThrow("Could not parse")
    await expect(fs.stat(stateFile)).rejects.toThrow()
  })

  test("other commands are ignored", async () => {
    const hooks = createV1Server(inputWithParents(), { timezone: "UTC" })
    const parts = [{ type: "text", text: "untouched" }]
    await hooks["command.execute.before"]!({ command: "review", sessionID: "ses_a", arguments: "" }, { parts })
    expect(parts).toEqual([{ type: "text", text: "untouched" }])
  })
})

describe("V1 adapter — message transform", () => {
  test("appends an ephemeral [TIME BUDGET] message before each model call", async () => {
    const hooks = createV1Server(inputWithParents(), { timezone: "UTC" })
    await runTimebox(hooks, "ses_a", "3h")

    const output = chat("ses_a")
    await hooks["experimental.chat.messages.transform"]!({}, output)
    expect(output.messages.length).toBe(2)
    const appended = output.messages[1]!
    expect(appended.info?.role).toBe("user")
    expect(appended.info?.sessionID).toBe("ses_a")
    expect(typeof appended.info?.id).toBe("string")
    const text = noticeText(output.messages)
    expect(text.startsWith("[TIME BUDGET]\n")).toBe(true)
    expect(text).toContain("Allocated: 3h")
    expect(text).toContain("Phase: normal pace")
    expect(text).toContain("This is not a user message.")

    // Nothing about the notice is persisted to the state file.
    expect(await fs.readFile(stateFile, "utf8")).not.toContain("[TIME BUDGET]")
    // Re-running against a fresh copy of the same stored history yields NO injection: the
    // next milestone (ideal remaining 2h30m) is not due yet. Observations still persist.
    const second = chat("ses_a")
    await hooks["experimental.chat.messages.transform"]!({}, second)
    expect(second.messages.length).toBe(1)
    expect(JSON.stringify(second)).not.toContain("[TIME BUDGET]")
    const state = await readState()
    expect(state.sessions.ses_a.schedules.ses_a.next).toBe(1)
    expect(state.sessions.ses_a.schedules.ses_a.stats.interval.n).toBe(1)
  })

  test("does nothing for sessions without a budget and skips messages without a session id", async () => {
    const hooks = createV1Server(inputWithParents(), { timezone: "UTC" })
    const output = chat("ses_none")
    const before = JSON.stringify(output)
    await hooks["experimental.chat.messages.transform"]!({}, output)
    expect(JSON.stringify(output)).toBe(before)

    const noSession = { messages: [{ info: { id: "m1", role: "user" }, parts: [] }] }
    await hooks["experimental.chat.messages.transform"]!({}, noSession)
    expect(noSession.messages.length).toBe(1)
  })

  test("subagent sessions inherit the parent deadline without resetting it and get their own schedule", async () => {
    const now = Date.now()
    await writeState({
      ses_parent: {
        v: 3,
        allocatedMs: 5 * 60_000,
        startedAt: now - 60_000,
        deadlineAt: now + 4 * 60_000,
        updatedAt: now - 60_000,
        reminderCount: 6,
        schedules: {},
      },
    })
    const hooks = createV1Server(inputWithParents({ ses_child: "ses_parent" }), { timezone: "UTC" })
    const output = chat("ses_child")
    await hooks["experimental.chat.messages.transform"]!({}, output)
    const text = noticeText(output.messages)
    expect(text).toContain("Allocated: 5m")
    expect(text).toContain("Timer: inherited from parent session ses_parent")
    // The child has its own fresh schedule over the inherited timeline: at 1m elapsed with a
    // 50s cadence it delivers milestone 2 and skips the already-overtaken initial milestone.
    expect(text).toContain("Reminder: 2 of 6 delivered — ideal remaining 4m 10s")
    expect(text).toContain("Skipped reminders: 1 (overtaken during a long step; not sent)")
    // Elapsed is already at least a minute: the timer was not restarted for the child.
    expect(text).not.toContain("Elapsed: 0s")
    expect(text).toContain("Remaining: 3m 5")
    // The child's schedule is stored under the child id; no parent schedule was consumed.
    const state = await readState()
    expect(state.sessions.ses_parent.schedules.ses_child.next).toBe(2)
    expect(state.sessions.ses_parent.schedules.ses_child.delivered).toEqual([1])
    expect(state.sessions.ses_parent.schedules.ses_child.skipped).toEqual([0])
    expect(state.sessions.ses_parent.schedules.ses_parent).toBeUndefined()
  })

  test("V1 state is durable across adapter instances (restart) and corrupt files are tolerated", async () => {
    const first = createV1Server(inputWithParents(), { timezone: "UTC" })
    await runTimebox(first, "ses_a", "10m")

    const second = createV1Server(inputWithParents(), { timezone: "UTC" })
    const output = chat("ses_a")
    await second["experimental.chat.messages.transform"]!({}, output)
    expect(noticeText(output.messages)).toContain("Allocated: 10m")

    await fs.writeFile(stateFile, "{ not json", "utf8")
    const third = createV1Server(inputWithParents(), { timezone: "UTC" })
    const fresh = chat("ses_a")
    await third["experimental.chat.messages.transform"]!({}, fresh)
    expect(fresh.messages.length).toBe(1)
  })
})

describe("V1 adapter — hard stop", () => {
  test("is absent unless enabled, and blocks tools once the budget is exhausted", async () => {
    const now = Date.now()
    await writeState({
      ses_a: { v: 1, allocatedMs: 1_000, startedAt: now - 5_000, deadlineAt: now - 4_000, updatedAt: now - 5_000 },
    })

    const guideOnly = createV1Server(inputWithParents(), { timezone: "UTC", expirationNotice: true })
    expect(typeof guideOnly["tool.execute.before"]).toBe("function")
    const output = chat("ses_a")
    await guideOnly["experimental.chat.messages.transform"]!({}, output)
    const notice = noticeText(output.messages)
    expect(notice).toContain("Phase: budget exhausted")
    expect(notice).toContain("Stop further unnecessary work")
    expect(notice).toContain("Expiration: final time-budget expiration notice")
    expect(notice).not.toContain("Hard stop:")
    // Default mode guides only; the tool hook still exists for timing observation but does not block.
    await expect(
      guideOnly["tool.execute.before"]!({ tool: "shell", sessionID: "ses_a", callID: "call_0" }, { args: {} }),
    ).resolves.toBeUndefined()

    // The final expiration notice is delivered once, outside the reminder count.
    const again = chat("ses_a")
    await guideOnly["experimental.chat.messages.transform"]!({}, again)
    expect(again.messages.length).toBe(1)

    // Fresh state for the hard-stop server (the expiration flag above was persisted).
    await writeState({
      ses_a: { v: 1, allocatedMs: 1_000, startedAt: now - 5_000, deadlineAt: now - 4_000, updatedAt: now - 5_000 },
    })
    const hardStop = createV1Server(inputWithParents(), {
      timezone: "UTC",
      hardStop: true,
      expirationNotice: true,
    })
    const hardNotice = chat("ses_a")
    await hardStop["experimental.chat.messages.transform"]!({}, hardNotice)
    expect(noticeText(hardNotice.messages)).toContain("Hard stop: ACTIVE")
    expect(noticeText(hardNotice.messages)).toContain("tool calls are blocked")
    await expect(
      hardStop["tool.execute.before"]!({ tool: "shell", sessionID: "ses_a", callID: "call_1" }, { args: { command: "ls" } }),
    ).rejects.toThrow('blocked the "shell" tool call')
  })

  test("allows tools while time remains and for subagents before exhaustion", async () => {
    const now = Date.now()
    await writeState({
      ses_parent: { v: 1, allocatedMs: 60_000, startedAt: now, deadlineAt: now + 60_000, updatedAt: now },
    })
    const hooks = createV1Server(inputWithParents({ ses_child: "ses_parent" }), { timezone: "UTC", hardStop: true })
    await expect(
      hooks["tool.execute.before"]!({ tool: "shell", sessionID: "ses_child" }, { args: {} }),
    ).resolves.toBeUndefined()
    await expect(
      hooks["tool.execute.before"]!({ tool: "shell", sessionID: "ses_other" }, { args: {} }),
    ).resolves.toBeUndefined()
  })
})

describe("V1 adapter — predictive reminders and measurements", () => {
  test("--reminders schedules milestones; the first inference delivers the initial reminder exactly once", async () => {
    const hooks = createV1Server(inputWithParents(), { timezone: "UTC" })
    await runTimebox(hooks, "ses_a", "30m --reminders 6")
    const first = chat("ses_a")
    await hooks["experimental.chat.messages.transform"]!({}, first)
    const text = noticeText(first.messages)
    expect(text).toContain("Reminder: 1 of 6 delivered — ideal remaining 30m; actual remaining ")
    expect(text).toMatch(
      /Reminder: 1 of 6 delivered — ideal remaining 30m; actual remaining (30m|29m 59s); (on time|\d+(ms|s) late)/,
    )

    const state = await readState()
    expect(state.sessions.ses_a.v).toBe(3)
    expect(state.sessions.ses_a.reminderCount).toBe(6)
    expect(state.sessions.ses_a.schedules.ses_a.next).toBe(1)
    expect(state.sessions.ses_a.schedules.ses_a.delivered).toEqual([0])
    // Countdown lines are model-context only, never state.
    expect(await fs.readFile(stateFile, "utf8")).not.toContain("[TIME BUDGET]")

    // Immediately calling again must not deliver the next milestone early, duplicate the first,
    // or inject any notice at all: the full notice appears only when a reminder is due.
    const second = chat("ses_a")
    await hooks["experimental.chat.messages.transform"]!({}, second)
    expect(second.messages.length).toBe(1)
    expect(JSON.stringify(second)).not.toContain("[TIME BUDGET]")
    expect(JSON.stringify(second)).not.toContain("Reminder:")
    expect((await readState()).sessions.ses_a.schedules.ses_a.next).toBe(1)
  })

  test("tool hooks and message events feed the rolling statistics persisted with the timer", async () => {
    const hooks = createV1Server(inputWithParents(), { timezone: "UTC" })
    await runTimebox(hooks, "ses_a", "30m --reminders 6")

    // First inference establishes the reminder and the last-inference timestamp.
    await hooks["experimental.chat.messages.transform"]!({}, chat("ses_a"))
    // Simulate a tool call between inferences.
    await hooks["tool.execute.before"]!({ tool: "bash", sessionID: "ses_a", callID: "call_1" }, { args: {} })
    await Bun.sleep(30)
    await hooks["tool.execute.after"]!({ tool: "bash", sessionID: "ses_a", callID: "call_1", args: {} }, {})
    // V1 message.updated event yields model inference duration.
    await hooks.event!({
      event: {
        type: "message.updated",
        properties: {
          sessionID: "ses_a",
          info: { id: "msg_assistant_1", role: "assistant", time: { created: 1_000, completed: 1_050 } },
        },
      },
    })
    await hooks["experimental.chat.messages.transform"]!({}, chat("ses_a"))
    const state = await readState()
    const stats = state.sessions.ses_a.schedules.ses_a.stats
    expect(stats.inference.n).toBe(1)
    expect(stats.inference.mean).toBe(50)
    expect(stats.toolCall.n).toBe(1)
    expect(stats.toolCall.mean).toBeGreaterThanOrEqual(25)
    expect(stats.toolCalls).toBe(1)
    expect(stats.phases.total).toBe(1)
    expect(stats.phases.sequential).toBe(1)
    expect(stats.toolWall.n).toBe(1)
    expect(stats.interval.n).toBe(1)
    expect(stats.interval.mean).toBeGreaterThan(0)
  })

  test("a new user turn boundary prevents idle time becoming an interval observation", async () => {
    const hooks = createV1Server(inputWithParents(), { timezone: "UTC" })
    await runTimebox(hooks, "ses_a", "30m --reminders 6")
    await hooks["experimental.chat.messages.transform"]!({}, chat("ses_a"))
    await hooks["chat.message"]!({ sessionID: "ses_a" }, {})
    await hooks["experimental.chat.messages.transform"]!({}, chat("ses_a"))
    const state = await readState()
    expect(state.sessions.ses_a.schedules.ses_a.stats.interval.n).toBe(0)
  })
})


describe("V1 file store — locked concurrent access", () => {
  test("serializes concurrent read-modify-write updates from separate store instances without losing records", async () => {
    const first = createV1FileStore({ file: stateFile })
    const second = createV1FileStore({ file: stateFile })
    const count = 24
    const tasks: Array<Promise<void>> = []
    for (let index = 0; index < count; index++) {
      const store = index % 2 === 0 ? first : second
      const sessionID = `ses_concurrent_${index}`
      const record = createBudgetRecord(1_700_000_000_000 + index * 1000, 60_000 * (index + 1), index % 7)
      tasks.push(store.set(sessionID, record))
      // Interleave tombstones so a write cannot drop either the sessions or cancelled array.
      tasks.push(store.setCancelled(`ses_cancel_${index}`, index % 2 === 0))
    }
    await Promise.all(tasks)

    const raw = JSON.parse(await fs.readFile(stateFile, "utf8")) as {
      sessions: Record<string, { allocatedMs: number }>
      cancelled: string[]
    }
    expect(Object.keys(raw.sessions).length).toBe(count)
    for (let index = 0; index < count; index++) {
      expect(raw.sessions[`ses_concurrent_${index}`]?.allocatedMs).toBe(60_000 * (index + 1))
    }
    expect(new Set(raw.cancelled)).toEqual(
      new Set(Array.from({ length: count / 2 }, (_, index) => `ses_cancel_${index * 2}`)),
    )
    expect(await second.get("ses_concurrent_23")).toBeDefined()
    expect(await first.isCancelled("ses_cancel_10")).toBe(true)
    expect(await second.isCancelled("ses_cancel_11")).toBe(false)

    const files = await fs.readdir(dir)
    expect(files.filter((name) => name.endsWith(".lock") || name.endsWith(".tmp"))).toEqual([])
  })

  test("tombstones survive reload, clear cleanly, and legacy state files without a cancelled array still load", async () => {
    const legacy = createBudgetRecord(1_700_000_000_000, 120_000, 6)
    await fs.writeFile(stateFile, JSON.stringify({ version: 1, sessions: { ses_root: legacy } }), "utf8")
    const store = createV1FileStore({ file: stateFile })
    expect(await store.get("ses_root")).toEqual(legacy)
    expect(await store.isCancelled("ses_root")).toBe(false)

    await store.setCancelled("ses_child", true)
    const reloaded = createV1FileStore({ file: stateFile })
    expect(await reloaded.isCancelled("ses_child")).toBe(true)
    expect(await reloaded.get("ses_root")).toEqual(legacy)

    await reloaded.setCancelled("ses_child", false)
    expect(await store.isCancelled("ses_child")).toBe(false)
    expect(await store.get("ses_root")).toEqual(legacy)
  })
})

describe("V1 adapter — local cancellation", () => {
  test("cancel on an inheriting session stops its notices without touching the parent", async () => {
    const now = Date.now()
    await writeState({
      ses_parent: {
        v: 3,
        allocatedMs: 5 * 60_000,
        startedAt: now - 60_000,
        deadlineAt: now + 4 * 60_000,
        updatedAt: now - 60_000,
        reminderCount: 6,
        schedules: {},
      },
    })
    const hooks = createV1Server(inputWithParents({ ses_child: "ses_parent" }), { timezone: "UTC" })
    await runTimebox(hooks, "ses_child", "cancel")

    const child = chat("ses_child")
    await hooks["experimental.chat.messages.transform"]!({}, child)
    expect(child.messages.length).toBe(1)
    expect(JSON.stringify(child)).not.toContain("[TIME BUDGET]")

    const parent = chat("ses_parent")
    await hooks["experimental.chat.messages.transform"]!({}, parent)
    expect(parent.messages.length).toBe(2)
    expect(noticeText(parent.messages)).toContain("Allocated: 5m")

    const state = JSON.parse(await fs.readFile(stateFile, "utf8")) as {
      sessions: Record<string, unknown>
      cancelled: string[]
    }
    expect(state.sessions.ses_parent).toBeDefined()
    expect(state.cancelled).toContain("ses_child")
  })
})
