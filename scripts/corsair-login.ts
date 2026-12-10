import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import {
  CORSAIR_MCP_URL,
  corsairSignInStore,
} from "#lib/corsair-connection/config.js";
import { agentDb } from "#lib/grants/config.js";

/**
 * Signs the agent in to Corsair once: opens the browser, you pick a link and allow it, and the
 * tokens go into the agent's database, sealed. Run it with `pnpm corsair:login`.
 *
 * @remarks
 * Prints no token. A new `CORSAIR_TOKEN_KEY` is written to `.env.local` when there isn't one, and a
 * deployment needs the same value.
 */

const ENV_FILE = ".env.local";
const TIMEOUT_MS = 5 * 60_000;
const TOKEN_KEY_LINE = /^CORSAIR_TOKEN_KEY=.*$/m;

const say = (line: string) => process.stdout.write(`${line}\n`);

const getJson = async <T>(url: string, init?: RequestInit): Promise<T> => {
  const response = await fetch(url, init);
  if (!response.ok) {
    throw new Error(`${url} answered ${response.status}`);
  }
  return (await response.json()) as T;
};

const ensureTokenKey = (): Buffer => {
  const current = process.env.CORSAIR_TOKEN_KEY ?? "";
  if (Buffer.from(current, "base64").length === 32) {
    return Buffer.from(current, "base64");
  }
  const key = randomBytes(32);
  const line = `CORSAIR_TOKEN_KEY=${key.toString("base64")}`;
  const env = readFileSync(ENV_FILE, "utf8");
  writeFileSync(
    ENV_FILE,
    TOKEN_KEY_LINE.test(env)
      ? env.replace(TOKEN_KEY_LINE, line)
      : `${env.trimEnd()}\n${line}\n`
  );
  say(`Wrote a new CORSAIR_TOKEN_KEY to ${ENV_FILE}.`);
  return key;
};

/**
 * Waits for the browser to come back to the local callback.
 *
 * @param state - The value the callback must echo.
 * @returns The redirect URI to register and a promise of the authorization code.
 */
const listenForCode = async (state: string) => {
  let finish: (code: string) => void = () => undefined;
  let fail: (error: Error) => void = () => undefined;
  const code = new Promise<string>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/callback") {
      response.writeHead(404).end();
      return;
    }
    const denied = url.searchParams.get("error");
    const got = url.searchParams.get("code");
    const ok = !denied && got && url.searchParams.get("state") === state;
    response
      .writeHead(ok ? 200 : 400, { "content-type": "text/plain" })
      .end(
        ok
          ? "The agent is signed in to Corsair. You can close this tab."
          : "Sign-in did not finish. Check the terminal."
      );
    if (ok) {
      finish(got);
    } else {
      fail(new Error(denied ?? "The callback's state did not match."));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("The local callback did not start.");
  }
  const timer = setTimeout(
    () => fail(new Error("Timed out waiting for the browser.")),
    TIMEOUT_MS
  );
  return {
    close: () => {
      clearTimeout(timer);
      server.close();
    },
    code,
    redirectUri: `http://127.0.0.1:${address.port}/callback`,
  };
};

const main = async () => {
  const key = ensureTokenKey();
  const target = new URL(CORSAIR_MCP_URL);
  const resource = await getJson<{ authorization_servers: string[] }>(
    `${target.origin}/.well-known/oauth-protected-resource${target.pathname}`
  );
  const issuer = new URL(resource.authorization_servers[0] ?? "");
  const metadata = await getJson<{
    authorization_endpoint: string;
    registration_endpoint: string;
    token_endpoint: string;
  }>(
    `${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname}`
  );

  const state = randomBytes(16).toString("base64url");
  const verifier = randomBytes(32).toString("base64url");
  const callback = await listenForCode(state);
  const client = await getJson<{ client_id: string }>(
    metadata.registration_endpoint,
    {
      body: JSON.stringify({
        client_name: "Corsair marketing agent",
        grant_types: ["authorization_code", "refresh_token"],
        redirect_uris: [callback.redirectUri],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    }
  );

  const authorize = new URL(metadata.authorization_endpoint);
  authorize.search = new URLSearchParams({
    client_id: client.client_id,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    redirect_uri: callback.redirectUri,
    resource: CORSAIR_MCP_URL,
    response_type: "code",
    state,
  }).toString();
  say("Opening your browser. Sign in, pick the link, and allow it:");
  say(authorize.toString());
  spawn("open", [authorize.toString()], { detached: true, stdio: "ignore" });

  const code = await callback.code;
  callback.close();
  const tokens = await getJson<{
    access_token: string;
    expires_in: number;
    refresh_token: string;
  }>(metadata.token_endpoint, {
    body: new URLSearchParams({
      client_id: client.client_id,
      code,
      code_verifier: verifier,
      grant_type: "authorization_code",
      redirect_uri: callback.redirectUri,
    }),
    headers: { "content-type": "application/x-www-form-urlencoded" },
    method: "POST",
  });

  await corsairSignInStore(agentDb(), key).save({
    accessToken: tokens.access_token,
    clientId: client.client_id,
    expiresInSeconds: tokens.expires_in,
    refreshToken: tokens.refresh_token,
    tokenEndpoint: metadata.token_endpoint,
  });
  say("Signed in. The agent's sign-in is saved in its database.");
};

try {
  await main();
  process.exit(0);
} catch (error) {
  process.stderr.write(
    `Sign-in failed: ${error instanceof Error ? error.message : String(error)}\n`
  );
  process.exit(1);
}
