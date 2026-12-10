import { z } from "zod/v4";
import type { AskClaude } from "#engine/outbound/claude.js";
import { ClaudeAnswerError } from "#engine/outbound/claude.js";
import {
  BRIEF,
  COMPANY,
  fill,
  SEGMENT_NOTES,
} from "#engine/outbound/company.js";
import { withLearnedRules } from "#engine/outbound/copy/learned.js";
import {
  inSenderCase,
  voiceNotes,
  writerId,
} from "#engine/outbound/copy/voices.js";
import type {
  CompanyRow,
  PersonRow,
  ProfileFacts,
  SenderRow,
} from "#engine/outbound/db.js";
import type { ResearchNote } from "#engine/outbound/research.js";
import { segmentOf } from "#engine/outbound/route.js";

/**
 * Per-lead drafts. Each message is written for one person from their lead row, what the first profile
 * read learned, and the conversation so far, inside the rules below and the brief in `brief.ts`. A
 * person approves every draft before it goes out.
 */

/** What is being written. `dm1_existing` is DM 1 to someone who was already a connection. */
export type DraftKind =
  | "invite"
  | "dm1"
  | "dm1_existing"
  | "inmail"
  | "inmail_paid"
  | "dm2"
  | "reply"
  | "x_dm1"
  | "x_dm2"
  | "x_reply"
  | "x_answer";

/** Draft kinds that go out on X. */
const X_KINDS: ReadonlySet<DraftKind> = new Set([
  "x_dm1",
  "x_dm2",
  "x_reply",
  "x_answer",
]);

/** Draft kinds that answer what a lead wrote. */
const ANSWERS: ReadonlySet<DraftKind> = new Set(["reply", "x_answer"]);

/** One line of a conversation, oldest first. */
export interface ThreadLine {
  readonly fromThem: boolean;
  readonly text: string;
}

/**
 * What they wrote since our side last wrote: the messages one answer has to cover.
 *
 * @param lines - The conversation, oldest first.
 * @returns Their last messages, empty when ours is the last line.
 */
export const theirTurn = <T extends { readonly fromThem: boolean }>(
  lines: readonly T[]
): T[] => {
  const ours = lines.map((l) => l.fromThem).lastIndexOf(false);
  return lines.slice(ours + 1);
};

/** A call with the lead on someone's calendar. */
export interface CallFact {
  /** Someone else at the lead's company booked it. */
  readonly colleague?: boolean;
  /** Who it is with on our side, e.g. "the founder". */
  readonly host: string;
  readonly state: "booked" | "cancelled" | "past";
  /** In the lead's own time, e.g. "Fri, Dec 4 at 3:00 PM New York time". */
  readonly when: string;
}

/** When a call can be booked, in the lead's own time. */
export interface FreeTimes {
  readonly host: string;
  /** The booking link, e.g. `cal.com/dev/15min`. */
  readonly link: string;
  readonly times: readonly {
    /** ISO. */
    readonly at: string;
    /** "Fri, Dec 4" */
    readonly day: string;
    /** "3:00 PM" */
    readonly time: string;
  }[];
  /** Where the times are read, e.g. "New York". */
  readonly zone: string;
}

/** Everything a draft may draw on. */
export interface DraftInput {
  /** For an answer: a call they have, had or cancelled. */
  readonly call?: CallFact;
  readonly company: CompanyRow | undefined;
  /** For an answer: times a call can be booked, for when they ask for one. */
  readonly free?: FreeTimes;
  /** For a reply: how their last message was sorted, e.g. "interested: asks about pricing". */
  readonly intent?: string;
  readonly kind: DraftKind;
  readonly person: PersonRow;
  readonly profile?: ProfileFacts | null;
  /** The lead's research note; defaults to the one saved on the person. */
  readonly research?: ResearchNote | null;
  readonly sender: SenderRow;
  readonly thread?: readonly ThreadLine[];
}

/** A finished draft and the facts it leaned on, which the reviewer sees next to it. */
export interface Draft {
  readonly basis: string;
  readonly body: string;
  /** The free times it names (ISO), which have to be checked again before it goes out. */
  readonly times?: readonly string[];
}

/** A reviewer's reply to a draft, and what the draft is. */
export interface RevisionInput {
  /** A call they have, had or cancelled. */
  readonly call?: CallFact;
  /** The draft as it stands. */
  readonly current: string;
  readonly kind: DraftKind;
  /** Who it goes to, for example "Laurence Coman, COO at AVO". */
  readonly lead: string;
  /** The reviewer's reply: the new message itself, or what to change. */
  readonly note: string;
  readonly sender: SenderRow;
  /** For an answer: the conversation it answers, oldest first. */
  readonly thread?: readonly ThreadLine[];
}

/** The draft after a reviewer's reply. */
export interface Revision {
  readonly basis: string;
  readonly body: string;
  /** True when Claude rewrote the draft from a note; false when the reply was the message itself. */
  readonly rewritten: boolean;
}

/** A light rewording of a segment's fixed first message, so people don't all get the same words. */
export interface VaryInput {
  /** The fixed message, already addressed to them. */
  readonly base: string;
  /** The most characters the result may have. */
  readonly limit: number;
  /** Their first name as greeted in `base`, or "" when it greets nobody by name. */
  readonly name: string;
}

/** Writes one message. Throws when no usable draft came back. */
export interface Drafter {
  draft: (input: DraftInput) => Promise<Draft>;
  /** Applies a reviewer's reply: the reply itself when it is the message, else the draft rewritten as it asks. */
  revise?: (input: RevisionInput) => Promise<Revision>;
  /** Rewords a fixed first message lightly; the caller checks the result and keeps `base` when it fails. */
  vary?: (input: VaryInput) => Promise<string>;
}

/** The longest each kind may be, in characters. An invite note is held to the sender's own limit. */
export const DRAFT_LIMITS: Record<DraftKind, number> = {
  dm1: 600,
  dm1_existing: 600,
  dm2: 350,
  inmail: 800,
  inmail_paid: 800,
  invite: 300,
  reply: 700,
  x_answer: 700,
  x_dm1: 300,
  x_dm2: 350,
  x_reply: 320,
};

const TASKS: Record<DraftKind, string> = {
  dm1: "Write the first message to someone who just accepted the sender's connection invite: one easy question about them or their work that they can answer in a word (the brief's easy first question when it fits). Nothing about {company} or what the sender is building. Aim for under 150 characters.",
  dm1_existing:
    "Write a first message to someone who has been one of the sender's LinkedIn connections for a while. Don't thank them for connecting. One easy question about them or their work that they can answer in a word (the brief's easy first question when it fits). Nothing about {company} or what the sender is building. Aim for under 150 characters.",
  dm2: "The first message in the conversation got no answer. Write a short follow-up that says what {company} does in one sentence, close to the brief's one-liner, and makes the brief's offer. No pressure. Aim for under 250 characters.",
  inmail:
    "Write a first message to someone the sender is not connected to. It arrives as an InMail, so say who the sender is in a few words (their first name and role at {company}, from SENDER), then ask one easy question about them or their work that they can answer in a word. No pitch and nothing about what {company} does. Aim for under 200 characters.",
  inmail_paid:
    "Write a first message to someone the sender is not connected to. It arrives as an InMail, so say who the sender is in a few words (their first name and role at {company}, from SENDER), then ask one easy question about them or their work that they can answer in a word. No pitch and nothing about what {company} does. Don't mention any earlier invite. Aim for under 200 characters.",
  invite:
    "Write the note that goes with a LinkedIn connection invite: one short honest reason to connect, tied to them (a congrats, their role, what they build). Never say what the sender is building or anything about {company}, and no question. Aim for under 150 characters. When THREAD shows a message the sender already sent them, this invite follows that message, which got no answer: say in a few words that you sent them a note and would like to connect, and don't repeat what the note said.",
  reply:
    "Write the sender's answer to their latest message, the way they'd answer a friend: short and direct, using only facts from the brief. First respond to what they actually said: answer their question, help with what they asked for, or, for small talk like \"happy to connect\", reply in kind and ask one easy question about their work. Only when they answered the easy question, or asked what the sender does, say in one line what {company} does about it and make the brief's offer, or offer a quick call and say plainly what it is for, once. If they said no, thank them and leave it there. If their latest message only closes the loop (thanks, ok, an emoji, a goodbye, or confirming a call that is already booked) and asks nothing, set skip: true and write nothing: the conversation can end there.",
  x_answer:
    "Write the sender's DM answer on X to their latest message, the way they'd answer a friend: short and direct, using only facts from the brief. First respond to what they actually said: answer their question, help with what they asked for, or keep small talk light. Only when they asked what the sender does, or what they said fits the brief, say in one line what {company} does and make the brief's offer. If they're not interested, thank them and leave it there. If their latest message only closes the loop (thanks, ok, an emoji, a goodbye, or confirming a call that is already booked) and asks nothing, set skip: true and write nothing: the conversation can end there.",
  x_dm1:
    "Write a first DM on X to someone the sender has never written to. In a few words say what you noticed (what they build or post, from LEAD, PROFILE or RECENT POSTS), then ask one easy question about it that they'd enjoy answering. Ask for their view, don't pitch: nothing about {company}. Aim for under 220 characters.",
  x_dm2:
    "The first DM on X got no answer. Write a short follow-up that says what {company} does in one line, close to the brief's one-liner, and makes the brief's offer. No pressure. Aim for under 250 characters.",
  x_reply:
    "Don't write a comment: a person on the team writes it by hand from their own X account. Read REPLYING TO and decide whether it's worth a comment at all. Skip (skip: true) when the post isn't about their work, product or building, or when a stranger replying would feel odd: personal life, politics, grief, a joke you can't add to, a repost of someone else, crypto shilling. Otherwise answer in two short lines exactly like this, lowercase labels: \"why: <one line on why this post is worth a comment now>\" then \"angle: <one angle to take, a question or a specific take, never a finished comment>\". No pitch, nothing about {company}, no link.",
};

/**
 * What a draft may add when the lead lives in the sender's own metro (the team's call, 11-07: a demo in
 * person, over coffee or at their office, converts better than a call; the team lifted the 11-01 office
 * ban for this). the team asked on 11-11 for the first message after an accept to invite them to a coffee
 * too. An invite note, a first message to an old connection and an InMail stay as they are.
 */
const IN_PERSON: Partial<Record<DraftKind, (metro: string) => string>> = {
  dm1: (metro) =>
    `IN PERSON: The sender lives in the ${metro} area too. After the question, add one line inviting them to a coffee, close to "btw I saw you're in ${metro}, I'm also here. let's grab a coffee if you're free!" Saying you saw they're in ${metro} is fine here. Keep the question, and keep the whole message under 230 characters.`,
  dm2: (metro) =>
    `IN PERSON: The sender lives in the ${metro} area too. If THREAD shows the sender already offered a coffee, don't offer it again. Otherwise, after the line about {company} you may add one light line offering to show it in person over a coffee or at their office, such as "I'm in ${metro} too, happy to grab a coffee and show you sometime". An easy offer, not a question, and never more than one line.`,
  reply: (metro) =>
    `IN PERSON: The sender lives in the ${metro} area too. Where you would offer a quick chat, offer to show them in person instead, over a coffee or by stopping by their office ("I'm in ${metro} too, want to grab a coffee and I'll show you?"), with a call as the fallback if that's easier for them.`,
};

type School = NonNullable<SenderRow["config"]["school"]>;

/**
 * What a draft may add when the lead lives in the region of the sender's school (the team, 11-12: "I went to
 * State University" to Texas leads, and a coffee next time he's there). It is the reason to connect in the
 * invite note, a few words in an InMail, and a coffee line in DM 1, a follow-up or a reply.
 */
const SCHOOL_TIE: Partial<Record<DraftKind, (s: School) => string>> = {
  dm1: (s) =>
    `TIE: The sender went to ${s.name} and the lead is in ${s.region}. After the question, add one line close to "btw I went to ${s.name}, let's grab a coffee next time I'm in ${s.region}!" Keep the question, and keep the whole message under 230 characters.`,
  dm1_existing: (s) =>
    `TIE: The sender went to ${s.name} and the lead is in ${s.region}. After the question you may add one line offering a coffee next time the sender is in ${s.region}.`,
  dm2: (s) =>
    `TIE: The sender went to ${s.name} and the lead is in ${s.region}. If THREAD shows a coffee was already offered, don't offer it again. Otherwise, after the line about {company} you may add one light line offering a coffee next time the sender is in ${s.region}. An easy offer, not a question.`,
  inmail: (s) =>
    `TIE: The sender went to ${s.name} and the lead is in ${s.region}. When you say who the sender is, you may add that they went to ${s.name}, in a few words.`,
  inmail_paid: (s) =>
    `TIE: The sender went to ${s.name} and the lead is in ${s.region}. When you say who the sender is, you may add that they went to ${s.name}, in a few words.`,
  invite: (s) =>
    `TIE: The sender went to ${s.name} and the lead is in ${s.region}. Make that the one reason to connect, close to "hey {first name}, I went to ${s.name}, always good to know people in ${s.region}. would love to connect!" No congrats and no other reason.`,
  reply: (s) =>
    `TIE: The sender went to ${s.name} and the lead is in ${s.region}. Where you would offer a quick chat, offer a coffee next time the sender is in ${s.region}, with a call as the fallback.`,
};

/** Place names that count as being in a region, for regions a sender's school names. */
const REGION_PLACES: Readonly<Record<string, RegExp>> = {
  texas:
    /\b(texas|tx|austin|dallas|houston|san antonio|fort worth|plano|frisco|irving|el paso)\b/i,
};

const ESCAPE = /[.*+?^${}()|[\]\\]/g;

/**
 * The sender's school, when the lead lives in its region: the lead's metro or location, or their
 * company's HQ when neither is known.
 *
 * @returns The school, or undefined.
 */
export const schoolTie = (
  input: Pick<DraftInput, "person" | "sender">
): School | undefined => {
  const { school } = input.sender.config;
  if (!(school?.name.trim() && school.region.trim())) {
    return;
  }
  const { data } = input.person;
  const where =
    [data.metro, data.person_location].filter(Boolean).join(" | ") ||
    (data.company_hq ?? "");
  const region = school.region.trim();
  const places =
    REGION_PLACES[region.toLowerCase()] ??
    new RegExp(`\\b${region.replace(ESCAPE, "\\$&")}\\b`, "i");
  return places.test(where) ? school : undefined;
};

const RULES = `# Read them first
- Before writing, understand the person and the moment: who they are, what they're working on and care about now (LEAD, PROFILE, RECENT POSTS, RESEARCH), and, when THREAD has their messages, exactly what they said, what they asked for, and how they feel. Write to that, the way a thoughtful founder who read all of it would.
- Their words come first. If they asked something, answer it properly before anything else. If they asked for help or advice, give real, specific help. If they made small talk, keep it light. Match their energy: brief to brief, warm to warm, careful with worry or bad news.
- Mention {company} only when the task or a SEGMENT line calls for it at this step, or when they asked what the sender does. Never turn their question into a pitch.

# How you write
- Write the way the sender texts on LinkedIn: casual and warm, one person writing to a peer (a founder to a founder, an engineer to an engineer). In a first message (an invite note, a first DM, an InMail) a short greeting with their first name is fine, but don't make it a formula: often open straight on what you're reacting to. Once THREAD has messages, you're in a conversation: never greet again and don't open with their name, just carry on the way a person replies in a chat. Short sentences, fragments and contractions are fine, and so is one exclamation mark. It should read like the sender typed it on their phone for this one person.
- Keep it short: two or three sentences for a first message, one or two lines for a note or a follow-up. Far under the length you are given.
- Give at most one reason you're writing, and say it the way a person would ("congrats on the first human data for ATX-304!", "saw you're hiring a lot of engineers"). Pick the most specific real news in RESEARCH: founders get dozens of "congrats on the Series A" notes after a raise, so name the round only when it is the only news there is. Never summarize what their company does back to them ("Avo sells clinical AI to hospitals, so..."), never guess at their problems ("I'd guess security reviews come up a lot"), and skip the reason when the facts don't give a real one.
- Mention {company} only when the task says to, and then in one plain line close to the brief's one-liner: no feature lists, no second paragraph about the product. An invite note and a first message never say what the sender is building: nobody wants to connect with someone selling to them. When you name apps, pick ones they would use: Teams, Outlook and Gmail for older or enterprise-leaning companies, Slack and Notion for young startups.
- No sales language: no "teams like yours", "I work on", "reach out", "leverage", "streamline", "solution", "would you be open to", "in the next couple of weeks". Every message is written fresh for this person; don't reuse a stock sentence.
- Plain text only: no markdown, no emoji, no links except "{website}" or the booking link where the task, or a SEGMENT, CALL or FREE TIMES line, offers it, no em dashes.
- Use only facts from LEAD, PROFILE, RESEARCH, THREAD, a CALL or FREE TIMES line, and the brief. When a fact is missing, leave it out. Never guess a number, a name, a date or an event.
- Say nothing about where the sender lives, studied, travels or happens to be, and never suggest you share a city or scene with them ("other founders building in New York"), unless the prompt has an IN PERSON or TIE line. Then do only what that line allows.
- Write as the sender, in the first person, with no sign-off or name at the end: LinkedIn shows who wrote it.`;

const LEAD_FIELDS = [
  "job_title",
  "role",
  "company",
  "employees",
  "vertical",
  "industry",
  "metro",
  "person_location",
  "company_hq",
  "last_round",
  "last_round_date",
  "total_funding",
  "signals",
  "company_description",
  "headline",
  "persona",
  "post_snippet",
] as const;

const readingSchema = z.object({
  move: z
    .string()
    .describe(
      "What a thoughtful founder would do next with this person, in one line: answer their question first, match their energy, keep it to small talk, ask the step's question, or not write at all."
    ),
  said: z
    .string()
    .describe(
      "Only when THREAD has their messages: what their latest message says, what they ask for or want, and how they feel (excited, curious, polite small talk, unsure, skeptical, busy, annoyed). Otherwise n/a."
    ),
  who: z
    .string()
    .describe(
      "Who they are and what they care about right now, from LEAD, PROFILE, RECENT POSTS and RESEARCH, in one or two plain lines. Say what is unknown instead of guessing."
    ),
});

const answerSchema = z.object({
  basis: z
    .string()
    .describe(
      "The facts the message leans on, in a few words, for the person who reviews it."
    ),
  message: z
    .string()
    .describe(
      "The message, exactly as it should be sent. Empty only when skip is true."
    ),
  reading: readingSchema.describe(
    "Read them before you write: fill this first and write the message from it."
  ),
  skip: z
    .boolean()
    .describe(
      "True only when the right move is not to write at all: a public reply to a post that isn't about their work or that a stranger shouldn't answer, or an answer when their latest message only closes the loop (thanks, ok, sounds good, an emoji, a goodbye, or confirming a call that is already booked) and asks nothing."
    ),
});

/** The same, for an answer that may name a free time. */
const timedAnswerSchema = answerSchema.extend({
  times: z
    .array(z.string())
    .describe(
      'Every FREE TIME the message names, as "Fri, Dec 4, 3:00 PM". Empty when it names none.'
    ),
});

/** What the second read of a draft found. */
const reviewSchema = z.object({
  message: z
    .string()
    .describe(
      "When verdict is rewrite: the better message, exactly as it should be sent. Otherwise the draft unchanged."
    ),
  problems: z
    .array(z.string())
    .describe("Each problem in a few words; empty when there are none."),
  verdict: z.enum(["send", "rewrite"]),
});

const REVIEW_RULES = `# Second read
You are the founder about to send this. Read the draft against everything above, as the person receiving it would read it, and fix it if any of these is true:
- It doesn't answer or even acknowledge what they just said or asked, or it answers a different question.
- It pitches, names {company} or drops a link or code when they didn't ask about it and the task or SEGMENT line doesn't call for it here. When they asked for help, it must help first.
- Its tone doesn't match theirs: too eager for small talk, too casual for a serious or worried message, cheerful at bad news.
- It sounds written by a tool: generic praise ("love that", "that's awesome", "great work") with nothing specific behind it, repeating their product or post back to them, filler ("just wanted to", "hope you're well"), two or more questions, a list, or words a founder wouldn't type to a peer on their phone.
- It claims or implies something not in LEAD, PROFILE, RECENT POSTS, RESEARCH, THREAD, a CALL or FREE TIMES line, or the brief.
When none is true, answer send with the draft unchanged. A rewrite keeps the sender's casing and voice, every rule above, any time the draft names, and the length limit.`;

const revisionSchema = z.object({
  basis: z
    .string()
    .describe("What changed, in a few words, for the person who reviews it."),
  message: z
    .string()
    .describe(
      "The message exactly as it should be sent: the reply itself for a replacement, the rewritten draft for an instruction."
    ),
  mode: z
    .enum(["replacement", "instruction"])
    .describe(
      "replacement: the reply is the whole message to send. instruction: the reply says what to change in the draft."
    ),
});

const REVISE_RULES = `# Revising a draft
A reviewer on the team answered the draft. Decide which kind of answer it is:
- replacement: the answer is itself the whole message to send, written to the lead. Copy it as written.
- instruction: the answer says what to change ("don't say what {company} does", "shorter", "mention Teams and Outlook"). Rewrite the draft so it does exactly that, and keep what the note doesn't touch. Where the note and the brief disagree, follow the note, but still keep the "Never say" list, the length limit and the rules on how you write.`;

const TEMPLATE_LEFTOVER = /\{\{|\}\}/;
const EM_DASH = /—/;

/** The kind a planned touch is written as. */
export const draftKindFor = (
  kind: Exclude<DraftKind, "dm1_existing">,
  alreadyConnected: boolean
): DraftKind => (kind === "dm1" && alreadyConnected ? "dm1_existing" : kind);

/** The limit for one draft: the kind's, or the invite note limit of the sender's plan. */
export const limitFor = (kind: DraftKind, sender: SenderRow): number => {
  if (kind !== "invite") {
    return DRAFT_LIMITS[kind];
  }
  return sender.premium ? 300 : 200;
};

const X_RULES = `# On X
- This goes out on X (Twitter), not LinkedIn: where the rules above say LinkedIn, read X. In a first DM a greeting with their first name is fine but not required; in a conversation (THREAD has messages) never greet again or open with their name. A public reply starts with what you're reacting to, never their name.
- A DM is plain text the sender typed. A public reply is read by everyone who sees the post: no link, no product, no offer.`;

const X_LINK = /https?:\/\/|\b[a-z0-9-]+\.(?:com|dev|ai|io|co|app|so|xyz)\b/i;
const COMPANY_WORD = new RegExp(
  COMPANY.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
  "i"
);

const voiceOf = (sender: SenderRow): string =>
  sender.config.voice ?? `${sender.owner}, at ${COMPANY.name}`;

/**
 * The metro a sender and a lead share, when the sender has one set (`config.home_metro`) and the lead's
 * `metro` column names the same one. Case and spacing don't matter.
 *
 * @returns The sender's metro as configured, or undefined when they don't share one.
 */
export const inPersonMetro = (
  input: Pick<DraftInput, "person" | "sender">
): string | undefined => {
  const home = input.sender.config.home_metro?.trim();
  const lead = input.person.data.metro?.trim();
  return home && lead && home.toLowerCase() === lead.toLowerCase()
    ? home
    : undefined;
};

/** The system prompt: who writes, the brief, the shared rules, this sender's tone, and any style variant. */
const systemFor = (
  sender: SenderRow,
  style: string,
  kind?: DraftKind
): string => {
  const notes = voiceNotes(writerId(sender));
  const onX = kind !== undefined && X_KINDS.has(kind);
  const what = onX ? "X (Twitter) DMs and replies" : "LinkedIn messages";
  return `You write ${what} for ${voiceOf(sender)}, one at a time.\n\n${BRIEF}\n${RULES}${onX ? `\n\n${X_RULES}` : ""}${notes ? `\n\n# How ${sender.owner} writes (tone only, never copy these lines)\n${notes}` : ""}${style ? `\n\n# Style\n${style}` : ""}`;
};

const leadFacts = (input: DraftInput): Record<string, string> => {
  const facts: Record<string, string> = {
    first_name: input.person.firstName ?? input.person.fullName,
  };
  for (const field of LEAD_FIELDS) {
    const value = input.person.data[field]?.trim();
    if (value) {
      facts[field] = value.slice(0, 600);
    }
  }
  if (!facts.company && input.company?.name) {
    facts.company = input.company.name;
  }
  if (!facts.job_title && input.person.title) {
    facts.job_title = input.person.title;
  }
  return facts;
};

/**
 * Checks a draft against the rules a program can check.
 *
 * @returns What is wrong, or undefined when it may go to review.
 */
export const draftProblem = (
  body: string,
  limit: number,
  kind?: DraftKind
): string | undefined => {
  if (kind === "x_reply" && X_LINK.test(body)) {
    return "a public reply has a link";
  }
  if (kind === "x_reply" && COMPANY_WORD.test(body)) {
    return `a public reply names ${COMPANY.name}`;
  }
  if (!body.trim()) {
    return "it is empty";
  }
  if (body.length > limit) {
    return `it is ${body.length} characters; the limit is ${limit}`;
  }
  if (TEMPLATE_LEFTOVER.test(body)) {
    return "it still has a {{placeholder}}";
  }
  if (EM_DASH.test(body)) {
    return "it uses an em dash";
  }
};

/** What a draft has to know about a call, which no task or segment line does. */
const callText = (call: CallFact, sender: SenderRow): string => {
  const host = call.host === sender.owner ? "the sender" : call.host;
  const who = call.colleague ? "Someone else at their company" : "They";
  const over = "Where TASK or SEGMENT says otherwise, follow this line.";
  switch (call.state) {
    case "booked":
      return `CALL BOOKED: ${who} booked a call with ${host} for ${call.when}. Never offer a call, a time or a booking link now. Answer what they wrote. When they mention the call or only say thanks, you may confirm the day and time in a few words; otherwise leave it out. Promise nothing about the call: not what it will cover, nor that anyone will be told something or send something. ${over}`;
    case "past":
      return `CALL HAD: ${who} had a call booked with ${host} for ${call.when}, which is over. You don't know whether it happened or what was said, so say nothing about either, and don't offer a call or a booking link unless they ask to talk. ${over}`;
    default:
      return `CALL CANCELLED: ${who} had a call booked with ${host} for ${call.when}, and it was cancelled. Don't bring it up and don't push for another. If they want a new time, give the booking link. ${over}`;
  }
};

const timeLabel = (t: FreeTimes["times"][number]): string =>
  `${t.day}, ${t.time}`;

const freeText = (free: FreeTimes, sender: SenderRow): string => {
  const host = free.host === sender.owner ? "the sender" : free.host;
  const days = new Map<string, string[]>();
  for (const t of free.times) {
    days.set(t.day, [...(days.get(t.day) ?? []), t.time]);
  }
  const lines = [...days].map(
    ([day, times]) => `- ${day}: ${times.join(", ")}`
  );
  return `FREE TIMES for a call with ${host}, in ${free.zone} time (theirs):\n${lines.join("\n")}\nUse these only when they asked for a time, named one, or said yes to a call. Then name one or two that fit what they said, say it's ${free.zone} time, and give ${free.link} to book it, since a time is theirs only once they book there. Never name a time that isn't listed, and never say one is booked or held. In every other message name no times.`;
};

/** The free times a draft may name: none for someone who has a call coming up. */
const freeFor = ({ call, free }: DraftInput): FreeTimes | undefined =>
  call?.state === "booked" ? undefined : free;

/** What an answer has to know about calls. */
const callParts = (input: DraftInput): string[] => {
  const free = freeFor(input);
  return [
    ...(input.call ? [callText(input.call, input.sender)] : []),
    ...(free ? [freeText(free, input.sender)] : []),
  ];
};

const threadText = (thread: readonly ThreadLine[]): string => {
  const lines = thread
    .slice(-40)
    .map((l) => `${l.fromThem ? "THEM" : "SENDER"}: ${l.text.slice(0, 1500)}`);
  return `THREAD (oldest first):\n${lines.join("\n")}`;
};

/**
 * The prompt for one draft.
 *
 * @param input - The lead, the sender and the kind.
 * @returns The system prompt and the user message.
 */
export const draftPrompt = (
  input: DraftInput,
  style = ""
): { prompt: string; system: string } => {
  const limit = limitFor(input.kind, input.sender);
  const system = systemFor(input.sender, style, input.kind);
  const parts = [
    `TASK: ${TASKS[input.kind]} At most ${limit} characters.`,
    `SENDER: ${voiceOf(input.sender)}`,
    `LEAD: ${JSON.stringify(leadFacts(input))}`,
  ];
  if (input.profile?.headline) {
    parts.push(`PROFILE: headline "${input.profile.headline.slice(0, 300)}"`);
  }
  if (X_KINDS.has(input.kind) && input.profile?.xPosts?.length) {
    const posts = input.profile.xPosts
      .slice(0, 5)
      .map((p) => `- ${p.at.slice(0, 10)}: ${p.text.slice(0, 280)}`);
    parts.push(`RECENT POSTS (theirs, newest first):\n${posts.join("\n")}`);
  }
  if (input.kind === "x_reply" && input.profile?.xPost) {
    const p = input.profile.xPost;
    parts.push(
      `REPLYING TO (their post, ${p.at.slice(0, 10)}): ${p.text.slice(0, 600)}`
    );
  }
  const research = input.research ?? input.person.research;
  if (research) {
    const {
      email_first_line: _line,
      sources: _sources,
      researched_at: _at,
      ...facts
    } = research;
    parts.push(`RESEARCH: ${JSON.stringify(facts).slice(0, 2500)}`);
  }
  if (input.thread?.length) {
    parts.push(threadText(input.thread));
  }
  const unanswered = ANSWERS.has(input.kind)
    ? theirTurn(input.thread ?? []).length
    : 0;
  if (unanswered > 1) {
    parts.push(
      `They wrote ${unanswered} messages since the sender last wrote: the last ${unanswered} THEM lines. Read them together and answer them in one message, taking up what matters in all of them, not only the last.`
    );
  }
  if (input.intent) {
    parts.push(`WHAT THEY WROTE LAST WAS SORTED AS: ${input.intent}`);
  }
  const segment = segmentOf(input.person.data);
  const segmentNote = segment
    ? SEGMENT_NOTES[segment]?.[input.kind]
    : undefined;
  if (segmentNote) {
    parts.push(segmentNote);
  }
  parts.push(...callParts(input));
  const metro = inPersonMetro(input);
  const inPerson = metro ? IN_PERSON[input.kind]?.(metro) : undefined;
  if (inPerson) {
    parts.push(inPerson);
  }
  const school = metro ? undefined : schoolTie(input);
  const tie = school ? SCHOOL_TIE[input.kind]?.(school) : undefined;
  if (tie) {
    parts.push(tie);
  }
  return { prompt: parts.join("\n\n"), system };
};

/**
 * The drafter that asks Claude, with one more try when the first draft breaks a checkable rule.
 *
 * @param ask - The Claude call.
 * @param style - Extra style rules, for trying a variant against the default.
 * @returns The drafter.
 */
/** The reviewer's "Based on" line: the facts the draft leaned on, then how it read the person. */
const basisWithReading = (answer: {
  basis: string;
  reading?: { move: string; said: string };
}): string => {
  const r = answer.reading;
  if (!r) {
    return answer.basis.trim();
  }
  const said = r.said === "n/a" ? "" : `${r.said} `;
  return `${answer.basis.trim()} Read: ${said}${r.move}`;
};

/** The drafter read the lead and decided the right move is not to write (e.g. a public reply that doesn't fit). */
export class DraftDeclined extends Error {}

const VARY_SYSTEM = `You reword one short message a founder sends to another founder, so each person gets slightly different words instead of an identical copy.

Keep the meaning and every part of the message, in the same order, including any question it asks. Greet them by the first name given, or with no name when none is given.

Change only small things: the greeting, word order, a synonym here and there, an exclamation mark or not. Add nothing: no compliments, no facts about them or their company, no product, no links, no emoji, no em dashes. Keep it casual, all lowercase, one line, the way someone types a quick DM. Never longer than the character limit.`;

/** One of these goes with each rewording, so people don't all get the same new words either. */
const VARY_HINTS = [
  "Start with hey.",
  "Start with hi.",
  "Start with the name and no greeting word.",
  "Use a different word for the main verb.",
  "Change the order of the opening words.",
  "End without an exclamation mark.",
  "Keep the wording close to the original.",
];

const hintsFor = (random: () => number): string =>
  [0, 1]
    .map(() => VARY_HINTS[Math.floor(random() * VARY_HINTS.length)])
    .filter((h, i, all) => h && all.indexOf(h) === i)
    .join(" ");

const varySchema = z.object({
  message: z.string().describe("The reworded message, one line."),
});

type Answer = z.infer<typeof answerSchema> & { times?: string[] };

/** The free times an answer names, as ISO, or what is wrong with them. */
const namedTimes = (
  answer: Answer,
  free: FreeTimes | undefined
): { problem?: string; times: string[] } => {
  const at = new Map(free?.times.map((t) => [timeLabel(t), t.at]) ?? []);
  const named = answer.times ?? [];
  return named.every((t) => at.has(t))
    ? { times: named.flatMap((t) => at.get(t) ?? []) }
    : { problem: "it names a time that isn't one of FREE TIMES", times: [] };
};

/**
 * Kinds the drafter may decline: a public comment that shouldn't be written, and an answer to a message
 * that only closes the loop (the team ❌'d three such answers, 12-04 and 12-08; Pranshu got two
 * confirmations of the same call, 12-10).
 */
const SKIPPABLE: ReadonlySet<DraftKind> = new Set([
  "x_reply",
  "reply",
  "x_answer",
]);

const GREETING = /^(?:hey|hi|hello|yo)(?:\s+there)?[\s,!]+/i;
const SPACES = /\s+/;
const LEAD_PUNCTUATION = /^[\s,!.]+/;

/**
 * An answer inside a conversation starts mid-chat: a leading "hey <name>," is cut (the team, 12-10: "every
 * message is starting with hey ___, feels so unnatural").
 */
export const withoutGreeting = (
  body: string,
  firstName: string | null | undefined
): string => {
  const greeted = GREETING.exec(body);
  if (!greeted) {
    return body;
  }
  let rest = body.slice(greeted[0].length);
  const name = firstName?.trim().split(SPACES)[0]?.toLowerCase();
  if (name && rest.toLowerCase().startsWith(name)) {
    rest = rest.slice(name.length).replace(LEAD_PUNCTUATION, "");
  }
  return rest.trim() ? rest.trim() : body;
};

/** An answer as a draft, and what is wrong with it. Throws when the drafter chose not to write. */
const checkedDraft = (
  answer: Answer,
  input: DraftInput,
  check: (body: string) => string | undefined
): Draft & { problem?: string } => {
  if (answer.skip && SKIPPABLE.has(input.kind)) {
    throw new DraftDeclined(
      `not writing: ${answer.reading?.move ?? answer.basis}`.slice(0, 300)
    );
  }
  const written = answer.message.trim();
  const body = inSenderCase(
    writerId(input.sender),
    ANSWERS.has(input.kind) && input.thread?.some((l) => !l.fromThem)
      ? withoutGreeting(written, input.person.firstName)
      : written
  );
  const { problem, times } = namedTimes(answer, freeFor(input));
  return {
    basis: basisWithReading(answer),
    body,
    problem: check(body) ?? problem,
    ...(times.length ? { times } : {}),
  };
};

const BOOKING_LINK = /cal\.com\//i;

/** An answer to someone who has a call coming up never carries a booking link. */
const callProblem = (
  body: string,
  call: CallFact | undefined
): string | undefined =>
  call?.state === "booked" && BOOKING_LINK.test(body)
    ? "it has a booking link, and they already have a call booked"
    : undefined;

/** Every prompt the drafter sends names your company and website from `config/company.json`. */
const withCompany =
  (ask: AskClaude): AskClaude =>
  (req) =>
    ask({ ...req, prompt: fill(req.prompt), system: fill(req.system) });

export const claudeDrafter = (
  rawAsk: AskClaude,
  style = "",
  options: { learned?: () => string; review?: boolean } = {}
): Drafter => {
  const ask = withCompany(rawAsk);
  return {
    draft(input) {
      const limit = limitFor(input.kind, input.sender);
      const { prompt, system: base } = draftPrompt(input, style);
      const system = withLearnedRules(base, options.learned?.());
      const check = (body: string) =>
        draftProblem(body, limit, input.kind) ?? callProblem(body, input.call);
      const attempt = async (feedback?: string): Promise<Draft> => {
        const answer: Answer = await ask({
          effort: "medium",
          maxTokens: 16_000,
          prompt: feedback ? `${prompt}\n\n${feedback}` : prompt,
          schema: freeFor(input) ? timedAnswerSchema : answerSchema,
          system,
        });
        const { problem, ...draft } = checkedDraft(answer, input, check);
        if (problem && feedback) {
          throw new ClaudeAnswerError(`the draft failed a check: ${problem}`);
        }
        if (problem) {
          return attempt(
            `Your last draft was rejected because ${problem}. Write it again.`
          );
        }
        return options.review ? await secondRead(draft) : draft;
      };
      // One more read as the person receiving it; a rewrite that breaks a checkable rule is dropped.
      const secondRead = async (draft: Draft): Promise<Draft> => {
        try {
          const review = await ask({
            effort: "medium",
            maxTokens: 8000,
            prompt: `${prompt}\n\n# Draft\n${draft.body}`,
            schema: reviewSchema,
            system: `${system}\n\n${REVIEW_RULES}`,
          });
          if (review.verdict !== "rewrite") {
            return draft;
          }
          const body = inSenderCase(
            writerId(input.sender),
            review.message.trim()
          );
          if (check(body)) {
            return draft;
          }
          return {
            ...draft,
            basis: `${draft.basis} Rewritten on a second read: ${review.problems.join("; ")}`,
            body,
          };
        } catch {
          return draft;
        }
      };
      return attempt();
    },
    async revise(input) {
      const limit = limitFor(input.kind, input.sender);
      const system = `${withLearnedRules(systemFor(input.sender, style, input.kind), options.learned?.())}\n\n${REVISE_RULES}`;
      const thread = input.thread?.length
        ? `\n\n${threadText(input.thread)}`
        : "";
      const call = input.call
        ? `\n\n${callText(input.call, input.sender)}`
        : "";
      const prompt = `LEAD: ${input.lead}\nKIND: ${input.kind}, at most ${limit} characters.${call}${thread}\n\n# Current draft\n${input.current}\n\n# Reviewer's answer\n${input.note}`;
      const attempt = async (feedback?: string): Promise<Revision> => {
        const answer = await ask({
          effort: "medium",
          maxTokens: 16_000,
          prompt: feedback ? `${prompt}\n\n${feedback}` : prompt,
          schema: revisionSchema,
          system,
        });
        if (answer.mode === "replacement") {
          return {
            basis: answer.basis.trim(),
            body: inSenderCase(writerId(input.sender), input.note.trim()),
            rewritten: false,
          };
        }
        const body = inSenderCase(
          writerId(input.sender),
          answer.message.trim()
        );
        const problem = draftProblem(body, limit, input.kind);
        if (problem && feedback) {
          throw new ClaudeAnswerError(`the rewrite failed a check: ${problem}`);
        }
        if (problem) {
          return attempt(
            `Your last rewrite was rejected because ${problem}. Write it again.`
          );
        }
        return { basis: answer.basis.trim(), body, rewritten: true };
      };
      return await attempt();
    },
    async vary(input) {
      const answer = await ask({
        effort: "low",
        maxTokens: 2000,
        prompt: `Message: ${input.base}\nFirst name: ${input.name || "(none)"}\nCharacter limit: ${input.limit}\nFor this one: ${hintsFor(Math.random)}`,
        schema: varySchema,
        system: VARY_SYSTEM,
      });
      return answer.message.trim();
    },
  };
};
