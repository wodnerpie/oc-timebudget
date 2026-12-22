/**
 * OpenCode V2 plugin (Promise form).
 *
 * Registrations:
 *  - `session.hook("context")` — the agent-loop model-request hook. Runs before every
 *    inference, including tool-driven continuations and retries after compaction. Appends an
 *    ephemeral [TIME BUDGET] notice to the outgoing messages (never persisted), and decides
 *    whether this inference should deliver the next scheduled reminder.
 *  - `command.transform` — registers `/timebox` with set / extend / status / cancel and
 *    `--reminders N` predictive reminder scheduling.
 *  - `tool.hook("execute.before"/"execute.after")` — measures tool durations and parallel vs
 *    sequential tool phases; in hard-stop mode, rejects tools once 100% is spent.
 *  - `event.subscribe` — measures model inference durations and execution boundaries, and
 *    drops stored timers of deleted sessions.
 *
 * Zero LLM calls are added: every update is computed from the system clock inside existing hooks.
 */
import { Plugin } from "@opencode/plugin"
import { hardStopMessage, renderBudgetNotice, snapshotBudget, tierFor, type BudgetRecord } from "./budget.ts"
import { executeTimeboxCommand, type CommandOutcome } from "./commands.ts"
import { injectBudgetNotice, type MessageLike } from "./inject.ts"
import { SessionObserver } from "./observe.ts"
import { normalizeOptions } from "./options.ts"
import { applyPendingObservations, planReminder, type ReminderDelivery } from "./scheduler.ts"
import { createKeyedQueue, createStorageStore, resolveBudget, type StorageLike } from "./store.ts"

export const PLUGIN_ID = "oc-timebudget"

interface SessionRuntime {
  readonly observer: SessionObserver
  ownerSessionID?: string
}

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
          suppressedWarnings > 0
            ? ` (${suppressedWarnings} similar warning${suppressedWarnings === 1 ? "" : "s"} suppressed)`
            : ""
        suppressedWarnings = 0
        const detail = error === undefined ? "" : `: ${errorText(error)}`
        console.warn(`[oc-timebudget] ${message}${detail}${suffix}`)
      }

      const options = normalizeOptions(ctx.options, (message) => warn(`options: ${message}`))
      const store = createStorageStore(ctx.storage as unknown as StorageLike)
      const enqueue = createKeyedQueue()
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

      // Session ancestry lookup for subagent inheritance. A failure here only means "no parent".
      const getParent = async (sessionID: string): Promise<string | undefined> => {
        const session = (await ctx.session.get({ sessionID: sessionID as never })) as { parentID?: unknown } | undefined
        const parent = session?.parentID
        return typeof parent === "string" && parent !== "" ? parent : undefined
      }

      const resolveFor = (sessionID: string) => resolveBudget(sessionID, store, getParent, options.inheritToSubagents)

      // ---- Per-inference guidance + predictive reminder delivery ---------------------------
      await ctx.session.hook("context", async (event) => {
        const sessionID = String(event.sessionID)
        const now = Date.now()
        let resolution: Awaited<ReturnType<typeof resolveFor>>
        try {
          resolution = await resolveFor(sessionID)
        } catch (error) {
          warn("could not read time budget state", error)
          return
        }
        if (resolution === undefined) return
        const owner = resolution.sourceSessionID
        try {
          const runtime = runtimeFor(sessionID, owner)
          // Record the start-to-start interval from the previous inference in this execution,
          // then take everything observed since then (model steps, tool calls, tool phases).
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
            // A concurrent /timebox cancel can remove the timer between resolve and planning.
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
          injectBudgetNotice(event.messages as unknown as MessageLike[], text)
        } catch (error) {
          warn("could not update time budget notice", error)
        }
      })

      // ---- Tool timing observation (+ optional hard stop) -----------------------------------
      await ctx.tool.hook("execute.before", async (event) => {
        const sessionID = String(event.sessionID)
        const now = Date.now()
        if (options.hardStop) {
          let resolution: Awaited<ReturnType<typeof resolveFor>>
          try {
            resolution = await resolveFor(sessionID)
          } catch (error) {
            warn("could not read time budget state for hard stop", error)
            resolution = undefined
          }
          if (resolution !== undefined) {
            const snapshot = snapshotBudget(resolution.record, now)
            if (tierFor(snapshot, options.thresholds) === "exhausted") {
              throw new Error(hardStopMessage(String(event.tool), snapshot))
            }
          }
        }
        const runtime = runtimes.get(sessionID)
        if (runtime !== undefined) runtime.observer.onToolStart(String(event.id), now)
      })

      await ctx.tool.hook("execute.after", async (event) => {
        const runtime = runtimes.get(String(event.sessionID))
        if (runtime !== undefined) runtime.observer.onToolEnd(String(event.id), Date.now())
      })

      // ---- /timebox command -----------------------------------------------------------------
      await ctx.command.transform((editor) => {
        editor.add({
          name: "timebox",
          description: "set, extend, inspect or cancel this session's time budget (e.g. /timebox 30m --reminders 6)",
          execute: async (input) => {
            const sessionID = String(input.sessionID)
            const outcome: CommandOutcome = await enqueue(sessionID, () =>
              executeTimeboxCommand(String(input.prompt?.text ?? ""), {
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

      // ---- Observation events + timer cleanup ------------------------------------------------
      const controller = new AbortController()
      try {
        void (async () => {
          try {
            for await (const raw of ctx.event.subscribe({
              types: [
                "session.deleted",
                "session.execution.succeeded",
                "session.execution.failed",
                "session.execution.interrupted",
                "session.step.started",
                "session.step.streamed",
                "session.step.ended",
                "session.step.failed",
              ],
              signal: controller.signal,
            })) {
              try {
                const event = raw as {
                  type: string
                  created?: number
                  data?: { sessionID?: unknown; assistantMessageID?: unknown; started?: unknown }
                }
                const data = event.data ?? {}
                const sessionID = typeof data.sessionID === "string" ? data.sessionID : ""
                const created = typeof event.created === "number" ? event.created : Date.now()
                if (event.type === "session.deleted") {
                  if (sessionID !== "") {
                    runtimes.delete(sessionID)
                    await store.remove(sessionID)
                  }
                  continue
                }
                const runtime = sessionID === "" ? undefined : runtimes.get(sessionID)
                if (runtime === undefined) continue
                if (
                  event.type === "session.execution.succeeded" ||
                  event.type === "session.execution.failed" ||
                  event.type === "session.execution.interrupted"
                ) {
                  runtime.observer.onExecutionEnd()
                  continue
                }
                const messageID = typeof data.assistantMessageID === "string" ? data.assistantMessageID : undefined
                if (messageID === undefined) continue
                if (event.type === "session.step.started") {
                  const started =
                    typeof data.started === "number" && Number.isFinite(data.started) ? data.started : created
                  runtime.observer.onStepStarted(messageID, started)
                } else if (
                  event.type === "session.step.streamed" ||
                  event.type === "session.step.ended" ||
                  event.type === "session.step.failed"
                ) {
                  runtime.observer.onStepFinished(messageID, created)
                }
              } catch (error) {
                warn("could not process a session event", error)
              }
            }
          } catch (error) {
            if (!controller.signal.aborted) warn("session event subscription stopped", error)
          }
        })()
      } catch (error) {
        warn("could not subscribe to session events", error)
      }

      return () => controller.abort()
    },
  })
}
