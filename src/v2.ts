/**
 * OpenCode V2 plugin (Promise form).
 *
 * Registrations:
 *  - `session.hook("context")` — the agent-loop model-request hook. Runs before every
 *    inference, including tool-driven continuations and retries after compaction. Appends an
 *    ephemeral [TIME BUDGET] notice to the outgoing messages (never persisted).
 *  - `command.transform` — registers `/timebox` with set / extend / status / cancel.
 *  - `tool.hook("execute.before")` — only in hard-stop mode, blocks tools once 100% is spent.
 *  - `event.subscribe` — drops stored timers of deleted sessions.
 *
 * Zero LLM calls are added: every update is computed from Date.now() inside an existing hook.
 */
import { Plugin } from "@opencode/plugin"
import { hardStopMessage, renderBudgetNotice, snapshotBudget, tierFor } from "./budget.ts"
import { executeTimeboxCommand, type CommandOutcome } from "./commands.ts"
import { injectBudgetNotice, type MessageLike } from "./inject.ts"
import { normalizeOptions } from "./options.ts"
import { createKeyedQueue, createStorageStore, resolveBudget, type StorageLike } from "./store.ts"

export const PLUGIN_ID = "oc-timebudget"

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}

export function createV2Plugin() {
  return Plugin.define({
    id: PLUGIN_ID,
    async setup(ctx) {
      let lastWarnAt = 0
      let suppressedWarnings = 0
      const warn = (message: string, error?: unknown) => {
        const now = Date.now()
        if (now - lastWarnAt < 10_000) {
          suppressedWarnings++
          return
        }
        lastWarnAt = now
        const suffix =
          suppressedWarnings > 0 ? ` (${suppressedWarnings} similar warning${suppressedWarnings === 1 ? "" : "s"} suppressed)` : ""
        suppressedWarnings = 0
        const detail = error === undefined ? "" : `: ${errorText(error)}`
        console.warn(`[oc-timebudget] ${message}${detail}${suffix}`)
      }

      const options = normalizeOptions(ctx.options, (message) => warn(`options: ${message}`))
      const store = createStorageStore(ctx.storage as unknown as StorageLike)
      const enqueue = createKeyedQueue()

      // Session ancestry lookup for subagent inheritance. A failure here only means "no parent".
      const getParent = async (sessionID: string): Promise<string | undefined> => {
        const session = (await ctx.session.get({ sessionID: sessionID as never })) as { parentID?: unknown } | undefined
        const parent = session?.parentID
        return typeof parent === "string" && parent !== "" ? parent : undefined
      }

      const resolveFor = (sessionID: string) => resolveBudget(sessionID, store, getParent, options.inheritToSubagents)

      // ---- Per-inference guidance -------------------------------------------------
      // `context` is the agent loop's native pre-dispatch hook; it runs for the first step,
      // every tool-driven continuation, and retries after compaction.
      await ctx.session.hook("context", async (event) => {
        const sessionID = String(event.sessionID)
        let resolution: Awaited<ReturnType<typeof resolveFor>>
        try {
          resolution = await resolveFor(sessionID)
        } catch (error) {
          warn("could not read time budget state", error)
          return
        }
        if (resolution === undefined) return
        try {
          const snapshot = snapshotBudget(resolution.record, Date.now())
          const text = renderBudgetNotice({
            snapshot,
            thresholds: options.thresholds,
            hardStop: options.hardStop,
            timezone: options.timezone,
            inheritedFrom: resolution.inherited ? resolution.sourceSessionID : undefined,
          })
          injectBudgetNotice(event.messages as unknown as MessageLike[], text)
        } catch (error) {
          warn("could not inject time budget notice", error)
        }
      })

      // ---- Optional hard stop ---------------------------------------------------------
      // Guidance stays non-restrictive by default. When `hardStop` is enabled, tool calls are
      // rejected once the deadline has passed; the rejection text reaches the model as the tool
      // result so it can still deliver a final answer.
      if (options.hardStop) {
        await ctx.tool.hook("execute.before", async (event) => {
          const sessionID = String(event.sessionID)
          let resolution: Awaited<ReturnType<typeof resolveFor>>
          try {
            resolution = await resolveFor(sessionID)
          } catch (error) {
            warn("could not read time budget state for hard stop", error)
            return
          }
          if (resolution === undefined) return
          const snapshot = snapshotBudget(resolution.record, Date.now())
          if (tierFor(snapshot, options.thresholds) !== "exhausted") return
          throw new Error(hardStopMessage(String(event.tool), snapshot))
        })
      }

      // ---- /timebox command -------------------------------------------------------------
      await ctx.command.transform((editor) => {
        editor.add({
          name: "timebox",
          description: "set, extend, inspect or cancel this session's time budget (e.g. /timebox 3h)",
          execute: async (input) => {
            const outcome: CommandOutcome = await enqueue(String(input.sessionID), () =>
              executeTimeboxCommand(String(input.prompt?.text ?? ""), {
                sessionID: String(input.sessionID),
                now: Date.now(),
                store,
                options,
                getParent,
              }),
            )
            // Shown in the session timeline immediately. `resume: false` keeps the notice from
            // waking an idle session (no extra model call); it is delivered with the next turn.
            await ctx.session.synthetic({
              sessionID: input.sessionID,
              text: outcome.modelText,
              description: outcome.description,
              metadata: { source: "timebox", action: outcome.action },
              delivery: input.delivery,
              resume: false,
            })
          },
        })
      })

      // ---- Timer cleanup on session deletion ------------------------------------------------
      const controller = new AbortController()
      try {
        void (async () => {
          try {
            for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: controller.signal })) {
              const sessionID = (event as { data?: { sessionID?: unknown } })?.data?.sessionID
              if (typeof sessionID !== "string" || sessionID === "") continue
              try {
                await store.remove(sessionID)
              } catch (error) {
                warn("could not drop time budget of deleted session", error)
              }
            }
          } catch (error) {
            if (!controller.signal.aborted) warn("session event subscription stopped", error)
          }
        })()
      } catch (error) {
        warn("could not subscribe to session deletion events", error)
      }

      return () => controller.abort()
    },
  })
}
