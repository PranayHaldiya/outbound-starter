/**
 * How much a tool call can affect the world, from harmless to irreversible.
 *
 * @remarks
 * `read` and `draft` run on their own. `public` (anything an outside person sees: a post, an email,
 * a DM, an invite), `destructive` (deletes, cancels, overwrites) and `spend` (anything that costs
 * money) need a standing approval that covers the call, or a person's approval in the moment.
 * `blocked` never runs.
 */
export type Effect =
  | "read"
  | "draft"
  | "public"
  | "destructive"
  | "spend"
  | "blocked";

/**
 * A standing approval: a person approved a plan once, and calls inside its bounds then run without
 * asking again.
 *
 * @remarks
 * `actions` are glob patterns over action names: a qualified tool name such as
 * `corsair__update_routine`, or a Corsair operation such as `unipile.api.relationRequests.create`.
 * `where` pins input fields to allowed values (a value or a list of values), for example one
 * campaign id or a list of recipients. Every limit that is set must hold for the call to be covered.
 */
export interface Grant {
  readonly actions: readonly string[];
  readonly approvedAt: string;
  readonly approvedBy: string;
  readonly expiresAt: string;
  readonly id: string;
  readonly maxUses?: number;
  readonly perDay?: number;
  readonly revokedAt?: string;
  readonly title: string;
  readonly uses: number;
  readonly usesDay?: string;
  readonly usesToday: number;
  readonly where?: Readonly<Record<string, unknown>>;
}

export type Decision =
  | { readonly kind: "run"; readonly reason: string; readonly grantId?: string }
  | { readonly kind: "ask"; readonly reason: string }
  | { readonly kind: "refuse"; readonly reason: string };

/** Effects that run without a person. */
const AUTOMATIC: ReadonlySet<Effect> = new Set(["read", "draft"]);

/** Hard ceiling on how long one standing approval may last. */
export const MAX_GRANT_DAYS = 30;

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Matches an action name against a glob where `*` stands for any run of characters.
 *
 * @param pattern - The glob, at most 200 characters.
 * @param name - The action name to test.
 * @returns Whether the whole name matches.
 */
export const matchesAction = (pattern: string, name: string): boolean => {
  if (pattern.length > 200) {
    return false;
  }
  const source = pattern.split("*").map(escapeRegExp).join(".*");
  return new RegExp(`^${source}$`).test(name);
};

const valueAllowed = (allowed: unknown, actual: unknown): boolean => {
  if (Array.isArray(allowed)) {
    return allowed.some((value) => valueAllowed(value, actual));
  }
  return JSON.stringify(allowed) === JSON.stringify(actual);
};

const readPath = (input: unknown, path: string): unknown => {
  let value: unknown = input;
  for (const key of path.split(".")) {
    if (!(value && typeof value === "object" && key in value)) {
      return;
    }
    value = (value as Record<string, unknown>)[key];
  }
  return value;
};

/**
 * Whether a grant covers one call right now, and why not when it doesn't.
 *
 * @param grant - The standing approval.
 * @param action - The action name of the call.
 * @param input - The call's input.
 * @param now - The current time.
 * @returns `null` when covered, otherwise the reason.
 */
export const grantGap = (
  grant: Grant,
  action: string,
  input: unknown,
  now: Date
): string | null => {
  if (grant.revokedAt) {
    return "revoked";
  }
  if (new Date(grant.expiresAt) <= now) {
    return "expired";
  }
  if (!grant.actions.some((pattern) => matchesAction(pattern, action))) {
    return "action not covered";
  }
  for (const [path, allowed] of Object.entries(grant.where ?? {})) {
    if (!valueAllowed(allowed, readPath(input, path))) {
      return `${path} not covered`;
    }
  }
  if (grant.maxUses !== undefined && grant.uses >= grant.maxUses) {
    return "used up";
  }
  const today = now.toISOString().slice(0, 10);
  const usedToday = grant.usesDay === today ? grant.usesToday : 0;
  if (grant.perDay !== undefined && usedToday >= grant.perDay) {
    return "daily limit reached";
  }
  return null;
};

/**
 * The one decision every tool call goes through.
 *
 * @param effect - What the call can do, from the tool's classification.
 * @param action - The action name (qualified tool name or Corsair operation).
 * @param input - The call's input.
 * @param grants - The active standing approvals.
 * @param now - The current time.
 * @returns Run (with the grant that covered it), ask a person, or refuse.
 */
export const decide = (
  effect: Effect,
  action: string,
  input: unknown,
  grants: readonly Grant[],
  now: Date
): Decision => {
  if (effect === "blocked") {
    return {
      kind: "refuse",
      reason: `${action} is not allowed for this agent.`,
    };
  }
  if (AUTOMATIC.has(effect)) {
    return { kind: "run", reason: `${effect} action` };
  }
  for (const grant of grants) {
    if (grantGap(grant, action, input, now) === null) {
      return {
        grantId: grant.id,
        kind: "run",
        reason: `covered by standing approval "${grant.title}"`,
      };
    }
  }
  return {
    kind: "ask",
    reason: `${effect} action with no standing approval covering it`,
  };
};

const READ_VERBS =
  /^(list|get|search|read|fetch|count|find|preview|check|view|lookup|retrieve|download|export)/i;
const DESTRUCTIVE_VERBS =
  /^(delete|remove|cancel|revoke|disconnect|archive|unpublish|clear|purge|withdraw)/i;
const SPEND_VERBS = /^(buy|purchase|order|charge|pay|topup|subscribe|upgrade)/i;

/**
 * Corsair apps whose writes stay inside the team: a Notion page, a CRM record, a shared doc.
 *
 * @remarks
 * Creating or editing there is drafting, so it runs on its own; deleting or archiving is still
 * destructive. Add an app only when nothing written to it reaches anyone outside the team.
 */
export const INTERNAL_APPS: ReadonlySet<string> = new Set([
  "attio",
  "googledocs",
  "googledrive",
  "googlesheets",
  "linear",
  "notion",
]);

/**
 * Classifies a Corsair operation such as `unipile.api.relationRequests.create` by its app and verb.
 *
 * @param operation - The dotted operation path.
 * @returns The effect: reads run, deletes and purchases always need a person or a grant, a write to
 * one of the {@link INTERNAL_APPS} is a draft, and every other write counts as public because it
 * reaches an outside service.
 */
export const operationEffect = (operation: string): Effect => {
  const verb = operation.split(".").at(-1) ?? "";
  if (READ_VERBS.test(verb)) {
    return "read";
  }
  if (SPEND_VERBS.test(verb)) {
    return "spend";
  }
  if (DESTRUCTIVE_VERBS.test(verb)) {
    return "destructive";
  }
  return INTERNAL_APPS.has(operation.split(".")[0] ?? "") ? "draft" : "public";
};

const OPERATION_CALL =
  /\b([a-z][a-zA-Z0-9]*)\.api\.([a-zA-Z0-9]+(?:\.[a-zA-Z0-9]+)+)\s*\(/g;

/**
 * Finds the Corsair operations a `run_script` body calls, such as `unipile.api.users.getProfile`.
 *
 * @param code - The script, at most 100,000 characters.
 * @returns The distinct operations, in order of first use. Empty when none are recognisable.
 */
export const scriptOperations = (code: string): string[] => {
  const found = new Set<string>();
  for (const match of code.slice(0, 100_000).matchAll(OPERATION_CALL)) {
    found.add(`${match[1]}.api.${match[2]}`);
  }
  return [...found];
};

const EFFECT_RANK: Record<Effect, number> = {
  blocked: 5,
  destructive: 4,
  draft: 1,
  public: 2,
  read: 0,
  spend: 3,
};

const API_REFERENCE = /\.api\b/g;
const OPAQUE =
  /\bcorsair\s*\[|\bapi\s*\[|\bfetch\s*\(|XMLHttpRequest|\bimport\s*\(|\brequire\s*\(|\beval\s*\(|\bFunction\s*\(/;

/**
 * Whether every Corsair call in a script can be read off its text.
 *
 * @remarks
 * A script that aliases an API object, indexes into it, calls `fetch`, or loads code could do
 * something its visible calls don't show, so the policy treats it as public instead of trusting the
 * operations it can see.
 *
 * @param code - The script.
 * @returns True when each `.api` reference is a direct operation call and nothing opaque is used.
 */
export const scriptIsTransparent = (code: string): boolean => {
  const text = code.slice(0, 100_000);
  if (OPAQUE.test(text)) {
    return false;
  }
  const references = text.match(API_REFERENCE)?.length ?? 0;
  const calls = [...text.matchAll(OPERATION_CALL)].length;
  return references === calls;
};

/**
 * The strongest effect among several, so a script is judged by its riskiest call.
 *
 * @param effects - The effects to combine.
 * @returns The highest-ranked one, or `read` for an empty list.
 */
export const strongest = (effects: readonly Effect[]): Effect =>
  effects.reduce<Effect>(
    (top, effect) => (EFFECT_RANK[effect] > EFFECT_RANK[top] ? effect : top),
    "read"
  );
