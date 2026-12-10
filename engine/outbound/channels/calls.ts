import type {
  EmailLead,
  XSealedMessage,
} from "#engine/outbound/channels/types.js";

/**
 * One Corsair operation and its arguments, as a script calls it and as a standing approval judges it.
 *
 * @remarks
 * The channels build their scripts from these and the engine checks approvals against the same
 * objects, so the operation and arguments a grant covers are exactly the ones sent.
 */
export interface CorsairCall {
  readonly args: Readonly<Record<string, unknown>>;
  readonly operation: string;
  /** Corsair's per-call options, sent as the second argument: `{ as: "Account 3" }` picks a connection. */
  readonly options?: Readonly<Record<string, unknown>>;
}

const call = (
  operation: string,
  args: Record<string, unknown>,
  options?: Record<string, unknown>
): CorsairCall =>
  options ? { args, operation, options } : { args, operation };

/** The Unipile operations the LinkedIn lane uses, with the arguments the SDK channel used. */
export const unipileCalls = {
  accountState: (accountId: string) =>
    call("unipile.api.accounts.get", { account_id: accountId }),
  cancelInvite: (accountId: string, requestId: string) =>
    call("unipile.api.relationRequests.cancel", {
      account_id: accountId,
      request_id: requestId,
    }),
  /** One chat with its `is_readonly` flag and `restrictions` list. */
  chatState: (accountId: string, chatId: string) =>
    call("unipile.api.chats.get", { account_id: accountId, chat_id: chatId }),
  findChats: (accountId: string, providerId: string) =>
    call("unipile.api.users.getChat", {
      account_id: accountId,
      user_id: providerId,
    }),
  getProfile: (accountId: string, user: string, sections?: readonly string[]) =>
    call("unipile.api.users.getProfile", {
      account_id: accountId,
      user_id: user,
      ...(sections?.length ? { with_sections: [...sections] } : {}),
    }),
  inmailCredits: (accountId: string) =>
    call("unipile.api.linkedin.getInmailCredits", { account_id: accountId }),
  invite: (accountId: string, providerId: string, note?: string) =>
    call("unipile.api.relationRequests.create", {
      account_id: accountId,
      user_id: providerId,
      ...(note ? { message: note } : {}),
    }),
  listChats: (
    accountId: string,
    inboxId: string,
    page: { after?: string; cursor?: string }
  ) =>
    call("unipile.api.inboxes.listChats", {
      account_id: accountId,
      inbox_id: inboxId,
      ...(page.cursor ? { cursor: page.cursor } : { after: page.after }),
    }),
  listInboxes: (accountId: string) =>
    call("unipile.api.inboxes.list", { account_id: accountId }),
  listMessages: (
    accountId: string,
    chatId: string,
    page: { after?: string; cursor?: string }
  ) =>
    call("unipile.api.messages.list", {
      account_id: accountId,
      chat_id: chatId,
      ...(page.cursor ? { cursor: page.cursor } : {}),
      ...(!page.cursor && page.after ? { after: page.after } : {}),
    }),
  /** One page of pending sent invitations: by `cursor` when Unipile gave one, else by `offset`. */
  listSentInvites: (
    accountId: string,
    page: { cursor?: string; limit?: number; offset?: number } = {}
  ) =>
    call("unipile.api.relationRequests.list", {
      account_id: accountId,
      type: "sent",
      ...(page.cursor
        ? { cursor: page.cursor }
        : {
            ...(page.limit ? { limit: page.limit } : {}),
            ...(page.offset ? { offset: page.offset } : {}),
          }),
    }),
  /**
   * Who viewed the account's own profile in the last `days` (14, 28, 90 or 365). LinkedIn names only
   * the latest ~25 viewers, and a limit of 100 makes Unipile answer 500 for a busy profile (the team's,
   * 11-06), so one page of 50 covers them.
   */
  profileViews: (accountId: string, days: number) =>
    call("unipile.api.linkedin.listProfileViews", {
      account_id: accountId,
      date_range: days,
      limit: 50,
    }),
  sendMessage: (accountId: string, chatId: string, text: string) =>
    call("unipile.api.messages.send", {
      account_id: accountId,
      chat_id: chatId,
      text,
    }),
  startChat: (
    accountId: string,
    inboxId: string,
    providerId: string,
    text: string
  ) =>
    call("unipile.api.inboxes.startChat", {
      account_id: accountId,
      inbox_id: inboxId,
      text,
      users_ids: providerId,
    }),
  /**
   * `inboxes.startChat` with LinkedIn's InMail flag. LinkedIn takes a credit unless they have an Open
   * Profile. Classic InMail takes no subject through Unipile (only Sales Navigator and Recruiter do).
   */
  startInmail: (
    accountId: string,
    inboxId: string,
    providerId: string,
    text: string
  ) =>
    call("unipile.api.inboxes.startChat", {
      account_id: accountId,
      inbox_id: inboxId,
      specifics: { linkedin: { classic: { inmail: true } } },
      text,
      users_ids: providerId,
    }),
  visitProfile: (accountId: string, token: string) =>
    call("unipile.api.users.visitProfile", { account_id: accountId, token }),
};

/** The Instantly operations the email lane uses. */
export const instantlyCalls = {
  /**
   * `skip_if_in_workspace`: re-adding a lead who already replied restarts their sequence at step 1,
   * and every upload counts toward the plan's lifetime contact limit.
   */
  addLeads: (campaignId: string, leads: readonly EmailLead[]) =>
    call("instantly.api.leads.addBulk", {
      campaign_id: campaignId,
      leads,
      skip_if_in_workspace: true,
    }),
  blockEmail: (email: string) =>
    call("instantly.api.blocklist.add", { bl_value: email }),
  listLeads: (campaignId: string, cursor?: string) =>
    call("instantly.api.leads.list", {
      campaign: campaignId,
      limit: 100,
      ...(cursor ? { starting_after: cursor } : {}),
    }),
  listReplies: (campaignId: string, after: string, cursor?: string) =>
    call("instantly.api.emails.list", {
      campaign_id: campaignId,
      email_type: "received",
      limit: 100,
      min_timestamp_created: after,
      ...(cursor ? { starting_after: cursor } : {}),
    }),
};

/** Bookings per page. */
export const CAL_PAGE = 50;

/** The X fields the lane reads about a person, as the plugin names them. */
const X_USER_FIELDS = [
  "created_at",
  "description",
  "location",
  "protected",
  "public_metrics",
  "receives_your_dm",
  "url",
];

/**
 * The X operations the X lane uses, each on one connected X account (`as`, e.g. "Account 3").
 *
 * @remarks
 * X bills each call (pay per use, 11-25): a user read $0.010, a post read $0.005, a DM event read
 * $0.010, a DM $0.015, a post $0.015 ($0.20 with a link). `receives_your_dm` is X's answer for the
 * account asking, so the lookup runs on the sender's own account.
 */
const X_CHAT_EVENT_FIELDS = [
  "conversation_id",
  "created_at",
  "encoded_event",
  "id",
  "sender_id",
];

export const xCalls = {
  /** Direct conversations that changed since a moment, with who is in them. */
  changedChats: (account: string, since: string, page?: string) =>
    call(
      "twitter.api.chat.conversations.list",
      {
        "chat_conversation.fields": ["id", "type", "updated_at"],
        expansions: ["participant_ids"],
        start_time: since,
        type: "direct",
        ...(page ? { pagination_token: page } : {}),
      },
      { as: account }
    ),
  /** The X Chat conversation with one person, newest first, as X stores it. */
  chatEvents: (account: string, participantId: string, max = 50) =>
    call(
      "twitter.api.chat.conversations.listEvents",
      {
        "chat_message_event.fields": X_CHAT_EVENT_FIELDS,
        id: participantId,
        max_results: max,
      },
      { as: account }
    ),
  /** Their DM conversation with the account, newest first, with who sent each message. */
  dmEvents: (account: string, participantId: string, max = 10) =>
    call(
      "twitter.api.directMessages.events.listWithParticipant",
      {
        "dm_event.fields": [
          "created_at",
          "dm_conversation_id",
          "event_type",
          "id",
          "text",
        ],
        event_types: ["MessageCreate"],
        expansions: ["sender_id"],
        max_results: max,
        participant_id: participantId,
      },
      { as: account }
    ),
  /** Their newest original posts, replies and reposts left out. */
  posts: (account: string, userId: string, max = 10) =>
    call(
      "twitter.api.users.posts",
      {
        exclude: ["replies", "retweets"],
        id: userId,
        max_results: max,
        "post.fields": ["created_at", "conversation_id", "text"],
      },
      { as: account }
    ),
  publicKeys: (account: string, userIds: readonly string[]) =>
    call(
      "twitter.api.users.publicKeys.getMany",
      {
        ids: [...userIds],
        "public_key.fields": [
          "public_key",
          "signing_public_key",
          "identity_public_key_signature",
          "public_key_version",
          "user_id",
        ],
      },
      { as: account }
    ),
  replyToPost: (account: string, postId: string, text: string) =>
    call(
      "twitter.api.tweets.createReply",
      { inReplyToTweetId: postId, text },
      { as: account }
    ),
  /** An encrypted X Chat message. Its text is readable only to the two people, so a grant can't judge it. */
  sendChat: (account: string, participantId: string, message: XSealedMessage) =>
    call(
      "twitter.api.chat.messages.send",
      {
        encoded_message_create_event: message.event,
        encoded_message_event_signature: message.signature,
        id: participantId,
        message_id: message.messageId,
        ...(message.xdkVersion ? { xdk_version: message.xdkVersion } : {}),
      },
      { as: account }
    ),
  sendDm: (account: string, participantId: string, text: string) =>
    call(
      "twitter.api.directMessages.sendToParticipant",
      { participant_id: participantId, text },
      { as: account }
    ),
  /** The profile, with their newest post (replies included) to tell when they were last active. */
  user: (account: string, username: string) =>
    call(
      "twitter.api.users.getByUsername",
      {
        expansions: ["most_recent_post_id"],
        "post.fields": ["created_at", "text"],
        "user.fields": X_USER_FIELDS,
        username,
      },
      { as: account }
    ),
};

const calOptions = (connection?: string) =>
  connection ? { as: connection } : undefined;

/** The Cal.com operations the engine uses. All of them are reads. */
export const calCalls = {
  booking: (uid: string, connection?: string) =>
    call("cal.api.bookings.get", { uid }, calOptions(connection)),
  /** One page of bookings made (`afterCreatedAt`) or changed (`afterUpdatedAt`) since a moment. */
  bookings: (
    by: "afterCreatedAt" | "afterUpdatedAt",
    since: string,
    skip: number,
    connection?: string
  ) =>
    call(
      "cal.api.bookings.list",
      { [by]: since, skip, sortCreated: "asc", take: CAL_PAGE },
      calOptions(connection)
    ),
  freeTimes: (
    link: { event: string; username: string },
    from: string,
    to: string,
    connection?: string
  ) =>
    call(
      "cal.api.slots.list",
      {
        end: to,
        eventTypeSlug: link.event,
        start: from,
        timeZone: "UTC",
        username: link.username,
      },
      calOptions(connection)
    ),
};

/** What X bills per call, in US cents, for the cost log on each touch. */
export const X_CENTS: Readonly<Record<string, number>> = {
  dmEvent: 1,
  dmSend: 1.5,
  post: 1.5,
  postRead: 0.5,
  userRead: 1,
};

const OPERATION = /^[a-z][a-zA-Z0-9]*\.api(?:\.[a-zA-Z0-9]+)+$/;

/**
 * The script body that makes exactly one call: `return await corsair.<operation>(<JSON args>);`.
 *
 * @remarks
 * The arguments are JSON, which is also a valid JavaScript expression, so nothing in a lead's data
 * can change what the script does. The operation is checked against the plain dotted form.
 *
 * @param c - The call.
 * @returns The script.
 */
export const scriptFor = (c: CorsairCall): string => {
  if (!OPERATION.test(c.operation)) {
    throw new Error(`Not a Corsair operation: ${c.operation.slice(0, 100)}`);
  }
  const options = c.options ? `, ${JSON.stringify(c.options)}` : "";
  return `return await corsair.${c.operation}(${JSON.stringify(c.args)}${options});`;
};
