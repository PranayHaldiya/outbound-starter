import { xCalls } from "#engine/outbound/channels/calls.js";
import { CorsairCallError } from "#engine/outbound/channels/errors.js";
import type { CorsairMcp } from "#engine/outbound/channels/mcp.js";
import type {
  WriteResult,
  XChangedChat,
  XChannel,
  XChatEvent,
  XDmEvent,
  XPost,
  XUser,
} from "#engine/outbound/channels/types.js";

/**
 * X through Corsair's X plugin (api.x.com v2), over Corsair MCP, on one of the org's connected X
 * accounts. Field names were checked live on 11-26: `receives_your_dm` on the user, the newest post
 * under `includes.posts` with `expansions: most_recent_post_id`, and `sender_id` on a DM event only
 * with `expansions: sender_id`.
 */

type Json = Record<string, unknown>;

const record = (value: unknown): Json =>
  value && typeof value === "object" ? (value as Json) : {};

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

const list = (value: unknown): Json[] =>
  Array.isArray(value) ? (value as unknown[]).map(record) : [];

const strings = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((v): v is string => typeof v === "string")
    : [];

const ID_SEPARATOR = /[:-]/;

/** Pages of changed conversations read at most in one pass. */
const CHANGED_CHAT_PAGES = 5;

/**
 * X answers some refusals as a 200 with `errors` and no `data`. Those never happened, so they throw
 * with X's status (403 for closed DMs, 404 for a gone post), which the engine files as failed.
 */
const refused = (r: Json, what: string): CorsairCallError => {
  const [first] = list(r.errors);
  const status = typeof first?.status === "number" ? first.status : 400;
  const detail = str(first?.detail) ?? str(first?.title) ?? "no detail";
  return new CorsairCallError(
    `X refused ${what} (app answered ${status}): ${detail}`,
    undefined,
    status
  );
};

const post = (p: Json): XPost[] => {
  const id = str(p.id);
  const at = str(p.created_at);
  return id && at ? [{ at, id, text: str(p.text) ?? "" }] : [];
};

/**
 * The X channel on Corsair MCP: reads through `search` with a `script`, writes through `run_script`, one operation
 * per script.
 *
 * @param mcp - The Corsair MCP client.
 * @returns The channel.
 */
export const xChannel = (mcp: CorsairMcp): XChannel => ({
  async changedChats(account, since) {
    const out: XChangedChat[] = [];
    const next = async (page: string | undefined, n: number): Promise<void> => {
      const r = record(
        await mcp.read(xCalls.changedChats(account, since, page))
      );
      out.push(
        ...list(r.data).map((c) => {
          const people = strings(c.participant_ids);
          return {
            // A direct conversation's id is both people's ids, for when X leaves the list out.
            participants: people.length
              ? people
              : (str(c.id) ?? "").split(ID_SEPARATOR).filter(Boolean),
            updatedAt: str(c.updated_at),
          };
        })
      );
      const meta = record(r.meta);
      const token = str(meta.next_token);
      if (token && meta.has_more !== false && n < CHANGED_CHAT_PAGES) {
        await next(token, n + 1);
      }
    };
    await next(undefined, 1);
    return out;
  },

  async chatEvents(account, participantId) {
    const r = record(await mcp.read(xCalls.chatEvents(account, participantId)));
    const events = list(r.data).flatMap((e): XChatEvent[] => {
      const id = str(e.id);
      const at = str(e.created_at);
      const encoded = str(e.encoded_event);
      return id && at && encoded
        ? [{ at, encoded, id, senderId: str(e.sender_id) }]
        : [];
    });
    return {
      conversationId: list(r.data).map((e) => str(e.conversation_id))[0],
      events,
      keyEvents: strings(record(r.meta).conversation_key_events),
    };
  },

  async dmEvents(account, participantId) {
    const r = record(await mcp.read(xCalls.dmEvents(account, participantId)));
    return list(r.data).flatMap((e): XDmEvent[] => {
      const id = str(e.id);
      const at = str(e.created_at);
      return id && at
        ? [
            {
              at,
              conversationId: str(e.dm_conversation_id),
              id,
              senderId: str(e.sender_id),
              text: str(e.text),
            },
          ]
        : [];
    });
  },

  async publicKeys(account, userIds) {
    const r = record(await mcp.read(xCalls.publicKeys(account, userIds)));
    const out: Record<string, Json[]> = {};
    for (const key of list(r.data)) {
      const id = str(key.user_id);
      if (id) {
        out[id] = [...(out[id] ?? []), key];
      }
    }
    return out;
  },

  async recentPosts(account, userId) {
    const r = record(await mcp.read(xCalls.posts(account, userId)));
    return list(r.data).flatMap(post);
  },

  async replyToPost(account, postId, text): Promise<WriteResult> {
    const r = record(
      await mcp.write(xCalls.replyToPost(account, postId, text))
    );
    const id = str(record(r.data).id);
    if (!id && r.errors) {
      throw refused(r, "the reply");
    }
    return { id };
  },

  async sendChat(account, participantId, message): Promise<WriteResult> {
    const r = record(
      await mcp.write(xCalls.sendChat(account, participantId, message))
    );
    if (!str(record(r.data).encoded_message_event) && r.errors) {
      throw refused(r, "the X Chat message");
    }
    return { id: message.messageId };
  },

  async sendDm(account, participantId, text): Promise<WriteResult> {
    const r = record(
      await mcp.write(xCalls.sendDm(account, participantId, text))
    );
    const data = record(r.data);
    const id = str(data.dm_conversation_id);
    if (!(id || str(data.dm_event_id)) && r.errors) {
      throw refused(r, "the DM");
    }
    return { id };
  },

  async user(account, username) {
    const r = record(await mcp.read(xCalls.user(account, username)));
    const u = record(r.data);
    const id = str(u.id);
    if (!id) {
      return;
    }
    const [newest] = list(record(r.includes).posts).flatMap(post);
    const metrics = record(u.public_metrics);
    return {
      createdAt: str(u.created_at),
      description: str(u.description),
      dmOpen:
        typeof u.receives_your_dm === "boolean"
          ? u.receives_your_dm
          : undefined,
      followers:
        typeof metrics.followers_count === "number"
          ? metrics.followers_count
          : undefined,
      id,
      lastPostAt: newest?.at,
      location: str(u.location),
      name: str(u.name),
      protected: u.protected === true,
      username: str(u.username) ?? username,
    } satisfies XUser;
  },
});
