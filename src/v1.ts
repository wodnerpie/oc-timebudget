/**
 * OpenCode V1 compatibility adapter (`server()` export on the default plugin object).
 *
 * V1 has no executable command registry and no plugin KV storage, so this adapter maps the
 * same core behavior onto V1's native hooks:
 *  - `experimental.chat.messages.transform` appends the ephemeral [TIME BUDGET] notice to the
 *    outgoing model messages before every agent-loop request (and compaction); nothing is saved.
 *  - `command.execute.before` intercepts the configured `/timebox` command, applies it
 *    deterministically to the file store, and replaces the outgoing parts with the result for
 *    the model to relay (V1 commands always take one model turn; V2 does not).
 *  - `tool.execute.before` enforces the optional hard stop once the budget is exhausted.
 *  - `config` registers the `/timebox` prompt-template command.
 *  - Subagents inherit their parent's deadline by walking `parentID` through the V1 client.
 */
import {
  hardStopMessage,
  renderBudgetNotice,
  snapshotBudget,
  tierFor,
  type BudgetRecord,
} from "./budget.ts"
import { executeTimeboxCommand } from "./commands.ts"
import { normalizeOptions } from "./options.ts"
import { resolveBudget } from "./store.ts"
import { createV1FileStore } from "./v1-store.ts"

interface V1SessionInfo {
  parentID?: unknown
}

interface V1Client {
  session?: {
    get?: (input: { path: { id: string } }) => Promise<unknown>
  }
}

export interface V1PluginInput {
  readonly client?: V1Client
  readonly directory?: string
  readonly [key: string]: unknown
}

interface V1Config {
  command?: Record<string, { template: string; description?: string }>
}

interface V1Message {
  info?: {
    id?: string
    sessionID?: string
    role?: string
    [key: string]: unknown
  }
  parts?: unknown[]
  [key: string]: unknown
}

export interface V1Hooks {
  config?: (config: V1Config) => Promise<void>
  "command.execute.before"?: (
    input: { command: string; sessionID: string; arguments: string },
    output: { parts: unknown[] },
  ) => Promise<void>
  "experimental.chat.messages.transform"?: (input: object, output: { messages: V1Message[] }) => Promise<void>
  "tool.execute.before"?: (
    input: { tool: string; sessionID: string; callID?: string },
    output: { args: unknown },
  ) => Promise<void>
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function extractParent(response: unknown): string | undefined {
  if (typeof response !== "object" || response === null) return undefined
  const record = response as Record<string, unknown>
  const data =
    typeof record.data === "object" && record.data !== null ? (record.data as Record<string, unknown>) : record
  const parent = data.parentID
  return typeof parent === "string" && parent !== "" ? parent : undefined
}

function sessionIdOf(messages: ReadonlyArray<V1Message>): string | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const info = messages[index]?.info
    if (info !== undefined && typeof info.sessionID === "string" && info.sessionID !== "") return info.sessionID
  }
  return undefined
}

export function createV1Server(input: V1PluginInput, rawOptions?: unknown): V1Hooks {
  let lastWarnAt = 0
  let suppressed = 0
  const warn = (message: string, error?: unknown) => {
    const now = Date.now()
    if (now - lastWarnAt < 10_000) {
      suppressed++
      return
    }
    lastWarnAt = now
    const suffix = suppressed > 0 ? ` (${suppressed} similar warning${suppressed === 1 ? "" : "s"} suppressed)` : ""
    suppressed = 0
    const detail = error === undefined ? "" : `: ${errorText(error)}`
    console.warn(`[oc-timebudget] ${message}${detail}${suffix}`)
  }

  const options = normalizeOptions(rawOptions, (message) => warn(`options: ${message}`))
  const store = createV1FileStore({ warn })
  const parentCache = new Map<string, { value: string | undefined; at: number }>()

  const getParent = async (sessionID: string): Promise<string | undefined> => {
    const now = Date.now()
    const cached = parentCache.get(sessionID)
    if (cached !== undefined && now - cached.at < 3_000) return cached.value
    const session = input?.client?.session
    const get = session?.get
    if (typeof get !== "function") return undefined
    try {
      const response = await get.call(session, { path: { id: sessionID } })
      const value = extractParent(response)
      parentCache.set(sessionID, { value, at: now })
      if (parentCache.size > 512) {
        const oldest = parentCache.keys().next()
        if (!oldest.done) parentCache.delete(oldest.value)
      }
      return value
    } catch {
      return undefined
    }
  }

  const resolveFor = (sessionID: string) =>
    resolveBudget(sessionID, store, getParent, options.inheritToSubagents)

  let messageCounter = 0

  const hooks: V1Hooks = {
    // Register `/timebox` once; an existing user command with that name wins.
    config: async (config) => {
      try {
        config.command ??= {}
        if (config.command.timebox === undefined) {
          config.command.timebox = {
            description: "set, extend, inspect or cancel this session's time budget",
            template: "$ARGUMENTS",
          }
        }
      } catch (error) {
        warn("failed to register the V1 /timebox command", error)
      }
    },

    // V1 commands are prompt templates, so `/timebox ...` always reaches one model turn.
    // The timer change itself is deterministic and happens here before that call.
    "command.execute.before": async (cmd, output) => {
      if (cmd?.command !== "timebox") return
      const args = String(cmd.arguments ?? "")
      const outcome = await executeTimeboxCommand(args, {
        sessionID: String(cmd.sessionID),
        now: Date.now(),
        store,
        options,
        getParent,
      })
      const commandLine = args.trim() === "" ? "/timebox" : `/timebox ${args.trim()}`
      const text = [
        "[TIMEBOX COMMAND RESULT]",
        `The user ran ${commandLine}. The host plugin already applied it; the result is:`,
        outcome.description,
        "",
        "Reply to the user with this result in one short sentence. Do not call tools or do any other work.",
      ].join("\n")
      output.parts.length = 0
      output.parts.push({ type: "text", text })
    },

    // Runs immediately before every V1 model call of the agent loop (and compaction).
    "experimental.chat.messages.transform": async (_input, output) => {
      try {
        if (output === null || typeof output !== "object" || !Array.isArray(output.messages)) return
        const sessionID = sessionIdOf(output.messages)
        if (sessionID === undefined) return
        const resolution = await resolveFor(sessionID)
        if (resolution === undefined) return
        const snapshot = snapshotBudget(resolution.record, Date.now())
        const text = renderBudgetNotice({
          snapshot,
          thresholds: options.thresholds,
          hardStop: options.hardStop,
          timezone: options.timezone,
          inheritedFrom: resolution.inherited ? resolution.sourceSessionID : undefined,
        })
        messageCounter = (messageCounter + 1) % 1_000_000
        output.messages.push({
          info: {
            id: `msg_timebox_${Date.now().toString(36)}_${messageCounter}`,
            sessionID,
            role: "user",
            time: { created: Date.now() },
          },
          parts: [{ type: "text", text, synthetic: true }],
        })
      } catch (error) {
        warn("failed to inject the V1 time budget notice", error)
      }
    },
  }

  if (options.hardStop) {
    hooks["tool.execute.before"] = async (tool) => {
      let resolution: { record: BudgetRecord; sourceSessionID: string; inherited: boolean } | undefined
      try {
        resolution = await resolveFor(String(tool.sessionID))
      } catch (error) {
        warn("failed to read V1 time budget state for hard stop", error)
        return
      }
      if (resolution === undefined) return
      const snapshot = snapshotBudget(resolution.record, Date.now())
      if (tierFor(snapshot, options.thresholds) !== "exhausted") return
      throw new Error(hardStopMessage(String(tool.tool), snapshot))
    }
  }

  return hooks
}
