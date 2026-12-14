import type { Settings } from "../../shared/types";
import { baseUrlProblem, probeLlmEndpoint } from "./openai";

/** What keeps the chosen translation provider from translating. */
export type ProviderSetupProblem =
  | { kind: "deepl-key" }
  | { kind: "llm-endpoint" }
  | { kind: "llm-unreachable"; detail: string }
  | { kind: "llm-rejected"; detail: string };

// Short, so a warning shows while the popup is still open.
const LLM_PROBE_TIMEOUT_MS = 5_000;

/**
 * Checks the chosen provider before it is used. DeepL needs an API key. A local
 * LLM server may need no key, so it is asked whether it answers instead.
 */
export async function checkProviderSetup(
  translation: Settings["translation"],
  fetchImpl?: typeof fetch,
): Promise<ProviderSetupProblem | undefined> {
  switch (translation.providerId) {
    case "deepl":
      return translation.deepl?.apiKey?.trim()
        ? undefined
        : { kind: "deepl-key" };
    case "openai": {
      const llm = translation.llm;
      const baseUrl = llm?.baseUrl?.trim();
      if (!baseUrl || baseUrlProblem(baseUrl)) {
        return { kind: "llm-endpoint" };
      }
      const apiKey = llm?.apiKey?.trim() || undefined;
      let answer: { status: number; detail?: string };
      try {
        answer = await probeLlmEndpoint({
          baseUrl,
          apiKey,
          removeOriginHeader: llm?.removeOriginHeader === true,
          fetchImpl,
          timeoutMs: LLM_PROBE_TIMEOUT_MS,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return { kind: "llm-unreachable", detail };
      }
      // Other errors, such as a server without a model list, may still translate.
      // With a key, 401/403 may only mean the key can't list models.
      const { status, detail } = answer;
      if (!apiKey && (status === 401 || status === 403)) {
        return { kind: "llm-rejected", detail: detail ?? String(status) };
      }
      return undefined;
    }
    default:
      return undefined;
  }
}
