import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { type AgentDb, agentDb } from "#lib/grants/config.js";

/**
 * The address of the agent's Corsair MCP server.
 *
 * @remarks
 * eve reads it when it builds, so set `CORSAIR_MCP_URL` before `eve dev` or a deploy. An empty value
 * counts as unset.
 *
 * @defaultValue `"https://mcp.corsair.dev/mcp"`, the shared address the agent signs in to.
 */
export const CORSAIR_MCP_URL =
  process.env.CORSAIR_MCP_URL || "https://mcp.corsair.dev/mcp";

/** A token and the time eve should ask for a new one, in milliseconds since the epoch. */
export interface CorsairToken {
  readonly expiresAt?: number;
  readonly token: string;
}

/** What one sign-in leaves behind. */
export interface CorsairSignIn {
  readonly accessToken: string;
  readonly clientId: string;
  readonly expiresInSeconds: number;
  readonly refreshToken: string;
  readonly tokenEndpoint: string;
}

/** Injection points for tests. */
export interface SignInDeps {
  readonly fetch: typeof fetch;
  readonly now: () => number;
}

/**
 * Refresh this long before a token expires, so a call in flight never carries an expired one.
 */
const EXPIRY_MARGIN_MS = 60_000;

/** The one sign-in the agent holds. */
const SIGN_IN_ID = "default";

const SIGN_IN_REQUIRED = "Corsair isn't signed in. Run pnpm corsair:login.";

/**
 * The agent's Corsair sign-in. Tokens are sealed with `CORSAIR_TOKEN_KEY`, so a read of the table
 * alone opens nothing.
 */
const authTable = pgTable("agent_corsair_auth", {
  accessEnc: text("access_enc"),
  accessExpiresAt: timestamp("access_expires_at", { withTimezone: true }),
  clientId: text("client_id").notNull(),
  id: text("id").primaryKey(),
  refreshEnc: text("refresh_enc").notNull(),
  tokenEndpoint: text("token_endpoint").notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

const SCHEMA_SQL = sql`
  CREATE TABLE IF NOT EXISTS agent_corsair_auth (
    id text PRIMARY KEY,
    client_id text NOT NULL,
    token_endpoint text NOT NULL,
    refresh_enc text NOT NULL,
    access_enc text,
    access_expires_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT now()
  )
`;

const seal = (key: Buffer, plain: string): string => {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64");
};

const unseal = (key: Buffer, sealed: string): string => {
  const raw = Buffer.from(sealed, "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([
    decipher.update(raw.subarray(28)),
    decipher.final(),
  ]).toString("utf8");
};

/**
 * Reads the token sealing key.
 *
 * @returns The 32-byte key from `CORSAIR_TOKEN_KEY`.
 */
const tokenKey = (): Buffer => {
  const key = Buffer.from(process.env.CORSAIR_TOKEN_KEY ?? "", "base64");
  if (key.length !== 32) {
    throw new Error(SIGN_IN_REQUIRED);
  }
  return key;
};

/**
 * The agent's Corsair sign-in over a Drizzle database.
 *
 * @remarks
 * Access tokens last 15 minutes and Corsair rotates the refresh token on every refresh, refusing a
 * raced one, so `token` refreshes while holding a lock on the row: only one caller refreshes and the
 * rest read what it saved. A refused refresh rolls back and leaves the stored sign-in as it was.
 *
 * @param db - The database.
 * @param key - The 32-byte sealing key.
 * @param deps - Network and clock, replaced in tests.
 * @returns The sign-in store.
 */
export const corsairSignInStore = (
  db: AgentDb,
  key: Buffer,
  deps: SignInDeps = { fetch, now: Date.now }
) => {
  let ready: Promise<unknown> | undefined;
  let cached: CorsairToken | undefined;
  const ensure = () => {
    ready ??= db.execute(SCHEMA_SQL);
    return ready;
  };
  const usable = (expiresAt: number) => expiresAt - deps.now() > 0;

  return {
    async save(signIn: CorsairSignIn): Promise<void> {
      await ensure();
      const values = {
        accessEnc: seal(key, signIn.accessToken),
        accessExpiresAt: new Date(deps.now() + signIn.expiresInSeconds * 1000),
        clientId: signIn.clientId,
        refreshEnc: seal(key, signIn.refreshToken),
        tokenEndpoint: signIn.tokenEndpoint,
        updatedAt: new Date(deps.now()),
      };
      await db
        .insert(authTable)
        .values({ id: SIGN_IN_ID, ...values })
        .onConflictDoUpdate({ set: values, target: authTable.id });
      cached = undefined;
    },

    async token(): Promise<CorsairToken> {
      if (cached?.expiresAt && usable(cached.expiresAt)) {
        return cached;
      }
      await ensure();
      cached = await db.transaction(async (tx) => {
        const [row] = await tx
          .select()
          .from(authTable)
          .where(eq(authTable.id, SIGN_IN_ID))
          .for("update");
        if (!row) {
          throw new Error(SIGN_IN_REQUIRED);
        }
        const stored = row.accessExpiresAt?.getTime() ?? 0;
        if (row.accessEnc && usable(stored - EXPIRY_MARGIN_MS)) {
          return {
            expiresAt: stored - EXPIRY_MARGIN_MS,
            token: unseal(key, row.accessEnc),
          };
        }
        const response = await deps.fetch(row.tokenEndpoint, {
          body: new URLSearchParams({
            client_id: row.clientId,
            grant_type: "refresh_token",
            refresh_token: unseal(key, row.refreshEnc),
          }),
          headers: { "content-type": "application/x-www-form-urlencoded" },
          method: "POST",
          signal: AbortSignal.timeout(15_000),
        });
        const body = (await response.json().catch(() => ({}))) as {
          access_token?: string;
          error_description?: string;
          expires_in?: number;
          refresh_token?: string;
        };
        if (!(response.ok && body.access_token && body.refresh_token)) {
          throw new Error(
            `Corsair refused the sign-in refresh (${response.status}${body.error_description ? `: ${body.error_description}` : ""}). Run pnpm corsair:login again.`
          );
        }
        const expires = deps.now() + (body.expires_in ?? 900) * 1000;
        await tx
          .update(authTable)
          .set({
            accessEnc: seal(key, body.access_token),
            accessExpiresAt: new Date(expires),
            refreshEnc: seal(key, body.refresh_token),
            updatedAt: new Date(deps.now()),
          })
          .where(eq(authTable.id, SIGN_IN_ID));
        return {
          expiresAt: expires - EXPIRY_MARGIN_MS,
          token: body.access_token,
        };
      });
      return cached;
    },
  };
};

let sharedStore: ReturnType<typeof corsairSignInStore> | undefined;

/**
 * The token eve sends to Corsair on every request.
 *
 * @remarks
 * The agent signs in once with `pnpm corsair:login` and refreshes on its own from then on, so a
 * scheduled run with nobody in the session still has a token. With `CORSAIR_API_KEY` set it sends
 * that Hub project key instead, the developer way in.
 *
 * @returns The token.
 */
export const corsairToken = (): Promise<CorsairToken> => {
  const projectKey = process.env.CORSAIR_API_KEY;
  if (projectKey) {
    return Promise.resolve({ token: projectKey });
  }
  sharedStore ??= corsairSignInStore(agentDb(), tokenKey());
  return sharedStore.token();
};

/**
 * The extra headers the developer way in needs; a signed-in agent needs none, because its token names
 * the link it picked at sign-in.
 *
 * @remarks
 * With `CORSAIR_API_KEY` set, `CORSAIR_TENANT` is the tenant whose connected accounts the agent acts
 * with. `CORSAIR_ROLE` defaults to `admin`, which lets the agent hand out a connect link, and
 * `CORSAIR_MODE` to Corsair's own `cautious`, so a destructive call also needs Corsair's approval.
 *
 * @returns The request headers.
 */
export const corsairHeaders = (): Record<string, string> => {
  if (!process.env.CORSAIR_API_KEY) {
    return {};
  }
  const tenant = process.env.CORSAIR_TENANT;
  if (!tenant) {
    throw new Error("CORSAIR_TENANT is not set.");
  }
  return {
    "x-corsair-mode": process.env.CORSAIR_MODE || "cautious",
    "x-corsair-role": process.env.CORSAIR_ROLE || "admin",
    "x-corsair-tenant": tenant,
  };
};
