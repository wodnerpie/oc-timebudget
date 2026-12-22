/**
 * Isolated OpenCode server + mock provider per scenario, driven through the public V2 HTTP API.
 * Each environment gets private XDG config/data/cache/state directories and project folder,
 * so the user's real OpenCode installation and sessions are never touched.
 */
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { AnthropicMock } from "./anthropic-mock.ts"
import { MockProvider, type CapturedRequest } from "./mock-provider.ts"
import { isBudgetNotice, parseNotice, type ParsedNotice } from "./notice.ts"

export type ScenarioProtocol = "openai-compatible" | "anthropic"

export type ScenarioPluginSource =
  | "config"
  | "discovered"
  | { readonly install: string }
  | { readonly packageSpec: string }

export interface ScenarioEnvOptions {
  readonly name: string
  readonly bin: string
  readonly pluginPath: string
  readonly pluginOptions?: Record<string, unknown>
  /** Wire protocol of the mock provider. Defaults to OpenAI Chat Completions. */
  readonly protocol?: ScenarioProtocol
  /**
   * How the plugin is loaded: configured local directory (default), auto-discovered under
   * `<config>/plugins/`, or installed globally with `opencode plugin add <spec>`.
   */
  readonly pluginSource?: ScenarioPluginSource
  /** Keep the temporary directory (logs, DB) after cleanup for inspection. */
  readonly keep?: boolean
}

export interface ApiResponse {
  readonly status: number
  readonly text: string
  readonly json: any
}

interface SpawnedProcess {
  readonly pid: number
  readonly exited: Promise<number>
  readonly exitCode: number | null
  kill(signal?: number | NodeJS.Signals): void
}

const sleep = (ms: number) => Bun.sleep(ms)

function pickTempDirName(name: string): string {
  const safe = name.replace(/[^a-zA-Z0-9_-]/g, "_")
  return path.join(os.tmpdir(), "oc-timebudget-live", `${safe}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`)
}

export class ScenarioEnv {
  readonly name: string
  readonly bin: string
  readonly pluginPath: string
  readonly pluginOptions: Record<string, unknown> | undefined
  readonly protocol: ScenarioProtocol
  readonly pluginSource: ScenarioPluginSource
  readonly keep: boolean
  readonly rootDir: string
  readonly homeDir: string
  readonly projectDir: string
  readonly configDir: string
  readonly mock = new MockProvider()
  readonly anthropicMock = new AnthropicMock()
  logs = ""

  private proc: SpawnedProcess | undefined
  private baseUrl = ""
  private authHeader = ""

  constructor(options: ScenarioEnvOptions) {
    this.name = options.name
    this.bin = options.bin
    this.pluginPath = options.pluginPath
    this.pluginOptions = options.pluginOptions
    this.protocol = options.protocol ?? "openai-compatible"
    this.pluginSource = options.pluginSource ?? "config"
    this.keep = options.keep === true
    this.rootDir = pickTempDirName(options.name)
    this.homeDir = path.join(this.rootDir, "home")
    this.projectDir = path.join(this.rootDir, "project")
    this.configDir = path.join(this.homeDir, ".config", "opencode")
  }

  async setup(): Promise<void> {
    await fs.rm(this.rootDir, { recursive: true, force: true })
    await fs.mkdir(this.configDir, { recursive: true })
    await fs.mkdir(this.projectDir, { recursive: true })

    const anthropic = this.protocol === "anthropic"
    if (anthropic) {
      await this.anthropicMock.start()
    } else {
      await this.mock.start()
    }

    const configPath = path.join(this.configDir, "opencode.json")
    let installedPlugins: unknown[] | undefined

    if (this.pluginSource === "discovered") {
      // Copy the package into the auto-discovered global plugins directory (no config entry).
      const target = path.join(this.configDir, "plugins", "oc-timebudget")
      await fs.mkdir(target, { recursive: true })
      await fs.copyFile(path.join(this.pluginPath, "package.json"), path.join(target, "package.json"))
      await fs.copyFile(path.join(this.pluginPath, "index.ts"), path.join(target, "index.ts"))
      await fs.cp(path.join(this.pluginPath, "src"), path.join(target, "src"), { recursive: true })
    } else if (typeof this.pluginSource === "object" && "install" in this.pluginSource) {
      // Real global install through OpenCode's own plugin manager.
      const install = Bun.spawn([this.bin, "plugin", "add", this.pluginSource.install], {
        cwd: this.projectDir,
        env: this.env(),
        stdout: "pipe",
        stderr: "pipe",
      })
      const [stdout, stderr, code] = await Promise.all([
        new Response(install.stdout).text(),
        new Response(install.stderr).text(),
        install.exited,
      ])
      if (code !== 0) {
        throw new Error(`opencode plugin add ${this.pluginSource.install} failed (${code})\n${stdout}\n${stderr}`)
      }
      try {
        const existing = JSON.parse(await fs.readFile(configPath, "utf8")) as Record<string, unknown>
        if (Array.isArray(existing.plugins)) installedPlugins = existing.plugins
      } catch {
        // No config written by plugin add; keep going with our generated one.
      }
    }

    const pluginEntry: Record<string, unknown> = {
      package:
        typeof this.pluginSource === "object" && "packageSpec" in this.pluginSource
          ? this.pluginSource.packageSpec
          : this.pluginPath.replaceAll("\\", "/"),
      ...(this.pluginOptions === undefined ? {} : { options: this.pluginOptions }),
    }
    const plugins =
      installedPlugins ??
      (this.pluginSource === "discovered" ? [] : [pluginEntry])
    const config = {
      $schema: "https://opencode.ai/config.json",
      model: anthropic ? "mock-anthropic/claude-test-1" : "mock/mock-model",
      update: "disable",
      share: "disabled",
      snapshots: false,
      providers: anthropic
        ? {
            "mock-anthropic": {
              name: "Mock Anthropic",
              package: "@opencode/ai/providers/anthropic",
              settings: { baseURL: this.anthropicMock.url, apiKey: "test-key" },
              models: {
                "claude-test-1": {
                  name: "Claude Test 1",
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  limit: { context: 200_000, output: 8_192 },
                  cost: { input: 0, output: 0 },
                },
              },
            },
          }
        : {
            mock: {
              name: "Mock",
              package: "@opencode/ai/providers/openai-compatible",
              settings: { baseURL: this.mock.url, apiKey: "test-key" },
              models: {
                "mock-model": {
                  name: "Mock Model",
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  limit: { context: 64_000, output: 4_096 },
                  cost: { input: 0, output: 0 },
                },
              },
            },
          },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
      plugins,
    }
    await fs.writeFile(configPath, JSON.stringify(config, null, 2), "utf8")
  }

  private env(): Record<string, string> {
    const base = process.env as Record<string, string>
    return {
      ...base,
      XDG_CONFIG_HOME: path.join(this.homeDir, ".config"),
      XDG_DATA_HOME: path.join(this.homeDir, ".local", "share"),
      XDG_CACHE_HOME: path.join(this.homeDir, ".cache"),
      XDG_STATE_HOME: path.join(this.homeDir, ".local", "state"),
    }
  }

  async start(): Promise<void> {
    if (this.proc !== undefined) await this.stop()
    const port = await freePort()
    this.baseUrl = `http://127.0.0.1:${port}`
    this.authHeader = ""
    this.logs = ""
    const decoder = new TextDecoder()
    const proc = Bun.spawn([this.bin, "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: this.projectDir,
      env: this.env(),
      stdout: "pipe",
      stderr: "pipe",
    }) as unknown as SpawnedProcess & { stdout: ReadableStream<Uint8Array>; stderr: ReadableStream<Uint8Array> }
    this.proc = proc
    const pump = async (stream: ReadableStream<Uint8Array>) => {
      try {
        for await (const chunk of stream) this.logs += decoder.decode(chunk, { stream: true })
      } catch {
        // Stream closes when the process exits.
      }
    }
    void pump(proc.stdout)
    void pump(proc.stderr)

    const deadline = Date.now() + 30_000
    while (Date.now() < deadline) {
      const match = /server password (\S+)/.exec(this.logs)
      if (match !== null) {
        this.authHeader = `Basic ${Buffer.from(`opencode:${match[1]}`).toString("base64")}`
        try {
          const response = await fetch(`${this.baseUrl}/api/session`, {
            headers: { authorization: this.authHeader, "x-opencode-directory": this.projectDir },
          })
          if (response.status === 200) return
        } catch {
          // Not listening yet.
        }
      }
      if (proc.exitCode !== null) {
        throw new Error(`opencode server exited early with code ${proc.exitCode}\n${this.tailLogs()}`)
      }
      await sleep(80)
    }
    throw new Error(`opencode server did not become ready in 30s\n${this.tailLogs()}`)
  }

  async stop(): Promise<void> {
    const proc = this.proc
    if (proc === undefined) return
    this.proc = undefined
    try {
      proc.kill()
    } catch {
      // Already gone.
    }
    const exited = await Promise.race([proc.exited.then(() => true), sleep(5_000).then(() => false)])
    if (!exited) {
      try {
        proc.kill("SIGKILL")
      } catch {
        // Already gone.
      }
      await Promise.race([proc.exited, sleep(2_000)])
    }
  }

  async restart(): Promise<void> {
    await this.stop()
    await this.start()
  }

  async cleanup(): Promise<void> {
    await this.stop()
    await this.mock.stop()
    await this.anthropicMock.stop()
    if (!this.keep) await fs.rm(this.rootDir, { recursive: true, force: true }).catch(() => {})
  }

  tailLogs(lines = 40): string {
    return this.logs.split(/\r?\n/).slice(-lines).join("\n")
  }

  // ---- HTTP API ---------------------------------------------------------------------------

  async request(method: string, route: string, body?: unknown): Promise<ApiResponse> {
    const headers: Record<string, string> = {
      authorization: this.authHeader,
      "x-opencode-directory": this.projectDir,
    }
    if (body !== undefined) headers["content-type"] = "application/json"
    const response = await fetch(`${this.baseUrl}${route}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await response.text()
    let json: any
    if (text !== "") {
      try {
        json = JSON.parse(text)
      } catch {
        json = undefined
      }
    }
    return { status: response.status, text, json }
  }

  async createSession(title = "live validation"): Promise<string> {
    const response = await this.request("POST", "/api/session", {
      title,
      location: { directory: this.projectDir },
    })
    if (response.status !== 200 || typeof response.json?.data?.id !== "string") {
      throw new Error(`create session failed (${response.status}): ${response.text}`)
    }
    return response.json.data.id as string
  }

  async sessionInfo(sessionID: string): Promise<any> {
    const response = await this.request("GET", `/api/session/${encodeURIComponent(sessionID)}`)
    if (response.status !== 200) throw new Error(`session get failed (${response.status}): ${response.text}`)
    return response.json?.data ?? response.json
  }

  async listSessions(): Promise<any[]> {
    const response = await this.request("GET", "/api/session")
    if (response.status !== 200) throw new Error(`session list failed (${response.status}): ${response.text}`)
    return response.json?.data ?? []
  }

  /** Invoke the `/timebox` command with `text` as its argument string (what the TUI/Desktop send). */
  async timebox(sessionID: string, text: string): Promise<ApiResponse> {
    return this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/command`, {
      name: "timebox",
      text,
      delivery: "steer",
    })
  }

  async prompt(sessionID: string, text: string): Promise<void> {
    const response = await this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
      text,
      delivery: "steer",
    })
    if (response.status !== 200) throw new Error(`prompt failed (${response.status}): ${response.text}`)
  }

  async waitIdle(sessionID: string): Promise<void> {
    const response = await this.request("POST", `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, {})
    if (response.status !== 204) throw new Error(`wait failed (${response.status}): ${response.text}`)
  }

  async runPrompt(sessionID: string, text: string): Promise<void> {
    await this.prompt(sessionID, text)
    await this.waitIdle(sessionID)
  }

  async context(sessionID: string): Promise<any[]> {
    const response = await this.request("GET", `/api/session/${encodeURIComponent(sessionID)}/context`)
    if (response.status !== 200) throw new Error(`context failed (${response.status}): ${response.text}`)
    return response.json?.data ?? []
  }

  async compact(sessionID: string): Promise<ApiResponse> {
    return this.request("POST", `/api/session/${encodeURIComponent(sessionID)}/compact`, { delivery: "steer" })
  }

  // ---- Assertion helpers ---------------------------------------------------------------------

  /** All model requests captured for a session (including auxiliary calls such as compaction). */
  requestsFor(sessionID: string): CapturedRequest[] {
    return this.mock.requests.filter((request) => request.sessionID === sessionID)
  }

  /** Model requests whose last message is our ephemeral [TIME BUDGET] notice (= actual injections). */
  budgetRequests(sessionID?: string): CapturedRequest[] {
    return this.mock.requests.filter(
      (request) => (sessionID === undefined || request.sessionID === sessionID) && isBudgetNotice(request.lastText),
    )
  }

  notices(sessionID?: string): ParsedNotice[] {
    return this.budgetRequests(sessionID).map((request) => parseNotice(request.lastText))
  }

  async waitFor<T>(probe: () => T | undefined | false | Promise<T | undefined | false>, label: string, timeoutMs = 20_000): Promise<T> {
    const deadline = Date.now() + timeoutMs
    let lastError: unknown
    while (Date.now() < deadline) {
      try {
        const value = await probe()
        if (value !== undefined && value !== false) return value
      } catch (error) {
        lastError = error
      }
      await sleep(50)
    }
    const requests = this.mock.requests
      .map((request) => `#${request.index} sid=${request.sessionID} parent=${request.parentSessionID ?? "-"} last=${JSON.stringify(request.lastText.slice(0, 70))}`)
      .join("\n")
    throw new Error(
      `timed out waiting for ${label}${lastError === undefined ? "" : ` (last error: ${lastError instanceof Error ? lastError.message : String(lastError)})`}\nrequests:\n${requests}\nserver logs:\n${this.tailLogs()}`,
    )
  }
}

export async function freePort(): Promise<number> {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") })
  const port = server.port
  await server.stop(true)
  if (port === undefined) throw new Error("could not allocate a free port")
  return port
}
