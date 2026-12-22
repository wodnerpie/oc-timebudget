/**
 * Plugin options, supplied through the object form in `opencode.json(c)`:
 *
 * ```jsonc
 * {
 *   "plugins": [
 *     {
 *       "package": "oc-timebudget",
 *       "options": {
 *         "reminders": 6,
 *         "expirationNotice": false,
 *         "thresholds": { "prioritize": 50, "verify": 80, "finalize": 95 },
 *         "hardStop": false,
 *         "timezone": "local",
 *         "inheritToSubagents": true
 *       }
 *     }
 *   ]
 * }
 * ```
 *
 * Invalid values never break the plugin: each one is reported through the warn callback
 * (console.warn by default) and replaced with a safe default.
 */
import { DEFAULT_REMINDERS, MAX_REMINDERS, MIN_REMINDERS } from "./scheduler.ts"

export interface Thresholds {
  /** Consumed percentage at which guidance switches to "prioritize implementation and completion". */
  readonly prioritize: number
  /** Consumed percentage at which guidance switches to "verification, bug fixes and deliverables". */
  readonly verify: number
  /** Consumed percentage at which guidance switches to "finalize and report". */
  readonly finalize: number
}

export interface Options {
  /** Default number of scheduled reminders per budget (including the initial one), 0 disables them. */
  readonly reminders: number
  /** Deliver one separate final expiration notice (outside the reminder count) once the budget is exhausted. */
  readonly expirationNotice: boolean
  readonly thresholds: Thresholds
  /** When true, tool calls are rejected once the budget reaches 100% (default: false, guidance only). */
  readonly hardStop: boolean
  /** "local" (default), "utc", or an IANA time zone such as "Europe/Paris" for the absolute deadline. */
  readonly timezone: string
  /** Subagent sessions without their own budget use their nearest ancestor's budget (default: true). */
  readonly inheritToSubagents: boolean
}

export const DEFAULT_THRESHOLDS: Thresholds = { prioritize: 50, verify: 80, finalize: 95 }

export const DEFAULT_OPTIONS: Options = {
  reminders: DEFAULT_REMINDERS,
  expirationNotice: false,
  thresholds: DEFAULT_THRESHOLDS,
  hardStop: false,
  timezone: "local",
  inheritToSubagents: true,
}

export type Warner = (message: string) => void

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function validPercent(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value < 100
}

function normalizeThresholds(raw: unknown, warn: Warner): Thresholds {
  if (raw === undefined || raw === null) return DEFAULT_THRESHOLDS
  let candidate: { prioritize: unknown; verify: unknown; finalize: unknown }
  if (Array.isArray(raw)) {
    candidate = { prioritize: raw[0], verify: raw[1], finalize: raw[2] }
  } else if (isRecord(raw)) {
    candidate = {
      prioritize: raw.prioritize ?? DEFAULT_THRESHOLDS.prioritize,
      verify: raw.verify ?? DEFAULT_THRESHOLDS.verify,
      finalize: raw.finalize ?? DEFAULT_THRESHOLDS.finalize,
    }
  } else {
    warn(`options.thresholds must be an object { prioritize, verify, finalize } or [prioritize, verify, finalize]; using defaults`)
    return DEFAULT_THRESHOLDS
  }
  if (!validPercent(candidate.prioritize) || !validPercent(candidate.verify) || !validPercent(candidate.finalize)) {
    warn(`options.thresholds values must be percentages between 0 and 100 (exclusive); using defaults`)
    return DEFAULT_THRESHOLDS
  }
  if (!(candidate.prioritize < candidate.verify && candidate.verify < candidate.finalize)) {
    warn(
      `options.thresholds must be strictly ascending (got prioritize=${candidate.prioritize}, verify=${candidate.verify}, finalize=${candidate.finalize}); using defaults`,
    )
    return DEFAULT_THRESHOLDS
  }
  return { prioritize: candidate.prioritize, verify: candidate.verify, finalize: candidate.finalize }
}

/** Validate and normalize the timezone option; returns "local", "UTC", or an IANA zone name. */
export function normalizeTimezone(raw: unknown, warn: Warner = console.warn): string {
  if (raw === undefined || raw === null || raw === "") return "local"
  if (typeof raw !== "string") {
    warn(`options.timezone must be a string ("local", "utc", or an IANA time zone); using "local"`)
    return "local"
  }
  const value = raw.trim()
  const lower = value.toLowerCase()
  if (lower === "local" || lower === "system") return "local"
  if (lower === "utc" || lower === "z" || lower === "gmt") return "UTC"
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value }).format(0)
    return value
  } catch {
    warn(`options.timezone "${value}" is not a valid IANA time zone; using "local"`)
    return "local"
  }
}

export function normalizeOptions(raw: unknown, warn: Warner = console.warn): Options {
  if (raw === undefined || raw === null) return DEFAULT_OPTIONS
  if (!isRecord(raw)) {
    warn("plugin options must be an object; using defaults")
    return DEFAULT_OPTIONS
  }
  const thresholds = normalizeThresholds(raw.thresholds, warn)

  let reminders = DEFAULT_OPTIONS.reminders
  if (raw.reminders !== undefined) {
    if (
      typeof raw.reminders === "number" &&
      Number.isInteger(raw.reminders) &&
      raw.reminders >= MIN_REMINDERS &&
      raw.reminders <= MAX_REMINDERS
    ) {
      reminders = raw.reminders
    } else {
      warn(`options.reminders must be an integer between ${MIN_REMINDERS} and ${MAX_REMINDERS}; using ${DEFAULT_OPTIONS.reminders}`)
    }
  }

  let expirationNotice = DEFAULT_OPTIONS.expirationNotice
  if (raw.expirationNotice !== undefined) {
    if (typeof raw.expirationNotice === "boolean") expirationNotice = raw.expirationNotice
    else warn(`options.expirationNotice must be a boolean; using ${DEFAULT_OPTIONS.expirationNotice}`)
  }

  let hardStop = DEFAULT_OPTIONS.hardStop
  if (raw.hardStop !== undefined) {
    if (typeof raw.hardStop === "boolean") hardStop = raw.hardStop
    else warn(`options.hardStop must be a boolean; using ${DEFAULT_OPTIONS.hardStop}`)
  }

  let inheritToSubagents = DEFAULT_OPTIONS.inheritToSubagents
  if (raw.inheritToSubagents !== undefined) {
    if (typeof raw.inheritToSubagents === "boolean") inheritToSubagents = raw.inheritToSubagents
    else warn(`options.inheritToSubagents must be a boolean; using ${DEFAULT_OPTIONS.inheritToSubagents}`)
  }

  const timezone = normalizeTimezone(raw.timezone, warn)
  return { reminders, expirationNotice, thresholds, hardStop, timezone, inheritToSubagents }
}
