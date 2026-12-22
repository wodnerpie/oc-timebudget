import { describe, expect, test } from "bun:test"
import { createBudgetRecord, extendBudgetRecord } from "../src/budget.ts"
import { advanceInference } from "../src/engine.ts"
import { normalizeOptions } from "../src/options.ts"
import {
  createReminderState,
  emptyPendingObservations,
  type PendingObservations,
} from "../src/scheduler.ts"
import { parseNotice } from "../scripts/live/notice.ts"

const T0 = Date.parse("2026-12-22T14:30:00.000Z")
const SECOND = 1_000
const MINUTE = 60_000
const UTC = normalizeOptions({ timezone: "UTC" })
const pending = (extra?: Partial<PendingObservations>): PendingObservations => ({
  ...emptyPendingObservations(),
  ...extra,
})

describe("advanceInference — injection only when a reminder is due", () => {
  test("20 simulated inferences immediately after setting 30m / 6 reminders inject exactly one countdown (the initial reminder)", () => {
    let record = createBudgetRecord(T0, 30 * MINUTE, 6)
    const notes: string[] = []
    let deliveries = 0
    for (let index = 0; index < 20; index++) {
      const now = T0 + 100 + index * SECOND
      const result = advanceInference({
        record,
        sessionID: "ses_main",
        now,
        pending: pending({ intervalMs: index === 0 ? undefined : SECOND, modelDurationsMs: [900] }),
        options: UTC,
      })
      record = result.record
      if (result.notice !== undefined) notes.push(result.notice)
      if (result.delivery !== undefined) deliveries += 1
    }
    // Critical regression: the old implementation injected a full countdown on all 20 inferences
    // and only added numbered reminder lines. Now only the due initial reminder is injected.
    expect(notes.length).toBe(1)
    expect(deliveries).toBe(1)
    expect(notes[0]).toContain("[TIME BUDGET]")
    expect(notes[0]).toContain("Reminder: 1 of 6 delivered")
    expect(notes[0]).toContain("Allocated: 30m")

    const schedule = record.schedules.ses_main!
    expect(schedule.count).toBe(6)
    expect(schedule.next).toBe(1)
    expect(schedule.delivered).toEqual([0])
    expect(schedule.skipped).toEqual([])
    // Observations kept accumulating on every inference even though 19 injected nothing.
    expect(schedule.stats.interval.n).toBe(19)
    expect(schedule.stats.inference.n).toBe(20)
    expect(schedule.stats.interval.mean).toBe(SECOND)
  })

  test("no notice is produced when waiting, while timing observations are still folded in and persisted", () => {
    const initial = advanceInference({
      record: createBudgetRecord(T0, 30 * MINUTE, 6),
      sessionID: "ses_a",
      now: T0 + 50,
      pending: pending(),
      options: UTC,
    })
    expect(initial.notice).toBeDefined()
    const second = advanceInference({
      record: initial.record,
      sessionID: "ses_a",
      now: T0 + 2_000,
      pending: pending({
        intervalMs: 1_950,
        modelDurationsMs: [1_500],
        toolCallDurationsMs: [300],
        toolPhases: [{ wallMs: 350, calls: 1, maxConcurrency: 1 }],
      }),
      options: UTC,
    })
    expect(second.notice).toBeUndefined()
    expect(second.delivery).toBeUndefined()
    expect(second.expiration).toBe(false)
    const schedule = second.record.schedules.ses_a!
    expect(schedule.stats.interval.n).toBe(1)
    expect(schedule.stats.interval.mean).toBe(1_950)
    expect(schedule.stats.inference.mean).toBe(1_500)
    expect(schedule.stats.toolCalls).toBe(1)
    expect(schedule.stats.phases.sequential).toBe(1)
    expect(schedule.stats.toolWall.mean).toBe(350)
    // Record returned is a new object with the updated schedule map.
    expect(second.record).not.toBe(initial.record)
    expect(second.record.schedules).not.toBe(initial.record.schedules)
  })

  test("a newly due reminder injects the full notice again and never repeats milestones", () => {
    let record = createBudgetRecord(T0, 30 * MINUTE, 6)
    const first = advanceInference({ record, sessionID: "ses_a", now: T0 + 100, pending: pending(), options: UTC })
    expect(first.delivery?.ordinal).toBe(1)
    record = first.record
    // 5m elapsed: milestone 2 (ideal remaining 25m) is due.
    const due = advanceInference({
      record,
      sessionID: "ses_a",
      now: T0 + 5 * MINUTE + 20,
      pending: pending({ intervalMs: 4_000 }),
      options: UTC,
    })
    expect(due.notice).toBeDefined()
    expect(due.delivery?.ordinal).toBe(2)
    expect(due.notice!).toContain("Reminder: 2 of 6 delivered")
    record = due.record
    // Immediately after, milestone 2 must not be delivered or injected again.
    const again = advanceInference({
      record,
      sessionID: "ses_a",
      now: T0 + 5 * MINUTE + 500,
      pending: pending({ intervalMs: 480 }),
      options: UTC,
    })
    expect(again.notice).toBeUndefined()
    expect(again.delivery).toBeUndefined()
    expect(again.record.schedules.ses_a!.next).toBe(2)
    expect(again.record.schedules.ses_a!.delivered).toEqual([0, 1])
  })

  test("child/subagent inference gets its own schedule and never consumes the main agent's reminders or pollutes its stats", () => {
    let record = createBudgetRecord(T0, 30 * MINUTE, 6)
    // Parent inference 1: initial reminder.
    const parent1 = advanceInference({
      record,
      sessionID: "ses_parent",
      now: T0 + 100,
      pending: pending(),
      options: UTC,
    })
    record = parent1.record
    // Parent inference 2: not due; stats update but no notice.
    const parent2 = advanceInference({
      record,
      sessionID: "ses_parent",
      now: T0 + 2_100,
      pending: pending({ intervalMs: 2_000, modelDurationsMs: [1_700] }),
      options: UTC,
    })
    expect(parent2.notice).toBeUndefined()
    record = parent2.record
    // Child subagent's first inference while inheriting the parent's timer: its own fresh schedule
    // delivers its own initial reminder, with the inherited timer note.
    const child1 = advanceInference({
      record,
      sessionID: "ses_child",
      now: T0 + 3_300,
      pending: pending({ modelDurationsMs: [800] }),
      options: UTC,
      inheritedFrom: "ses_parent",
    })
    expect(child1.notice).toBeDefined()
    expect(child1.delivery?.ordinal).toBe(1)
    expect(child1.notice!).toContain("Reminder: 1 of 6 delivered")
    expect(child1.notice!).toContain("Timer: inherited from parent session ses_parent")
    record = child1.record

    const parentSchedule = record.schedules.ses_parent!
    const childSchedule = record.schedules.ses_child!
    // Child delivery did not advance or alter the parent schedule.
    expect(parentSchedule.next).toBe(1)
    expect(parentSchedule.delivered).toEqual([0])
    expect(parentSchedule.stats.interval.n).toBe(1)
    expect(parentSchedule.stats.interval.mean).toBe(2_000)
    expect(parentSchedule.stats.inference.n).toBe(1)
    expect(parentSchedule.stats.inference.mean).toBe(1_700)
    // Child owns independent state and statistics.
    expect(childSchedule).not.toBe(parentSchedule)
    expect(childSchedule.next).toBe(1)
    expect(childSchedule.delivered).toEqual([0])
    expect(childSchedule.stats.interval.n).toBe(0)
    expect(childSchedule.stats.inference.n).toBe(1)
    expect(childSchedule.stats.inference.mean).toBe(800)

    // Later at 5m+, the parent still receives its own milestone 2.
    const parent3 = advanceInference({
      record,
      sessionID: "ses_parent",
      now: T0 + 5 * MINUTE + 50,
      pending: pending({ intervalMs: 2_500 }),
      options: UTC,
    })
    expect(parent3.delivery?.ordinal).toBe(2)
    expect(parent3.notice!).toContain("Reminder: 2 of 6 delivered")
    expect(parent3.record.schedules.ses_child!.next).toBe(1)
  })

  test("extending preserves each session's progress and moves unresolved milestones", () => {
    let record = createBudgetRecord(T0, 30 * MINUTE, 6)
    const parent = advanceInference({ record, sessionID: "ses_parent", now: T0 + 100, pending: pending(), options: UTC })
    record = parent.record
    const extended = extendBudgetRecord(record, 30 * MINUTE, T0 + 1_000)
    // Allocation is now 60m; next milestone (index 1) is ideal at 10m elapsed / 50m remaining.
    const next = advanceInference({
      record: extended,
      sessionID: "ses_parent",
      now: T0 + 10 * MINUTE,
      pending: pending(),
      options: UTC,
    })
    expect(next.delivery).toMatchObject({ ordinal: 2, idealRemainingMs: 50 * MINUTE })
    expect(next.record.schedules.ses_parent!.delivered).toEqual([0, 1])
  })
})

describe("advanceInference — optional final expiration notice", () => {
  const withExpiration = normalizeOptions({ timezone: "UTC", expirationNotice: true })

  test("delivers one separate expiration notice outside the reminder count once the deadline passes", () => {
    let record = createBudgetRecord(T0, 10 * SECOND, 1)
    // Initial and only scheduled reminder (count 1) at activation.
    const first = advanceInference({ record, sessionID: "ses_a", now: T0 + 100, pending: pending(), options: withExpiration })
    expect(first.notice).toBeDefined()
    expect(first.delivery?.ordinal).toBe(1)
    expect(first.expiration).toBe(false)
    expect(first.notice!).not.toContain("Expiration:")
    record = first.record

    // After the deadline: schedule is complete, but the optional expiration notice fires once.
    const expired = advanceInference({
      record,
      sessionID: "ses_a",
      now: T0 + 10 * SECOND + 200,
      pending: pending({ intervalMs: 10_100 }),
      options: withExpiration,
    })
    expect(expired.delivery).toBeUndefined()
    expect(expired.expiration).toBe(true)
    expect(expired.notice).toBeDefined()
    expect(expired.notice!).toContain("Expiration: final time-budget expiration notice")
    expect(expired.notice!).not.toContain("Reminder:")
    expect(expired.notice!).toContain("Phase: budget exhausted")
    expect(parseNotice(expired.notice!).expiration).toBe(true)
    record = expired.record
    expect(record.schedules.ses_a!.expirationDelivered).toBe(true)

    const later = advanceInference({
      record,
      sessionID: "ses_a",
      now: T0 + 20 * SECOND,
      pending: pending({ intervalMs: 9_800 }),
      options: withExpiration,
    })
    expect(later.expiration).toBe(false)
    expect(later.notice).toBeUndefined()
    // Observations continue even after the schedule and expiration notice are exhausted.
    expect(later.record.schedules.ses_a!.stats.interval.n).toBe(2)
  })

  test("is off by default: past the deadline nothing is injected", () => {
    const initial = advanceInference({
      record: createBudgetRecord(T0, 10 * SECOND, 1),
      sessionID: "ses_a",
      now: T0 + 100,
      pending: pending(),
      options: UTC,
    })
    expect(initial.notice).toBeDefined()
    const expired = advanceInference({
      record: initial.record,
      sessionID: "ses_a",
      now: T0 + 11 * SECOND,
      pending: pending(),
      options: UTC,
    })
    expect(expired.expiration).toBe(false)
    expect(expired.notice).toBeUndefined()
  })

  test("combines a due regular reminder and the expiration notice into the single existing notice", () => {
    // 10s budget, 6 reminders; no prior inference; first inference occurs after the deadline.
    const expired = advanceInference({
      record: createBudgetRecord(T0, 10 * SECOND, 6),
      sessionID: "ses_a",
      now: T0 + 11 * SECOND,
      pending: pending(),
      options: withExpiration,
    })
    expect(expired.delivery?.ordinal).toBe(6)
    expect(expired.delivery?.skippedIndices).toEqual([0, 1, 2, 3, 4])
    expect(expired.expiration).toBe(true)
    expect(expired.notice).toBeDefined()
    expect(expired.notice!).toContain("Reminder: 6 of 6 delivered")
    expect(expired.notice!).toContain("Skipped reminders: 1, 2, 3, 4, 5")
    expect(expired.notice!).toContain("Expiration: final time-budget expiration notice")
    expect(expired.record.schedules.ses_a!.expirationDelivered).toBe(true)
  })
})

describe("advanceInference — multi-session record independence", () => {
  test("a session schedule map never leaks into another session with the same reminder count", () => {
    const record = createBudgetRecord(T0, 30 * MINUTE, 6)
    const a = advanceInference({ record, sessionID: "ses_a", now: T0 + 10, pending: pending(), options: UTC })
    expect(a.record.schedules.ses_a).toBeDefined()
    expect(a.record.schedules.ses_b).toBeUndefined()
    // A snapshot of untouched schedule type remains independent.
    expect(createReminderState(6).next).toBe(0)
  })
})
