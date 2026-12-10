/**
 * Local-time helpers. Caps and the ramp run in the sender's own time zone, because that is what
 * LinkedIn sees; send windows run in the lead's zone or the sender's, by the sender's window mode.
 */

/** A moment as a wall clock in one zone. */
export interface LocalParts {
  /** YYYY-MM-DD in the zone. */
  readonly day: string;
  readonly hour: number;
  readonly minute: number;
  /** 1 = Monday … 7 = Sunday. */
  readonly weekday: number;
}

const WEEKDAYS: Record<string, number> = {
  Fri: 5,
  Mon: 1,
  Sat: 6,
  Sun: 7,
  Thu: 4,
  Tue: 2,
  Wed: 3,
};

const formatters = new Map<string, Intl.DateTimeFormat>();

const formatterFor = (timeZone: string): Intl.DateTimeFormat => {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
      minute: "2-digit",
      month: "2-digit",
      timeZone,
      weekday: "short",
      year: "numeric",
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
};

/**
 * The wall clock in a zone at one moment.
 *
 * @param at - The moment.
 * @param timeZone - An IANA zone.
 * @returns Day, weekday, hour and minute there.
 */
export const localParts = (at: Date, timeZone: string): LocalParts => {
  const parts = Object.fromEntries(
    formatterFor(timeZone)
      .formatToParts(at)
      .map((p) => [p.type, p.value])
  );
  return {
    day: `${parts.year}-${parts.month}-${parts.day}`,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    weekday: WEEKDAYS[parts.weekday ?? ""] ?? 0,
  };
};

/**
 * Whether a string is an IANA zone this runtime knows.
 *
 * @param timeZone - The candidate, at most 64 characters.
 * @returns True when `Intl` accepts it.
 */
export const isTimeZone = (timeZone: string): boolean => {
  if (!timeZone || timeZone.length > 64) {
    return false;
  }
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
};

/**
 * The last `n` local calendar days ending today, newest first.
 *
 * @remarks
 * Calendar arithmetic on the date itself, so a DST change can't skip or repeat a day.
 */
export const lastLocalDays = (
  at: Date,
  timeZone: string,
  n: number
): string[] => {
  const [y, m, d] = localParts(at, timeZone).day.split("-").map(Number) as [
    number,
    number,
    number,
  ];
  return Array.from({ length: n }, (_, i) =>
    new Date(Date.UTC(y, m - 1, d - i)).toISOString().slice(0, 10)
  );
};

export const addMinutes = (at: Date, minutes: number): Date =>
  new Date(at.getTime() + minutes * 60_000);

export const addHours = (at: Date, hours: number): Date =>
  addMinutes(at, hours * 60);

export const addDays = (at: Date, days: number): Date =>
  addMinutes(at, days * 1440);

/** Whole weeks from one YYYY-MM-DD date to another, 0 for the first week. */
export const weeksSince = (startDay: string, today: string): number => {
  const start = Date.parse(`${startDay}T00:00:00Z`);
  const end = Date.parse(`${today}T00:00:00Z`);
  if (Number.isNaN(start) || Number.isNaN(end)) {
    return 0;
  }
  return Math.max(0, Math.floor((end - start) / (7 * 86_400_000)));
};

/** A random whole number in [min, max]. */
export const randomBetween = (
  min: number,
  max: number,
  random: () => number = Math.random
): number => Math.floor(min + random() * (max - min + 1));

/**
 * Runs `fn` over the items one at a time, in order.
 *
 * @remarks
 * The engine is deliberately sequential: one write per sender, one stop per person, one page per
 * call, so nothing races its own caps or a provider's rate limit.
 */
export const inSeries = <T>(
  items: readonly T[],
  fn: (item: T, index: number) => Promise<unknown>
): Promise<void> =>
  items.reduce<Promise<void>>(
    (previous, item, index) =>
      previous.then(async () => {
        await fn(item, index);
      }),
    Promise.resolve()
  );

/** One page of a paged read. */
export interface Page<T> {
  readonly items: readonly T[];
  readonly next?: string;
}

/**
 * Reads every page, up to `maxPages`, one after another.
 *
 * @param fetchPage - Reads the page after a cursor (none for the first).
 * @param maxPages - The most pages to read.
 * @returns All items, in order.
 */
export const allPages = async <T>(
  fetchPage: (cursor: string | undefined) => Promise<Page<T>>,
  maxPages: number,
  cursor?: string
): Promise<T[]> => {
  const page = await fetchPage(cursor);
  if (!page.next || maxPages <= 1) {
    return [...page.items];
  }
  return [
    ...page.items,
    ...(await allPages(fetchPage, maxPages - 1, page.next)),
  ];
};
