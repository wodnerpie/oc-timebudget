import { describe, expect, test } from "bun:test"
import { CACHE_ANCHOR_HINT, anchorConversationCache, injectBudgetNotice, type MessageLike } from "../src/inject.ts"

const userText = (text: string): MessageLike => ({ role: "user", content: [{ type: "text", text }] })

describe("injectBudgetNotice", () => {
  test("appends the notice as the last user message without touching existing messages", () => {
    const first = userText("hello")
    const messages: MessageLike[] = [first]
    injectBudgetNotice(messages, "[TIME BUDGET]\nAllocated: 3h")

    expect(messages.length).toBe(2)
    expect(messages[1]!.role).toBe("user")
    expect(messages[1]!.content).toEqual([{ type: "text", text: "[TIME BUDGET]\nAllocated: 3h" }])
    // Original message object is untouched.
    expect(first.content[0]!.cache).toBeUndefined()
    expect(messages[0]!.content[0]!.cache).toEqual(CACHE_ANCHOR_HINT)
  })

  test("anchors the conversation tail before appending the volatile notice", () => {
    const stored: MessageLike = { role: "user", content: [{ type: "text", text: "question" }] }
    const messages: MessageLike[] = [stored]
    injectBudgetNotice(messages, "notice")

    const anchored = messages[0]!
    expect(anchored).not.toBe(stored)
    expect(anchored.content[0]!.cache).toEqual({ type: "ephemeral" })
    // The injected notice itself must not be a cache breakpoint.
    expect(messages[1]!.content[0]!.cache).toBeUndefined()
    // The stored part object is not mutated.
    expect(stored.content[0]!.cache).toBeUndefined()
  })

  test("does not mutate a shared content array or part object", () => {
    const part = { type: "text", text: "shared" }
    const content = [part]
    const stored: MessageLike = { role: "user", content }
    const messages: MessageLike[] = [stored]
    anchorConversationCache(messages)
    expect(content[0]).toBe(part)
    expect(part).toEqual({ type: "text", text: "shared" })
    expect(messages[0]).not.toBe(stored)
    expect(messages[0]!.content).not.toBe(content)
  })

  test("anchors tool-result messages (continuation steps)", () => {
    const toolMessage: MessageLike = {
      role: "tool",
      content: [{ type: "tool-result", id: "call_1", name: "shell", result: { type: "text", value: "ok" } }],
    }
    const messages: MessageLike[] = [userText("go"), toolMessage]
    injectBudgetNotice(messages, "notice")
    expect(messages[1]!.content[0]!.cache).toEqual({ type: "ephemeral" })
    expect(messages.length).toBe(3)
    expect(messages[2]!.role).toBe("user")
  })

  test("prefers the last text part of the last message", () => {
    const last: MessageLike = {
      role: "user",
      content: [
        { type: "media", media: {} },
        { type: "text", text: "first" },
        { type: "media", media: {} },
        { type: "text", text: "second" },
      ],
    }
    const messages: MessageLike[] = [last]
    injectBudgetNotice(messages, "notice")
    const content = messages[0]!.content
    expect(content[3]!.cache).toEqual({ type: "ephemeral" })
    expect(content[1]!.cache).toBeUndefined()
  })

  test("falls back to the last cacheable part when there is no text part", () => {
    const assistant: MessageLike = {
      role: "assistant",
      content: [
        { type: "reasoning", text: "thinking" },
        { type: "tool-call", id: "call_1", name: "shell", input: {} },
      ],
    }
    const messages: MessageLike[] = [assistant]
    injectBudgetNotice(messages, "notice")
    expect(messages[0]!.content[1]!.cache).toEqual({ type: "ephemeral" })
    expect(messages[0]!.content[0]!.cache).toBeUndefined()
  })

  test("keeps an existing cache hint instead of adding a second breakpoint", () => {
    const before: MessageLike = {
      role: "user",
      content: [{ type: "text", text: "cached", cache: { type: "persistent" } }],
    }
    const messages: MessageLike[] = [before]
    expect(anchorConversationCache(messages)).toBe(false)
    injectBudgetNotice(messages, "notice")
    expect(messages[0]).toBe(before)
    expect(messages[0]!.content[0]!.cache).toEqual({ type: "persistent" })
    expect(messages.length).toBe(2)
  })

  test("works with an empty conversation", () => {
    const messages: MessageLike[] = []
    injectBudgetNotice(messages, "notice")
    expect(messages).toEqual([{ role: "user", content: [{ type: "text", text: "notice" }] }])
  })

  test("skips the anchor for an empty last message but still appends the notice", () => {
    const messages: MessageLike[] = [{ role: "user", content: [] }]
    expect(anchorConversationCache(messages)).toBe(false)
    injectBudgetNotice(messages, "notice")
    expect(messages.length).toBe(2)
  })
})
