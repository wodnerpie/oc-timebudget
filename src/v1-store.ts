/**
 * V1-only durable timer storage. OpenCode V1 plugins have no key-value storage, so V1 state
 * lives in a small JSON file shared by every V1 server process on the machine.
 *
 * Default: `$XDG_STATE_HOME/opencode-timebox/v1-state.json` (or `~/.local/state/opencode-timebox/v1-state.json`).
 * Override: `OPENCODE_TIMEBOX_STATE=/absolute/path/state.json`.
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

interface V1State {
  version: typeof STATE_VERSION
  sessions: Record<string, BudgetRecord>
}

export function defaultV1StateFile(): string {
  const override = process.env.OPENCODE_TIMEBOX_STATE
  if (typeof override === "string" && override.trim() !== "") return path.resolve(override)
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state")
  return path.join(base, "opencode-timebox", "v1-state.json")
}

function emptyState(): V1State {
  return { version: STATE_VERSION, sessions: {} }
}

function decodeState(raw: string): V1State | undefined {
  try {
    const value = JSON.parse(raw) as unknown
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined
    const record = value as Record<string, unknown>
    const sessionsRaw = record.sessions
    if (typeof sessionsRaw !== "object" || sessionsRaw === null || Array.isArray(sessionsRaw)) return undefined
    const state = emptyState()
    for (const [sessionID, entry] of Object.entries(sessionsRaw as Record<string, unknown>)) {
      const record = decodeBudgetRecord(entry)
      if (sessionID !== "" && record !== undefined) state.sessions[sessionID] = record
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

  const read = async (): Promise<V1State> => {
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

  const write = async (state: V1State): Promise<void> => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`
    await fs.writeFile(temp, JSON.stringify(state), "utf8")
    try {
      await fs.rename(temp, file)
    } catch (error) {
      // Windows can refuse to replace an existing file while another process reads it.
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== "EEXIST" && code !== "EPERM") {
        await fs.rm(temp, { force: true }).catch(() => {})
        throw error
      }
      await fs.rm(file, { force: true }).catch(() => {})
      await fs.rename(temp, file)
    }
  }

  const lockFile = `${file}.lock`
  const withLock = async <T>(task: () => Promise<T>): Promise<T> => {
    await fs.mkdir(path.dirname(file), { recursive: true })
    let handle: FileHandle | undefined
    for (let attempt = 0; attempt < 50 && handle === undefined; attempt++) {
      try {
        handle = await fs.open(lockFile, "wx")
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") break
        try {
          const info = await fs.stat(lockFile)
          if (Date.now() - info.mtimeMs > 5_000) await fs.rm(lockFile, { force: true })
        } catch {
          // lock vanished between open and stat; retry immediately
        }
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    try {
      return await task()
    } finally {
      if (handle !== undefined) {
        await handle.close().catch(() => {})
        await fs.rm(lockFile, { force: true }).catch(() => {})
      }
    }
  }

  return {
    async get(sessionID) {
      return (await read()).sessions[sessionID]
    },
    async set(sessionID, record) {
      await withLock(async () => {
        const state = await read()
        state.sessions[sessionID] = record
        await write(state)
      })
    },
    async remove(sessionID) {
      await withLock(async () => {
        const state = await read()
        if (!(sessionID in state.sessions)) return
        delete state.sessions[sessionID]
        await write(state)
      })
    },
  }
}
