import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { createV1Server, type V1Hooks, type V1PluginInput } from "../src/v1.ts"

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
  await fs.rm(dir, { recursive: true, force: true })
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
    // Re-running against a fresh copy of the same stored history yields one notice again (no accumulation).
    const second = chat("ses_a")
    await hooks["experimental.chat.messages.transform"]!({}, second)
    expect(second.messages.length).toBe(2)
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

  test("subagent sessions inherit the parent deadline without resetting it", async () => {
    const now = Date.now()
    await writeState({
      ses_parent: {
        v: 1,
        allocatedMs: 5 * 60_000,
        startedAt: now - 60_000,
        deadlineAt: now + 4 * 60_000,
        updatedAt: now - 60_000,
      },
    })
    const hooks = createV1Server(inputWithParents({ ses_child: "ses_parent" }), { timezone: "UTC" })
    const output = chat("ses_child")
    await hooks["experimental.chat.messages.transform"]!({}, output)
    const text = noticeText(output.messages)
    expect(text).toContain("Allocated: 5m")
    expect(text).toContain("Timer: inherited from parent session ses_parent")
    // Elapsed is already at least a minute: the timer was not restarted for the child.
    expect(text).not.toContain("Elapsed: 0s")
    expect(text).toContain("Remaining: 3m 5")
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

    const guideOnly = createV1Server(inputWithParents(), { timezone: "UTC" })
    expect(guideOnly["tool.execute.before"]).toBeUndefined()
    const output = chat("ses_a")
    await guideOnly["experimental.chat.messages.transform"]!({}, output)
    const notice = noticeText(output.messages)
    expect(notice).toContain("Phase: budget exhausted")
    expect(notice).toContain("Stop further unnecessary work")
    expect(notice).not.toContain("Hard stop:")

    const hardStop = createV1Server(inputWithParents(), { timezone: "UTC", hardStop: true })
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
