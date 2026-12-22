/**
 * Minimal OpenAI Chat Completions mock provider for live OpenCode validation.
 * It records every model request (headers + JSON body) and replies with scripted text or tool calls.
 */

export interface ChatMessage {
  readonly role: string
  readonly content?: unknown
  readonly tool_calls?: ReadonlyArray<{
    readonly id?: string
    readonly type?: string
    readonly function?: { readonly name?: string; readonly arguments?: string }
  }>
  readonly tool_call_id?: string
  readonly name?: string
  readonly [key: string]: unknown
}

export interface ChatBody {
  readonly model?: string
  readonly messages: ChatMessage[]
  readonly tools?: ReadonlyArray<{ readonly type?: string; readonly function?: { readonly name?: string } }>
  readonly stream?: boolean
  readonly [key: string]: unknown
}

export interface CapturedRequest {
  readonly index: number
  readonly at: number
  readonly sessionID: string
  readonly parentSessionID?: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: ChatBody
  readonly messages: ReadonlyArray<ChatMessage>
  readonly last: ChatMessage | undefined
  readonly lastText: string
  readonly allText: string
  readonly toolNames: ReadonlyArray<string>
}

export type MockAction =
  | { readonly type: "text"; readonly text: string; readonly delayMs?: number }
  | {
      readonly type: "tool"
      readonly name: string
      readonly args: Record<string, unknown>
      readonly delayMs?: number
    }
  | {
      readonly type: "tools"
      readonly calls: ReadonlyArray<{ readonly name: string; readonly args: Record<string, unknown> }>
      readonly delayMs?: number
    }

export type MockHandler = (request: CapturedRequest) => MockAction | undefined | Promise<MockAction | undefined>

export function contentText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part
        if (part !== null && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text
        }
        return ""
      })
      .join("")
  }
  if (content === null || content === undefined) return ""
  return JSON.stringify(content)
}

export function messageText(message: ChatMessage | undefined): string {
  if (message === undefined) return ""
  const own = contentText(message.content)
  if (message.role === "assistant" && message.tool_calls !== undefined && message.tool_calls.length > 0) {
    return [own, JSON.stringify(message.tool_calls)].filter(Boolean).join("\n")
  }
  return own
}

export class MockProvider {
  readonly requests: CapturedRequest[] = []
  handler: MockHandler = () => undefined
  private server: ReturnType<typeof Bun.serve> | undefined
  private toolSeq = 0

  get url(): string {
    const port = this.server?.port
    if (port === undefined) throw new Error("mock provider is not started")
    return `http://127.0.0.1:${port}/v1`
  }

  async start(): Promise<void> {
    this.server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 120,
      fetch: (request) => this.handle(request),
    })
  }

  async stop(): Promise<void> {
    await this.server?.stop(true)
    this.server = undefined
  }

  reset(handler: MockHandler): void {
    this.requests.length = 0
    this.handler = handler
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (request.method === "GET" && url.pathname.endsWith("/models")) {
      return Response.json({
        object: "list",
        data: [{ id: "mock-model", object: "model", created: 0, owned_by: "mock" }],
      })
    }
    if (request.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
      return new Response("not found", { status: 404 })
    }
    let body: ChatBody
    try {
      body = (await request.json()) as ChatBody
    } catch {
      return new Response("invalid json", { status: 400 })
    }
    const headers: Record<string, string> = {}
    request.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value
    })
    const messages = Array.isArray(body.messages) ? body.messages : []
    const last = messages[messages.length - 1]
    const toolNames = (body.tools ?? []).flatMap((tool) =>
      tool.function?.name === undefined ? [] : [tool.function.name],
    )
    const captured: CapturedRequest = {
      index: this.requests.length + 1,
      at: Date.now(),
      sessionID: headers["x-opencode-session-id"] ?? "",
      parentSessionID: headers["x-opencode-parent-session-id"],
      headers,
      body,
      messages,
      last,
      lastText: messageText(last),
      allText: messages.map((message) => messageText(message)).join("\n"),
      toolNames,
    }
    this.requests.push(captured)

    let action: MockAction | undefined
    try {
      action = await this.handler(captured)
    } catch (error) {
      console.error("[mock] handler failed:", error)
      action = { type: "text", text: "mock handler error" }
    }
    if (action === undefined) action = { type: "text", text: "Mock response." }
    if (action.delayMs !== undefined && action.delayMs > 0) await Bun.sleep(action.delayMs)

    const id = `chatcmpl_${captured.index}`
    const model = body.model ?? "mock-model"
    const created = Math.floor(Date.now() / 1000)

    const toolCallsOf = (selected: MockAction): Array<{ name: string; args: Record<string, unknown> }> =>
      selected.type === "tool"
        ? [{ name: selected.name, args: selected.args }]
        : selected.type === "tools"
          ? selected.calls.map((call) => ({ name: call.name, args: call.args }))
          : []

    if (body.stream === false) {
      const calls = toolCallsOf(action)
      const message =
        action.type === "tool" || action.type === "tools"
          ? {
              role: "assistant",
              content: null,
              tool_calls: calls.map((call) => ({
                id: this.nextCallID(),
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.args) },
              })),
            }
          : { role: "assistant", content: action.text }
      return Response.json({
        id,
        object: "chat.completion",
        created,
        model,
        choices: [
          { index: 0, message, finish_reason: action.type === "text" ? "stop" : "tool_calls" },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      })
    }

    const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    })
    const encoder = new TextEncoder()
    const send = (controller: ReadableStreamDefaultController<Uint8Array>, value: unknown) => {
      controller.enqueue(encoder.encode(`data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`))
    }
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        try {
          send(controller, chunk({ role: "assistant", content: "" }))
          if (action.type === "tool" || action.type === "tools") {
            const calls = toolCallsOf(action)
            send(
              controller,
              chunk({
                tool_calls: calls.map((call, index) => ({
                  index,
                  id: this.nextCallID(),
                  type: "function",
                  function: { name: call.name, arguments: JSON.stringify(call.args) },
                })),
              }),
            )
            send(controller, chunk({}, "tool_calls"))
          } else {
            send(controller, chunk({ content: action.text }))
            send(controller, chunk({}, "stop"))
          }
          send(controller, {
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          })
          send(controller, "[DONE]")
          controller.close()
        } catch {
          // Client disconnected (server stopping or request aborted); not an error for the mock.
        }
      },
    })
    return new Response(stream, {
      headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" },
    })
  }

  private nextCallID(): string {
    this.toolSeq += 1
    return `call_mock_${this.toolSeq}`
  }
}
