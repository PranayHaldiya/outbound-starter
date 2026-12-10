import { describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { ClaudeAnswerError } from "#engine/outbound/claude.js";
import {
  type ClaudeRunner,
  childEnv,
  claudeCodeAsker,
  claudeCodeResearcher,
} from "#engine/outbound/claude-code.js";
import type { PersonRow } from "#engine/outbound/db.js";

interface Call {
  readonly args: readonly string[];
  readonly input: string;
}

const success = (structured: unknown) =>
  JSON.stringify({
    is_error: false,
    structured_output: structured,
    subtype: "success",
    total_cost_usd: 0.08,
    usage: {
      cache_creation_input_tokens: 900,
      cache_read_input_tokens: 100,
      input_tokens: 10,
      output_tokens: 40,
    },
  });

const fakeRunner = (
  stdout: string,
  calls: Call[] = []
): { calls: Call[]; run: ClaudeRunner } => ({
  calls,
  run: (args, input) => {
    calls.push({ args, input });
    return Promise.resolve({ code: 0, stderr: "", stdout });
  },
});

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T/;

const flag = (args: readonly string[], name: string) =>
  args[args.indexOf(name) + 1];

const schema = z.object({ basis: z.string(), message: z.string() });

const person = {
  companyId: null,
  data: { company: "Acme", job_title: "CTO" },
  fullName: "Sam Lee",
  id: 1,
} as unknown as PersonRow;

describe("Claude Code backend", () => {
  it("asks with no tools, no MCP servers, no settings, and the prompt on stdin", async () => {
    const { calls, run } = fakeRunner(
      success({ basis: "the round", message: "Hi Sam" })
    );
    const usage: number[] = [];
    const ask = claudeCodeAsker({
      model: "claude-opus-5-5",
      onUsage: (u) => usage.push(u.input, u.output),
      run,
    });
    const answer = await ask({
      effort: "low",
      prompt: "Write to Sam",
      schema,
      system: "You write invites.",
    });
    expect(answer).toEqual({ basis: "the round", message: "Hi Sam" });
    const [call] = calls;
    expect(call?.input).toBe("Write to Sam");
    expect(call?.args).toContain("-p");
    expect(flag(call?.args ?? [], "--tools")).toBe("");
    expect(call?.args).not.toContain("--allowedTools");
    expect(flag(call?.args ?? [], "--mcp-config")).toBe('{"mcpServers":{}}');
    expect(call?.args).toContain("--strict-mcp-config");
    expect(flag(call?.args ?? [], "--setting-sources")).toBe("");
    expect(flag(call?.args ?? [], "--system-prompt")).toBe(
      "You write invites."
    );
    expect(flag(call?.args ?? [], "--effort")).toBe("low");
    const sent = JSON.parse(flag(call?.args ?? [], "--json-schema") ?? "{}");
    expect(sent.required).toEqual(["basis", "message"]);
    expect(sent.$schema).toBeUndefined();
    expect(usage).toEqual([1010, 40]);
  });

  it("refuses an answer that doesn't match the schema", async () => {
    const { run } = fakeRunner(success({ message: 42 }));
    await expect(
      claudeCodeAsker({ run })({
        effort: "low",
        prompt: "x",
        schema,
        system: "y",
      })
    ).rejects.toBeInstanceOf(ClaudeAnswerError);
  });

  it("reports a stopped run, and a run that printed no JSON", async () => {
    const stopped = fakeRunner(
      JSON.stringify({
        is_error: true,
        result: "limit",
        subtype: "error_max_turns",
      })
    );
    await expect(
      claudeCodeAsker({ run: stopped.run })({
        effort: "low",
        prompt: "x",
        schema,
        system: "y",
      })
    ).rejects.toThrow("error_max_turns");
    const broken: ClaudeRunner = () =>
      Promise.resolve({ code: 1, stderr: "Not logged in", stdout: "" });
    await expect(
      claudeCodeAsker({ run: broken })({
        effort: "low",
        prompt: "x",
        schema,
        system: "y",
      })
    ).rejects.toThrow("Not logged in");
  });

  it("researches with web search and web fetch only, and stamps the note", async () => {
    const note = {
      ai_signals: null,
      angle: "They just raised and are hiring an IT lead.",
      confidence: "medium",
      email_first_line: "Sam, congrats on the round.",
      hiring: null,
      recent_news: ["2026-09: Series A"],
      role_scope: "Owns engineering and IT.",
      security_or_compliance: null,
      sources: ["https://acme.example/news"],
      what_they_do: "Acme makes widgets.",
    };
    const { calls, run } = fakeRunner(success(note));
    const { cost, note: saved } = await claudeCodeResearcher({
      run,
    }).research({ company: undefined, person });
    const [call] = calls;
    expect(flag(call?.args ?? [], "--tools")).toBe("WebSearch,WebFetch");
    expect(flag(call?.args ?? [], "--allowedTools")).toBe("WebSearch,WebFetch");
    expect(call?.input).toContain('"name":"Sam Lee"');
    expect(call?.input).toContain('"job_title":"CTO"');
    expect(saved.angle).toBe(note.angle);
    expect(saved.researched_at).toMatch(ISO_DATE);
    expect(cost.dollars).toBe(0.08);
  });

  it("takes the API key out of the child's environment", () => {
    const env = childEnv({ ANTHROPIC_API_KEY: "sk-x", HOME: "/h", PATH: "/b" });
    expect(env).toEqual({ HOME: "/h", PATH: "/b" });
  });
});
