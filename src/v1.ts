/**
 * OpenCode V1 compatibility adapter (`server()` export on the default plugin object).
 *
 * V1 has no executable command registry and no plugin KV storage, so this adapter maps the
 * same core behavior onto V1's native hooks:
 *  - `experimental.chat.messages.transform` appends the ephemeral [TIME BUDGET] notice to the
 *    outgoing model messages before every request (and compaction), and runs the same
 *    predictive reminder planner as V2. Nothing is saved.
 *  - `command.execute.before` intercepts the configured `/timebox` command, applies it
 *    deterministically to the file store, and replaces the outgoing parts with the result for
 *    the model to relay (V1 commands always take one model turn; V2 does not).
 *  - `tool.execute.before` / `tool.execute.after` measure tool durations and parallel vs
 *    sequential tool phases; `execute.before` also enforces the optional hard stop.
 *  - `event` (`message.updated`) records model inference durations.
 *  - `chat.message` marks a new user turn so idle gaps are not mistaken for inference intervals.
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
import { SessionObserver } from "./observe.ts"
import { normalizeOptions } from "./options.ts"
import { applyPendingObservations, planReminder, type ReminderDelivery } from "./scheduler.ts"
import { createKeyedQueue, resolveBudget } from "./store.ts"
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
  event?: (input: { event?: { type?: string; properties?: unknown } }) => Promise<void>
  "chat.message"?: (input: { sessionID: string; agent?: string; [key: string]: unknown }, output: unknown) => Promise<void>
  "command.execute.before"?: (
    input: { command: string; sessionID: string; arguments: string },
    output: { parts: unknown[] },
  ) => Promise<void>
  "experimental.chat.messages.transform"?: (input: object, output: { messages: V1Message[] }) => Promise<void>
  "tool.execute.before"?: (
    input: { tool: string; sessionID: string; callID?: string },
    output: { args: unknown },
  ) => Promise<void>
  "tool.execute.after"?: (
    input: { tool: string; sessionID: string; callID?: string; args?: unknown },
    output: unknown,
  ) => Promise<void>
}

interface SessionRuntime {
  readonly observer: SessionObserver
  ownerSessionID?: string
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
  const enqueue = createKeyedQueue()
  const parentCache = new Map<string, { value: string | undefined; at: number }>()
  const runtimes = new Map<string, SessionRuntime>()

  const runtimeFor = (sessionID: string, owner: string): SessionRuntime => {
    let runtime = runtimes.get(sessionID)
    if (runtime === undefined) {
      runtime = { observer: new SessionObserver(), ownerSessionID: owner }
      runtimes.set(sessionID, runtime)
    } else {
      runtime.ownerSessionID = owner
    }
    return runtime
  }

  const resetRuntimesOwnedBy = (owner: string, resetOwnerSession = true): void => {
    for (const [sessionID, runtime] of [...runtimes]) {
      if (runtime.ownerSessionID === owner || (resetOwnerSession && sessionID === owner)) runtimes.delete(sessionID)
    }
  }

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

    // A new user message starts a new turn: do not count the idle gap as an inference interval.
    "chat.message": async (msg) => {
      try {
        const runtime = runtimes.get(String(msg?.sessionID ?? ""))
        if (runtime !== undefined) runtime.observer.onExecutionEnd()
      } catch (error) {
        warn("failed to mark the V1 turn boundary", error)
      }
    },

    // V1 commands are prompt templates, so `/timebox ...` always reaches one model turn.
    // The timer change itself is deterministic and happens here before that call.
    "command.execute.before": async (cmd, output) => {
      if (cmd?.command !== "timebox") return
      const args = String(cmd.arguments ?? "")
      const sessionID = String(cmd.sessionID)
      const outcome = await enqueue(sessionID, () =>
        executeTimeboxCommand(args, {
          sessionID,
          now: Date.now(),
          store,
          options,
          getParent,
        }),
      )
      if (outcome.action === "set") {
        resetRuntimesOwnedBy(sessionID)
        runtimeFor(sessionID, sessionID)
      } else if (outcome.action === "extend") {
        runtimeFor(sessionID, sessionID)
      } else if (outcome.action === "cancel") {
        resetRuntimesOwnedBy(sessionID)
      }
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
        const now = Date.now()
        const resolution = await resolveFor(sessionID)
        if (resolution === undefined) return
        const owner = resolution.sourceSessionID
        const runtime = runtimeFor(sessionID, owner)
        runtime.observer.onInference(now)
        const pending = runtime.observer.drain()

        let record: BudgetRecord = resolution.record
        let delivery: ReminderDelivery | undefined
        if (record.reminder.count > 0) {
          const planned = await enqueue(owner, async () => {
            const fresh = await store.get(owner)
            if (fresh === undefined || fresh.reminder.count <= 0) return undefined
            const observed = applyPendingObservations(fresh.reminder, pending)
            const plan = planReminder({
              reminder: observed,
              startedAt: fresh.startedAt,
              allocatedMs: fresh.allocatedMs,
              now,
            })
            const nextRecord: BudgetRecord = { ...fresh, reminder: plan.reminder }
            await store.set(owner, nextRecord)
            return { record: nextRecord, delivery: plan.delivery }
          })
          if (planned === undefined) return
          record = planned.record
          delivery = planned.delivery
        }

        const snapshot = snapshotBudget(record, now)
        const text = renderBudgetNotice({
          snapshot,
          thresholds: options.thresholds,
          hardStop: options.hardStop,
          timezone: options.timezone,
          inheritedFrom: resolution.inherited ? owner : undefined,
          reminder: delivery,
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

    // Tool timing (and the optional hard stop, before the tool is recorded as running).
    "tool.execute.before": async (tool) => {
      const sessionID = String(tool.sessionID)
      const now = Date.now()
      if (options.hardStop) {
        let resolution: Awaited<ReturnType<typeof resolveFor>>
        try {
          resolution = await resolveFor(sessionID)
        } catch (error) {
          warn("failed to read V1 time budget state for hard stop", error)
          resolution = undefined
        }
        if (resolution !== undefined) {
          const snapshot = snapshotBudget(resolution.record, now)
          if (tierFor(snapshot, options.thresholds) === "exhausted") {
            throw new Error(hardStopMessage(String(tool.tool), snapshot))
          }
        }
      }
      const runtime = runtimes.get(sessionID)
      if (runtime !== undefined) runtime.observer.onToolStart(String(tool.callID ?? tool.tool), now)
    },

    "tool.execute.after": async (tool) => {
      const runtime = runtimes.get(String(tool.sessionID))
      if (runtime !== undefined) runtime.observer.onToolEnd(String(tool.callID ?? tool.tool), Date.now())
    },

    // V1 publishes completed assistant messages with created/completed timestamps.
    event: async ({ event }) => {
      try {
        if (event?.type !== "message.updated" || typeof event.properties !== "object" || event.properties === null) {
          return
        }
        const props = event.properties as {
          sessionID?: unknown
          info?: { id?: unknown; role?: unknown; time?: { created?: unknown; completed?: unknown } }
        }
        const info = props.info
        if (info?.role !== "assistant") return
        const created = info.time?.created
        const completed = info.time?.completed
        if (typeof created !== "number" || typeof completed !== "number") return
        const runtime = runtimes.get(String(props.sessionID ?? ""))
        if (runtime === undefined) return
        runtime.observer.recordModelDuration(String(info.id ?? `${props.sessionID}:${completed}`), Math.max(0, completed - created))
      } catch (error) {
        warn("failed to record the V1 model duration", error)
      }
    },
  }

  return hooks
}
