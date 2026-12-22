/**
 * Predictive reminder scheduling — pure, clock-injectable core.
 *
 * A budget of duration A with N scheduled reminders has N ideal milestones at elapsed
 * times `k * A / N` (k = 0..N-1). The first is the initial reminder at activation; the
 * last sits one interval (A / N) before the deadline. Expressed as remaining time, the
 * ideal times are `A - k * A / N` (for 30m and 6 reminders: 30m, 25m, 20m, 15m, 10m, 5m).
 *
 * Reminders can only be injected when the model is about to run (the `context` hook), so
 * the scheduler predicts the time until the *next* inference and decides at the current
 * inference whether delivering the next milestone now is closer to its ideal time than
 * waiting for the next inference. The rolling estimate is dominated by observed
 * inter-inference intervals (weighted toward recent samples) and blends model duration,
 * tool wall time and a small overhead term; uncertainty expands the predicted interval
 * and late error is weighted slightly higher, which biases borderline cases toward early.
 */
import { formatDuration } from "./duration.ts"

export const DEFAULT_REMINDERS = 6
export const MAX_REMINDERS = 100
export const MIN_REMINDERS = 0

/** EWMA smoothing factor for every rolling statistic (0.35 ≈ 35% weight on the newest sample). */
export const EWMA_ALPHA = 0.35
/** First observation starts with this much relative uncertainty until more samples arrive. */
export const INITIAL_DEVIATION_RATIO = 0.35
/** Late delivery error is weighted slightly higher than early error. */
export const LATE_WEIGHT = 1.25
/** Prediction uncertainty is added to the predicted interval before comparing wait-vs-now. */
export const UNCERTAINTY_BUFFER = 0.25
/** Weight of the observed inter-inference interval in the blended prediction when components exist. */
export const INTERVAL_WEIGHT = 0.75
export const PRIOR_INFERENCE_MS = 6_000
export const PRIOR_INTERVAL_MS = 12_000
export const OVERHEAD_MS = 300
export const MIN_PREDICTED_MS = 200
export const MAX_PREDICTED_MS = 12 * 60 * 60 * 1000
/** An observation is considered "on time" within this tolerance when rendering phrases. */
export const ON_TIME_TOLERANCE_MS = 50

export interface RollingStat {
  readonly mean: number
  /** EWMA of absolute deviation from the running mean; used as prediction uncertainty. */
  readonly dev: number
  /** Number of observations folded into this stat. */
  readonly n: number
}

export interface ToolPhaseCounts {
  readonly total: number
  readonly parallel: number
  readonly sequential: number
  readonly maxConcurrency: number
}

export interface SchedulerStats {
  /** Most important metric: actual elapsed time between consecutive inference requests in one execution. */
  readonly interval: RollingStat
  /** Model inference duration (request dispatch → response streamed/ended). */
  readonly inference: RollingStat
  /** Individual tool execution duration. */
  readonly toolCall: RollingStat
  /** Tool wall time attributed to each inter-inference interval (parallel calls overlap, so wall < sum). */
  readonly toolWall: RollingStat
  /** Individual tool calls observed. */
  readonly toolCalls: number
  /** Tool execution phases, classified as parallel (max concurrency ≥ 2) or sequential. */
  readonly phases: ToolPhaseCounts
}

export interface ReminderState {
  /** Total reminders planned, including the initial one at activation. 0 disables scheduling. */
  readonly count: number
  /** First unresolved milestone index (0-based). Milestones below `next` are delivered or skipped. */
  readonly next: number
  /** Indices of milestones delivered so far, ascending. */
  readonly delivered: ReadonlyArray<number>
  /** Indices of milestones skipped so they would not be delivered as an outdated burst. */
  readonly skipped: ReadonlyArray<number>
  /** Whether the optional final expiration notice (outside `count`) was already delivered. */
  readonly expirationDelivered: boolean
  readonly stats: SchedulerStats
}

export function emptyRollingStat(): RollingStat {
  return { mean: 0, dev: 0, n: 0 }
}

export function emptySchedulerStats(): SchedulerStats {
  return {
    interval: emptyRollingStat(),
    inference: emptyRollingStat(),
    toolCall: emptyRollingStat(),
    toolWall: emptyRollingStat(),
    toolCalls: 0,
    phases: { total: 0, parallel: 0, sequential: 0, maxConcurrency: 0 },
  }
}

export function createReminderState(count: number): ReminderState {
  const normalized = normalizeReminderCount(count)
  return { count: normalized, next: 0, delivered: [], skipped: [], expirationDelivered: false, stats: emptySchedulerStats() }
}

export function cloneReminderState(state: ReminderState): ReminderState {
  return {
    count: state.count,
    next: state.next,
    delivered: [...state.delivered],
    skipped: [...state.skipped],
    expirationDelivered: state.expirationDelivered,
    stats: {
      interval: { ...state.stats.interval },
      inference: { ...state.stats.inference },
      toolCall: { ...state.stats.toolCall },
      toolWall: { ...state.stats.toolWall },
      toolCalls: state.stats.toolCalls,
      phases: { ...state.stats.phases },
    },
  }
}

export function normalizeReminderCount(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_REMINDERS
  return Math.min(MAX_REMINDERS, Math.max(MIN_REMINDERS, Math.trunc(value)))
}

// ---- Observing and predicting ---------------------------------------------------------------

export function observeValue(stat: RollingStat, value: number, alpha = EWMA_ALPHA): RollingStat {
  const sample = Number.isFinite(value) ? Math.max(0, value) : 0
  if (stat.n === 0) {
    return { mean: sample, dev: sample * INITIAL_DEVIATION_RATIO, n: 1 }
  }
  const mean = stat.mean + alpha * (sample - stat.mean)
  const dev = Math.max(0, stat.dev + alpha * (Math.abs(sample - stat.mean) - stat.dev))
  return { mean, dev, n: stat.n + 1 }
}

export interface ToolPhaseObservation {
  /** Wall time from the first tool start to the last overlapping tool end. */
  readonly wallMs: number
  readonly calls: number
  readonly maxConcurrency: number
}

/** Measurements gathered between two inference requests (plus the interval ending at the current one). */
export interface PendingObservations {
  /** Elapsed start-to-start time from the previous inference in the same execution. */
  intervalMs?: number
  readonly modelDurationsMs: ReadonlyArray<number>
  readonly toolCallDurationsMs: ReadonlyArray<number>
  readonly toolPhases: ReadonlyArray<ToolPhaseObservation>
}

export function emptyPendingObservations(): PendingObservations {
  return { modelDurationsMs: [], toolCallDurationsMs: [], toolPhases: [] }
}

export function hasPendingObservations(pending: PendingObservations): boolean {
  return (
    pending.intervalMs !== undefined ||
    pending.modelDurationsMs.length > 0 ||
    pending.toolCallDurationsMs.length > 0 ||
    pending.toolPhases.length > 0
  )
}

/** Fold observations into the rolling statistics. Pure: returns a new ReminderState. */
export function applyPendingObservations(state: ReminderState, pending: PendingObservations): ReminderState {
  let stats: SchedulerStats = { ...state.stats, phases: { ...state.stats.phases } }
  if (pending.intervalMs !== undefined) {
    stats = { ...stats, interval: observeValue(stats.interval, pending.intervalMs) }
  }
  for (const duration of pending.modelDurationsMs) {
    stats = { ...stats, inference: observeValue(stats.inference, duration) }
  }
  if (pending.toolCallDurationsMs.length > 0) {
    let toolCall = stats.toolCall
    for (const duration of pending.toolCallDurationsMs) toolCall = observeValue(toolCall, duration)
    stats = { ...stats, toolCall, toolCalls: stats.toolCalls + pending.toolCallDurationsMs.length }
  }
  if (pending.toolPhases.length > 0) {
    let totalWall = 0
    let parallel = 0
    let sequential = 0
    let maxConcurrency = stats.phases.maxConcurrency
    for (const phase of pending.toolPhases) {
      totalWall += Math.max(0, phase.wallMs)
      if (phase.maxConcurrency >= 2) parallel += 1
      else sequential += 1
      maxConcurrency = Math.max(maxConcurrency, phase.maxConcurrency, 1)
    }
    stats = {
      ...stats,
      toolWall: observeValue(stats.toolWall, totalWall),
      phases: {
        total: stats.phases.total + pending.toolPhases.length,
        parallel: stats.phases.parallel + parallel,
        sequential: stats.phases.sequential + sequential,
        maxConcurrency,
      },
    }
  }
  return { ...state, stats }
}

export interface Prediction {
  /** Predicted time from now until the next inference request. */
  readonly intervalMs: number
  /** Estimated uncertainty around `intervalMs` (EWMA absolute deviation, floored at 12%). */
  readonly uncertaintyMs: number
  /** `intervalMs + UNCERTAINTY_BUFFER * uncertaintyMs`, used by the wait-vs-now decision. */
  readonly effectiveMs: number
  readonly source: "components" | "interval"
  /** Number of observed inter-inference intervals backing the estimate. */
  readonly samples: number
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

/**
 * Predict the interval until the next inference.
 * Inter-inference observations carry 75% weight when component estimates exist; otherwise the
 * interval EWMA is used directly. With no interval observation yet, fall back to
 * model duration + tool wall time + overhead (or priors) with deliberately wide uncertainty.
 */
export function predictNextInference(stats: SchedulerStats): Prediction {
  const modelEstimate = stats.inference.n > 0 ? stats.inference.mean : PRIOR_INFERENCE_MS
  const toolWallEstimate = stats.toolWall.n > 0 ? stats.toolWall.mean : 0
  const component = Math.max(0, modelEstimate + toolWallEstimate + OVERHEAD_MS)

  let intervalMs: number
  let uncertaintyMs: number
  let source: "components" | "interval"
  if (stats.interval.n === 0) {
    intervalMs = component
    uncertaintyMs = Math.max(component * 0.6, PRIOR_INTERVAL_MS * 0.25)
    source = "components"
  } else {
    const hasComponents = stats.inference.n > 0 || stats.toolWall.n > 0 || stats.toolCall.n > 0
    intervalMs = hasComponents ? INTERVAL_WEIGHT * stats.interval.mean + (1 - INTERVAL_WEIGHT) * component : stats.interval.mean
    uncertaintyMs = Math.max(stats.interval.dev, intervalMs * 0.12)
    source = "interval"
  }
  intervalMs = clamp(intervalMs, MIN_PREDICTED_MS, MAX_PREDICTED_MS)
  uncertaintyMs = clamp(uncertaintyMs, 0, MAX_PREDICTED_MS)
  const effectiveMs = clamp(intervalMs + UNCERTAINTY_BUFFER * uncertaintyMs, MIN_PREDICTED_MS, MAX_PREDICTED_MS)
  return { intervalMs, uncertaintyMs, effectiveMs, source, samples: stats.interval.n }
}

// ---- Milestones and planning ---------------------------------------------------------------

/** Ideal elapsed time of milestone `index` (0-based) within `allocatedMs` for `count` reminders. */
export function milestoneElapsedMs(allocatedMs: number, count: number, index: number): number | undefined {
  if (!(count > 0) || !(allocatedMs > 0) || index < 0 || index >= count) return undefined
  return (allocatedMs * index) / count
}

/** Ideal remaining time of milestone `index`: `allocatedMs - index * allocatedMs / count`. */
export function milestoneRemainingMs(allocatedMs: number, count: number, index: number): number | undefined {
  const elapsed = milestoneElapsedMs(allocatedMs, count, index)
  return elapsed === undefined ? undefined : allocatedMs - elapsed
}

/** Ideal absolute delivery time of milestone `index`. */
export function milestoneAtMs(startedAt: number, allocatedMs: number, count: number, index: number): number | undefined {
  const elapsed = milestoneElapsedMs(allocatedMs, count, index)
  return elapsed === undefined ? undefined : startedAt + elapsed
}

export function milestoneRemainingList(allocatedMs: number, count: number): number[] {
  if (!(count > 0) || !(allocatedMs > 0)) return []
  return Array.from({ length: count }, (_, index) => allocatedMs - (allocatedMs * index) / count)
}

export interface ReminderDelivery {
  /** 0-based milestone index. */
  readonly index: number
  /** 1-based reminder number shown to people and the model. */
  readonly ordinal: number
  readonly count: number
  readonly idealAt: number
  readonly idealRemainingMs: number
  /** Positive = delivered after the ideal time (late), negative = before it (early). */
  readonly deltaMs: number
  readonly actualRemainingMs: number
  readonly actualOverMs: number
  /** Older milestones overtaken at this inference and deliberately not sent. */
  readonly skippedIndices: ReadonlyArray<number>
  readonly prediction: Prediction
}

export interface PlanReminderInput {
  readonly reminder: ReminderState
  readonly startedAt: number
  readonly allocatedMs: number
  readonly now: number
}

export interface PlanReminderResult {
  readonly reminder: ReminderState
  readonly delivery?: ReminderDelivery
  readonly prediction: Prediction
}

/**
 * Decide whether one scheduled reminder should be delivered at this inference.
 *
 * - Already at/after the next milestone's ideal time: deliver the most recent milestone
 *   whose ideal time has passed, skipping any older overdue milestones so a long execution
 *   never produces an outdated burst.
 * - Still before it: deliver early only when waiting for the predicted next inference would
 *   be worse. The predicted interval is made pessimistic by its uncertainty, and late error
 *   is weighted by `LATE_WEIGHT`, so uncertain or borderline cases lean early.
 *
 * At most one milestone is delivered per call; delivered/skipped milestones are never revisited.
 */
export function planReminder(input: PlanReminderInput): PlanReminderResult {
  const prediction = predictNextInference(input.reminder.stats)
  const state = input.reminder
  if (state.count <= 0 || state.next >= state.count || input.allocatedMs <= 0) {
    return { reminder: state, prediction }
  }

  const { startedAt, allocatedMs, now } = input
  const deadlineAt = startedAt + allocatedMs
  const actualRemainingMs = Math.max(0, Math.min(allocatedMs, deadlineAt - now))
  const actualOverMs = Math.max(0, now - deadlineAt)
  const k = state.next
  const idealK = startedAt + (allocatedMs * k) / state.count

  const deliver = (index: number, skippedIndices: ReadonlyArray<number>): PlanReminderResult => {
    const idealAt = startedAt + (allocatedMs * index) / state.count
    const idealRemainingMs = allocatedMs - (allocatedMs * index) / state.count
    const deltaMs = now - idealAt
    const reminder: ReminderState = {
      ...state,
      next: index + 1,
      delivered: [...state.delivered, index],
      skipped: [...state.skipped, ...skippedIndices],
    }
    return {
      reminder,
      prediction,
      delivery: {
        index,
        ordinal: index + 1,
        count: state.count,
        idealAt,
        idealRemainingMs,
        deltaMs,
        actualRemainingMs,
        actualOverMs,
        skippedIndices,
        prediction,
      },
    }
  }

  if (now >= idealK) {
    // Latest milestone whose ideal time has already arrived.
    let index = Math.min(state.count - 1, Math.max(k, Math.floor(((now - startedAt) * state.count) / allocatedMs)))
    // Correct any floating-point drift at the boundary.
    while (index + 1 < state.count && startedAt + (allocatedMs * (index + 1)) / state.count <= now) index++
    while (index > k && startedAt + (allocatedMs * index) / state.count > now) index--
    const skipped: number[] = []
    for (let i = k; i < index; i++) skipped.push(i)
    return deliver(index, skipped)
  }

  const timeToTarget = idealK - now
  const effectiveNext = prediction.effectiveMs // pessimistic: uncertainty pushes the predicted next inference later
  const waitCost =
    effectiveNext >= timeToTarget
      ? LATE_WEIGHT * (effectiveNext - timeToTarget)
      : timeToTarget - effectiveNext
  const nowCost = timeToTarget
  if (nowCost <= waitCost) return deliver(k, [])
  return { reminder: state, prediction }
}

/** "on time", "2s late", "650ms early" … */
export function timingPhrase(deltaMs: number): string {
  if (Math.abs(deltaMs) < ON_TIME_TOLERANCE_MS) return "on time"
  return `${formatDuration(Math.abs(deltaMs))} ${deltaMs < 0 ? "early" : "late"}`
}

// ---- Validation for persistence ------------------------------------------------------------

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function isCount(value: unknown, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max
}

function isRollingStat(value: unknown): value is RollingStat {
  if (typeof value !== "object" || value === null) return false
  const stat = value as Record<string, unknown>
  return isFiniteNonNegative(stat.mean) && isFiniteNonNegative(stat.dev) && isCount(stat.n)
}

function isIndexList(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((item) => isCount(item))
}

export function isReminderState(value: unknown): value is ReminderState {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const state = value as Record<string, unknown>
  if (!isCount(state.count, MAX_REMINDERS) || !isCount(state.next) || state.next > state.count) return false
  if (!isIndexList(state.delivered) || !isIndexList(state.skipped)) return false
  if (typeof state.expirationDelivered !== "boolean") return false
  const delivered = state.delivered as number[]
  const skipped = state.skipped as number[]
  if (delivered.length + skipped.length !== state.next) return false
  const seen = new Set<number>()
  for (const index of [...delivered, ...skipped]) {
    if (index < 0 || index >= state.next || seen.has(index)) return false
    seen.add(index)
  }
  const stats = state.stats
  if (typeof stats !== "object" || stats === null || Array.isArray(stats)) return false
  const s = stats as Record<string, unknown>
  if (!isRollingStat(s.interval) || !isRollingStat(s.inference) || !isRollingStat(s.toolCall) || !isRollingStat(s.toolWall)) {
    return false
  }
  if (!isCount(s.toolCalls)) return false
  const phases = s.phases
  if (typeof phases !== "object" || phases === null || Array.isArray(phases)) return false
  const p = phases as Record<string, unknown>
  return isCount(p.total) && isCount(p.parallel) && isCount(p.sequential) && isCount(p.maxConcurrency)
}
