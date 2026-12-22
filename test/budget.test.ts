import { describe, expect, test } from "bun:test"
import {
  EXHAUSTED_GUIDANCE,
  EXHAUSTED_HARD_STOP_GUIDANCE,
  RECORD_VERSION,
  TIER_GUIDANCE,
  createBudgetRecord,
  decodeBudgetRecord,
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
import {
  applyPendingObservations,
  createReminderState,
  emptyPendingObservations,
  planReminder,
  type ReminderDelivery,
} from "../src/scheduler.ts"

const THRESHOLDS: Thresholds = { prioritize: 50, verify: 80, finalize: 95 }
const T0 = Date.parse("2026-12-22T14:30:00.000Z")
const HOUR = 3_600_000
const MINUTE = 60_000

describe("BudgetRecord v3", () => {
  test("creates a record whose deadline is start + allocation, with per-session schedules map", () => {
    const record = createBudgetRecord(T0, 3 * HOUR, 6)
    expect(record).toEqual({
      v: RECORD_VERSION,
      allocatedMs: 3 * HOUR,
      startedAt: T0,
      deadlineAt: T0 + 3 * HOUR,
      updatedAt: T0,
      reminderCount: 6,
      schedules: {},
    })
    expect(isBudgetRecord(record)).toBe(true)
  })

  test("extends allocation and deadline while preserving reminder count and session schedules", () => {
    const record = createBudgetRecord(T0, 3 * HOUR, 6)
    const stats = applyPendingObservations(createReminderState(6), {
      ...emptyPendingObservations(),
      intervalMs: 5_000,
    }).stats
    const schedule = { ...createReminderState(6), next: 2, delivered: [0, 1], stats }
    const withProgress: BudgetRecord = {
      ...record,
      schedules: { ses_parent: schedule, ses_child: { ...createReminderState(6), next: 1, delivered: [0] } },
    }
    const later = T0 + 40 * MINUTE
    const extended = extendBudgetRecord(withProgress, 30 * MINUTE, later)
    expect(extended.startedAt).toBe(T0)
    expect(extended.allocatedMs).toBe(3.5 * HOUR)
    expect(extended.deadlineAt).toBe(T0 + 3.5 * HOUR)
    expect(extended.updatedAt).toBe(later)
    expect(extended.reminderCount).toBe(6)
    expect(extended.schedules.ses_parent!.next).toBe(2)
    expect(extended.schedules.ses_parent!.delivered).toEqual([0, 1])
    expect(extended.schedules.ses_parent!.stats).toEqual(stats)
    expect(extended.schedules.ses_child!.delivered).toEqual([0])
    // Cloned, not shared.
    expect(extended.schedules).not.toBe(withProgress.schedules)
    expect(extended.schedules.ses_parent).not.toBe(withProgress.schedules.ses_parent)
    expect(extended.schedules.ses_parent!.delivered).not.toBe(withProgress.schedules.ses_parent!.delivered)
    expect(extended.schedules.ses_parent!.stats).not.toBe(withProgress.schedules.ses_parent!.stats)
    expect(isBudgetRecord(extended)).toBe(true)
  })

  test("rejects malformed records", () => {
    const good = createBudgetRecord(T0, HOUR, 6)
    const validSchedule = createReminderState(6)
    const withSchedule = { ...good, schedules: { ses_a: validSchedule } }
    const bad: unknown[] = [
      null,
      undefined,
      "record",
      [],
      { ...good, v: 1 },
      { ...good, v: 2 },
      { ...good, allocatedMs: 0 },
      { ...good, allocatedMs: -1 },
      { ...good, allocatedMs: Number.NaN },
      { ...good, startedAt: "soon" },
      { ...good, deadlineAt: good.deadlineAt + 1 },
      { ...good, updatedAt: -1 },
      { ...good, reminderCount: -1 },
      { ...good, reminderCount: 101 },
      { ...good, reminderCount: 2.5 },
      { ...good, schedules: undefined },
      { ...good, schedules: [] },
      { ...withSchedule, schedules: { "": validSchedule } },
      { ...withSchedule, schedules: { ses_a: { ...validSchedule, next: 7 } } },
      { ...withSchedule, schedules: { ses_a: { ...validSchedule, count: 101 } } },
      { ...withSchedule, schedules: { ses_a: { ...validSchedule, next: 1, delivered: [] } } },
      { ...withSchedule, schedules: { ses_a: { ...validSchedule, stats: {} } } },
      { ...withSchedule, reminderCount: 5 },
    ]
    for (const value of bad) expect(isBudgetRecord(value)).toBe(false)
    expect(isBudgetRecord(withSchedule)).toBe(true)
  })

  test("decodes legacy V1 records with reminders disabled", () => {
    const legacy = { v: 1, allocatedMs: HOUR, startedAt: T0, deadlineAt: T0 + HOUR, updatedAt: T0 }
    expect(isBudgetRecord(legacy)).toBe(false)
    expect(decodeBudgetRecord(legacy)).toEqual({
      v: RECORD_VERSION,
      allocatedMs: HOUR,
      startedAt: T0,
      deadlineAt: T0 + HOUR,
      updatedAt: T0,
      reminderCount: 0,
      schedules: {},
    })
    expect(decodeBudgetRecord({ ...legacy, deadlineAt: 0 })).toBeUndefined()
    expect(decodeBudgetRecord("nope")).toBeUndefined()
    const modern = createBudgetRecord(T0, HOUR, 3)
    expect(decodeBudgetRecord(modern)).toBe(modern)
  })

  test("decodes legacy V2 shared reminder state onto the owner session", () => {
    const reminder = { ...createReminderState(6), next: 1, delivered: [0] }
    const legacyV2 = {
      v: 2,
      allocatedMs: HOUR,
      startedAt: T0,
      deadlineAt: T0 + HOUR,
      updatedAt: T0,
      reminder,
    }
    const decoded = decodeBudgetRecord(legacyV2, "ses_owner")
    expect(decoded?.v).toBe(RECORD_VERSION)
    expect(decoded?.reminderCount).toBe(6)
    expect(decoded?.schedules.ses_owner).toEqual(reminder)
    expect(decodeBudgetRecord(legacyV2)?.schedules).toEqual({})
    expect(decodeBudgetRecord({ ...legacyV2, reminder: undefined })).toBeUndefined()
  })
})

describe("snapshotBudget", () => {
  const record = createBudgetRecord(T0, 3 * HOUR, 6)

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
    const now = record.deadlineAt + 4 * MINUTE + 12_000
    const snapshot = snapshotBudget(record, now)
    expect(snapshot.elapsedMs).toBe(3 * HOUR + 4 * MINUTE + 12_000)
    expect(snapshot.remainingMs).toBe(0)
    expect(snapshot.overMs).toBe(4 * MINUTE + 12_000)
    expect(snapshot.consumedPercent).toBeCloseTo(102.3333, 3)
  })

  test("a system clock earlier than the start never yields negative elapsed or excess remaining", () => {
    const snapshot = snapshotBudget(record, T0 - MINUTE)
    expect(snapshot.elapsedMs).toBe(0)
    expect(snapshot.remainingMs).toBe(3 * HOUR)
    expect(snapshot.overMs).toBe(0)
    expect(snapshot.consumedPercent).toBe(0)
  })
})

describe("tierFor", () => {
  const record = createBudgetRecord(T0, 100_000, 0)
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
  const record = createBudgetRecord(T0, 3 * HOUR, 6)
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
    expect(text).not.toContain("Reminder:")
  })

  test("evolves guidance and phase at each threshold", () => {
    const normal = render(10 * MINUTE)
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
    const text = render(3 * HOUR + (4 * MINUTE + 12_000))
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

    const beforeDeadline = render(MINUTE, { hardStop: true })
    expect(beforeDeadline).not.toContain("Hard stop:")
    expect(beforeDeadline).toContain(TIER_GUIDANCE.normal)
  })

  test("inherited budgets name the parent session", () => {
    const text = render(MINUTE, { inheritedFrom: "ses_parent" })
    expect(text).toContain("Timer: inherited from parent session ses_parent (shared start time and deadline)")
  })

  test("deadline exactly reached is exhausted without overtime", () => {
    const text = render(3 * HOUR)
    expect(text).toContain("Remaining: 0s\n")
    expect(text).toContain("— deadline reached")
    expect(text).toContain("Budget consumed: 100.0%")
    expect(text).toContain("Phase: budget exhausted")
  })

  test("a delivered reminder reports ideal and actual remaining time, plus lateness/earliness", () => {
    // 30m budget with 6 reminders: reminder 2 is ideal at 25m remaining (elapsed 5m).
    const small = createBudgetRecord(T0, 30 * MINUTE, 6)
    const lateSnapshot = snapshotBudget(small, T0 + 5 * MINUTE + 2_000) // actual remaining 24m 58s, 2s late
    const latePlan = planReminder({
      reminder: { ...createReminderState(6), next: 1 },
      startedAt: T0,
      allocatedMs: small.allocatedMs,
      now: T0 + 5 * MINUTE + 2_000,
    })
    const late = renderBudgetNotice({
      snapshot: lateSnapshot,
      thresholds: THRESHOLDS,
      hardStop: false,
      timezone: "UTC",
      reminder: latePlan.delivery!,
    })
    expect(late).toContain(
      "Reminder: 2 of 6 delivered — ideal remaining 25m; actual remaining 24m 58s; 2s late\n",
    )
    expect(late).toContain("Remaining: 24m 58s\n")

    const earlySnapshot = snapshotBudget(small, T0 + 5 * MINUTE - 20_000) // actual remaining 25m 20s, 20s early
    const earlyDelivery: ReminderDelivery = {
      index: 1,
      ordinal: 2,
      count: 6,
      idealAt: T0 + 5 * MINUTE,
      idealRemainingMs: 25 * MINUTE,
      deltaMs: -20_000,
      actualRemainingMs: 25 * MINUTE + 20_000,
      actualOverMs: 0,
      skippedIndices: [],
      prediction: { intervalMs: 1_000, uncertaintyMs: 0, effectiveMs: 1_000, source: "components", samples: 0 },
    }
    const early = renderBudgetNotice({
      snapshot: earlySnapshot,
      thresholds: THRESHOLDS,
      hardStop: false,
      timezone: "UTC",
      reminder: earlyDelivery,
    })
    expect(early).toContain(
      "Reminder: 2 of 6 delivered — ideal remaining 25m; actual remaining 25m 20s; 20s early\n",
    )
  })

  test("overtaken reminders are listed as skipped, not delivered as a burst", () => {
    const small = createBudgetRecord(T0, 30 * MINUTE, 6)
    // 12m elapsed: milestones at 5m and 10m are overdue; latest (10m) is delivered, the 5m one skipped.
    const now = T0 + 12 * MINUTE
    const plan = planReminder({
      reminder: { ...createReminderState(6), next: 1 },
      startedAt: T0,
      allocatedMs: small.allocatedMs,
      now,
    })
    expect(plan.delivery?.index).toBe(2)
    expect(plan.delivery?.skippedIndices).toEqual([1])
    const text = renderBudgetNotice({
      snapshot: snapshotBudget(small, now),
      thresholds: THRESHOLDS,
      hardStop: false,
      timezone: "UTC",
      reminder: plan.delivery!,
    })
    expect(text).toContain("Reminder: 3 of 6 delivered — ideal remaining 20m; actual remaining 18m; 2m late")
    expect(text).toContain("Skipped reminders: 2 (overtaken during a long step; not sent)")
    expect(text).not.toContain("Reminder: 2 of 6")
  })
  test("the optional final expiration notice is distinct from numbered reminders", () => {
    const text = render(3 * HOUR, { expiration: true })
    expect(text).toContain("Expiration: final time-budget expiration notice (outside the scheduled reminder count)\n")
    expect(text).not.toContain("Reminder:")
    expect(text).toContain("Phase: budget exhausted")
  })
})

describe("hardStopMessage", () => {
  test("names the blocked tool and the overtime", () => {
    const record: BudgetRecord = createBudgetRecord(T0, 100_000, 0)
    const snapshot = snapshotBudget(record, T0 + 120_000 + 5_000)
    const message = hardStopMessage("shell", snapshot)
    expect(message).toContain("Time budget exhausted")
    expect(message).toContain("over budget by 25s")
    expect(message).toContain('blocked the "shell" tool call')
    expect(message).toContain("/timebox extend <duration>")
  })
})
