import { describe, expect, test } from "bun:test"
import {
  EWMA_ALPHA,
  LATE_WEIGHT,
  OVERHEAD_MS,
  PRIOR_INFERENCE_MS,
  UNCERTAINTY_BUFFER,
  applyPendingObservations,
  createReminderState,
  emptyPendingObservations,
  emptySchedulerStats,
  isReminderState,
  milestoneAtMs,
  milestoneElapsedMs,
  milestoneRemainingList,
  milestoneRemainingMs,
  observeValue,
  planReminder,
  predictNextInference,
  timingPhrase,
  type ReminderState,
  type SchedulerStats,
} from "../src/scheduler.ts"

const MINUTE = 60_000
const T0 = Date.parse("2026-12-22T14:30:00.000Z")

function withStats(state: ReminderState, stats: SchedulerStats): ReminderState {
  return { ...state, stats }
}

const intervalOnly = (mean: number, dev: number, n = 3): SchedulerStats => ({
  ...emptySchedulerStats(),
  interval: { mean, dev, n },
})

describe("milestone schedule", () => {
  test("30m with 6 reminders has ideal remaining times 30, 25, 20, 15, 10, 5 minutes", () => {
    expect(milestoneRemainingList(30 * MINUTE, 6).map((ms) => Math.round(ms))).toEqual([
      30 * MINUTE,
      25 * MINUTE,
      20 * MINUTE,
      15 * MINUTE,
      10 * MINUTE,
      5 * MINUTE,
    ])
    for (let index = 0; index < 6; index++) {
      expect(milestoneElapsedMs(30 * MINUTE, 6, index)).toBe(index * 5 * MINUTE)
      expect(milestoneRemainingMs(30 * MINUTE, 6, index)).toBe(30 * MINUTE - index * 5 * MINUTE)
      expect(milestoneAtMs(T0, 30 * MINUTE, 6, index)).toBe(T0 + index * 5 * MINUTE)
    }
  })

  test("one reminder sits at activation; zero reminders has no milestones", () => {
    expect(milestoneRemainingList(10 * MINUTE, 1)).toEqual([10 * MINUTE])
    expect(milestoneRemainingList(10 * MINUTE, 0)).toEqual([])
    expect(milestoneElapsedMs(10 * MINUTE, 0, 0)).toBeUndefined()
    expect(milestoneRemainingMs(10 * MINUTE, 2, 2)).toBeUndefined()
    expect(milestoneAtMs(T0, 10 * MINUTE, 2, -1)).toBeUndefined()
  })
})

describe("rolling statistics and prediction", () => {
  test("EWMA weights recent observations and tracks absolute deviation", () => {
    const first = observeValue({ mean: 0, dev: 0, n: 0 }, 1_000)
    expect(first).toEqual({ mean: 1_000, dev: 350, n: 1 })
    const second = observeValue(first, 2_000)
    expect(second.mean).toBe(1_000 + EWMA_ALPHA * (2_000 - 1_000))
    expect(second.n).toBe(2)
    // A very recent small value pulls the estimate down quickly (recent-weighted).
    const third = observeValue(second, 100)
    expect(third.mean).toBeLessThan(second.mean)
    expect(third.n).toBe(3)
  })

  test("applyPendingObservations folds interval, model, tools, tool-wall and concurrency", () => {
    const base = createReminderState(6)
    const pending = {
      intervalMs: 5_000,
      modelDurationsMs: [3_000, 100],
      toolCallDurationsMs: [800, 800],
      toolPhases: [
        { wallMs: 800, calls: 2, maxConcurrency: 2 },
        { wallMs: 1_200, calls: 1, maxConcurrency: 1 },
      ],
    }
    const next = applyPendingObservations(base, pending)
    expect(next.stats.interval).toEqual({ mean: 5_000, dev: 1_750, n: 1 })
    expect(next.stats.inference.n).toBe(2)
    expect(next.stats.inference.mean).toBeCloseTo(3_000 + EWMA_ALPHA * (100 - 3_000), 5)
    expect(next.stats.toolCall.n).toBe(2)
    expect(next.stats.toolCalls).toBe(2)
    // Total wall time attributed to this interval: 800 + 1200 = 2000ms.
    expect(next.stats.toolWall).toEqual({ mean: 2_000, dev: 700, n: 1 })
    expect(next.stats.phases).toEqual({ total: 2, parallel: 1, sequential: 1, maxConcurrency: 2 })
    // Input state is untouched (pure).
    expect(base.stats.interval.n).toBe(0)
    expect(isReminderState(next)).toBe(true)
  })

  test("parallel tool phases contribute less wall time than sequential phases of equal duration", () => {
    const base = createReminderState(6)
    const parallel = applyPendingObservations(base, {
      ...emptyPendingObservations(),
      toolCallDurationsMs: [1_000, 1_000],
      toolPhases: [{ wallMs: 1_000, calls: 2, maxConcurrency: 2 }],
    })
    const sequential = applyPendingObservations(base, {
      ...emptyPendingObservations(),
      toolCallDurationsMs: [1_000, 1_000],
      toolPhases: [
        { wallMs: 1_000, calls: 1, maxConcurrency: 1 },
        { wallMs: 1_000, calls: 1, maxConcurrency: 1 },
      ],
    })
    expect(parallel.stats.toolWall.mean).toBe(1_000)
    expect(sequential.stats.toolWall.mean).toBe(2_000)
    expect(parallel.stats.phases).toMatchObject({ total: 1, parallel: 1, sequential: 0, maxConcurrency: 2 })
    expect(sequential.stats.phases).toMatchObject({ total: 2, parallel: 0, sequential: 2, maxConcurrency: 1 })
    // Interval prediction components reflect the different tool wall estimates.
    const pParallel = predictNextInference(
      withStats(createReminderState(6), {
        ...emptySchedulerStats(),
        interval: { mean: 4_000, dev: 0, n: 2 },
        toolWall: parallel.stats.toolWall,
        inference: { mean: 2_000, dev: 0, n: 2 },
      }).stats,
    )
    const pSequential = predictNextInference(
      withStats(createReminderState(6), {
        ...emptySchedulerStats(),
        interval: { mean: 4_000, dev: 0, n: 2 },
        toolWall: sequential.stats.toolWall,
        inference: { mean: 2_000, dev: 0, n: 2 },
      }).stats,
    )
    expect(pParallel.intervalMs).toBeLessThan(pSequential.intervalMs)
  })

  test("observations are still collected when no scheduled reminders are configured", () => {
    const state = createReminderState(0)
    const next = applyPendingObservations(state, { ...emptyPendingObservations(), intervalMs: 5_000, modelDurationsMs: [1] })
    expect(next).not.toBe(state)
    expect(next.count).toBe(0)
    expect(next.stats.interval.n).toBe(1)
    expect(next.stats.inference.n).toBe(1)
  })

  test("falls back to components with wide uncertainty when no interval was observed yet", () => {
    const stats = emptySchedulerStats()
    const prediction = predictNextInference(stats)
    expect(prediction.source).toBe("components")
    expect(prediction.samples).toBe(0)
    expect(prediction.intervalMs).toBe(PRIOR_INFERENCE_MS + OVERHEAD_MS)
    expect(prediction.uncertaintyMs).toBe(Math.max((PRIOR_INFERENCE_MS + OVERHEAD_MS) * 0.6, 3_000))
    expect(prediction.effectiveMs).toBe(prediction.intervalMs + UNCERTAINTY_BUFFER * prediction.uncertaintyMs)
  })

  test("interval observations dominate the blend when component stats exist", () => {
    const stats: SchedulerStats = {
      interval: { mean: 20_000, dev: 1_000, n: 4 },
      inference: { mean: 5_000, dev: 0, n: 2 },
      toolWall: { mean: 9_000, dev: 0, n: 2 },
      toolCall: { mean: 4_000, dev: 0, n: 2 },
      toolCalls: 2,
      phases: { total: 1, parallel: 0, sequential: 1, maxConcurrency: 1 },
    }
    const prediction = predictNextInference(stats)
    expect(prediction.source).toBe("interval")
    const component = 5_000 + 9_000 + OVERHEAD_MS
    expect(prediction.intervalMs).toBeCloseTo(0.75 * 20_000 + 0.25 * component, 5)
    expect(prediction.uncertaintyMs).toBeCloseTo(Math.max(1_000, prediction.intervalMs * 0.12), 5)
    expect(prediction.effectiveMs).toBeCloseTo(prediction.intervalMs + UNCERTAINTY_BUFFER * prediction.uncertaintyMs, 5)
  })

  test("interval observations alone are used directly; high deviation increases effective delay", () => {
    const calm = predictNextInference(intervalOnly(10_000, 500, 3))
    const noisy = predictNextInference(intervalOnly(10_000, 8_000, 3))
    expect(calm.intervalMs).toBe(10_000)
    expect(noisy.intervalMs).toBe(10_000)
    expect(noisy.uncertaintyMs).toBe(8_000)
    expect(noisy.effectiveMs).toBeGreaterThan(calm.effectiveMs)
  })

  test("timing phrases carry direction and unit", () => {
    expect(timingPhrase(0)).toBe("on time")
    expect(timingPhrase(20)).toBe("on time")
    expect(timingPhrase(-650)).toBe("650ms early")
    expect(timingPhrase(2_400)).toBe("2s late")
  })

  test("reminder state tracks the optional expiration notice flag and validates it", () => {
    const state = createReminderState(6)
    expect(state.expirationDelivered).toBe(false)
    expect(isReminderState(state)).toBe(true)
    expect(isReminderState({ ...state, expirationDelivered: "no" })).toBe(false)
    expect(isReminderState({ ...state, expirationDelivered: true })).toBe(true)
  })
})

describe("planReminder — initial, deadlines and skips", () => {
  const budget = { startedAt: T0, allocatedMs: 30 * MINUTE }

  test("delivers the initial reminder at activation", () => {
    const plan = planReminder({ reminder: createReminderState(6), ...budget, now: T0 })
    expect(plan.delivery).toMatchObject({
      index: 0,
      ordinal: 1,
      count: 6,
      idealRemainingMs: 30 * MINUTE,
      deltaMs: 0,
      actualRemainingMs: 30 * MINUTE,
      actualOverMs: 0,
      skippedIndices: [],
    })
    expect(plan.reminder.next).toBe(1)
    expect(plan.reminder.delivered).toEqual([0])
    expect(plan.reminder.skipped).toEqual([])
  })

  test("delivers slightly late after the ideal time and reports the real remaining time", () => {
    const initial = planReminder({ reminder: createReminderState(6), ...budget, now: T0 + 80 })
    const plan = planReminder({ reminder: initial.reminder, ...budget, now: T0 + 5 * MINUTE + 2_000 })
    expect(plan.delivery).toMatchObject({
      index: 1,
      ordinal: 2,
      idealRemainingMs: 25 * MINUTE,
      actualRemainingMs: 25 * MINUTE - 2_000,
      deltaMs: 2_000,
      skippedIndices: [],
    })
    expect(plan.reminder.delivered).toEqual([0, 1])
  })

  test("crossing several milestones delivers only the latest, skipping older outdated ones", () => {
    const start: ReminderState = { ...createReminderState(6), next: 1, delivered: [0] }
    const now = T0 + 17 * MINUTE // crossed 5m, 10m and 15m milestones while a tool ran
    const plan = planReminder({ reminder: start, ...budget, now })
    expect(plan.delivery).toMatchObject({
      index: 3,
      ordinal: 4,
      idealRemainingMs: 15 * MINUTE,
      actualRemainingMs: 13 * MINUTE,
      deltaMs: 2 * MINUTE,
      skippedIndices: [1, 2],
    })
    expect(plan.reminder.next).toBe(4)
    expect(plan.reminder.delivered).toEqual([0, 3])
    expect(plan.reminder.skipped).toEqual([1, 2])
    expect(isReminderState(plan.reminder)).toBe(true)
  })

  test("never repeats a resolved milestone and stops when the schedule is exhausted", () => {
    const start: ReminderState = { ...createReminderState(6), next: 1, delivered: [0] }
    const first = planReminder({ reminder: start, ...budget, now: T0 + 5 * MINUTE })
    expect(first.delivery?.index).toBe(1)
    // Calling again at the same instant must not deliver milestone 1 again.
    const again = planReminder({ reminder: first.reminder, ...budget, now: T0 + 5 * MINUTE + 10 })
    expect(again.delivery).toBeUndefined()
    expect(again.reminder.next).toBe(2)

    const exhausted: ReminderState = {
      ...createReminderState(6),
      next: 6,
      delivered: [0, 1, 2, 3, 4, 5],
    }
    const done = planReminder({ reminder: exhausted, ...budget, now: T0 + 40 * MINUTE })
    expect(done.delivery).toBeUndefined()
    expect(done.reminder).toBe(exhausted)
  })

  test("zero reminders or an invalid allocation never delivers", () => {
    expect(planReminder({ reminder: createReminderState(0), ...budget, now: T0 + 10 * MINUTE }).delivery).toBeUndefined()
    expect(
      planReminder({ reminder: createReminderState(6), startedAt: T0, allocatedMs: 0, now: T0 }).delivery,
    ).toBeUndefined()
  })

  test("extending shifts ideal remaining times for undelivered milestones", () => {
    const initial = planReminder({ reminder: createReminderState(6), ...budget, now: T0 })
    // After extending to 60m, milestone 2 (index 1) is ideal at 10m elapsed / 50m remaining.
    const extended = planReminder({
      reminder: initial.reminder,
      startedAt: T0,
      allocatedMs: 60 * MINUTE,
      now: T0 + 10 * MINUTE,
    })
    expect(extended.delivery).toMatchObject({ index: 1, idealRemainingMs: 50 * MINUTE, deltaMs: 0 })
  })
})

describe("planReminder — predictive early delivery", () => {
  const budget = { startedAt: T0, allocatedMs: 30 * MINUTE }
  const atTarget5m = T0 + 25 * MINUTE
  // Initial five milestones resolved; next is milestone index 5, ideal remaining 5m / elapsed 25m.
  const state = (stats: SchedulerStats): ReminderState => ({
    ...createReminderState(6),
    next: 5,
    delivered: [0, 1, 2, 3, 4],
    stats,
  })

  test("example from the brief: target 5:00 remaining, now 5:10, predicted next inference 3m away → send now 10s early", () => {
    const now = atTarget5m - 10_000 // remaining 5m 10s
    const plan = planReminder({
      reminder: state(intervalOnly(180_000, 20_000, 4)),
      ...budget,
      now,
    })
    expect(plan.delivery).toMatchObject({
      index: 5,
      ordinal: 6,
      idealRemainingMs: 5 * MINUTE,
      actualRemainingMs: 5 * MINUTE + 10_000,
      deltaMs: -10_000,
      skippedIndices: [],
    })
    expect(plan.reminder.next).toBe(6)
  })

  test("waits when the next inference is predicted to land before (or on) the target", () => {
    const now = atTarget5m - 10_000
    const plan = planReminder({ reminder: state(intervalOnly(8_000, 500, 4)), ...budget, now })
    expect(plan.delivery).toBeUndefined()
    expect(plan.reminder.next).toBe(5)
    expect(plan.reminder.delivered).not.toContain(5)
  })

  test("delivers exactly on the ideal time once reached", () => {
    const plan = planReminder({ reminder: state(intervalOnly(8_000, 500, 4)), ...budget, now: atTarget5m })
    expect(plan.delivery).toMatchObject({ index: 5, deltaMs: 0, actualRemainingMs: 5 * MINUTE, skippedIndices: [] })
  })

  test("late error is weighted above early error, so borderline predictions send slightly early", () => {
    const now = atTarget5m - 10_000 // 10s before target
    // Predicted next in 15s → 5s late: weighted late cost 6.25s < 10s early → wait.
    expect(planReminder({ reminder: state(intervalOnly(13_260, 1_000, 4)), ...budget, now }).delivery).toBeUndefined()
    // Predicted next in 20s → 10s late: weighted cost 12.5s > 10s early → deliver now.
    const early = planReminder({ reminder: state(intervalOnly(19_200, 1_000, 4)), ...budget, now })
    expect(early.delivery?.index).toBe(5)
    expect(early.delivery?.deltaMs).toBe(-10_000)
    expect(LATE_WEIGHT).toBeGreaterThan(1)
  })

  test("higher prediction uncertainty pushes toward early delivery when the outcome is close", () => {
    const now = atTarget5m - 10_000
    // Same 15s predicted interval: calm deviation waits, noisy deviation crosses the threshold.
    const calm = planReminder({ reminder: state(intervalOnly(15_000, 100, 4)), ...budget, now })
    const noisy = planReminder({ reminder: state(intervalOnly(15_000, 12_000, 4)), ...budget, now })
    expect(calm.delivery).toBeUndefined()
    expect(noisy.delivery?.index).toBe(5)
    expect(noisy.delivery?.deltaMs).toBe(-10_000)
    // Far from the target, high uncertainty does not cause a wildly early reminder.
    const far = planReminder({ reminder: state(intervalOnly(15_000, 12_000, 4)), ...budget, now: T0 + 5 * MINUTE })
    expect(far.delivery).toBeUndefined()
  })
})
