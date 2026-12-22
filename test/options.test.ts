import { describe, expect, test } from "bun:test"
import { DEFAULT_THRESHOLDS, normalizeOptions, normalizeTimezone, type Warner } from "../src/options.ts"

function collector(): { warn: Warner; messages: string[] } {
  const messages: string[] = []
  return { messages, warn: (message) => messages.push(message) }
}

describe("normalizeOptions", () => {
  test("returns safe defaults for missing input", () => {
    expect(normalizeOptions(undefined)).toEqual({
      reminders: 6,
      expirationNotice: false,
      thresholds: { prioritize: 50, verify: 80, finalize: 95 },
      hardStop: false,
      timezone: "local",
      inheritToSubagents: true,
    })
    expect(normalizeOptions(null)).toEqual(normalizeOptions(undefined))
  })

  test("accepts a full valid configuration without warnings", () => {
    const { warn, messages } = collector()
    const options = normalizeOptions(
      {
        reminders: 9,
        expirationNotice: true,
        thresholds: { prioritize: 40, verify: 70, finalize: 90 },
        hardStop: true,
        timezone: "Europe/Paris",
        inheritToSubagents: false,
      },
      warn,
    )
    expect(options).toEqual({
      reminders: 9,
      expirationNotice: true,
      thresholds: { prioritize: 40, verify: 70, finalize: 90 },
      hardStop: true,
      timezone: "Europe/Paris",
      inheritToSubagents: false,
    })
    expect(messages).toEqual([])
  })

  test("accepts 0 reminders (off) and the maximum", () => {
    const { warn, messages } = collector()
    expect(normalizeOptions({ reminders: 0 }, warn).reminders).toBe(0)
    expect(normalizeOptions({ reminders: 100 }, warn).reminders).toBe(100)
    expect(messages).toEqual([])
  })

  test("falls back to the default reminder count for invalid values", () => {
    for (const invalid of [-1, 101, 2.5, "6", Number.NaN, true]) {
      const { warn, messages } = collector()
      expect(normalizeOptions({ reminders: invalid }, warn).reminders).toBe(6)
      expect(messages.length).toBe(1)
    }
  })

  test("accepts thresholds as a tuple and merges partial objects with defaults", () => {
    const { warn, messages } = collector()
    expect(normalizeOptions({ thresholds: [20, 60, 85] }, warn).thresholds).toEqual({
      prioritize: 20,
      verify: 60,
      finalize: 85,
    })
    expect(normalizeOptions({ thresholds: { prioritize: 30 } }, warn).thresholds).toEqual({
      prioritize: 30,
      verify: 80,
      finalize: 95,
    })
    expect(messages).toEqual([])
  })

  test("falls back to default thresholds and warns on invalid values", () => {
    const cases: unknown[] = [
      { thresholds: "fast" },
      { thresholds: { prioritize: 0, verify: 80, finalize: 95 } },
      { thresholds: { prioritize: 50, verify: 100, finalize: 95 } },
      { thresholds: { prioritize: 80, verify: 50, finalize: 95 } },
      { thresholds: [50, 50, 95] },
      { thresholds: [50, 80] },
      { thresholds: [Number.NaN, 80, 95] },
    ]
    for (const raw of cases) {
      const { warn, messages } = collector()
      expect(normalizeOptions(raw, warn).thresholds).toEqual(DEFAULT_THRESHOLDS)
      expect(messages.length).toBe(1)
    }
  })

  test("ignores invalid booleans and warns", () => {
    const { warn, messages } = collector()
    const options = normalizeOptions({ hardStop: "yes", inheritToSubagents: 0, expirationNotice: 1 }, warn)
    expect(options.hardStop).toBe(false)
    expect(options.inheritToSubagents).toBe(true)
    expect(options.expirationNotice).toBe(false)
    expect(messages.length).toBe(3)
  })

  test("accepts expirationNotice true", () => {
    const { warn, messages } = collector()
    expect(normalizeOptions({ expirationNotice: true }, warn).expirationNotice).toBe(true)
    expect(messages).toEqual([])
  })

  test("normalizes timezone aliases and rejects bad zones", () => {
    const { warn, messages } = collector()
    expect(normalizeTimezone("local", warn)).toBe("local")
    expect(normalizeTimezone("SYSTEM", warn)).toBe("local")
    expect(normalizeTimezone("utc", warn)).toBe("UTC")
    expect(normalizeTimezone("GMT", warn)).toBe("UTC")
    expect(normalizeTimezone("America/New_York", warn)).toBe("America/New_York")
    expect(normalizeTimezone("Mars/Olympus", warn)).toBe("local")
    expect(normalizeTimezone(42, warn)).toBe("local")
    expect(messages.length).toBe(2)
  })
})
