/**
 * Fetches your X account's own X Chat key record (with its Juicebox config) through the engine's Corsair
 * sign-in, for `unlock.py`. Run: pnpm tsx --env-file=.env.local xchat/setup/fetch-own-keys.ts "Account 1" ./own.json
 */
import { writeFileSync } from "node:fs";
import { corsairMcp } from "#engine/outbound/channels/mcp.js";
import {
  CORSAIR_MCP_URL,
  corsairHeaders,
  corsairToken,
} from "#lib/corsair-connection/config.js";

const [account, out] = process.argv.slice(2);
if (!(account && out)) {
  throw new Error('usage: fetch-own-keys.ts "Account 1" ./own.json');
}
const mcp = corsairMcp({
  headers: corsairHeaders,
  token: corsairToken,
  url: CORSAIR_MCP_URL,
});
const read = (operation: string, args: Record<string, unknown>) =>
  mcp.read({
    args,
    operation: `twitter.api.${operation}`,
    options: { as: account },
  }) as Promise<{ data: unknown }>;
const me = ((await read("users.me", {})).data as { id: string }).id;
const own = (await read("users.publicKeys.get", { id: me })).data as {
  public_key_version: string;
}[];
writeFileSync(out, JSON.stringify({ me, own }), { mode: 0o600 });
process.stdout.write(
  `${JSON.stringify({ keyVersions: own.map((o) => o.public_key_version), me })}\n`
);
process.exit(0);
