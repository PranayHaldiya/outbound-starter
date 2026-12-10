import type { TimezoneSource } from "#engine/outbound/db.js";

/**
 * Reads a lead's time zone from a place name such as "Boston, Massachusetts, United States".
 *
 * @remarks
 * Lead lists write places as "City, State, Country" (LinkedIn's form), "City, ST", "City, Tenn.",
 * a bare city, or a bare country. The last part is read as a country first, then each part from the
 * right as a US state or Canadian province, then each part as a known city. Two-letter tokens are
 * read as US state codes, never as country codes, because most leads are in the US and the two
 * collide (DE, CA, IN, GA). A bare "Washington" is skipped as ambiguous between the state and DC.
 */

/** The zone used when nothing about a lead names one. */
export const DEFAULT_LEAD_TIMEZONE = "America/New_York";

const EASTERN = "America/New_York";
const CENTRAL = "America/Chicago";
const MOUNTAIN = "America/Denver";
const PACIFIC = "America/Los_Angeles";

/**
 * US states and DC by name and postal code, each with the zone most of its people live in.
 *
 * @remarks
 * Split states take their majority zone: Florida, Kentucky and Michigan are Eastern (their western
 * edges are Central); Indiana is Eastern (two corners are Central); Tennessee is Central (Nashville
 * and Memphis; Knoxville and Chattanooga are Eastern); Kansas, Nebraska, North and South Dakota and
 * Texas are Central (their western edges are Mountain); Idaho is Mountain (the panhandle is
 * Pacific); Oregon and Nevada are Pacific (one county each is Mountain). Arizona has no DST, outside
 * the Navajo Nation.
 */
const US_STATES: Record<string, string> = {
  ak: "America/Anchorage",
  al: CENTRAL,
  alabama: CENTRAL,
  alaska: "America/Anchorage",
  ar: CENTRAL,
  arizona: "America/Phoenix",
  arkansas: CENTRAL,
  az: "America/Phoenix",
  ca: PACIFIC,
  california: PACIFIC,
  co: MOUNTAIN,
  colorado: MOUNTAIN,
  connecticut: EASTERN,
  ct: EASTERN,
  dc: EASTERN,
  de: EASTERN,
  delaware: EASTERN,
  "district of columbia": EASTERN,
  fl: EASTERN,
  florida: EASTERN,
  ga: EASTERN,
  georgia: EASTERN,
  hawaii: "Pacific/Honolulu",
  hi: "Pacific/Honolulu",
  ia: CENTRAL,
  id: "America/Boise",
  idaho: "America/Boise",
  il: CENTRAL,
  illinois: CENTRAL,
  in: "America/Indiana/Indianapolis",
  indiana: "America/Indiana/Indianapolis",
  iowa: CENTRAL,
  kansas: CENTRAL,
  kentucky: EASTERN,
  ks: CENTRAL,
  ky: EASTERN,
  la: CENTRAL,
  louisiana: CENTRAL,
  ma: EASTERN,
  maine: EASTERN,
  maryland: EASTERN,
  massachusetts: EASTERN,
  md: EASTERN,
  me: EASTERN,
  mi: "America/Detroit",
  michigan: "America/Detroit",
  minnesota: CENTRAL,
  mississippi: CENTRAL,
  missouri: CENTRAL,
  mn: CENTRAL,
  mo: CENTRAL,
  montana: MOUNTAIN,
  ms: CENTRAL,
  mt: MOUNTAIN,
  nc: EASTERN,
  nd: CENTRAL,
  ne: CENTRAL,
  nebraska: CENTRAL,
  nevada: PACIFIC,
  "new hampshire": EASTERN,
  "new jersey": EASTERN,
  "new mexico": MOUNTAIN,
  "new york": EASTERN,
  nh: EASTERN,
  nj: EASTERN,
  nm: MOUNTAIN,
  "north carolina": EASTERN,
  "north dakota": CENTRAL,
  nv: PACIFIC,
  ny: EASTERN,
  oh: EASTERN,
  ohio: EASTERN,
  ok: CENTRAL,
  oklahoma: CENTRAL,
  or: PACIFIC,
  oregon: PACIFIC,
  pa: EASTERN,
  pennsylvania: EASTERN,
  "puerto rico": "America/Puerto_Rico",
  "rhode island": EASTERN,
  ri: EASTERN,
  sc: EASTERN,
  sd: CENTRAL,
  "south carolina": EASTERN,
  "south dakota": CENTRAL,
  tennessee: CENTRAL,
  texas: CENTRAL,
  tn: CENTRAL,
  tx: CENTRAL,
  ut: MOUNTAIN,
  utah: MOUNTAIN,
  va: EASTERN,
  vermont: EASTERN,
  virginia: EASTERN,
  vt: EASTERN,
  wa: PACIFIC,
  washington: PACIFIC,
  "west virginia": EASTERN,
  wi: CENTRAL,
  wisconsin: CENTRAL,
  wv: EASTERN,
  wy: MOUNTAIN,
  wyoming: MOUNTAIN,
};

/** AP-style state abbreviations, as some company HQ fields write them ("Nashville, Tenn."). */
const AP_STATES: Record<string, string> = {
  ala: "alabama",
  ariz: "arizona",
  ark: "arkansas",
  calif: "california",
  colo: "colorado",
  conn: "connecticut",
  del: "delaware",
  fla: "florida",
  ill: "illinois",
  ind: "indiana",
  kan: "kansas",
  mass: "massachusetts",
  mich: "michigan",
  minn: "minnesota",
  miss: "mississippi",
  mont: "montana",
  neb: "nebraska",
  nev: "nevada",
  okla: "oklahoma",
  ore: "oregon",
  tenn: "tennessee",
  wash: "washington",
  wis: "wisconsin",
  wva: "west virginia",
  wyo: "wyoming",
};

/**
 * Canadian provinces and territories by name and postal code.
 *
 * @remarks
 * Ontario and Quebec are Eastern (north-western Ontario is Central), British Columbia is Pacific
 * (its north-east is Mountain), Newfoundland and Labrador takes Newfoundland's zone.
 */
const CA_PROVINCES: Record<string, string> = {
  ab: "America/Edmonton",
  alberta: "America/Edmonton",
  bc: "America/Vancouver",
  "british columbia": "America/Vancouver",
  manitoba: "America/Winnipeg",
  mb: "America/Winnipeg",
  nb: "America/Moncton",
  "new brunswick": "America/Moncton",
  "newfoundland and labrador": "America/St_Johns",
  nl: "America/St_Johns",
  "northwest territories": "America/Edmonton",
  "nova scotia": "America/Halifax",
  ns: "America/Halifax",
  nt: "America/Edmonton",
  nu: "America/Iqaluit",
  nunavut: "America/Iqaluit",
  on: "America/Toronto",
  ontario: "America/Toronto",
  pe: "America/Halifax",
  pei: "America/Halifax",
  "prince edward island": "America/Halifax",
  qc: "America/Toronto",
  quebec: "America/Toronto",
  québec: "America/Toronto",
  saskatchewan: "America/Regina",
  sk: "America/Regina",
  yt: "America/Whitehorse",
  yukon: "America/Whitehorse",
};

const US_NAMES = new Set([
  "america",
  "united states",
  "united states of america",
  "us",
  "usa",
]);

const CANADA_NAMES = new Set(["canada"]);

/**
 * Countries, each with the zone most of its people live in.
 *
 * @remarks
 * Spain and Portugal take their mainland zones (not the Canaries, Madeira or the Azores), Australia
 * takes Sydney's (which Melbourne shares), Brazil São Paulo's, Mexico Mexico City's.
 */
const COUNTRIES: Record<string, string> = {
  argentina: "America/Argentina/Buenos_Aires",
  australia: "Australia/Sydney",
  austria: "Europe/Vienna",
  belgium: "Europe/Brussels",
  brazil: "America/Sao_Paulo",
  britain: "Europe/London",
  bulgaria: "Europe/Sofia",
  chile: "America/Santiago",
  china: "Asia/Shanghai",
  colombia: "America/Bogota",
  croatia: "Europe/Zagreb",
  cyprus: "Asia/Nicosia",
  "czech republic": "Europe/Prague",
  czechia: "Europe/Prague",
  denmark: "Europe/Copenhagen",
  egypt: "Africa/Cairo",
  england: "Europe/London",
  estonia: "Europe/Tallinn",
  finland: "Europe/Helsinki",
  france: "Europe/Paris",
  germany: "Europe/Berlin",
  "great britain": "Europe/London",
  greece: "Europe/Athens",
  holland: "Europe/Amsterdam",
  "hong kong": "Asia/Hong_Kong",
  hungary: "Europe/Budapest",
  iceland: "Atlantic/Reykjavik",
  india: "Asia/Kolkata",
  indonesia: "Asia/Jakarta",
  ireland: "Europe/Dublin",
  israel: "Asia/Jerusalem",
  italy: "Europe/Rome",
  japan: "Asia/Tokyo",
  kenya: "Africa/Nairobi",
  latvia: "Europe/Riga",
  lithuania: "Europe/Vilnius",
  luxembourg: "Europe/Luxembourg",
  malta: "Europe/Malta",
  mexico: "America/Mexico_City",
  netherlands: "Europe/Amsterdam",
  "new zealand": "Pacific/Auckland",
  nigeria: "Africa/Lagos",
  "northern ireland": "Europe/London",
  norway: "Europe/Oslo",
  pakistan: "Asia/Karachi",
  philippines: "Asia/Manila",
  poland: "Europe/Warsaw",
  portugal: "Europe/Lisbon",
  "republic of ireland": "Europe/Dublin",
  romania: "Europe/Bucharest",
  scotland: "Europe/London",
  serbia: "Europe/Belgrade",
  singapore: "Asia/Singapore",
  slovakia: "Europe/Bratislava",
  slovenia: "Europe/Ljubljana",
  "south africa": "Africa/Johannesburg",
  "south korea": "Asia/Seoul",
  spain: "Europe/Madrid",
  sweden: "Europe/Stockholm",
  switzerland: "Europe/Zurich",
  "the netherlands": "Europe/Amsterdam",
  turkey: "Europe/Istanbul",
  türkiye: "Europe/Istanbul",
  uae: "Asia/Dubai",
  uk: "Europe/London",
  ukraine: "Europe/Kyiv",
  "united arab emirates": "Asia/Dubai",
  "united kingdom": "Europe/London",
  wales: "Europe/London",
};

/** Cities that lists often give alone ("San Francisco", "NYC", "London"). */
const CITIES: Record<string, string> = {
  amsterdam: "Europe/Amsterdam",
  atlanta: EASTERN,
  austin: CENTRAL,
  "bay area": PACIFIC,
  berlin: "Europe/Berlin",
  boston: EASTERN,
  boulder: MOUNTAIN,
  brooklyn: EASTERN,
  chicago: CENTRAL,
  dallas: CENTRAL,
  denver: MOUNTAIN,
  dublin: "Europe/Dublin",
  houston: CENTRAL,
  london: "Europe/London",
  "los angeles": PACIFIC,
  madrid: "Europe/Madrid",
  manhattan: EASTERN,
  miami: EASTERN,
  montreal: "America/Toronto",
  munich: "Europe/Berlin",
  "new york city": EASTERN,
  nyc: EASTERN,
  paris: "Europe/Paris",
  philadelphia: EASTERN,
  "san diego": PACIFIC,
  "san francisco": PACIFIC,
  "san francisco bay": PACIFIC,
  "san jose": PACIFIC,
  seattle: PACIFIC,
  sf: PACIFIC,
  "sf bay area": PACIFIC,
  "silicon valley": PACIFIC,
  stockholm: "Europe/Stockholm",
  toronto: "America/Toronto",
  vancouver: "America/Vancouver",
  "washington dc": EASTERN,
};

const DOTS = /\./g;
const SPACES = /\s+/g;
const METRO_WORDS = /^greater |( metropolitan| metro)? area$| metro$/g;

const normalize = (part: string): string =>
  part.toLowerCase().replace(DOTS, "").replace(SPACES, " ").trim();

const stripMetro = (part: string): string =>
  part.replace(METRO_WORDS, "").trim();

const stateZone = (part: string): string | undefined =>
  US_STATES[part] ?? US_STATES[AP_STATES[part] ?? ""];

const cityZone = (parts: readonly string[]): string | undefined => {
  for (const part of parts) {
    const zone = CITIES[part] ?? CITIES[stripMetro(part)];
    if (zone) {
      return zone;
    }
  }
};

const fromRight = (
  parts: readonly string[],
  lookup: (part: string) => string | undefined
): string | undefined => {
  for (const part of [...parts].reverse()) {
    const zone = lookup(part);
    if (zone) {
      return zone;
    }
  }
};

/**
 * The zone a place name points at.
 *
 * @param place - A place such as "Austin, Texas, United States", at most 200 characters.
 * @returns An IANA zone, or undefined when the place names none this module knows.
 */
/**
 * Someone who lists several places ("sf / blr", "Mumbai/SF", "Chicago & London") gets the zone of a
 * North American one when there is one: the lists we work are mostly founders building in the US,
 * and a name or a second city never says where a person lives.
 */
const MULTI_PLACE = /\s*(?:\/|\||&|;|\+|\band\b)\s*/i;

export const timezoneFromPlace = (
  place: string | null | undefined
): string | undefined => {
  const pieces = (place ?? "")
    .slice(0, 200)
    .split(MULTI_PLACE)
    .filter((p) => p.trim());
  if (pieces.length > 1) {
    const zones = pieces
      .map((p) => singlePlaceZone(p))
      .filter((z): z is string => Boolean(z));
    return zones.find((z) => z.startsWith("America/")) ?? zones[0];
  }
  return singlePlaceZone(place);
};

const singlePlaceZone = (
  place: string | null | undefined
): string | undefined => {
  const parts = (place ?? "")
    .slice(0, 200)
    .split(",")
    .map(normalize)
    .filter(Boolean);
  const last = parts.at(-1);
  if (!last) {
    return;
  }
  const rest = parts.slice(0, -1);
  if (US_NAMES.has(last)) {
    return fromRight(rest, stateZone) ?? cityZone(rest);
  }
  if (CANADA_NAMES.has(last)) {
    return (
      fromRight(rest, (p) => CA_PROVINCES[p]) ??
      cityZone(rest) ??
      "America/Toronto"
    );
  }
  const country = COUNTRIES[last];
  if (country) {
    return country;
  }
  if (parts.length === 1 && last === "washington") {
    return;
  }
  return (
    fromRight(parts, (p) => stateZone(p) ?? CA_PROVINCES[p]) ?? cityZone(parts)
  );
};

/** A derived zone and where it came from. */
export interface DerivedTimezone {
  readonly source: Exclude<TimezoneSource, "manual">;
  readonly timezone: string;
}

/**
 * A lead's zone from their CSV row: their own location first, then their company's HQ.
 *
 * @param row - The imported row; reads `person_location`, then `hq` or `company_hq`.
 * @returns The zone and its source, or undefined so the sender's default applies.
 */
export const deriveTimezone = (
  row: Readonly<Record<string, string | undefined>>
): DerivedTimezone | undefined => {
  const own = timezoneFromPlace(row.person_location);
  if (own) {
    return { source: "location", timezone: own };
  }
  const hq = timezoneFromPlace(row.hq) ?? timezoneFromPlace(row.company_hq);
  return hq ? { source: "hq", timezone: hq } : undefined;
};

/** Every zone the tables above can return, for a test that checks the runtime knows each. */
export const KNOWN_ZONES: readonly string[] = [
  ...new Set([
    ...Object.values(US_STATES),
    ...Object.values(CA_PROVINCES),
    ...Object.values(COUNTRIES),
    ...Object.values(CITIES),
    DEFAULT_LEAD_TIMEZONE,
  ]),
];
