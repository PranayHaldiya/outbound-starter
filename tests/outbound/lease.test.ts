import { afterAll, describe, expect, it } from "vitest";
import { kvGet, kvSet } from "#engine/outbound/db.js";
import { tick } from "#engine/outbound/engine/tick.js";
import { closeServer, drivers, world } from "./helpers.js";

afterAll(closeServer);

describe.each(drivers)("one engine per database (%s)", (_name, makeDb) => {
  it("skips a tick while another engine holds the lease, and takes a lapsed one", async () => {
    const w = await world(makeDb);
    await kvSet(
      w.db,
      "lock:engine",
      JSON.stringify({ owner: "other-machine", until: "2026-10-28T12:05:00Z" })
    );
    expect((await tick(w.deps)).locked).toBe(true);
    expect(await kvGet(w.db, "lock:engine")).toContain("other-machine");

    w.advance(6);
    expect((await tick(w.deps)).locked).toBeUndefined();
    expect(await kvGet(w.db, "lock:engine")).toBeUndefined();
  });
});
