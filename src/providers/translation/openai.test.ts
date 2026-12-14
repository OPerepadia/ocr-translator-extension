import { afterEach, describe, expect, it, vi } from "vitest";
import { RemoteTranslationError } from "./types";
import {
  createOpenAiTranslationProvider,
  extractTranslations,
  fetchAvailableModels,
  languageLabel,
  probeLlmEndpoint,
  stripCodeFence,
  stripThinking,
  testLlmConnection,
} from "./openai";

afterEach(() => {
  vi.unstubAllGlobals();
});

interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  credentials?: string;
  body: {
    model?: string;
    reasoning_effort?: unknown;
    chat_template_kwargs?: unknown;
    response_format?: { type?: string };
    messages: Array<{ role: string; content: string }>;
  };
}

function translationReply(texts: string[]): string {
  return JSON.stringify({
    translations: texts.map((text, id) => ({ id, text })),
  });
}

// A fetch stand-in that answers every request with a chat completion whose
// content comes from `reply` (given the JSON-decoded segments the provider
// sent). Records each request so tests can assert on URL, headers, and body.
function llmFetchMock(
  reply: (segments: string[], requestIndex: number) => string,
): {
  fetchImpl: typeof fetch;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];
  const fetchImpl = vi.fn(
    async (
      url: unknown,
      init?: {
        headers?: Record<string, string>;
        credentials?: string;
        body?: unknown;
      },
    ): Promise<unknown> => {
      const body = JSON.parse(String(init?.body)) as RecordedRequest["body"];
      const requestIndex = requests.length;
      requests.push({
        url: String(url),
        headers: init?.headers ?? {},
        credentials: init?.credentials,
        body,
      });
      const input = JSON.parse(body.messages[1].content) as {
        segments: Array<{ id: number; text: string }>;
      };
      const segments = input.segments.map((segment) => segment.text);
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: reply(segments, requestIndex) } }],
          }),
      };
    },
  );
  return { fetchImpl: fetchImpl as unknown as typeof fetch, requests };
}

const llm = {
  baseUrl: "http://localhost:8080/v1",
  apiKey: "test-api-key",
  model: "qwen2.5",
};

describe("extractTranslations", () => {
  it("parses translations by id rather than response order", () => {
    expect(
      extractTranslations(
        '{"translations":[{"id":1,"text":"two"},{"id":0,"text":"one"}]}',
        2,
      ),
    ).toEqual(["one", "two"]);
  });

  it("parses a fenced bare array of id objects", () => {
    expect(
      extractTranslations(
        '```json\n[{"id":0,"text":"one"},{"id":1,"translation":"two"}]\n```',
        2,
      ),
    ).toEqual(["one", "two"]);
  });

  it("accepts ids quoted as strings", () => {
    expect(
      extractTranslations(
        '{"translations":[{"id":"0","text":"one"},{"id":"1","text":"two"}]}',
        2,
      ),
    ).toEqual(["one", "two"]);
  });

  it("rejects positional string arrays", () => {
    expect(extractTranslations('["one", "two"]', 2)).toBeNull();
  });

  it("rejects a non-numeric id", () => {
    expect(
      extractTranslations('{"translations":[{"id":"first","text":"one"}]}', 1),
    ).toBeNull();
  });

  it("rejects missing, duplicate, and out-of-range ids", () => {
    expect(
      extractTranslations('{"translations":[{"id":0,"text":"one"}]}', 2),
    ).toBeNull();
    expect(
      extractTranslations(
        '{"translations":[{"id":0,"text":"one"},{"id":0,"text":"two"}]}',
        2,
      ),
    ).toBeNull();
    expect(
      extractTranslations(
        '{"translations":[{"id":0,"text":"one"},{"id":2,"text":"two"}]}',
        2,
      ),
    ).toBeNull();
  });

  it("rejects a blank translation", () => {
    expect(
      extractTranslations('{"translations":[{"id":0,"text":"  "}]}', 1),
    ).toBeNull();
  });
});

describe("stripCodeFence", () => {
  it("removes a wrapping fence and keeps everything else", () => {
    expect(stripCodeFence("```json\nhello\n```")).toBe("hello");
    expect(stripCodeFence("plain text")).toBe("plain text");
  });
});

describe("stripThinking", () => {
  it("removes <think> and <thinking> blocks", () => {
    expect(stripThinking('<think>\nplan ["x"]\n</think>\n["ok"]')).toBe(
      '["ok"]',
    );
    expect(stripThinking("<thinking>hm</thinking>answer")).toBe("answer");
  });

  it("drops everything before a lone closing tag", () => {
    expect(stripThinking('reasoning here...\n</think>\n["ok"]')).toBe('["ok"]');
  });

  it("leaves replies without think tags alone", () => {
    expect(stripThinking('["ok"]')).toBe('["ok"]');
  });
});

describe("languageLabel", () => {
  it("renders an English name with the code", () => {
    expect(languageLabel("uk")).toBe("Ukrainian (uk)");
    expect(languageLabel("zh-Hans")).toBe("Simplified Chinese (zh-Hans)");
  });
});

describe("createOpenAiTranslationProvider", () => {
  it("fails with a configuration hint when no endpoint is set", async () => {
    const { fetchImpl } = llmFetchMock(() => "[]");
    const provider = createOpenAiTranslationProvider({ fetchImpl });

    const error = await provider
      .translate({ text: "hi", targetLang: "en" })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RemoteTranslationError);
    expect((error as Error).message).toMatch(/endpoint/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["not a url at all", /not a valid absolute URL/],
    ["ftp://localhost:8080/v1", /http:\/\/ or https:\/\//],
    ["http://localhost:8080/v1?key=1", /query string/],
    ["http://localhost:8080/v1#anchor", /query string|fragment/],
  ])("rejects the endpoint URL %j without fetching", async (baseUrl, hint) => {
    const { fetchImpl } = llmFetchMock(() => "[]");
    const provider = createOpenAiTranslationProvider({
      llm: { baseUrl },
      fetchImpl,
    });

    const error = await provider
      .translate({ text: "hi", targetLang: "en" })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RemoteTranslationError);
    expect((error as Error).message).toMatch(hint);
    expect((error as Error).message).toMatch(/settings/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends one chat request with auth, model, and the non-blank lines", async () => {
    const { fetchImpl, requests } = llmFetchMock((segments) =>
      translationReply(segments.map((s) => `T:${s}`)),
    );
    const provider = createOpenAiTranslationProvider({ llm, fetchImpl });

    const result = await provider.translate({
      text: "first\n\nsecond",
      sourceLang: "ja",
      targetLang: "en",
    });

    expect(result.text).toBe("T:first\n\nT:second");
    expect(result.sourceLang).toBe("ja");
    expect(result.targetLang).toBe("en");

    expect(requests).toHaveLength(1);
    const request = requests[0];
    expect(request.url).toBe("http://localhost:8080/v1/chat/completions");
    expect(request.headers.Authorization).toBe("Bearer test-api-key");
    // The user's cookies must never ride along to the endpoint.
    expect(request.credentials).toBe("omit");
    expect(request.body.model).toBe("qwen2.5");
    // Blank lines are reassembled locally, not sent to the model.
    expect(JSON.parse(request.body.messages[1].content)).toEqual({
      segments: [
        { id: 0, text: "first" },
        { id: 1, text: "second" },
      ],
    });
    // The prompt names the languages rather than passing bare codes.
    expect(request.body.messages[0].content).toContain("Japanese (ja)");
    expect(request.body.messages[0].content).toContain("English (en)");
    // Unset means disabled, as older versions saved it.
    expect(request.body.reasoning_effort).toBe("none");
    expect(request.body.chat_template_kwargs).toEqual({
      enable_thinking: false,
    });
    expect(request.body.response_format?.type).toBe("json_schema");
    expect(request.body.messages[0].content).toContain("compact JSON");
  });

  // Rejections are remembered per endpoint, so each test uses its own.
  function rejectingFetchMock(
    rejects: (body: RecordedRequest["body"]) => boolean,
  ): { fetchImpl: typeof fetch; requests: RecordedRequest["body"][] } {
    const requests: RecordedRequest["body"][] = [];
    const fetchImpl = vi.fn(
      async (_url: unknown, init?: { body?: unknown }): Promise<unknown> => {
        const body = JSON.parse(String(init?.body)) as RecordedRequest["body"];
        requests.push(body);
        if (rejects(body)) {
          return {
            ok: false,
            status: 400,
            text: async () =>
              JSON.stringify({ error: { message: "Unsupported request" } }),
          };
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [{ message: { content: translationReply(["T:hi"]) } }],
            }),
        };
      },
    );
    return { fetchImpl: fetchImpl as unknown as typeof fetch, requests };
  }

  it("drops a rejected response format and skips it from then on", async () => {
    const { fetchImpl, requests } = rejectingFetchMock(
      (body) => body.response_format !== undefined,
    );
    const config = {
      llm: { ...llm, baseUrl: "http://localhost:8081/v1" },
      fetchImpl,
    };

    const first = await createOpenAiTranslationProvider(config).translate({
      text: "hi",
      targetLang: "en",
    });
    const second = await createOpenAiTranslationProvider(config).translate({
      text: "hi",
      targetLang: "en",
    });

    expect(first.text).toBe("T:hi");
    expect(second.text).toBe("T:hi");
    expect(requests.map((body) => body.response_format?.type)).toEqual([
      "json_schema",
      undefined,
      undefined,
    ]);
  });

  it("keeps the response format when a 400 has another cause", async () => {
    const { fetchImpl, requests } = rejectingFetchMock(() => true);
    const config = {
      llm: { ...llm, baseUrl: "http://localhost:8082/v1" },
      fetchImpl,
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      const error = await createOpenAiTranslationProvider(config)
        .translate({ text: "hi", targetLang: "en" })
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RemoteTranslationError);
      expect((error as Error).message).toMatch(/HTTP 400: Unsupported request/);
    }

    expect(requests.map((body) => body.response_format?.type)).toEqual([
      "json_schema",
      undefined,
      "json_schema",
      undefined,
    ]);
  });

  it("sends the context and its translations as their own field and tells the model not to translate them", async () => {
    const { fetchImpl, requests } = llmFetchMock((segments) =>
      translationReply(segments.map((s) => `T:${s}`)),
    );
    const provider = createOpenAiTranslationProvider({ llm, fetchImpl });

    const result = await provider.translate({
      text: "that I am leaving",
      sourceLang: "en",
      targetLang: "uk",
      context: [
        { text: "I was going to tell you", translation: "Я хотів тобі сказати" },
        { text: "  ", translation: "  " },
        // A line whose translation has not come in yet.
        { text: "and I hope", translation: " " },
      ],
    });

    // Only the segment comes back as the translation.
    expect(result.text).toBe("T:that I am leaving");
    const [request] = requests;
    expect(JSON.parse(request.body.messages[1].content)).toEqual({
      context: [
        { text: "I was going to tell you", translation: "Я хотів тобі сказати" },
        { text: "and I hope" },
      ],
      segments: [{ id: 0, text: "that I am leaving" }],
    });
    const prompt = request.body.messages[0].content;
    expect(prompt).toContain('"context"');
    expect(prompt).toContain("never translate or return it");
  });

  it("does not mention context when there is none", async () => {
    const { fetchImpl, requests } = llmFetchMock((segments) =>
      translationReply(segments),
    );
    const provider = createOpenAiTranslationProvider({ llm, fetchImpl });

    await provider.translate({ text: "hello", targetLang: "uk", context: [] });
    await provider.translate({
      text: "hello",
      targetLang: "uk",
      context: [{ text: "  ", translation: "Привіт" }],
    });

    for (const { body } of requests) {
      expect(JSON.parse(body.messages[1].content)).not.toHaveProperty("context");
      expect(body.messages[0].content).not.toContain('"context"');
    }
  });

  it("keeps the context when it asks the model to correct a reply", async () => {
    const { fetchImpl, requests } = llmFetchMock((segments, requestIndex) =>
      requestIndex === 0
        ? "not json"
        : translationReply(segments.map((segment) => `T:${segment}`)),
    );
    const provider = createOpenAiTranslationProvider({ llm, fetchImpl });

    await provider.translate({
      text: "that I am leaving",
      targetLang: "uk",
      context: [{ text: "I was going to tell you", translation: "Я хотів тобі сказати" }],
    });

    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[1].body.messages[1].content)).toMatchObject({
      context: [{ text: "I was going to tell you", translation: "Я хотів тобі сказати" }],
    });
  });

  it("leaves thinking alone when it is not disabled", async () => {
    const { fetchImpl, requests } = llmFetchMock((segments) =>
      translationReply(segments),
    );
    const provider = createOpenAiTranslationProvider({
      llm: { ...llm, disableThinking: false },
      fetchImpl,
    });

    await provider.translate({ text: "hi", targetLang: "en" });

    expect(requests[0].body.reasoning_effort).toBeUndefined();
    expect(requests[0].body.chat_template_kwargs).toBeUndefined();
  });

  it("removes Origin when configured", async () => {
    const updateSessionRules = vi.fn(
      async (_options: {
        addRules?: Array<{ action?: unknown }>;
        removeRuleIds?: number[];
      }) => undefined,
    );
    vi.stubGlobal("browser", {
      runtime: { getURL: () => "chrome-extension://extension-id/" },
      declarativeNetRequest: { updateSessionRules },
    });
    const { fetchImpl } = llmFetchMock((segments) =>
      translationReply(segments),
    );
    const provider = createOpenAiTranslationProvider({
      llm: { ...llm, removeOriginHeader: true },
      fetchImpl,
    });

    await provider.translate({ text: "hi", targetLang: "en" });

    expect(updateSessionRules).toHaveBeenCalledTimes(2);
    expect(
      updateSessionRules.mock.calls[0]?.[0].addRules?.[0]?.action,
    ).toEqual({
      type: "modifyHeaders",
      requestHeaders: [{ header: "Origin", operation: "remove" }],
    });
  });

  it("ignores a leaked <think> block before the translations", async () => {
    const { fetchImpl } = llmFetchMock(
      (segments) =>
        '<think>\nInput was ["one","two"], so I should...\n</think>\n' +
        translationReply(segments.map((s) => `T:${s}`)),
    );
    const provider = createOpenAiTranslationProvider({ llm, fetchImpl });

    const result = await provider.translate({
      text: "one\ntwo",
      sourceLang: "fr",
      targetLang: "en",
    });

    expect(result.text).toBe("T:one\nT:two");
  });

  it("omits the auth header and model when not configured", async () => {
    const { fetchImpl, requests } = llmFetchMock((segments) =>
      translationReply(segments),
    );
    const provider = createOpenAiTranslationProvider({
      llm: { baseUrl: "http://localhost:8080/v1/" },
      fetchImpl,
    });

    await provider.translate({ text: "hi", targetLang: "en" });

    const request = requests[0];
    // Trailing slash on the base URL doesn't double up.
    expect(request.url).toBe("http://localhost:8080/v1/chat/completions");
    expect(request.headers.Authorization).toBeUndefined();
    expect(request.body.model).toBeUndefined();
  });

  it("accepts a fenced or object-wrapped reply", async () => {
    const { fetchImpl } = llmFetchMock(
      (segments) =>
        "```json\n" +
        translationReply(segments.map((s) => s.toUpperCase())) +
        "\n```",
    );
    const provider = createOpenAiTranslationProvider({ llm, fetchImpl });

    const result = await provider.translate({
      text: "one\ntwo",
      sourceLang: "fr",
      targetLang: "en",
    });

    expect(result.text).toBe("ONE\nTWO");
  });

  it("corrects an extra translation with one retry", async () => {
    const { fetchImpl, requests } = llmFetchMock((segments, requestIndex) =>
      requestIndex === 0
        ? translationReply(["first option", "extra option"])
        : translationReply(segments.map((segment) => `T:${segment}`)),
    );
    const provider = createOpenAiTranslationProvider({ llm, fetchImpl });

    const result = await provider.translate({
      text: "one",
      sourceLang: "fr",
      targetLang: "en",
    });

    expect(result.text).toBe("T:one");
    expect(requests).toHaveLength(2);
    expect(requests[1].body.messages.map((message) => message.role)).toEqual([
      "system",
      "user",
      "assistant",
      "user",
    ]);
    expect(requests[1].body.messages[3].content).toContain(
      "outside the expected range",
    );
  });

  it("rejects an invalid reply after one retry without exposing it", async () => {
    const { fetchImpl, requests } = llmFetchMock(() =>
      '["first option", "extra option"]',
    );
    const provider = createOpenAiTranslationProvider({ llm, fetchImpl });

    const error = await provider
      .translate({ text: "one", sourceLang: "fr", targetLang: "en" })
      .catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(RemoteTranslationError);
    expect((error as Error).message).toMatch(/invalid translation format/i);
    expect((error as Error).message).not.toContain("first option");
    expect(requests).toHaveLength(2);
  });

  it("retries a blank translation", async () => {
    const { fetchImpl } = llmFetchMock((segments, requestIndex) =>
      requestIndex === 0
        ? translationReply(["T:one", ""])
        : translationReply(segments.map((segment) => `T:${segment}`)),
    );
    const provider = createOpenAiTranslationProvider({ llm, fetchImpl });

    const result = await provider.translate({
      text: "one\ntwo",
      sourceLang: "fr",
      targetLang: "en",
    });

    expect(result.text).toBe("T:one\nT:two");
  });

  it("returns blank-only input unchanged without a request", async () => {
    const { fetchImpl } = llmFetchMock(() => "[]");
    const provider = createOpenAiTranslationProvider({ llm, fetchImpl });

    const result = await provider.translate({
      text: "\n\n",
      targetLang: "en",
    });

    expect(result.text).toBe("\n\n");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("surfaces the API's error message on an HTTP failure", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: false,
      status: 401,
      text: async () =>
        JSON.stringify({ error: { message: "Invalid API key" } }),
    })) as unknown as typeof fetch;
    const provider = createOpenAiTranslationProvider({ llm, fetchImpl });

    const error = await provider
      .translate({ text: "hi", targetLang: "en" })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RemoteTranslationError);
    expect((error as Error).message).toMatch(/HTTP 401/);
    expect((error as Error).message).toMatch(/Invalid API key/);
    expect((error as Error).message).not.toMatch(/Check the endpoint/);
  });

  it("rejects a non-JSON response body with a helpful error", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => "<html>not an API</html>",
    })) as unknown as typeof fetch;
    const provider = createOpenAiTranslationProvider({ llm, fetchImpl });

    await expect(
      provider.translate({ text: "hi", targetLang: "en" }),
    ).rejects.toThrow(/OpenAI-compatible/);
  });

  it("rejects an empty completion", async () => {
    const fetchImpl = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({ choices: [{ message: { content: "" } }] }),
    })) as unknown as typeof fetch;
    const provider = createOpenAiTranslationProvider({ llm, fetchImpl });

    await expect(
      provider.translate({ text: "hi", targetLang: "en" }),
    ).rejects.toThrow(/empty/i);
  });

  it("times out a hung request as a retryable RemoteTranslationError", async () => {
    // A fetch that never resolves on its own, only rejecting when aborted.
    const fetchImpl = vi.fn(
      (_url: unknown, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    ) as unknown as typeof fetch;
    const provider = createOpenAiTranslationProvider({
      llm,
      fetchImpl,
      timeoutMs: 10,
    });

    const error = await provider
      .translate({ text: "hi", targetLang: "en" })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RemoteTranslationError);
    expect((error as Error).message).toMatch(/did not answer/i);
  });

  it("times out while reading a stalled response body", async () => {
    const fetchImpl = vi.fn(
      (_url: unknown, init?: { signal?: AbortSignal }) =>
        Promise.resolve({
          ok: true,
          status: 200,
          text: () =>
            new Promise((_resolve, reject) => {
              init?.signal?.addEventListener("abort", () =>
                reject(new DOMException("Aborted", "AbortError")),
              );
            }),
        }),
    ) as unknown as typeof fetch;
    const provider = createOpenAiTranslationProvider({
      llm,
      fetchImpl,
      timeoutMs: 10,
    });

    const error = await provider
      .translate({ text: "hi", targetLang: "en" })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RemoteTranslationError);
    expect((error as Error).message).toMatch(/did not answer/i);
  });

  it("honors the timeout from the saved LLM settings", async () => {
    const fetchImpl = vi.fn(
      (_url: unknown, init?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    ) as unknown as typeof fetch;
    const provider = createOpenAiTranslationProvider({
      llm: { ...llm, timeoutMs: 10 },
      fetchImpl,
    });

    const error = await provider
      .translate({ text: "hi", targetLang: "en" })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(RemoteTranslationError);
    expect((error as Error).message).toMatch(/did not answer/i);
  });

  it("rejects an already-aborted request without fetching", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const provider = createOpenAiTranslationProvider({ llm, fetchImpl });
    const controller = new AbortController();
    controller.abort();

    await expect(
      provider.translate({ text: "hi", targetLang: "en" }, controller.signal),
    ).rejects.toThrow();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("lists target languages including common codes", () => {
    const provider = createOpenAiTranslationProvider();
    const langs = provider.listTargetLanguages?.() ?? [];
    expect(langs).toContain("en");
    expect(langs).toContain("ja");
    expect(langs).toContain("zh-Hans");
    expect(langs.length).toBeGreaterThan(50);
  });
});

describe("fetchAvailableModels", () => {
  function modelsFetchMock(body: unknown, status = 200) {
    const requests: Array<{ url: string; headers: Record<string, string> }> =
      [];
    const fetchImpl = vi.fn(
      async (
        url: unknown,
        init?: { headers?: Record<string, string> },
      ): Promise<unknown> => {
        requests.push({ url: String(url), headers: init?.headers ?? {} });
        return {
          ok: status >= 200 && status < 300,
          status,
          text: async () =>
            typeof body === "string" ? body : JSON.stringify(body),
        };
      },
    );
    return { fetchImpl: fetchImpl as unknown as typeof fetch, requests };
  }

  it("lists ids from the OpenAI shape, sorted and de-duplicated", async () => {
    const { fetchImpl, requests } = modelsFetchMock({
      object: "list",
      data: [{ id: "qwen" }, { id: "gemma" }, { id: "qwen" }],
    });

    const models = await fetchAvailableModels({
      baseUrl: "http://localhost:8080/v1/",
      apiKey: "test-api-key",
      fetchImpl,
    });

    expect(models).toEqual(["gemma", "qwen"]);
    expect(requests[0].url).toBe("http://localhost:8080/v1/models");
    expect(requests[0].headers.Authorization).toBe("Bearer test-api-key");
  });

  it("accepts a bare array and omits auth when there is no key", async () => {
    const { fetchImpl, requests } = modelsFetchMock(["b", "a"]);

    const models = await fetchAvailableModels({
      baseUrl: "http://localhost:8080/v1",
      fetchImpl,
    });

    expect(models).toEqual(["a", "b"]);
    expect(requests[0].headers.Authorization).toBeUndefined();
  });

  it("surfaces the API's error message on an HTTP failure", async () => {
    const { fetchImpl } = modelsFetchMock(
      { error: { message: "Invalid API key" } },
      401,
    );

    await expect(
      fetchAvailableModels({ baseUrl: "http://x/v1", fetchImpl }),
    ).rejects.toThrow(/HTTP 401.*Invalid API key/);
  });

  it("rejects a response without a model list", async () => {
    const { fetchImpl } = modelsFetchMock("<html>not an API</html>");

    await expect(
      fetchAvailableModels({ baseUrl: "http://x/v1", fetchImpl }),
    ).rejects.toThrow(/didn't return a model list/);
  });

  it("rejects an invalid endpoint URL without fetching", async () => {
    const { fetchImpl } = modelsFetchMock({ data: [] });

    await expect(
      fetchAvailableModels({ baseUrl: "not a url at all", fetchImpl }),
    ).rejects.toThrow(/not a valid absolute URL/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("probeLlmEndpoint", () => {
  it("removes Origin when configured, like translation requests", async () => {
    const updateSessionRules = vi.fn(
      async (_options: {
        addRules?: Array<{ action?: unknown }>;
        removeRuleIds?: number[];
      }) => undefined,
    );
    vi.stubGlobal("browser", {
      runtime: { getURL: () => "chrome-extension://extension-id/" },
      declarativeNetRequest: { updateSessionRules },
    });
    const fetchImpl = vi.fn(async () => ({ ok: true, status: 200 }));

    const answer = await probeLlmEndpoint({
      baseUrl: "http://localhost:11434/v1",
      removeOriginHeader: true,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(answer).toEqual({ status: 200 });
    expect(
      updateSessionRules.mock.calls[0]?.[0].addRules?.[0]?.action,
    ).toEqual({
      type: "modifyHeaders",
      requestHeaders: [{ header: "Origin", operation: "remove" }],
    });
  });
});

describe("testLlmConnection", () => {
  it("tests chat completions with the current endpoint settings", async () => {
    const requests: RecordedRequest[] = [];
    const fetchImpl = vi.fn(
      async (
        url: unknown,
        init?: {
          headers?: Record<string, string>;
          credentials?: string;
          body?: unknown;
        },
      ): Promise<unknown> => {
        requests.push({
          url: String(url),
          headers: init?.headers ?? {},
          credentials: init?.credentials,
          body: JSON.parse(String(init?.body)) as RecordedRequest["body"],
        });
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
        };
      },
    );

    await testLlmConnection({
      baseUrl: "http://localhost:8080/v1/",
      apiKey: "test-api-key",
      model: "qwen2.5",
      disableThinking: true,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(requests).toEqual([
      {
        url: "http://localhost:8080/v1/chat/completions",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer test-api-key",
        },
        credentials: "omit",
        body: {
          model: "qwen2.5",
          reasoning_effort: "none",
          chat_template_kwargs: { enable_thinking: false },
          messages: [
            {
              role: "system",
              content: "You are a connection test. Reply only with OK.",
            },
            { role: "user", content: "OK" },
          ],
        },
      },
    ]);
  });

  it("requires an endpoint URL", async () => {
    await expect(testLlmConnection({ baseUrl: "" })).rejects.toThrow(
      "Set the endpoint URL first.",
    );
  });
});
