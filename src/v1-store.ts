/**
 * V1-only durable timer + scheduler storage. OpenCode V1 plugins have no key-value storage,
 * so V1 state lives in a small JSON file shared by every V1 server process on the machine.
 *
 * Default: `$XDG_STATE_HOME/opencode-timebox/v1-state.json` (or `~/.local/state/opencode-timebox/v1-state.json`).
 * Override: `OPENCODE_TIMEBOX_STATE=/absolute/path/state.json`.
 *
 * Every read and write runs under a short-lived exclusive lock file, so concurrent V1
 * instances/processes never observe a half-written file or lose a read-modify-write update.
 * Writes go through a unique temp file and are renamed into place.
 *
 * V1 and V2 timers are deliberately independent stores (V2 lives in OpenCode V2's plugin KV).
 */
import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import type { FileHandle } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { decodeBudgetRecord, type BudgetRecord } from "./budget.ts"
import type { BudgetStore } from "./store.ts"

const STATE_VERSION = 1
const LOCK_RETRY_MS = 15
const LOCK_ACQUIRE_TIMEOUT_MS = 10_000
const LOCK_STALE_MS = 5_000
const RENAME_ATTEMPTS = 12

interface V1State {
  version: typeof STATE_VERSION
  sessions: Record<string, BudgetRecord>
  cancelled: string[]
}

export function defaultV1StateFile(): string {
  const override = process.env.OPENCODE_TIMEBOX_STATE
  if (typeof override === "string" && override.trim() !== "") return path.resolve(override)
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state")
  return path.join(base, "opencode-timebox", "v1-state.json")
}

function emptyState(): V1State {
  return { version: STATE_VERSION, sessions: {}, cancelled: [] }
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function decodeState(raw: string): V1State | undefined {
  try {
    const value = JSON.parse(raw) as unknown
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
    const record = value as Record<string, unknown>
    const sessionsRaw = record.sessions
    if (typeof sessionsRaw !== "object" || sessionsRaw === null || Array.isArray(sessionsRaw)) return undefined
    const state = emptyState()
    for (const [sessionID, entry] of Object.entries(sessionsRaw as Record<string, unknown>)) {
      if (sessionID === "") continue
      // Pass the session id so legacy V2 shared reminder state migrates onto its owner.
      const decoded = decodeBudgetRecord(entry, sessionID)
      if (decoded !== undefined) state.sessions[sessionID] = decoded
    }
    if (Array.isArray(record.cancelled)) {
      state.cancelled = [...new Set(record.cancelled.filter((item): item is string => typeof item === "string" && item !== ""))]
    }
    return state
  } catch {
    return undefined
  }
}

export interface V1FileStoreOptions {
  readonly file?: string
  readonly warn?: (message: string, error?: unknown) => void
}

export function createV1FileStore(options?: V1FileStoreOptions): BudgetStore {
  const file = options?.file ?? defaultV1StateFile()
  const warn = options?.warn ?? (() => {})
  let warnedCorrupt = false

  const readUnlocked = async (): Promise<V1State> => {
    let raw: string
    try {
      raw = await fs.readFile(file, "utf8")
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return emptyState()
      throw error
    }
    const state = decodeState(raw)
    if (state === undefined) {
      if (!warnedCorrupt) {
        warnedCorrupt = true
        warn(`V1 state file ${file} is unreadable or corrupt; starting from an empty state`)
      }
      return emptyState()
    }
    return state
  }

  const writeUnlocked = async (state: V1State): Promise<void> => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
    await fs.writeFile(temp, JSON.stringify(state), "utf8")
    try {
      let renamed = false
      for (let attempt = 0; attempt < RENAME_ATTEMPTS; attempt++) {
        try {
          await fs.rename(temp, file)
          renamed = true
          break
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code
          if (code !== "EPERM" && code !== "EACCES" && code !== "EEXIST" && code !== "EBUSY") throw error
          await sleep(10 + attempt * 5)
        }
      }
      if (!renamed) {
        // Last-resort replacement for filesystems that refuse rename-over-existing while a
        // reader outside this plugin holds the destination open. All plugin reads/writes hold
        // the lock, so no plugin operation can observe this removal window.
        await fs.rm(file, { force: true })
        await fs.rename(temp, file)
      }
    } catch (error) {
      await fs.rm(temp, { force: true }).catch(() => {})
      throw error
    }
  }

  const lockFile = `${file}.lock`
  const withLock = async <T>(task: () => Promise<T>): Promise<T> => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    let handle: FileHandle | undefined
    const started = Date.now()
    while (handle === undefined) {
      try {
        handle = await fs.open(lockFile, "wx")
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code
        // Windows can report EPERM/EACCES instead of EEXIST when "wx" collides with an
        // existing lock file, so treat all three as contention and verify with stat.
        const contention = code === "EEXIST" || code === "EPERM" || code === "EACCES"
        if (!contention) throw error
        if (Date.now() - started >= LOCK_ACQUIRE_TIMEOUT_MS) {
          throw new Error(`V1 timebox state lock timed out after ${LOCK_ACQUIRE_TIMEOUT_MS}ms (${lockFile})`)
        }
        try {
          const info = await fs.stat(lockFile)
          if (Date.now() - info.mtimeMs > LOCK_STALE_MS) await fs.rm(lockFile, { force: true })
        } catch {
          // Lock vanished between open and stat; retry shortly.
        }
        await sleep(LOCK_RETRY_MS)
      }
    }
    try {
      return await task()
    } finally {
      await handle.close().catch(() => {})
      await fs.rm(lockFile, { force: true }).catch(() => {})
    }
  }

  return {
    async get(sessionID) {
      return withLock(async () => (await readUnlocked()).sessions[sessionID])
    },
    async set(sessionID, record) {
      await withLock(async () => {
        const state = await readUnlocked()
        state.sessions[sessionID] = record
        await writeUnlocked(state)
      })
    },
    async remove(sessionID) {
      await withLock(async () => {
        const state = await readUnlocked()
        if (!(sessionID in state.sessions)) return
        delete state.sessions[sessionID]
        await writeUnlocked(state)
      })
    },
    async isCancelled(sessionID) {
      return withLock(async () => (await readUnlocked()).cancelled.includes(sessionID))
    },
    async setCancelled(sessionID, cancelled) {
      await withLock(async () => {
        const state = await readUnlocked()
        const present = state.cancelled.includes(sessionID)
        if (cancelled === present) return
        state.cancelled = cancelled
          ? [...state.cancelled, sessionID]
          : state.cancelled.filter((id) => id !== sessionID)
        await writeUnlocked(state)
      })
    },
  }
}
