import { describe, expect, test } from "bun:test"
import { MAX_DURATION_MS, formatDuration, formatPercent, parseDuration } from "../src/duration.ts"

describe("parseDuration", () => {
  test.each([
    ["3h", 3 * 3_600_000],
    ["90m", 90 * 60_000],
    ["45s", 45_000],
    ["500ms", 500],
    ["1d", 86_400_000],
    ["1h 30m", 5_400_000],
    ["1h30m", 5_400_000],
    ["1.5h", 5_400_000],
    [".5h", 1_800_000],
    ["2 hours 15 minutes", 8_100_000],
    ["1 day 2 hours", 93_600_000],
    ["1H 30M", 5_400_000],
    ["  2h   ", 7_200_000],
    ["30", 30 * 60_000],
    ["1.5", 90_000],
    ["250 msecs", 250],
  ])("parses %p", (input, expected) => {
    const result = parseDuration(input)
    expect(result.ok).toBe(true)
    if (result.ok) expect(result.ms).toBe(expected)
  })

  test("rounds fractional milliseconds to the nearest integer", () => {
    const result = parseDuration("1.2345s")
    expect(result).toEqual({ ok: true, ms: 1235 })
  })

  test.each([
    ["", "Enter a duration"],
    ["   ", "Enter a duration"],
    ["0", "greater than zero"],
    ["0s", "greater than zero"],
    ["-5m", "Could not parse"],
    ["abc", "Could not parse"],
    ["3x", "Unknown time unit"],
    ["3 hours banana", "Could not parse"],
    ["1h30", "Could not parse"],
    ["h", "Could not parse"],
  ])("rejects %p", (input, message) => {
    const result = parseDuration(input)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain(message)
  })

  test("explains unknown units", () => {
    const result = parseDuration("5 weeks")
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.error).toContain('Unknown time unit "weeks"')
  })

  test("enforces the default and custom maximums", () => {
    expect(parseDuration("365d")).toEqual({ ok: true, ms: MAX_DURATION_MS })
    const tooLong = parseDuration("366d")
    expect(tooLong.ok).toBe(false)
    if (!tooLong.ok) expect(tooLong.error).toContain("too long")

    const custom = parseDuration("2h", { maxMs: 3_600_000 })
    expect(custom.ok).toBe(false)
    if (!custom.ok) expect(custom.error).toContain("too long")
  })
})

describe("formatDuration", () => {
  test.each([
    [0, "0s"],
    [-100, "0s"],
    [500, "500ms"],
    [999, "999ms"],
    [1_000, "1s"],
    [45_000, "45s"],
    [61_000, "1m 01s"],
    [7 * 60_000 + 5_000, "7m 05s"],
    [3 * 3_600_000, "3h"],
    [3_600_000 + 7 * 60_000 + 46_000, "1h 07m 46s"],
    [3_600_000 + 52 * 60_000 + 14_000, "1h 52m 14s"],
    [86_400_000 + 7_200_000 + 180_000 + 4_000, "1d 02h 03m 04s"],
    [86_400_000, "1d"],
    [86_400_000 + 1_800_000, "1d 00h 30m"],
  ])("formats %p as %p", (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected)
  })
})

describe("formatPercent", () => {
  test.each([
    [0, "0.0%"],
    [-3, "0.0%"],
    [0.04, "0.0%"],
    [62.3518, "62.3%"],
    [99.99, "99.9%"],
    [100, "100.0%"],
    [102.34, "102.3%"],
    [1000, "1000.0%"],
  ])("formats %p as %p", (value, expected) => {
    expect(formatPercent(value)).toBe(expected)
  })
})
