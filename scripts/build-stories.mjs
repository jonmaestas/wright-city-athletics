#!/usr/bin/env node
// Collects Wright City R-II athletics stories and game results into data/stories.json, then generates the
// site from them: the scoreboard and page body of index.html (between the <!-- scoreboard:start/end --> and
// <!-- content:start/end --> markers), llms.txt, llms-full.txt, and sitemap.xml. Sources: Warren County
// Record sports section (rich: photo + summary), Google News RSS (other outlets), MSHSAA schedules (scores
// for every high school and junior high team). No dependencies; Node 20+.

import { readFile, writeFile } from "node:fs/promises";

const ROOT = new URL("..", import.meta.url);
const DATA_FILE = new URL("data/stories.json", ROOT);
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
// Scoreboard: the newest results from the last 30 days; with fewer than TICKER_MIN it sits still.
const MAX_SCORES = 24;
const MAX_SCORE_AGE_DAYS = 30;
const TICKER_MIN = 6;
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

// MSHSAA lists every Wright City result: varsity, JV, and freshman, plus the junior high (7th/8th grade)
// teams, which play under the high school's listing. `alg` is MSHSAA's activity id; only sports scored
// as games are listed (no meets). In-season activities (a game within two weeks either way) are fetched
// every run, the rest once a day in the run that starts 06:00-07:59 UTC (overnight in Missouri).
const MSHSAA = "https://www.mshsaa.org";
const MSHSAA_SCHOOL = 506; // Wright City High School
const MSHSAA_UA = "WrightCityAthleticsBot/1.0 (+https://wrightcityathletics.org)";
const MSHSAA_DELAY_MS = 3000; // robots.txt Crawl-delay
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
// Level names as MSHSAA shows them; any other level (Freshman, 8th Grade, ...) is used as is.
const LEVEL_PREFIX = { Varsity: "", "Junior Varsity": "JV", "Junior High": "Middle School" };

const WRIGHT_CITY = /wright city/i;
// Wright City, Oklahoma and Liberty Christian Academy (a private school in Wright City) share the name;
// matchup, schedule, and roster pages (MaxPreps, SI) are listings, not stories.
const NOT_OURS = /oklahoma|\bOK\b|battiest|ossaa|liberty christian/i;
const NOT_A_STORY = /\s(@|vs\.?)\s|^box:|^(schedule|roster|stats|standings)\b/i;
// Google News matches any article mentioning Wright City; keep only headlines about a game, team, or sport.
const SPORTY =
  /\b(wins?|loss|lose[sd]?|defeats?|beats?|tops?|routs?|rall(y|ies)|scores?|victory|playoffs?|district|conference|title|season|coach(es)?|wildcats|turnovers|signs|commits)\b/i;

// Applied to fresh items and re-applied to cached ones, so tightening a rule purges old misses.
function isGoogleStory(title) {
  return (
    WRIGHT_CITY.test(title) &&
    !NOT_OURS.test(title) &&
    !NOT_A_STORY.test(title) &&
    (detectSport(title) !== null || SPORTY.test(title))
  );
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

async function get(url, userAgent = UA) {
  const res = await fetch(url, { headers: { "user-agent": userAgent, accept: "*/*" }, redirect: "follow" });
  if (!res.ok) throw new HttpError(res.status, url);
  return res.text();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Calendar dates (YYYY-MM-DD) in Missouri time.
const isoDate = (date) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(date);
const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 864e5).toISOString().slice(0, 10);

// Reads pixel dimensions from the first 128 KB of a JPEG or PNG; null for other formats.
async function imageSize(url) {
  const res = await fetch(url, { headers: { "user-agent": UA, range: "bytes=0-131071" } });
  if (!res.ok) throw new HttpError(res.status, url);
  const b = new Uint8Array(await res.arrayBuffer());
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
      if (!WRIGHT_CITY.test(`${title} ${dek}`) || NOT_OURS.test(title)) return { skip: id };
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

// One activity's season: its results (Wright City's score first) and its first and last game dates.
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
  const rows = [...html.matchAll(/<tr id="[^"]*_trItem" data-level="(\d+)" class="([^"]*)">(.*?)<\/tr>/g)];
  if (rows.length !== (html.match(/_trItem"/g) ?? []).length) throw new Error(`MSHSAA ${alg}: unreadable schedule rows`);

  const dates = [];
  const games = [];
  for (const [, level, cls, row] of rows) {
    const cell = (name) => cellText(row.match(new RegExp(`_td${name}"[^>]*>(.*?)</td>`))?.[1]);
    const monthDay = cellText(row.match(/class="gamedate[^"]*">(.*?)<\/td>/)?.[1]).match(/(\d{1,2})\/(\d{1,2})/);
    if (!monthDay) continue; // date not set yet
    // The season selector names the fall year; January through June games fall in the next year.
    const [, month, day] = monthDay;
    const date = `${Number(month) >= 7 ? season : season + 1}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
    dates.push(date);

    const result = cell("Outcome").match(/^[WLT]\b/)?.[0];
    const score = cell("ScoreTime").match(/^(\d+) - (\d+)$/);
    if (!result || !score) continue; // not played yet, or a tournament heading
    const [wc, opp] = [Number(score[1]), Number(score[2])];
    if (result !== (wc > opp ? "W" : wc < opp ? "L" : "T"))
      throw new Error(`MSHSAA ${alg}: ${result} ${wc}-${opp} on ${date} does not list Wright City's score first`);
    const levelName = levels.get(level);
    if (!levelName) throw new Error(`MSHSAA ${alg}: unknown level ${level}`);
    // "at Hermann (3-0)", "⤷ Clinton (5-20)", "Winfield with Immaculate (Old Monroe)" -> the opponent's name.
    const opponent = cell("Opponent")
      .replace(/^⤷\s*/, "")
      .replace(/^at\s+/, "")
      .replace(/\s*\([\d-]+\)$/, "")
      .replace(/\s+with\s+.*$/, "");
    games.push({
      id: `mshsaa:${alg}:${level}:${date}:${opponent}`,
      team: [LEVEL_PREFIX[levelName] ?? levelName, team].filter(Boolean).join(" "),
      school,
      date,
      opponent,
      site: /\btournamentGame\b/.test(cls) ? "neutral" : /\baway\b/.test(cls) ? "away" : /\bhome\b/.test(cls) ? "home" : "neutral",
      wc,
      opp,
      result,
      url: mshsaaUrl(alg),
    });
  }
  dates.sort();
  return { first: dates[0] ?? null, last: dates.at(-1) ?? null, games: games.sort((a, b) => b.date.localeCompare(a.date)) };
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
      next[activity.alg] = parseMshsaaSchedule(await get(mshsaaUrl(activity.alg), MSHSAA_UA), activity);
    } catch (err) {
      if (report(`mshsaa ${activity.alg}`, err)) break; // rate limit or outage: the rest wait for the next run
    }
  }
  return next;
}

// ---------- merge ----------

function mergeStories(existing, incoming) {
  const cutoff = Date.now() - MAX_STORY_AGE_DAYS * 864e5;
  const byKey = new Map();
  // Rich sources win on duplicate headlines: WCR first, then whatever else.
  for (const s of [...existing, ...incoming].sort((a, b) => Number(!!b.image) - Number(!!a.image))) {
    const key = titleKey(s.title);
    if (!byKey.has(key)) byKey.set(key, s);
  }
  return [...byKey.values()]
    .filter((s) => Date.parse(s.published) >= cutoff && (!s.id.startsWith("gn:") || isGoogleStory(s.title)))
    .sort((a, b) => Date.parse(b.published) - Date.parse(a.published))
    .slice(0, MAX_STORIES);
}

function recentScores(mshsaa) {
  const cutoff = addDays(isoDate(new Date()), -MAX_SCORE_AGE_DAYS);
  return Object.values(mshsaa)
    .flatMap((season) => season.games)
    .filter((g) => g.date >= cutoff)
    .sort(
      (a, b) =>
        b.date.localeCompare(a.date) ||
        a.school.localeCompare(b.school) ||
        a.team.localeCompare(b.team) ||
        a.opponent.localeCompare(b.opponent),
    )
    .slice(0, MAX_SCORES);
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

function img(s, cls) {
  if (!s.image) return "";
  // Close to the frame: fill it, trimming a little (biased to the top, where faces are).
  // Otherwise (portraits, panoramas, unknown size): show the whole photo over a blurred copy of itself.
  const ratio = s.imageWidth && s.imageHeight ? s.imageWidth / s.imageHeight : null;
  const fill = ratio !== null && Math.abs(ratio / FRAME_RATIO - 1) <= FILL_TOLERANCE;
  const size = ratio ? ` width="${s.imageWidth}" height="${s.imageHeight}"` : "";
  const backdrop = fill
    ? ""
    : ` style="--photo: url(&quot;${escapeHtml(s.image.replace(/["\\\n]/g, encodeURIComponent))}&quot;)"`;
  return `<a class="photo ${fill ? "photo-fill" : "photo-fit"} ${cls}" href="${escapeHtml(s.url)}" rel="noopener" tabindex="-1" aria-hidden="true"${backdrop}><img src="${escapeHtml(s.image)}"${size} alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer"></a>`;
}

const headline = (s, tag) =>
  `<${tag} class="headline"><a href="${escapeHtml(s.url)}" rel="noopener">${escapeHtml(s.title)}</a></${tag}>`;

function renderContent({ stories, updated }) {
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
  ${more.length ? `<section class="more" aria-labelledby="more-title"><h2 id="more-title" class="section-title">More Headlines</h2><ul>${moreHtml}</ul></section>` : ""}
  ${renderFollow()}
  ${renderLinks("links-title", "Schedules & Info", INFO_LINKS)}
  ${renderLinks("community-title", "Youth & Community", COMMUNITY_LINKS)}
  <!-- content:end -->`;
}

function scoreCard(g, duplicate) {
  const prefix = { home: "vs ", away: "@ ", neutral: "" }[g.site];
  return `<li class="score-card"><a href="${escapeHtml(g.url)}" rel="noopener"${duplicate ? ' tabindex="-1"' : ""}>
        <span class="score-team">${escapeHtml(g.team)}</span>
        <span class="score-line${g.result === "W" ? " winner" : ""}"><span class="score-name">Wright City</span><span class="score-num">${g.wc}</span></span>
        <span class="score-line${g.result === "L" ? " winner" : ""}"><span class="score-name">${prefix}${escapeHtml(g.opponent)}</span><span class="score-num">${g.opp}</span></span>
        <span class="score-meta"><span class="score-result result-${g.result.toLowerCase()}">${g.result}</span> Final &middot; <time datetime="${g.date}">${shortDay(g.date)}</time></span>
      </a></li>`;
}

// A ticker: the cards run twice in a row and the rail slides by one copy per loop. Few cards sit still.
function renderScoreboard(scores) {
  const open = "<!-- scoreboard:start (generated by scripts/build-stories.mjs; do not edit by hand) -->";
  const close = "<!-- scoreboard:end -->";
  if (!scores.length) return `${open}\n  ${close}`;
  const moving = scores.length >= TICKER_MIN;
  const cards = (duplicate) => scores.map((g) => scoreCard(g, duplicate)).join("");
  return `${open}
  <section class="scoreboard${moving ? "" : " is-static"}" aria-labelledby="scoreboard-title">
    <h2 id="scoreboard-title" class="scoreboard-title">Scores <a href="${MSHSAA}/MySchool/?s=${MSHSAA_SCHOOL}" rel="noopener">via MSHSAA</a></h2>
    <div class="ticker">
      <div class="ticker-rail" style="--ticker-duration: ${scores.length * 5}s">
        <ul class="ticker-track">${cards(false)}</ul>${moving ? `\n        <ul class="ticker-track" aria-hidden="true">${cards(true)}</ul>` : ""}
      </div>
    </div>${moving ? `\n    <button class="ticker-toggle" type="button">Pause</button>` : ""}
  </section>
  ${close}`;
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
    `A community-run news page, not the official district site. Updated ${fullDate(updated)}. Every two hours it collects Wright City sports stories from the Warren County Record and Google News, and game results for every high school and middle school team from MSHSAA. Each headline links to the original publisher, who owns the story and its photos. Official schedules and announcements: ${DISTRICT_ATHLETICS}`,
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
    .map((s) => `- [${mdText(s.title)}](${s.url}): ${[s.sport, s.source, fullDate(s.published)].filter(Boolean).join(", ")}`);
  return [
    ...llmsIntro(updated),
    "",
    "## Site",
    "",
    `- [Front page](${SITE_URL}): latest stories, scores, team accounts, and schedule links`,
    `- [Full content](${SITE_URL}llms-full.txt): every current story with its summary, plus recent scores`,
    "",
    "## Latest stories",
    "",
    ...latest,
    "",
    ...llmsDirectory(),
  ].join("\n");
}

function renderLlmsFull({ stories, scores, updated }) {
  const scoreLines = scores.length
    ? scores.map(
        (g) =>
          `- ${fullDate(`${g.date}T12:00:00Z`)}, ${g.team}: Wright City ${g.wc}, ${g.opponent} ${g.opp} (${g.result}, ${g.site}). ${g.url}`,
      )
    : ["- No MSHSAA results in the last 30 days."];
  const storyBlocks = stories.flatMap((s) => [
    `### ${s.title}`,
    "",
    ...(s.sport ? [`- Sport: ${s.sport}`] : []),
    `- Published: ${fullDate(s.published)} by ${s.source}`,
    `- Link: ${s.url}`,
    ...(s.dek ? ["", s.dek] : []),
    "",
  ]);
  return [
    ...llmsIntro(updated),
    "",
    "## Recent scores",
    "",
    ...scoreLines,
    "",
    `## Stories (${stories.length}, newest first)`,
    "",
    ...storyBlocks,
    ...llmsDirectory(),
  ].join("\n");
}

function renderSitemap({ updated }) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url>
    <loc>${SITE_URL}</loc>
    <lastmod>${updated.replace(/\.\d+Z$/, "Z")}</lastmod>
  </url>
</urlset>
`;
}

// ---------- main ----------

// Rate limits, server errors, and network blips are expected and retried next run. Anything else
// (a parse failure, a moved or redesigned page) fails the run so GitHub emails the repo owner;
// whatever the other sources returned is still published. Returns whether the error is transient.
function report(label, err) {
  const transient =
    (err instanceof HttpError && (err.status === 429 || err.status >= 500)) || err.message === "fetch failed";
  console.log(`::${transient ? "warning" : "error"}::${label}: ${err.message}`);
  if (!transient) process.exitCode = 1;
  return transient;
}

async function settle(label, promise, fallback) {
  try {
    return await promise;
  } catch (err) {
    report(label, err);
    return fallback;
  }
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
  const pending = stories.filter((s) => s.image && s.imageWidth === undefined);
  await mapLimit(pending, IMAGE_CONCURRENCY, async (s) => {
    try {
      const size = await imageSize(s.image);
      s.imageWidth = size?.width ?? null;
      s.imageHeight = size?.height ?? null;
    } catch (err) {
      console.warn(`image size: ${err.message}`);
    }
  });
}

async function main() {
  const cache = JSON.parse(await readFile(DATA_FILE, "utf8").catch(() => '{"stories":[],"mshsaa":{},"skipped":[]}'));
  // Data files from before the MSHSAA scoreboard have no `mshsaa` section yet.
  const mshsaaCache = cache.mshsaa ?? {};
  // Snapshot before merging: merged stories are the cached objects, and measuring photos mutates them.
  const before = JSON.stringify([cache.stories, mshsaaCache]);

  const [wcr, gn, mshsaa] = await Promise.all([
    settle("wcr", collectWcr(cache), { stories: [], skipped: [] }),
    settle("google news", collectGoogleNews(), []),
    settle("mshsaa", collectMshsaa(mshsaaCache), mshsaaCache),
  ]);

  const next = {
    stories: mergeStories(cache.stories, [...wcr.stories, ...gn]),
    mshsaa,
    skipped: [...new Set([...cache.skipped, ...wcr.skipped])].slice(-MAX_SKIPPED_IDS),
  };
  await addImageSizes(next.stories);

  const changed = JSON.stringify([next.stories, next.mshsaa]) !== before;
  const updated = changed || !cache.updated ? new Date().toISOString() : cache.updated;
  if (changed || JSON.stringify(next.skipped) !== JSON.stringify(cache.skipped) || !cache.mshsaa) {
    await writeFile(DATA_FILE, `${JSON.stringify({ updated, ...next }, null, 2)}\n`);
  }

  // Always regenerate so layout changes ship without waiting for a new story; files are written only on a diff.
  const site = { ...next, scores: recentScores(next.mshsaa), updated };
  let index = await readFile(INDEX_FILE, "utf8");
  index = replaceBlock(index, "scoreboard", renderScoreboard(site.scores));
  index = replaceBlock(index, "content", renderContent(site));
  await writeIfChanged(INDEX_FILE, index);
  await writeIfChanged(LLMS_FILE, renderLlms(site));
  await writeIfChanged(LLMS_FULL_FILE, renderLlmsFull(site));
  await writeIfChanged(SITEMAP_FILE, renderSitemap(site));

  console.log(
    changed
      ? `Stories: ${next.stories.length} (+${wcr.stories.length} WCR, ${gn.length} other); scores shown: ${site.scores.length}`
      : "No new stories or scores.",
  );
}

await main();
