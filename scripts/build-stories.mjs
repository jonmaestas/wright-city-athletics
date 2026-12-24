#!/usr/bin/env node
// Collects Wright City R-II athletics stories and game results into data/stories.json, then generates the
// site from them: the scoreboard and page body of index.html (between the <!-- scoreboard:start/end --> and
// <!-- content:start/end --> markers), stories/*.html, llms.txt, llms-full.txt, and sitemap.xml. Sources: Warren County
// Record sports section (rich: photo + summary), Google News RSS (other outlets), MSHSAA schedules (results
// and upcoming games for every high school and junior high team), and data/written-stories.json (stories
// written for the site from posts, photos, and notes; see AGENTS.md). No dependencies; Node 20+.

import { lookup } from "node:dns/promises";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import https from "node:https";
import { text } from "node:stream/consumers";

const ROOT = new URL("..", import.meta.url);
const DATA_FILE = new URL("data/stories.json", ROOT);
const WRITTEN_FILE = new URL("data/written-stories.json", ROOT);
const STORY_DIR = new URL("stories/", ROOT);
const INDEX_FILE = new URL("index.html", ROOT);
const LLMS_FILE = new URL("llms.txt", ROOT);
const LLMS_FULL_FILE = new URL("llms-full.txt", ROOT);
const SITEMAP_FILE = new URL("sitemap.xml", ROOT);

const SITE_URL = "https://wrightcityathletics.org/";
const SITE_NAME = "Wright City Wildcats Athletics";
const SITE_SUMMARY =
  "News, scores, and team accounts for Wright City R-II middle and high school athletics (the Wildcats) in Wright City, Missouri.";
const DISTRICT_ATHLETICS = "https://www.wrightcity.k12.mo.us/athletics";

// Rendered into the page (Follow the Wildcats, Schedules & Info, Youth & Community) and into the llms files.
const ACCOUNTS = [
  { label: "@WCR2Athletics", platform: "x", url: "https://x.com/WCR2Athletics", about: "Wright City R-II Activities & Athletics Department on X" },
  { label: "@WrightCityFB", platform: "x", url: "https://x.com/WrightCityFB", about: "Wright City High School football on X" },
  { label: "@WCR2info", platform: "x", url: "https://x.com/WCR2info", about: "Wright City R-II School District news on X" },
  { label: "Wildcats Football", platform: "facebook", url: "https://www.facebook.com/WrightCityWildcatsFootball", about: "Wright City High School football on Facebook" },
  { label: "Athletic Boosters", platform: "facebook", url: "https://www.facebook.com/100064686939085", about: "Wright City Athletic Boosters on Facebook" },
  { label: "R-II Schools", platform: "facebook", url: "https://www.facebook.com/wrightcityr2", about: "Wright City R-II School District news on Facebook" },
];
const INFO_LINKS = [
  { label: "District Athletics Page", url: DISTRICT_ATHLETICS, about: "official schedules and athletics information" },
  { label: "MaxPreps: Scores & Rosters", url: "https://www.maxpreps.com/mo/wright-city/wright-city-wildcats", about: "scores, schedules, and rosters" },
  { label: "Warren County Record Sports", url: "https://www.warrencountyrecord.com/sports/", about: "local sports coverage" },
];
// Carried over from wrightcitysports.org, which now redirects here.
const COMMUNITY_LINKS = [
  { label: "Sports Closet", detail: "Gear at 300 W N 2nd St, Wright City", url: "https://www.facebook.com/WCsportscloset/", about: "youth sports gear at 300 W N 2nd St, Wright City, MO 63390 (updates on Facebook)" },
  { label: "Coach's Playbook", detail: "Tips, drills, and practice plans", url: "https://coach.wrightcitysports.org/", about: "tips, drills, practice plans, and guidance for youth coaches" },
];

// Some publishers rate-limit (429) non-browser user agents.
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const TZ = "America/Chicago";
const MAX_STORIES = 60;
const MAX_STORY_AGE_DAYS = 365;
// Scoreboard: one ticker per school. Each shows games in the next week, then the newest results from the
// last 30 days; a ticker with fewer than TICKER_MIN games sits still.
const SCHOOLS = [
  { id: "HS", name: "High School" },
  { id: "MS", name: "Middle School" },
];
const MAX_UPCOMING = 16;
const UPCOMING_DAYS = 7;
const MAX_SCORES = 24;
const MAX_SCORE_AGE_DAYS = 30;
const TICKER_MIN = 6;
// Team by team: every team with a result in the last MAX_SCORE_AGE_DAYS days or a game in the next
// GLANCE_NEXT_DAYS, with its latest result and next game. A few next games ride along so the page can
// skip the ones that pass before the following run.
const GLANCE_NEXT_DAYS = 14;
const GLANCE_NEXT_GAMES = 3;
const MAX_SKIPPED_IDS = 400;
// The Record answers 429 to bursts; stay slow and stop for the run on the first refusal.
const WCR_CONCURRENCY = 2;
const WCR_DELAY_MS = 750;
// Every photo slot is a 5:4 box (the Record's usual crop). Photos within 10% of that fill the box;
// anything else is shown whole instead of being cut off.
const FRAME_RATIO = 5 / 4;
const FILL_TOLERANCE = 0.1;
const IMAGE_CONCURRENCY = 4;

const WCR = "https://www.warrencountyrecord.com";
const WCR_LISTINGS = [`${WCR}/sports/`, `${WCR}/sports/?page=2`];
const GOOGLE_NEWS =
  "https://news.google.com/rss/search?q=" +
  encodeURIComponent(
    '"Wright City" (Wildcats OR football OR basketball OR volleyball OR softball OR baseball OR soccer OR wrestling OR "cross country" OR track) Missouri when:180d',
  ) +
  "&hl=en-US&gl=US&ceid=US:en";

// MSHSAA lists every Wright City game: varsity, JV, and freshman, plus the junior high (7th/8th grade)
// teams, which play under the high school's listing. `alg` is MSHSAA's activity id; only sports scored
// as games are listed (no meets). In-season activities (a game within two weeks either way) are fetched
// every run, the rest once a day in the run that starts 06:00-07:59 UTC (overnight in Missouri).
const MSHSAA = "https://www.mshsaa.org";
const MSHSAA_SCHOOL = 506; // Wright City High School
const MSHSAA_UA = "WrightCityAthleticsBot/1.0 (+https://wrightcityathletics.org)";
const MSHSAA_DELAY_MS = 3000; // robots.txt Crawl-delay
const MSHSAA_TIMEOUT_MS = 20_000; // for each server; a schedule page normally arrives within a second
const MSHSAA_SWEEP_UTC_HOURS = [6, 7];
const MSHSAA_ACTIVITIES = [
  { alg: 3, team: "Baseball", school: "HS" },
  { alg: 5, team: "Boys Basketball", school: "HS" },
  { alg: 6, team: "Girls Basketball", school: "HS" },
  { alg: 7, team: "Boys Basketball", school: "MS" },
  { alg: 8, team: "Girls Basketball", school: "MS" },
  { alg: 19, team: "Football", school: "HS" },
  { alg: 20, team: "Football", school: "MS" },
  { alg: 33, team: "Boys Soccer", school: "HS" },
  { alg: 34, team: "Girls Soccer", school: "HS" },
  { alg: 38, team: "Softball", school: "HS" },
  { alg: 40, team: "Softball", school: "MS" },
  { alg: 57, team: "Volleyball", school: "HS" },
  { alg: 59, team: "Volleyball", school: "MS" },
  { alg: 64, team: "Boys Wrestling", school: "HS" },
  { alg: 79, team: "Girls Wrestling", school: "HS" },
];
// Level names as MSHSAA shows them; any other level (Freshman, 8th Grade, ...) is used as is. "Junior High"
// is a combined 7th/8th grade team, which the Middle School ticker already names.
const LEVEL_PREFIX = { Varsity: "", "Junior Varsity": "JV", "Junior High": "" };
// Team order within a sport, boys and girls together: varsity (or the combined junior high team) first, then
// down the levels.
const LEVEL_ORDER = ["", "JV", "Freshman", "8th Grade", "7th Grade"];

const WRIGHT_CITY = /wright city/i;
// Wright City, Oklahoma and Liberty Christian Academy (a private school in Wright City) share the name;
// matchup, schedule, and roster pages (MaxPreps, SI) are listings, not stories.
const NOT_OURS = /oklahoma|\bOK\b|battiest|ossaa|liberty christian/i;
const NOT_A_STORY = /\s(@|vs\.?)\s|^box:|^(schedule|roster|stats|standings)\b/i;
// Mentioning Wright City is not enough: Google News matches any article, and the Record's sports section
// also carries city business. A story must look like sports (a sport named, game/season words, or school
// athletics facilities) and not be municipal business, which belongs to the city, not the R-II district.
const SPORTY =
  /\b(wins?|loss|lose[sd]?|defeats?|beats?|tops?|routs?|rall(y|ies)|scores?|victory|playoffs?|district|conference|title|season|coach(es)?|wildcats|turnovers|signs|commits|championships?|tournament|postgame|varsity|medal|athlet(e|es|ic|ics)|gym(nasium)?|stadium|field ?house|weight room|locker room)\b/i;
const CITY_BUSINESS =
  /\b(aldermen|alderman|city council|city hall|skate ?park|parks? (and|&) rec(reation)?|parks? department|park board|ordinance|zoning)\b/i;

function isSchoolSports(title, dek = "") {
  const text = `${title} ${dek ?? ""}`;
  return !CITY_BUSINESS.test(text) && (detectSport(title, dek) !== null || SPORTY.test(text));
}

// Applied to fresh items and re-applied to cached ones, so tightening a rule purges old misses.
function isGoogleStory(title) {
  return WRIGHT_CITY.test(title) && !NOT_OURS.test(title) && !NOT_A_STORY.test(title) && isSchoolSports(title);
}

function isRecordStory(title, dek) {
  return WRIGHT_CITY.test(`${title} ${dek ?? ""}`) && !NOT_OURS.test(title) && isSchoolSports(title, dek);
}

const SPORTS = [
  ["Football", /football|touchdown|quarterback|gridiron|offensive line|linebacker/i],
  ["Volleyball", /volleyball|straight-set/i],
  ["Basketball", /basketball|hoops/i],
  ["Wrestling", /wrestl|grappler|on the mat/i],
  ["Softball", /softball/i],
  ["Baseball", /baseball/i],
  ["Soccer", /soccer/i],
  ["Cross Country", /cross[ -]country|runners?\b/i],
  ["Track & Field", /track and field|track & field|\btrack\b/i],
  ["Cheer", /cheer/i],
  ["Golf", /\bgolf/i],
  ["Tennis", /tennis/i],
];

// ---------- helpers ----------

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decode(s = "") {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&([a-z]+);/gi, (m, n) => ENTITIES[n.toLowerCase()] ?? m)
    .trim();
}

function escapeHtml(s = "") {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

const titleKey = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function detectSport(...texts) {
  const text = texts.filter(Boolean).join(" ");
  const found = SPORTS.find(([, re]) => re.test(text));
  if (!found) return null;
  const [name] = found;
  if (name === "Basketball" || name === "Soccer") {
    if (/girls/i.test(text)) return `Girls ${name}`;
    if (/boys/i.test(text)) return `Boys ${name}`;
  }
  return name;
}

class HttpError extends Error {
  constructor(status, url) {
    super(`${status} ${url}`);
    this.status = status;
  }
}

// No server answered at all; fetch reports the same as "fetch failed".
class UnreachableError extends Error {}

async function get(url) {
  const res = await fetch(url, { headers: { "user-agent": UA, accept: "*/*" }, redirect: "follow" });
  if (!res.ok) throw new HttpError(res.status, url);
  return res.text();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Calendar dates (YYYY-MM-DD) in Missouri time.
const isoDate = (date) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(date);
const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

// Reads pixel dimensions from the first 128 KB of a JPEG or PNG (a URL, or a path in this repo); null for other formats.
async function imageSize(src) {
  let b;
  if (/^https?:/.test(src)) {
    const res = await fetch(src, { headers: { "user-agent": UA, range: "bytes=0-131071" } });
    if (!res.ok) throw new HttpError(res.status, src);
    b = new Uint8Array(await res.arrayBuffer());
  } else {
    b = new Uint8Array(await readFile(new URL(src, ROOT)));
  }
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    return { width: v.getUint32(16), height: v.getUint32(20) };
  }
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 8 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xff) {
      i++; // fill byte
      continue;
    }
    // SOF0-SOF15 carry the frame size; C4 (DHT), C8 (JPG), CC (DAC) share the range but do not.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8] };
    }
    i += 2 + ((b[i + 2] << 8) | b[i + 3]);
  }
  return null;
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

function rssItems(xml) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, item]) => {
    const tag = (name) => decode(item.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`))?.[1]);
    return { title: tag("title"), link: tag("link"), pubDate: tag("pubDate"), source: tag("source") };
  });
}

const meta = (html, key) =>
  decode(
    html.match(new RegExp(`<meta[^>]+(?:property|name)="${key}"[^>]+content="([^"]*)"`, "i"))?.[1] ??
      html.match(new RegExp(`<meta[^>]+content="([^"]*)"[^>]+(?:property|name)="${key}"`, "i"))?.[1],
  );

// ---------- sources ----------

async function collectWcr(cache) {
  const known = new Set([...cache.stories.map((s) => s.id), ...cache.skipped]);
  const ids = new Map();
  let links = 0;
  for (const listing of WCR_LISTINGS) {
    const html = await get(listing);
    for (const [, path, id] of html.matchAll(/href=["'](\/stories\/[a-z0-9-]+,(\d+))/g)) {
      links++;
      if (!known.has(`wcr:${id}`)) ids.set(`wcr:${id}`, `${WCR}${path}`);
    }
  }
  if (links === 0) throw new Error("no story links on the sports pages; did the site layout change?");

  let rateLimited = false;
  const results = await mapLimit([...ids], WCR_CONCURRENCY, async ([id, url]) => {
    if (rateLimited) return {}; // retried next run
    await sleep(WCR_DELAY_MS);
    try {
      const html = await get(url);
      const title = meta(html, "og:title").replace(/\s*-\s*Warren County Record$/, "");
      const dek = meta(html, "og:description");
      if (!isRecordStory(title, dek)) return { skip: id };
      const published = html.match(/"datePublished":\s*"([^"]+)"/)?.[1];
      return {
        story: {
          id,
          title,
          dek,
          url: meta(html, "og:url") || url,
          image: meta(html, "og:image") || null,
          source: "Warren County Record",
          published: published ? new Date(published).toISOString() : new Date().toISOString(),
          sport: detectSport(title, dek),
        },
      };
    } catch (err) {
      if (err.status === 429 && !rateLimited) {
        rateLimited = true;
        console.warn(`wcr: rate limited; ${ids.size} candidates, remaining ones retry next run`);
      } else if (err.status !== 429) {
        console.warn(`wcr: ${err.message}`);
      }
      return {}; // transient: retry next run
    }
  });

  return {
    stories: results.flatMap((r) => (r.story ? [r.story] : [])),
    skipped: results.flatMap((r) => (r.skip ? [r.skip] : [])),
  };
}

async function collectGoogleNews() {
  const items = rssItems(await get(GOOGLE_NEWS));
  return items.flatMap(({ title, link, pubDate, source }) => {
    const clean = title.replace(new RegExp(`\\s+-\\s+${source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`), "");
    if (!isGoogleStory(clean)) return [];
    if (/warren county record/i.test(source)) return []; // scraped directly with photo + summary
    return [
      {
        id: `gn:${titleKey(clean)}`,
        title: clean,
        dek: null,
        url: link,
        image: null,
        source,
        published: new Date(pubDate).toISOString(),
        sport: detectSport(clean),
      },
    ];
  });
}

const mshsaaUrl = (alg) => `${MSHSAA}/MySchool/Schedule.aspx?s=${MSHSAA_SCHOOL}&alg=${alg}`;
const cellText = (html = "") => decode(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();

// One activity's season: results (Wright City's score first), games not played yet, each team's season
// record as MSHSAA counts it ("4-9"), and the first and last game dates. A tournament is one row with a
// date range ("1/4-9", "1/30-2/3").
function parseMshsaaSchedule(page, { alg, team, school }) {
  const html = page.replace(/\s+/g, " ");
  const season = Number(
    html.match(/id="ctl00_contentMain_drpYear">(.*?)<\/select>/)?.[1].match(/<option selected="selected" value="(\d{4})"/)?.[1],
  );
  if (!season) throw new Error(`MSHSAA ${alg}: no season selector; the page layout changed`);
  const levels = new Map(
    [...html.matchAll(/<li data-level='(\d+)' class='level[^']*'> <a> <span class="d-none d-lg-inline noprint">([^<]+)</g)].map(
      (m) => [m[1], m[2].trim()],
    ),
  );
  const teamOf = (level) => {
    const name = levels.get(level);
    if (!name) throw new Error(`MSHSAA ${alg}: unknown level ${level}`);
    return [LEVEL_PREFIX[name] ?? name, team].filter(Boolean).join(" ");
  };
  // A level with no results yet has an empty record.
  const records = Object.fromEntries(
    [...html.matchAll(/data-level='(\d+)'><span class='d-none d-lg-inline'>Season Record: <\/span>\((\d+-\d+(?:-\d+)?)\)/g)].map(
      ([, level, record]) => [teamOf(level), record],
    ),
  );
  const rows = [...html.matchAll(/<tr id="[^"]*_trItem" data-level="(\d+)" class="([^"]*)">(.*?)<\/tr>/g)];
  if (rows.length !== (html.match(/_trItem"/g) ?? []).length) throw new Error(`MSHSAA ${alg}: unreadable schedule rows`);
  // The season selector names the fall year; January through June games fall in the next year.
  const day = (month, d) => `${Number(month) >= 7 ? season : season + 1}-${month.padStart(2, "0")}-${d.padStart(2, "0")}`;

  const dates = [];
  const results = [];
  const unplayed = [];
  for (const [, level, cls, row] of rows) {
    const cell = (name) => cellText(row.match(new RegExp(`_td${name}"[^>]*>(.*?)</td>`))?.[1]);
    const when = cellText(row.match(/class="gamedate[^"]*">(.*?)<\/td>/)?.[1]).match(
      /(\d{1,2})\/(\d{1,2})(?:-(?:(\d{1,2})\/)?(\d{1,2}))?/,
    );
    if (!when) continue; // date not set yet
    const [, month, startDay, endMonth = month, endDay] = when;
    const date = day(month, startDay);
    const end = endDay ? day(endMonth, endDay) : null;
    dates.push(date, end ?? date);

    const tournament = /\btournament\b/.test(cls);
    // "at Hermann (3-0)", "⤷ Clinton (5-20)", "Winfield with Immaculate (Old Monroe)" -> the opponent's name.
    // A tournament row names the event instead.
    const name = cell("Opponent").replace(/^⤷\s*/, "");
    const opponent = tournament
      ? name
      : name
          .replace(/^at\s+/, "")
          .replace(/\s*\([\d-]+\)$/, "")
          .replace(/\s+with\s+.*$/, "");
    const game = {
      team: teamOf(level),
      school,
      date,
      opponent,
      site: /\btournamentGame\b/.test(cls) ? "neutral" : /\baway\b/.test(cls) ? "away" : /\bhome\b/.test(cls) ? "home" : "neutral",
      url: mshsaaUrl(alg),
    };

    const result = cell("Outcome").match(/^[WLT]\b/)?.[0];
    // "40 - 38", or "18 - 19 (1 OT)" after overtime.
    const score = cell("ScoreTime").match(/^(\d+) - (\d+)(?: \(\d* ?OT\))?$/);
    if (result && score) {
      const [wc, opp] = [Number(score[1]), Number(score[2])];
      if (result !== (wc > opp ? "W" : wc < opp ? "L" : "T"))
        throw new Error(`MSHSAA ${alg}: ${result} ${wc}-${opp} on ${date} does not list Wright City's score first`);
      results.push({ ...game, wc, opp, result, inTournament: /\btournamentGame\b/.test(cls) });
    } else {
      // Not played yet, or played with no score entered; the scoreboard drops those once their date passes.
      const time = cell("ScoreTime").match(/^\d{1,2}:\d{2} [ap]m$/i)?.[0].toUpperCase() ?? null;
      unplayed.push({ ...game, tournament, end, time });
    }
  }
  dates.sort();
  // A dual meet inside a tournament (senior night, a quad) can be listed twice: as its own game and under
  // the tournament, with the same score. Keep the regular entry; it knows home or away. Two regular games
  // with the same score (a doubleheader) both stay.
  const key = (g) => `${g.team}|${g.date}|${g.opponent}|${g.wc}-${g.opp}`;
  const regular = new Set(results.filter((g) => !g.inTournament).map(key));
  return {
    first: dates[0] ?? null,
    last: dates.at(-1) ?? null,
    results: results
      .filter((g) => !g.inTournament || !regular.has(key(g)))
      .map(({ inTournament, ...g }) => g)
      .sort((a, b) => b.date.localeCompare(a.date)),
    unplayed: unplayed.sort((a, b) => a.date.localeCompare(b.date)),
    records,
  };
}

// www.mshsaa.org names several servers, and for days at a time some of them accept a request and never
// answer it. fetch() picks one server and waits five minutes for it. So ask the servers one at a time,
// MSHSAA_TIMEOUT_MS each, and leave out a server that did not answer for the rest of the run.
let mshsaaServers; // the addresses not yet found silent this run

async function getMshsaa(url) {
  const { hostname, pathname, search } = new URL(url);
  try {
    mshsaaServers ??= await lookup(hostname, { all: true });
  } catch (err) {
    throw new UnreachableError(err.message);
  }
  const silent = [];
  while (mshsaaServers.length) {
    const { address } = mshsaaServers[0];
    let connected = false;
    const options = {
      host: address,
      servername: hostname, // the certificate is checked against the name, not the address
      path: pathname + search,
      headers: { host: hostname, "user-agent": MSHSAA_UA, accept: "*/*" },
      agent: false,
      signal: AbortSignal.timeout(MSHSAA_TIMEOUT_MS),
    };
    try {
      return await new Promise((resolve, reject) => {
        https
          .get(options, (res) => {
            if (res.statusCode === 200) return text(res).then(resolve, reject);
            res.resume();
            // A schedule that MSHSAA cannot show redirects to its error page.
            reject(new HttpError(res.statusCode, [url, res.headers.location].filter(Boolean).join(" -> ")));
          })
          .on("socket", (socket) => socket.once("secureConnect", () => (connected = true)))
          .on("error", reject);
      });
    } catch (err) {
      if (err instanceof HttpError) throw err; // this server answered; the others would say the same
      mshsaaServers.shift();
      const why = err.name !== "AbortError" ? err.message : connected ? "connected, then no answer" : "no connection";
      silent.push(`${address}: ${why}`);
      console.warn(`mshsaa: no answer from ${silent.at(-1)}`);
    }
  }
  throw new UnreachableError(`no MSHSAA server answered (${silent.join("; ")})`);
}

async function collectMshsaa(cache) {
  const today = isoDate(new Date());
  const sweep = MSHSAA_SWEEP_UTC_HOURS.includes(new Date().getUTCHours());
  const next = { ...cache };
  let fetched = 0;
  for (const activity of MSHSAA_ACTIVITIES) {
    const season = cache[activity.alg];
    const inSeason = season?.first && addDays(season.first, -14) <= today && today <= addDays(season.last, 14);
    if (season && !inSeason && !sweep) continue;
    try {
      if (fetched++) await sleep(MSHSAA_DELAY_MS);
      next[activity.alg] = parseMshsaaSchedule(await getMshsaa(mshsaaUrl(activity.alg)), activity);
    } catch (err) {
      if (report("mshsaa", err, `${activity.school} ${activity.team}`)) break; // refused or down: the rest wait for the next run
    }
  }
  return next;
}

// ---------- written stories ----------

// A story's sport: a name from SPORTS, with "Girls" or "Boys" before Basketball and Soccer (as detectSport gives).
const SPORT_NAMES = SPORTS.flatMap(([name]) =>
  name === "Basketball" || name === "Soccer" ? [name, `Girls ${name}`, `Boys ${name}`] : [name],
);
const WRITTEN_ID = /^(?!(wcr|gn):)[a-z]+:[A-Za-z0-9_-]+$/;
const STORY_PHOTO = /^assets\/stories\/[A-Za-z0-9_-]+\.jpg$/;

// Why a story photo cannot be published, or null. Phone photos record the GPS position where they were
// taken, so a story photo may carry no metadata. Allowed before the image data: the segments a decoder
// needs, the JFIF header (APP0), the color profile (APP2 "ICC_PROFILE"), and Adobe's color flag (APP14).
function photoProblem(b) {
  if (b[0] !== 0xff || b[1] !== 0xd8) return "is not a JPEG";
  let i = 2;
  while (i + 4 <= b.length && b[i] === 0xff) {
    const marker = b[i + 1];
    if (marker === 0xda) return null; // the image data starts
    const icc = marker === 0xe2 && String.fromCharCode(...b.subarray(i + 4, i + 15)) === "ICC_PROFILE";
    if (marker === 0xfe || (marker >= 0xe1 && marker <= 0xef && marker !== 0xee && !icc)) return "has metadata";
    i += marker === 0xff ? 1 : 2 + ((b[i + 2] << 8) | b[i + 3]);
  }
  return "is damaged";
}

// Reads data/written-stories.json and checks every entry. A mistake stops the build before it writes
// anything, so it can neither publish a broken page nor take a story down.
async function readWrittenStories() {
  const stories = JSON.parse(await readFile(WRITTEN_FILE, "utf8"));
  const problems = [];
  const ids = new Set();
  const text = (v) => typeof v === "string" && v.trim() !== "";
  for (const [n, s] of stories.entries()) {
    const fail = (message) => problems.push(`entry ${n + 1} (${s.id ?? "no id"}): ${message}`);
    if (!WRITTEN_ID.test(s.id ?? "")) fail('id must look like "fb:1560003436151084" or "sub:2026-12-14-short-name"');
    else if (ids.has(s.id)) fail("id is already used by an earlier entry");
    ids.add(s.id);
    for (const key of ["title", "dek", "source"]) if (!text(s[key])) fail(`${key} is missing`);
    if (s.body !== undefined && !(Array.isArray(s.body) && s.body.every(text))) fail("body must be a list of paragraphs");
    if (s.url !== null && !/^https:\/\/\S+$/.test(s.url ?? "")) fail("url must be an https link, or null");
    if (Number.isNaN(Date.parse(s.published))) fail("published must be a time like 2026-12-13T18:46:53.000Z");
    if (s.sport !== null && !SPORT_NAMES.includes(s.sport)) fail(`sport must be null or one of: ${SPORT_NAMES.join(", ")}`);
    if (s.photos !== undefined && !(Array.isArray(s.photos) && s.photos.length)) {
      fail("photos must be a list of photo paths; leave it out if there are none");
    }
    const photos = Array.isArray(s.photos) ? s.photos : [];
    if (s.image === null && photos.length) fail("photos needs an image: the image is the first photo");
    const group = Array.isArray(s.image);
    if (group && (s.image.length < 2 || s.image.length > MAX_GROUP_PHOTOS)) {
      fail(`image must be one path, or a list of 2 to ${MAX_GROUP_PHOTOS} paths`);
    }
    const heroes = group ? s.image.map((p, i) => [`image[${i}]`, p]) : s.image === null ? [] : [["image", s.image]];
    const paths = [...heroes, ...photos.map((p, i) => [`photos[${i}]`, p])];
    if (new Set(paths.map(([, p]) => p)).size < paths.length) fail("a photo is listed twice");
    for (const [field, path] of paths) {
      if (!STORY_PHOTO.test(path ?? "")) {
        fail(field === "image" ? "image must be assets/stories/<page name>.jpg, a list of photo paths, or null" : `${field} must be assets/stories/<page name>-<n>.jpg`);
        continue;
      }
      const photo = await readFile(new URL(path, ROOT)).catch(() => null);
      const problem = photo ? photoProblem(photo) : "does not exist";
      if (problem) fail(`${path} ${problem}; save it with the photo command in AGENTS.md`);
    }
  }
  if (problems.length) throw new Error(`data/written-stories.json:\n  ${problems.join("\n  ")}`);
  return stories;
}

// ---------- merge ----------

// Written stories are re-read every run and published as written: no filters, and they win duplicate
// headlines. Their cached copies are dropped, so an edit or removal in data/written-stories.json takes effect.
const COLLECTED = /^(wcr|gn):/;

function mergeStories(existing, incoming, written) {
  const cutoff = Date.now() - MAX_STORY_AGE_DAYS * 864e5;
  const byKey = new Map();
  // Rich sources win on duplicate headlines: WCR first, then whatever else.
  const collected = [...existing.filter((s) => COLLECTED.test(s.id)), ...incoming].sort(
    (a, b) => Number(!!b.image) - Number(!!a.image),
  );
  for (const s of [...written, ...collected]) {
    const key = titleKey(s.title);
    if (!byKey.has(key)) byKey.set(key, s);
  }
  const keep = (s) =>
    !COLLECTED.test(s.id) || (s.id.startsWith("gn:") ? isGoogleStory(s.title) : isRecordStory(s.title, s.dek));
  return [...byKey.values()]
    .filter((s) => Date.parse(s.published) >= cutoff && keep(s))
    .sort((a, b) => Date.parse(b.published) - Date.parse(a.published))
    .slice(0, MAX_STORIES);
}

function recentScores(mshsaa, school) {
  const cutoff = addDays(isoDate(new Date()), -MAX_SCORE_AGE_DAYS);
  return Object.values(mshsaa)
    .flatMap((season) => season.results)
    .filter((g) => g.school === school && g.date >= cutoff)
    .sort((a, b) => b.date.localeCompare(a.date) || a.team.localeCompare(b.team) || a.opponent.localeCompare(b.opponent))
    .slice(0, MAX_SCORES);
}

const clockMinutes = (time) => {
  const m = time?.match(/^(\d{1,2}):(\d{2}) ([AP])M$/);
  return m ? ((Number(m[1]) % 12) + (m[3] === "P" ? 12 : 0)) * 60 + Number(m[2]) : 24 * 60;
};

// Unplayed games from today on, soonest first. A tournament already under way is left out: postseason
// brackets run for weeks and stay listed after Wright City is eliminated. Today's game also goes once a
// result for it exists, even if the score went in under a tournament row.
function futureGames(mshsaa) {
  const today = isoDate(new Date());
  const seasons = Object.values(mshsaa);
  const played = new Set(
    seasons.flatMap((s) => s.results).flatMap((g) => [`${g.school}|${g.team}|${g.date}`, `${g.school}|${g.team}|${g.date}|${g.opponent}`]),
  );
  return seasons
    .flatMap((season) => season.unplayed)
    .filter((g) => g.date >= today && !played.has(`${g.school}|${g.team}|${g.date}${g.tournament ? "" : `|${g.opponent}`}`))
    .sort((a, b) => a.date.localeCompare(b.date) || clockMinutes(a.time) - clockMinutes(b.time) || a.team.localeCompare(b.team));
}

// Each team's season record, latest result, and next games. Sports in MSHSAA_ACTIVITIES order, with boys and
// girls of a sport together: varsity first, then down the levels, boys before girls within a level.
function teamGlance(mshsaa, future, school) {
  const today = isoDate(new Date());
  const since = addDays(today, -MAX_SCORE_AGE_DAYS);
  const soon = addDays(today, GLANCE_NEXT_DAYS);
  const activities = MSHSAA_ACTIVITIES.filter((a) => a.school === school && mshsaa[a.alg]);
  const sportOf = (activity) => activity.replace(/^(Boys|Girls) /, "");
  const sports = [...new Set(activities.map((a) => sportOf(a.team)))];
  const level = (team, activity) => {
    const i = LEVEL_ORDER.indexOf(team.slice(0, -activity.length).trim());
    return i < 0 ? LEVEL_ORDER.length : i;
  };
  return activities
    .flatMap(({ alg, team: activity }) => {
      const url = mshsaaUrl(alg);
      const { results, records = {} } = mshsaa[alg]; // seasons cached before records were collected have none
      const next = future.filter((g) => g.url === url);
      return [...new Set([...results, ...next].map((g) => g.team))].map((team) => ({
        team,
        url,
        record: records[team] ?? null,
        last: results.find((g) => g.team === team) ?? null,
        next: next.filter((g) => g.team === team).slice(0, GLANCE_NEXT_GAMES),
        order: [sports.indexOf(sportOf(activity)), level(team, activity)],
      }));
    })
    .filter((t) => (t.last && t.last.date >= since) || (t.next.length && t.next[0].date <= soon))
    .sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1]);
}

function scoreboardFor(mshsaa) {
  const future = futureGames(mshsaa);
  const until = addDays(isoDate(new Date()), UPCOMING_DAYS);
  return SCHOOLS.map(({ id, name }) => ({
    name,
    upcoming: future.filter((g) => g.school === id && g.date <= until).slice(0, MAX_UPCOMING),
    scores: recentScores(mshsaa, id),
    teams: teamGlance(mshsaa, future, id),
  }));
}

// ---------- render ----------

const fmtDate = (iso, opts) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, ...opts }).format(new Date(iso));
const shortDate = (iso) => fmtDate(iso, { month: "short", day: "numeric" });
const shortDay = (day) => shortDate(`${day}T12:00:00Z`);

function byline(s) {
  return `<p class="byline"><span class="source">${escapeHtml(s.source)}</span> &middot; <time datetime="${s.published}">${shortDate(s.published)}</time></p>`;
}

function kicker(s) {
  return s.sport ? `<p class="kicker">${escapeHtml(s.sport)}</p>` : "";
}

// A written story opens its own page, stories/<page name>.html; a collected story opens at its publisher.
const storyPage = (s) => `stories/${s.id.replace(":", "-")}.html`;
const storyUrl = (s) => (COLLECTED.test(s.id) ? s.url : `${SITE_URL}${storyPage(s)}`);
const storyLink = (s) => (COLLECTED.test(s.id) ? `href="${escapeHtml(s.url)}" rel="noopener"` : `href="${storyPage(s)}"`);

// ---------- photo groups ----------

// A story whose `image` is a list shows all of those photos together, at equal standing: on its front-page
// card and at the top of its page. Every photo is shown whole, in the listed order, in rows of equal height.
// Of all the ways to break the list into rows, the layout takes the one that fills the frame best while
// keeping the photos close in size (fill x evenness^GROUP_EVENNESS).
const MAX_GROUP_PHOTOS = 12;
const GROUP_GAP = 0.006; // the gap between photos, as a fraction of the frame width
const GROUP_EVENNESS = 0.5;
const STORY_GROUP_RATIO = 1; // a story page's group may be as tall as it is wide

const heroPhotos = (s) => (Array.isArray(s.image) ? s.image : s.image ? [s.image] : []);
const firstPhoto = (s) => heroPhotos(s)[0] ?? null;

// Tile boxes in percent of the frame (or, with `trim`, of the group itself, for a frame that takes its shape).
function groupLayout(sizes, frameRatio, trim = false) {
  const ratios = sizes.map((z) => (z?.width && z?.height ? z.width / z.height : 1));
  const n = ratios.length;
  const frameHeight = 1 / frameRatio;
  let best = null;
  for (let mask = 0; mask < 1 << (n - 1); mask++) {
    const rows = [[0]];
    for (let i = 1; i < n; i++) (mask >> (i - 1)) & 1 ? rows.push([i]) : rows.at(-1).push(i);
    // A row of k photos at width w is (w - (k - 1) gap) / (sum of their ratios) tall; the group's height
    // grows in step with its width, so the widest group that fits follows directly.
    const sums = rows.map((r) => r.reduce((t, i) => t + ratios[i], 0));
    const perWidth = sums.reduce((t, x) => t + 1 / x, 0);
    const fixed = rows.reduce((t, r, j) => t + ((r.length - 1) * GROUP_GAP) / sums[j], 0) - (rows.length - 1) * GROUP_GAP;
    const width = Math.min(1, (frameHeight + fixed) / perWidth);
    const heights = rows.map((r, j) => (width - (r.length - 1) * GROUP_GAP) / sums[j]);
    const areas = rows.flatMap((r, j) => r.map((i) => ratios[i] * heights[j] ** 2));
    const fill = areas.reduce((a, b) => a + b, 0) / frameHeight;
    const score = fill * (Math.min(...areas) / Math.max(...areas)) ** GROUP_EVENNESS;
    if (!best || score > best.score + 1e-9) best = { score, rows, heights, width };
  }
  const { rows, heights, width } = best;
  const height = heights.reduce((a, b) => a + b, 0) + (rows.length - 1) * GROUP_GAP;
  const [boxWidth, boxHeight] = trim ? [width, height] : [1, frameHeight];
  const pct = (v, of) => `${+((v / of) * 100).toFixed(3)}%`;
  const tiles = [];
  let y = (boxHeight - height) / 2;
  rows.forEach((r, j) => {
    let x = (boxWidth - width) / 2;
    for (const i of r) {
      const w = ratios[i] * heights[j];
      tiles[i] = `left:${pct(x, boxWidth)};top:${pct(y, boxHeight)};width:${pct(w, boxWidth)};height:${pct(heights[j], boxHeight)}`;
      x += w + GROUP_GAP;
    }
    y += heights[j] + GROUP_GAP;
  });
  return { tiles, ratio: `${+width.toFixed(4)} / ${+height.toFixed(4)}` };
}

const cssUrl = (path) => `url(&quot;${escapeHtml(path.replace(/["\\\n]/g, encodeURIComponent))}&quot;)`;

function img(s, cls) {
  if (Array.isArray(s.image)) {
    const { tiles } = groupLayout(s.imageSizes ?? [], FRAME_RATIO);
    const photos = s.image.map(
      (p, i) => `<img src="${escapeHtml(p)}" style="${tiles[i]}" alt="" loading="lazy" decoding="async">`,
    );
    return `<a class="photo photo-group ${cls}" ${storyLink(s)} tabindex="-1" aria-hidden="true" style="--photo: ${cssUrl(s.image[0])}">${photos.join("")}</a>`;
  }
  if (!s.image) return "";
  // Close to the frame: fill it, trimming a little (biased to the top, where faces are).
  // Otherwise (portraits, panoramas, unknown size): show the whole photo over a blurred copy of itself.
  const ratio = s.imageWidth && s.imageHeight ? s.imageWidth / s.imageHeight : null;
  const fill = ratio !== null && Math.abs(ratio / FRAME_RATIO - 1) <= FILL_TOLERANCE;
  const size = ratio ? ` width="${s.imageWidth}" height="${s.imageHeight}"` : "";
  const backdrop = fill
    ? ""
    : ` style="--photo: ${cssUrl(s.image)}"`;
  return `<a class="photo ${fill ? "photo-fill" : "photo-fit"} ${cls}" ${storyLink(s)} tabindex="-1" aria-hidden="true"${backdrop}><img src="${escapeHtml(s.image)}"${size} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"></a>`;
}

const headline = (s, tag) => `<${tag} class="headline"><a ${storyLink(s)}>${escapeHtml(s.title)}</a></${tag}>`;

function renderContent({ stories, scoreboard, updated }) {
  // Lead: newest story with a photo; sidebar: next three of any kind; photo grid: next six with photos;
  // everything else, newest first, as a text headline list.
  const lead = stories.find((s) => s.image) ?? stories[0];
  const rest = stories.filter((s) => s !== lead);
  const side = rest.slice(0, 3);
  const grid = rest.slice(3).filter((s) => s.image).slice(0, 6);
  const more = rest.slice(3).filter((s) => !grid.includes(s)).slice(0, 15);

  const leadHtml = lead
    ? `<article class="lead">
        ${img(lead, "lead-photo")}
        <div class="lead-body">
          ${kicker(lead)}
          ${headline(lead, "h2")}
          ${lead.dek ? `<p class="dek">${escapeHtml(lead.dek)}</p>` : ""}
          ${byline(lead)}
        </div>
      </article>`
    : `<p class="empty">No stories yet. Check back soon.</p>`;

  const sideHtml = side
    .map(
      (s) => `<article class="side-story">
        ${img(s, "side-photo")}
        <div>${kicker(s)}${headline(s, "h3")}${byline(s)}</div>
      </article>`,
    )
    .join("");

  const gridHtml = grid
    .map(
      (s) => `<article class="grid-story">
        ${img(s, "grid-photo")}
        ${kicker(s)}${headline(s, "h3")}
        ${s.dek ? `<p class="dek">${escapeHtml(s.dek)}</p>` : ""}
        ${byline(s)}
      </article>`,
    )
    .join("");

  const moreHtml = more
    .map((s) => `<li>${kicker(s)}${headline(s, "h4")}${byline(s)}</li>`)
    .join("");

  return `<!-- content:start (generated by scripts/build-stories.mjs; do not edit by hand) -->
  <div class="dateline">
    <span>Wright City R-II Athletics</span>
    <span>Updated <time datetime="${updated}">${fmtDate(updated, { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })}</time></span>
  </div>
  <section class="front" aria-label="Top stories">
    ${leadHtml}
    ${side.length ? `<aside class="side" aria-label="More top stories">${sideHtml}</aside>` : ""}
  </section>
  ${grid.length ? `<section class="grid" aria-label="Latest stories">${gridHtml}</section>` : ""}
  ${renderGlance(scoreboard)}
  ${more.length ? `<section class="more" aria-labelledby="more-title"><h2 id="more-title" class="section-title">More Headlines</h2><ul>${moreHtml}</ul></section>` : ""}
  ${renderFollow()}
  ${renderLinks("links-title", "Schedules & Info", INFO_LINKS)}
  ${renderLinks("community-title", "Youth & Community", COMMUNITY_LINKS)}
  <!-- content:end -->`;
}

// "@ Hermann" away, "vs Hermann" at home or on a neutral floor; a tournament row names the event.
const versus = (g) => `${g.tournament ? "" : g.site === "away" ? "@ " : "vs "}${g.opponent}`;
const resultBadge = (g) =>
  `<span class="result result-${g.result.toLowerCase()}">${g.result}</span><span class="score">${g.wc}–${g.opp}</span>`;
const cardLink = (g, duplicate) => `<a href="${escapeHtml(g.url)}" rel="noopener"${duplicate ? ' tabindex="-1"' : ""}>`;

// A game: "Fri, Dec 11 · 7:00 PM". A tournament: "Dec 14–17" or "Dec 30–Jan 2". Builds can be hours apart,
// so the page script drops games already past (their `data-day` wrapper) and marks today's.
function gameTime(g, cls) {
  const label = g.end
    ? `${shortDay(g.date)}–${g.end.slice(0, 7) === g.date.slice(0, 7) ? Number(g.end.slice(8)) : shortDay(g.end)}`
    : `${fmtDate(`${g.date}T12:00:00Z`, { weekday: "short", month: "short", day: "numeric" })}${g.time ? ` &middot; ${g.time}` : ""}`;
  return `<time class="${cls}" datetime="${g.date}">${label}</time>`;
}

const finalTick = (g, duplicate) =>
  `<li class="tick">${cardLink(g, duplicate)}<span class="tick-team">${escapeHtml(g.team)}</span>${resultBadge(g)}<span class="tick-opp">${escapeHtml(versus(g))}</span><time class="tick-when" datetime="${g.date}">${shortDay(g.date)}</time></a></li>`;

const upcomingTick = (g, duplicate) =>
  `<li class="tick upcoming" data-day="${g.date}">${cardLink(g, duplicate)}<span class="tick-team">${escapeHtml(g.team)}</span><span class="tick-opp">${escapeHtml(versus(g))}</span>${gameTime(g, "tick-when")}</a></li>`;

// A ticker: the games run twice in a row and the rail slides by one copy per loop. Few games sit still.
function tickerRow({ name, upcoming, scores }) {
  const count = upcoming.length + scores.length;
  const label = `<h3 class="ticker-school">${name}</h3>`;
  if (!count)
    return `<div class="ticker-row is-static">${label}<p class="ticker-empty">No games in the last ${MAX_SCORE_AGE_DAYS} days or the next ${UPCOMING_DAYS}.</p></div>`;
  const moving = count >= TICKER_MIN;
  const ticks = (duplicate) =>
    [
      ...(upcoming.length ? ['<li class="ticker-label is-upcoming">Upcoming</li>', ...upcoming.map((g) => upcomingTick(g, duplicate))] : []),
      ...(scores.length ? ['<li class="ticker-label">Finals</li>', ...scores.map((g) => finalTick(g, duplicate))] : []),
    ].join("\n              ");
  // The page script gives every ticker the same pace from its width; this duration is the no-script fallback.
  return `<div class="ticker-row${moving ? "" : " is-static"}">
        ${label}
        <div class="ticker">
          <div class="ticker-rail" style="--ticker-duration: ${count * 7}s">
            <ul class="ticker-track">
              ${ticks(false)}
            </ul>${moving ? `\n            <ul class="ticker-track" aria-hidden="true">\n              ${ticks(true)}\n            </ul>` : ""}
          </div>
        </div>
      </div>`;
}

function renderScoreboard({ scoreboard }) {
  const open = "<!-- scoreboard:start (generated by scripts/build-stories.mjs; do not edit by hand) -->";
  const close = "<!-- scoreboard:end -->";
  const counts = scoreboard.map((s) => s.upcoming.length + s.scores.length);
  if (counts.every((n) => !n)) return `${open}\n  ${close}`;
  const moving = counts.some((n) => n >= TICKER_MIN);
  return `${open}
  <section class="scoreboard" aria-labelledby="scoreboard-title">
    <h2 id="scoreboard-title" class="scoreboard-title">Scoreboard <a href="${MSHSAA}/MySchool/?s=${MSHSAA_SCHOOL}" rel="noopener">via MSHSAA</a></h2>
    <div class="ticker-rows">
      ${scoreboard.map((s) => tickerRow(s)).join("\n      ")}
    </div>${moving ? `\n    <button class="ticker-toggle" type="button">Pause</button>` : ""}
  </section>
  ${close}`;
}

// Team by team: a table per school, a row per team with its season record, last result, and next game. Each
// row carries up to GLANCE_NEXT_GAMES next games; CSS shows the first one the page script kept.
function glanceTable({ name, teams }) {
  const rows = teams.map((t) => {
    const record = t.record
      ? `<span class="glance-record"><span class="visually-hidden">Season record </span>${t.record.replaceAll("-", "–")}</span>`
      : "";
    const last = t.last
      ? `<span class="glance-line">${resultBadge(t.last)} <time datetime="${t.last.date}">${shortDay(t.last.date)}</time></span><span class="glance-opp">${escapeHtml(versus(t.last))}</span>`
      : `<span class="glance-none">No results yet</span>`;
    const next = [
      ...t.next.map(
        (g) => `<span class="glance-game" data-day="${g.date}">${gameTime(g, "glance-line")}<span class="glance-opp">${escapeHtml(versus(g))}</span></span>`,
      ),
      `<span class="glance-none">None scheduled</span>`,
    ].join("");
    return `<tr><th scope="row"><a href="${escapeHtml(t.url)}" rel="noopener">${escapeHtml(t.team)}</a>${record}</th><td>${last}</td><td class="glance-next">${next}</td></tr>`;
  });
  return `<table class="glance-table">
        <caption>${name}</caption>
        <thead><tr><th scope="col">Team</th><th scope="col">Last game</th><th scope="col">Next game</th></tr></thead>
        <tbody>
          ${rows.join("\n          ")}
        </tbody>
      </table>`;
}

function renderGlance(scoreboard) {
  const schools = scoreboard.filter((s) => s.teams.length);
  if (!schools.length) return "";
  return `<section class="glance" aria-labelledby="glance-title">
    <h2 id="glance-title" class="section-title">Team by Team</h2>
    <div class="glance-schools">
      ${schools.map(glanceTable).join("\n      ")}
    </div>
  </section>`;
}

const ICONS = { x: ["icon-x", "X"], facebook: ["icon-fb", "Facebook"] };

function renderFollow() {
  const items = ACCOUNTS.map((a) => {
    const [icon, platform] = ICONS[a.platform];
    return `<li><a href="${escapeHtml(a.url)}" rel="noopener"><svg class="icon" aria-label="${platform}"><use href="#${icon}"/></svg>${escapeHtml(a.label)}</a></li>`;
  });
  return `<section class="follow" aria-labelledby="follow-title">
    <h2 id="follow-title" class="follow-title">Follow the Wildcats</h2>
    <ul class="social">${items.join("")}</ul>
  </section>`;
}

// ---------- story pages ----------

// Story pages share the front page's font link, stylesheet link (with its cache-busting version), and footer.
function pageShell(index) {
  const part = (re, what) => {
    const found = index.match(re)?.[0];
    if (!found) throw new Error(`index.html has no ${what} to share with the story pages`);
    return found;
  };
  return {
    fonts: part(/<link\s+href="https:\/\/fonts\.googleapis\.com\/[^"]+"\s+rel="stylesheet">/, "font stylesheet link"),
    stylesheet: part(/<link rel="stylesheet" href="[^"]+">/, "stylesheet link").replace('href="', 'href="../'),
    footer: part(/<footer class="site-footer">[\s\S]*?<\/footer>/, "footer"),
  };
}

// A written story's page: headline, the photo shown whole (or the photo group, each photo opening at full
// size), the dek and body, the rest of the photos, and its source. `sizes` holds the pixel size of each
// extra photo, so the page does not jump as they load.
function storyHero(s) {
  if (Array.isArray(s.image)) {
    const { tiles, ratio } = groupLayout(s.imageSizes ?? [], STORY_GROUP_RATIO, true);
    const photos = s.image.map(
      (p, i) => `<a href="../${escapeHtml(p)}" style="${tiles[i]}"><img src="../${escapeHtml(p)}" alt="Photo ${i + 1} of ${s.image.length}" decoding="async"></a>`,
    );
    return `<div class="story-group" style="aspect-ratio: ${ratio}">
        ${photos.join("\n        ")}
      </div>`;
  }
  const size = s.imageWidth && s.imageHeight ? ` width="${s.imageWidth}" height="${s.imageHeight}"` : "";
  return s.image ? `<img class="story-photo" src="../${escapeHtml(s.image)}"${size} alt="">` : "";
}

function renderStoryPage(s, { fonts, stylesheet, footer }, sizes) {
  const url = `${SITE_URL}${storyPage(s)}`;
  const paragraphs = [s.dek, ...(s.body ?? [])].filter(Boolean).map((p) => `<p>${escapeHtml(p)}</p>`);
  const photos = (s.photos ?? []).map((p) => {
    const z = sizes.get(p);
    return `<img class="story-photo" src="../${escapeHtml(p)}"${z ? ` width="${z.width}" height="${z.height}"` : ""} alt="" loading="lazy" decoding="async">`;
  });
  return `<!DOCTYPE html>
<!-- Generated by scripts/build-stories.mjs from data/written-stories.json; do not edit by hand. -->
<html lang="en">

<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(s.title)} - ${SITE_NAME}</title>
  <meta name="description" content="${escapeHtml(s.dek ?? "")}">
  <link rel="canonical" href="${url}">
  <meta property="og:title" content="${escapeHtml(s.title)}">
  <meta property="og:description" content="${escapeHtml(s.dek ?? "")}">
  <meta property="og:url" content="${url}">
  <meta property="og:type" content="article">${firstPhoto(s) ? `\n  <meta property="og:image" content="${escapeHtml(new URL(firstPhoto(s), SITE_URL).href)}">` : ""}
  <meta name="theme-color" content="#00348F">
  <link rel="icon" href="../assets/favicon.svg" type="image/svg+xml">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  ${fonts}
  ${stylesheet}
</head>

<body>
  <header class="masthead masthead-slim">
    <div class="masthead-inner">
      <p class="eyebrow">Wright City R-II</p>
      <a class="wordmark" href="../">Wildcats <span>Athletics</span></a>
    </div>
  </header>
  <main class="story-page">
    <article>
      ${kicker(s)}
      <h1 class="headline story-title">${escapeHtml(s.title)}</h1>
      <p class="byline"><span class="source">${escapeHtml(s.source)}</span> &middot; <time datetime="${s.published}">${fullDate(s.published)}</time></p>
      ${storyHero(s)}
      <div class="story-body">
        ${paragraphs.join("\n        ")}
      </div>${photos.length ? `\n      <div class="story-photos">\n        ${photos.join("\n        ")}\n      </div>` : ""}
      ${s.url ? `<p class="story-source">Source: <a href="${escapeHtml(s.url)}" rel="noopener">${escapeHtml(s.source)}</a></p>` : ""}
    </article>
    <p class="story-back"><a href="../">More Wildcats news, scores, and schedules</a></p>
  </main>

  ${footer}
</body>

</html>
`;
}

// Every story in data/written-stories.json keeps its page, even after it ages off the front page. A page
// whose story was taken out of the file is deleted.
async function writeStoryPages(written, shell) {
  const sizes = new Map();
  for (const p of written.flatMap((s) => s.photos ?? [])) sizes.set(p, await imageSize(p));
  const pages = new Map(written.map((s) => [storyPage(s).replace("stories/", ""), renderStoryPage(s, shell, sizes)]));
  await mkdir(STORY_DIR, { recursive: true });
  for (const name of await readdir(STORY_DIR)) {
    if (name.endsWith(".html") && !pages.has(name)) await rm(new URL(name, STORY_DIR));
  }
  for (const [name, html] of pages) await writeIfChanged(new URL(name, STORY_DIR), html);
}

function renderLinks(id, title, links) {
  const items = links.map(
    (l) =>
      `<li><a href="${escapeHtml(l.url)}" rel="noopener">${escapeHtml(l.label)}${l.detail ? `<small>${escapeHtml(l.detail)}</small>` : ""}</a></li>`,
  );
  return `<section class="links" aria-labelledby="${id}">
    <h2 id="${id}" class="section-title">${escapeHtml(title)}</h2>
    <ul>${items.join("")}</ul>
  </section>`;
}

// ---------- llms.txt (https://llmstxt.org), llms-full.txt, sitemap.xml ----------

const fullDate = (iso) => fmtDate(iso, { month: "short", day: "numeric", year: "numeric" });
const mdText = (s) => s.replace(/([[\]])/g, "\\$1");
const mdLinks = (items) => items.map((i) => `- [${mdText(i.label)}](${i.url}): ${i.about}`);

function llmsIntro(updated) {
  return [
    `# ${SITE_NAME}`,
    "",
    `> ${SITE_SUMMARY}`,
    "",
    `A community-run news page, not the official district site. Updated ${fullDate(updated)}. Every two hours it collects Wright City sports stories from the Warren County Record and Google News, and game results and upcoming games for every high school and middle school team from MSHSAA. Headlines from news outlets link to the original publisher, who owns the story and its photos. Stories with a link on this site (${SITE_URL}stories/) are written here, from team, school, and booster posts and from photos and notes sent to the site; each names its source. Official schedules and announcements: ${DISTRICT_ATHLETICS}`,
  ];
}

function llmsDirectory() {
  return [
    "## Team accounts", "", ...mdLinks(ACCOUNTS), "",
    "## Schedules & info", "", ...mdLinks(INFO_LINKS), "",
    "## Youth & community", "", ...mdLinks(COMMUNITY_LINKS), "",
  ];
}

function renderLlms({ stories, updated }) {
  const latest = stories
    .slice(0, 10)
    .map((s) => `- [${mdText(s.title)}](${storyUrl(s)}): ${[s.sport, s.source, fullDate(s.published)].filter(Boolean).join(", ")}`);
  return [
    ...llmsIntro(updated),
    "",
    "## Site",
    "",
    `- [Front page](${SITE_URL}): latest stories, scores, team accounts, and schedule links`,
    `- [Full content](${SITE_URL}llms-full.txt): every current story with its summary (the full text for stories written here), plus recent scores`,
    "",
    "## Latest stories",
    "",
    ...latest,
    "",
    ...llmsDirectory(),
  ].join("\n");
}

function renderLlmsFull({ stories, scoreboard, updated }) {
  const day = (d) => fullDate(`${d}T12:00:00Z`);
  const upcomingLine = (g) => {
    const when = g.end ? `${day(g.date)} to ${day(g.end)}` : [day(g.date), g.time].filter(Boolean).join(" ");
    const what = g.tournament ? `${g.opponent} (tournament)` : `Wright City ${versus(g)}`;
    return `- ${when}, ${g.team}: ${what}. ${g.url}`;
  };
  const scoreLine = (g) =>
    `- ${day(g.date)}, ${g.team}: Wright City ${g.wc}, ${g.opponent} ${g.opp} (${g.result}, ${g.site}). ${g.url}`;
  const bySchool = (list, line, none) =>
    scoreboard.flatMap((s) => [`### ${s.name}`, "", ...(s[list].length ? s[list].map(line) : [none]), ""]);
  const storyBlocks = stories.flatMap((s) => [
    `### ${s.title}`,
    "",
    ...(s.sport ? [`- Sport: ${s.sport}`] : []),
    `- Published: ${fullDate(s.published)} by ${s.source}`,
    `- Link: ${storyUrl(s)}`,
    ...(s.url && !COLLECTED.test(s.id) ? [`- Based on: ${s.url}`] : []),
    ...[s.dek, ...(s.body ?? [])].filter(Boolean).flatMap((p) => ["", p]),
    "",
  ]);
  return [
    ...llmsIntro(updated),
    "",
    `## Upcoming games (next ${UPCOMING_DAYS} days)`,
    "",
    ...bySchool("upcoming", upcomingLine, `- No games scheduled in the next ${UPCOMING_DAYS} days.`),
    "## Recent scores",
    "",
    ...bySchool("scores", scoreLine, `- No MSHSAA results in the last ${MAX_SCORE_AGE_DAYS} days.`),
    "",
    `## Stories (${stories.length}, newest first)`,
    "",
    ...storyBlocks,
    ...llmsDirectory(),
  ].join("\n");
}

// The front page, then every story page (no lastmod: a story page changes only when its story is edited).
function renderSitemap({ updated, written }) {
  const pages = written.map((s) => `  <url>\n    <loc>${SITE_URL}${storyPage(s)}</loc>\n  </url>\n`).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${SITE_URL}</loc>
    <lastmod>${updated.replace(/\.\d+Z$/, "Z")}</lastmod>
  </url>
${pages}</urlset>
`;
}

// ---------- main ----------

// Sources fail now and then: the Record's bot protection refuses GitHub's servers (403/429) for a few
// hours, a site has an outage, or a page gets redesigned. Each failure is a warning; the source is retried
// next run and the other sources still publish. Only a source that has been failing for a day fails the
// run, which makes GitHub email the repo owner, and at most once a day while it stays broken.
const ALERT_AFTER_MS = 24 * 3600e3;
const failures = new Map(); // source -> first error message this run

// Returns whether the source refused or was unreachable, so its remaining requests should wait a run.
function report(source, err, detail) {
  console.log(`::warning::${detail ? `${source} ${detail}` : source}: ${err.message}`);
  if (!failures.has(source)) failures.set(source, err.message);
  const status = err instanceof HttpError ? err.status : 0;
  return status === 403 || status === 429 || status >= 500 || err.message === "fetch failed" || err instanceof UnreachableError;
}

async function settle(source, promise, fallback) {
  try {
    return await promise;
  } catch (err) {
    report(source, err);
    return fallback;
  }
}

// Persisted as data/stories.json "health": { [source]: { failingSince, alertedAt? } } for each source
// failing as of this run; a source that succeeds (or is not fetched) drops out.
function trackHealth(previous = {}, now = Date.now()) {
  const age = (iso) => now - Date.parse(iso);
  const health = {};
  for (const [source, message] of failures) {
    const failingSince = previous[source]?.failingSince ?? new Date(now).toISOString();
    let alertedAt = previous[source]?.alertedAt;
    if (age(failingSince) >= ALERT_AFTER_MS && (!alertedAt || age(alertedAt) >= ALERT_AFTER_MS)) {
      console.log(`::error::${source} has been failing since ${failingSince}; latest error: ${message}`);
      process.exitCode = 1;
      alertedAt = new Date(now).toISOString();
    }
    health[source] = alertedAt ? { failingSince, alertedAt } : { failingSince };
  }
  return health;
}

function replaceBlock(html, name, block) {
  const start = html.indexOf(`<!-- ${name}:start`);
  const endMarker = `<!-- ${name}:end -->`;
  const end = html.indexOf(endMarker);
  if (start === -1 || end === -1) throw new Error(`index.html is missing the <!-- ${name}:start/end --> markers`);
  return html.slice(0, start) + block + html.slice(end + endMarker.length);
}

async function writeIfChanged(file, content) {
  const current = await readFile(file, "utf8").catch(() => null);
  if (current !== content) await writeFile(file, content);
}

async function addImageSizes(stories) {
  // Measure each photo once. A null size (unreadable format) is final; a fetch error retries next run.
  const pending = stories.filter((s) => s.image && s.imageWidth === undefined && s.imageSizes === undefined);
  await mapLimit(pending, IMAGE_CONCURRENCY, async (s) => {
    try {
      if (Array.isArray(s.image)) {
        s.imageSizes = await Promise.all(s.image.map(imageSize)); // a photo group: written, so local files
        return;
      }
      const size = await imageSize(s.image);
      s.imageWidth = size?.width ?? null;
      s.imageHeight = size?.height ?? null;
    } catch (err) {
      console.warn(`image size: ${err.message}`);
    }
  });
}

async function main() {
  const written = await readWrittenStories(); // first: a mistake there stops the build before any fetching
  const cache = JSON.parse(await readFile(DATA_FILE, "utf8").catch(() => '{"stories":[],"mshsaa":{},"skipped":[]}'));
  // Snapshot before merging: merged stories are the cached objects, and measuring photos mutates them.
  const before = JSON.stringify([cache.stories, cache.mshsaa]);

  const [wcr, gn, mshsaa] = await Promise.all([
    settle("wcr", collectWcr(cache), { stories: [], skipped: [] }),
    settle("google news", collectGoogleNews(), []),
    settle("mshsaa", collectMshsaa(cache.mshsaa), cache.mshsaa),
  ]);

  const next = {
    stories: mergeStories(cache.stories, [...wcr.stories, ...gn], written),
    mshsaa,
    skipped: [...new Set([...cache.skipped, ...wcr.skipped])].slice(-MAX_SKIPPED_IDS),
  };
  await addImageSizes(next.stories);
  await addImageSizes(written); // story pages also show the stories no longer on the front page

  const health = trackHealth(cache.health);
  const changed = JSON.stringify([next.stories, next.mshsaa]) !== before;
  const updated = changed || !cache.updated ? new Date().toISOString() : cache.updated;
  const bookkeepingChanged =
    JSON.stringify(next.skipped) !== JSON.stringify(cache.skipped) ||
    JSON.stringify(health) !== JSON.stringify(cache.health ?? {});
  if (changed || bookkeepingChanged) {
    await writeFile(DATA_FILE, `${JSON.stringify({ updated, ...next, health }, null, 2)}\n`);
  }

  // Always regenerate so layout changes ship without waiting for a new story; files are written only on a diff.
  const site = { ...next, written, scoreboard: scoreboardFor(next.mshsaa), updated };
  let index = await readFile(INDEX_FILE, "utf8");
  index = replaceBlock(index, "scoreboard", renderScoreboard(site));
  index = replaceBlock(index, "content", renderContent(site));
  await writeIfChanged(INDEX_FILE, index);
  await writeStoryPages(written, pageShell(index));
  await writeIfChanged(LLMS_FILE, renderLlms(site));
  await writeIfChanged(LLMS_FULL_FILE, renderLlmsFull(site));
  await writeIfChanged(SITEMAP_FILE, renderSitemap(site));

  console.log(
    changed
      ? `Stories: ${next.stories.length} (+${wcr.stories.length} WCR, ${gn.length} other); scoreboard: ${site.scoreboard.map((s) => `${s.name} ${s.upcoming.length} upcoming, ${s.scores.length} finals`).join("; ")}`
      : "No new stories or scores.",
  );
}

await main();
