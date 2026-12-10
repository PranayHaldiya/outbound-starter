import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod/v4";

/**
 * One structured call to Claude for the engine's writing and sorting: a system prompt, one user
 * message, and a reply that must match a zod schema.
 *
 * @remarks
 * Uses `ANTHROPIC_API_KEY`, so the calls bill the same Console organization as the agent. The model
 * is `claude-opus-5-5` unless `OUTBOUND_MODEL` names another. Opus 5.5 always thinks, so effort is
 * the only dial: drafts run at `medium`, reply sorting at `low`. `fallbacks: "default"` lets the API
 * re-run a declined request on Anthropic's recommended substitute instead of returning a refusal.
 */

const DEFAULT_MODEL = "claude-opus-5-5";

/** How hard Claude thinks before answering. */
export type Effort = "low" | "medium" | "high";

/** A request for one structured answer. */
export interface StructuredRequest<T> {
  readonly effort: Effort;
  readonly maxTokens?: number;
  readonly prompt: string;
  readonly schema: z.ZodType<T>;
  readonly system: string;
}

/** Asks Claude for one structured answer. */
export type AskClaude = <T>(request: StructuredRequest<T>) => Promise<T>;

/** Tokens one call used, for watching cost. */
export interface ClaudeUsage {
  readonly input: number;
  readonly output: number;
}

/** Claude answered, but not with something the engine can use. */
export class ClaudeAnswerError extends Error {}

/**
 * The production `AskClaude`, or undefined when `ANTHROPIC_API_KEY` is not set.
 *
 * @param model - The model id; defaults to `OUTBOUND_MODEL`, then `claude-opus-5-5`.
 * @param onUsage - Called with the tokens of every call.
 * @returns The function.
 */
export const claudeAsker = (
  model = process.env.OUTBOUND_MODEL || DEFAULT_MODEL,
  onUsage?: (usage: ClaudeUsage) => void
): AskClaude | undefined => {
  if (!process.env.ANTHROPIC_API_KEY) {
    return;
  }
  const client = new Anthropic();
  return async <T>(request: StructuredRequest<T>): Promise<T> => {
    const response = await client.beta.messages.parse({
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      max_tokens: request.maxTokens ?? 16_000,
      messages: [{ content: request.prompt, role: "user" }],
      model,
      output_config: {
        effort: request.effort,
        format: betaZodOutputFormat(request.schema),
      },
      system: request.system,
    });
    onUsage?.({
      input: response.usage.input_tokens,
      output: response.usage.output_tokens,
    });
    if (response.stop_reason === "refusal") {
      throw new ClaudeAnswerError(
        `Claude declined (${response.stop_details?.category ?? "no category"})`
      );
    }
    if (
      response.parsed_output === null ||
      response.parsed_output === undefined
    ) {
      throw new ClaudeAnswerError(
        `Claude's answer did not match the schema (stop: ${response.stop_reason})`
      );
    }
    return response.parsed_output as T;
  };
};
