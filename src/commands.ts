/**
 * `/timebox` command logic, independent of OpenCode's transport.
 *
 * V2 calls this directly from its command handler; V1 calls it from
 * `command.execute.before`. Both get the same deterministic parsing, timer math,
 * reminder planning metadata, inheritance rules and human/model-facing messages.
 */
import {
  TIER_PHASE,
  createBudgetRecord,
  extendBudgetRecord,
  formatDeadline,
  formatZonedDateTime,
  snapshotBudget,
  tierFor,
  type BudgetRecord,
  type BudgetSnapshot,
} from "./budget.ts"
import { MAX_DURATION_MS, formatDuration, formatPercent, parseDuration } from "./duration.ts"
import type { Options } from "./options.ts"
import {
  MAX_REMINDERS,
  MIN_REMINDERS,
  milestoneRemainingList,
  milestoneRemainingMs,
} from "./scheduler.ts"
import { resolveBudget, type BudgetResolution, type BudgetStore } from "./store.ts"

export const TIMEBOX_USAGE =
  "/timebox <duration> [--reminders N] | /timebox extend <duration> | /timebox status | /timebox cancel"

const HELP_WORDS = new Set(["help", "?", "-h", "--help", "usage"])
const STATUS_WORDS = new Set(["status", "show", "info"])
const CANCEL_WORDS = new Set(["cancel", "clear", "off", "stop"])
const EXTEND_WORDS = new Set(["extend", "add", "+"])
const SET_WORDS = new Set(["set", "start", "new"])

/** A user-correctable command error. The command layer surfaces `message` to the user. */
export class TimeboxCommandError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "TimeboxCommandError"
  }
}

export interface CommandRuntime {
  readonly sessionID: string
  /** System clock reading in epoch milliseconds. */
  readonly now: number
  readonly store: BudgetStore
  readonly options: Options
  /** Resolve a session's parent (for subagent inheritance). May throw; callers handle it. */
  readonly getParent: (sessionID: string) => Promise<string | undefined>
}

export type CommandAction = "help" | "status" | "set" | "extend" | "cancel"

export interface CommandOutcome {
  readonly action: CommandAction
  /** Concise single-line result, shown to the user in the session timeline. */
  readonly description: string
  /** Short plugin-authored text that enters the conversation as a synthetic message. */
  readonly modelText: string
  readonly record?: BudgetRecord
}

// ---- Reminder flag parsing ------------------------------------------------------------------

function parseReminderValue(raw: string): number {
  const value = raw.trim().toLowerCase()
  if (value === "off" || value === "none" || value === "false") return 0
  if (!/^\+?\d+$/.test(value)) {
    throw new TimeboxCommandError(
      `Timebox: --reminders must be an integer between ${MIN_REMINDERS} and ${MAX_REMINDERS} (or "off").`,
    )
  }
  const count = Number(value)
  if (!Number.isInteger(count) || count < MIN_REMINDERS || count > MAX_REMINDERS) {
    throw new TimeboxCommandError(
      `Timebox: --reminders must be between ${MIN_REMINDERS} and ${MAX_REMINDERS} (got ${raw.trim()}).`,
    )
  }
  return count
}

interface ParsedArgs {
  readonly text: string
  /** Undefined when no --reminders flag was supplied. */
  readonly reminders?: number
}

/** Pull `--reminders N`, `--reminders=N` or `--no-reminders` out of the argument string. */
function extractReminderFlag(raw: string): ParsedArgs {
  const tokens = raw.trim() === "" ? [] : raw.trim().split(/\s+/)
  const kept: string[] = []
  let reminders: number | undefined
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (token === "--no-reminders") {
      if (reminders !== undefined) throw new TimeboxCommandError("Timebox: --reminders may only be given once.")
      reminders = 0
      continue
    }
    if (token === "--reminders" || token.startsWith("--reminders=")) {
      if (reminders !== undefined) throw new TimeboxCommandError("Timebox: --reminders may only be given once.")
      let value: string | undefined
      if (token === "--reminders") {
        value = tokens[++index]
        if (value === undefined || value.startsWith("--")) {
          throw new TimeboxCommandError(
            "Timebox: --reminders needs a value, for example /timebox 30m --reminders 6 (or --reminders off).",
          )
        }
      } else {
        value = token.slice("--reminders=".length)
        if (value === "") {
          throw new TimeboxCommandError(
            "Timebox: --reminders needs a value, for example /timebox 30m --reminders 6 (or --reminders off).",
          )
        }
      }
      reminders = parseReminderValue(value)
      continue
    }
    kept.push(token)
  }
  return { text: kept.join(" "), reminders }
}

// ---- Reminder descriptions ------------------------------------------------------------------

/** Human summary of reminder cadence at creation: "6 reminders every 5m", "reminders off", … */
export function describeReminderPlan(allocatedMs: number, count: number): string {
  if (count <= 0) return "reminders off"
  if (count === 1) return "1 reminder at start"
  const cadence = allocatedMs / count
  return `${count} reminders every ${formatDuration(cadence)}`
}

function idealRemainingListText(allocatedMs: number, count: number): string {
  if (count === 1) return `${formatDuration(allocatedMs)} remaining at activation`
  if (count <= 12) {
    return `ideal remaining ${milestoneRemainingList(allocatedMs, count)
      .map((ms) => formatDuration(Math.round(ms)))
      .join(", ")}`
  }
  return `ideal interval ${formatDuration(allocatedMs / count)}`
}

/** Progress summary for one session's independent schedule, used in status/help/extend text. */
export function describeReminderProgress(record: BudgetRecord, sessionID: string): string {
  const count = record.reminderCount
  if (count <= 0) return "reminders off"
  const schedule = record.schedules[sessionID]
  const delivered = schedule?.delivered.length ?? 0
  const skipped = schedule?.skipped.length ?? 0
  const next = schedule?.next ?? 0
  let text = `reminders ${delivered}/${count} delivered`
  if (skipped > 0) text += `, ${skipped} skipped`
  if (next >= count) {
    text += ", schedule complete"
  } else {
    const idealRemaining = milestoneRemainingMs(record.allocatedMs, count, next) ?? 0
    text += `, next ideal remaining ${formatDuration(idealRemaining)}`
  }
  return text
}

// ---- Command helpers ------------------------------------------------------------------------

function remainingPhrase(snapshot: BudgetSnapshot): string {
  if (snapshot.overMs > 0) return `over budget by ${formatDuration(snapshot.overMs)}`
  return `${formatDuration(snapshot.remainingMs)} left`
}

/** One-line human status, shared by `/timebox status`, `/timebox` help and cancel notices. */
export function describeStatus(
  resolution: BudgetResolution,
  now: number,
  options: Options,
  sessionID: string = resolution.sourceSessionID,
): string {
  const snapshot = snapshotBudget(resolution.record, now)
  const tier = tierFor(snapshot, options.thresholds)
  const deadline = formatZonedDateTime(resolution.record.deadlineAt, options.timezone)
  const inherited = resolution.inherited ? " · inherited from parent" : ""
  const reminders = ` · ${describeReminderProgress(resolution.record, sessionID)}`
  if (tier === "exhausted") {
    return `EXHAUSTED — ${remainingPhrase(snapshot)} (${formatPercent(snapshot.consumedPercent)} used) · deadline ${deadline}${inherited}${reminders}`
  }
  return `${remainingPhrase(snapshot)} of ${formatDuration(snapshot.allocatedMs)} (${formatPercent(snapshot.consumedPercent)} used) · deadline ${deadline}${inherited}${reminders}`
}

function modelStatus(resolution: BudgetResolution, now: number, options: Options, sessionID: string): string {
  const snapshot = snapshotBudget(resolution.record, now)
  const tier = tierFor(snapshot, options.thresholds)
  const inherited = resolution.inherited
    ? `, inherited from parent session ${resolution.sourceSessionID}`
    : ""
  return [
    `[TIMEBOX] Time budget status: allocated ${formatDuration(snapshot.allocatedMs)}`,
    `elapsed ${formatDuration(snapshot.elapsedMs)}`,
    `remaining ${snapshot.overMs > 0 ? `0s (over budget by ${formatDuration(snapshot.overMs)})` : formatDuration(snapshot.remainingMs)}`,
    `consumed ${formatPercent(snapshot.consumedPercent)}`,
    `deadline ${formatDeadline(resolution.record.deadlineAt, options.timezone)}`,
    `phase ${TIER_PHASE[tier]}`,
    describeReminderProgress(resolution.record, sessionID) + inherited + ".",
  ].join(", ")
}

async function resolve(runtime: CommandRuntime): Promise<BudgetResolution | undefined> {
  return resolveBudget(runtime.sessionID, runtime.store, runtime.getParent, runtime.options.inheritToSubagents)
}

export async function executeTimeboxCommand(rawArgs: string, runtime: CommandRuntime): Promise<CommandOutcome> {
  const parsed = extractReminderFlag(String(rawArgs ?? ""))
  const args = parsed.text
  const reminderFlagGiven = parsed.reminders !== undefined
  if (args === "") {
    if (reminderFlagGiven) {
      throw new TimeboxCommandError(
        "Timebox: --reminders needs a budget duration, for example /timebox 30m --reminders 6.",
      )
    }
    return help(runtime)
  }
  const tokens = args.split(/\s+/)
  const head = tokens[0]!.toLowerCase()
  const rest = tokens.slice(1).join(" ")

  const rejectReminderFlag = () => {
    if (reminderFlagGiven) {
      throw new TimeboxCommandError(
        "Timebox: --reminders can only be used when setting a budget, for example /timebox 30m --reminders 6.",
      )
    }
  }

  if (HELP_WORDS.has(head)) {
    rejectReminderFlag()
    if (tokens.length > 1) throw new TimeboxCommandError(`Timebox: help takes no arguments. Usage: ${TIMEBOX_USAGE}`)
    return help(runtime)
  }
  if (STATUS_WORDS.has(head)) {
    rejectReminderFlag()
    if (tokens.length > 1) throw new TimeboxCommandError(`Timebox: status takes no arguments. Usage: ${TIMEBOX_USAGE}`)
    return status(runtime)
  }
  if (CANCEL_WORDS.has(head)) {
    rejectReminderFlag()
    if (tokens.length > 1) throw new TimeboxCommandError(`Timebox: cancel takes no arguments. Usage: ${TIMEBOX_USAGE}`)
    return cancel(runtime)
  }
  if (EXTEND_WORDS.has(head)) {
    rejectReminderFlag()
    return extend(rest, runtime)
  }
  if (SET_WORDS.has(head)) return set(rest, runtime, parsed.reminders)
  if (head.startsWith("+") && head.length > 1) {
    rejectReminderFlag()
    return extend(args.slice(1), runtime)
  }
  // Anything else must be a duration for a fresh budget: `/timebox 30m --reminders 6`, `/timebox 1h 30m`, …
  return set(args, runtime, parsed.reminders)
}

async function help(runtime: CommandRuntime): Promise<CommandOutcome> {
  const resolution = await resolve(runtime)
  const example = "Examples: /timebox 30m --reminders 6 · /timebox extend 10m · /timebox status · /timebox cancel"
  return {
    action: "help",
    description: resolution
      ? `Timebox: ${describeStatus(resolution, runtime.now, runtime.options, runtime.sessionID)} · usage: ${TIMEBOX_USAGE}`
      : `Timebox usage: ${TIMEBOX_USAGE}`,
    modelText: resolution
      ? `[TIMEBOX] Time budget help was shown. Usage: ${TIMEBOX_USAGE}. ${example}. Current status: ${describeStatus(resolution, runtime.now, runtime.options, runtime.sessionID)}.`
      : `[TIMEBOX] Time budget help was shown. Usage: ${TIMEBOX_USAGE}. ${example}. No time budget is active for this session.`,
  }
}

async function status(runtime: CommandRuntime): Promise<CommandOutcome> {
  const resolution = await resolve(runtime)
  if (resolution === undefined) {
    return {
      action: "status",
      description: "Timebox: no active time budget for this session.",
      modelText: "[TIMEBOX] No time budget is active for this session.",
    }
  }
  return {
    action: "status",
    description: `Timebox: ${describeStatus(resolution, runtime.now, runtime.options, runtime.sessionID)}`,
    modelText: modelStatus(resolution, runtime.now, runtime.options, runtime.sessionID),
    record: resolution.record,
  }
}

async function set(durationText: string, runtime: CommandRuntime, reminderFlag: number | undefined): Promise<CommandOutcome> {
  const parsed = parseDuration(durationText)
  if (!parsed.ok) {
    throw new TimeboxCommandError(
      durationText === ""
        ? `Timebox: a duration is required. Usage: /timebox <duration> [--reminders N] (e.g. /timebox 30m --reminders 6).`
        : `Timebox: ${parsed.error}`,
    )
  }
  const reminderCount = reminderFlag ?? runtime.options.reminders
  const record = createBudgetRecord(runtime.now, parsed.ms, reminderCount)
  await runtime.store.setCancelled(runtime.sessionID, false)
  await runtime.store.set(runtime.sessionID, record)
  const allocated = formatDuration(record.allocatedMs)
  const plan = describeReminderPlan(record.allocatedMs, record.reminderCount)
  const idealList = record.reminderCount > 0 ? ` (${idealRemainingListText(record.allocatedMs, record.reminderCount)})` : ""
  return {
    action: "set",
    description: `Timebox set: ${allocated} · ${plan} (ends ${formatZonedDateTime(record.deadlineAt, runtime.options.timezone)})`,
    modelText: `[TIMEBOX] Time budget set: allocated ${allocated}, deadline ${formatDeadline(record.deadlineAt, runtime.options.timezone)}. ${plan}${idealList}. The host injects updated remaining-time guidance when each scheduled reminder is due.`,
    record,
  }
}

async function extend(durationText: string, runtime: CommandRuntime): Promise<CommandOutcome> {
  if (durationText === "") {
    throw new TimeboxCommandError(
      `Timebox: extend needs a duration. Usage: /timebox extend <duration> (e.g. /timebox extend 30m).`,
    )
  }
  const parsed = parseDuration(durationText)
  if (!parsed.ok) throw new TimeboxCommandError(`Timebox: ${parsed.error}`)

  const resolution = await resolve(runtime)
  if (resolution === undefined) {
    throw new TimeboxCommandError(
      `Timebox: no active time budget to extend. Start one with /timebox <duration> (e.g. /timebox 30m).`,
    )
  }
  const base = resolution.record
  if (base.allocatedMs + parsed.ms > MAX_DURATION_MS) {
    throw new TimeboxCommandError(
      `Timebox: extending by ${formatDuration(parsed.ms)} would exceed the maximum budget of ${formatDuration(MAX_DURATION_MS)}.`,
    )
  }
  const next = extendBudgetRecord(base, parsed.ms, runtime.now)
  await runtime.store.setCancelled(runtime.sessionID, false)
  await runtime.store.set(runtime.sessionID, next)

  const snapshot = snapshotBudget(next, runtime.now)
  const delta = formatDuration(parsed.ms)
  const deadline = formatZonedDateTime(next.deadlineAt, runtime.options.timezone)
  const note = resolution.inherited ? " · now independent of the parent budget" : ""
  const reminders = ` · ${describeReminderProgress(next, runtime.sessionID)}`
  return {
    action: "extend",
    description: `Timebox extended by ${delta}: ${remainingPhrase(snapshot)} of ${formatDuration(next.allocatedMs)} (${formatPercent(snapshot.consumedPercent)} used) · deadline ${deadline}${reminders}${note}`,
    modelText: `[TIMEBOX] Time budget extended by ${delta}: allocated ${formatDuration(next.allocatedMs)}, remaining ${snapshot.overMs > 0 ? `0s (over budget by ${formatDuration(snapshot.overMs)})` : formatDuration(snapshot.remainingMs)}, consumed ${formatPercent(snapshot.consumedPercent)}, deadline ${formatDeadline(next.deadlineAt, runtime.options.timezone)}. ${describeReminderProgress(next, runtime.sessionID)}.${resolution.inherited ? " This session now has its own copy of the inherited budget." : ""}`,
    record: next,
  }
}

async function cancel(runtime: CommandRuntime): Promise<CommandOutcome> {
  const own = await runtime.store.get(runtime.sessionID)
  if (own !== undefined) {
    // Remove the owned timer and remember a local cancellation marker so this session
    // does not immediately fall back to an ancestor's inherited timer.
    await runtime.store.remove(runtime.sessionID)
    await runtime.store.setCancelled(runtime.sessionID, true)
    const snapshot = snapshotBudget(own, runtime.now)
    const was =
      snapshot.overMs > 0
        ? `it was over budget by ${formatDuration(snapshot.overMs)} (${formatPercent(snapshot.consumedPercent)} used)`
        : `it had ${formatDuration(snapshot.remainingMs)} left`
    return {
      action: "cancel",
      description: `Timebox cancelled (${was}).`,
      modelText: "[TIMEBOX] Time budget cancelled; remaining-time guidance is off for this session.",
      record: own,
    }
  }
  const resolution = await resolve(runtime)
  if (resolution?.inherited) {
    // Cancel only in this session: a local tombstone stops inheritance without touching the parent.
    await runtime.store.setCancelled(runtime.sessionID, true)
    const snapshot = snapshotBudget(resolution.record, runtime.now)
    const was =
      snapshot.overMs > 0
        ? `it was over budget by ${formatDuration(snapshot.overMs)} (${formatPercent(snapshot.consumedPercent)} used)`
        : `it had ${formatDuration(snapshot.remainingMs)} left`
    return {
      action: "cancel",
      description: `Timebox cancelled for this session (inherited from parent session ${resolution.sourceSessionID}; ${was}).`,
      modelText: `[TIMEBOX] Time budget cancelled for this session only; the timer inherited from parent session ${resolution.sourceSessionID} no longer applies here. The parent session is unaffected.`,
      record: resolution.record,
    }
  }
  return {
    action: "cancel",
    description: "Timebox: no active time budget for this session (nothing to cancel).",
    modelText: "[TIMEBOX] No time budget is active for this session.",
  }
}
