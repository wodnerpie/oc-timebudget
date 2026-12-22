#!/usr/bin/env bun
/**
 * Live validation for the OpenCode V1 adapter (`server()` export).
 *
 * V1 has no executable command registry, so `/timebox` is a V1 prompt-template command whose
 * state change happens deterministically in `command.execute.before`; the command still takes
 * one V1 model turn to relay the result. This script verifies the V1-only adapter end to end:
 * command registration, persistent v3 file state, due-reminder-only notice injection through
 * `experimental.chat.messages.transform` (observations still collected on silent inferences),
 * no persisted countdowns, restart persistence, the optional final expiration notice and the
 * optional hard stop through `tool.execute.before`.
 *
 * Usage:
 *   bun run scripts/validate-v1-live.ts --bin "C:/path/to/v1/opencode.exe"
 */
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { freePort } from "./live/harness.ts"
import { MockProvider, type CapturedRequest, type MockAction } from "./live/mock-provider.ts"
import { isBudgetNotice, parseNotice } from "./live/notice.ts"

const REPO = path.resolve(import.meta.dir, "..")

function parseBin(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--bin") return argv[i + 1]
    if (arg.startsWith("--bin=")) return arg.slice("--bin=".length)
  }
  return process.env.OPENCODE_V1_BIN
}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function checkEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.stat(file)
    return true
  } catch {
    return false
  }
}

const text = (value: string): MockAction => ({ type: "text", text: value })
const tool = (name: string, args: Record<string, unknown>): MockAction => ({ type: "tool", name, args })

function writeFileCommand(file: string, content = "ran"): string {
  const target = file.replaceAll("\\", "/")
  return `node -e "require('fs').writeFileSync('${target}', '${content}')"`
}

async function main(): Promise<void> {
  const bin = parseBin(Bun.argv.slice(2))
  if (bin === undefined || bin === "") {
    console.error("Usage: bun run scripts/validate-v1-live.ts --bin <opencode v1 executable>")
    process.exit(2)
  }
  check(await exists(bin), `V1 binary not found at ${bin}`)

  const prefix = path.join(os.tmpdir(), "oc-timebudget-v1-live", `v1-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`)
  const home = path.join(prefix, "home")
  const project = path.join(prefix, "project")
  const configDir = path.join(home, ".config", "opencode")
  const stateFile = path.join(prefix, "timebox-v1-state.json")
  const mock = new MockProvider()
  let proc: ReturnType<typeof Bun.spawn> | undefined
  let logs = ""

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    OPENCODE_TIMEBOX_STATE: stateFile,
  }

  async function stopServer(): Promise<void> {
    const current = proc
    proc = undefined
    if (current === undefined) return
    try {
      current.kill()
    } catch {}
    const exited = await Promise.race([current.exited.then(() => true), Bun.sleep(5_000).then(() => false)])
    if (!exited) {
      try {
        current.kill("SIGKILL")
      } catch {}
      await Promise.race([current.exited, Bun.sleep(2_000)])
    }
  }

  let baseUrl = ""
  async function startServer(): Promise<void> {
    await stopServer()
    const port = await freePort()
    baseUrl = `http://127.0.0.1:${port}`
    logs = ""
    const decoder = new TextDecoder()
    const child = Bun.spawn([bin!, "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: project,
      env,
      stdout: "pipe",
      stderr: "pipe",
    }) as unknown as ReturnType<typeof Bun.spawn> & { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array> }
    proc = child
    const pump = async (stream: ReadableStream<Uint8Array>) => {
      try {
        for await (const chunk of stream) logs += decoder.decode(chunk, { stream: true })
      } catch {}
    }
    void pump(child.stdout)
    void pump(child.stderr)
    // The first request bootstraps the instance (V1 installs its plugin dependency into the
    // isolated config dir), which can take well over 5s on a cold cache. Allow one request to
    // wait long enough instead of aborting and restarting its bootstrap every few seconds.
    const deadline = Date.now() + 45_000
    while (Date.now() < deadline) {
      try {
        const remaining = Math.max(5_000, deadline - Date.now())
        const response = await fetch(`${baseUrl}/session`, {
          headers: { "x-opencode-directory": project },
          signal: AbortSignal.timeout(remaining),
        })
        if (response.status === 200) return
      } catch {}
      if (child.exitCode !== null) throw new Error(`V1 server exited early (${child.exitCode})\n${logs.slice(-3000)}`)
      await Bun.sleep(100)
    }
    throw new Error(`V1 server not ready\n${logs.slice(-3000)}`)
  }

  async function api(method: string, route: string, body?: unknown): Promise<{ status: number; text: string; json: any }> {
    const headers: Record<string, string> = { "x-opencode-directory": project }
    if (body !== undefined) headers["content-type"] = "application/json"
    const response = await fetch(`${baseUrl}${route}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    })
    const raw = await response.text()
    let json: any
    try {
      json = JSON.parse(raw)
    } catch {}
    return { status: response.status, text: raw, json }
  }

  async function readState(): Promise<any> {
    return JSON.parse(await fs.readFile(stateFile, "utf8"))
  }

  try {
    await fs.rm(prefix, { recursive: true, force: true })
    await fs.mkdir(configDir, { recursive: true })
    await fs.mkdir(project, { recursive: true })
    await mock.start()

    const config = {
      $schema: "https://opencode.ai/config.json",
      model: "mock/mock-model",
      snapshot: false,
      provider: {
        mock: {
          npm: "@ai-sdk/openai-compatible",
          name: "Mock",
          options: { baseURL: mock.url, apiKey: "test-key" },
          models: {
            "mock-model": { name: "Mock Model", tool_call: true, limit: { context: 64_000, output: 4_096 } },
          },
        },
      },
      permission: { bash: "allow", edit: "allow", webfetch: "allow" },
      plugin: [[REPO.replaceAll("\\", "/"), { timezone: "UTC", hardStop: true, expirationNotice: true }]],
    }
    await fs.writeFile(path.join(configDir, "opencode.json"), JSON.stringify(config, null, 2), "utf8")

    const blockedMarker = path.join(project, "v1-hardstop-blocked.txt")
    const allowedMarker = path.join(project, "v1-hardstop-allowed.txt")
    let toolCalls = 0
    let blockedSent = false
    let allowedSent = false

    mock.handler = (request: CapturedRequest): MockAction => {
      const shellName = request.toolNames.find((name) => /bash|shell/.test(name)) ?? "bash"
      if (!blockedSent && request.allText.includes("Run a tool while exhausted")) {
        blockedSent = true
        toolCalls++
        return tool(shellName, { command: writeFileCommand(blockedMarker), description: "Write blocked marker" })
      }
      if (!allowedSent && request.allText.includes("Run a tool after extending")) {
        allowedSent = true
        toolCalls++
        return tool(shellName, { command: writeFileCommand(allowedMarker), description: "Write allowed marker" })
      }
      return text("V1 mock reply.")
    }

    console.log(`Validating the OpenCode V1 adapter against ${bin}\n`)
    await startServer()

    const created = await api("POST", "/session", { title: "v1 live smoke" })
    checkEqual(created.status, 200, `create session (${created.text.slice(0, 200)})`)
    const sid: string = created.json?.id
    check(typeof sid === "string" && sid.startsWith("ses_"), `V1 create session returned id ${JSON.stringify(sid)}`)

    // 1. No budget yet: no notice injected.
    const first = await api("POST", `/session/${encodeURIComponent(sid)}/message`, {
      parts: [{ type: "text", text: "No budget yet" }],
    })
    checkEqual(first.status, 200, `first prompt (${first.text.slice(0, 200)})`)
    checkEqual(mock.requests.length, 1, "V1 first prompt makes one model call")
    const req1 = mock.requests[0]!
    check(!isBudgetNotice(req1.lastText), "V1: no [TIME BUDGET] before activation")
    check(req1.allText.includes("No budget yet"), "V1: user prompt reached the model")

    // 2. /timebox 30s --reminders 20: deterministic state change + one V1 command turn that
    // receives the initial scheduled reminder.
    const set = await api("POST", `/session/${encodeURIComponent(sid)}/command`, {
      command: "timebox",
      arguments: "30s --reminders 20",
    })
    checkEqual(set.status, 200, `V1 /timebox 30s --reminders 20 (${set.text.slice(0, 300)})`)
    checkEqual(mock.requests.length, 2, "V1 /timebox command adds exactly one model turn")
    const setRequest = mock.requests[1]!
    check(isBudgetNotice(setRequest.lastText), "V1: command turn receives the initial [TIME BUDGET] notice")
    const notice30 = parseNotice(setRequest.lastText)
    checkEqual(notice30.allocated, "30s", "V1 allocated after /timebox 30s --reminders 20")
    checkEqual(notice30.phase, "normal pace", "V1 phase")
    check(setRequest.allText.includes("[TIMEBOX COMMAND RESULT]"), "V1: command result reaches the command turn")
    check(setRequest.allText.includes("Timebox set: 30s"), "V1: command result includes the set confirmation")
    const initialReminder = notice30.reminder
    check(initialReminder !== undefined, "V1: the command turn delivers the initial scheduled reminder")
    checkEqual(initialReminder!.ordinal, 1, "V1 initial reminder ordinal")
    checkEqual(initialReminder!.count, 20, "V1 reminder count")
    checkEqual(initialReminder!.idealRemainingMs, 30_000, "V1 initial ideal remaining")
    const stateAfterSet = await readState()
    const recSet = stateAfterSet.sessions[sid]
    check(recSet !== undefined, "V1 state file has the session record")
    checkEqual(recSet.v, 3, "V1 state record version")
    checkEqual(recSet.allocatedMs, 30_000, "V1 state file allocation")
    checkEqual(recSet.reminderCount, 20, "V1 state file reminder count")
    check(recSet.schedules?.[sid] !== undefined, "V1 state file stores a schedule per session")
    checkEqual(JSON.stringify(recSet.schedules[sid].delivered), "[0]", "V1 initial reminder persisted in schedule")

    // 3. After one 1.5s milestone interval, the next prompt is due a reminder and injects the
    // full notice again; elapsed grows, deadline is preserved and the notice is never persisted.
    await Bun.sleep(1_700)
    const second = await api("POST", `/session/${encodeURIComponent(sid)}/message`, {
      parts: [{ type: "text", text: "Second question" }],
    })
    checkEqual(second.status, 200, `V1 second prompt (${second.text.slice(0, 200)})`)
    const req2 = mock.requests[mock.requests.length - 1]!
    check(isBudgetNotice(req2.lastText), "V1: the due reminder after 1.7s injects the notice")
    const notice30b = parseNotice(req2.lastText)
    checkEqual(notice30b.allocated, "30s", "V1 allocated on second prompt")
    checkEqual(notice30b.deadlineIso, notice30.deadlineIso, "V1 deadline preserved between calls")
    check(notice30b.elapsedMs > notice30.elapsedMs, `V1 elapsed grows (${notice30.elapsed} -> ${notice30b.elapsed})`)
    check(notice30b.reminder !== undefined, "V1: second notice reports a scheduled reminder")
    check(notice30b.reminder!.ordinal > 1, "V1: second notice is a later reminder, not the initial one again")
    const storedMessages = await api("GET", `/session/${encodeURIComponent(sid)}/message`)
    check(
      !JSON.stringify(storedMessages.json ?? storedMessages.text).includes("[TIME BUDGET]"),
      "V1: notice is never persisted in history",
    )

    // 4. Restart the V1 server: file-backed timer, deadline, reminder progress and observations
    // survive. Waiting well past another milestone makes the post-restart prompt due a reminder,
    // proving the initial reminder is not re-delivered.
    await stopServer()
    await Bun.sleep(2_000)
    await startServer()
    const sessions = await api("GET", "/session")
    const listed = (Array.isArray(sessions.json) ? sessions.json : sessions.json?.data ?? []) as Array<{ id?: string }>
    check(listed.some((session) => session.id === sid), "V1: session survives server restart")
    const afterRestart = await api("POST", `/session/${encodeURIComponent(sid)}/message`, {
      parts: [{ type: "text", text: "After restart" }],
    })
    checkEqual(afterRestart.status, 200, `V1 post-restart prompt (${afterRestart.text.slice(0, 200)})`)
    const restartRequest = mock.requests[mock.requests.length - 1]!
    check(isBudgetNotice(restartRequest.lastText), "V1: a reminder due after restart injects the notice")
    const noticeRestart = parseNotice(restartRequest.lastText)
    checkEqual(noticeRestart.allocated, "30s", "V1 allocation preserved across restart")
    checkEqual(noticeRestart.deadlineIso, notice30.deadlineIso, "V1 deadline preserved across restart")
    check(
      noticeRestart.elapsedMs > notice30b.elapsedMs,
      `V1 elapsed keeps counting across restart (${notice30b.elapsed} -> ${noticeRestart.elapsed})`,
    )
    check(noticeRestart.reminder !== undefined, "V1: post-restart notice is a scheduled reminder")
    check(
      noticeRestart.reminder!.ordinal > notice30b.reminder!.ordinal,
      `V1 restart progresses reminders without re-delivering (${notice30b.reminder!.ordinal} -> ${noticeRestart.reminder!.ordinal})`,
    )
    const stateAfterRestart = await readState()
    const recRestart = stateAfterRestart.sessions[sid]
    checkEqual(recRestart.deadlineAt, recSet.deadlineAt, "V1 deadline persisted on disk across restart")
    check(recRestart.schedules[sid].delivered.includes(0), "V1 initial milestone stays delivered after restart")

    // 5. extend through the command. No reminder is due after the extension (the cadence grew
    // from 1.5s to 16.5s), so the command turn is silent; verify the new allocation/deadline and
    // preserved progress through the v3 state file.
    const extend = await api("POST", `/session/${encodeURIComponent(sid)}/command`, {
      command: "timebox",
      arguments: "extend 5m",
    })
    checkEqual(extend.status, 200, `V1 /timebox extend 5m (${extend.text.slice(0, 300)})`)
    const extendRequest = mock.requests[mock.requests.length - 1]!
    check(extendRequest.allText.includes("[TIMEBOX COMMAND RESULT]"), "V1: extend command result reaches the model")
    check(extendRequest.allText.includes("Timebox extended by 5m"), "V1: extend confirmation reaches the model")
    check(!isBudgetNotice(extendRequest.lastText), "V1: extend command turn injects no countdown (no reminder due)")
    const stateAfterExtend = await readState()
    const recExtend = stateAfterExtend.sessions[sid]
    checkEqual(recExtend.v, 3, "V1 state version after extend")
    checkEqual(recExtend.allocatedMs, 30_000 + 5 * 60_000, "V1 allocation after extend")
    checkEqual(recExtend.deadlineAt, recRestart.deadlineAt + 5 * 60_000, "V1 deadline moved by exactly +5m")
    checkEqual(recExtend.reminderCount, 20, "V1 reminder count preserved by extend")
    checkEqual(
      JSON.stringify(recExtend.schedules[sid].delivered),
      JSON.stringify(recRestart.schedules[sid].delivered),
      "V1 per-session reminder progress preserved by extend",
    )
    checkEqual(recExtend.schedules[sid].next, recRestart.schedules[sid].next, "V1 next milestone preserved by extend")

    const status = await api("POST", `/session/${encodeURIComponent(sid)}/command`, {
      command: "timebox",
      arguments: "status",
    })
    checkEqual(status.status, 200, `V1 /timebox status (${status.text.slice(0, 300)})`)
    const statusRequest = mock.requests[mock.requests.length - 1]!
    check(statusRequest.allText.includes("of 5m 30s"), "V1: status reflects the extended allocation")
    check(!isBudgetNotice(statusRequest.lastText), "V1: status command turn injects no countdown (no reminder due)")

    // 6. Hard stop: a 1s budget with 1 reminder. Its command turn delivers the initial reminder
    // while still inside the budget; the exhausted prompt gets the optional final expiration
    // notice (outside the reminder count) with Hard stop ACTIVE, and the shell tool is blocked.
    const short = await api("POST", `/session/${encodeURIComponent(sid)}/command`, {
      command: "timebox",
      arguments: "1s --reminders 1",
    })
    checkEqual(short.status, 200, `V1 /timebox 1s --reminders 1 (${short.text.slice(0, 300)})`)
    const shortRequest = mock.requests[mock.requests.length - 1]!
    check(isBudgetNotice(shortRequest.lastText), "V1: /timebox 1s command turn delivers its initial reminder")
    const shortNotice = parseNotice(shortRequest.lastText)
    checkEqual(shortNotice.allocated, "1s", "V1 allocated on 1s command turn")
    check(!shortNotice.hardStop, "V1: the immediate initial reminder is still inside the budget")
    checkEqual(shortNotice.reminder?.ordinal, 1, "V1 1s initial reminder ordinal")
    checkEqual(shortNotice.reminder?.count, 1, "V1 1s reminder count")
    const stateAfterShort = await readState()
    checkEqual(stateAfterShort.sessions[sid].allocatedMs, 1_000, "V1 state records the 1s budget")
    checkEqual(stateAfterShort.sessions[sid].reminderCount, 1, "V1 state records 1 reminder")

    await Bun.sleep(1_300)
    const blocked = await api("POST", `/session/${encodeURIComponent(sid)}/message`, {
      parts: [{ type: "text", text: "Run a tool while exhausted" }],
    })
    checkEqual(blocked.status, 200, `V1 exhausted prompt (${blocked.text.slice(0, 300)})`)
    check(!(await exists(blockedMarker)), "V1 hard stop blocks the shell tool after the deadline")
    const blockedInjected = mock.requests.filter(
      (request) => isBudgetNotice(request.lastText) && parseNotice(request.lastText).hardStop,
    )
    checkEqual(blockedInjected.length, 1, "V1: exactly one expired hard-stop notice injected")
    const blockedRequest = blockedInjected[0]!
    const blockedNotice = parseNotice(blockedRequest.lastText)
    checkEqual(blockedNotice.allocated, "1s", "V1 blocked notice allocated")
    checkEqual(blockedNotice.phase, "budget exhausted", "V1 blocked notice phase")
    check(blockedNotice.hardStop, "V1 blocked notice says Hard stop: ACTIVE")
    check(blockedNotice.expiration, "V1: optional final expiration notice delivered outside reminder count")
    check(blockedNotice.reminder === undefined, "V1: expiration notice is not a numbered reminder")
    check(
      blockedRequest.allText.includes("Run a tool while exhausted"),
      "V1: expired hard-stop notice is on the exhausted prompt inference",
    )
    const blockedContinuation = mock.requests.find((request) =>
      request.messages.some((message) => message.role === "tool"),
    )
    check(blockedContinuation !== undefined, "V1: blocked tool result reaches the model")
    check(
      blockedContinuation!.allText.toLowerCase().includes("hard stop"),
      "V1: blocked tool result names the hard stop",
    )
    const stateAfterBlocked = await readState()
    checkEqual(
      stateAfterBlocked.sessions[sid].schedules[sid].expirationDelivered,
      true,
      "V1 expiration delivery flag persisted in schedule",
    )
    checkEqual(stateAfterBlocked.sessions[sid].schedules[sid].next, 1, "V1 reminder schedule complete after 1 reminder")

    // Extending past the overtime lifts the hard stop and preserves the delivered expiration flag;
    // the next prompt and its tool continuation are both silent because nothing is due.
    const lift = await api("POST", `/session/${encodeURIComponent(sid)}/command`, {
      command: "timebox",
      arguments: "extend 5m",
    })
    checkEqual(lift.status, 200, `V1 /timebox extend 5m after exhaustion (${lift.text.slice(0, 300)})`)
    const liftRequest = mock.requests[mock.requests.length - 1]!
    check(liftRequest.allText.includes("Timebox extended by 5m"), "V1: lift confirmation reaches the model")
    check(!isBudgetNotice(liftRequest.lastText), "V1: lift command turn injects no countdown")
    const stateAfterLift = await readState()
    const recLift = stateAfterLift.sessions[sid]
    checkEqual(recLift.allocatedMs, 1_000 + 5 * 60_000, "V1 allocation after extending 1s by 5m")
    checkEqual(recLift.deadlineAt, stateAfterBlocked.sessions[sid].deadlineAt + 5 * 60_000, "V1 lift moves deadline +5m")
    checkEqual(recLift.schedules[sid].expirationDelivered, true, "V1 extend preserves expirationDelivered flag")

    const liftStatus = await api("POST", `/session/${encodeURIComponent(sid)}/command`, {
      command: "timebox",
      arguments: "status",
    })
    checkEqual(liftStatus.status, 200, `V1 /timebox status after extending (${liftStatus.text.slice(0, 300)})`)
    const liftStatusRequest = mock.requests[mock.requests.length - 1]!
    check(liftStatusRequest.allText.includes("left of 5m 01s"), "V1: status shows the extended 5m 01s allocation")
    check(!liftStatusRequest.allText.includes("EXHAUSTED"), "V1: extend returned the budget to normal guidance")
    check(!isBudgetNotice(liftStatusRequest.lastText), "V1: status after extend injects no countdown")

    const callsBeforeAllowed = mock.requests.length
    const allowed = await api("POST", `/session/${encodeURIComponent(sid)}/message`, {
      parts: [{ type: "text", text: "Run a tool after extending" }],
    })
    checkEqual(allowed.status, 200, `V1 extended prompt (${allowed.text.slice(0, 300)})`)
    check(await exists(allowedMarker), "V1 tools run again after extending the budget")
    const allowedRequests = mock.requests.slice(callsBeforeAllowed)
    check(allowedRequests.length >= 2, "V1 allowed tool loop makes the prompt call plus a continuation call")
    const allowedPromptRequest = allowedRequests[0]!
    check(
      allowedPromptRequest.allText.includes("Run a tool after extending"),
      "V1: allowed prompt reached the model",
    )
    check(!isBudgetNotice(allowedPromptRequest.lastText), "V1: allowed prompt injects no countdown (nothing due)")
    check(
      !allowedPromptRequest.allText.includes("[TIME BUDGET]"),
      "V1: silent allowed prompt contains no [TIME BUDGET] text anywhere",
    )
    check(
      allowedRequests.some((request) => request.messages.some((message) => message.role === "tool")),
      "V1: allowed tool result reaches the model",
    )
    checkEqual(toolCalls, 2, "V1 tool calls requested (blocked + allowed)")

    console.log("[ PASS ] V1 live smoke")
    console.log(
      `         commands, due-only injection (silent prompts), v3 state, no persisted countdowns, restart persistence, expiration notice, hard stop/extend (tool calls requested: ${toolCalls})`,
    )
  } finally {
    await stopServer()
    await mock.stop()
    await fs.rm(prefix, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
