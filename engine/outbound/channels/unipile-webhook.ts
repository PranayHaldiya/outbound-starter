/**
 * How our Unipile webhook endpoint is doing, read from Unipile itself.
 *
 * @remarks
 * The only call that doesn't go through Corsair: the connection the engine uses can't read webhook
 * endpoints (403), so this asks with the service key the endpoint was made with. Read-only.
 */

const UNIPILE = "https://api.unipile.com/v2/webhooks";
const TIMEOUT_MS = 15_000;
/** Deliveries that failed within this long make the webhook unhealthy. */
const FAILED_WITHIN_MS = 60 * 60_000;

export interface WebhookHealth {
  readonly enabled: boolean;
  /** Deliveries that failed in the last hour. */
  readonly failed: number;
}

/** Reads how our webhook is doing; undefined when the endpoint is gone. */
export type WebhookCheck = (at: Date) => Promise<WebhookHealth | undefined>;

type Json = Record<string, unknown>;

const items = (body: unknown): Json[] => {
  const list = Array.isArray(body)
    ? body
    : ((body as Json | null)?.data ?? (body as Json | null)?.items);
  return Array.isArray(list) ? (list as Json[]) : [];
};

/**
 * The health check for one endpoint.
 *
 * @param opts - Unipile's service key, the endpoint's URL, and `fetch` for tests.
 * @returns The check.
 */
export const unipileWebhookCheck =
  (opts: { fetch?: typeof fetch; key: string; url: string }): WebhookCheck =>
  async (at) => {
    const get = async (path: string): Promise<unknown> => {
      const response = await (opts.fetch ?? fetch)(`${UNIPILE}${path}`, {
        headers: { accept: "application/json", "X-API-KEY": opts.key },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!response.ok) {
        throw new Error(
          `Unipile answered ${response.status} to the webhook check`
        );
      }
      return response.json();
    };
    const endpoint = items(await get("/endpoints/?limit=100")).find(
      (e) => e.url === opts.url
    );
    const id = typeof endpoint?.id === "string" ? endpoint.id : undefined;
    if (!(endpoint && id)) {
      return;
    }
    const since = new Date(at.getTime() - FAILED_WITHIN_MS).toISOString();
    const query = new URLSearchParams({
      created_after: since,
      endpoint_id: id,
      limit: "20",
      status: "failed",
    });
    return {
      enabled: endpoint.enabled !== false && endpoint.status !== "disabled",
      failed: items(await get(`/conversations/?${query}`)).length,
    };
  };
