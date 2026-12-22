/**
 * Per-inference advancement shared by the V2 and V1 adapters.
 *
 * Runs on every inference to keep timing observations and rolling statistics current, but
 * renders/injects the full [TIME BUDGET] notice ONLY when a scheduled reminder (or the
 * optional final expiration notice) is due at this inference. Absence of an injected
 * notice is a normal, expected outcome.
 */
import { renderBudgetNotice, snapshotBudget, type BudgetRecord } from "./budget.ts"
import type { Options } from "./options.ts"
import {
  applyPendingObservations,
  createReminderState,
  planReminder,
  type PendingObservations,
  type ReminderDelivery,
  type ReminderState,
} from "./scheduler.ts"

export interface AdvanceInferenceInput {
  readonly record: BudgetRecord
  /** Session making this inference. Its schedule and statistics are independent of other sessions. */
  readonly sessionID: string
  readonly now: number
  /** Observations collected since the previous inference for this session. */
  readonly pending: PendingObservations
  readonly options: Options
  /** Owner session id when this session inherits its timer; omitted for a session's own timer. */
  readonly inheritedFrom?: string
}

export interface AdvanceInferenceResult {
  /** Record with this session's updated schedule/statistics (caller persists it). */
  readonly record: BudgetRecord
  /** Full rendered notice to inject, or undefined when no reminder is due at this inference. */
  readonly notice?: string
  readonly delivery?: ReminderDelivery
  readonly expiration: boolean
  readonly schedule: ReminderState
}

export function advanceInference(input: AdvanceInferenceInput): AdvanceInferenceResult {
  const { record, sessionID, now, pending, options, inheritedFrom } = input
  const existing = record.schedules[sessionID]
  const base =
    existing !== undefined && existing.count === record.reminderCount
      ? existing
      : createReminderState(record.reminderCount)

  // Always fold observations, even when no reminder will be delivered at this inference.
  let schedule = applyPendingObservations(base, pending)
  const plan = planReminder({
    reminder: schedule,
    startedAt: record.startedAt,
    allocatedMs: record.allocatedMs,
    now,
  })
  schedule = plan.reminder
  const delivery = plan.delivery

  let expiration = false
  if (options.expirationNotice && !schedule.expirationDelivered && now >= record.deadlineAt) {
    expiration = true
    schedule = { ...schedule, expirationDelivered: true }
  }

  const updatedRecord: BudgetRecord = {
    ...record,
    schedules: { ...record.schedules, [sessionID]: schedule },
  }
  const result = { record: updatedRecord, delivery, expiration, schedule }

  if (delivery === undefined && !expiration) return result

  const snapshot = snapshotBudget(updatedRecord, now)
  return {
    ...result,
    notice: renderBudgetNotice({
      snapshot,
      thresholds: options.thresholds,
      hardStop: options.hardStop,
      timezone: options.timezone,
      inheritedFrom,
      reminder: delivery,
      expiration,
    }),
  }
}
