import { describe, expect, test } from "bun:test"
import { createBudgetRecord, type BudgetRecord } from "../src/budget.ts"
import {
  TIMEBOX_USAGE,
  TimeboxCommandError,
  describeStatus,
  executeTimeboxCommand,
  type CommandRuntime,
} from "../src/commands.ts"
import { MAX_DURATION_MS } from "../src/duration.ts"
import { normalizeOptions } from "../src/options.ts"
import type { BudgetStore } from "../src/store.ts"

const T0 = Date.parse("2026-12-22T14:30:00.000Z")
const MINUTE = 60_000
const HOUR = 3_600_000

class MemoryStore implements BudgetStore {
  readonly records = new Map<string, BudgetRecord>()
  async get(sessionID: string) {
    return this.records.get(sessionID)
  }
  async set(sessionID: string, record: BudgetRecord) {
    this.records.set(sessionID, record)
  }
  async remove(sessionID: string) {
    this.records.delete(sessionID)
  }
}

function harness(input?: {
  sessionID?: string
  now?: number
  parents?: Record<string, string | undefined>
  records?: Record<string, BudgetRecord>
  options?: unknown
}) {
  const store = new MemoryStore()
  for (const [id, record] of Object.entries(input?.records ?? {})) store.records.set(id, record)
  const sessionID = input?.sessionID ?? "ses_root"
  const parents = input?.parents ?? {}
  const runtime = (now = input?.now ?? T0): CommandRuntime => ({
    sessionID,
    now,
    store,
    options: normalizeOptions(input?.options ?? { timezone: "UTC" }),
    getParent: async (id) => parents[id],
  })
  const run = (args: string, now?: number) => executeTimeboxCommand(args, runtime(now))
  return { store, run, runtime, sessionID }
}

describe("executeTimeboxCommand — set", () => {
  test("/timebox 3h starts a fresh budget and returns human + model notices", async () => {
    const { run, store } = harness()
    const outcome = await run("3h")
    expect(outcome.action).toBe("set")
    expect(outcome.description).toBe("Timebox set: 3h (ends 2026-12-22 17:30:00 UTC+00:00)")
    expect(outcome.modelText).toContain("allocated 3h")
    expect(outcome.modelText).toContain("2026-12-22T17:30:00.000Z")
    expect(store.records.get("ses_root")).toEqual({
      v: 1,
      allocatedMs: 3 * HOUR,
      startedAt: T0,
      deadlineAt: T0 + 3 * HOUR,
      updatedAt: T0,
    })
    expect(outcome.record).toEqual(store.records.get("ses_root")!)
  })

  test.each([
    ["1h 30m", 1.5 * HOUR],
    ["1h30m", 1.5 * HOUR],
    ["90m", 1.5 * HOUR],
    ["90", 1.5 * HOUR],
    ["45s", 45_000],
    ["2 hours", 2 * HOUR],
    ["0.5h", 30 * MINUTE],
  ])("accepts duration form %p", async (args, expectedMs) => {
    const { run, store } = harness()
    await run(args)
    expect(store.records.get("ses_root")?.allocatedMs).toBe(expectedMs)
  })

  test("/timebox set 2h and /timebox start 2h work as explicit forms", async () => {
    const { run, store } = harness()
    expect((await run("set 2h")).action).toBe("set")
    expect(store.records.get("ses_root")?.allocatedMs).toBe(2 * HOUR)
    expect((await run("start 5m")).action).toBe("set")
    expect(store.records.get("ses_root")?.allocatedMs).toBe(5 * MINUTE)
  })

  test("re-setting replaces the previous timer with a new start time", async () => {
    const { run, store } = harness()
    await run("3h", T0)
    const later = T0 + 40 * MINUTE
    const outcome = await run("1h", later)
    expect(outcome.record).toEqual(createBudgetRecord(later, HOUR))
    expect(store.records.get("ses_root")?.startedAt).toBe(later)
  })

  test("rejects unparsable input without touching the store", async () => {
    const { run, store } = harness()
    await expect(run("soon")).rejects.toBeInstanceOf(TimeboxCommandError)
    await expect(run("soon")).rejects.toThrow("Could not parse")
    await expect(run("0s")).rejects.toThrow("greater than zero")
    expect(store.records.size).toBe(0)
  })
})

describe("executeTimeboxCommand — status and help", () => {
  test("status reports no active budget", async () => {
    const { run } = harness()
    const outcome = await run("status")
    expect(outcome.action).toBe("status")
    expect(outcome.description).toBe("Timebox: no active time budget for this session.")
    expect(outcome.modelText).toContain("No time budget is active")
  })

  test("status reports remaining, allocation, percentage and deadline", async () => {
    const { run } = harness({ records: { ses_root: createBudgetRecord(T0, 3 * HOUR) } })
    const outcome = await run("status", T0 + 40 * MINUTE)
    expect(outcome.action).toBe("status")
    expect(outcome.description).toBe(
      "Timebox: 2h 20m left of 3h (22.2% used) · deadline 2026-12-22 17:30:00 UTC+00:00",
    )
    expect(outcome.modelText).toContain("allocated 3h")
    expect(outcome.modelText).toContain("elapsed 40m")
    expect(outcome.modelText).toContain("remaining 2h 20m")
    expect(outcome.modelText).toContain("consumed 22.2%")
    expect(outcome.modelText).toContain("phase normal pace")
  })

  test("status reports exhaustion and overtime after the deadline", async () => {
    const { run } = harness({ records: { ses_root: createBudgetRecord(T0, HOUR) } })
    const outcome = await run("status", T0 + HOUR + 4 * MINUTE + 12_000)
    expect(outcome.description).toBe(
      "Timebox: EXHAUSTED — over budget by 4m 12s (107.0% used) · deadline 2026-12-22 15:30:00 UTC+00:00",
    )
    expect(outcome.modelText).toContain("0s (over budget by 4m 12s)")
    expect(outcome.modelText).toContain("phase budget exhausted")
  })

  test("help (empty args and help subcommand) includes usage and current status", async () => {
    const empty = await harness().run("")
    expect(empty.action).toBe("help")
    expect(empty.description).toBe(`Timebox usage: ${TIMEBOX_USAGE}`)
    expect(empty.modelText).toContain(TIMEBOX_USAGE)
    expect(empty.modelText).toContain("No time budget is active")

    const withBudget = harness({ records: { ses_root: createBudgetRecord(T0, 3 * HOUR) } })
    const help = await withBudget.run("help", T0 + 40 * MINUTE)
    expect(help.description).toContain("2h 20m left of 3h (22.2% used)")
    expect(help.description).toContain(TIMEBOX_USAGE)
    expect((await withBudget.run("?", T0)).action).toBe("help")
  })

  test("status rejects extra arguments", async () => {
    await expect(harness().run("status please")).rejects.toThrow("status takes no arguments")
  })
})

describe("executeTimeboxCommand — extend", () => {
  test("extends the allocation and deadline while keeping the start time", async () => {
    const { run, store } = harness({ records: { ses_root: createBudgetRecord(T0, 3 * HOUR) } })
    const now = T0 + 40 * MINUTE
    const outcome = await run("extend 30m", now)
    expect(outcome.action).toBe("extend")
    expect(outcome.description).toBe(
      "Timebox extended by 30m: 2h 50m left of 3h 30m (19.0% used) · deadline 2026-12-22 18:00:00 UTC+00:00",
    )
    expect(store.records.get("ses_root")).toEqual({
      v: 1,
      allocatedMs: 3.5 * HOUR,
      startedAt: T0,
      deadlineAt: T0 + 3.5 * HOUR,
      updatedAt: now,
    })
  })

  test("supports add/+ aliases and uppercase units", async () => {
    const { run, store } = harness({ records: { ses_root: createBudgetRecord(T0, HOUR) } })
    await run("add 15M", T0)
    expect(store.records.get("ses_root")?.allocatedMs).toBe(HOUR + 15 * MINUTE)
    await run("+10m", T0)
    expect(store.records.get("ses_root")?.allocatedMs).toBe(HOUR + 25 * MINUTE)
  })

  test("extending an exhausted budget can make it active again", async () => {
    const { run } = harness({ records: { ses_root: createBudgetRecord(T0, HOUR) } })
    const outcome = await run("extend 10m", T0 + HOUR + 4 * MINUTE)
    expect(outcome.description).toContain("6m left of 1h 10m")
    expect(outcome.description).not.toContain("independent")
  })

  test("still exhausted when the extension does not cover the overtime", async () => {
    const { run } = harness({ records: { ses_root: createBudgetRecord(T0, HOUR) } })
    const outcome = await run("extend 2m", T0 + HOUR + 5 * MINUTE)
    expect(outcome.description).toContain("over budget by 3m of 1h 02m")
    expect(outcome.description).toContain("104.8% used")
  })

  test("errors without an active budget, without a duration, on bad input and past the maximum", async () => {
    await expect(harness().run("extend 30m")).rejects.toThrow("no active time budget to extend")
    await expect(harness({ records: { ses_root: createBudgetRecord(T0, HOUR) } }).run("extend")).rejects.toThrow(
      "extend needs a duration",
    )
    await expect(harness({ records: { ses_root: createBudgetRecord(T0, HOUR) } }).run("extend soon")).rejects.toThrow(
      "Could not parse",
    )
    await expect(
      harness({ records: { ses_root: createBudgetRecord(T0, MAX_DURATION_MS) } }).run("extend 1s"),
    ).rejects.toThrow("maximum budget")
  })
})

describe("executeTimeboxCommand — cancel", () => {
  test("removes the timer and reports what was left", async () => {
    const { run, store } = harness({ records: { ses_root: createBudgetRecord(T0, 3 * HOUR) } })
    const outcome = await run("cancel", T0 + 40 * MINUTE)
    expect(outcome.action).toBe("cancel")
    expect(outcome.description).toBe("Timebox cancelled (it had 2h 20m left).")
    expect(outcome.modelText).toContain("cancelled")
    expect(store.records.has("ses_root")).toBe(false)
    expect((await run("status", T0 + 40 * MINUTE)).description).toBe("Timebox: no active time budget for this session.")
  })

  test("reports overtime when cancelling an exhausted timer", async () => {
    const { run } = harness({ records: { ses_root: createBudgetRecord(T0, HOUR) } })
    const outcome = await run("cancel", T0 + HOUR + 5 * MINUTE)
    expect(outcome.description).toBe("Timebox cancelled (it was over budget by 5m (108.3% used)).")
  })

  test("cancelling with nothing active is an idempotent notice", async () => {
    const outcome = await harness().run("cancel")
    expect(outcome.action).toBe("cancel")
    expect(outcome.description).toContain("nothing to cancel")
  })

  test("clear and off aliases work", async () => {
    for (const word of ["clear", "off", "stop"]) {
      const { run, store } = harness({ records: { ses_root: createBudgetRecord(T0, HOUR) } })
      await run(word)
      expect(store.records.size).toBe(0)
    }
  })
})

describe("subagent inheritance and commands", () => {
  const parentRecord = createBudgetRecord(T0, 5 * 60_000)
  const parents = { ses_child: "ses_root", ses_grandchild: "ses_child" }

  test("status resolves the inherited budget through the parent chain", async () => {
    const { run, runtime } = harness({ sessionID: "ses_grandchild", parents, records: { ses_root: parentRecord } })
    const outcome = await run("status", T0 + 60_000)
    expect(outcome.description).toBe(
      "Timebox: 4m left of 5m (20.0% used) · deadline 2026-12-22 14:35:00 UTC+00:00 · inherited from parent",
    )
    expect(outcome.modelText).toContain("inherited from parent session ses_root")
    expect(outcome.record).toEqual(parentRecord)
    expect(runtime().sessionID).toBe("ses_grandchild")
  })

  test("describeStatus exposes the same inherited status", async () => {
    const { runtime, store } = harness()
    const record = createBudgetRecord(T0, 5 * MINUTE)
    await store.set("ses_root", record)
    const resolved = { record, sourceSessionID: "ses_root", inherited: true }
    expect(describeStatus(resolved, T0 + 60_000, runtime().options)).toContain("inherited from parent")
  })

  test("extend on an inheriting session copies the inherited timer and extends only that session", async () => {
    const { run, store } = harness({ sessionID: "ses_child", parents, records: { ses_root: parentRecord } })
    const now = T0 + 60_000
    const outcome = await run("extend 2m", now)
    expect(outcome.description).toContain("now independent of the parent budget")
    expect(outcome.description).toContain("6m left of 7m")
    expect(store.records.get("ses_child")).toEqual({
      v: 1,
      allocatedMs: 7 * MINUTE,
      startedAt: T0,
      deadlineAt: T0 + 7 * MINUTE,
      updatedAt: now,
    })
    // The parent's budget is untouched.
    expect(store.records.get("ses_root")).toEqual(parentRecord)
  })

  test("cancel refuses to cancel an inherited timer", async () => {
    const { run } = harness({ sessionID: "ses_child", parents, records: { ses_root: parentRecord } })
    await expect(run("cancel")).rejects.toThrow("inherits its time budget from parent session ses_root")
  })

  test("setting a budget on a child creates its own independent timer", async () => {
    const { run, store } = harness({ sessionID: "ses_child", parents, records: { ses_root: parentRecord } })
    const now = T0 + 2 * MINUTE
    await run("10m", now)
    expect(store.records.get("ses_child")).toEqual(createBudgetRecord(now, 10 * MINUTE))
    expect(store.records.get("ses_root")).toEqual(parentRecord)
  })

  test("inheritToSubagents: false disables ancestor lookup", async () => {
    const { run } = harness({
      sessionID: "ses_child",
      parents,
      records: { ses_root: parentRecord },
      options: { inheritToSubagents: false, timezone: "UTC" },
    })
    expect((await run("status")).description).toBe("Timebox: no active time budget for this session.")
  })

  test("parent lookup failures are treated as no parent", async () => {
    const store = new MemoryStore()
    const outcome = await executeTimeboxCommand("status", {
      sessionID: "ses_orphan",
      now: T0,
      store,
      options: normalizeOptions({ timezone: "UTC" }),
      getParent: async () => {
        throw new Error("session gone")
      },
    })
    expect(outcome.description).toBe("Timebox: no active time budget for this session.")
  })
})
