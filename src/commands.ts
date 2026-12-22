/**
 * `/timebox` command logic, independent of OpenCode's transport.
 *
 * V2 calls this directly from its command handler; V1 calls it from
 * `command.execute.before`. Both get the same deterministic parsing, timer math,
 * inheritance rules and human/model-facing messages.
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
import { resolveBudget, type BudgetResolution, type BudgetStore } from "./store.ts"

export const TIMEBOX_USAGE = "/timebox <duration> | /timebox extend <duration> | /timebox status | /timebox cancel"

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

function remainingPhrase(snapshot: BudgetSnapshot): string {
  if (snapshot.overMs > 0) return `over budget by ${formatDuration(snapshot.overMs)}`
  return `${formatDuration(snapshot.remainingMs)} left`
}

/** One-line human status, shared by `/timebox status`, `/timebox` help and cancel notices. */
export function describeStatus(resolution: BudgetResolution, now: number, options: Options): string {
  const snapshot = snapshotBudget(resolution.record, now)
  const tier = tierFor(snapshot, options.thresholds)
  const deadline = formatZonedDateTime(resolution.record.deadlineAt, options.timezone)
  const inherited = resolution.inherited ? " · inherited from parent" : ""
  if (tier === "exhausted") {
    return `EXHAUSTED — ${remainingPhrase(snapshot)} (${formatPercent(snapshot.consumedPercent)} used) · deadline ${deadline}${inherited}`
  }
  return `${remainingPhrase(snapshot)} of ${formatDuration(snapshot.allocatedMs)} (${formatPercent(snapshot.consumedPercent)} used) · deadline ${deadline}${inherited}`
}

function modelStatus(resolution: BudgetResolution, now: number, options: Options): string {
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
    `phase ${TIER_PHASE[tier]}${inherited}.`,
  ].join(", ")
}

async function resolve(runtime: CommandRuntime): Promise<BudgetResolution | undefined> {
  return resolveBudget(runtime.sessionID, runtime.store, runtime.getParent, runtime.options.inheritToSubagents)
}

export async function executeTimeboxCommand(rawArgs: string, runtime: CommandRuntime): Promise<CommandOutcome> {
  const args = String(rawArgs ?? "").trim()
  if (args === "") return help(runtime)
  const tokens = args.split(/\s+/)
  const head = tokens[0]!.toLowerCase()
  const rest = tokens.slice(1).join(" ")

  if (HELP_WORDS.has(head)) {
    if (tokens.length > 1) throw new TimeboxCommandError(`Timebox: help takes no arguments. Usage: ${TIMEBOX_USAGE}`)
    return help(runtime)
  }
  if (STATUS_WORDS.has(head)) {
    if (tokens.length > 1) throw new TimeboxCommandError(`Timebox: status takes no arguments. Usage: ${TIMEBOX_USAGE}`)
    return status(runtime)
  }
  if (CANCEL_WORDS.has(head)) {
    if (tokens.length > 1) throw new TimeboxCommandError(`Timebox: cancel takes no arguments. Usage: ${TIMEBOX_USAGE}`)
    return cancel(runtime)
  }
  if (EXTEND_WORDS.has(head)) return extend(rest, runtime)
  if (SET_WORDS.has(head)) return set(rest, runtime)
  if (head.startsWith("+") && head.length > 1) return extend(args.slice(1), runtime)
  // Anything else must be a duration for a fresh budget: `/timebox 3h`, `/timebox 1h 30m`, `/timebox 90m`.
  return set(args, runtime)
}

async function help(runtime: CommandRuntime): Promise<CommandOutcome> {
  const resolution = await resolve(runtime)
  const example = "Examples: /timebox 3h · /timebox extend 30m · /timebox status · /timebox cancel"
  return {
    action: "help",
    description: resolution
      ? `Timebox: ${describeStatus(resolution, runtime.now, runtime.options)} · usage: ${TIMEBOX_USAGE}`
      : `Timebox usage: ${TIMEBOX_USAGE}`,
    modelText: resolution
      ? `[TIMEBOX] Time budget help was shown. Usage: ${TIMEBOX_USAGE}. ${example}. Current status: ${describeStatus(resolution, runtime.now, runtime.options)}.`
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
    description: `Timebox: ${describeStatus(resolution, runtime.now, runtime.options)}`,
    modelText: modelStatus(resolution, runtime.now, runtime.options),
    record: resolution.record,
  }
}

async function set(durationText: string, runtime: CommandRuntime): Promise<CommandOutcome> {
  const parsed = parseDuration(durationText)
  if (!parsed.ok) {
    throw new TimeboxCommandError(
      durationText === ""
        ? `Timebox: a duration is required. Usage: /timebox <duration> (e.g. /timebox 3h).`
        : `Timebox: ${parsed.error}`,
    )
  }
  const record = createBudgetRecord(runtime.now, parsed.ms)
  await runtime.store.set(runtime.sessionID, record)
  const allocated = formatDuration(record.allocatedMs)
  return {
    action: "set",
    description: `Timebox set: ${allocated} (ends ${formatZonedDateTime(record.deadlineAt, runtime.options.timezone)})`,
    modelText: `[TIMEBOX] Time budget set: allocated ${allocated}, deadline ${formatDeadline(record.deadlineAt, runtime.options.timezone)}. The host injects updated remaining-time guidance before every model call.`,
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
      `Timebox: no active time budget to extend. Start one with /timebox <duration> (e.g. /timebox 3h).`,
    )
  }
  const base = resolution.record
  if (base.allocatedMs + parsed.ms > MAX_DURATION_MS) {
    throw new TimeboxCommandError(
      `Timebox: extending by ${formatDuration(parsed.ms)} would exceed the maximum budget of ${formatDuration(MAX_DURATION_MS)}.`,
    )
  }
  const next = extendBudgetRecord(base, parsed.ms, runtime.now)
  await runtime.store.set(runtime.sessionID, next)

  const snapshot = snapshotBudget(next, runtime.now)
  const delta = formatDuration(parsed.ms)
  const deadline = formatZonedDateTime(next.deadlineAt, runtime.options.timezone)
  const note = resolution.inherited ? " · now independent of the parent budget" : ""
  return {
    action: "extend",
    description: `Timebox extended by ${delta}: ${remainingPhrase(snapshot)} of ${formatDuration(next.allocatedMs)} (${formatPercent(snapshot.consumedPercent)} used) · deadline ${deadline}${note}`,
    modelText: `[TIMEBOX] Time budget extended by ${delta}: allocated ${formatDuration(next.allocatedMs)}, remaining ${snapshot.overMs > 0 ? `0s (over budget by ${formatDuration(snapshot.overMs)})` : formatDuration(snapshot.remainingMs)}, consumed ${formatPercent(snapshot.consumedPercent)}, deadline ${formatDeadline(next.deadlineAt, runtime.options.timezone)}.${resolution.inherited ? " This session now has its own copy of the inherited budget." : ""}`,
    record: next,
  }
}

async function cancel(runtime: CommandRuntime): Promise<CommandOutcome> {
  const own = await runtime.store.get(runtime.sessionID)
  if (own !== undefined) {
    await runtime.store.remove(runtime.sessionID)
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
    throw new TimeboxCommandError(
      `Timebox: this session inherits its time budget from parent session ${resolution.sourceSessionID}. Cancel or change it in the parent session.`,
    )
  }
  return {
    action: "cancel",
    description: "Timebox: no active time budget for this session (nothing to cancel).",
    modelText: "[TIMEBOX] No time budget is active for this session.",
  }
}
