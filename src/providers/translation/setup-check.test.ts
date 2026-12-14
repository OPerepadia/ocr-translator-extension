import { describe, expect, it, vi } from "vitest";
import type { Settings } from "../../shared/types";
import { checkProviderSetup } from "./setup-check";

function translation(
  values: Partial<Settings["translation"]>,
): Settings["translation"] {
  return { providerId: "google", targetLang: "en", ...values };
}

// Answers every request with this status and body, or fails like a stopped server.
function serverMock(status: number | "down", body = "") {
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImpl = vi.fn(
    async (url: unknown, init?: { headers?: Record<string, string> }) => {
      requests.push({ url: String(url), headers: init?.headers ?? {} });
      if (status === "down") {
        throw new TypeError("Failed to fetch");
      }
      return { ok: status >= 200 && status < 300, status, text: async () => body };
    },
  );
  return { fetchImpl: fetchImpl as unknown as typeof fetch, requests };
}

describe("checkProviderSetup", () => {
  it("needs nothing for Google", async () => {
    const { fetchImpl } = serverMock("down");

    await expect(
      checkProviderSetup(translation({ providerId: "google" }), fetchImpl),
    ).resolves.toBeUndefined();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("asks for a DeepL key until one is set", async () => {
    await expect(
      checkProviderSetup(
        translation({ providerId: "deepl", deepl: { plan: "free", apiKey: " " } }),
      ),
    ).resolves.toEqual({ kind: "deepl-key" });
    await expect(
      checkProviderSetup(
        translation({ providerId: "deepl", deepl: { plan: "free", apiKey: "test-key" } }),
      ),
    ).resolves.toBeUndefined();
  });

  it("asks for an LLM endpoint when the URL is missing or invalid", async () => {
    const { fetchImpl } = serverMock(200);

    await expect(
      checkProviderSetup(translation({ providerId: "openai" }), fetchImpl),
    ).resolves.toEqual({ kind: "llm-endpoint" });
    await expect(
      checkProviderSetup(
        translation({ providerId: "openai", llm: { baseUrl: "localhost:8080" } }),
        fetchImpl,
      ),
    ).resolves.toEqual({ kind: "llm-endpoint" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("accepts a local server that needs no key", async () => {
    const { fetchImpl, requests } = serverMock(200);

    await expect(
      checkProviderSetup(
        translation({
          providerId: "openai",
          llm: { baseUrl: "http://localhost:8080/v1" },
        }),
        fetchImpl,
      ),
    ).resolves.toBeUndefined();
    expect(requests).toEqual([
      { url: "http://localhost:8080/v1/models", headers: {} },
    ]);
  });

  it("reports a server that does not answer", async () => {
    const { fetchImpl } = serverMock("down");

    await expect(
      checkProviderSetup(
        translation({
          providerId: "openai",
          llm: { baseUrl: "http://localhost:8080/v1" },
        }),
        fetchImpl,
      ),
    ).resolves.toEqual({
      kind: "llm-unreachable",
      detail: "Failed to fetch",
    });
  });

  it("reports a server that rejects a request without a key", async () => {
    const { fetchImpl } = serverMock(
      401,
      JSON.stringify({ error: { message: "Invalid API Key" } }),
    );

    await expect(
      checkProviderSetup(
        translation({
          providerId: "openai",
          llm: { baseUrl: "http://localhost:8080/v1" },
        }),
        fetchImpl,
      ),
    ).resolves.toEqual({ kind: "llm-rejected", detail: "401: Invalid API Key" });
  });

  it("does not warn when a key can't list models", async () => {
    // Some keys may call chat completions but not list models.
    const { fetchImpl, requests } = serverMock(401);

    await expect(
      checkProviderSetup(
        translation({
          providerId: "openai",
          llm: { baseUrl: "https://llm.example.test/v1", apiKey: "test-key" },
        }),
        fetchImpl,
      ),
    ).resolves.toBeUndefined();
    expect(requests[0]?.headers.Authorization).toBe("Bearer test-key");
  });

  it("does not warn about a server without a model list", async () => {
    const { fetchImpl } = serverMock(404);

    await expect(
      checkProviderSetup(
        translation({
          providerId: "openai",
          llm: { baseUrl: "http://localhost:8080/v1" },
        }),
        fetchImpl,
      ),
    ).resolves.toBeUndefined();
  });
});
