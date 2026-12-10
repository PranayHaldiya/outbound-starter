import { FIRST_TOUCH_CONFIG, SEGMENT_NOTES } from "#engine/outbound/company.js";
import type { SenderRow } from "#engine/outbound/db.js";

/**
 * Which LinkedIn sender works which lead.
 *
 * @remarks
 * Peers answer peers: a founder writing to a founder or CEO, an engineer writing to a CTO or head of
 * engineering. Each sender lists the personas it prefers in `config.personas`; a lead goes to the
 * preferred sender with the most room this week, and to whichever sender has the most room when no
 * preferred one has any (or none prefers that persona). Enrollment still keeps one person per company
 * across every sender and channel, so two of us never write to the same team.
 */

/**
 * The segments you defined in `config/segments.json` (and `config/first-touch.json`), set on a lead by
 * `enroll --segment`. The segment picks the angle a draft takes; who sends is chosen at enrollment.
 */
export const SEGMENTS: readonly string[] = [
  ...new Set([
    ...Object.keys(SEGMENT_NOTES),
    ...Object.keys((FIRST_TOUCH_CONFIG ?? {}) as Record<string, unknown>),
  ]),
];

export type Segment = string;

/**
 * A lead's segment, when one was set at enrollment.
 *
 * @param data - The lead's data column.
 * @returns The segment, or undefined.
 */
export const segmentOf = (
  data: Readonly<Partial<Record<string, string>>>
): Segment | undefined => {
  const value = data.segment?.trim().toLowerCase();
  return SEGMENTS.find((s) => s === value);
};

/** A lead's role, read from their job title. */
export type Persona =
  | "founder"
  | "engineering"
  | "security"
  | "ops"
  | "product"
  | "gtm"
  | "other";

export const PERSONAS: readonly Persona[] = [
  "founder",
  "engineering",
  "security",
  "ops",
  "product",
  "gtm",
  "other",
];

const RULES: readonly (readonly [Persona, RegExp])[] = [
  [
    "founder",
    /\b(ceo|chief executive|co-?founder|founder|(?<!vice[\s-])president|owner|managing director|general manager)\b/i,
  ],
  [
    "engineering",
    /\b(cto|chief technology|engineering|engineer|developer|software|technical|architect|platform|devops|sre|infrastructure|data)\b/i,
  ],
  [
    "security",
    /\b(ciso|security|it|information technology|compliance|risk|privacy|systems)\b/i,
  ],
  [
    "ops",
    /\b(coo|chief operating|operating|operations|ops|revops|people|hr|finance|cfo|chief of staff|counsel|legal|admin)\b/i,
  ],
  ["product", /\b(product|cpo|design)\b/i],
  [
    "gtm",
    /\b(marketing|growth|sales|revenue|cro|cmo|business development|partnerships|customer)\b/i,
  ],
];

/**
 * A lead's persona from their job title. The first match wins, in the order founder, engineering,
 * security, ops, product, go-to-market, so "Co-founder and CTO" counts as a founder.
 *
 * @param title - The job title, or null.
 * @returns The persona, `other` when nothing matches.
 */
export const personaOf = (title: string | null | undefined): Persona => {
  const t = title ?? "";
  return RULES.find(([, re]) => re.test(t))?.[0] ?? "other";
};

/** One lead to place. */
export interface RouteLead {
  readonly id: number;
  readonly title: string | null;
}

/**
 * Splits leads across senders by persona and room.
 *
 * @param leads - Leads in the order they should be placed (best tier first).
 * @param senders - The senders that may take leads now.
 * @param room - How many more leads each sender can take, by sender id.
 * @returns Lead ids per sender id. Leads nobody has room for are left out.
 */
export const routeLeads = (
  leads: readonly RouteLead[],
  senders: readonly Pick<SenderRow, "config" | "id">[],
  room: ReadonlyMap<string, number>
): Map<string, number[]> => {
  const left = new Map(room);
  const out = new Map<string, number[]>(senders.map((s) => [s.id, []]));
  const mostRoom = (pool: readonly Pick<SenderRow, "id">[]) =>
    pool
      .filter((s) => (left.get(s.id) ?? 0) > 0)
      .sort((a, b) => (left.get(b.id) ?? 0) - (left.get(a.id) ?? 0))[0];
  for (const lead of leads) {
    const persona = personaOf(lead.title);
    const preferred = senders.filter((s) =>
      s.config.personas?.includes(persona)
    );
    const pick = mostRoom(preferred) ?? mostRoom(senders);
    if (!pick) {
      break;
    }
    out.get(pick.id)?.push(lead.id);
    left.set(pick.id, (left.get(pick.id) ?? 0) - 1);
  }
  return out;
};
