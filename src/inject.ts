/**
 * Ephemeral injection into the outgoing V2 model context.
 *
 * The notice is appended as the LAST message of the request, so every persisted token before
 * it stays a stable prefix for provider prompt caches. Nothing here touches stored history:
 * the hook only edits the outgoing copy for this one model call.
 *
 * OpenCode's automatic cache policy (`@opencode/ai` cache-policy) otherwise places its
 * conversation-tail breakpoint on the last message — which would be our volatile notice, so
 * the conversation prefix would never be cached. To keep the cache point on the conversation,
 * the last persisted message receives the same ephemeral cache hint the automatic policy
 * would have placed there. The volatile notice after it is then the only uncached suffix.
 * Formats that ignore inline hints (implicit prefix caches) are unaffected by the field.
 */

export interface ContentPartLike {
  readonly type: string
  readonly text?: string
  readonly cache?: unknown
  readonly [key: string]: unknown
}

export interface MessageLike {
  readonly role: string
  readonly content: ReadonlyArray<ContentPartLike>
  readonly [key: string]: unknown
}

export const CACHE_ANCHOR_HINT = { type: "ephemeral" } as const

/**
 * Move the automatic conversation-tail cache point back onto the last persisted message.
 * Mirrors `markMessageAt` from `@opencode/ai/cache-policy`: last text part, else last cacheable part.
 * Returns true when a hint was added. Never mutates existing message or part objects.
 */
export function anchorConversationCache(messages: MessageLike[]): boolean {
  const last = messages[messages.length - 1]
  if (last === undefined || !Array.isArray(last.content) || last.content.length === 0) return false
  if (last.content.some((part) => part !== null && typeof part === "object" && part.cache !== undefined)) {
    // Someone (e.g. a user cache policy) already anchored this message; do not double-mark.
    return false
  }
  let index = -1
  for (let i = last.content.length - 1; i >= 0; i--) {
    if (last.content[i]?.type === "text") {
      index = i
      break
    }
  }
  if (index === -1) {
    for (let i = last.content.length - 1; i >= 0; i--) {
      const type = last.content[i]?.type
      if (type !== "compaction" && type !== "effort") {
        index = i
        break
      }
    }
  }
  if (index === -1) return false
  const part = last.content[index]!
  const content = last.content.slice()
  content[index] = { ...part, cache: CACHE_ANCHOR_HINT }
  messages[messages.length - 1] = { ...last, content }
  return true
}

/**
 * Append the [TIME BUDGET] notice as an ephemeral trailing user message.
 * Consecutive user turns after tool results are accepted or merged by every OpenCode
 * lowerer (Anthropic merges consecutive user turns, Bedrock merges them, Gemini starts a
 * fresh user turn after function responses); nothing persisted changes.
 */
export function injectBudgetNotice(messages: MessageLike[], text: string): void {
  anchorConversationCache(messages)
  messages.push({ role: "user", content: [{ type: "text", text }] })
}
