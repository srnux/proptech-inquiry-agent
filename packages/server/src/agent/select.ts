import { DemoModel, type ModelClient } from "@proptech/core";
import { AnthropicModel, missingCredentials } from "./anthropic.js";
import { missingNvidiaCredentials, NvidiaModel } from "./nvidia.js";

export type ModelChoice = { model: ModelClient; label: string } | { error: string };

/**
 * The model from the environment: `MODEL_PROVIDER=demo` for the rule-based demo model (DECISIONS.md 28),
 * `MODEL_PROVIDER=nvidia` for NVIDIA's hosted models (DECISIONS.md 40), otherwise the Claude API or Bedrock.
 * With `demoFallback`, missing credentials select the demo model instead of an error, so `pnpm dev` works from a
 * clean clone.
 */
export function modelFromEnv({ demoFallback = false } = {}): ModelChoice {
  if (process.env.MODEL_PROVIDER === "demo") return { model: new DemoModel(), label: "demo model (MODEL_PROVIDER=demo)" };
  const nvidia = process.env.MODEL_PROVIDER === "nvidia";
  const missing = nvidia ? missingNvidiaCredentials() : missingCredentials();
  if (missing && demoFallback) {
    return { model: new DemoModel(), label: `demo model, since no credentials are set. ${missing}` };
  }
  if (missing) return { error: missing };
  const model = nvidia ? new NvidiaModel() : new AnthropicModel();
  return { model, label: `model ${model.id} via ${model.provider}` };
}
