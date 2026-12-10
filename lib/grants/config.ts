import { mkdirSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import {
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import { drizzle as drizzlePglite } from "drizzle-orm/pglite";
import { drizzle as drizzlePostgres } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { Grant } from "#lib/policy/config.js";

/**
 * Standing approvals: one row per plan a person approved, with its bounds and running use counts.
 */
export const grantsTable = pgTable("agent_grants", {
  actions: jsonb("actions").$type<string[]>().notNull(),
  approvedAt: timestamp("approved_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  approvedBy: text("approved_by").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  id: text("id").primaryKey(),
  maxUses: integer("max_uses"),
  perDay: integer("per_day"),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
  title: text("title").notNull(),
  uses: integer("uses").notNull().default(0),
  usesDay: text("uses_day"),
  usesToday: integer("uses_today").notNull().default(0),
  where: jsonb("where").$type<Record<string, unknown>>(),
});

/**
 * Every policy decision, kept outside the agent so a person can see what it did and why.
 */
export const auditTable = pgTable("agent_audit", {
  action: text("action").notNull(),
  at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  callId: text("call_id"),
  decision: text("decision").notNull(),
  effect: text("effect").notNull(),
  grantId: text("grant_id"),
  id: serial("id").primaryKey(),
  input: jsonb("input"),
  principal: text("principal"),
  reason: text("reason").notNull(),
  sessionId: text("session_id"),
});

/** One statement each: PGlite runs a single statement per call. */
const SCHEMA_SQL = [
  sql`
    CREATE TABLE IF NOT EXISTS agent_grants (
      id text PRIMARY KEY,
      title text NOT NULL,
      actions jsonb NOT NULL,
      "where" jsonb,
      max_uses integer,
      per_day integer,
      expires_at timestamptz NOT NULL,
      approved_by text NOT NULL,
      approved_at timestamptz NOT NULL DEFAULT now(),
      revoked_at timestamptz,
      uses integer NOT NULL DEFAULT 0,
      uses_today integer NOT NULL DEFAULT 0,
      uses_day text
    )
  `,
  sql`
    CREATE TABLE IF NOT EXISTS agent_audit (
      id serial PRIMARY KEY,
      at timestamptz NOT NULL DEFAULT now(),
      session_id text,
      call_id text,
      action text NOT NULL,
      effect text NOT NULL,
      decision text NOT NULL,
      reason text NOT NULL,
      grant_id text,
      principal text,
      input jsonb
    )
  `,
  sql`
    CREATE INDEX IF NOT EXISTS agent_audit_at_idx ON agent_audit (at DESC)
  `,
];

/** Either driver: Postgres in production, PGlite locally and in tests. */
export type AgentDb = PgDatabase<PgQueryResultHKT>;

/** One audit line. */
export interface AuditEntry {
  readonly action: string;
  readonly callId?: string;
  readonly decision: string;
  readonly effect: string;
  readonly grantId?: string;
  readonly input?: unknown;
  readonly principal?: string;
  readonly reason: string;
  readonly sessionId?: string;
}

/** What a new standing approval holds before it is stored. */
export interface NewGrant {
  readonly actions: readonly string[];
  readonly approvedBy: string;
  readonly expiresAt: Date;
  readonly maxUses?: number;
  readonly perDay?: number;
  readonly title: string;
  readonly where?: Record<string, unknown>;
}

const toGrant = (row: typeof grantsTable.$inferSelect): Grant => ({
  actions: row.actions,
  approvedAt: row.approvedAt.toISOString(),
  approvedBy: row.approvedBy,
  expiresAt: row.expiresAt.toISOString(),
  id: row.id,
  maxUses: row.maxUses ?? undefined,
  perDay: row.perDay ?? undefined,
  revokedAt: row.revokedAt?.toISOString(),
  title: row.title,
  uses: row.uses,
  usesDay: row.usesDay ?? undefined,
  usesToday: row.usesToday,
  where: row.where ?? undefined,
});

/**
 * Grant and audit storage over a Drizzle database.
 *
 * @remarks
 * `consume` is a single conditional UPDATE, so two calls racing for the last use of a grant can't
 * both get it: the one that loses is asked about instead.
 */
export const grantStore = (db: AgentDb) => {
  let ready: Promise<void> | undefined;
  const ensure = () => {
    ready ??= SCHEMA_SQL.reduce<Promise<unknown>>(
      (previous, statement) => previous.then(() => db.execute(statement)),
      Promise.resolve()
    ).then(() => undefined);
    return ready;
  };

  return {
    async active(now: Date): Promise<Grant[]> {
      await ensure();
      const rows = await db
        .select()
        .from(grantsTable)
        .where(
          and(isNull(grantsTable.revokedAt), gt(grantsTable.expiresAt, now))
        )
        .orderBy(desc(grantsTable.approvedAt));
      return rows.map(toGrant);
    },

    async add(grant: NewGrant): Promise<Grant> {
      await ensure();
      const [row] = await db
        .insert(grantsTable)
        .values({
          actions: [...grant.actions],
          approvedBy: grant.approvedBy,
          expiresAt: grant.expiresAt,
          id: `grant_${crypto.randomUUID()}`,
          maxUses: grant.maxUses,
          perDay: grant.perDay,
          title: grant.title,
          where: grant.where,
        })
        .returning();
      if (!row) {
        throw new Error("The standing approval was not saved.");
      }
      return toGrant(row);
    },

    async audit(entry: AuditEntry): Promise<void> {
      await ensure();
      await db
        .insert(auditTable)
        .values({ ...entry, input: entry.input ?? null });
    },

    /** Takes one use of a grant; false when it ran out or expired in the meantime. */
    async consume(id: string, now: Date): Promise<boolean> {
      await ensure();
      const day = now.toISOString().slice(0, 10);
      const rows = await db
        .update(grantsTable)
        .set({
          uses: sql`${grantsTable.uses} + 1`,
          usesDay: day,
          usesToday: sql`CASE WHEN ${grantsTable.usesDay} = ${day} THEN ${grantsTable.usesToday} + 1 ELSE 1 END`,
        })
        .where(
          and(
            eq(grantsTable.id, id),
            isNull(grantsTable.revokedAt),
            gt(grantsTable.expiresAt, now),
            sql`(${grantsTable.maxUses} IS NULL OR ${grantsTable.uses} < ${grantsTable.maxUses})`,
            sql`(${grantsTable.perDay} IS NULL OR ${grantsTable.usesDay} IS DISTINCT FROM ${day} OR ${grantsTable.usesToday} < ${grantsTable.perDay})`
          )
        )
        .returning({ id: grantsTable.id });
      return rows.length === 1;
    },

    async recentAudit(limit: number) {
      await ensure();
      return db
        .select()
        .from(auditTable)
        .orderBy(desc(auditTable.id))
        .limit(limit);
    },

    async revoke(id: string, at: Date): Promise<boolean> {
      await ensure();
      const rows = await db
        .update(grantsTable)
        .set({ revokedAt: at })
        .where(and(eq(grantsTable.id, id), isNull(grantsTable.revokedAt)))
        .returning({ id: grantsTable.id });
      return rows.length === 1;
    },
  };
};

export type GrantStore = ReturnType<typeof grantStore>;

let sharedDb: AgentDb | undefined;

/**
 * The database the running agent uses.
 *
 * @remarks
 * Postgres at `DATABASE_URL` when it is set (production). Otherwise PGlite, a Postgres that runs
 * in-process, persisted under `PGLITE_DIR` (default `.data/pglite`) so local runs keep their state.
 *
 * @returns The shared database.
 */
export const agentDb = (): AgentDb => {
  if (sharedDb) {
    return sharedDb;
  }
  const url = process.env.DATABASE_URL;
  if (url) {
    sharedDb = drizzlePostgres(
      postgres(url, { max: 5, onnotice: () => undefined })
    ) as unknown as AgentDb;
  } else {
    const dir = process.env.PGLITE_DIR ?? ".data/pglite";
    mkdirSync(dir, { recursive: true });
    sharedDb = drizzlePglite(new PGlite(dir)) as unknown as AgentDb;
  }
  return sharedDb;
};

let shared: GrantStore | undefined;

/**
 * The grant store the running agent uses.
 *
 * @returns The shared store, on {@link agentDb}.
 */
export const agentGrantStore = (): GrantStore => {
  shared ??= grantStore(agentDb());
  return shared;
};
