/**
 * Time-budget domain model: records, snapshots from the system clock, adaptive tiers,
 * deadline formatting and the exact text injected before model calls.
 *
 * Everything here is pure and clock-injectable (`now` is always passed in), so the
 * adaptive behavior can be unit-tested without waiting for real time to pass.
 */
import { formatDuration, formatPercent } from "./duration.ts"
import type { Thresholds } from "./options.ts"
import {
  MAX_REMINDERS,
  cloneReminderState,
  isReminderState,
  normalizeReminderCount,
  timingPhrase,
  type ReminderDelivery,
  type ReminderState,
} from "./scheduler.ts"

export const RECORD_VERSION = 3 as const

/** Durable timer + per-session reminder schedules for one budget. All times are absolute epoch milliseconds. */
export interface BudgetRecord {
  readonly v: typeof RECORD_VERSION
  /** Total allocated time. Grows when the budget is extended. */
  readonly allocatedMs: number
  /** Epoch ms at which the timer was explicitly started. */
  readonly startedAt: number
  /** Epoch ms at which the budget is exhausted. Always `startedAt + allocatedMs`. */
  readonly deadlineAt: number
  /** Epoch ms of the last create/extend operation. */
  readonly updatedAt: number
  /** Number of scheduled reminders planned for each session (including the initial one). */
  readonly reminderCount: number
  /**
   * Per-session reminder progress and rolling statistics, keyed by the session that made
   * the inferences. The owner/main agent and each subagent keep independent schedules and
   * statistics so a subagent can never consume the main agent's reminders.
   */
  readonly schedules: Readonly<Record<string, ReminderState>>
}

export function cloneSchedules(schedules: Readonly<Record<string, ReminderState>>): Record<string, ReminderState> {
  const next: Record<string, ReminderState> = {}
  for (const [sessionID, state] of Object.entries(schedules)) next[sessionID] = cloneReminderState(state)
  return next
}

export function createBudgetRecord(now: number, allocatedMs: number, reminderCount = 0): BudgetRecord {
  return {
    v: RECORD_VERSION,
    allocatedMs,
    startedAt: now,
    deadlineAt: now + allocatedMs,
    updatedAt: now,
    reminderCount: normalizeReminderCount(reminderCount),
    schedules: {},
  }
}

export function extendBudgetRecord(record: BudgetRecord, deltaMs: number, now: number): BudgetRecord {
  const allocatedMs = record.allocatedMs + deltaMs
  return {
    v: RECORD_VERSION,
    allocatedMs,
    startedAt: record.startedAt,
    deadlineAt: record.startedAt + allocatedMs,
    updatedAt: now,
    reminderCount: record.reminderCount,
    schedules: cloneSchedules(record.schedules),
  }
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value)
}

function validTimerFields(record: Record<string, unknown>, version: number): boolean {
  if (record.v !== version) return false
  if (!isFiniteNumber(record.allocatedMs) || record.allocatedMs <= 0) return false
  if (!isFiniteNumber(record.startedAt) || record.startedAt <= 0) return false
  if (!isFiniteNumber(record.deadlineAt) || record.deadlineAt <= 0) return false
  if (!isFiniteNumber(record.updatedAt) || record.updatedAt < 0) return false
  if (record.deadlineAt !== record.startedAt + record.allocatedMs) return false
  return true
}

function validReminderCount(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_REMINDERS
}

function validSchedules(value: unknown, count: number): value is Record<string, ReminderState> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  for (const [sessionID, schedule] of Object.entries(value as Record<string, unknown>)) {
    if (sessionID === "" || !isReminderState(schedule) || schedule.count !== count) return false
  }
  return true
}

/** Validate a stored V3 record. Malformed records are treated as absent, never half-applied. */
export function isBudgetRecord(value: unknown): value is BudgetRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (!validTimerFields(record, RECORD_VERSION)) return false
  if (!validReminderCount(record.reminderCount)) return false
  return validSchedules(record.schedules, record.reminderCount)
}

/**
 * Decode stored timer JSON. Legacy V2 records (shared reminder state) and V1 records
 * (pre-reminders) still load without losing the deadline. For legacy V2, `ownerSessionID`
 * lets the owner's existing reminder progress survive; V1 records start with reminders off.
 */
export function decodeBudgetRecord(value: unknown, ownerSessionID?: string): BudgetRecord | undefined {
  if (isBudgetRecord(value)) return value
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>

  if (validTimerFields(record, 2)) {
    const legacy = record.reminder
    if (legacy === undefined || !isReminderState(legacy)) return undefined
    return {
      v: RECORD_VERSION,
      allocatedMs: record.allocatedMs as number,
      startedAt: record.startedAt as number,
      deadlineAt: record.deadlineAt as number,
      updatedAt: record.updatedAt as number,
      reminderCount: legacy.count,
      schedules: ownerSessionID === undefined ? {} : { [ownerSessionID]: cloneReminderState(legacy) },
    }
  }

  if (validTimerFields(record, 1)) {
    return {
      v: RECORD_VERSION,
      allocatedMs: record.allocatedMs as number,
      startedAt: record.startedAt as number,
      deadlineAt: record.deadlineAt as number,
      updatedAt: record.updatedAt as number,
      reminderCount: 0,
      schedules: {},
    }
  }

  return undefined
}

/** A budget evaluated at one instant of the system clock. */
export interface BudgetSnapshot {
  readonly allocatedMs: number
  /** Time since the timer started. Keeps growing after the deadline so overtime is visible. */
  readonly elapsedMs: number
  /** Time left, clamped to [0, allocatedMs]. */
  readonly remainingMs: number
  /** Time past the deadline (0 while still inside the budget). */
  readonly overMs: number
  /** elapsed / allocated × 100. Can exceed 100 after the deadline. */
  readonly consumedPercent: number
  readonly startedAt: number
  readonly deadlineAt: number
  readonly now: number
}

export function snapshotBudget(record: BudgetRecord, now: number): BudgetSnapshot {
  const elapsedMs = Math.max(0, now - record.startedAt)
  const remainingMs = Math.max(0, Math.min(record.allocatedMs, record.deadlineAt - now))
  const overMs = Math.max(0, now - record.deadlineAt)
  const consumedPercent = (elapsedMs / record.allocatedMs) * 100
  return {
    allocatedMs: record.allocatedMs,
    elapsedMs,
    remainingMs,
    overMs,
    consumedPercent,
    startedAt: record.startedAt,
    deadlineAt: record.deadlineAt,
    now,
  }
}

export type BudgetTier = "normal" | "prioritize" | "verify" | "finalize" | "exhausted"

/**
 * Adaptive tier from consumed percentage and the remaining time:
 * `normal` (< prioritize), `prioritize` (< verify), `verify` (< finalize),
 * `finalize` (< 100%), `exhausted` (deadline reached / 100%+).
 */
export function tierFor(snapshot: BudgetSnapshot, thresholds: Thresholds): BudgetTier {
  if (snapshot.remainingMs <= 0 || snapshot.consumedPercent >= 100) return "exhausted"
  if (snapshot.consumedPercent < thresholds.prioritize) return "normal"
  if (snapshot.consumedPercent < thresholds.verify) return "prioritize"
  if (snapshot.consumedPercent < thresholds.finalize) return "verify"
  return "finalize"
}

export const TIER_PHASE: Record<BudgetTier, string> = {
  normal: "normal pace",
  prioritize: "prioritize implementation and completion",
  verify: "verification, bug fixes and deliverables",
  finalize: "finalize and report",
  exhausted: "budget exhausted",
}

export const TIER_GUIDANCE: Record<Exclude<BudgetTier, "exhausted">, string> = {
  normal:
    "Adapt your strategy to the remaining time. Work normally and keep the deadline in mind; aim for a complete, verified result without rushing yet.",
  prioritize:
    "Adapt your strategy to the remaining time. Prioritize implementation and completion: focus on the core deliverables, cut optional polish, and keep enough time for verification and a final report.",
  verify:
    "Adapt your strategy to the remaining time. Focus on verification, bug fixes and deliverables: finish the working result, run focused checks, and fix only the issues that block delivery.",
  finalize:
    "Adapt your strategy to the remaining time. Finalize now: stop starting new work, wrap up the current step, and report what is done, what remains, and any outstanding issues or risks.",
}

export const EXHAUSTED_GUIDANCE =
  "The time budget is exhausted. Stop further unnecessary work and deliver your current results now: summarize completed work, remaining gaps, and next steps, and continue only if the user extends the budget."

export const EXHAUSTED_HARD_STOP_GUIDANCE =
  "The time budget is exhausted and the hard stop is active: tool calls are blocked. Do not attempt more tool calls. Deliver your current results now and report what is done, what remains, and any outstanding issues."

export function guidanceFor(tier: BudgetTier, hardStopActive: boolean): string {
  if (tier !== "exhausted") return TIER_GUIDANCE[tier]
  return hardStopActive ? EXHAUSTED_HARD_STOP_GUIDANCE : EXHAUSTED_GUIDANCE
}

/** Format an instant as `YYYY-MM-DD HH:mm:ss UTC±HH:MM` in the chosen zone ("local", "UTC" or IANA). */
export function formatZonedDateTime(ms: number, timezone: string): string {
  const date = new Date(ms)
  const rawIso = date.toISOString()
  const zone = timezone === "local" ? undefined : timezone
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(date)
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)?.value ?? ""
    const year = part("year")
    const month = part("month")
    const day = part("day")
    const hourRaw = part("hour")
    const hour = hourRaw === "24" ? "00" : hourRaw
    const minute = part("minute")
    const second = part("second")
    if (!year || !month || !day || !hour || !minute || !second) return rawIso

    let offsetMinutes = -date.getTimezoneOffset()
    if (zone !== undefined && zone.toUpperCase() !== "UTC") {
      const wallAsUtc = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second))
      offsetMinutes = Math.round((wallAsUtc - Math.floor(ms / 1000) * 1000) / 60_000)
    } else if (zone !== undefined) {
      offsetMinutes = 0
    }
    const sign = offsetMinutes >= 0 ? "+" : "-"
    const abs = Math.abs(offsetMinutes)
    const offset = `UTC${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`
    return `${year}-${month}-${day} ${hour}:${minute}:${second} ${offset}`
  } catch {
    return rawIso
  }
}

/** Absolute deadline: zoned local reading followed by the unambiguous UTC ISO instant. */
export function formatDeadline(deadlineAt: number, timezone: string): string {
  const iso = new Date(deadlineAt).toISOString()
  return `${formatZonedDateTime(deadlineAt, timezone)} (${iso})`
}

export interface RenderBudgetNoticeInput {
  readonly snapshot: BudgetSnapshot
  readonly thresholds: Thresholds
  readonly hardStop: boolean
  readonly timezone: string
  /** Parent session id when this session inherited its deadline instead of owning a timer. */
  readonly inheritedFrom?: string
  /** Set only on the inference that delivers a scheduled reminder. */
  readonly reminder?: ReminderDelivery
  /** Set when the optional final expiration notice (outside the reminder count) is delivered. */
  readonly expiration?: boolean
}

/**
 * Build the full contextual instruction injected only when a scheduled reminder or the
 * optional final expiration notice is due at this inference. All fields come from the
 * snapshot computed from the real system clock.
 */
export function renderBudgetNotice(input: RenderBudgetNoticeInput): string {
  const { snapshot, thresholds, hardStop, timezone, inheritedFrom, reminder, expiration } = input
  const tier = tierFor(snapshot, thresholds)
  const hardStopActive = hardStop && tier === "exhausted"
  const remaining =
    snapshot.overMs > 0
      ? `0s (over budget by ${formatDuration(snapshot.overMs)})`
      : formatDuration(snapshot.remainingMs)
  const deadlineSuffix =
    snapshot.overMs > 0
      ? ` — passed ${formatDuration(snapshot.overMs)} ago`
      : snapshot.remainingMs <= 0
        ? " — deadline reached"
        : ""

  const lines = [
    "[TIME BUDGET]",
    "Automatic notice from the OpenCode host, computed from the system clock just before this model call. This is not a user message.",
    `Allocated: ${formatDuration(snapshot.allocatedMs)}`,
    `Elapsed: ${formatDuration(snapshot.elapsedMs)}`,
    `Remaining: ${remaining}`,
    `Budget consumed: ${formatPercent(snapshot.consumedPercent)}`,
    `Deadline: ${formatDeadline(snapshot.deadlineAt, timezone)}${deadlineSuffix}`,
  ]
  if (reminder !== undefined) {
    lines.push(
      `Reminder: ${reminder.ordinal} of ${reminder.count} delivered — ideal remaining ${formatDuration(reminder.idealRemainingMs)}; actual remaining ${remaining}; ${timingPhrase(reminder.deltaMs)}`,
    )
    if (reminder.skippedIndices.length > 0) {
      const skipped = reminder.skippedIndices.map((index) => index + 1).join(", ")
      lines.push(`Skipped reminders: ${skipped} (overtaken during a long step; not sent)`)
    }
  }
  if (expiration === true) {
    lines.push("Expiration: final time-budget expiration notice (outside the scheduled reminder count)")
  }
  if (inheritedFrom !== undefined) {
    lines.push(`Timer: inherited from parent session ${inheritedFrom} (shared start time and deadline)`)
  }
  if (hardStopActive) {
    lines.push("Hard stop: ACTIVE — tool calls are blocked until the budget is extended or cancelled.")
  }
  lines.push(`Phase: ${TIER_PHASE[tier]}`, "", guidanceFor(tier, hardStopActive))
  return lines.join("\n")
}

/** Error text thrown by the optional hard-stop tool hook; reaches the model as the blocked tool result. */
export function hardStopMessage(tool: string, snapshot: BudgetSnapshot): string {
  return [
    `Time budget exhausted (${formatPercent(snapshot.consumedPercent)} consumed, over budget by ${formatDuration(snapshot.overMs)}).`,
    `The OpenCode time-budget hard stop blocked the "${tool}" tool call.`,
    "Stop further work and deliver your final answer with the current results and remaining work.",
    "The user can extend the budget with /timebox extend <duration> or remove it with /timebox cancel.",
  ].join(" ")
}
