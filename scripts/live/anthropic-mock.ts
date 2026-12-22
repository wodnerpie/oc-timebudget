/**
 * Minimal Anthropic Messages API mock for validating prompt-cache breakpoint placement.
 * It records every `/v1/messages` request body and streams a single text reply.
 */

export interface AnthropicContentBlock {
  readonly type: string
  readonly text?: string
  readonly cache_control?: { readonly type?: string; readonly ttl?: string }
  readonly [key: string]: unknown
}

export interface AnthropicMessage {
  readonly role: string
  readonly content: string | ReadonlyArray<AnthropicContentBlock>
}

export interface AnthropicBody {
  readonly model?: string
  readonly system?: ReadonlyArray<AnthropicContentBlock> | string
  readonly messages?: ReadonlyArray<AnthropicMessage>
  readonly tools?: ReadonlyArray<{ readonly name?: string; readonly cache_control?: unknown; readonly [key: string]: unknown }>
  readonly stream?: boolean
  readonly [key: string]: unknown
}

export interface CapturedAnthropicRequest {
  readonly index: number
  readonly at: number
  readonly headers: Readonly<Record<string, string>>
  readonly body: AnthropicBody
  readonly messages: ReadonlyArray<AnthropicMessage>
  readonly last: AnthropicMessage | undefined
  readonly lastText: string
}

export function anthropicMessageText(message: AnthropicMessage | undefined): string {
  if (message === undefined) return ""
  if (typeof message.content === "string") return message.content
  return message.content
    .map((block) => (block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .join("")
}

export class AnthropicMock {
  readonly requests: CapturedAnthropicRequest[] = []
  replyText = "Hello from mock Anthropic."
  private server: ReturnType<typeof Bun.serve> | undefined

  get url(): string {
    const port = this.server?.port
    if (port === undefined) throw new Error("anthropic mock is not started")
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

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (request.method !== "POST" || !url.pathname.endsWith("/messages")) {
      return new Response("not found", { status: 404 })
    }
    const body = (await request.json()) as AnthropicBody
    const headers: Record<string, string> = {}
    request.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value
    })
    const messages = Array.isArray(body.messages) ? body.messages : []
    const last = messages[messages.length - 1]
    const captured: CapturedAnthropicRequest = {
      index: this.requests.length + 1,
      at: Date.now(),
      headers,
      body,
      messages,
      last,
      lastText: anthropicMessageText(last),
    }
    this.requests.push(captured)

    const events: Array<[string, unknown]> = [
      [
        "message_start",
        {
          type: "message_start",
          message: {
            id: `msg_mock_${captured.index}`,
            type: "message",
            role: "assistant",
            model: body.model ?? "claude-test-1",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 1 },
          },
        },
      ],
      ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
      ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: this.replyText } }],
      ["content_block_stop", { type: "content_block_stop", index: 0 }],
      [
        "message_delta",
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
      ],
      ["message_stop", { type: "message_stop" }],
    ]
    const payload = events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("")
    return new Response(payload, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } })
  }
}
