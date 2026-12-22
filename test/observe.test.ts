import { describe, expect, test } from "bun:test"
import { SessionObserver } from "../src/observe.ts"

describe("SessionObserver — inference intervals", () => {
  test("measures start-to-start intervals and queues them for the next drain", () => {
    const observer = new SessionObserver()
    expect(observer.onInference(1_000)).toBeUndefined()
    expect(observer.onInference(4_000)).toBe(3_000)
    const pending = observer.drain()
    expect(pending.intervalMs).toBe(3_000)
    // Drained state no longer carries the interval.
    expect(observer.drain().intervalMs).toBeUndefined()
    // The previous timestamp is still used for the next interval.
    expect(observer.onInference(4_500)).toBe(500)
  })

  test("execution boundaries break the interval chain", () => {
    const observer = new SessionObserver()
    observer.onInference(1_000)
    observer.onExecutionEnd()
    expect(observer.onInference(60_000)).toBeUndefined()
    expect(observer.drain().intervalMs).toBeUndefined()
  })

  test("records legitimate long-running intervals far beyond 15 minutes; only clock regressions are ignored", () => {
    const observer = new SessionObserver()
    observer.onInference(10_000)
    const fortyFiveMinutes = 45 * 60_000
    expect(observer.onInference(10_000 + fortyFiveMinutes)).toBe(fortyFiveMinutes)
    expect(observer.drain().intervalMs).toBe(fortyFiveMinutes)
    // A backwards clock movement is still ignored.
    expect(observer.onInference(5_000)).toBeUndefined()
    expect(observer.onInference(5_000 + 2_000)).toBe(2_000)
  })
})

describe("SessionObserver — tool phases", () => {
  test("records individual durations and a sequential phase", () => {
    const observer = new SessionObserver()
    observer.onToolStart("call_1", 1_000)
    observer.onToolEnd("call_1", 1_600)
    const pending = observer.drain()
    expect(pending.toolCallDurationsMs).toEqual([600])
    expect(pending.toolPhases).toEqual([{ wallMs: 600, calls: 1, maxConcurrency: 1 }])
  })

  test("classifies overlapping tool executions as parallel with wall time < sum of durations", () => {
    const observer = new SessionObserver()
    observer.onToolStart("call_a", 100)
    observer.onToolStart("call_b", 150)
    observer.onToolStart("call_c", 200)
    observer.onToolEnd("call_a", 400)
    observer.onToolEnd("call_b", 600)
    observer.onToolEnd("call_c", 700)
    const pending = observer.drain()
    expect(pending.toolCallDurationsMs).toEqual([300, 450, 500])
    const phase = pending.toolPhases[0]!
    expect(phase.maxConcurrency).toBe(3)
    expect(phase.calls).toBe(3)
    expect(phase.wallMs).toBe(600) // from first start (100) to last end (700)
    expect(phase.wallMs).toBeLessThan(300 + 450 + 500)
  })

  test("two consecutive tool calls are two sequential phases; drain keeps an open phase", () => {
    const observer = new SessionObserver()
    observer.onToolStart("call_1", 0)
    observer.onToolEnd("call_1", 100)
    // Drain between tools clears pending observations but not the empty phase bookkeeping.
    expect(observer.drain().toolPhases).toEqual([{ wallMs: 100, calls: 1, maxConcurrency: 1 }])
    observer.onToolStart("call_2", 500)
    observer.onToolEnd("call_2", 900)
    expect(observer.drain().toolPhases).toEqual([{ wallMs: 400, calls: 1, maxConcurrency: 1 }])

    // Open phase across a drain: start is remembered, end completes it later.
    observer.onToolStart("call_3", 1_000)
    observer.onToolStart("call_4", 1_100)
    expect(observer.drain().toolCallDurationsMs).toEqual([])
    observer.onToolEnd("call_3", 1_400)
    observer.onToolEnd("call_4", 1_800)
    const later = observer.drain()
    expect(later.toolCallDurationsMs).toEqual([400, 700])
    expect(later.toolPhases).toEqual([{ wallMs: 800, calls: 2, maxConcurrency: 2 }])
  })

  test("duplicate starts and unknown ends are ignored safely", () => {
    const observer = new SessionObserver()
    observer.onToolStart("call_1", 100)
    observer.onToolStart("call_1", 200)
    observer.onToolEnd("unknown", 300)
    observer.onToolEnd("call_1", 350)
    const pending = observer.drain()
    expect(pending.toolCallDurationsMs).toEqual([250])
    expect(pending.toolPhases).toEqual([{ wallMs: 250, calls: 1, maxConcurrency: 1 }])
  })

  test("an execution end clears in-flight tools without inventing durations", () => {
    const observer = new SessionObserver()
    observer.onToolStart("call_1", 100)
    observer.onExecutionEnd()
    observer.onToolEnd("call_1", 500)
    expect(observer.drain().toolCallDurationsMs).toEqual([])
  })
})

describe("SessionObserver — model durations and reset", () => {
  test("measures completed model steps once per assistant message", () => {
    const observer = new SessionObserver()
    observer.onStepStarted("msg_a", 1_000)
    expect(observer.onStepFinished("msg_a", 2_500)).toBe(1_500)
    expect(observer.onStepFinished("msg_a", 2_900)).toBeUndefined()
    expect(observer.onStepFinished("msg_missing", 3_000)).toBeUndefined()
    expect(observer.drain().modelDurationsMs).toEqual([1_500])
  })

  test("recordModelDuration deduplicates message.updated observations (V1)", () => {
    const observer = new SessionObserver()
    observer.recordModelDuration("msg_x", 800)
    observer.recordModelDuration("msg_x", 950)
    observer.recordModelDuration("msg_y", 400)
    expect(observer.drain().modelDurationsMs).toEqual([800, 400])
  })

  test("reset forgets timestamps, pending observations and in-flight state", () => {
    const observer = new SessionObserver()
    observer.onInference(1_000)
    observer.onStepStarted("msg_a", 1_000)
    observer.onStepFinished("msg_a", 1_500)
    observer.onToolStart("call_1", 1_100)
    observer.reset()
    expect(observer.drain()).toEqual({ intervalMs: undefined, modelDurationsMs: [], toolCallDurationsMs: [], toolPhases: [] })
    expect(observer.onInference(50_000)).toBeUndefined()
    observer.onToolEnd("call_1", 50_100)
    expect(observer.drain().toolCallDurationsMs).toEqual([])
  })
})
