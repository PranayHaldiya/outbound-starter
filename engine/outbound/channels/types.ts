/** One education entry from a LinkedIn profile read. */
export interface EducationEntry {
  readonly degree?: string;
  readonly endedOn?: string;
  readonly school?: string;
  readonly startedOn?: string;
}

/** Extra LinkedIn profile sections a read can load; each costs another request to LinkedIn. */
export type ProfileSection = "linkedin_education";

/**
 * What the engine needs from each channel. Production reaches Unipile and Instantly through Corsair
 * MCP; tests use fakes.
 */

export interface LinkedInProfile {
  /** LinkedIn says this sender may InMail them. */
  readonly canSendInmail?: boolean;
  readonly displayName?: string;
  /** Education entries, read only when the call asks for the section. */
  readonly education?: readonly EducationEntry[];
  readonly firstName?: string;
  readonly headline?: string;
  /** PENDING, IGNORED or WITHDRAWN when an invitation already exists. */
  readonly inviteStatus?: string;
  /** They take messages from anyone, so a Premium sender's InMail to them costs no credit. */
  readonly isOpenProfile?: boolean;
  /** The account has LinkedIn Premium; read on the sender's own profile (`me`). */
  readonly isPremium?: boolean;
  /** SELF, FIRST_DEGREE, SECOND_DEGREE, THIRD_DEGREE or OUT_OF_NETWORK. */
  readonly networkDistance?: string;
  readonly notifyVisitToken?: string;
  readonly providerId: string;
}

export interface SentInvite {
  readonly createdAt?: string;
  readonly providerId: string;
  readonly requestId: string;
}

export interface ChatSummary {
  readonly chatId: string;
  readonly lastMessageAt?: string;
  readonly providerId?: string;
}

export interface ChatMessage {
  readonly at: string;
  readonly fromThem: boolean;
  readonly id: string;
  readonly text?: string;
}

export interface WriteResult {
  readonly id?: string;
  /** Set when the provider accepted the write but its response didn't parse. */
  readonly parseWarning?: string;
}

/** How Unipile sees a connected account. */
export interface AccountState {
  /** Unipile has locked API access to the account. */
  readonly locked: boolean;
  /** `running` works; `disconnected` needs signing in again; `errored` is a Unipile, proxy or LinkedIn problem. */
  readonly status: string;
}

/** Someone who viewed the account's own profile. LinkedIn hides some viewers: then both ids are null. */
export interface ProfileViewer {
  readonly providerId: string | null;
  readonly publicId: string | null;
  /** Worked out from LinkedIn's "3 days ago"; null when LinkedIn gives no time. */
  readonly seenAt: Date | null;
}

/** The account's recent profile views: LinkedIn's total for the period and the viewers it names. */
export interface ProfileViews {
  readonly total: number | null;
  readonly viewers: readonly ProfileViewer[];
}

export interface LinkedInChannel {
  /** The account's connection state in Unipile. Reads no LinkedIn data. */
  accountState: (accountId: string) => Promise<AccountState>;
  cancelInvite: (accountId: string, requestId: string) => Promise<WriteResult>;
  /**
   * Whether LinkedIn refuses a new message in this chat. An InMail thread is read-only until the
   * other person answers.
   */
  chatRestricted: (accountId: string, chatId: string) => Promise<boolean>;
  findChats: (accountId: string, providerId: string) => Promise<string[]>;
  getProfile: (
    accountId: string,
    user: string,
    sections?: readonly ProfileSection[]
  ) => Promise<LinkedInProfile>;
  /** Classic InMail credits left on the account. */
  inmailCredits: (accountId: string) => Promise<number>;
  invite: (
    accountId: string,
    providerId: string,
    note?: string
  ) => Promise<WriteResult>;
  listMessages: (
    accountId: string,
    chatId: string,
    after?: string
  ) => Promise<ChatMessage[]>;
  listRecentChats: (
    accountId: string,
    inboxId: string,
    after: string
  ) => Promise<ChatSummary[]>;
  listSentInvites: (accountId: string) => Promise<SentInvite[]>;
  /** Who viewed the account's own profile in the last `days`; `now` turns "3 days ago" into a date. */
  profileViews: (
    accountId: string,
    days: number,
    now: Date
  ) => Promise<ProfileViews>;
  sendMessage: (
    accountId: string,
    chatId: string,
    text: string
  ) => Promise<WriteResult>;
  /** First message to a connection; returns the new chat id. */
  startChat: (
    accountId: string,
    inboxId: string,
    providerId: string,
    text: string
  ) => Promise<WriteResult>;
  /**
   * First message to someone who is not a connection, as an InMail. Free to an Open Profile from a
   * Premium account; otherwise it spends a credit. Returns the new chat id.
   */
  startInmail: (
    accountId: string,
    inboxId: string,
    providerId: string,
    text: string
  ) => Promise<WriteResult>;
  visitProfile: (accountId: string, token: string) => Promise<WriteResult>;
}

export interface EmailLead {
  readonly company_name?: string;
  readonly custom_variables?: Record<string, string | number | boolean | null>;
  readonly email: string;
  readonly first_name?: string;
  readonly job_title?: string;
  readonly last_name?: string;
  readonly personalization?: string;
  readonly website?: string;
}

export interface AddLeadsResult {
  readonly createdIds: Record<string, string>;
  readonly parseWarning?: string;
  /** Uploads left on the Instantly plan, when Instantly reports it. */
  readonly remainingInPlan?: number;
  readonly skipped: number;
  readonly uploaded: number;
}

export interface EmailReply {
  readonly at: string;
  readonly id: string;
  readonly isAutoReply?: boolean;
  readonly leadEmail: string;
  /** The reply's text, when Instantly returns it. */
  readonly text?: string;
}

export interface LeadStatus {
  readonly email: string;
  readonly replies?: number;
  /** 1 Active, 2 Paused, 3 Completed, -1 Bounced, -2 Unsubscribed, -3 Skipped. */
  readonly status?: number;
}

export interface EmailChannel {
  addLeads: (campaignId: string, leads: EmailLead[]) => Promise<AddLeadsResult>;
  /** Stops every Instantly campaign from emailing this address. */
  blockEmail: (email: string) => Promise<WriteResult>;
  listLeadStatuses: (campaignId: string) => Promise<LeadStatus[]>;
  listReplies: (campaignId: string, after: string) => Promise<EmailReply[]>;
}

/** One message in a Slack thread, with the reactions on it. */
export interface SlackThreadMessage {
  readonly reactions: readonly {
    readonly name: string;
    readonly users: readonly string[];
  }[];
  readonly text: string;
  readonly ts: string;
  readonly user?: string;
}

/** What the review lane needs from Slack. */
export interface SlackChannel {
  /** Posts a message, or a reply when `threadTs` is set, and returns its `ts`. */
  post: (channel: string, text: string, threadTs?: string) => Promise<string>;
  /** The parent message first, then its replies, oldest first. */
  thread: (channel: string, ts: string) => Promise<SlackThreadMessage[]>;
  update: (channel: string, ts: string, text: string) => Promise<void>;
}

/** An X user as the X lane reads them. */
export interface XUser {
  readonly createdAt?: string;
  readonly description?: string;
  /** X's `receives_your_dm` for the account that asked; undefined when X left it out. */
  readonly dmOpen?: boolean;
  readonly followers?: number;
  readonly id: string;
  /** When their newest post went out, replies included. */
  readonly lastPostAt?: string;
  readonly location?: string;
  readonly name?: string;
  readonly protected?: boolean;
  readonly username: string;
}

/** One X post. */
export interface XPost {
  readonly at: string;
  readonly id: string;
  readonly text: string;
}

/** One message in an X DM conversation. */
export interface XDmEvent {
  readonly at: string;
  readonly conversationId?: string;
  readonly id: string;
  readonly senderId?: string;
  readonly text?: string;
}

/** One event of an X Chat conversation as X stores it: encrypted, unless it is a plain DM. */
export interface XChatEvent {
  readonly at: string;
  readonly encoded: string;
  readonly id: string;
  readonly senderId?: string;
}

/** An X Chat conversation, newest event first, with the events that carry its keys. */
export interface XChatConversation {
  readonly conversationId?: string;
  readonly events: readonly XChatEvent[];
  readonly keyEvents: readonly string[];
}

/** A direct conversation that changed, and who is in it. */
export interface XChangedChat {
  readonly participants: readonly string[];
  readonly updatedAt?: string;
}

/** X users' public keys, by user id, as X returns them. */
export type XPublicKeys = Readonly<
  Record<string, readonly Readonly<Record<string, unknown>>[]>
>;

/**
 * What one X Chat event turned out to be: `text` and `attachment` are messages that could be read,
 * `sealed` is a message that couldn't, `plain` is an unencrypted DM (its text is in the legacy DM API),
 * `accept` is them accepting the request, and the rest isn't a message.
 */
export interface XChatReading {
  readonly kind:
    | "accept"
    | "attachment"
    | "key"
    | "other"
    | "plain"
    | "read"
    | "sealed"
    | "text";
  readonly text?: string;
}

/** Reads X Chat events on this machine. It decrypts; it can't send. */
export interface XChatReader {
  readonly read: (input: {
    /** The engine's sender id, whose saved key is used. */
    readonly account: string;
    /** Oldest first. */
    readonly events: readonly string[];
    readonly keyEvents: readonly string[];
    readonly me: string;
    readonly publicKeys: XPublicKeys;
  }) => Promise<{
    readonly events: readonly XChatReading[];
    /** False when there is no saved key for this account: messages come back `sealed`. */
    readonly readable: boolean;
  }>;
}

/** An answer sealed and signed for one X Chat conversation, as X's API takes it. */
export interface XSealedMessage {
  readonly event: string;
  readonly messageId: string;
  readonly signature: string;
  readonly xdkVersion?: string;
}

/** Why an answer wasn't sealed, and whether trying again later can help. */
export interface XSealRefusal {
  readonly later: boolean;
  readonly reason: string;
}

/**
 * Seals answers on this machine with a person's own X Chat key. It answers people who wrote, in a
 * conversation that has a key; it can't start one.
 */
export interface XChatSigner {
  readonly seal: (input: {
    readonly account: string;
    /** Oldest first, with at least one message of theirs. */
    readonly events: readonly string[];
    readonly keyEvents: readonly string[];
    readonly me: string;
    /** Both sides' keys, read just now. */
    readonly publicKeys: XPublicKeys;
    readonly text: string;
    /** Their X user id. */
    readonly to: string;
  }) => Promise<{ sealed: XSealedMessage } | { refused: XSealRefusal }>;
}

/** What the engine needs from X. `account` is the Corsair connection name, e.g. "Account 3". */
export interface XChannel {
  /** The direct conversations that changed since `since` (ISO), whoever they are with. */
  changedChats: (account: string, since: string) => Promise<XChangedChat[]>;
  /** The X Chat conversation with one person, newest event first. */
  chatEvents: (
    account: string,
    participantId: string
  ) => Promise<XChatConversation>;
  /** Their DM conversation with the account, newest first. */
  dmEvents: (account: string, participantId: string) => Promise<XDmEvent[]>;
  /** The X Chat public keys of these users, which signatures are checked against. */
  publicKeys: (
    account: string,
    userIds: readonly string[]
  ) => Promise<XPublicKeys>;
  /** Their newest original posts, newest first. */
  recentPosts: (account: string, userId: string) => Promise<XPost[]>;
  /** A public reply to one post; returns the new post's id. */
  replyToPost: (
    account: string,
    postId: string,
    text: string
  ) => Promise<WriteResult>;
  /** An answer in an encrypted conversation, sealed by {@link XChatSigner}. */
  sendChat: (
    account: string,
    participantId: string,
    message: XSealedMessage
  ) => Promise<WriteResult>;
  /** A DM; returns the conversation id. */
  sendDm: (
    account: string,
    participantId: string,
    text: string
  ) => Promise<WriteResult>;
  /** The profile by handle, or undefined when X has no such account. */
  user: (account: string, username: string) => Promise<XUser | undefined>;
}

/** A booking on someone's Cal.com calendar, cut down to what the engine uses. */
export interface CalBooking {
  /** Who it is with, the person who booked first. */
  readonly attendees: readonly {
    readonly email?: string;
    readonly name?: string;
  }[];
  readonly bookedAt: string;
  /** Whether our side or theirs cancelled or moved it, when Cal says. */
  readonly changedBy?: "host" | "guest";
  readonly end: string;
  /** The event type's name in its link, e.g. `15min`. */
  readonly eventType?: string;
  readonly hostEmails: readonly string[];
  readonly hostUsername?: string;
  /** The booking this one replaced. */
  readonly movedFrom?: string;
  /** The booking that replaced this one. */
  readonly movedTo?: string;
  readonly start: string;
  /** accepted, pending, cancelled or rejected. */
  readonly status: string;
  readonly uid: string;
}

/** Cal.com, read only: whose calendar it is comes from the Corsair connection. */
export interface CalChannel {
  /** One booking, or undefined when it is gone. */
  booking: (
    uid: string,
    connection?: string
  ) => Promise<CalBooking | undefined>;
  /** Bookings made or changed since a moment, whatever their status. */
  changedBookings: (
    since: string,
    connection?: string
  ) => Promise<CalBooking[]>;
  /** When a booking link can be booked, as ISO times. */
  freeTimes: (
    link: { readonly event: string; readonly username: string },
    from: Date,
    to: Date,
    connection?: string
  ) => Promise<string[]>;
}
