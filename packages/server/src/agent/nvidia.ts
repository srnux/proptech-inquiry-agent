import type { Block, Message, ModelClient, ModelRequest, ModelResponse } from "@proptech/core";

/**
 * DECISIONS.md 40: NVIDIA's hosted models (build.nvidia.com) through their OpenAI-compatible Chat Completions API.
 * The same adapter reaches a self-hosted NIM container when NVIDIA_BASE_URL points at it.
 */
export const NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1";
export const NVIDIA_DEFAULT_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b";

export interface NvidiaOptions {
  model?: string;
  apiKey?: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Retries after a 429 or 5xx. The free tier allows about 40 requests a minute, so an eval run meets 429s. */
  retries?: number;
}

/** What is missing before the model can be called, or undefined. A self-hosted NIM needs no key. */
export const missingNvidiaCredentials = (): string | undefined =>
  process.env.NVIDIA_API_KEY || process.env.NVIDIA_BASE_URL
    ? undefined
    : "Set NVIDIA_API_KEY (from build.nvidia.com): MODEL_PROVIDER=nvidia needs it.";

// The wire types: only the fields this adapter sends or reads.
type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };
type ChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: ToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };
interface ChatResponse {
  choices: { message: { content?: string | null; tool_calls?: ToolCall[] | null }; finish_reason: string | null }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } | null };
}

/**
 * One of our messages as Chat Completions messages. Tool results become `tool` messages, one per call, and come
 * before any text in the same turn, as the API expects them right after the assistant's tool calls. Provider
 * blocks (Claude's thinking) mean nothing to another provider and are dropped.
 */
export function toChatMessages(m: Message): ChatMessage[] {
  if (typeof m.content === "string") return [{ role: m.role, content: m.content }];
  const text = m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
  if (m.role === "assistant") {
    const calls = m.content.flatMap((b): ToolCall[] =>
      b.type === "tool_use" ? [{ id: b.id, type: "function", function: { name: b.name, arguments: JSON.stringify(b.input) } }] : [],
    );
    return [{ role: "assistant", content: text || null, ...(calls.length && { tool_calls: calls }) }];
  }
  const results = m.content.flatMap((b): ChatMessage[] =>
    b.type === "tool_result"
      ? [{ role: "tool", tool_call_id: b.toolUseId, content: b.isError ? `Error: ${b.content}` : b.content }]
      : [],
  );
  return text ? [...results, { role: "user", content: text }] : results;
}

/** Reasoning models on the catalog may put their reasoning inline; it is not part of the reply the guards check. */
const stripThinking = (s: string) => s.replace(/^\s*<think>[\s\S]*?<\/think>\s*/, "");

/** Arguments arrive as a JSON string. Unparseable ones become {}, so the tool's own validation reports the error to the model. */
const parseArgs = (raw: string): Record<string, unknown> => {
  try {
    const v: unknown = JSON.parse(raw || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

const stops: Record<string, ModelResponse["stop"]> = {
  stop: "end_turn",
  tool_calls: "tool_use",
  length: "max_tokens",
  content_filter: "refusal",
};

export class NvidiaModel implements ModelClient {
  readonly id: string;
  readonly provider = "nvidia";
  private readonly apiKey: string | undefined;
  private readonly baseUrl: string;
  private readonly fetch: typeof fetch;
  private readonly retries: number;

  constructor(opts: NvidiaOptions = {}) {
    this.id = opts.model ?? process.env.NVIDIA_MODEL ?? NVIDIA_DEFAULT_MODEL;
    this.apiKey = opts.apiKey ?? process.env.NVIDIA_API_KEY;
    this.baseUrl = (opts.baseUrl ?? process.env.NVIDIA_BASE_URL ?? NVIDIA_BASE_URL).replace(/\/+$/, "");
    this.fetch = opts.fetch ?? fetch;
    this.retries = opts.retries ?? 3;
  }

  async complete(req: ModelRequest): Promise<ModelResponse> {
    const body = {
      model: this.id,
      max_tokens: req.maxTokens,
      messages: [{ role: "system", content: req.system }, ...req.messages.flatMap(toChatMessages)],
      ...(req.tools.length && {
        tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } })),
      }),
    };
    const res = await this.post(body, req.signal);
    const choice = res.choices[0];
    if (!choice) throw new Error(`NVIDIA API: no choices in the response from ${this.id}`);

    const content: Block[] = [];
    const text = stripThinking(choice.message.content ?? "");
    if (text.trim()) content.push({ type: "text", text });
    for (const c of choice.message.tool_calls ?? []) {
      content.push({ type: "tool_use", id: c.id, name: c.function.name, input: parseArgs(c.function.arguments) });
    }
    const prompt = res.usage?.prompt_tokens ?? 0;
    const cached = res.usage?.prompt_tokens_details?.cached_tokens ?? 0;
    return {
      content,
      // Some servers report "stop" alongside tool calls; the calls decide.
      stop: content.some((b) => b.type === "tool_use") ? "tool_use" : (stops[choice.finish_reason ?? ""] ?? "other"),
      // prompt_tokens includes cached tokens; Usage counts them apart, as the Anthropic adapter does.
      usage: { inputTokens: prompt - cached, outputTokens: res.usage?.completion_tokens ?? 0, cacheReadTokens: cached, cacheWriteTokens: 0 },
    };
  }

  private async post(body: unknown, signal?: AbortSignal): Promise<ChatResponse> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(this.apiKey && { authorization: `Bearer ${this.apiKey}` }) },
        body: JSON.stringify(body),
        signal,
      });
      if (res.ok) return (await res.json()) as ChatResponse;
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt >= this.retries) {
        throw new Error(`NVIDIA API ${res.status} for ${this.id}: ${(await res.text()).slice(0, 500)}`);
      }
      const after = Number(res.headers.get("retry-after"));
      await sleep(Number.isFinite(after) && after > 0 ? after * 1000 : 2 ** attempt * 1000, signal);
    }
  }
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), reject(signal.reason)), { once: true });
  });
