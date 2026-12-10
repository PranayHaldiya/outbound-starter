import Anthropic from "@anthropic-ai/sdk";
import type {
  BetaContentBlock,
  BetaMessageParam,
  BetaUsage,
} from "@anthropic-ai/sdk/resources/beta/messages/messages";
import { eq } from "drizzle-orm";
import { z } from "zod/v4";
import type { AskClaude } from "#engine/outbound/claude.js";
import { BRIEF, COMPANY } from "#engine/outbound/company.js";
import {
  type CompanyRow,
  type PersonRow,
  personTable,
} from "#engine/outbound/db.js";
import type { AgentDb } from "#lib/grants/config.js";

/**
 * A short research note per lead, written once from the public web and reused by every draft.
 *
 * @remarks
 * Claude reads the company's own site and recent news with Anthropic's web search and web fetch (so
 * it bills the Claude API credit, not Firecrawl), and returns what the company does, what changed
 * lately, any security, compliance or AI signals, the person's role, the best reason your product matters
 * to them now, and a personal first line for email. It stays on professional, public facts about the
 * company and the person's role; nothing personal is collected.
 */

export const researchSchema = z.object({
  ai_signals: z
    .string()
    .nullable()
    .describe("Signs they use or build with AI tools, or null."),
  angle: z
    .string()
    .describe(
      `The one reason ${COMPANY.name} matters to this person now, in a sentence, grounded in the facts above.`
    ),
  confidence: z.enum(["high", "medium", "low"]),
  email_first_line: z
    .string()
    .describe(
      "A first line for a cold email to them: specific to their company, under 160 characters, no flattery, no question."
    ),
  hiring: z
    .string()
    .nullable()
    .describe("Hiring signals, e.g. open roles or headcount growth, or null."),
  recent_news: z
    .array(z.string())
    .max(4)
    .describe("Dated facts from the last 12 months: funding, launches, hires."),
  role_scope: z
    .string()
    .describe("What the person's role likely owns at this company."),
  security_or_compliance: z
    .string()
    .nullable()
    .describe(
      "SOC 2, HIPAA, ISO 27001, a trust page, or regulated data, or null."
    ),
  sources: z.array(z.string()).max(8).describe("URLs the facts came from."),
  what_they_do: z
    .string()
    .describe("What the company does and for whom, in a sentence."),
});

/** A lead's research note. */
export type ResearchNote = z.infer<typeof researchSchema> & {
  readonly researched_at: string;
};

/** What one research call cost. */
export interface ResearchCost {
  readonly dollars: number;
  readonly fetches: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly searches: number;
}

/** Researches one lead. */
export interface Researcher {
  research: (input: {
    readonly company: CompanyRow | undefined;
    readonly person: PersonRow;
  }) => Promise<{ cost: ResearchCost; note: ResearchNote }>;
}

/** Claude Opus 5.5 list prices, dollars per million tokens, and web search per thousand. */
const PRICE = {
  cacheRead: 0.2,
  cacheWrite: 5,
  input: 4,
  output: 20,
  searchPerThousand: 10,
};

/**
 * What a response cost, from its usage block.
 *
 * @param usage - The response's usage.
 * @returns Dollars and counts.
 */
export const costOf = (usage: BetaUsage): ResearchCost => {
  const searches = usage.server_tool_use?.web_search_requests ?? 0;
  const fetches = usage.server_tool_use?.web_fetch_requests ?? 0;
  const dollars =
    (usage.input_tokens * PRICE.input +
      (usage.cache_read_input_tokens ?? 0) * PRICE.cacheRead +
      (usage.cache_creation_input_tokens ?? 0) * PRICE.cacheWrite +
      usage.output_tokens * PRICE.output) /
      1_000_000 +
    (searches * PRICE.searchPerThousand) / 1000;
  return {
    dollars,
    fetches,
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    searches,
  };
};

const addCost = (a: ResearchCost, b: ResearchCost): ResearchCost => ({
  dollars: a.dollars + b.dollars,
  fetches: a.fetches + b.fetches,
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  searches: a.searches + b.searches,
});

const ZERO: ResearchCost = {
  dollars: 0,
  fetches: 0,
  inputTokens: 0,
  outputTokens: 0,
  searches: 0,
};

/** How to research a lead and what your product is; each researcher adds how to hand the note back. */
export const RESEARCH_GUIDE = `You research one sales lead for ${COMPANY.name} before anyone writes to them. Use web search and web fetch to read the company's own site and recent news. Stay on professional, public facts: the company, what it does, what changed in the last 12 months, signs of security or compliance work, signs it uses AI tools, hiring, and what the person's role owns. Collect nothing personal about the person beyond their role.

Be economical: two or three searches and two or three page reads are usually enough. When a fact isn't findable, say null rather than guessing. Never invent a date, a number or a name.

What ${COMPANY.name} is, so you can pick the angle:

${BRIEF}`;

const SYSTEM = `${RESEARCH_GUIDE}

Finish with one JSON object in a \`\`\`json fence with exactly these keys: what_they_do, recent_news (array), security_or_compliance, ai_signals, hiring, role_scope, angle, email_first_line, sources (array of URLs), confidence (high, medium or low).`;

const LEAD_FIELDS = [
  "job_title",
  "company",
  "domain",
  "employees",
  "industry",
  "vertical",
  "metro",
  "company_hq",
  "last_round",
  "last_round_date",
  "total_funding",
  "signals",
  "company_description",
] as const;

/**
 * What we already know about a lead, for the research prompt: their name and the useful CSV fields.
 *
 * @param company - The lead's company row, for its domain.
 * @param person - The lead.
 * @returns Field name to value, each at most 500 characters.
 */
export const leadFacts = (
  company: CompanyRow | undefined,
  person: PersonRow
): Record<string, string> => {
  const facts: Record<string, string> = { name: person.fullName };
  for (const field of LEAD_FIELDS) {
    const value = person.data[field]?.trim();
    if (value) {
      facts[field] = value.slice(0, 500);
    }
  }
  if (company?.domain && !facts.domain) {
    facts.domain = company.domain;
  }
  return facts;
};

const JSON_FENCE = /```json\s*([\s\S]*?)```/g;
const MAX_RESUMES = 3;

const textOf = (content: readonly BetaContentBlock[]): string =>
  content
    .map((b) => (b.type === "text" ? b.text : ""))
    .join("")
    .trim();

/** The last fenced JSON object in a reply, validated; undefined when there isn't a valid one. */
export const noteFromText = (
  text: string
): z.infer<typeof researchSchema> | undefined => {
  const blocks = [...text.matchAll(JSON_FENCE)];
  const last = blocks.at(-1)?.[1];
  if (!last) {
    return;
  }
  let value: unknown;
  try {
    value = JSON.parse(last);
  } catch (error) {
    value = { parseError: String(error) };
  }
  const parsed = researchSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

/**
 * The researcher that asks Claude with web search and web fetch.
 *
 * @remarks
 * A long server-side turn can stop with `pause_turn`; the conversation is sent back as it is so the
 * server resumes it. When the reply's JSON doesn't validate, one structured call (no tools) turns the
 * reply's text into the note.
 *
 * @param ask - The structured Claude call, for the fallback.
 * @param model - The model; `OUTBOUND_MODEL` or `claude-opus-5-5`.
 * @returns The researcher, or undefined without `ANTHROPIC_API_KEY`.
 */
export const claudeResearcher = (
  ask: AskClaude,
  model = process.env.OUTBOUND_MODEL || "claude-opus-5-5"
): Researcher | undefined => {
  if (!process.env.ANTHROPIC_API_KEY) {
    return;
  }
  const client = new Anthropic();
  return {
    async research({ company, person }) {
      const facts = leadFacts(company, person);
      const messages: BetaMessageParam[] = [
        {
          content: `Research this lead. What we already know: ${JSON.stringify(facts)}`,
          role: "user",
        },
      ];
      const converse = async (
        turn: number,
        spent: ResearchCost
      ): Promise<{ cost: ResearchCost; text: string }> => {
        const response = await client.beta.messages.create({
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          max_tokens: 16_000,
          messages,
          model,
          output_config: { effort: "medium" },
          system: SYSTEM,
          tools: [
            { max_uses: 3, name: "web_search", type: "web_search_20260209" },
            { max_uses: 3, name: "web_fetch", type: "web_fetch_20260209" },
          ],
        });
        const cost = addCost(spent, costOf(response.usage));
        if (response.stop_reason === "refusal") {
          throw new Error("Claude declined to research this lead");
        }
        if (response.stop_reason === "pause_turn" && turn < MAX_RESUMES) {
          messages.push({ content: response.content, role: "assistant" });
          return converse(turn + 1, cost);
        }
        return { cost, text: textOf(response.content) };
      };
      const { cost, text } = await converse(0, ZERO);
      let note = noteFromText(text);
      if (!note) {
        note = await ask({
          effort: "low",
          maxTokens: 8000,
          prompt: `Turn these research notes into the JSON object. Use null where a fact is missing.\n\n${text.slice(0, 20_000)}`,
          schema: researchSchema,
          system:
            "You restructure research notes into the given schema without adding facts.",
        });
      }
      return {
        cost,
        note: { ...note, researched_at: new Date().toISOString() },
      };
    },
  };
};

/**
 * Saves a note on the person.
 *
 * @param db - The database.
 * @param personId - The person.
 * @param note - The note.
 */
export const saveResearch = async (
  db: AgentDb,
  personId: number,
  note: ResearchNote
): Promise<void> => {
  await db
    .update(personTable)
    .set({ research: note })
    .where(eq(personTable.id, personId));
};
