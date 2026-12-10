import { instantlyCalls } from "#engine/outbound/channels/calls.js";
import type { CorsairMcp } from "#engine/outbound/channels/mcp.js";
import type {
  AddLeadsResult,
  EmailChannel,
  EmailReply,
  LeadStatus,
} from "#engine/outbound/channels/types.js";
import { allPages } from "#engine/outbound/time.js";

/**
 * Email through Corsair's Instantly plugin (API v2), over Corsair MCP. Instantly runs the sequence,
 * mailbox rotation, warm-up and the sending schedule; the engine only adds leads, reads replies and
 * stops leads who answered on LinkedIn.
 */

const MAX_PAGES = 50;

type Json = Record<string, unknown>;

const record = (value: unknown): Json =>
  value && typeof value === "object" ? (value as Json) : {};

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value ? value : undefined;

const items = (value: unknown) => {
  const r = record(value);
  return {
    data: Array.isArray(r.items) ? (r.items as unknown[]).map(record) : [],
    next: str(r.next_starting_after),
  };
};

const addResult = (result: Json): AddLeadsResult => {
  if (typeof result.parse_warning === "string") {
    return {
      createdIds: {},
      parseWarning: result.parse_warning,
      skipped: 0,
      uploaded: 0,
    };
  }
  const createdIds: Record<string, string> = {};
  const created = Array.isArray(result.created_leads)
    ? (result.created_leads as unknown[]).map(record)
    : [];
  for (const lead of created) {
    const id = str(lead.id);
    const email = str(lead.email);
    if (id && email) {
      createdIds[email.toLowerCase()] = id;
    }
  }
  return {
    createdIds,
    remainingInPlan:
      typeof result.remaining_in_plan === "number"
        ? result.remaining_in_plan
        : undefined,
    skipped:
      Number(result.skipped_count ?? 0) +
      Number(result.duplicated_leads ?? 0) +
      Number(result.in_blocklist ?? 0),
    uploaded: Number(result.leads_uploaded ?? 0),
  };
};

/**
 * The email channel on Corsair MCP.
 *
 * @param mcp - The Corsair MCP client.
 * @returns The channel.
 */
export const instantlyChannel = (mcp: CorsairMcp): EmailChannel => ({
  async addLeads(campaignId, leads) {
    return addResult(
      record(await mcp.write(instantlyCalls.addLeads(campaignId, leads)))
    );
  },

  async blockEmail(email) {
    const result = record(await mcp.write(instantlyCalls.blockEmail(email)));
    return {
      id: str(result.id),
      parseWarning: str(result.parse_warning),
    };
  },

  listLeadStatuses(campaignId) {
    return allPages<LeadStatus>(async (cursor) => {
      const res = items(
        await mcp.read(instantlyCalls.listLeads(campaignId, cursor))
      );
      const out: LeadStatus[] = [];
      for (const lead of res.data) {
        const email = str(lead.email);
        if (email) {
          out.push({
            email: email.toLowerCase(),
            replies:
              typeof lead.email_reply_count === "number"
                ? lead.email_reply_count
                : undefined,
            status: typeof lead.status === "number" ? lead.status : undefined,
          });
        }
      }
      return { items: out, next: res.next };
    }, MAX_PAGES);
  },

  listReplies(campaignId, after) {
    return allPages<EmailReply>(async (cursor) => {
      const res = items(
        await mcp.read(instantlyCalls.listReplies(campaignId, after, cursor))
      );
      const out: EmailReply[] = [];
      for (const e of res.data) {
        const leadEmail = (
          str(e.lead) ??
          str(e.from_address_email) ??
          ""
        ).toLowerCase();
        const id = str(e.id);
        if (leadEmail && id) {
          const body = e.body && typeof e.body === "object" ? e.body : {};
          out.push({
            at: str(e.timestamp_created) ?? new Date().toISOString(),
            id,
            isAutoReply: Boolean(e.is_auto_reply),
            leadEmail,
            text:
              str((body as Record<string, unknown>).text) ??
              str(e.content_preview),
          });
        }
      }
      return { items: out, next: res.next };
    }, MAX_PAGES);
  },
});
