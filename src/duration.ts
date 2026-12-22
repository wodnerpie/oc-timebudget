/**
 * Duration parsing and formatting for `/timebox` commands and injected notices.
 * Pure module: no OpenCode or Node APIs, fully unit-testable.
 */

/** Upper bound for any single budget or extension: 365 days. */
export const MAX_DURATION_MS = 365 * 24 * 60 * 60 * 1000

const UNIT_MS: Record<string, number> = {
  ms: 1,
  msec: 1,
  msecs: 1,
  millisecond: 1,
  milliseconds: 1,
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
}

export type DurationParseResult = { readonly ok: true; readonly ms: number } | { readonly ok: false; readonly error: string }

const EXAMPLES = "Examples: 3h, 90m, 1h 30m, 45s, 500ms. A bare number is minutes."

/**
 * Parse a human duration: `3h`, `90m`, `1h30m`, `1h 30m`, `1.5h`, `2 hours 15 minutes`,
 * `45s`, `500ms`, or a bare number of minutes. Compound values are summed.
 */
export function parseDuration(input: string, options?: { readonly maxMs?: number }): DurationParseResult {
  const maxMs = options?.maxMs ?? MAX_DURATION_MS
  const text = String(input ?? "")
    .trim()
    .toLowerCase()
  if (text === "") return { ok: false, error: `Enter a duration. ${EXAMPLES}` }

  // Bare number → minutes.
  if (/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) {
    const ms = Math.round(Number(text) * 60_000)
    return checkMs(ms, maxMs)
  }

  const token = /(\d+(?:\.\d+)?|\.\d+)\s*([a-z]+)/g
  let total = 0
  let consumed = 0
  let matched = false
  for (let match = token.exec(text); match !== null; match = token.exec(text)) {
    matched = true
    const gap = text.slice(consumed, match.index)
    if (gap.trim() !== "") return invalid(text)
    const value = Number(match[1])
    const unit = UNIT_MS[match[2]!]
    if (unit === undefined) {
      return { ok: false, error: `Unknown time unit "${match[2]}". Use ms, s, m, h or d. ${EXAMPLES}` }
    }
    if (!Number.isFinite(value)) return invalid(text)
    total += value * unit
    consumed = token.lastIndex
  }
  if (!matched || text.slice(consumed).trim() !== "") return invalid(text)
  return checkMs(Math.round(total), maxMs)
}

function invalid(text: string): DurationParseResult {
  return { ok: false, error: `Could not parse "${text}". ${EXAMPLES}` }
}

function checkMs(ms: number, maxMs: number): DurationParseResult {
  if (!Number.isFinite(ms)) return { ok: false, error: `Duration is not a finite number. ${EXAMPLES}` }
  if (ms <= 0) return { ok: false, error: "Duration must be greater than zero." }
  if (ms > maxMs) {
    return { ok: false, error: `Duration is too long (maximum ${formatDuration(maxMs)}).` }
  }
  // Guard against sub-millisecond values rounding to zero.
  return { ok: true, ms: Math.max(1, ms) }
}

/**
 * Format milliseconds as a compact human duration:
 * `3h`, `1h 52m 14s`, `1h 07m 46s`, `7m 05s`, `45s`, `500ms`, `0s`.
 * Lower units are zero-padded when a larger unit is present; trailing zero units are trimmed.
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0s"
  if (ms < 1000) return `${Math.floor(ms)}ms`
  const totalSeconds = Math.floor(ms / 1000)
  const days = Math.floor(totalSeconds / 86_400)
  const hours = Math.floor((totalSeconds % 86_400) / 3_600)
  const minutes = Math.floor((totalSeconds % 3_600) / 60)
  const seconds = totalSeconds % 60
  const units: Array<{ value: number; suffix: string }> = [
    { value: days, suffix: "d" },
    { value: hours, suffix: "h" },
    { value: minutes, suffix: "m" },
    { value: seconds, suffix: "s" },
  ]
  const first = units.findIndex((unit) => unit.value > 0)
  if (first === -1) return "0s"
  const selected = units.slice(first).map((unit, index) => ({ ...unit, pad: index > 0 }))
  while (selected.length > 1 && selected[selected.length - 1]!.value === 0) selected.pop()
  return selected
    .map((unit) => `${unit.pad ? String(unit.value).padStart(2, "0") : String(unit.value)}${unit.suffix}`)
    .join(" ")
}

/**
 * Format a percentage with one decimal, truncating (never rounding up past a threshold).
 * `62.37` → `62.3%`, `99.99` → `99.9%`, `102.34` → `102.3%`.
 */
export function formatPercent(percent: number): string {
  if (!Number.isFinite(percent) || percent <= 0) return "0.0%"
  const floored = Math.floor(percent * 10 + 1e-9) / 10
  return `${floored.toFixed(1)}%`
}
