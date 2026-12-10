import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { leadZone } from "#engine/outbound/caps.js";
import { personTable } from "#engine/outbound/db.js";
import { enroll } from "#engine/outbound/enroll.js";
import { importCsv, setPersonTimezone } from "#engine/outbound/importer.js";
import { isTimeZone } from "#engine/outbound/time.js";
import {
  DEFAULT_LEAD_TIMEZONE,
  deriveTimezone,
  KNOWN_ZONES,
  timezoneFromPlace,
} from "#engine/outbound/timezone.js";
import {
  addEmailSender,
  closeServer,
  csvFile,
  drivers,
  person,
  sender,
  world,
} from "./helpers.js";

afterAll(closeServer);

describe("timezoneFromPlace", () => {
  it("knows every zone it can return", () => {
    expect(KNOWN_ZONES.filter((zone) => !isTimeZone(zone))).toEqual([]);
  });

  it.each([
    ["Boston, Massachusetts, United States", "America/New_York"],
    ["New York City, New York, United States", "America/New_York"],
    ["Washington, District Of Columbia, United States", "America/New_York"],
    ["Washington, D.C.", "America/New_York"],
    ["Seattle, Washington, United States", "America/Los_Angeles"],
    ["Chicago, Illinois, United States", "America/Chicago"],
    ["Austin, Texas", "America/Chicago"],
    ["Denver, Colorado, United States", "America/Denver"],
    ["Phoenix, Arizona, United States", "America/Phoenix"],
    ["Boise, Idaho, United States", "America/Boise"],
    ["Detroit, Michigan, United States", "America/Detroit"],
    ["San Francisco, CA", "America/Los_Angeles"],
    ["Wilmington, Del.", "America/New_York"],
    ["Brooklyn, N.Y.", "America/New_York"],
    ["Seattle, WA", "America/Los_Angeles"],
    ["San Francisco", "America/Los_Angeles"],
    ["NYC", "America/New_York"],
    ["Boston, USA", "America/New_York"],
    ["Greater Boston", "America/New_York"],
    ["San Francisco Bay Area", "America/Los_Angeles"],
    ["Massachusetts, United States", "America/New_York"],
    ["Toronto, Ontario, Canada", "America/Toronto"],
    ["Vancouver, British Columbia, Canada", "America/Vancouver"],
    ["Calgary, AB, Canada", "America/Edmonton"],
    ["Canada", "America/Toronto"],
    ["London, England, United Kingdom", "Europe/London"],
    ["London", "Europe/London"],
    ["Dublin, County Dublin, Ireland", "Europe/Dublin"],
    ["Berlin, Germany", "Europe/Berlin"],
    ["Paris, Île-de-France, France", "Europe/Paris"],
    ["Amsterdam, North Holland, Netherlands", "Europe/Amsterdam"],
    ["Madrid, Community of Madrid, Spain", "Europe/Madrid"],
    ["sf / blr", "America/Los_Angeles"],
    ["Mumbai/SF", "America/Los_Angeles"],
    ["SF | Bangalore", "America/Los_Angeles"],
    ["blr/sf/nyc", "America/Los_Angeles"],
    ["Chicago / SF", "America/Chicago"],
    ["London & Paris", "Europe/London"],
  ])("%s → %s", (place, zone) => {
    expect(timezoneFromPlace(place)).toBe(zone);
  });

  it("puts a split state in the zone most of its people live in", () => {
    expect(timezoneFromPlace("Pensacola, Florida, United States")).toBe(
      "America/New_York"
    );
    expect(timezoneFromPlace("Knoxville, Tennessee, United States")).toBe(
      "America/Chicago"
    );
    expect(timezoneFromPlace("Nashville, Tenn.")).toBe("America/Chicago");
    expect(timezoneFromPlace("El Paso, Texas, United States")).toBe(
      "America/Chicago"
    );
  });

  it("names no zone when the place doesn't say", () => {
    for (const place of [
      "United States",
      "US",
      "Hanover, USA",
      "Washington",
      "",
      undefined,
    ]) {
      expect(timezoneFromPlace(place)).toBeUndefined();
    }
  });

  it("takes the person's own location first, then the company HQ", () => {
    expect(
      deriveTimezone({
        hq: "San Francisco, California, United States",
        person_location: "Berlin, Germany",
      })
    ).toEqual({ source: "location", timezone: "Europe/Berlin" });
    expect(
      deriveTimezone({
        hq: "San Francisco, California, United States",
        person_location: "United States",
      })
    ).toEqual({ source: "hq", timezone: "America/Los_Angeles" });
    expect(deriveTimezone({ company_hq: "Chicago, Illinois" })).toEqual({
      source: "hq",
      timezone: "America/Chicago",
    });
    expect(deriveTimezone({ hq: "US" })).toBeUndefined();
  });

  it("falls back to the sender's default for leads, then New York", () => {
    expect(leadZone({ timezone: null }, { config: {} })).toBe(
      DEFAULT_LEAD_TIMEZONE
    );
    expect(
      leadZone(
        { timezone: null },
        { config: { default_lead_timezone: "Europe/London" } }
      )
    ).toBe("Europe/London");
    expect(
      leadZone(
        { timezone: "America/Chicago" },
        { config: { default_lead_timezone: "Europe/London" } }
      )
    ).toBe("America/Chicago");
  });
});

describe.each(drivers)("time zones on import (%s)", (_name, makeDb) => {
  it("derives each lead's zone and keeps one set by hand", async () => {
    const w = await world(makeDb);
    const rows = [
      person(1, { hq: "", person_location: "Austin, Texas, United States" }),
      person(2, { hq: "Berlin, Germany", person_location: "" }),
      person(3, { hq: "", person_location: "" }),
    ];
    await importCsv(w.db, csvFile(rows), w.clock.now);
    const zones = async () =>
      (
        await w.db
          .select({
            id: personTable.id,
            source: personTable.timezoneSource,
            timezone: personTable.timezone,
          })
          .from(personTable)
          .orderBy(personTable.id)
      ).map((r) => [r.id, r.timezone, r.source]);
    expect(await zones()).toEqual([
      [1, "America/Chicago", "location"],
      [2, "Europe/Berlin", "hq"],
      [3, null, null],
    ]);

    expect(await setPersonTimezone(w.db, 1, "America/Los_Angeles")).toBe(true);
    await expect(setPersonTimezone(w.db, 2, "Mars/Olympus")).rejects.toThrow();
    await importCsv(w.db, csvFile(rows), w.clock.now);
    expect((await zones())[0]).toEqual([1, "America/Los_Angeles", "manual"]);

    await setPersonTimezone(w.db, 1, null);
    await importCsv(w.db, csvFile(rows), w.clock.now);
    const [first] = await w.db
      .select({ timezone: personTable.timezone })
      .from(personTable)
      .where(eq(personTable.id, 1));
    expect(first?.timezone).toBe("America/Chicago");
  });

  it("enrolls only the leads in the zones a campaign covers", async () => {
    const w = await world(makeDb);
    await addEmailSender(w.db);
    await importCsv(
      w.db,
      csvFile([
        person(1, { person_location: "Boston, Massachusetts, United States" }),
        person(2, { person_location: "Seattle, Washington, United States" }),
        person(3, { person_location: "Detroit, Michigan, United States" }),
        person(4, { person_location: "Berlin, Germany" }),
      ]),
      w.clock.now
    );
    const ids = await enroll(
      w.db,
      {
        limit: 10,
        sender: await sender(w, "sam-email"),
        zones: ["America/New_York", "America/Detroit"],
      },
      w.clock.now
    );
    expect(ids).toHaveLength(2);
  });
});
