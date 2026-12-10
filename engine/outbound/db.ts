import { eq, sql } from "drizzle-orm";
import {
  boolean,
  date,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import type { ResearchNote } from "#engine/outbound/research.js";
import type { AgentDb } from "#lib/grants/config.js";

/** A lane: LinkedIn through Unipile, cold email through Instantly, or X through Corsair's X plugin. */
export type Channel = "linkedin" | "email" | "x";

/** Where a touch is in its life: planned, approved, claimed, then sent, unknown, failed or skipped. */
export type TouchState =
  | "planned"
  | "approved"
  | "claimed"
  | "sent"
  | "unknown"
  | "failed"
  | "skipped";

/** What a touch does. */
export type TouchKind =
  | "resolve"
  | "visit"
  | "invite"
  | "inmail"
  | "inmail_paid"
  | "dm1"
  | "dm2"
  | "reply"
  | "withdraw"
  | "email_add"
  | "email_stop"
  | "x_dm1"
  | "x_dm2"
  | "x_reply"
  | "x_answer";

/** Where a touch's text came from. Only `template` text waits on the templates' `reviewed` flag. */
export type BodySource = "template" | "ai" | "human" | "fixed";

/** What the first profile read learned about a lead, kept on their LinkedIn enrollment. */
export interface ProfileFacts {
  /** The sender may InMail them (LinkedIn's own answer for this pair). */
  readonly canInmail?: boolean;
  readonly headline?: string;
  /** PENDING, IGNORED or WITHDRAWN when an invitation already existed. */
  readonly invite?: string;
  /**
   * When the profile last said our invite is still pending though the sent-invites list didn't have
   * it. The next look waits a day, so these invites don't use up the day's profile reads.
   */
  readonly inviteCheckedAt?: string;
  readonly network?: string;
  /** They accept messages from anyone: a Premium sender's InMail to them is free. */
  readonly openProfile?: boolean;
  /** X: they take DMs from the sender's account (X's `receives_your_dm` for this pair). */
  readonly xDmOpen?: boolean;
  /** X: when their newest post (replies included) went out. */
  readonly xLastPostAt?: string;
  /** X: the post a public reply answers, when their DMs are closed. */
  readonly xPost?: XPostFact;
  /** X: their newest original posts, newest first, for the drafts to read. */
  readonly xPosts?: readonly XPostFact[];
  /** X: `dm` when a DM goes first, `reply` when a public reply on `xPost` does. */
  readonly xRoute?: "dm" | "reply";
}

/** One X post as the engine keeps it. */
export interface XPostFact {
  readonly at: string;
  readonly id: string;
  readonly text: string;
}

/**
 * Premium features for a LinkedIn sender whose account has Premium. Each one is on by default.
 */
export interface PremiumFeatures {
  /** Credits never spent on the paid fallback. Default 3. */
  readonly inmail_reserve?: number;
  /** Tiers whose invites carry a note (300 characters on Premium). Default `["A"]`. */
  readonly note_tiers?: readonly string[];
  /** Message an Open Profile with a free InMail instead of inviting them. Default true. */
  readonly open_profile_inmail?: boolean;
  /** Days an invite waits unaccepted before the paid InMail. Default 10. */
  readonly paid_inmail_after_days?: number;
  /** Tiers that get one paid InMail when their invite sits unaccepted. Default `["A"]`; `[]` turns it off. */
  readonly paid_inmail_tiers?: readonly string[];
}

/** Where a person's time zone came from. `manual` survives a re-import. */
export type TimezoneSource = "location" | "hq" | "manual";

/**
 * When a sender may act.
 *
 * @remarks
 * In `lead` mode the hours and days are read in each lead's own time zone, so a touch goes out in
 * that person's working day. In `sender` mode they are read in the sender's time zone, as the engine
 * did before. Hours are a 24-hour `[start, end)` pair and may be fractional (9.5 is 09:30); days run
 * 1 (Monday) to 7 (Sunday).
 */
export interface SendWindow {
  readonly days?: readonly number[];
  readonly hours?: readonly [number, number];
  readonly mode?: "lead" | "sender";
}

/** A sender's own Cal.com calendar: their meetings with leads, and the link drafts offer. */
export interface SenderCal {
  /** The Corsair connection to read it on, e.g. `Account 2`. Unset: the default one. */
  readonly connection?: string;
  /** The event type drafts offer, as its link names it, e.g. `15min`. */
  readonly event: string;
  /** The Cal user id, which webhook deliveries name as the organizer. */
  readonly user_id: string;
  readonly username: string;
}

/** Per-sender settings kept as JSON on the sender row. */
export interface SenderConfig {
  /**
   * Minutes after its Slack post that a drafted answer to a lead's reply (`reply`, `x_answer`) goes
   * out on its own, when nobody reacted ❌ and nobody replied in its thread (the team 12-02: 60 on his
   * and the team's accounts; the team answers his own by hand). Unset: every answer waits for a ✅.
   */
  readonly answer_after_minutes?: number;
  /** Touch kinds that skip the approval queue. */
  readonly auto_approve?: readonly string[];
  /** Set on the sender whose Cal.com calendar leads book on (the team's). Everyone's drafts use it. */
  readonly cal?: SenderCal;
  /** Overrides for the ramp caps in caps.ts. */
  readonly caps?: Partial<
    Record<
      | "invites"
      | "invites7d"
      | "dms"
      | "reads"
      | "emailAdds"
      | "inmails7d"
      | "posts",
      number
    >
  >;
  /** The zone for a lead whose location and company HQ named none. */
  readonly default_lead_timezone?: string;
  /**
   * The metro this sender lives in, spelled as the leads' `metro` column spells it ("NYC"). Drafts to
   * leads in the same metro may offer a coffee in person (see `inPersonMetro` in copy/draft.ts).
   */
  readonly home_metro?: string;
  readonly inbox_id?: string;
  /** Lead personas this sender works first when leads are split across senders (see route.ts). */
  readonly personas?: readonly string[];
  readonly premium_features?: PremiumFeatures;
  /**
   * Where the sender went to school and the region it ties them to, e.g. `{ name: "State University",
   * region: "Texas" }`. Drafts to leads in that region may say so and offer a coffee next time the
   * sender is there (see `schoolTie` in copy/draft.ts).
   */
  readonly school?: { readonly name: string; readonly region: string };
  /**
   * The Slack channel id this sender's drafts, sent notices and notes go to (the team 11-27: one channel
   * per person, e.g. outbound-alex / outbound-sam). Unset: the review lane's channel.
   */
  readonly slack_channel?: string;
  /** Who the drafts speak as, e.g. "the founder, co-founder and CEO of Corsair". Defaults to the owner. */
  readonly voice?: string;
  readonly window?: SendWindow;
  /**
   * The sender whose tone and casing the drafts use, when it isn't this sender's own id: an X sender
   * `dev-x` writes as `dev` (see copy/voices.ts).
   */
  readonly writes_as?: string;
  /**
   * How answers to X replies go out. Unset: a person sends each one in the X app, because people reply
   * in X Chat, which is encrypted. `api`: the engine sends an approved answer, sealed with the person's
   * own key when their chat is encrypted (`xchat/send.py`, after they entered their PIN for sending).
   */
  readonly x_answers?: "api";
  /** An X sender's own user id, which its X Chat events and webhook events carry. */
  readonly x_user_id?: string;
}

const at = (name: string) => timestamp(name, { withTimezone: true });

/** Companies, one per domain. */
export const companyTable = pgTable("outbound_company", {
  createdAt: at("created_at").notNull(),
  domain: text("domain"),
  employees: integer("employees"),
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  stoppedAt: at("stopped_at"),
  stopReason: text("stop_reason"),
});

/** People to reach, with the CSV row they came from and their time zone. */
export const personTable = pgTable("outbound_person", {
  companyId: integer("company_id"),
  createdAt: at("created_at").notNull(),
  data: jsonb("data").$type<Record<string, string>>().notNull(),
  email: text("email"),
  firstName: text("first_name"),
  fullName: text("full_name").notNull(),
  id: serial("id").primaryKey(),
  linkedinSlug: text("linkedin_slug"),
  linkedinUrl: text("linkedin_url"),
  providerId: text("provider_id"),
  repliedAt: at("replied_at"),
  /** What the web says about their company and role, written once and reused by every draft. */
  research: jsonb("research").$type<ResearchNote>(),
  source: text("source"),
  stoppedAt: at("stopped_at"),
  stopReason: text("stop_reason"),
  tier: text("tier"),
  timezone: text("timezone"),
  timezoneSource: text("timezone_source").$type<TimezoneSource>(),
  title: text("title"),
  /** Their X handle, lowercase, without the @. */
  xHandle: text("x_handle"),
  /** Their X user id, learned on the first profile read. */
  xUserId: text("x_user_id"),
});

/**
 * One row per LinkedIn account (Unipile), email campaign (Instantly) or X account. An X sender's
 * `account_id` is the Corsair connection name, e.g. "Account 3".
 */
export const senderTable = pgTable("outbound_sender", {
  accountId: text("account_id"),
  campaignId: text("campaign_id"),
  channel: text("channel").$type<Channel>().notNull(),
  config: jsonb("config").$type<SenderConfig>().notNull(),
  createdAt: at("created_at").notNull(),
  enabled: boolean("enabled").notNull(),
  id: text("id").primaryKey(),
  nextActionAt: at("next_action_at"),
  owner: text("owner").notNull(),
  pausedUntil: at("paused_until"),
  pauseReason: text("pause_reason"),
  premium: boolean("premium").notNull(),
  rampStart: date("ramp_start", { mode: "string" }).notNull(),
  timezone: text("timezone").notNull(),
});

/** A person on one channel, worked by one sender. */
export const enrollmentTable = pgTable("outbound_enrollment", {
  channel: text("channel").$type<Channel>().notNull(),
  chatId: text("chat_id"),
  connectedAt: at("connected_at"),
  createdAt: at("created_at").notNull(),
  id: serial("id").primaryKey(),
  inmailAt: at("inmail_at"),
  invitedAt: at("invited_at"),
  leadId: text("lead_id"),
  personId: integer("person_id").notNull(),
  profile: jsonb("profile").$type<ProfileFacts>(),
  senderId: text("sender_id").notNull(),
  state: text("state").notNull(),
  stepDueAt: at("step_due_at"),
  stopReason: text("stop_reason"),
  updatedAt: at("updated_at").notNull(),
});

/** One planned action, claimed before it is sent and never resent automatically. */
export const touchTable = pgTable("outbound_touch", {
  approvedBy: text("approved_by"),
  /** What a draft leaned on, shown to the person who reviews it. */
  basis: text("basis"),
  body: text("body"),
  bodySource: text("body_source").$type<BodySource>(),
  claimedAt: at("claimed_at"),
  createdAt: at("created_at").notNull(),
  doneAt: at("done_at"),
  dueAt: at("due_at").notNull(),
  enrollmentId: integer("enrollment_id").notNull(),
  error: text("error"),
  id: serial("id").primaryKey(),
  idemKey: text("idem_key").notNull(),
  kind: text("kind").$type<TouchKind>().notNull(),
  result: jsonb("result"),
  senderId: text("sender_id").notNull(),
  state: text("state").$type<TouchState>().notNull(),
  /** Free times on the calendar that the text names (ISO), checked again before it goes out. */
  times: jsonb("times").$type<string[]>(),
});

/** Where a Slack review post stands: waiting on a person, decided, or reported back. */
export type ReviewState = "open" | "decided" | "reported";

/**
 * One Slack post that asks a person about touches: a draft, a batch of invites, or a reply to answer.
 *
 * @remarks
 * The post's thread is read on every tick for a ✅, a ❌ or a new text. `seen_reply_ts` is the newest
 * thread reply already acted on, so an edit is applied once.
 */
export const reviewTable = pgTable("outbound_review", {
  channel: text("channel").notNull(),
  createdAt: at("created_at").notNull(),
  id: serial("id").primaryKey(),
  kind: text("kind").$type<"touch" | "batch">().notNull(),
  seenReplyTs: text("seen_reply_ts"),
  state: text("state").$type<ReviewState>().notNull(),
  touchIds: jsonb("touch_ids").$type<number[]>().notNull(),
  ts: text("ts"),
  updatedAt: at("updated_at").notNull(),
});

/** Every reply, accept, bounce and engine decision, stored before it is acted on. */
export const eventTable = pgTable("outbound_event", {
  dedupeKey: text("dedupe_key"),
  error: text("error"),
  id: serial("id").primaryKey(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  personId: integer("person_id"),
  processedAt: at("processed_at"),
  receivedAt: at("received_at").notNull(),
  source: text("source").notNull(),
  type: text("type").notNull(),
});

/** Do-not-contact list, checked again right before every send. */
export const suppressionTable = pgTable("outbound_suppression", {
  createdAt: at("created_at").notNull(),
  kind: text("kind").$type<"email" | "domain" | "linkedin" | "x">().notNull(),
  reason: text("reason"),
  value: text("value").notNull(),
});

/** Daily counters per sender, keyed by the sender's local day. */
export const usageTable = pgTable("outbound_usage", {
  count: integer("count").notNull(),
  day: date("day", { mode: "string" }).notNull(),
  kind: text("kind").notNull(),
  senderId: text("sender_id").notNull(),
});

/**
 * Webhook events waiting for the engine: LinkedIn messages (Unipile) and X Chat activity (X), written
 * by the public receiver in `hooks/` through `outbound_ingest` and nothing else.
 *
 * @remarks
 * Only events about a lead of that sender are kept, so the senders' other conversations never reach
 * this table. X events carry no text: the engine reads the conversation itself. A Cal event is only a
 * booking's id, kept without saying whose it is: the engine reads the booking, and forgets it when it
 * isn't a lead's.
 */
export const inboundTable = pgTable("outbound_inbound", {
  attempts: integer("attempts").notNull(),
  error: text("error"),
  eventId: text("event_id").notNull(),
  id: serial("id").primaryKey(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  personId: integer("person_id"),
  processedAt: at("processed_at"),
  receivedAt: at("received_at").notNull(),
  retryAt: at("retry_at"),
  senderId: text("sender_id").notNull(),
  source: text("source").$type<"cal" | "unipile" | "x">().notNull(),
  type: text("type").notNull(),
});

/** Where a meeting stands. `wrong`: a person said it isn't this lead's, so it is never counted. */
export type MeetingStatus = "booked" | "cancelled" | "wrong";

/** How a booking was found to be a lead's. */
export type MatchedBy =
  | "email"
  | "company domain"
  | "full name"
  | "first name"
  | "hand";

/**
 * A lead's call on someone's calendar. One row per call: moving it changes its `uid` and times.
 *
 * @remarks
 * Bookings that aren't a lead's are never stored. Of a lead's, the email and notes they typed aren't.
 */
export const meetingTable = pgTable("outbound_meeting", {
  bookedAt: at("booked_at").notNull(),
  cancelledAt: at("cancelled_at"),
  createdAt: at("created_at").notNull(),
  endAt: at("end_at").notNull(),
  eventType: text("event_type"),
  /** The name it was booked under. */
  guestName: text("guest_name"),
  /** The sender whose calendar it is on. */
  hostId: text("host_id").notNull(),
  id: serial("id").primaryKey(),
  matchedBy: text("matched_by").$type<MatchedBy>().notNull(),
  movedAt: at("moved_at"),
  personId: integer("person_id").notNull(),
  /** The sender whose conversation led to it. */
  senderId: text("sender_id"),
  startAt: at("start_at").notNull(),
  status: text("status").$type<MeetingStatus>().notNull(),
  uid: text("uid").notNull(),
  updatedAt: at("updated_at").notNull(),
});

/**
 * Every message seen in a lead's conversation, both sides, however it was seen: a webhook, a read of the
 * chat, or an import.
 *
 * @remarks
 * Answers are written from this, because LinkedIn's chats can be read only about 100 times a day per
 * account. What the engine itself sent is in `outbound_touch`, and is added where this has no copy.
 */
export const messageTable = pgTable("outbound_message", {
  channel: text("channel").$type<"linkedin" | "x">().notNull(),
  chatId: text("chat_id"),
  fromThem: boolean("from_them").notNull(),
  id: serial("id").primaryKey(),
  messageId: text("message_id").notNull(),
  personId: integer("person_id").notNull(),
  seenAt: at("seen_at").notNull(),
  senderId: text("sender_id").notNull(),
  sentAt: at("sent_at").notNull(),
  text: text("text"),
  via: text("via").$type<"import" | "read" | "webhook">().notNull(),
});

/** Sync cursors, lifetime counters and the engine's lease. */
export const kvTable = pgTable("outbound_kv", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

export type CompanyRow = typeof companyTable.$inferSelect;
export type PersonRow = typeof personTable.$inferSelect;
export type SenderRow = typeof senderTable.$inferSelect;
export type EnrollmentRow = typeof enrollmentTable.$inferSelect;
export type TouchRow = typeof touchTable.$inferSelect;
export type ReviewRow = typeof reviewTable.$inferSelect;
export type InboundRow = typeof inboundTable.$inferSelect;
export type MessageRow = typeof messageTable.$inferSelect;
export type MeetingRow = typeof meetingTable.$inferSelect;

/**
 * Replaces a CHECK constraint with a wider one, once: a database whose constraint already allows
 * the new value is left alone, so the statement is safe to run on every start.
 *
 * @param table - The table.
 * @param name - The constraint's name (Postgres names an inline column check `<table>_<column>_check`).
 * @param check - The new condition.
 * @param added - The value it newly allows.
 * @returns One `DO` statement.
 */
const widenCheck = (
  table: string,
  name: string,
  check: string,
  added = "x"
): string =>
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '${name}'
        AND pg_get_constraintdef(oid) LIKE '%''${added}''%') THEN
      ALTER TABLE ${table} DROP CONSTRAINT IF EXISTS ${name};
      ALTER TABLE ${table} ADD CONSTRAINT ${name} CHECK (${check});
    END IF;
  END $$`;

/**
 * Stores one webhook event if it is about a lead, and says what it did: `stored`, `duplicate`,
 * `not_a_lead` or `unknown_account`.
 *
 * @remarks
 * The public receiver's database role may run this function and do nothing else. It runs as its owner,
 * so it fixes its search path. An account event (`account.…`) has no lead and is kept for its sender; so
 * is a Cal event, which is only the id of a booking on that sender's calendar.
 */
const INGEST_SQL = `CREATE OR REPLACE FUNCTION outbound_ingest(
    p_source text, p_event_id text, p_type text, p_account text,
    p_chat text, p_counterpart text, p_payload jsonb
  ) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $fn$
  DECLARE
    v_sender text;
    v_person integer;
  BEGIN
    IF p_source = 'unipile' THEN
      SELECT s.id INTO v_sender FROM public.outbound_sender s
      WHERE s.channel = 'linkedin' AND s.account_id = p_account;
    ELSIF p_source = 'x' THEN
      SELECT s.id INTO v_sender FROM public.outbound_sender s
      WHERE s.channel = 'x' AND s.config ->> 'x_user_id' = p_account;
    ELSIF p_source = 'cal' THEN
      SELECT s.id INTO v_sender FROM public.outbound_sender s
      WHERE s.config -> 'cal' ->> 'user_id' = p_account ORDER BY s.id LIMIT 1;
    END IF;
    IF v_sender IS NULL THEN
      RETURN 'unknown_account';
    END IF;
    IF p_type NOT LIKE 'account.%' AND p_source <> 'cal' THEN
      SELECT e.person_id INTO v_person
      FROM public.outbound_enrollment e
      JOIN public.outbound_person p ON p.id = e.person_id
      WHERE e.sender_id = v_sender
        AND ((p_chat IS NOT NULL AND e.chat_id = p_chat)
          OR (p_source = 'unipile' AND p.provider_id = p_counterpart)
          OR (p_source = 'x' AND p.x_user_id = p_counterpart))
      LIMIT 1;
      IF v_person IS NULL THEN
        RETURN 'not_a_lead';
      END IF;
    END IF;
    INSERT INTO public.outbound_inbound (source, event_id, type, sender_id, person_id, payload)
    VALUES (p_source, p_event_id, p_type, v_sender, v_person, p_payload)
    ON CONFLICT (source, event_id) DO NOTHING;
    RETURN CASE WHEN FOUND THEN 'stored' ELSE 'duplicate' END;
  END $fn$`;

/**
 * The outbound tables, one statement each because PGlite runs a single statement per call.
 *
 * @remarks
 * They mirror the engine's SQLite schema: timestamps are `timestamptz`, JSON is `jsonb`, and a
 * person carries the time zone derived at import.
 */
const SCHEMA_SQL = [
  `CREATE TABLE IF NOT EXISTS outbound_company (
    id serial PRIMARY KEY,
    domain text UNIQUE,
    name text NOT NULL,
    employees integer,
    stopped_at timestamptz,
    stop_reason text,
    created_at timestamptz NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS outbound_person (
    id serial PRIMARY KEY,
    company_id integer REFERENCES outbound_company(id),
    full_name text NOT NULL,
    first_name text,
    title text,
    email text UNIQUE,
    linkedin_url text,
    linkedin_slug text UNIQUE,
    provider_id text UNIQUE,
    tier text,
    source text,
    data jsonb NOT NULL DEFAULT '{}',
    timezone text,
    timezone_source text CHECK (timezone_source IN ('location', 'hq', 'manual')),
    replied_at timestamptz,
    stopped_at timestamptz,
    stop_reason text,
    created_at timestamptz NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS outbound_sender (
    id text PRIMARY KEY,
    channel text NOT NULL CHECK (channel IN ('linkedin', 'email', 'x')),
    owner text NOT NULL,
    account_id text UNIQUE,
    campaign_id text,
    timezone text NOT NULL,
    premium boolean NOT NULL DEFAULT false,
    ramp_start date NOT NULL,
    enabled boolean NOT NULL DEFAULT true,
    paused_until timestamptz,
    pause_reason text,
    next_action_at timestamptz,
    config jsonb NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS outbound_enrollment (
    id serial PRIMARY KEY,
    person_id integer NOT NULL REFERENCES outbound_person(id),
    channel text NOT NULL CHECK (channel IN ('linkedin', 'email', 'x')),
    sender_id text NOT NULL REFERENCES outbound_sender(id),
    state text NOT NULL,
    step_due_at timestamptz,
    invited_at timestamptz,
    connected_at timestamptz,
    chat_id text,
    lead_id text,
    stop_reason text,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (person_id, channel)
  )`,
  "CREATE INDEX IF NOT EXISTS outbound_enrollment_state_idx ON outbound_enrollment (state, step_due_at)",
  `CREATE TABLE IF NOT EXISTS outbound_touch (
    id serial PRIMARY KEY,
    enrollment_id integer NOT NULL REFERENCES outbound_enrollment(id),
    sender_id text NOT NULL REFERENCES outbound_sender(id),
    kind text NOT NULL,
    state text NOT NULL CHECK (state IN ('planned', 'approved', 'claimed', 'sent', 'unknown', 'failed', 'skipped')),
    body text,
    due_at timestamptz NOT NULL,
    approved_by text,
    claimed_at timestamptz,
    done_at timestamptz,
    result jsonb,
    error text,
    idem_key text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS outbound_touch_queue_idx ON outbound_touch (sender_id, state, due_at)",
  `CREATE TABLE IF NOT EXISTS outbound_event (
    id serial PRIMARY KEY,
    source text NOT NULL,
    type text NOT NULL,
    dedupe_key text UNIQUE,
    person_id integer REFERENCES outbound_person(id),
    payload jsonb NOT NULL DEFAULT '{}',
    received_at timestamptz NOT NULL,
    processed_at timestamptz,
    error text
  )`,
  "CREATE INDEX IF NOT EXISTS outbound_event_type_idx ON outbound_event (type, processed_at)",
  `CREATE TABLE IF NOT EXISTS outbound_suppression (
    kind text NOT NULL CHECK (kind IN ('email', 'domain', 'linkedin', 'x')),
    value text NOT NULL,
    reason text,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (kind, value)
  )`,
  `CREATE TABLE IF NOT EXISTS outbound_usage (
    sender_id text NOT NULL,
    day date NOT NULL,
    kind text NOT NULL,
    count integer NOT NULL DEFAULT 0,
    PRIMARY KEY (sender_id, day, kind)
  )`,
  `CREATE TABLE IF NOT EXISTS outbound_kv (
    key text PRIMARY KEY,
    value text NOT NULL
  )`,
  "ALTER TABLE outbound_enrollment ADD COLUMN IF NOT EXISTS inmail_at timestamptz",
  "ALTER TABLE outbound_enrollment ADD COLUMN IF NOT EXISTS profile jsonb",
  "ALTER TABLE outbound_person ADD COLUMN IF NOT EXISTS research jsonb",
  "ALTER TABLE outbound_touch ADD COLUMN IF NOT EXISTS body_source text",
  "ALTER TABLE outbound_touch ADD COLUMN IF NOT EXISTS basis text",
  `CREATE TABLE IF NOT EXISTS outbound_review (
    id serial PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('touch', 'batch')),
    channel text NOT NULL,
    ts text,
    touch_ids jsonb NOT NULL,
    state text NOT NULL CHECK (state IN ('open', 'decided', 'reported')),
    seen_reply_ts text,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS outbound_review_state_idx ON outbound_review (state)",
  // X lane (11-26): handles and ids on people, and 'x' allowed as a channel and a suppression kind.
  "ALTER TABLE outbound_person ADD COLUMN IF NOT EXISTS x_handle text",
  "ALTER TABLE outbound_person ADD COLUMN IF NOT EXISTS x_user_id text",
  "CREATE UNIQUE INDEX IF NOT EXISTS outbound_person_x_handle_key ON outbound_person (x_handle)",
  "CREATE UNIQUE INDEX IF NOT EXISTS outbound_person_x_user_id_key ON outbound_person (x_user_id)",
  widenCheck(
    "outbound_sender",
    "outbound_sender_channel_check",
    "channel IN ('linkedin', 'email', 'x')"
  ),
  widenCheck(
    "outbound_enrollment",
    "outbound_enrollment_channel_check",
    "channel IN ('linkedin', 'email', 'x')"
  ),
  widenCheck(
    "outbound_suppression",
    "outbound_suppression_kind_check",
    "kind IN ('email', 'domain', 'linkedin', 'x')"
  ),
  // Webhooks (12-03): the queue the public receiver writes to, and the only way it may write.
  `CREATE TABLE IF NOT EXISTS outbound_inbound (
    id serial PRIMARY KEY,
    source text NOT NULL CHECK (source IN ('unipile', 'x', 'cal')),
    event_id text NOT NULL,
    type text NOT NULL,
    sender_id text NOT NULL REFERENCES outbound_sender(id),
    person_id integer REFERENCES outbound_person(id),
    payload jsonb NOT NULL DEFAULT '{}',
    received_at timestamptz NOT NULL DEFAULT now(),
    processed_at timestamptz,
    retry_at timestamptz,
    attempts integer NOT NULL DEFAULT 0,
    error text,
    UNIQUE (source, event_id)
  )`,
  "CREATE INDEX IF NOT EXISTS outbound_inbound_waiting_idx ON outbound_inbound (id) WHERE processed_at IS NULL",
  INGEST_SQL,
  "REVOKE ALL ON FUNCTION outbound_ingest(text, text, text, text, text, text, jsonb) FROM PUBLIC",
  // Conversations (12-03): both sides of every lead's chat, so an answer is written from all of it.
  `CREATE TABLE IF NOT EXISTS outbound_message (
    id serial PRIMARY KEY,
    channel text NOT NULL CHECK (channel IN ('linkedin', 'x')),
    message_id text NOT NULL,
    sender_id text NOT NULL REFERENCES outbound_sender(id),
    person_id integer NOT NULL REFERENCES outbound_person(id),
    chat_id text,
    from_them boolean NOT NULL,
    text text,
    sent_at timestamptz NOT NULL,
    seen_at timestamptz NOT NULL,
    via text NOT NULL,
    UNIQUE (channel, sender_id, message_id)
  )`,
  "CREATE INDEX IF NOT EXISTS outbound_message_person_idx ON outbound_message (person_id, sender_id, sent_at)",
  // Meetings (12-03): leads' calls on the team's Cal.com calendar.
  `CREATE TABLE IF NOT EXISTS outbound_meeting (
    id serial PRIMARY KEY,
    uid text NOT NULL UNIQUE,
    person_id integer NOT NULL REFERENCES outbound_person(id),
    sender_id text REFERENCES outbound_sender(id),
    host_id text NOT NULL REFERENCES outbound_sender(id),
    event_type text,
    guest_name text,
    status text NOT NULL CHECK (status IN ('booked', 'cancelled', 'wrong')),
    matched_by text NOT NULL,
    start_at timestamptz NOT NULL,
    end_at timestamptz NOT NULL,
    booked_at timestamptz NOT NULL,
    moved_at timestamptz,
    cancelled_at timestamptz,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS outbound_meeting_person_idx ON outbound_meeting (person_id, start_at)",
  "ALTER TABLE outbound_touch ADD COLUMN IF NOT EXISTS times jsonb",
  widenCheck(
    "outbound_inbound",
    "outbound_inbound_source_check",
    "source IN ('unipile', 'x', 'cal')",
    "cal"
  ),
];

/** Every outbound table, children first, for a test that starts from nothing. */
export const OUTBOUND_TABLES = [
  "outbound_meeting",
  "outbound_message",
  "outbound_inbound",
  "outbound_review",
  "outbound_touch",
  "outbound_event",
  "outbound_enrollment",
  "outbound_usage",
  "outbound_suppression",
  "outbound_kv",
  "outbound_sender",
  "outbound_person",
  "outbound_company",
] as const;

const ready = new WeakMap<AgentDb, Promise<void>>();

/**
 * Creates the outbound tables once per database handle.
 *
 * @remarks
 * Every entry point calls this, so a CLI, a tool or a schedule can start on an empty database. A
 * failed attempt is forgotten so the next call tries again.
 *
 * @param db - The database.
 */
export const ensureOutboundSchema = (db: AgentDb): Promise<void> => {
  let pending = ready.get(db);
  if (!pending) {
    pending = SCHEMA_SQL.reduce<Promise<unknown>>(
      (previous, statement) =>
        previous.then(() => db.execute(sql.raw(statement))),
      Promise.resolve()
    ).then(() => undefined);
    pending.catch(() => ready.delete(db));
    ready.set(db, pending);
  }
  return pending;
};

/**
 * The rows of a raw `execute`, which postgres-js returns as an array and PGlite as `{ rows }`.
 *
 * @param result - What `db.execute` returned.
 * @returns The rows.
 */
export const rowsOf = <T>(result: unknown): T[] => {
  if (Array.isArray(result)) {
    return result as T[];
  }
  return ((result as { rows?: T[] } | undefined)?.rows ?? []) as T[];
};

export const getSender = async (
  db: AgentDb,
  id: string
): Promise<SenderRow | undefined> => {
  const [row] = await db
    .select()
    .from(senderTable)
    .where(eq(senderTable.id, id));
  return row;
};

export const getPerson = async (
  db: AgentDb,
  id: number
): Promise<PersonRow | undefined> => {
  const [row] = await db
    .select()
    .from(personTable)
    .where(eq(personTable.id, id));
  return row;
};

export const getCompany = async (
  db: AgentDb,
  id: number | null
): Promise<CompanyRow | undefined> => {
  if (id === null) {
    return;
  }
  const [row] = await db
    .select()
    .from(companyTable)
    .where(eq(companyTable.id, id));
  return row;
};

export const getEnrollment = async (
  db: AgentDb,
  id: number
): Promise<EnrollmentRow | undefined> => {
  const [row] = await db
    .select()
    .from(enrollmentTable)
    .where(eq(enrollmentTable.id, id));
  return row;
};

export const kvGet = async (
  db: AgentDb,
  key: string
): Promise<string | undefined> => {
  const [row] = await db
    .select({ value: kvTable.value })
    .from(kvTable)
    .where(eq(kvTable.key, key));
  return row?.value;
};

export const kvSet = async (
  db: AgentDb,
  key: string,
  value: string
): Promise<void> => {
  await db
    .insert(kvTable)
    .values({ key, value })
    .onConflictDoUpdate({ set: { value }, target: kvTable.key });
};

/** One event to store. */
export interface NewEvent {
  readonly at: Date;
  readonly dedupeKey?: string;
  readonly payload?: Record<string, unknown>;
  readonly personId?: number | null;
  readonly source: string;
  readonly type: string;
}

/**
 * Records an event once.
 *
 * @param db - The database.
 * @param e - The event.
 * @returns False when the dedupe key was already seen.
 */
export const recordEvent = async (
  db: AgentDb,
  e: NewEvent
): Promise<boolean> => {
  const rows = await db
    .insert(eventTable)
    .values({
      dedupeKey: e.dedupeKey ?? null,
      payload: e.payload ?? {},
      personId: e.personId ?? null,
      receivedAt: e.at,
      source: e.source,
      type: e.type,
    })
    .onConflictDoNothing({ target: eventTable.dedupeKey })
    .returning({ id: eventTable.id });
  return rows.length === 1;
};

/**
 * Sets fields on an enrollment and stamps `updated_at`.
 *
 * @param db - The database.
 * @param id - The enrollment.
 * @param fields - The fields to set.
 * @param now - The current time.
 */
export const setEnrollment = async (
  db: AgentDb,
  id: number,
  fields: Partial<Omit<EnrollmentRow, "id" | "updatedAt">>,
  now: Date
): Promise<void> => {
  await db
    .update(enrollmentTable)
    .set({ ...fields, updatedAt: now })
    .where(eq(enrollmentTable.id, id));
};

/**
 * The Slack channels senders post their drafts in (`config.slack_channel`), so the Slack bot can
 * treat a reaction or reply in any of them like one in the main outbound channel.
 *
 * @param db - The database.
 * @returns The channel ids, without duplicates.
 */
export const senderSlackChannels = async (db: AgentDb): Promise<string[]> => {
  const rows = await db
    .select({ config: senderTable.config })
    .from(senderTable);
  return [
    ...new Set(
      rows
        .map((r) => (r.config as SenderConfig | null)?.slack_channel)
        .filter((c): c is string => Boolean(c))
    ),
  ];
};
