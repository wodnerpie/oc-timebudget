import { describe, expect, test } from "bun:test"
import {
  EXHAUSTED_GUIDANCE,
  EXHAUSTED_HARD_STOP_GUIDANCE,
  TIER_GUIDANCE,
  createBudgetRecord,
  extendBudgetRecord,
  formatDeadline,
  formatZonedDateTime,
  guidanceFor,
  hardStopMessage,
  isBudgetRecord,
  renderBudgetNotice,
  snapshotBudget,
  tierFor,
  type BudgetRecord,
} from "../src/budget.ts"
import type { Thresholds } from "../src/options.ts"

const THRESHOLDS: Thresholds = { prioritize: 50, verify: 80, finalize: 95 }
const T0 = Date.parse("2026-12-22T14:30:00.000Z")
const HOUR = 3_600_000

describe("BudgetRecord", () => {
  test("creates a record whose deadline is start + allocation", () => {
    const record = createBudgetRecord(T0, 3 * HOUR)
    expect(record).toEqual({
      v: 1,
      allocatedMs: 3 * HOUR,
      startedAt: T0,
      deadlineAt: T0 + 3 * HOUR,
      updatedAt: T0,
    })
    expect(isBudgetRecord(record)).toBe(true)
  })

  test("extends allocation and deadline while preserving the start time", () => {
    const record = createBudgetRecord(T0, 3 * HOUR)
    const later = T0 + 40 * 60_000
    const extended = extendBudgetRecord(record, 30 * 60_000, later)
    expect(extended.startedAt).toBe(T0)
    expect(extended.allocatedMs).toBe(3.5 * HOUR)
    expect(extended.deadlineAt).toBe(T0 + 3.5 * HOUR)
    expect(extended.updatedAt).toBe(later)
    expect(isBudgetRecord(extended)).toBe(true)
  })

  test("rejects malformed records", () => {
    const good = createBudgetRecord(T0, HOUR)
    const bad: unknown[] = [
      null,
      undefined,
      "record",
      [],
      { ...good, v: 2 },
      { ...good, allocatedMs: 0 },
      { ...good, allocatedMs: -1 },
      { ...good, allocatedMs: Number.NaN },
      { ...good, startedAt: "soon" },
      { ...good, deadlineAt: good.deadlineAt + 1 },
      { ...good, updatedAt: -1 },
    ]
    for (const value of bad) expect(isBudgetRecord(value)).toBe(false)
  })
})

describe("snapshotBudget", () => {
  const record = createBudgetRecord(T0, 3 * HOUR)

  test("at creation", () => {
    const snapshot = snapshotBudget(record, T0)
    expect(snapshot.elapsedMs).toBe(0)
    expect(snapshot.remainingMs).toBe(3 * HOUR)
    expect(snapshot.overMs).toBe(0)
    expect(snapshot.consumedPercent).toBe(0)
  })

  test("mid-budget matches the brief's example numbers", () => {
    // 1h 52m 14s elapsed of a 3h budget.
    const now = T0 + (1 * 3600 + 52 * 60 + 14) * 1000
    const snapshot = snapshotBudget(record, now)
    expect(snapshot.elapsedMs).toBe(6734 * 1000)
    expect(snapshot.remainingMs).toBe((3 * 3600 - 6734) * 1000)
    expect(snapshot.overMs).toBe(0)
    expect(snapshot.consumedPercent).toBeCloseTo(62.3518518, 5)
    expect(now + snapshot.remainingMs).toBe(record.deadlineAt)
  })

  test("at the exact deadline", () => {
    const snapshot = snapshotBudget(record, record.deadlineAt)
    expect(snapshot.elapsedMs).toBe(3 * HOUR)
    expect(snapshot.remainingMs).toBe(0)
    expect(snapshot.overMs).toBe(0)
    expect(snapshot.consumedPercent).toBe(100)
  })

  test("after the deadline keeps counting elapsed and reports overtime", () => {
    const now = record.deadlineAt + 4 * 60_000 + 12_000
    const snapshot = snapshotBudget(record, now)
    expect(snapshot.elapsedMs).toBe(3 * HOUR + 4 * 60_000 + 12_000)
    expect(snapshot.remainingMs).toBe(0)
    expect(snapshot.overMs).toBe(4 * 60_000 + 12_000)
    expect(snapshot.consumedPercent).toBeCloseTo(102.3333, 3)
  })

  test("a system clock earlier than the start never yields negative elapsed or excess remaining", () => {
    const snapshot = snapshotBudget(record, T0 - 60_000)
    expect(snapshot.elapsedMs).toBe(0)
    expect(snapshot.remainingMs).toBe(3 * HOUR)
    expect(snapshot.overMs).toBe(0)
    expect(snapshot.consumedPercent).toBe(0)
  })
})

describe("tierFor", () => {
  const record = createBudgetRecord(T0, 100_000)
  const tierAt = (percent: number, thresholds: Thresholds = THRESHOLDS) =>
    tierFor(snapshotBudget(record, T0 + percent * 1000), thresholds)

  test("uses the default thresholds with inclusive lower bounds", () => {
    expect(tierAt(0)).toBe("normal")
    expect(tierAt(49.999)).toBe("normal")
    expect(tierAt(50)).toBe("prioritize")
    expect(tierAt(79.999)).toBe("prioritize")
    expect(tierAt(80)).toBe("verify")
    expect(tierAt(94.999)).toBe("verify")
    expect(tierAt(95)).toBe("finalize")
    expect(tierAt(99.999)).toBe("finalize")
    expect(tierAt(100)).toBe("exhausted")
    expect(tierAt(130)).toBe("exhausted")
  })

  test("respects custom thresholds", () => {
    const custom: Thresholds = { prioritize: 10, verify: 30, finalize: 60 }
    expect(tierAt(5, custom)).toBe("normal")
    expect(tierAt(10, custom)).toBe("prioritize")
    expect(tierAt(29, custom)).toBe("prioritize")
    expect(tierAt(30, custom)).toBe("verify")
    expect(tierAt(60, custom)).toBe("finalize")
    expect(tierAt(100, custom)).toBe("exhausted")
  })
})

describe("guidanceFor", () => {
  test("returns the adaptive guidance for each tier", () => {
    expect(guidanceFor("normal", false)).toBe(TIER_GUIDANCE.normal)
    expect(guidanceFor("prioritize", false)).toBe(TIER_GUIDANCE.prioritize)
    expect(guidanceFor("verify", false)).toBe(TIER_GUIDANCE.verify)
    expect(guidanceFor("finalize", false)).toBe(TIER_GUIDANCE.finalize)
    expect(guidanceFor("exhausted", false)).toBe(EXHAUSTED_GUIDANCE)
    expect(guidanceFor("exhausted", true)).toBe(EXHAUSTED_HARD_STOP_GUIDANCE)
    // Hard stop does not change guidance while time remains.
    expect(guidanceFor("finalize", true)).toBe(TIER_GUIDANCE.finalize)
  })
})

describe("deadline formatting", () => {
  const instant = Date.parse("2026-12-22T16:30:00.000Z")

  test("renders UTC deterministically", () => {
    expect(formatZonedDateTime(instant, "UTC")).toBe("2026-12-22 16:30:00 UTC+00:00")
    expect(formatDeadline(instant, "UTC")).toBe("2026-12-22 16:30:00 UTC+00:00 (2026-12-22T16:30:00.000Z)")
  })

  test("renders an IANA zone with its offset", () => {
    expect(formatDeadline(instant, "Europe/Paris")).toBe(
      "2026-12-22 17:30:00 UTC+01:00 (2026-12-22T16:30:00.000Z)",
    )
    expect(formatDeadline(Date.parse("2026-07-01T12:00:00Z"), "America/New_York")).toBe(
      "2026-07-01 08:00:00 UTC-04:00 (2026-07-01T12:00:00.000Z)",
    )
  })
})

describe("renderBudgetNotice", () => {
  const record = createBudgetRecord(T0, 3 * HOUR)
  const at = (elapsedMs: number) => snapshotBudget(record, T0 + elapsedMs)
  const render = (elapsedMs: number, extra?: Partial<Parameters<typeof renderBudgetNotice>[0]>) =>
    renderBudgetNotice({
      snapshot: at(elapsedMs),
      thresholds: THRESHOLDS,
      hardStop: false,
      timezone: "UTC",
      ...extra,
    })

  test("includes every required field with the brief's example shape", () => {
    const text = render((1 * 3600 + 52 * 60 + 14) * 1000)
    expect(text.startsWith("[TIME BUDGET]\n")).toBe(true)
    expect(text).toContain("Allocated: 3h\n")
    expect(text).toContain("Elapsed: 1h 52m 14s\n")
    expect(text).toContain("Remaining: 1h 07m 46s\n")
    expect(text).toContain("Budget consumed: 62.3%\n")
    expect(text).toContain("Deadline: 2026-12-22 17:30:00 UTC+00:00 (2026-12-22T17:30:00.000Z)\n")
    expect(text).toContain("Phase: prioritize implementation and completion\n")
    expect(text).toContain(TIER_GUIDANCE.prioritize)
    expect(text).toContain("This is not a user message.")
  })

  test("evolves guidance and phase at each threshold", () => {
    const normal = render(10 * 60_000)
    expect(normal).toContain("Phase: normal pace")
    expect(normal).toContain(TIER_GUIDANCE.normal)

    const prioritize = render(0.5 * 3 * HOUR) // 50% exactly
    expect(prioritize).toContain("Phase: prioritize implementation and completion")
    expect(prioritize).toContain(TIER_GUIDANCE.prioritize)

    const verify = render(0.8 * 3 * HOUR) // 80%
    expect(verify).toContain("Phase: verification, bug fixes and deliverables")
    expect(verify).toContain(TIER_GUIDANCE.verify)

    const finalize = render(0.95 * 3 * HOUR) // 95%
    expect(finalize).toContain("Phase: finalize and report")
    expect(finalize).toContain(TIER_GUIDANCE.finalize)
  })

  test("custom thresholds change when guidance switches", () => {
    const text = render(0.3 * 3 * HOUR, { thresholds: { prioritize: 20, verify: 25, finalize: 90 } }) // 30%
    expect(text).toContain("Budget consumed: 30.0%")
    expect(text).toContain("Phase: verification, bug fixes and deliverables")
  })

  test("exhausted budget reports overtime and the stop guidance", () => {
    const text = render(3 * HOUR + (4 * 60_000 + 12_000))
    expect(text).toContain("Allocated: 3h\n")
    expect(text).toContain("Elapsed: 3h 04m 12s\n")
    expect(text).toContain("Remaining: 0s (over budget by 4m 12s)\n")
    expect(text).toContain("Budget consumed: 102.3%\n")
    expect(text).toContain("— passed 4m 12s ago")
    expect(text).toContain("Phase: budget exhausted")
    expect(text).toContain(EXHAUSTED_GUIDANCE)
    expect(text).not.toContain("Hard stop:")
  })

  test("hard-stop mode marks exhausted notices and swaps the guidance", () => {
    const active = render(3 * HOUR + 1_000, { hardStop: true })
    expect(active).toContain("Hard stop: ACTIVE — tool calls are blocked")
    expect(active).toContain(EXHAUSTED_HARD_STOP_GUIDANCE)
    expect(active).not.toContain(EXHAUSTED_GUIDANCE)

    const beforeDeadline = render(60_000, { hardStop: true })
    expect(beforeDeadline).not.toContain("Hard stop:")
    expect(beforeDeadline).toContain(TIER_GUIDANCE.normal)
  })

  test("inherited budgets name the parent session", () => {
    const text = render(60_000, { inheritedFrom: "ses_parent" })
    expect(text).toContain("Timer: inherited from parent session ses_parent (shared start time and deadline)")
  })

  test("deadline exactly reached is exhausted without overtime", () => {
    const text = render(3 * HOUR)
    expect(text).toContain("Remaining: 0s\n")
    expect(text).toContain("— deadline reached")
    expect(text).toContain("Budget consumed: 100.0%")
    expect(text).toContain("Phase: budget exhausted")
  })
})

describe("hardStopMessage", () => {
  test("names the blocked tool and the overtime", () => {
    const record: BudgetRecord = createBudgetRecord(T0, 100_000)
    const snapshot = snapshotBudget(record, T0 + 120_000 + 5_000)
    const message = hardStopMessage("shell", snapshot)
    expect(message).toContain("Time budget exhausted")
    expect(message).toContain("over budget by 25s")
    expect(message).toContain('blocked the "shell" tool call')
    expect(message).toContain("/timebox extend <duration>")
  })
})
