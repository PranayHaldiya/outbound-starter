import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type {
  AccountState,
  AddLeadsResult,
  CalBooking,
  CalChannel,
  ChatMessage,
  ChatSummary,
  EmailChannel,
  EmailLead,
  EmailReply,
  LeadStatus,
  LinkedInChannel,
  LinkedInProfile,
  ProfileViews,
  SentInvite,
  SlackChannel,
  SlackThreadMessage,
  WriteResult,
  XChangedChat,
  XChannel,
  XChatConversation,
  XChatReader,
  XChatReading,
  XChatSigner,
  XDmEvent,
  XPost,
  XPublicKeys,
  XSealedMessage,
  XSealRefusal,
  XUser,
} from "#engine/outbound/channels/types.js";
import type {
  Draft,
  Drafter,
  DraftInput,
} from "#engine/outbound/copy/draft.js";
import {
  enrollmentTable,
  ensureOutboundSchema,
  getSender,
  OUTBOUND_TABLES,
  type SenderConfig,
  type SenderRow,
  senderTable,
  touchTable,
} from "#engine/outbound/db.js";
import type { Deps } from "#engine/outbound/engine/deps.js";
import type { ReplySort, ReplySorter } from "#engine/outbound/replies.js";
import type { Templates } from "#engine/outbound/templates.js";
import { inSeries } from "#engine/outbound/time.js";
import {
  type AgentDb,
  type GrantStore,
  grantStore,
} from "#lib/grants/config.js";

export const ACCOUNT = "acc_test";

/** The engine's old working hours, read in the sender's zone: what the ported tests were written for. */
export const SENDER_HOURS: SenderConfig["window"] = {
  days: [1, 2, 3, 4, 5],
  hours: [9.5, 18],
  mode: "sender",
};

const serverUrl = process.env.TEST_DATABASE_URL;
let client: postgres.Sql | undefined;

const memoryDb = (): Promise<AgentDb> =>
  Promise.resolve(drizzle(new PGlite()) as unknown as AgentDb);

/**
 * The Postgres at `TEST_DATABASE_URL`, emptied for one test. Each test drops and recreates the
 * outbound tables and the grant tables, so the database name must end in `_test`.
 */
const serverDb = async (): Promise<AgentDb> => {
  const database = new URL(serverUrl ?? "").pathname.slice(1);
  if (!database.endsWith("_test")) {
    throw new Error(
      `TEST_DATABASE_URL names "${database}"; use a database ending in _test.`
    );
  }
  client ??= postgres(serverUrl ?? "", { max: 5, onnotice: () => undefined });
  await client.unsafe(
    `DROP TABLE IF EXISTS ${OUTBOUND_TABLES.join(", ")}, agent_grants, agent_audit CASCADE`
  );
  return drizzlePostgres(client) as unknown as AgentDb;
};

export const closeServer = async (): Promise<void> => {
  await client?.end();
  client = undefined;
};

/** In-memory PGlite always; the Postgres at TEST_DATABASE_URL too when it is set. */
export const drivers: [string, () => Promise<AgentDb>][] = [
  ["PGlite", memoryDb],
  ...(serverUrl
    ? [
        ["Postgres at TEST_DATABASE_URL", serverDb] as [
          string,
          () => Promise<AgentDb>,
        ],
      ]
    : []),
];

/** A LinkedIn that remembers what it was asked to do. */
export class FakeLinkedIn implements LinkedInChannel {
  readonly calls: { args: unknown[]; op: string }[] = [];
  chats: { chatId: string; messages: ChatMessage[]; providerId: string }[] = [];
  readonly fail: Partial<Record<string, unknown>> = {};
  credits = 15;
  /** The clock messages are stamped with; the world points it at the test clock. */
  now: () => Date = () => new Date();
  readonly pending = new Map<string, SentInvite>();
  readonly profiles = new Map<string, LinkedInProfile>();

  ops(op: string) {
    return this.calls.filter((c) => c.op === op);
  }

  private record(op: string, args: unknown[]): unknown {
    this.calls.push({ args, op });
    const error = this.fail[op];
    if (error) {
      this.fail[op] = undefined;
    }
    return error;
  }

  /** What `accountState` reports. */
  account: AccountState = { locked: false, status: "running" };

  accountState = (): Promise<AccountState> => {
    const error = this.record("accountState", []);
    return error ? Promise.reject(error) : Promise.resolve(this.account);
  };

  getProfile = (
    _account: string,
    user: string,
    sections?: readonly string[]
  ): Promise<LinkedInProfile> => {
    const error = this.record(
      "getProfile",
      sections?.length ? [user, sections.join(",")] : [user]
    );
    if (error) {
      return Promise.reject(error);
    }
    const p =
      this.profiles.get(user) ??
      [...this.profiles.values()].find((x) => x.providerId === user);
    return p
      ? Promise.resolve(p)
      : Promise.reject(Object.assign(new Error("not found"), { status: 404 }));
  };

  visitProfile = (_a: string, token: string): Promise<WriteResult> => {
    this.record("visitProfile", [token]);
    return Promise.resolve({});
  };

  invite = (
    _a: string,
    providerId: string,
    note?: string
  ): Promise<WriteResult> => {
    const error = this.record("invite", [providerId, note]);
    if (error) {
      return Promise.reject(error);
    }
    const requestId = `req_${providerId}`;
    this.pending.set(providerId, { providerId, requestId });
    return Promise.resolve({ id: requestId });
  };

  listSentInvites = (): Promise<SentInvite[]> => {
    this.record("listSentInvites", []);
    return Promise.resolve([...this.pending.values()]);
  };

  cancelInvite = (_a: string, requestId: string): Promise<WriteResult> => {
    this.record("cancelInvite", [requestId]);
    for (const [k, v] of this.pending) {
      if (v.requestId === requestId) {
        this.pending.delete(k);
      }
    }
    return Promise.resolve({});
  };

  startChat = (
    _a: string,
    inboxId: string,
    providerId: string,
    text: string
  ): Promise<WriteResult> => {
    const error = this.record("startChat", [inboxId, providerId, text]);
    if (error) {
      return Promise.reject(error);
    }
    const chatId = `chat_${providerId}`;
    this.chats.push({
      chatId,
      messages: [
        {
          at: this.now().toISOString(),
          fromThem: false,
          id: `m${this.calls.length}`,
          text,
        },
      ],
      providerId,
    });
    return Promise.resolve({ id: chatId });
  };

  sendMessage = (
    _a: string,
    chatId: string,
    text: string
  ): Promise<WriteResult> => {
    const error = this.record("sendMessage", [chatId, text]);
    if (error) {
      return Promise.reject(error);
    }
    return Promise.resolve({ id: `msg_${this.calls.length}` });
  };

  inmailCredits = (): Promise<number> => {
    const error = this.record("inmailCredits", []);
    if (error) {
      return Promise.reject(error);
    }
    return Promise.resolve(this.credits);
  };

  /** What `profileViews` reports. */
  views: ProfileViews = { total: 0, viewers: [] };

  profileViews = (): Promise<ProfileViews> => {
    const error = this.record("profileViews", []);
    if (error) {
      return Promise.reject(error);
    }
    return Promise.resolve(this.views);
  };

  startInmail = (
    _a: string,
    inboxId: string,
    providerId: string,
    text: string
  ): Promise<WriteResult> => {
    const error = this.record("startInmail", [inboxId, providerId, text]);
    if (error) {
      return Promise.reject(error);
    }
    const chatId = `inmail_${providerId}`;
    // As on LinkedIn: an InMail thread takes nothing more from the sender until they answer.
    this.restricted.add(chatId);
    this.chats.push({
      chatId,
      messages: [
        {
          at: this.now().toISOString(),
          fromThem: false,
          id: `m${this.calls.length}`,
          text,
        },
      ],
      providerId,
    });
    return Promise.resolve({ id: chatId });
  };

  /** A message from them in their chat, at `at`. */
  theyWrite = (providerId: string, text: string, at: Date): void => {
    let chat = this.chats.find((c) => c.providerId === providerId);
    if (!chat) {
      chat = { chatId: `chat_${providerId}`, messages: [], providerId };
      this.chats.push(chat);
    }
    chat.messages.push({
      at: at.toISOString(),
      fromThem: true,
      id: `them${this.calls.length}_${chat.messages.length}`,
      text,
    });
  };

  /** Chats LinkedIn takes no new message in, such as an InMail thread nobody answered. */
  readonly restricted = new Set<string>();

  chatRestricted = (_a: string, chatId: string): Promise<boolean> => {
    const error = this.record("chatRestricted", [chatId]);
    return error
      ? Promise.reject(error)
      : Promise.resolve(this.restricted.has(chatId));
  };

  findChats = (_a: string, providerId: string): Promise<string[]> => {
    this.record("findChats", [providerId]);
    return Promise.resolve(
      this.chats.filter((c) => c.providerId === providerId).map((c) => c.chatId)
    );
  };

  listRecentChats = (): Promise<ChatSummary[]> => {
    this.record("listRecentChats", []);
    return Promise.resolve(
      this.chats.map((c) => ({ chatId: c.chatId, providerId: c.providerId }))
    );
  };

  listMessages = (_a: string, chatId: string): Promise<ChatMessage[]> => {
    this.record("listMessages", [chatId]);
    return Promise.resolve(
      this.chats.find((c) => c.chatId === chatId)?.messages ?? []
    );
  };
}

/** An X that remembers what it was asked to do. Users are keyed by lowercase handle. */
/** One X Chat event: what a reader with the key makes of it. */
export interface FakeChatEvent {
  readonly at: string;
  readonly from: string;
  readonly id: string;
  readonly kind: XChatReading["kind"];
  readonly text?: string;
}

/** Reads FakeX's events. Without a key, whatever is encrypted comes back sealed. */
export class FakeXChatReader implements XChatReader {
  readonly accounts: string[] = [];
  error: Error | undefined;
  readable: boolean;

  constructor(readable = true) {
    this.readable = readable;
  }

  read: XChatReader["read"] = ({ account, events }) => {
    this.accounts.push(account);
    if (this.error) {
      return Promise.reject(this.error);
    }
    return Promise.resolve({
      events: events.map((e) => {
        const event = JSON.parse(e) as XChatReading;
        const sealed = ["accept", "attachment", "text"].includes(event.kind);
        return sealed && !this.readable ? { kind: "sealed" as const } : event;
      }),
      readable: this.readable,
    });
  };
}

/** Seals as readable JSON, or refuses. */
export class FakeXChatSigner implements XChatSigner {
  readonly asked: Parameters<XChatSigner["seal"]>[0][] = [];
  refuse: XSealRefusal | undefined;

  seal: XChatSigner["seal"] = (input) => {
    this.asked.push(input);
    return Promise.resolve(
      this.refuse
        ? { refused: this.refuse }
        : {
            sealed: {
              event: JSON.stringify({ text: input.text }),
              messageId: `msg${this.asked.length}`,
              signature: "signed",
              xdkVersion: "0.7.7",
            },
          }
    );
  };
}

export class FakeX implements XChannel {
  readonly calls: { args: unknown[]; op: string }[] = [];
  /** DM conversations by the other person's user id, oldest first. */
  readonly dms = new Map<string, XDmEvent[]>();
  readonly fail: Partial<Record<string, unknown>> = {};
  /** The sending account's own user id, stamped on its DMs. */
  readonly me = "x_me";
  now: () => Date = () => new Date();
  readonly posts = new Map<string, XPost[]>();
  readonly users = new Map<string, XUser>();

  ops(op: string) {
    return this.calls.filter((c) => c.op === op);
  }

  private record(op: string, args: unknown[]): unknown {
    this.calls.push({ args, op });
    const error = this.fail[op];
    if (error) {
      this.fail[op] = undefined;
    }
    return error;
  }

  user = (_a: string, username: string): Promise<XUser | undefined> => {
    const error = this.record("user", [username]);
    return error
      ? Promise.reject(error)
      : Promise.resolve(this.users.get(username.toLowerCase()));
  };

  recentPosts = (_a: string, userId: string): Promise<XPost[]> => {
    const error = this.record("recentPosts", [userId]);
    return error
      ? Promise.reject(error)
      : Promise.resolve(this.posts.get(userId) ?? []);
  };

  /** X Chat events by the other person's user id, beside the plain DMs in `dms`. */
  readonly chats = new Map<string, FakeChatEvent[]>();

  /** An X Chat event in their conversation. */
  inChat(userId: string, event: FakeChatEvent): void {
    this.chats.set(userId, [...(this.chats.get(userId) ?? []), event]);
  }

  private allEvents(userId: string): FakeChatEvent[] {
    const plain = (this.dms.get(userId) ?? []).map((d) => ({
      at: d.at,
      from: d.senderId ?? "",
      id: d.id,
      kind: "plain" as const,
    }));
    return [...plain, ...(this.chats.get(userId) ?? [])].sort((a, b) =>
      b.at.localeCompare(a.at)
    );
  }

  chatEvents = (
    _a: string,
    participantId: string
  ): Promise<XChatConversation> => {
    const error = this.record("chatEvents", [participantId]);
    return error
      ? Promise.reject(error)
      : Promise.resolve({
          conversationId: `${this.me}:${participantId}`,
          events: this.allEvents(participantId).map((e) => ({
            at: e.at,
            encoded: JSON.stringify({ kind: e.kind, text: e.text }),
            id: e.id,
            senderId: e.from,
          })),
          keyEvents: [],
        });
  };

  changedChats = (_a: string, since: string): Promise<XChangedChat[]> => {
    const error = this.record("changedChats", [since]);
    if (error) {
      return Promise.reject(error);
    }
    const ids = new Set([...this.dms.keys(), ...this.chats.keys()]);
    return Promise.resolve(
      [...ids].flatMap((id) => {
        const at = this.allEvents(id)[0]?.at;
        return at && at >= since
          ? [{ participants: [this.me, id], updatedAt: at }]
          : [];
      })
    );
  };

  publicKeys = (_a: string, ids: readonly string[]): Promise<XPublicKeys> => {
    this.record("publicKeys", [ids]);
    return Promise.resolve(
      Object.fromEntries(ids.map((id) => [id, [{ user_id: id }]]))
    );
  };

  dmEvents = (_a: string, participantId: string): Promise<XDmEvent[]> => {
    const error = this.record("dmEvents", [participantId]);
    return error
      ? Promise.reject(error)
      : Promise.resolve(
          [...(this.dms.get(participantId) ?? [])].sort((a, b) =>
            b.at.localeCompare(a.at)
          )
        );
  };

  sendDm = (
    _a: string,
    participantId: string,
    text: string
  ): Promise<WriteResult> => {
    const error = this.record("sendDm", [participantId, text]);
    if (error) {
      return Promise.reject(error);
    }
    this.dms.set(participantId, [
      ...(this.dms.get(participantId) ?? []),
      {
        at: this.now().toISOString(),
        conversationId: `conv_${participantId}`,
        id: `dm${this.calls.length}`,
        senderId: this.me,
        text,
      },
    ]);
    return Promise.resolve({ id: `conv_${participantId}` });
  };

  /** Delivers even when the call fails with `lost`, as a send whose answer never came back does. */
  sendChat = (
    _a: string,
    participantId: string,
    message: XSealedMessage
  ): Promise<WriteResult> => {
    const error = this.record("sendChat", [participantId, message]);
    if (!error || (error as { lost?: boolean }).lost) {
      this.inChat(participantId, {
        at: this.now().toISOString(),
        from: this.me,
        id: message.messageId,
        kind: "text",
        text: (JSON.parse(message.event) as { text: string }).text,
      });
    }
    return error
      ? Promise.reject(error)
      : Promise.resolve({ id: message.messageId });
  };

  replyToPost = (
    _a: string,
    postId: string,
    text: string
  ): Promise<WriteResult> => {
    const error = this.record("replyToPost", [postId, text]);
    return error
      ? Promise.reject(error)
      : Promise.resolve({ id: `reply_${postId}` });
  };

  /** A DM from them, at `at`. */
  theyWrite = (userId: string, text: string, at: Date): void => {
    this.dms.set(userId, [
      ...(this.dms.get(userId) ?? []),
      {
        at: at.toISOString(),
        conversationId: `conv_${userId}`,
        id: `them${this.calls.length}_${this.dms.get(userId)?.length ?? 0}`,
        senderId: userId,
        text,
      },
    ]);
  };
}

export class FakeEmail implements EmailChannel {
  readonly added: EmailLead[] = [];
  readonly batches: EmailLead[][] = [];
  readonly blocked: string[] = [];
  replies: EmailReply[] = [];
  statuses: LeadStatus[] = [];

  addLeads = (
    _campaign: string,
    leads: EmailLead[]
  ): Promise<AddLeadsResult> => {
    this.added.push(...leads);
    this.batches.push(leads);
    return Promise.resolve({
      createdIds: Object.fromEntries(
        leads.map((l, i) => [l.email, `lead_${i}`])
      ),
      skipped: 0,
      uploaded: leads.length,
    });
  };

  blockEmail = (email: string): Promise<WriteResult> => {
    this.blocked.push(email);
    return Promise.resolve({});
  };

  listReplies = (): Promise<EmailReply[]> => Promise.resolve(this.replies);

  listLeadStatuses = (): Promise<LeadStatus[]> =>
    Promise.resolve(this.statuses);
}

export const REVIEWED: Templates = {
  dm1: "Hi {{first_name}}, thanks for connecting. Question about {{company}}.",
  dm2: "Hi {{first_name}}, following up.",
  invite_note: null,
  reviewed: true,
};

export interface World {
  advance: (minutes: number) => void;
  clock: { now: Date };
  db: AgentDb;
  deps: Deps;
  email: FakeEmail;
  linkedin: FakeLinkedIn;
  logs: string[];
  store: GrantStore;
  x: FakeX;
}

/** Wednesday 2026-10-28 12:00 UTC: a working hour on a weekday. */
export const world = async (
  makeDb: () => Promise<AgentDb>,
  opts: { budget?: number; live?: boolean; templates?: Templates } = {}
): Promise<World> => {
  const db = await makeDb();
  await ensureOutboundSchema(db);
  const store = grantStore(db);
  const linkedin = new FakeLinkedIn();
  const email = new FakeEmail();
  const x = new FakeX();
  const clock = { now: new Date("2026-10-28T12:00:00Z") };
  linkedin.now = () => clock.now;
  x.now = () => clock.now;
  const logs: string[] = [];
  const deps: Deps = {
    approvals: store,
    config: {
      enabled: true,
      instantlyUploadBudget: opts.budget ?? 950,
      live: opts.live ?? true,
      quietMinutes: 0,
    },
    db,
    email,
    linkedin,
    log: (l) => logs.push(l),
    now: () => clock.now,
    random: () => 0,
    templates: opts.templates ?? REVIEWED,
    x,
  };
  return {
    advance: (minutes) => {
      clock.now = new Date(clock.now.getTime() + minutes * 60_000);
    },
    clock,
    db,
    deps,
    email,
    linkedin,
    logs,
    store,
    x,
  };
};

export const addXSender = async (
  db: AgentDb,
  id = "sam-x",
  config: Partial<SenderConfig> = {}
): Promise<void> => {
  await db.insert(senderTable).values({
    accountId: "Account 3",
    channel: "x",
    config: { window: SENDER_HOURS, writes_as: "sam", ...config },
    createdAt: new Date("2026-10-28T00:00:00Z"),
    enabled: true,
    id,
    owner: "Sam Lee",
    premium: false,
    rampStart: "2026-10-28",
    timezone: "UTC",
  });
};

export const addLinkedInSender = async (
  db: AgentDb,
  id = "alex",
  config: Partial<SenderConfig> = {},
  options: { account?: string; timezone?: string } = {}
): Promise<void> => {
  await db.insert(senderTable).values({
    accountId: options.account ?? ACCOUNT,
    channel: "linkedin",
    config: { inbox_id: "CLASSIC_PRIMARY", window: SENDER_HOURS, ...config },
    createdAt: new Date("2026-10-28T00:00:00Z"),
    enabled: true,
    id,
    owner: "Alex Kim",
    premium: true,
    rampStart: "2026-10-28",
    timezone: options.timezone ?? "UTC",
  });
};

export const addEmailSender = async (
  db: AgentDb,
  id = "sam-email"
): Promise<void> => {
  await db.insert(senderTable).values({
    campaignId: "camp_1",
    channel: "email",
    config: { window: SENDER_HOURS },
    createdAt: new Date("2026-10-28T00:00:00Z"),
    enabled: true,
    id,
    owner: "Sam Lee",
    premium: false,
    rampStart: "2026-10-28",
    timezone: "UTC",
  });
};

export const sender = async (w: World, id = "alex"): Promise<SenderRow> => {
  const row = await getSender(w.db, id);
  if (!row) {
    throw new Error(`no sender ${id}`);
  }
  return row;
};

const NEEDS_QUOTES = /[",\n]/;
const QUOTE = /"/g;

/** Runs `fn` n times, one after another. */
export const repeat = (n: number, fn: (i: number) => Promise<unknown>) =>
  inSeries(
    Array.from({ length: n }, (_, i) => i),
    fn
  );

export const csvFile = (rows: Record<string, string>[]): string => {
  const headers = Object.keys(rows[0] ?? {});
  const esc = (v: string) =>
    NEEDS_QUOTES.test(v) ? `"${v.replace(QUOTE, '""')}"` : v;
  const path = join(
    tmpdir(),
    `outbound-test-${Math.random().toString(36).slice(2)}.csv`
  );
  writeFileSync(
    path,
    [
      headers.join(","),
      ...rows.map((r) => headers.map((h) => esc(r[h] ?? "")).join(",")),
    ].join("\n")
  );
  return path;
};

export const person = (
  i: number,
  extra: Record<string, string> = {}
): Record<string, string> => ({
  company: `Company ${i}`,
  domain: `company${i}.com`,
  email: `p${i}@company${i}.com`,
  employees: "30",
  full_name: `Person ${i} Example`,
  job_title: "CTO",
  linkedin_url: `https://www.linkedin.com/in/person-${i}/`,
  review_note: "",
  tier: "A-just-raised",
  ...extra,
});

export const touches = (db: AgentDb, kind?: string) =>
  db
    .select()
    .from(touchTable)
    .where(kind ? sql`${touchTable.kind} = ${kind}` : undefined)
    .orderBy(asc(touchTable.id));

export const enrollmentState = async (
  db: AgentDb,
  personId: number,
  channel: "linkedin" | "email" | "x" = "linkedin"
): Promise<string | undefined> => {
  const [row] = await db
    .select({ state: enrollmentTable.state })
    .from(enrollmentTable)
    .where(
      sql`${enrollmentTable.personId} = ${personId} AND ${enrollmentTable.channel} = ${channel}`
    );
  return row?.state;
};

/** Runs raw SQL, for tests that set up a state directly. */
export const exec = (db: AgentDb, text: string) => db.execute(sql.raw(text));

export const pausedUntil = async (w: World, id = "alex") => {
  const [row] = await w.db
    .select({ pausedUntil: senderTable.pausedUntil })
    .from(senderTable)
    .where(eq(senderTable.id, id));
  return row?.pausedUntil ?? null;
};

/** A calendar kept in memory. */
export class FakeCal implements CalChannel {
  readonly all = new Map<string, CalBooking>();
  /** The error every read fails with, when set. */
  error: Error | undefined;
  free: string[] = [];
  readonly reads: string[] = [];

  /** Puts a booking on the calendar, or changes the one with its uid. */
  put(booking: Partial<CalBooking> & { uid: string }): CalBooking {
    const full: CalBooking = {
      attendees: [{ email: "someone@nowhere.example", name: "Someone Else" }],
      bookedAt: "2026-10-28T11:00:00.000Z",
      end: "2026-10-30T15:15:00.000Z",
      eventType: "15min",
      hostEmails: ["sam@acme.com"],
      hostUsername: "sam-lee",
      start: "2026-10-30T15:00:00.000Z",
      status: "accepted",
      ...this.all.get(booking.uid),
      ...booking,
    };
    this.all.set(full.uid, full);
    return full;
  }

  private read(op: string): Promise<void> {
    this.reads.push(op);
    return this.error ? Promise.reject(this.error) : Promise.resolve();
  }

  booking = async (uid: string): Promise<CalBooking | undefined> => {
    await this.read("booking");
    return this.all.get(uid);
  };

  changedBookings = async (since: string): Promise<CalBooking[]> => {
    await this.read(`changed since ${since}`);
    return [...this.all.values()];
  };

  freeTimes = async (): Promise<string[]> => {
    await this.read("free");
    return this.free;
  };
}

/** A drafter that writes a fixed line per kind and remembers what it was asked. */
export class FakeDrafter implements Drafter {
  readonly asked: DraftInput[] = [];
  /** What the next answers say, instead of the fixed line. */
  next: Partial<Draft> = {};
  /** How many more calls fail. */
  failures = 0;
  /** Set to test rewording of a fixed first message; unset, the copy goes out as it is. */
  vary?: Drafter["vary"];

  draft = (input: DraftInput): Promise<Draft> => {
    this.asked.push(input);
    if (this.failures > 0) {
      this.failures -= 1;
      return Promise.reject(new Error("drafter down"));
    }
    return Promise.resolve({
      basis: `${input.kind} for ${input.person.fullName}`,
      body: `${input.kind} draft for ${input.person.firstName ?? "them"}`,
      ...this.next,
    });
  };
}

/** A sorter that answers from a map of reply text to label. */
export class FakeSorter implements ReplySorter {
  readonly labels = new Map<string, Partial<ReplySort>>();

  sort = ({ text }: { text: string }): Promise<ReplySort> =>
    Promise.resolve({
      redirectTo: null,
      returnDate: null,
      summary: text.slice(0, 40),
      type: "interested",
      unsubscribe: false,
      ...this.labels.get(text),
    });
}

/** A Slack channel kept in memory: posts, edits, thread replies and reactions. */
export class FakeSlack implements SlackChannel {
  private seq = 1000;
  readonly messages = new Map<
    string,
    SlackThreadMessage & { channel?: string; thread?: string }
  >();
  /** The channel of each thread read, in order. */
  readonly reads: string[] = [];

  post = (
    channel: string,
    text: string,
    threadTs?: string
  ): Promise<string> => {
    this.seq += 1;
    const ts = `${this.seq}.000100`;
    this.messages.set(ts, {
      channel,
      reactions: [],
      text,
      thread: threadTs,
      ts,
      user: "UBOT",
    });
    return Promise.resolve(ts);
  };

  update = (_c: string, ts: string, text: string): Promise<void> => {
    const m = this.messages.get(ts);
    if (m) {
      this.messages.set(ts, { ...m, text });
    }
    return Promise.resolve();
  };

  thread = (channel: string, ts: string): Promise<SlackThreadMessage[]> => {
    this.reads.push(channel);
    return Promise.resolve(
      [...this.messages.values()].filter((m) => m.ts === ts || m.thread === ts)
    );
  };

  /** Top-level posts, oldest first. */
  posts = (): (SlackThreadMessage & { channel?: string; thread?: string })[] =>
    [...this.messages.values()].filter((m) => !m.thread);

  react = (ts: string, name: string, user: string): void => {
    const m = this.messages.get(ts);
    if (m) {
      this.messages.set(ts, {
        ...m,
        reactions: [...m.reactions, { name, users: [user] }],
      });
    }
  };

  reply = (ts: string, text: string, user: string): void => {
    this.seq += 1;
    const replyTs = `${this.seq}.000100`;
    this.messages.set(replyTs, {
      reactions: [],
      text,
      thread: ts,
      ts: replyTs,
      user,
    });
  };
}
