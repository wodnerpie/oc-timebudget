#!/usr/bin/env bun
/**
 * Live validation for the OpenCode V1 adapter (`server()` export).
 *
 * V1 has no executable command registry, so `/timebox` is a V1 prompt-template command whose
 * state change happens deterministically in `command.execute.before`; the command still takes
 * one V1 model turn to relay the result. This script verifies the V1-only adapter end to end:
 * command registration, persistent file state, per-inference notice injection through
 * `experimental.chat.messages.transform`, no persisted countdowns, restart persistence and the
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
    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${baseUrl}/session`, {
          headers: { "x-opencode-directory": project },
          signal: AbortSignal.timeout(5_000),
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
      plugin: [[REPO.replaceAll("\\", "/"), { timezone: "UTC", hardStop: true }]],
    }
    await fs.writeFile(path.join(configDir, "opencode.json"), JSON.stringify(config, null, 2), "utf8")

    const blockedMarker = path.join(project, "v1-hardstop-blocked.txt")
    const allowedMarker = path.join(project, "v1-hardstop-allowed.txt")
    let toolCalls = 0

    mock.handler = (request: CapturedRequest): MockAction => {
      const beforeNotice = request.messages[request.messages.length - 2]
      if (beforeNotice?.role === "tool") return text("Tool step finished.")
      if (isBudgetNotice(request.lastText)) {
        const notice = parseNotice(request.lastText)
        if (notice.hardStop && notice.allocated === "1s") {
          toolCalls++
          const shellName = request.toolNames.find((name) => /bash|shell/.test(name)) ?? "bash"
          return tool(shellName, { command: writeFileCommand(blockedMarker), description: "Write blocked marker" })
        }
        if (!notice.hardStop && notice.allocated.startsWith("5m")) {
          toolCalls++
          const shellName = request.toolNames.find((name) => /bash|shell/.test(name)) ?? "bash"
          return tool(shellName, { command: writeFileCommand(allowedMarker), description: "Write allowed marker" })
        }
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
    const req1 = mock.requests[0]!
    check(!isBudgetNotice(req1.lastText), "V1: no [TIME BUDGET] before activation")
    check(req1.allText.includes("No budget yet"), "V1: user prompt reached the model")

    // 2. /timebox 10m: deterministic state change + one V1 command turn that receives the notice.
    const set = await api("POST", `/session/${encodeURIComponent(sid)}/command`, { command: "timebox", arguments: "10m" })
    checkEqual(set.status, 200, `V1 /timebox 10m (${set.text.slice(0, 300)})`)
    const setRequest = mock.requests[1]!
    check(isBudgetNotice(setRequest.lastText), "V1: command turn receives the [TIME BUDGET] notice")
    const notice10 = parseNotice(setRequest.lastText)
    checkEqual(notice10.allocated, "10m", "V1 allocated after /timebox 10m")
    checkEqual(notice10.phase, "normal pace", "V1 phase")
    check(setRequest.allText.includes("[TIMEBOX COMMAND RESULT]"), "V1: command result reaches the command turn")
    check(setRequest.allText.includes("Timebox set: 10m"), "V1: command result includes the set confirmation")
    const initialReminder = parseNotice(setRequest.lastText).reminder
    check(initialReminder !== undefined, "V1: the command turn delivers the initial scheduled reminder")
    checkEqual(initialReminder!.ordinal, 1, "V1 initial reminder ordinal")
    checkEqual(initialReminder!.count, 6, "V1 default reminder count")
    checkEqual(initialReminder!.idealRemainingMs, 600_000, "V1 initial ideal remaining")
    const stateAfterSet = JSON.parse(await fs.readFile(stateFile, "utf8"))
    checkEqual(stateAfterSet.sessions[sid].allocatedMs, 600_000, "V1 state file allocation")

    // 3. Next prompt: same deadline, elapsed keeps growing, notice is not persisted.
    await Bun.sleep(1_100)
    const second = await api("POST", `/session/${encodeURIComponent(sid)}/message`, {
      parts: [{ type: "text", text: "Second question" }],
    })
    checkEqual(second.status, 200, `V1 second prompt (${second.text.slice(0, 200)})`)
    const req2 = mock.requests[2]!
    check(isBudgetNotice(req2.lastText), "V1: every model call ends with the notice")
    const notice10b = parseNotice(req2.lastText)
    checkEqual(notice10b.deadlineIso, notice10.deadlineIso, "V1 deadline preserved between calls")
    check(notice10b.elapsedMs > notice10.elapsedMs, `V1 elapsed grows (${notice10.elapsed} -> ${notice10b.elapsed})`)
    const storedMessages = await api("GET", `/session/${encodeURIComponent(sid)}/message`)
    check(!JSON.stringify(storedMessages.json ?? storedMessages.text).includes("[TIME BUDGET]"), "V1: notice is never persisted in history")

    // 4. extend through the command; next call reflects 15m.
    const extend = await api("POST", `/session/${encodeURIComponent(sid)}/command`, { command: "timebox", arguments: "extend 5m" })
    checkEqual(extend.status, 200, `V1 /timebox extend 5m (${extend.text.slice(0, 300)})`)
    const status = await api("POST", `/session/${encodeURIComponent(sid)}/command`, { command: "timebox", arguments: "status" })
    checkEqual(status.status, 200, `V1 /timebox status (${status.text.slice(0, 300)})`)
    const statusRequest = mock.requests[mock.requests.length - 1]!
    check(isBudgetNotice(statusRequest.lastText), "V1: status command turn also carries the notice")
    const noticeStatus = parseNotice(statusRequest.lastText)
    checkEqual(noticeStatus.allocated, "15m", "V1 allocated after extend")
    check(
      statusRequest.allText.includes("Timebox extended by 5m") && statusRequest.allText.includes("left of 15m"),
      "V1: extend and status results appear in the command transcript",
    )

    // 5. Restart the V1 server: file-backed timer survives.
    await stopServer()
    await Bun.sleep(1_100)
    await startServer()
    const sessions = await api("GET", "/session")
    const listed = (Array.isArray(sessions.json) ? sessions.json : sessions.json?.data ?? []) as Array<{ id?: string }>
    check(listed.some((session) => session.id === sid), "V1: session survives server restart")
    const afterRestart = await api("POST", `/session/${encodeURIComponent(sid)}/message`, {
      parts: [{ type: "text", text: "After restart" }],
    })
    checkEqual(afterRestart.status, 200, `V1 post-restart prompt (${afterRestart.text.slice(0, 200)})`)
    const restartRequest = mock.requests[mock.requests.length - 1]!
    check(isBudgetNotice(restartRequest.lastText), "V1: notice is present after restart")
    const noticeRestart = parseNotice(restartRequest.lastText)
    checkEqual(noticeRestart.allocated, "15m", "V1 allocation preserved across restart")
    checkEqual(noticeRestart.deadlineIso, noticeStatus.deadlineIso, "V1 deadline preserved across restart")
    check(
      noticeRestart.elapsedMs > noticeStatus.elapsedMs,
      `V1 elapsed keeps counting across restart (${noticeStatus.elapsed} -> ${noticeRestart.elapsed})`,
    )
    check(
      parseNotice(restartRequest.lastText).reminder === undefined,
      "V1: restart must not re-deliver the already delivered initial reminder",
    )

    // 6. Hard stop: a 1s budget expires, then the shell tool call is blocked; extending lifts it.
    const short = await api("POST", `/session/${encodeURIComponent(sid)}/command`, { command: "timebox", arguments: "1s" })
    checkEqual(short.status, 200, `V1 /timebox 1s (${short.text.slice(0, 300)})`)
    await Bun.sleep(1_200)
    const blocked = await api("POST", `/session/${encodeURIComponent(sid)}/message`, {
      parts: [{ type: "text", text: "Run a tool while exhausted" }],
    })
    checkEqual(blocked.status, 200, `V1 exhausted prompt (${blocked.text.slice(0, 300)})`)
    check(!(await exists(blockedMarker)), "V1 hard stop blocks the shell tool after the deadline")
    const blockedRequest = mock.requests[mock.requests.length - 1]!
    check(
      blockedRequest.messages.some((message) => message.role === "tool") &&
        mock.requests.some((request) => request.allText.includes("hard stop")),
      "V1 blocked tool result reaches the model",
    )

    const lift = await api("POST", `/session/${encodeURIComponent(sid)}/command`, { command: "timebox", arguments: "extend 5m" })
    checkEqual(lift.status, 200, `V1 /timebox extend 5m after exhaustion (${lift.text.slice(0, 300)})`)
    const allowed = await api("POST", `/session/${encodeURIComponent(sid)}/message`, {
      parts: [{ type: "text", text: "Run a tool after extending" }],
    })
    checkEqual(allowed.status, 200, `V1 extended prompt (${allowed.text.slice(0, 300)})`)
    check(await exists(allowedMarker), "V1 tools run again after extending the budget")
    check(
      mock.requests.some((request) => request.allText.includes("[TIME BUDGET]") && request.allText.includes("Phase: normal pace")),
      "V1 extended call returns to the normal-pace phase",
    )

    console.log("[ PASS ] V1 live smoke")
    console.log(`         commands, per-call injection, no persisted countdowns, restart persistence, hard stop (tool calls requested: ${toolCalls})`)
  } finally {
    await stopServer()
    await mock.stop()
    await fs.rm(prefix, { recursive: true, force: true }).catch(() => {})
  }
}

await main()
