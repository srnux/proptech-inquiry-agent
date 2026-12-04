import { afterEach, describe, expect, it } from "vitest";
import { call, InMemoryHandoffQueue, InMemoryListingRepository, paths, runInquiry, say } from "@proptech/core";
import { knowledgeBase, policies } from "@proptech/core/testing";
import { connectInProcess } from "../src/agent/connect.js";
import { NVIDIA_DEFAULT_MODEL, NvidiaModel, toChatMessages } from "../src/agent/nvidia.js";
import { modelFromEnv } from "../src/agent/select.js";

/** A fetch that records each request body and answers from a queue of [status, body] pairs. */
function fakeFetch(...replies: [number, unknown][]) {
  const sent: { url: string; body: any; headers: Record<string, string> }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    sent.push({ url, body: JSON.parse(init.body as string), headers: init.headers as Record<string, string> });
    const [status, body] = replies.shift() ?? [500, "no reply scripted"];
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status, headers: { "retry-after": "0.001" } });
  }) as unknown as typeof fetch;
  return { fn, sent };
}

const ok = (message: unknown, finish_reason = "stop", usage: unknown = { prompt_tokens: 10, completion_tokens: 2 }) =>
  [200, { choices: [{ message, finish_reason }], usage }] as [number, unknown];

const request = { system: "SYS", tools: [], messages: [{ role: "user" as const, content: "hi" }], maxTokens: 100 };

describe("NvidiaModel adapter", () => {
  it("sends an OpenAI-style request with the system prompt, tools and key", async () => {
    const { fn, sent } = fakeFetch(ok({ content: "Hello" }));
    const model = new NvidiaModel({ fetch: fn, apiKey: "nvapi-test", model: "test/model", baseUrl: "https://example.test/v1/" });
    const res = await model.complete({
      ...request,
      tools: [{ name: "get_listing", description: "Read one listing", inputSchema: { type: "object" } }],
    });

    expect(sent[0]!.url).toBe("https://example.test/v1/chat/completions");
    expect(sent[0]!.headers.authorization).toBe("Bearer nvapi-test");
    expect(sent[0]!.body).toMatchObject({
      model: "test/model",
      max_tokens: 100,
      messages: [{ role: "system", content: "SYS" }, { role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "get_listing", description: "Read one listing", parameters: { type: "object" } } }],
    });
    expect(res).toEqual({
      content: [say("Hello")],
      stop: "end_turn",
      usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
    });
  });

  it("maps tool calls, finish reasons and cached tokens", async () => {
    const toolCall = { id: "c1", type: "function", function: { name: "get_listing", arguments: '{"id":"HH-1001"}' } };
    const { fn } = fakeFetch(
      ok({ content: null, tool_calls: [toolCall] }, "stop", { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 60 } }),
      ok({ content: "cut" }, "length"),
      ok({ content: "" }, "content_filter"),
      ok({ content: null, tool_calls: [{ ...toolCall, function: { name: "get_listing", arguments: "{not json" } }] }, "tool_calls"),
    );
    const model = new NvidiaModel({ fetch: fn, apiKey: "k" });

    const first = await model.complete(request);
    expect(first.content).toEqual([call("get_listing", { id: "HH-1001" }, "c1")]);
    expect(first.stop).toBe("tool_use"); // the calls decide, whatever finish_reason says
    expect(first.usage).toEqual({ inputTokens: 40, outputTokens: 5, cacheReadTokens: 60, cacheWriteTokens: 0 });
    expect((await model.complete(request)).stop).toBe("max_tokens");
    expect((await model.complete(request)).stop).toBe("refusal");
    expect((await model.complete(request)).content).toEqual([call("get_listing", {}, "c1")]);
  });

  it("drops inline reasoning from the reply", async () => {
    const { fn } = fakeFetch(ok({ content: "<think>The rent is 999 EUR?</think>\nHeating is included." }));
    const res = await new NvidiaModel({ fetch: fn, apiKey: "k" }).complete(request);
    expect(res.content).toEqual([say("Heating is included.")]);
  });

  it("retries a rate limit and gives up on a client error", async () => {
    const limited = fakeFetch([429, "slow down"], ok({ content: "done" }));
    const res = await new NvidiaModel({ fetch: limited.fn, apiKey: "k" }).complete(request);
    expect(res.content).toEqual([say("done")]);
    expect(limited.sent).toHaveLength(2);

    const bad = fakeFetch([400, "bad tool schema"]);
    await expect(new NvidiaModel({ fetch: bad.fn, apiKey: "k" }).complete(request)).rejects.toThrow(/400.*bad tool schema/);
    expect(bad.sent).toHaveLength(1);
  });

  it("turns tool results into tool messages placed before the turn's text", () => {
    expect(
      toChatMessages({
        role: "user",
        content: [
          { type: "tool_result", toolUseId: "c1", content: "{}" },
          { type: "tool_result", toolUseId: "c2", content: "not found", isError: true },
          say("Your draft was not sent."),
        ],
      }),
    ).toEqual([
      { role: "tool", tool_call_id: "c1", content: "{}" },
      { role: "tool", tool_call_id: "c2", content: "Error: not found" },
      { role: "user", content: "Your draft was not sent." },
    ]);
    expect(
      toChatMessages({ role: "assistant", content: [{ type: "provider", block: { type: "thinking" } }, say("Checking."), call("get_listing", { id: "X" }, "c1")] }),
    ).toEqual([
      { role: "assistant", content: "Checking.", tool_calls: [{ id: "c1", type: "function", function: { name: "get_listing", arguments: '{"id":"X"}' } }] },
    ]);
  });

  it("runs the agent loop end to end", async () => {
    const mcp = await connectInProcess({
      listings: InMemoryListingRepository.fromFile(paths.listings),
      handoffs: new InMemoryHandoffQueue(),
      knowledge: await knowledgeBase(),
      policies,
    });
    const { fn, sent } = fakeFetch(
      ok({ content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "get_listing", arguments: '{"id":"HH-1001"}' } }] }, "tool_calls"),
      ok({ content: "HH-1001 is a listing we have [HH-1001]." }),
    );
    const result = await runInquiry({ model: new NvidiaModel({ fetch: fn, apiKey: "k" }), mcp }, "Tell me about HH-1001");

    expect(result.trace.map((t) => t.tool)).toEqual(["get_listing"]);
    const second = sent[1]!.body.messages;
    expect(second.at(-2)).toMatchObject({ role: "assistant", tool_calls: [{ id: "c1" }] });
    expect(second.at(-1)).toMatchObject({ role: "tool", tool_call_id: "c1" });
    await mcp.close();
  });
});

describe("MODEL_PROVIDER=nvidia", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
  });

  it("selects the NVIDIA model when a key is set, and names the key when it is not", () => {
    process.env.MODEL_PROVIDER = "nvidia";
    delete process.env.NVIDIA_API_KEY;
    delete process.env.NVIDIA_BASE_URL;
    delete process.env.NVIDIA_MODEL;
    expect(modelFromEnv()).toEqual({ error: expect.stringContaining("NVIDIA_API_KEY") });
    expect(modelFromEnv({ demoFallback: true })).toMatchObject({ label: expect.stringContaining("demo model") });

    process.env.NVIDIA_API_KEY = "nvapi-test";
    const choice = modelFromEnv();
    expect(choice).toMatchObject({ label: `model ${NVIDIA_DEFAULT_MODEL} via nvidia` });
  });
});
