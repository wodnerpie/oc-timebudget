/**
 * Timer persistence and session resolution shared by the V2 and V1 adapters.
 *
 * Storage layout (V2): plugin storage key `budget:v1:<sessionID>` → BudgetRecord JSON.
 * Subagent sessions do not copy the parent's record: resolution walks `parentID` at
 * inference time, so children always see the parent's current deadline (extensions
 * included) without resetting the clock.
 */
import { isBudgetRecord, type BudgetRecord } from "./budget.ts"

export const BUDGET_KEY_PREFIX = "budget:v1:"

export function budgetKey(sessionID: string): string {
  return `${BUDGET_KEY_PREFIX}${sessionID}`
}

export interface BudgetStore {
  get(sessionID: string): Promise<BudgetRecord | undefined>
  set(sessionID: string, record: BudgetRecord): Promise<void>
  remove(sessionID: string): Promise<void>
}

/** Minimal shape of OpenCode V2's plugin storage domain (`ctx.storage`). */
export interface StorageLike {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove(key: string): Promise<void>
}

export function createStorageStore(storage: StorageLike): BudgetStore {
  return {
    async get(sessionID) {
      const value = await storage.get(budgetKey(sessionID))
      return isBudgetRecord(value) ? value : undefined
    },
    async set(sessionID, record) {
      await storage.set(budgetKey(sessionID), record as unknown)
    },
    async remove(sessionID) {
      await storage.remove(budgetKey(sessionID))
    },
  }
}

export interface BudgetResolution {
  readonly record: BudgetRecord
  /** Session that owns the record: `sessionID` itself, or an ancestor when inherited. */
  readonly sourceSessionID: string
  readonly inherited: boolean
}

/**
 * Find the effective budget for a session: its own record, else the nearest ancestor's
 * record when `inherit` is enabled. Cycles and lookup failures end the walk safely.
 */
export async function resolveBudget(
  sessionID: string,
  store: BudgetStore,
  getParent: (sessionID: string) => Promise<string | undefined>,
  inherit = true,
): Promise<BudgetResolution | undefined> {
  const visited = new Set<string>()
  let current: string | undefined = sessionID
  while (current !== undefined && !visited.has(current)) {
    visited.add(current)
    const own = await store.get(current)
    if (own !== undefined) {
      return { record: own, sourceSessionID: current, inherited: current !== sessionID }
    }
    if (!inherit) return undefined
    try {
      const parent = await getParent(current)
      current = typeof parent === "string" && parent !== "" ? parent : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

/** Serialize async operations per key inside this process (prevents lost read-modify-write command updates). */
export function createKeyedQueue(): <T>(key: string, task: () => Promise<T>) => Promise<T> {
  const tails = new Map<string, Promise<void>>()
  return <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const previous = tails.get(key) ?? Promise.resolve()
    const run = previous.then(task, task)
    const tail = run.then(
      () => undefined,
      () => undefined,
    )
    tails.set(key, tail)
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key)
    })
    return run
  }
}
