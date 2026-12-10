import { unipileCalls } from "#engine/outbound/channels/calls.js";
import type { CorsairMcp } from "#engine/outbound/channels/mcp.js";
import type {
  ChatMessage,
  ChatSummary,
  LinkedInChannel,
  LinkedInProfile,
  ProfileViews,
  SentInvite,
  WriteResult,
} from "#engine/outbound/channels/types.js";
import { allPages } from "#engine/outbound/time.js";

/**
 * LinkedIn through Corsair's Unipile plugin (API v2), over Corsair MCP. LinkedIn's first DM goes
 * through the inbox (`inboxes.startChat`): `chats.start` answers 501 on LinkedIn.
 */

const MAX_PAGES = 20;

/**
 * Pending sent invitations asked for per page. Left unset, Unipile answers 20 with no `next_cursor`,
 * so the engine saw only the newest 20 invites, read every older lead's profile each day to find out
 * what happened, and couldn't find older invites to withdraw (11-12).
 */
const SENT_INVITES_PAGE = 100;

/** Where a page of sent invites starts: the page token is "c:<next_cursor>" or "o:<offset>". */
const sentInvitesAt = (
  token: string | undefined
): { cursor?: string; offset: number } => {
  if (token?.startsWith("c:")) {
    return { cursor: token.slice(2), offset: 0 };
  }
  return { offset: token?.startsWith("o:") ? Number(token.slice(2)) : 0 };
};

/** The next page's token: Unipile's cursor when it gives one, else the next offset after a full page. */
const nextSentInvites = (
  at: { cursor?: string; offset: number },
  cursor: string | undefined,
  count: number
): string | undefined => {
  if (cursor) {
    return `c:${cursor}`;
  }
  return !at.cursor && count >= SENT_INVITES_PAGE
    ? `o:${at.offset + SENT_INVITES_PAGE}`
    : undefined;
};

const sentInvite = (r: Json): SentInvite[] => {
  const providerId = str(record(r.user).id);
  const requestId = str(r.id);
  return providerId && requestId
    ? [{ createdAt: str(r.created_at), providerId, requestId }]
    : [];
};

type Json = Record<string, unknown>;

const record = (value: unknown): Json =>
  value && typeof value === "object" ? (value as Json) : {};

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

const MINUTES: Record<string, number> = {
  DAY: 1440,
  HOUR: 60,
  MINUTE: 1,
  MONTH: 43_200,
  WEEK: 10_080,
  YEAR: 525_600,
};

/** LinkedIn's "last visited 3 DAY ago" as a date, or null when it gives none. */
const visitedAt = (now: Date, value: unknown): Date | null => {
  const v = record(value);
  const minutes = MINUTES[str(v.unit) ?? ""];
  return minutes !== undefined && typeof v.value === "number"
    ? new Date(now.getTime() - v.value * minutes * 60_000)
    : null;
};

/**
 * A write's result: the plugin's typed result, or `{ parse_warning, raw }` when Unipile's response
 * didn't match the schema (the write still happened).
 */
export const writeResult = (result: unknown, idField: string): WriteResult => {
  const r = record(result);
  if (typeof r.parse_warning === "string") {
    return { id: str(record(r.raw)[idField]), parseWarning: r.parse_warning };
  }
  return { id: str(r[idField]) };
};

const page = (value: unknown) => {
  const r = record(value);
  return {
    data: Array.isArray(r.data) ? (r.data as unknown[]).map(record) : [],
    next: str(r.next_cursor),
  };
};

/**
 * The LinkedIn channel on Corsair MCP: reads through `search` with a `script`, writes through `run_script`, one
 * operation per script with the same arguments the SDK channel used.
 *
 * @param mcp - The Corsair MCP client.
 * @returns The channel.
 */
export const unipileChannel = (mcp: CorsairMcp): LinkedInChannel => ({
  async accountState(accountId) {
    const a = record(await mcp.read(unipileCalls.accountState(accountId)));
    return { locked: a.is_locked === true, status: str(a.status) ?? "unknown" };
  },

  async cancelInvite(accountId, requestId) {
    return writeResult(
      await mcp.write(unipileCalls.cancelInvite(accountId, requestId)),
      "object"
    );
  },

  async chatRestricted(accountId, chatId) {
    const chat = record(
      await mcp.read(unipileCalls.chatState(accountId, chatId))
    );
    const restrictions = Array.isArray(chat.restrictions)
      ? chat.restrictions
      : [];
    return chat.is_readonly === true || restrictions.includes("send_message");
  },

  async findChats(accountId, providerId) {
    const res = page(
      await mcp.read(unipileCalls.findChats(accountId, providerId))
    );
    return res.data
      .map((c) => str(c.chat_id))
      .filter((id): id is string => id !== undefined);
  },

  async getProfile(accountId, user, sections) {
    const p = record(
      await mcp.read(unipileCalls.getProfile(accountId, user, sections))
    );
    const specifics = record(p.specifics);
    const providerId = str(p.id);
    if (!providerId) {
      throw new Error(`Unipile returned a profile with no id for ${user}`);
    }
    const bool = (value: unknown) =>
      typeof value === "boolean" ? value : undefined;
    const profile: LinkedInProfile = {
      canSendInmail: bool(specifics.can_send_inmail),
      displayName: str(p.display_name),
      ...(Array.isArray(specifics.education)
        ? {
            education: specifics.education.map((raw) => {
              const e = record(raw);
              return {
                degree: str(e.degree),
                endedOn: str(e.ended_on),
                school: str(record(e.school).name),
                startedOn: str(e.started_on),
              };
            }),
          }
        : {}),
      firstName: str(p.first_name),
      headline: str(p.description),
      inviteStatus: str(specifics.relation_request_status),
      isOpenProfile: bool(specifics.is_open_profile),
      isPremium: bool(p.is_premium) ?? bool(specifics.is_premium),
      networkDistance: str(specifics.network_distance),
      notifyVisitToken: str(specifics.notify_visit_token),
      providerId,
    };
    return profile;
  },

  async inmailCredits(accountId) {
    const r = record(await mcp.read(unipileCalls.inmailCredits(accountId)));
    const { classic } = record(r.credits);
    return typeof classic === "number" ? classic : 0;
  },

  async invite(accountId, providerId, note) {
    return writeResult(
      await mcp.write(unipileCalls.invite(accountId, providerId, note)),
      "id"
    );
  },

  listMessages(accountId, chatId, after) {
    return allPages<ChatMessage>(async (cursor) => {
      const res = page(
        await mcp.read(
          unipileCalls.listMessages(accountId, chatId, { after, cursor })
        )
      );
      return {
        items: res.data
          // LinkedIn's own lines ("accepted your invitation") and deleted messages say nothing.
          .filter((m) => !(m.is_event || m.is_deleted))
          .map((m) => ({
            at: str(m.timestamp) ?? "",
            fromThem: m.is_sender === false,
            id: str(m.id) ?? "",
            text: str(m.text),
          })),
        next: res.next,
      };
    }, MAX_PAGES);
  },

  listRecentChats(accountId, inboxId, after) {
    return allPages<ChatSummary>(async (cursor) => {
      const res = page(
        await mcp.read(
          unipileCalls.listChats(accountId, inboxId, { after, cursor })
        )
      );
      return {
        items: res.data.map((c) => ({
          chatId: str(c.id) ?? "",
          lastMessageAt: str(c.last_message_timestamp),
          providerId: str(record(c.user).id) ?? str(c.user_id),
        })),
        next: res.next,
      };
    }, MAX_PAGES);
  },

  listSentInvites(accountId) {
    return allPages<SentInvite>(async (token) => {
      const at = sentInvitesAt(token);
      const res = page(
        await mcp.read(
          unipileCalls.listSentInvites(
            accountId,
            at.cursor
              ? { cursor: at.cursor }
              : { limit: SENT_INVITES_PAGE, offset: at.offset }
          )
        )
      );
      return {
        items: res.data.flatMap(sentInvite),
        next: nextSentInvites(at, res.next, res.data.length),
      };
    }, MAX_PAGES);
  },

  async profileViews(accountId, days, now): Promise<ProfileViews> {
    const r = record(
      await mcp.read(unipileCalls.profileViews(accountId, days))
    );
    const { views_count: total } = record(r.analytics);
    const entities = Array.isArray(r.entities) ? r.entities : [];
    return {
      total: typeof total === "number" ? total : null,
      viewers: entities.map((e) => {
        const v = record(e);
        return {
          providerId: str(v.id) ?? null,
          publicId: str(v.public_identifier)?.toLowerCase() ?? null,
          seenAt: visitedAt(now, v.last_visited),
        };
      }),
    };
  },

  async sendMessage(accountId, chatId, text) {
    return writeResult(
      await mcp.write(unipileCalls.sendMessage(accountId, chatId, text)),
      "message_id"
    );
  },

  async startChat(accountId, inboxId, providerId, text) {
    return writeResult(
      await mcp.write(
        unipileCalls.startChat(accountId, inboxId, providerId, text)
      ),
      "chat_id"
    );
  },

  async startInmail(accountId, inboxId, providerId, text) {
    return writeResult(
      await mcp.write(
        unipileCalls.startInmail(accountId, inboxId, providerId, text)
      ),
      "chat_id"
    );
  },

  async visitProfile(accountId, token) {
    return writeResult(
      await mcp.write(unipileCalls.visitProfile(accountId, token)),
      "object"
    );
  },
});
