/**
 * Parse the [TIME BUDGET] block out of captured model requests and display durations.
 * Test-support code for the live OpenCode validation harness.
 */

export const BUDGET_MARKER = "[TIME BUDGET]"

export function isBudgetNotice(text: string): boolean {
  return text.trimStart().startsWith(BUDGET_MARKER)
}

export interface ParsedNotice {
  readonly raw: string
  readonly allocated: string
  readonly elapsed: string
  readonly remaining: string
  readonly consumed: string
  readonly consumedPercent: number
  readonly deadline: string
  readonly deadlineIso: string
  readonly phase: string
  readonly guidance: string
  readonly hardStop: boolean
  readonly inheritedFrom?: string
  readonly elapsedMs: number
  readonly remainingMs: number
  readonly overMs: number
}

/** Parse a formatted duration such as "1h 07m 46s", "4m", "45s", "500ms" into milliseconds. */
export function displayToMs(text: string): number {
  const clean = text.trim()
  if (clean === "" || /^0\s*(s|ms)?$/i.test(clean)) return 0
  const token = /(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)\b/gi
  let total = 0
  let matched = false
  for (let match = token.exec(clean); match !== null; match = token.exec(clean)) {
    matched = true
    const value = Number(match[1])
    const unit = match[2]!.toLowerCase()
    const factor = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : unit === "h" ? 3_600_000 : 86_400_000
    total += value * factor
  }
  if (!matched) throw new Error(`not a display duration: ${JSON.stringify(text)}`)
  return Math.round(total)
}

export function parseNotice(text: string): ParsedNotice {
  const lines = text.split(/\r?\n/)
  const field = (label: string): string | undefined => {
    const prefix = `${label}: `
    const line = lines.find((item) => item.startsWith(prefix))
    return line?.slice(prefix.length)
  }
  const require_ = (label: string): string => {
    const value = field(label)
    if (value === undefined) throw new Error(`missing "${label}" in notice:\n${text}`)
    return value
  }
  const allocated = require_("Allocated")
  const elapsed = require_("Elapsed")
  const remaining = require_("Remaining")
  const consumed = require_("Budget consumed")
  const deadline = require_("Deadline")
  const phase = require_("Phase")
  const consumedPercent = Number(consumed.replace("%", ""))
  const iso = /\((\d{4}-\d{2}-\d{2}T[0-9:.]+Z)\)/.exec(deadline)?.[1]
  if (iso === undefined) throw new Error(`deadline has no ISO instant: ${deadline}`)
  const blank = lines.indexOf("")
  const guidance = blank === -1 ? "" : lines.slice(blank + 1).join("\n").trim()
  const inheritedFrom = /^Timer: inherited from parent session (\S+)/m.exec(text)?.[1]
  const overMatch = /over budget by ([^)]+)\)/.exec(remaining)
  return {
    raw: text,
    allocated,
    elapsed,
    remaining,
    consumed,
    consumedPercent,
    deadline,
    deadlineIso: iso,
    phase,
    guidance,
    hardStop: /^Hard stop: ACTIVE/m.test(text),
    inheritedFrom,
    elapsedMs: displayToMs(elapsed),
    remainingMs: displayToMs(remaining.split("(")[0] ?? "0s"),
    overMs: overMatch ? displayToMs(overMatch[1]!) : 0,
  }
}
