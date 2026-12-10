import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod/v4";
import {
  type AskClaude,
  ClaudeAnswerError,
  type Effort,
  type StructuredRequest,
} from "#engine/outbound/claude.js";
import {
  leadFacts,
  RESEARCH_GUIDE,
  type Researcher,
  researchSchema,
} from "#engine/outbound/research.js";

/**
 * The engine's model calls through Claude Code in print mode (`claude -p`), so they run on the
 * Claude plan Claude Code is signed in to instead of the Anthropic API credit.
 *
 * @remarks
 * Each call is a fresh, stripped-down run: its own system prompt, no MCP servers, no settings files,
 * no saved session, and only the tools it needs (none for drafts and sorting, web search and web
 * fetch for research). That keeps a draft near a thousand tokens instead of the hundreds of
 * thousands a full Claude Code session loads. The reply comes back through `--json-schema` and is
 * checked again with the same zod schema the API path uses. `ANTHROPIC_API_KEY` is removed from the
 * child's environment so Claude Code uses its own sign-in. Turned on with
 * `OUTBOUND_MODEL_BACKEND=claude-code`; `OUTBOUND_CLAUDE_BIN` points at another `claude`.
 */

/** What one `claude -p` run printed. */
export interface ClaudeRunResult {
  readonly code: number | null;
  readonly stderr: string;
  readonly stdout: string;
}

/** Starts `claude` with these arguments and this prompt on stdin. Tests pass a fake. */
export type ClaudeRunner = (
  args: readonly string[],
  input: string,
  timeoutMs: number
) => Promise<ClaudeRunResult>;

/** Tokens and the list-price equivalent of one run. On a Claude plan nothing is billed per call. */
export interface ClaudeCodeUsage {
  readonly costUsd: number;
  readonly input: number;
  readonly output: number;
}

export interface ClaudeCodeOptions {
  /** The `claude` binary; defaults to `OUTBOUND_CLAUDE_BIN`, then `claude` on the PATH. */
  readonly bin?: string;
  /** Defaults to `OUTBOUND_MODEL`, then `claude-opus-5-5`. */
  readonly model?: string;
  readonly onUsage?: (usage: ClaudeCodeUsage) => void;
  readonly run?: ClaudeRunner;
}

const DEFAULT_MODEL = "claude-opus-5-5";
const ASK_TIMEOUT_MS = 180_000;
const RESEARCH_TIMEOUT_MS = 420_000;
const RESEARCH_TOOLS = "WebSearch,WebFetch";
const NO_MCP = JSON.stringify({ mcpServers: {} });

/**
 * The environment for the child: everything but the Anthropic API key, so Claude Code signs in with
 * its own account.
 *
 * @param env - The parent's environment.
 * @returns A copy without `ANTHROPIC_API_KEY`.
 */
export const childEnv = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  const { ANTHROPIC_API_KEY: _key, ...rest } = env;
  return rest;
};

/**
 * Runs `claude` as a child process and kills it at the timeout.
 *
 * @param bin - The binary.
 * @param workdir - Where it runs. By default an empty directory, so no project's CLAUDE.md or memory
 * loads; the Slack bridge passes the repo instead.
 * @returns The runner.
 */
export const spawnRunner =
  (bin: string, workdir?: string): ClaudeRunner =>
  (args, input, timeoutMs) =>
    new Promise((resolve, reject) => {
      const cwd = workdir ?? join(tmpdir(), "corsair-outbound-claude");
      mkdirSync(cwd, { recursive: true });
      const child = spawn(bin, [...args], {
        cwd,
        env: childEnv(process.env),
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error(`claude -p timed out after ${timeoutMs / 1000} s`));
      }, timeoutMs);
      child.stdout.on("data", (d: Buffer) => {
        stdout += d.toString();
      });
      child.stderr.on("data", (d: Buffer) => {
        stderr += d.toString();
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code, stderr, stdout });
      });
      child.stdin.end(input);
    });

/**
 * The flags for one stripped-down print-mode run.
 *
 * @param o - Model, system prompt, schema, effort, turns and tools ("" for none).
 * @returns The argument list.
 */
export const printArgs = (o: {
  readonly effort: Effort;
  readonly maxTurns: number;
  readonly model: string;
  readonly schema: unknown;
  readonly system: string;
  readonly tools: string;
}): string[] => [
  "-p",
  "--output-format",
  "json",
  "--json-schema",
  JSON.stringify(o.schema),
  "--model",
  o.model,
  "--effort",
  o.effort,
  "--system-prompt",
  o.system,
  "--tools",
  o.tools,
  ...(o.tools ? ["--allowedTools", o.tools] : []),
  "--strict-mcp-config",
  "--mcp-config",
  NO_MCP,
  "--setting-sources",
  "",
  "--no-session-persistence",
  "--max-turns",
  String(o.maxTurns),
];

interface PrintResult {
  readonly is_error?: boolean;
  readonly num_turns?: number;
  readonly result?: unknown;
  readonly structured_output?: unknown;
  readonly subtype?: string;
  readonly total_cost_usd?: number;
  readonly usage?: {
    readonly cache_creation_input_tokens?: number;
    readonly cache_read_input_tokens?: number;
    readonly input_tokens?: number;
    readonly output_tokens?: number;
  };
}

/**
 * Reads one run's JSON and checks the structured answer.
 *
 * @param out - What the run printed.
 * @param schema - The answer's schema.
 * @returns The answer and the run's usage.
 */
export const readPrint = <T>(
  out: ClaudeRunResult,
  schema: z.ZodType<T>
): { usage: ClaudeCodeUsage; value: T } => {
  let parsed: PrintResult;
  try {
    parsed = JSON.parse(out.stdout) as PrintResult;
  } catch (error) {
    throw new Error(
      `claude -p exited ${out.code} without JSON: ${(out.stderr || out.stdout).slice(0, 300)}`,
      { cause: error }
    );
  }
  if (parsed.is_error || parsed.subtype !== "success") {
    throw new ClaudeAnswerError(
      `Claude Code stopped (${parsed.subtype ?? "error"}): ${String(parsed.result ?? "").slice(0, 200)}`
    );
  }
  const answer = schema.safeParse(parsed.structured_output);
  if (!answer.success) {
    throw new ClaudeAnswerError(
      "Claude Code's answer did not match the schema"
    );
  }
  const u = parsed.usage ?? {};
  return {
    usage: {
      costUsd: parsed.total_cost_usd ?? 0,
      input:
        (u.input_tokens ?? 0) +
        (u.cache_creation_input_tokens ?? 0) +
        (u.cache_read_input_tokens ?? 0),
      output: u.output_tokens ?? 0,
    },
    value: answer.data,
  };
};

/**
 * A zod schema as the JSON Schema `--json-schema` takes.
 *
 * @remarks
 * zod names draft 2020-12 in `$schema`, which Claude Code's validator doesn't load, so the key is
 * dropped; the schema itself stays the same.
 *
 * @param schema - The answer's schema.
 * @returns The JSON Schema without `$schema`.
 */
export const jsonSchemaOf = (schema: z.ZodType): Record<string, unknown> => {
  const { $schema: _draft, ...rest } = z.toJSONSchema(schema) as Record<
    string,
    unknown
  >;
  return rest;
};

const resolved = (o: ClaudeCodeOptions) => ({
  model: o.model ?? (process.env.OUTBOUND_MODEL || DEFAULT_MODEL),
  run:
    o.run ??
    spawnRunner(o.bin ?? (process.env.OUTBOUND_CLAUDE_BIN || "claude")),
});

/**
 * The `AskClaude` for drafts and reply sorting, through `claude -p` with no tools.
 *
 * @param options - Binary, model, usage callback, or a fake runner.
 * @returns The function.
 */
export const claudeCodeAsker = (options: ClaudeCodeOptions = {}): AskClaude => {
  const { model, run } = resolved(options);
  return async <T>(request: StructuredRequest<T>): Promise<T> => {
    const args = printArgs({
      effort: request.effort,
      maxTurns: 3,
      model,
      schema: jsonSchemaOf(request.schema),
      system: request.system,
      tools: "",
    });
    const { usage, value } = readPrint(
      await run(args, request.prompt, ASK_TIMEOUT_MS),
      request.schema
    );
    options.onUsage?.(usage);
    return value;
  };
};

/**
 * The researcher through `claude -p` with Claude Code's own web search and web fetch.
 *
 * @remarks
 * `cost.dollars` is the list-price equivalent Claude Code reports, kept so `--budget` still throttles
 * a batch; on a Claude plan it counts against the plan's limits, not a bill. Claude Code's searches
 * run as client tools, so the search and fetch counts stay at zero.
 *
 * @param options - Binary, model, usage callback, or a fake runner.
 * @returns The researcher.
 */
export const claudeCodeResearcher = (
  options: ClaudeCodeOptions = {}
): Researcher => {
  const { model, run } = resolved(options);
  const system = `${RESEARCH_GUIDE}\n\nFinish with the JSON object the output schema describes. Put the URLs you read in sources.`;
  const schema = jsonSchemaOf(researchSchema);
  return {
    async research({ company, person }) {
      const args = printArgs({
        effort: "medium",
        maxTurns: 16,
        model,
        schema,
        system,
        tools: RESEARCH_TOOLS,
      });
      const prompt = `Research this lead. What we already know: ${JSON.stringify(leadFacts(company, person))}`;
      const { usage, value } = readPrint(
        await run(args, prompt, RESEARCH_TIMEOUT_MS),
        researchSchema
      );
      options.onUsage?.(usage);
      return {
        cost: {
          dollars: usage.costUsd,
          fetches: 0,
          inputTokens: usage.input,
          outputTokens: usage.output,
          searches: 0,
        },
        note: { ...value, researched_at: new Date().toISOString() },
      };
    },
  };
};
