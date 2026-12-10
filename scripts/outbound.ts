import { writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { parseArgs } from "node:util";
import { and, eq, gte, ilike, inArray, or, type SQL, sql } from "drizzle-orm";
import {
  buildOutboundDeps,
  loadOutboundConfig,
  modelBackend,
  outboundMcp,
  slackMcp,
} from "#engine/outbound/build.js";
import { unipileCalls } from "#engine/outbound/channels/calls.js";
import { COMPANY } from "#engine/outbound/company.js";
import {
  claudeDrafter,
  type DraftKind,
  limitFor,
} from "#engine/outbound/copy/draft.js";
import {
  companyTable,
  enrollmentTable,
  ensureOutboundSchema,
  getCompany,
  getSender,
  inboundTable,
  kvGet,
  kvSet,
  meetingTable,
  type PersonRow,
  personTable,
  type SenderConfig,
  type SenderRow,
  senderTable,
  suppressionTable,
} from "#engine/outbound/db.js";
import type { Deps } from "#engine/outbound/engine/deps.js";
import {
  inboundWaiting,
  LINKEDIN_HOOKS_SINCE,
  webhooksCover,
} from "#engine/outbound/engine/inbound.js";
import {
  applyBooking,
  calHosts,
  dropMeeting,
  leadsBooked,
} from "#engine/outbound/engine/meetings.js";
import { premiumOf, redraftPlanned } from "#engine/outbound/engine/plan.js";
import { stopPerson } from "#engine/outbound/engine/stop.js";
import { tick } from "#engine/outbound/engine/tick.js";
import { rereadSealed } from "#engine/outbound/engine/xinbox.js";
import {
  enroll,
  enrollAcrossSenders,
  enrollCapacity,
} from "#engine/outbound/enroll.js";
import {
  importCsv,
  linkedinSlug,
  setPersonTimezone,
  xHandle,
} from "#engine/outbound/importer.js";
import { claudeSorter, redraftAnswers } from "#engine/outbound/replies.js";
import { saveResearch } from "#engine/outbound/research.js";
import {
  alertRunFailure,
  buildDigest,
} from "#engine/outbound/review/alerts.js";
import {
  refreshPosts,
  retirePosts,
  reviewStep,
} from "#engine/outbound/review/slack.js";
import { approve, editBody, pending, reject } from "#engine/outbound/review.js";
import { PERSONAS, SEGMENTS, type Segment } from "#engine/outbound/route.js";
import { screenPeople } from "#engine/outbound/screen.js";
import { formatStatus, outboundStatus } from "#engine/outbound/status.js";
import { loadTemplates } from "#engine/outbound/templates.js";
import {
  addDays,
  inSeries,
  isTimeZone,
  randomBetween,
} from "#engine/outbound/time.js";
import { type AgentDb, agentDb } from "#lib/grants/config.js";

/**
 * The outbound engine on the command line: `pnpm outbound <command>`. Dry run unless OUTBOUND_LIVE=1.
 */

const HELP = `outbound: LinkedIn (Unipile) + X + email (Instantly) outbound, through the Corsair MCP

Dry run unless OUTBOUND_LIVE=1. OUTBOUND_ENABLED=0 stops every send.

  status                                 what's queued, sent, capped, unknown
  import <file.csv>...                   add or update people from CSVs (derives each lead's time zone)
  people [--q text] [--limit 20]         look people up
  timezone <person> <IANA zone|clear>    set a lead's time zone by hand (kept on re-import)
  sender add --id ID --channel linkedin --account acc_… --owner NAME --tz ZONE
             [--window lead|sender] [--hours 9-17] [--days 1-5] [--lead-tz ZONE]
             [--ramp-start YYYY-MM-DD] [--no-lookup [--premium]]
  sender add --id ID --channel email --campaign CAMPAIGN_ID --owner NAME --tz ZONE
  sender add --id ID --channel x --account "Account 3" --owner NAME --tz ZONE [--writes-as me] [--no-lookup]
                                         an X account connected in Corsair; drafts use the --writes-as sender's
                                         tone (default: the id without "-x"); 15 DMs + 5 public replies a day
  sender set ID [--tz ZONE] [--window lead|sender] [--hours 9-17] [--days 1-5] [--lead-tz ZONE] [--voice TEXT] [--slack-channel C…]
             [--home-metro NYC | none]   leads whose metro column matches may be offered a coffee or a visit
             [--school "Your University:Region" | none]   leads in that region hear the sender went there, and a coffee offer
             [--auto-approve invite,dm1,dm1_existing,dm2,inmail,inmail_paid | none]
             [--caps invites=20,dms=30,invites7d=80]   kinds that skip approval; daily/weekly cap overrides
             [--personas founder,engineering,security,ops,product,gtm,other]   leads it works first in enroll --split
             [--x-user-id ID]   an X sender's own user id: reads its X Chat and takes its webhook events
             [--cal USERNAME/EVENT --cal-user-id ID [--cal-as "Account 2"] | --cal none]   their Cal.com calendar:
                                 leads' calls on it are tracked, and answers offer that link's free times
             [--x-answers hand|api]   answers to X replies: a person sends them in the X app (default), or
                                 the DM API after a ✅
  sender list | pause ID | resume ID | disable ID | enable ID
  enroll --sender ID [--tier A,D] [--limit N, default: what the sender can work this week] [--source file.csv] [--ids 1,2] [--zones ZONE,ZONE] [--include-flagged]
         [--segment ID]   a segment from config/segments.json, saved on each lead; drafts take its angle
         [--cross-channel]   also people in a running sequence on the other social channel (LinkedIn / X)
  enroll --split [--senders me,cofounder] [--tier A,D] [--limit N] …   split leads across LinkedIn senders
                                         by persona (sender set --personas) and room; default: every
                                         enabled LinkedIn sender that isn't paused
  tick [--force-sync]                    sync, plan, then send what's due (one action per sender)
  run [--every 4]                        tick every N minutes (jittered) until stopped, and as soon
                                         as a webhook event comes in
  xchat-reread SENDER                    after saving someone's X Chat key: read the replies that couldn't
                                         be opened, and suggest answers to the ones nobody answered
  webhooks [--trust | --untrust]         webhook events this week, and whether LinkedIn's are trusted to
                                         bring every message (then chats are polled every 2 h)
  meetings [--dry]                       leads' calls on the team's calendars; --dry reads the last 30 days
                                         and prints which bookings are leads', storing nothing
  meetings drop ID                       a call isn't that lead's: never count it or write about it
  meetings link UID <person>             a booking is this lead's (id, email, LinkedIn URL or @handle)
  review [--kind dm1] [--sender ID]      messages and invites waiting for approval
  approve <id>... | --kind K [--sender ID] [--limit N] [--by WHO]
  reject <id>... [--reason TEXT] [--by WHO]   skip it and stop that enrollment
                                         --by records who decided, e.g. slack:U0123ABCD
  edit <id> --text "…"                   change a message before it goes out
  redraft --sender ID [--auto-approved]  write the sender's planned messages again in the current voice,
                                         approve them per auto_approve, and close their old Slack posts;
                                         --auto-approved: rewrite instead the auto-approved ones not sent yet
  stop <person id | email | linkedin url | @handle> [--reason TEXT]
  suppress --email X | --domain X | --linkedin URL | --x HANDLE [--reason TEXT]
  connect-link --name PERSON [--redirect URL]   UniLogin link for a teammate's LinkedIn
  connect-link --sender ID [--redirect URL]     reconnect link for a sender whose LinkedIn was disconnected
  digest [--post]                        print the daily digest; --post also posts it in the Slack lane
  slack channels | users [--q NAME] | review   find ids for the Slack lane, or run one review pass
  draft --person ID --kind dm1|dm1_existing|inmail|inmail_paid|invite|dm2|x_dm1|x_dm2|x_reply [--sender ID | --owner NAME [--voice TEXT] [--premium]]
                                         print a Claude draft for one lead; saves nothing
  sort --text "…"                        print how Claude sorts a reply; saves nothing
  screen [--dry]                         flag shared mailboxes and weak-fit leads so enroll skips them (enroll runs it too)
  samples --ids 1,2 --out FILE.md [--sender ID | --owner NAME [--voice TEXT] [--premium]]
                                         each lead's invite note, first message and follow-up, for review
  research [--limit 10] [--concurrency 4] [--budget 20] [--source FILE] [--ids 1,2] [--tier A]
                                         research leads with no note yet (best tiers first), stop at --budget dollars

Windows: --window lead (default) reads --hours and --days in each lead's own time zone; --window sender
reads them in the sender's --tz. Hours default to 9-17, days to Monday-Friday. Daily caps count on the
calendar day in the sender's --tz, so give a sender its leads' zone to keep each sending day under one cap.
`;

const OPTIONS = {
  account: { type: "string" },
  "auto-approve": { type: "string" },
  "auto-approved": { type: "boolean" },
  budget: { type: "string" },
  by: { type: "string" },
  cal: { type: "string" },
  "cal-as": { type: "string" },
  "cal-user-id": { type: "string" },
  campaign: { type: "string" },
  caps: { type: "string" },
  channel: { type: "string" },
  concurrency: { type: "string" },
  "cross-channel": { type: "boolean" },
  days: { type: "string" },
  domain: { type: "string" },
  dry: { type: "boolean" },
  email: { type: "string" },
  every: { type: "string" },
  "force-sync": { type: "boolean" },
  "home-metro": { type: "string" },
  hours: { type: "string" },
  id: { type: "string" },
  ids: { type: "string" },
  "include-flagged": { type: "boolean" },
  kind: { type: "string" },
  "lead-tz": { type: "string" },
  limit: { type: "string" },
  linkedin: { type: "string" },
  name: { type: "string" },
  "no-lookup": { type: "boolean" },
  out: { type: "string" },
  owner: { type: "string" },
  person: { type: "string" },
  personas: { type: "string" },
  post: { type: "boolean" },
  premium: { type: "boolean" },
  q: { type: "string" },
  "ramp-start": { type: "string" },
  reason: { type: "string" },
  redirect: { type: "string" },
  school: { type: "string" },
  segment: { type: "string" },
  sender: { type: "string" },
  senders: { type: "string" },
  "slack-channel": { type: "string" },
  source: { type: "string" },
  split: { type: "boolean" },
  text: { type: "string" },
  tier: { type: "string" },
  trust: { type: "boolean" },
  tz: { type: "string" },
  untrust: { type: "boolean" },
  voice: { type: "string" },
  window: { type: "string" },
  write: { type: "boolean" },
  "writes-as": { type: "string" },
  x: { type: "string" },
  "x-answers": { type: "string" },
  "x-user-id": { type: "string" },
  zones: { type: "string" },
} as const;

interface Cli {
  readonly at: Date;
  readonly db: AgentDb;
  readonly flag: (k: string) => boolean;
  readonly positionals: readonly string[];
  readonly str: (k: string) => string | undefined;
}

const say = (line: unknown) =>
  process.stdout.write(
    `${typeof line === "string" ? line : JSON.stringify(line, null, 2)}\n`
  );

const list = (value: string | undefined): string[] | undefined =>
  value
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/**
 * Touch ids from the positionals, spaced or comma-separated ("4274 4276" or "4274,4276"). Throws on
 * anything that isn't an id: an empty id list means "everything waiting" to `approve`, so a list
 * that fails to parse must never fall through to it (12-01: a comma list approved 17 extra drafts).
 */
const TOUCH_ID = /^\d+$/;

const touchIds = (cli: Cli): number[] => {
  const raw = cli.positionals.flatMap((p) => list(p) ?? []);
  const bad = raw.filter((r) => !TOUCH_ID.test(r));
  if (bad.length) {
    throw new Error(`not touch ids: ${bad.join(", ")}`);
  }
  return raw.map(Number);
};

const HOURS = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/;
const DAY_RANGE = /^([1-7])-([1-7])$/;
const DIGITS = /^\d+$/;

const parseHours = (value: string): [number, number] => {
  const m = HOURS.exec(value);
  const start = Number(m?.[1]);
  const end = Number(m?.[2]);
  if (!m || start >= end || end > 24) {
    throw new Error("--hours takes START-END on a 24-hour clock, e.g. 9-17");
  }
  return [start, end];
};

const parseDays = (value: string): number[] => {
  const range = DAY_RANGE.exec(value);
  const days = range
    ? Array.from(
        { length: Number(range[2]) - Number(range[1]) + 1 },
        (_, i) => Number(range[1]) + i
      )
    : (list(value) ?? []).map(Number);
  if (
    !days.length ||
    days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)
  ) {
    throw new Error("--days takes 1-5 or a list like 1,2,3 (1 = Monday)");
  }
  return days;
};

const checkZone = (zone: string | undefined, flag: string) => {
  if (zone && !isTimeZone(zone)) {
    throw new Error(`${flag} ${zone} is not a time zone this runtime knows`);
  }
};

/** The window and default-lead-zone flags, merged over a sender's current config. */
/** Kinds that may skip approval. Replies stay with a person: they answer someone who wrote back. */
const AUTO_KINDS = new Set([
  "invite",
  "dm1",
  "dm1_existing",
  "dm2",
  "inmail",
  "inmail_paid",
  "x_dm1",
]);

const parseAutoApprove = (raw: string): string[] => {
  if (raw === "none") {
    return [];
  }
  const kinds = list(raw) ?? [];
  // "founders:dm1" lets that segment's plain first touches through (see isBasicFirstTouch).
  const bad = kinds.filter((k) => {
    const [segment, kind] = k.includes(":") ? k.split(":") : [undefined, k];
    return (
      !AUTO_KINDS.has(kind ?? "") ||
      (segment !== undefined && !SEGMENTS.some((s) => s === segment))
    );
  });
  if (bad.length) {
    throw new Error(
      `--auto-approve takes ${[...AUTO_KINDS].join(", ")} or none, not ${bad.join(", ")}`
    );
  }
  return kinds;
};

const parsePersonas = (raw: string): string[] => {
  const known = new Set<string>(PERSONAS);
  const values = list(raw) ?? [];
  const bad = values.filter((p) => !known.has(p));
  if (bad.length) {
    throw new Error(
      `--personas takes ${PERSONAS.join(", ")}, not ${bad.join(", ")}`
    );
  }
  return values;
};

/** `--school "State University:Texas"` sets it, `--school none` clears it, no flag keeps the current one. */
const parseSchool = (
  raw: string | undefined,
  current: SenderConfig["school"]
): SenderConfig["school"] => {
  if (raw === undefined) {
    return current;
  }
  if (raw === "none") {
    return;
  }
  const [name, region] = raw.split(":").map((part) => part.trim());
  if (!(name && region)) {
    throw new Error(
      '--school takes "School name:Region", e.g. "State University:Texas", or none'
    );
  }
  return { name, region };
};

const parseSegment = (raw: string | undefined): Segment | undefined => {
  if (raw === undefined) {
    return;
  }
  const segment = SEGMENTS.find((s) => s === raw.trim());
  if (!segment) {
    throw new Error(`--segment takes ${SEGMENTS.join(", ")}, not ${raw}`);
  }
  return segment;
};

const CAP_KEYS = new Set([
  "invites",
  "invites7d",
  "dms",
  "reads",
  "emailAdds",
  "inmails7d",
]);

const parseCaps = (raw: string): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const pair of list(raw) ?? []) {
    const [key = "", value = ""] = pair.split("=");
    const n = Number(value);
    if (!(CAP_KEYS.has(key) && Number.isInteger(n) && n >= 0)) {
      throw new Error(
        `--caps takes key=number pairs with keys ${[...CAP_KEYS].join(", ")}; got ${pair}`
      );
    }
    out[key] = n;
  }
  return out;
};

const CAL_LINK = /^([a-z0-9._-]+)\/([a-z0-9._-]+)$/i;

/** The Cal.com calendar a sender's leads book on, from the flags or as it was. */
const calConfig = (
  cli: Cli,
  current: SenderConfig
): Pick<SenderConfig, "cal"> => {
  const link = cli.str("cal")?.trim();
  if (link === "none") {
    return {};
  }
  const connection = cli.str("cal-as")?.trim() || current.cal?.connection;
  const userId = cli.str("cal-user-id")?.trim() || current.cal?.user_id;
  const [, username, event] = link
    ? (CAL_LINK.exec(link) ?? [])
    : ["", current.cal?.username, current.cal?.event];
  if (!link && current.cal === undefined) {
    return {};
  }
  if (!(username && event && userId && DIGITS.test(userId))) {
    throw new Error(
      "--cal takes USERNAME/EVENT, as in the booking link, with --cal-user-id, the numeric Cal.com user id"
    );
  }
  return {
    cal: {
      event,
      user_id: userId,
      username,
      ...(connection ? { connection } : {}),
    },
  };
};

/** An X sender's own user id and who sends its answers, from the flags or as they were. */
const xConfig = (
  cli: Cli,
  current: SenderConfig
): Pick<SenderConfig, "x_answers" | "x_user_id"> => {
  const userId = cli.str("x-user-id")?.trim() || current.x_user_id;
  if (userId && !DIGITS.test(userId)) {
    throw new Error("--x-user-id takes the account's numeric X user id");
  }
  const answers = cli.str("x-answers") ?? current.x_answers ?? "hand";
  if (answers !== "api" && answers !== "hand") {
    throw new Error("--x-answers takes hand or api");
  }
  return {
    ...(answers === "api" ? { x_answers: answers } : {}),
    ...(userId ? { x_user_id: userId } : {}),
  };
};

const windowConfig = (cli: Cli, current: SenderConfig): SenderConfig => {
  const raw = cli.str("window");
  if (raw && raw !== "lead" && raw !== "sender") {
    throw new Error("--window takes lead or sender");
  }
  const mode = raw as "lead" | "sender" | undefined;
  const hours = cli.str("hours");
  const days = cli.str("days");
  const leadTz = cli.str("lead-tz");
  const voice = cli.str("voice");
  checkZone(leadTz, "--lead-tz");
  const auto = cli.str("auto-approve");
  const slackChannel = cli.str("slack-channel")?.trim();
  const caps = cli.str("caps");
  const personas = cli.str("personas");
  const homeMetro = cli.str("home-metro")?.trim();
  const {
    cal: _cal,
    home_metro: currentMetro,
    school: currentSchool,
    x_answers: _answers,
    x_user_id: _userId,
    ...rest
  } = current;
  let metro = currentMetro;
  if (homeMetro) {
    metro = homeMetro === "none" ? undefined : homeMetro;
  }
  const school = parseSchool(cli.str("school")?.trim(), currentSchool);
  return {
    ...rest,
    ...(metro ? { home_metro: metro } : {}),
    ...(school ? { school } : {}),
    ...(leadTz ? { default_lead_timezone: leadTz } : {}),
    ...(voice ? { voice } : {}),
    ...(auto === undefined ? {} : { auto_approve: parseAutoApprove(auto) }),
    ...(slackChannel ? { slack_channel: slackChannel } : {}),
    ...xConfig(cli, current),
    ...calConfig(cli, current),
    ...(caps ? { caps: { ...current.caps, ...parseCaps(caps) } } : {}),
    ...(personas ? { personas: parsePersonas(personas) } : {}),
    window: {
      ...current.window,
      ...(mode ? { mode } : {}),
      ...(hours ? { hours: parseHours(hours) } : {}),
      ...(days ? { days: parseDays(days) } : {}),
    },
  };
};

const findPerson = async (
  db: AgentDb,
  ref: string
): Promise<PersonRow | undefined> => {
  const slug = linkedinSlug(ref);
  let where = eq(personTable.email, ref.toLowerCase());
  if (DIGITS.test(ref)) {
    where = eq(personTable.id, Number(ref));
  } else if (slug) {
    where = eq(personTable.linkedinSlug, slug);
  } else if (ref.startsWith("@") || X_URL.test(ref)) {
    where = eq(personTable.xHandle, xHandle(ref) ?? "");
  }
  const [row] = await db.select().from(personTable).where(where);
  return row;
};

const X_URL = /(?:twitter|x)\.com\//i;
const X_ACCOUNT = /^Account \d+$/;

/** The X account behind a Corsair connection name, read on that connection. */
const lookUpX = async (account: string): Promise<string> => {
  const me = (await outboundMcp().read({
    args: { "user.fields": ["username"] },
    operation: "twitter.api.users.me",
    options: { as: account },
  })) as { data?: { username?: string; name?: string } };
  const handle = me.data?.username;
  if (!handle) {
    throw new Error(`Corsair has no X account connected as "${account}"`);
  }
  return `@${handle} (${me.data?.name ?? "?"})`;
};

const lookUpLinkedIn = async (account: string) => {
  const mcp = outboundMcp();
  const me = (await mcp.read(unipileCalls.getProfile(account, "me"))) as {
    display_name?: string | null;
    is_premium?: boolean | null;
    specifics?: { is_premium?: boolean | null } | null;
  };
  const inboxes = (await mcp.read(unipileCalls.listInboxes(account))) as {
    data?: { id: string }[];
  };
  const ids = (inboxes.data ?? []).map((i) => i.id);
  return {
    inbox: ids.find((i) => i === "CLASSIC_PRIMARY") ?? ids[0],
    name: me.display_name ?? "?",
    premium: Boolean(me.is_premium || me.specifics?.is_premium),
  };
};

const X_SUFFIX = /-x$/;

/** An X sender's config: its connection checked, and whose tone it writes in. */
const xSenderConfig = async (
  cli: Cli,
  id: string,
  account: string | undefined,
  config: SenderConfig
): Promise<SenderConfig> => {
  if (!(account && X_ACCOUNT.test(account))) {
    throw new Error(
      'an X sender needs --account "Account N", its connection name in Corsair'
    );
  }
  if (!cli.flag("no-lookup")) {
    say(`X connection ${account}: ${await lookUpX(account)}`);
  }
  return {
    ...config,
    writes_as: cli.str("writes-as") ?? id.replace(X_SUFFIX, ""),
  };
};

const senderAdd = async (cli: Cli): Promise<void> => {
  const channel = cli.str("channel");
  const id = cli.str("id");
  const owner = cli.str("owner");
  const tz = cli.str("tz");
  if (
    !(id && owner && tz) ||
    (channel !== "linkedin" && channel !== "email" && channel !== "x")
  ) {
    throw new Error(
      "sender add needs --id, --channel linkedin|email|x, --owner and --tz"
    );
  }
  checkZone(tz, "--tz");
  let config = windowConfig(cli, {});
  let premium = cli.flag("premium");
  const account = cli.str("account");
  if (channel === "linkedin") {
    if (!account) {
      throw new Error("a LinkedIn sender needs --account acc_…");
    }
    if (cli.flag("no-lookup")) {
      config = { ...config, inbox_id: "CLASSIC_PRIMARY" };
    } else {
      const found = await lookUpLinkedIn(account);
      ({ premium } = found);
      config = { ...config, inbox_id: found.inbox };
      say(
        `LinkedIn account ${account}: ${found.name}${premium ? ", Premium" : ""}, inbox ${found.inbox}`
      );
    }
  } else if (channel === "x") {
    config = await xSenderConfig(cli, id, account, config);
  } else if (!cli.str("campaign")) {
    throw new Error(
      "an email sender needs --campaign (an Instantly campaign id)"
    );
  }
  await cli.db.insert(senderTable).values({
    accountId: account ?? null,
    campaignId: cli.str("campaign") ?? null,
    channel,
    config,
    createdAt: cli.at,
    enabled: true,
    id,
    owner,
    premium,
    rampStart: cli.str("ramp-start") ?? cli.at.toISOString().slice(0, 10),
    timezone: tz,
  });
  say(`added sender ${id}`);
};

const senderSet = async (cli: Cli, id: string | undefined): Promise<void> => {
  const sender = id ? await getSender(cli.db, id) : undefined;
  if (!sender) {
    throw new Error(`unknown sender ${id}`);
  }
  const tz = cli.str("tz");
  checkZone(tz, "--tz");
  const config = windowConfig(cli, sender.config);
  await cli.db
    .update(senderTable)
    .set({ config, ...(tz ? { timezone: tz } : {}) })
    .where(eq(senderTable.id, sender.id));
  say({ config, id: sender.id, ...(tz ? { timezone: tz } : {}) });
};

const senderCommand = async (cli: Cli): Promise<void> => {
  const [sub, id = ""] = cli.positionals;
  const set = async (
    fields: Partial<typeof senderTable.$inferInsert>,
    done: string
  ) => {
    await cli.db.update(senderTable).set(fields).where(eq(senderTable.id, id));
    say(`${done} ${id}`);
  };
  switch (sub) {
    case "add":
      return senderAdd(cli);
    case "set":
      return senderSet(cli, id);
    case "list":
      return console.table(await cli.db.select().from(senderTable));
    case "pause":
      return set(
        {
          pausedUntil: new Date("9999-12-31T00:00:00Z"),
          pauseReason: "by hand",
        },
        "paused"
      );
    case "resume":
      return set({ pausedUntil: null, pauseReason: null }, "resumed");
    case "disable":
      return set({ enabled: false }, "disabled");
    case "enable":
      return set({ enabled: true }, "enabled");
    default:
      throw new Error(
        "sender add | set ID | list | pause ID | resume ID | disable ID | enable ID"
      );
  }
};

const runLoop = async (deps: Deps, every: number): Promise<never> => {
  try {
    const r = await tick(deps);
    deps.log(
      `tick: ${r.sync.accepted} accepted, ${r.sync.replies} replies, ${r.plan.planned} planned, ${r.exec.reads} reads, ${r.exec.sent} sent, ${r.exec.dryRun.length} dry-run, ${r.exec.waiting} waiting for lead hours`
    );
  } catch (error) {
    deps.log(`tick failed: ${(error as Error).stack ?? error}`);
    await alertRunFailure(deps, error);
  }
  const wait = randomBetween(Math.max(1, every - 1) * 60, (every + 1) * 60);
  await sleep(Math.min(wait, MIN_TICK_GAP_SECONDS));
  await untilDueOrEvent(deps, wait - MIN_TICK_GAP_SECONDS);
  return runLoop(deps, every);
};

/** A webhook event starts the next tick early, but never sooner than this after the last one. */
const MIN_TICK_GAP_SECONDS = 20;
const EVENT_CHECK_SECONDS = 10;

const sleep = (seconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, seconds * 1000));

/** Waits until the next tick is due, or a webhook event is waiting. */
const untilDueOrEvent = async (deps: Deps, seconds: number): Promise<void> => {
  if (seconds <= 0) {
    return;
  }
  try {
    if (await inboundWaiting(deps)) {
      return;
    }
  } catch (error) {
    deps.log(`could not check for webhook events: ${(error as Error).message}`);
  }
  await sleep(Math.min(seconds, EVENT_CHECK_SECONDS));
  return untilDueOrEvent(deps, seconds - EVENT_CHECK_SECONDS);
};

/**
 * How webhooks are doing, and whether LinkedIn's are trusted to bring every message. `--trust` starts
 * that now: after one more full chat pass the chats are polled every two hours instead of twenty
 * minutes, and a 429 on them no longer holds an account's sends. `--untrust` goes back to polling.
 */
const webhooksCommand = async (cli: Cli): Promise<void> => {
  await ensureOutboundSchema(cli.db);
  if (cli.flag("trust")) {
    await kvSet(cli.db, LINKEDIN_HOOKS_SINCE, cli.at.toISOString());
  } else if (cli.flag("untrust")) {
    await kvSet(cli.db, LINKEDIN_HOOKS_SINCE, "");
  }
  const rows = await cli.db
    .select({
      failed: sql<number>`count(*) FILTER (WHERE ${inboundTable.error} IS NOT NULL)::int`,
      last: sql<string>`max(${inboundTable.receivedAt})`,
      sender: inboundTable.senderId,
      total: sql<number>`count(*)::int`,
      type: inboundTable.type,
      waiting: sql<number>`count(*) FILTER (WHERE ${inboundTable.processedAt} IS NULL)::int`,
    })
    .from(inboundTable)
    .where(gte(inboundTable.receivedAt, addDays(cli.at, -7)))
    .groupBy(inboundTable.senderId, inboundTable.type)
    .orderBy(inboundTable.senderId, inboundTable.type);
  console.table(rows);
  const since = await kvGet(cli.db, LINKEDIN_HOOKS_SINCE);
  say(
    since
      ? `LinkedIn webhooks trusted since ${since}`
      : "LinkedIn webhooks not trusted yet: chats are polled at full pace"
  );
  const deps = buildOutboundDeps({ db: cli.db });
  const senders = await cli.db
    .select()
    .from(senderTable)
    .where(
      and(eq(senderTable.enabled, true), eq(senderTable.channel, "linkedin"))
    );
  await inSeries(senders, async (s) =>
    say(
      `${s.id}: ${(await webhooksCover(deps, s)) ? "covered" : "not covered"}`
    )
  );
};

/** Prints which recent bookings are leads', without storing anything. */
const meetingsDry = async (cli: Cli, deps: Deps): Promise<void> => {
  await inSeries(await calHosts(deps), async (host) => {
    const { leads, total } = await leadsBooked(
      deps,
      host,
      addDays(cli.at, -30)
    );
    say(`${host.id}: ${total} bookings, ${leads.length} are leads'`);
    await inSeries(leads, async ({ booking, by, personId }) => {
      const person = await findPerson(cli.db, String(personId));
      say(
        `  ${booking.uid} ${booking.status} ${booking.start}: ${person?.fullName} (#${personId}), by ${by}`
      );
    });
  });
};

const meetingsCommand = async (cli: Cli): Promise<void> => {
  const deps = buildOutboundDeps({ db: cli.db });
  const [sub, ref = "", who = ""] = cli.positionals;
  if (sub === "drop") {
    const dropped = await dropMeeting(deps, Number(ref));
    say(dropped ? `dropped call #${ref}` : `no call #${ref}`);
    return;
  }
  if (sub === "link") {
    const person = await findPerson(cli.db, who);
    const hosts = await calHosts(deps);
    let found = false;
    await inSeries(hosts, async (host) => {
      const booking = await deps.cal?.booking(ref, host.config.cal.connection);
      if (person && booking && !found) {
        found = true;
        await applyBooking(deps, host, booking, person.id);
      }
    });
    if (!(person && found)) {
      throw new Error(person ? `no booking ${ref}` : `no lead ${who}`);
    }
  } else if (sub) {
    throw new Error("meetings | meetings drop ID | meetings link UID PERSON");
  }
  if (cli.flag("dry")) {
    await meetingsDry(cli, deps);
    return;
  }
  console.table(
    await cli.db
      .select({
        id: meetingTable.id,
        lead: personTable.fullName,
        matched: meetingTable.matchedBy,
        person: meetingTable.personId,
        sender: meetingTable.senderId,
        start: meetingTable.startAt,
        status: meetingTable.status,
        uid: meetingTable.uid,
      })
      .from(meetingTable)
      .innerJoin(personTable, eq(personTable.id, meetingTable.personId))
      .orderBy(meetingTable.startAt)
  );
};

const suppress = async (cli: Cli): Promise<void> => {
  const email = cli.str("email");
  const domain = cli.str("domain");
  const handle = cli.str("x");
  let kind: "email" | "domain" | "linkedin" | "x" = "linkedin";
  let value = linkedinSlug(cli.str("linkedin")) ?? "";
  if (email) {
    kind = "email";
    value = email.toLowerCase();
  } else if (domain) {
    kind = "domain";
    value = domain.toLowerCase();
  } else if (handle) {
    kind = "x";
    value = xHandle(handle) ?? "";
  }
  if (!value) {
    throw new Error("suppress needs --email, --domain, --linkedin or --x");
  }
  await cli.db
    .insert(suppressionTable)
    .values({
      createdAt: cli.at,
      kind,
      reason: cli.str("reason") ?? "by hand",
      value,
    })
    .onConflictDoNothing();
  const matches = await cli.db
    .select({ id: personTable.id })
    .from(personTable)
    .leftJoin(companyTable, eq(companyTable.id, personTable.companyId))
    .where(
      sql`(${kind} = 'email' AND ${personTable.email} = ${value})
        OR (${kind} = 'linkedin' AND ${personTable.linkedinSlug} = ${value})
        OR (${kind} = 'x' AND ${personTable.xHandle} = ${value})
        OR (${kind} = 'domain' AND ${companyTable.domain} = ${value})`
    );
  const deps = buildOutboundDeps({ db: cli.db });
  await inSeries(matches, (m) => stopPerson(deps, m.id, "suppressed"));
  say(`suppressed ${kind} ${value}; stopped ${matches.length} person(s)`);
};

const people = async (cli: Cli): Promise<void> => {
  const q = `%${cli.str("q") ?? ""}%`;
  const rows = await cli.db
    .select({
      company: companyTable.name,
      fullName: personTable.fullName,
      id: personTable.id,
      resolved: sql<boolean>`${personTable.providerId} IS NOT NULL`,
      tier: personTable.tier,
      timezone: personTable.timezone,
      title: personTable.title,
    })
    .from(personTable)
    .leftJoin(companyTable, eq(companyTable.id, personTable.companyId))
    .where(
      or(
        ilike(personTable.fullName, q),
        ilike(companyTable.name, q),
        ilike(personTable.email, q)
      )
    )
    .orderBy(personTable.id)
    .limit(Number(cli.str("limit") ?? 20));
  console.table(rows);
};

const review = async (cli: Cli): Promise<void> => {
  const rows = await pending(cli.db, {
    kind: cli.str("kind"),
    sender: cli.str("sender"),
  });
  if (!rows.length) {
    say("nothing waiting for approval");
  }
  for (const t of rows) {
    say(
      `#${t.id} ${t.kind} [${t.senderId}] → ${t.fullName}, ${t.title ?? ""} at ${t.company ?? "?"} (tier ${t.tier ?? "?"}, ${t.leadTimezone})`
    );
    if (t.body) {
      say(`    "${t.body}"`);
    }
  }
};

const splitEnroll = async (cli: Cli): Promise<void> => {
  const named = list(cli.str("senders"));
  const all = await cli.db.select().from(senderTable);
  const senders = all.filter(
    (s) =>
      s.channel === "linkedin" &&
      s.enabled &&
      (named ? named.includes(s.id) : !s.pausedUntil || s.pausedUntil <= cli.at)
  );
  if (!senders.length) {
    throw new Error("no LinkedIn senders to split across");
  }
  const done = await enrollAcrossSenders(
    cli.db,
    {
      crossChannel: cli.flag("cross-channel"),
      includeFlagged: cli.flag("include-flagged"),
      limit: cli.str("limit") ? Number(cli.str("limit")) : undefined,
      personIds: list(cli.str("ids"))?.map(Number),
      segment: parseSegment(cli.str("segment")),
      senders,
      source: cli.str("source"),
      tiers: list(cli.str("tier")),
      zones: list(cli.str("zones")),
    },
    cli.at
  );
  say(
    `enrolled ${[...done.entries()].map(([id, n]) => `${n} with ${id}`).join(", ")}`
  );
};

const enrollCommand = async (cli: Cli): Promise<void> => {
  if (cli.flag("split")) {
    return splitEnroll(cli);
  }
  const sender = await getSender(cli.db, cli.str("sender") ?? "");
  if (!sender) {
    throw new Error(
      `unknown sender ${cli.str("sender")}; add one with: sender add`
    );
  }
  const ids = await enroll(
    cli.db,
    {
      crossChannel: cli.flag("cross-channel"),
      includeFlagged: cli.flag("include-flagged"),
      limit: cli.str("limit")
        ? Number(cli.str("limit"))
        : await enrollCapacity(cli.db, sender, cli.at),
      personIds: list(cli.str("ids"))?.map(Number),
      segment: parseSegment(cli.str("segment")),
      sender,
      source: cli.str("source"),
      tiers: list(cli.str("tier")),
      zones: list(cli.str("zones")),
    },
    cli.at
  );
  say(`enrolled ${ids.length} on ${sender.channel} with ${sender.id}`);
};

const APPROVAL_WAIT_MS = 10 * 60_000;
const APPROVE_URL = /https:\/\/hub\.corsair\.dev\/approve\/\S+/;

/**
 * A Unipile hosted sign-in link: a new LinkedIn for `--name`, or a reconnect of `--sender`'s account.
 *
 * @remarks
 * A reconnect keeps the account id, so the sender row needs no change afterwards. The link works for
 * two days. Corsair asks a person to approve creating it; the command prints the approval link and
 * retries the identical request in the same session until it goes through, because an approval
 * covers that exact request.
 */
const connectLink = async (cli: Cli): Promise<void> => {
  const name = cli.str("name");
  const senderId = cli.str("sender");
  const sender = senderId ? await getSender(cli.db, senderId) : undefined;
  if (senderId && !sender?.accountId) {
    throw new Error(`no LinkedIn sender ${senderId} with an account`);
  }
  if (!(name || sender)) {
    throw new Error("connect-link needs --name or --sender");
  }
  const target = sender?.accountId
    ? { account_id: sender.accountId }
    : { providers: "linkedin" };
  const mcp = outboundMcp();
  const call = {
    args: {
      config: { linkedin: { allow_methods: ["unilogin"] } },
      expires_on: new Date(cli.at.getTime() + 2 * 86_400_000).toISOString(),
      redirect_uri: cli.str("redirect") ?? `https://${COMPANY.website}`,
      state: sender?.id ?? name,
      ...target,
    },
    operation: "unipile.api.accounts.createAuthLink",
  };
  const deadline = Date.now() + APPROVAL_WAIT_MS;
  const attempt = async (asked: boolean): Promise<void> => {
    let approval: string | undefined;
    try {
      say(await mcp.write(call));
      return;
    } catch (error) {
      approval = APPROVE_URL.exec((error as Error).message)?.[0];
      if (!approval) {
        throw error;
      }
    }
    if (!asked) {
      say(
        `Corsair wants a person's OK first. Approve this within 10 minutes; this command waits and retries the same request:\n${approval}`
      );
    }
    if (Date.now() > deadline) {
      throw new Error("no approval within 10 minutes; run it again");
    }
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    return attempt(true);
  };
  await attempt(false);
};

const timezoneCommand = async (cli: Cli): Promise<void> => {
  const [ref = "", zone] = cli.positionals;
  const person = await findPerson(cli.db, ref);
  if (!(person && zone)) {
    throw new Error(
      "timezone <person id | email | linkedin url> <IANA zone | clear>"
    );
  }
  await setPersonTimezone(cli.db, person.id, zone === "clear" ? null : zone);
  say(
    `${person.fullName}: ${zone === "clear" ? "derived again on the next import" : zone}`
  );
};

interface SlackChannelRow {
  readonly id: string;
  readonly is_member?: boolean;
  readonly is_private?: boolean;
  readonly name: string;
}

interface SlackUserRow {
  readonly deleted?: boolean;
  readonly id: string;
  readonly is_bot?: boolean;
  readonly name?: string;
  readonly real_name?: string;
}

const slackChannels = async (): Promise<void> => {
  const r = (await slackMcp().read({
    args: {
      exclude_archived: true,
      limit: 500,
      types: "public_channel,private_channel",
    },
    operation: "slack.api.channels.list",
  })) as { channels?: SlackChannelRow[] };
  for (const c of r.channels ?? []) {
    const notes = `${c.is_private ? " (private)" : ""}${c.is_member ? "" : "  (app not in it)"}`;
    say(`${c.id}  #${c.name}${notes}`);
  }
};

const slackUsers = async (q: string): Promise<void> => {
  const r = (await slackMcp().read({
    args: { limit: 500 },
    operation: "slack.api.users.list",
  })) as { members?: SlackUserRow[] };
  const matches = (r.members ?? []).filter(
    (u) =>
      !(u.deleted || u.is_bot) &&
      `${u.real_name ?? ""} ${u.name ?? ""}`.toLowerCase().includes(q)
  );
  for (const u of matches) {
    say(`${u.id}  ${u.real_name ?? u.name ?? "?"}`);
  }
};

const slackCommand = async (cli: Cli): Promise<void> => {
  const [sub] = cli.positionals;
  if (sub === "channels") {
    await slackChannels();
  } else if (sub === "users") {
    await slackUsers((cli.str("q") ?? "").toLowerCase());
  } else if (sub === "review") {
    say(await reviewStep(buildOutboundDeps({ db: cli.db })));
  } else {
    throw new Error("slack takes channels, users or review");
  }
};

const DRAFT_KINDS: readonly DraftKind[] = [
  "invite",
  "dm1",
  "dm1_existing",
  "inmail",
  "inmail_paid",
  "dm2",
  "x_dm1",
  "x_dm2",
  "x_reply",
];

/**
 * A sender that exists only for one `draft` run, so drafts can be read in someone's voice before
 * their LinkedIn is connected. Never saved.
 *
 * @param cli - The command line, for `--voice` and `--premium`.
 * @param owner - The person the drafts speak for.
 * @returns The sender.
 */
const previewSender = (cli: Cli, owner: string): SenderRow => ({
  accountId: null,
  campaignId: null,
  channel: "linkedin",
  config: { voice: cli.str("voice") ?? `${owner}, at ${COMPANY.name}` },
  createdAt: cli.at,
  enabled: false,
  id: "preview",
  nextActionAt: null,
  owner,
  pausedUntil: null,
  pauseReason: null,
  premium: cli.flag("premium"),
  rampStart: cli.at.toISOString().slice(0, 10),
  timezone: "UTC",
});

const draftCommand = async (cli: Cli): Promise<void> => {
  const { ask } = modelBackend((u) =>
    say(`(tokens: ${u.input} in, ${u.output} out)`)
  );
  if (!ask) {
    throw new Error(
      "draft needs ANTHROPIC_API_KEY or OUTBOUND_MODEL_BACKEND=claude-code"
    );
  }
  const kind = cli.str("kind") as DraftKind | undefined;
  if (!(kind && DRAFT_KINDS.includes(kind))) {
    throw new Error(`--kind takes ${DRAFT_KINDS.join(", ")}`);
  }
  const person = await findPerson(cli.db, cli.str("person") ?? "");
  if (!person) {
    throw new Error("draft needs --person (id, email or LinkedIn URL)");
  }
  const [first] = await cli.db.select().from(senderTable).limit(1);
  const owner = cli.str("owner");
  let sender: SenderRow | undefined = first;
  if (cli.str("sender")) {
    sender = await getSender(cli.db, cli.str("sender") ?? "");
  } else if (owner) {
    sender = previewSender(cli, owner);
  }
  if (!sender) {
    throw new Error(
      "add a sender first, or pass --sender, or --owner NAME [--voice TEXT] [--premium]"
    );
  }
  const [enrollment] = await cli.db
    .select({ profile: enrollmentTable.profile })
    .from(enrollmentTable)
    .where(eq(enrollmentTable.personId, person.id));
  const draft = await claudeDrafter(ask).draft({
    company: await getCompany(cli.db, person.companyId),
    kind,
    person,
    profile: enrollment?.profile,
    sender,
  });
  say(
    `${kind} for ${person.fullName} (${draft.body.length}/${limitFor(kind, sender)} chars)`
  );
  say(draft.body);
  say(`based on: ${draft.basis}`);
};

/**
 * Writes each lead's whole LinkedIn sequence (the invite note for A tier, DM 1, then the follow-up
 * after DM 1 went unanswered) into one Markdown file, for a person to read before anything is sent.
 * Saves nothing in the database.
 *
 * @param cli - `--ids`, a sender (`--sender` or `--owner` with `--voice`, `--premium`), and `--out`.
 */
const samplesCommand = async (cli: Cli): Promise<void> => {
  const { ask } = modelBackend();
  const ids = list(cli.str("ids"))?.map(Number) ?? [];
  const out = cli.str("out");
  const owner = cli.str("owner");
  const sender = owner
    ? previewSender(cli, owner)
    : await getSender(cli.db, cli.str("sender") ?? "");
  if (!(ask && ids.length && out && sender)) {
    throw new Error(
      "samples needs --ids, --out FILE.md, --sender ID or --owner NAME, and a model backend"
    );
  }
  const writer = claudeDrafter(ask);
  const leads = await cli.db
    .select()
    .from(personTable)
    .where(inArray(personTable.id, ids));
  const sections: string[] = [];
  await inSeries(leads, async (person) => {
    const company = await getCompany(cli.db, person.companyId);
    const base = { company, person, sender };
    const lines = [
      `## ${person.fullName}, ${person.title ?? ""} at ${company?.name ?? "?"} (tier ${person.tier ?? "?"})`,
    ];
    const { research } = person;
    if (research) {
      lines.push(
        `Research (${research.confidence} confidence): ${research.angle}`
      );
    }
    const noted =
      person.tier !== null && premiumOf(sender).noteTiers.includes(person.tier);
    if (noted) {
      const invite = await writer.draft({ ...base, kind: "invite" });
      lines.push(
        `**Invite note** (${invite.body.length} chars)`,
        `> ${invite.body}`
      );
    } else {
      lines.push(
        sender.premium
          ? "**Invite**: no note (only A tier gets one)"
          : "**Invite**: no note (this account has no Premium, so the first message after they accept opens the conversation)"
      );
    }
    const dm1 = await writer.draft({ ...base, kind: "dm1" });
    lines.push(
      `**First message, after they accept** (${dm1.body.length} chars)`,
      `> ${dm1.body.replaceAll("\n", "\n> ")}`
    );
    const dm2 = await writer.draft({
      ...base,
      kind: "dm2",
      thread: [{ fromThem: false, text: dm1.body }],
    });
    lines.push(
      `**Follow-up, if no answer** (${dm2.body.length} chars)`,
      `> ${dm2.body.replaceAll("\n", "\n> ")}`
    );
    sections.push(lines.join("\n\n"));
    say(`drafted ${person.fullName}`);
  });
  writeFileSync(
    out,
    `# Sample outreach as ${sender.config.voice ?? sender.owner}\n\n${sections.join("\n\n---\n\n")}\n`
  );
  say(`wrote ${out}`);
};

const sortCommand = async (cli: Cli): Promise<void> => {
  const { ask } = modelBackend((u) =>
    say(`(tokens: ${u.input} in, ${u.output} out)`)
  );
  const text = cli.str("text");
  if (!(ask && text)) {
    throw new Error(
      "sort needs --text, and ANTHROPIC_API_KEY or OUTBOUND_MODEL_BACKEND=claude-code"
    );
  }
  say(await claudeSorter(ask).sort({ channel: "linkedin", text, thread: [] }));
};

interface ResearchRun {
  done: number;
  failed: number;
  spent: number;
}

const researchTargets = async (cli: Cli): Promise<PersonRow[]> => {
  const where: SQL[] = [sql`${personTable.research} IS NULL`];
  const source = cli.str("source");
  if (source) {
    where.push(sql`${personTable.source} = ${source}`);
  }
  const ids = list(cli.str("ids"))?.map(Number);
  if (ids?.length) {
    where.push(inArray(personTable.id, ids));
  }
  const tiers = list(cli.str("tier"))?.map((t) => t.toUpperCase());
  if (tiers?.length) {
    where.push(inArray(personTable.tier, tiers));
  }
  return await cli.db
    .select()
    .from(personTable)
    .where(sql.join(where, sql` AND `))
    .orderBy(
      sql`CASE ${personTable.tier} WHEN 'A' THEN 0 WHEN 'D' THEN 1 WHEN 'B' THEN 2 WHEN 'C' THEN 3 ELSE 4 END`,
      personTable.id
    )
    .limit(Number(cli.str("limit") ?? 10));
};

const researchCommand = async (cli: Cli): Promise<void> => {
  const run: ResearchRun = { done: 0, failed: 0, spent: 0 };
  const backend = modelBackend((u) => {
    run.spent += (u.input * 4 + u.output * 20) / 1_000_000;
  });
  const { researcher } = backend;
  if (!researcher) {
    throw new Error(
      "research needs ANTHROPIC_API_KEY or OUTBOUND_MODEL_BACKEND=claude-code"
    );
  }
  const budget = Number(cli.str("budget") ?? 20);
  const concurrency = Math.max(
    1,
    Math.min(8, Number(cli.str("concurrency") ?? 4))
  );
  const queue = await researchTargets(cli);
  say(
    `researching up to ${queue.length} lead(s), ${concurrency} at a time, stopping at $${budget}`
  );
  const one = async (person: PersonRow): Promise<void> => {
    try {
      const company = await getCompany(cli.db, person.companyId);
      const { cost, note } = await researcher.research({ company, person });
      run.spent += cost.dollars;
      await saveResearch(cli.db, person.id, note);
      run.done += 1;
      say(
        `#${person.id} ${person.fullName} (${person.tier ?? "?"}): $${cost.dollars.toFixed(3)} · ${cost.searches} searches · ${note.confidence} · ${note.angle.slice(0, 90)}`
      );
    } catch (error) {
      run.failed += 1;
      say(
        `#${person.id} ${person.fullName}: failed: ${(error as Error).message.slice(0, 160)}`
      );
    }
  };
  const worker = async (): Promise<void> => {
    const person = queue.shift();
    if (!person || run.spent >= budget) {
      return;
    }
    await one(person);
    return worker();
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  const avg = run.done ? run.spent / run.done : 0;
  say(
    `done ${run.done}, failed ${run.failed}, left ${queue.length}, spent $${run.spent.toFixed(2)} (about $${avg.toFixed(3)} a lead)`
  );
};

/** Who an approval or rejection is recorded as: `--by` (for example `slack:U0BUNUZD6T1`), else the machine's user. */
const approverName = (cli: Cli): string =>
  cli.str("by")?.trim().slice(0, 64) || `cli:${userInfo().username}`;

const COMMANDS: Record<string, (cli: Cli) => Promise<unknown>> = {
  approve: async (cli) => {
    if (!(cli.positionals.length || cli.str("kind"))) {
      throw new Error(
        "approve takes touch ids or --kind; it never approves everything waiting"
      );
    }
    const done = await approve(
      cli.db,
      loadTemplates(),
      {
        ids: touchIds(cli),
        kind: cli.str("kind"),
        limit: cli.str("limit") ? Number(cli.str("limit")) : undefined,
        sender: cli.str("sender"),
      },
      cli.at,
      approverName(cli)
    );
    say(`approved ${done.length}: ${done.join(", ") || "-"}`);
    if (!loadOutboundConfig().live) {
      say(
        "dry run: approved touches are printed by tick, not sent, until OUTBOUND_LIVE=1"
      );
    }
  },
  "connect-link": connectLink,
  digest: async (cli) => {
    const deps = buildOutboundDeps({ db: cli.db });
    if (!deps.review) {
      throw new Error("digest needs the Slack lane (OUTBOUND_SLACK_CHANNEL)");
    }
    const text = await buildDigest(deps, deps.review);
    say(text);
    if (cli.flag("post")) {
      await deps.review.slack.post(deps.review.channel, text);
      say("posted");
    }
  },
  draft: draftCommand,
  edit: async (cli) => {
    const text = cli.str("text");
    if (!text) {
      throw new Error("edit needs --text");
    }
    const id = Number(cli.positionals[0]);
    if (!(await editBody(cli.db, id, text))) {
      say("no planned or approved touch with that id");
      return;
    }
    const posts = await refreshPosts(buildOutboundDeps({ db: cli.db }), [id]);
    say(`updated, and ${posts} Slack post(s) rewritten`);
  },
  enroll: enrollCommand,
  import: (cli) =>
    inSeries(cli.positionals, async (file) =>
      say(await importCsv(cli.db, file, cli.at))
    ),
  meetings: meetingsCommand,
  people,
  redraft: async (cli) => {
    const senderId = cli.str("sender");
    if (!senderId) {
      throw new Error("redraft needs --sender ID");
    }
    const deps = buildOutboundDeps({ db: cli.db });
    if (!deps.drafter) {
      throw new Error(
        "redraft needs a drafter (ANTHROPIC_API_KEY or OUTBOUND_MODEL_BACKEND=claude-code)"
      );
    }
    const r = await redraftPlanned(deps, senderId, {
      autoApproved: cli.flag("auto-approved"),
    });
    const closed = await retirePosts(
      deps,
      r.approved,
      "Redrafted in the sender's current voice. It goes out on its own, no ✅ needed, and is posted again here once sent."
    );
    say(
      `redrafted ${r.approved.length + r.waiting.length}: ${r.approved.length} approved by the sender's auto_approve, ${r.waiting.length} still wait for a person, ${r.failed.length} failed (kept as they were); closed ${closed} Slack post(s)`
    );
  },
  "redraft-answers": async (cli) => {
    const deps = buildOutboundDeps({ db: cli.db });
    if (!deps.drafter) {
      throw new Error(
        "redraft-answers needs a drafter (ANTHROPIC_API_KEY or OUTBOUND_MODEL_BACKEND=claude-code)"
      );
    }
    const write = cli.flag("write");
    const r = await redraftAnswers(deps, {
      senderIds: cli.str("sender")?.split(","),
      touchIds: cli.positionals.map(Number).filter(Number.isInteger),
      write,
    });
    for (const a of r.done) {
      say(
        `#${a.id} ${a.sender} → ${a.lead}\n  before: ${a.before ?? "(none)"}\n  after:  ${a.after}`
      );
    }
    const posts = write
      ? await refreshPosts(
          deps,
          r.done.map((a) => a.id)
        )
      : 0;
    say(
      `${write ? "redrafted" : "would redraft"} ${r.done.length} answer(s), ${r.failed.length} failed${write ? `; rewrote ${posts} Slack post(s), still waiting for a ✅` : " (nothing saved; add --write)"}`
    );
  },
  reject: async (cli) =>
    say(
      `rejected ${await reject(cli.db, touchIds(cli), `${cli.str("reason") ?? "by hand"} (${approverName(cli)})`, cli.at)}`
    ),
  research: researchCommand,
  review,
  run: (cli) => {
    const every = Number(cli.str("every") ?? 4);
    const deps = buildOutboundDeps({ db: cli.db });
    deps.log(
      `running every ~${every} min, ${deps.config.live ? "LIVE" : "dry run"}; Ctrl-C to stop`
    );
    return runLoop(deps, every);
  },
  samples: samplesCommand,
  screen: async (cli) => {
    const flagged = await screenPeople(cli.db, { dryRun: cli.flag("dry") });
    for (const f of flagged) {
      say(`#${f.id} ${f.name}: ${f.reason}`);
    }
    say(
      `${flagged.length} lead(s) ${cli.flag("dry") ? "would be" : "were"} flagged; enroll skips them unless --include-flagged`
    );
  },
  sender: senderCommand,
  slack: slackCommand,
  sort: sortCommand,
  status: async (cli) =>
    say(
      formatStatus(
        await outboundStatus(cli.db, {
          at: cli.at,
          config: loadOutboundConfig(),
        })
      )
    ),
  stop: async (cli) => {
    const person = await findPerson(cli.db, cli.positionals[0] ?? "");
    if (!person) {
      throw new Error("no such person");
    }
    await stopPerson(buildOutboundDeps({ db: cli.db }), person.id, "manual");
  },
  suppress,
  tick: async (cli) =>
    say(
      await tick(buildOutboundDeps({ db: cli.db }), {
        forceSync: cli.flag("force-sync"),
      })
    ),
  timezone: timezoneCommand,
  webhooks: webhooksCommand,
  "xchat-reread": async (cli) => {
    const [sender] = await cli.db
      .select()
      .from(senderTable)
      .where(
        and(
          eq(senderTable.id, cli.positionals[0] ?? ""),
          eq(senderTable.channel, "x")
        )
      );
    if (!sender) {
      throw new Error("name an X sender, such as dev-x");
    }
    const { read, sealed } = await rereadSealed(
      buildOutboundDeps({ db: cli.db }),
      sender
    );
    say(
      `read ${read} conversation(s) again; ${sealed} still can't be opened. The engine handles them on its next tick.`
    );
  },
};

const closeDb = async (db: AgentDb): Promise<void> => {
  const client = (
    db as unknown as {
      $client?: { close?: () => Promise<void>; end?: () => Promise<void> };
    }
  ).$client;
  await (client?.close ?? client?.end)?.call(client);
};

const main = async (argv: string[]): Promise<void> => {
  const [command, ...rest] = argv;
  const handler = command ? COMMANDS[command] : undefined;
  if (!handler) {
    say(HELP);
    if (command && command !== "help" && command !== "--help") {
      process.exitCode = 1;
    }
    return;
  }
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    args: rest,
    options: OPTIONS,
    strict: true,
  });
  const v = values as Record<string, string | boolean | undefined>;
  const db = agentDb();
  await ensureOutboundSchema(db);
  const cli: Cli = {
    at: new Date(),
    db,
    flag: (k) => v[k] === true,
    positionals,
    str: (k) => (typeof v[k] === "string" ? (v[k] as string) : undefined),
  };
  try {
    await handler(cli);
  } finally {
    await closeDb(db);
  }
};

try {
  await main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(
    `${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exitCode = 1;
}
