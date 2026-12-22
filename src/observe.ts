/**
 * Per-session runtime observation collector (transport-independent).
 *
 * Adapters feed timestamps from hooks/events; at each inference the collector yields the
 * observations gathered since the previous inference. It never talks to storage or the model.
 */
import {
  emptyPendingObservations,
  type PendingObservations,
  type ToolPhaseObservation,
} from "./scheduler.ts"

/** Gaps with a clock regression are ignored; legitimate long-running intervals are never discarded. */
const MAX_TRACKED_ENTRIES = 256

export class SessionObserver {
  private lastInferenceAt: number | undefined
  private pending: PendingObservations = emptyPendingObservations()
  private activeTools = new Map<string, number>()
  private phaseStartAt: number | undefined
  private phaseCalls = 0
  private phaseMaxConcurrency = 0
  private stepStarts = new Map<string, number>()
  private recordedMessages = new Set<string>()

  /**
   * Mark the start of an inference request. Returns the observed interval since the previous
   * inference in the same execution (if any) and queues it for the next drain.
   */
  onInference(now: number): number | undefined {
    let interval: number | undefined
    if (this.lastInferenceAt !== undefined) {
      const delta = now - this.lastInferenceAt
      // Non-negative only: idle gaps are separated by execution boundaries (V2 execution
      // end events, V1 chat.message turn boundaries), so long legitimate tool runs are kept.
      if (delta >= 0) interval = delta
    }
    this.lastInferenceAt = now
    this.pending = { ...this.pending, intervalMs: interval }
    return interval
  }

  /** Called when a turn/execution ends (or a new V1 user message starts): the next inference starts a fresh interval chain. */
  onExecutionEnd(): void {
    this.lastInferenceAt = undefined
    this.activeTools.clear()
    this.phaseStartAt = undefined
    this.phaseCalls = 0
    this.phaseMaxConcurrency = 0
  }

  onToolStart(callID: string, now: number): void {
    if (this.activeTools.has(callID)) return
    const idle = this.activeTools.size === 0
    if (idle) {
      this.phaseStartAt = now
      this.phaseCalls = 0
      this.phaseMaxConcurrency = 0
    }
    this.activeTools.set(callID, now)
    this.phaseCalls += 1
    this.phaseMaxConcurrency = Math.max(this.phaseMaxConcurrency, this.activeTools.size)
  }

  onToolEnd(callID: string, now: number): void {
    const startedAt = this.activeTools.get(callID)
    if (startedAt === undefined) return
    this.activeTools.delete(callID)
    this.pending = {
      ...this.pending,
      toolCallDurationsMs: [...this.pending.toolCallDurationsMs, Math.max(0, now - startedAt)],
    }
    if (this.activeTools.size === 0 && this.phaseStartAt !== undefined) {
      const phase: ToolPhaseObservation = {
        wallMs: Math.max(0, now - this.phaseStartAt),
        calls: this.phaseCalls,
        maxConcurrency: this.phaseMaxConcurrency,
      }
      this.pending = { ...this.pending, toolPhases: [...this.pending.toolPhases, phase] }
      this.phaseStartAt = undefined
      this.phaseCalls = 0
      this.phaseMaxConcurrency = 0
    }
  }

  onStepStarted(messageID: string, startedAt: number): void {
    this.stepStarts.set(messageID, startedAt)
    while (this.stepStarts.size > MAX_TRACKED_ENTRIES) {
      const oldest = this.stepStarts.keys().next()
      if (oldest.done) break
      this.stepStarts.delete(oldest.value)
    }
  }

  /** Finish a model step measured from its provider dispatch to its first/last streamed boundary. */
  onStepFinished(messageID: string, endedAt: number): number | undefined {
    const startedAt = this.stepStarts.get(messageID)
    if (startedAt === undefined) return undefined
    this.stepStarts.delete(messageID)
    const duration = Math.max(0, endedAt - startedAt)
    this.pending = { ...this.pending, modelDurationsMs: [...this.pending.modelDurationsMs, duration] }
    return duration
  }

  /** Record a model duration discovered from a message timestamp (V1), once per message id. */
  recordModelDuration(messageID: string, durationMs: number): void {
    if (this.recordedMessages.has(messageID)) return
    this.recordedMessages.add(messageID)
    while (this.recordedMessages.size > MAX_TRACKED_ENTRIES) {
      const oldest = this.recordedMessages.values().next()
      if (oldest.done) break
      this.recordedMessages.delete(oldest.value)
    }
    this.pending = {
      ...this.pending,
      modelDurationsMs: [...this.pending.modelDurationsMs, Math.max(0, durationMs)],
    }
  }

  /** Copy out observations accumulated since the last drain and clear the pending buffers. */
  drain(): PendingObservations {
    const out: PendingObservations = {
      intervalMs: this.pending.intervalMs,
      modelDurationsMs: [...this.pending.modelDurationsMs],
      toolCallDurationsMs: [...this.pending.toolCallDurationsMs],
      toolPhases: this.pending.toolPhases.map((phase) => ({ ...phase })),
    }
    this.pending = emptyPendingObservations()
    return out
  }

  reset(): void {
    this.onExecutionEnd()
    this.pending = emptyPendingObservations()
    this.stepStarts.clear()
    this.recordedMessages.clear()
  }
}
