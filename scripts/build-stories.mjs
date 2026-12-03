#!/usr/bin/env node
// Collects Wright City R-II athletics stories and scores, caches them in data/stories.json,
// and renders the front page into index.html between the <!-- front:start/end --> markers.
// Sources: Warren County Record sports section (rich: photo + summary), Google News RSS
// (other outlets), St. Louis Post-Dispatch RSS (box scores). No dependencies; Node 20+.

import { readFile, writeFile } from "node:fs/promises";

const ROOT = new URL("..", import.meta.url);
const DATA_FILE = new URL("data/stories.json", ROOT);
const INDEX_FILE = new URL("index.html", ROOT);

// stltoday rate-limits (429) non-browser user agents.
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
const TZ = "America/Chicago";
const MAX_STORIES = 60;
const MAX_STORY_AGE_DAYS = 365;
const MAX_SCORES = 12;
const MAX_SCORE_AGE_DAYS = 30;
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
const STLTODAY = "https://www.stltoday.com/search/?f=rss&q=%22Wright+City%22&s=start_time&sd=desc&l=50";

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

async function get(url) {
  const res = await fetch(url, { headers: { "user-agent": UA, accept: "*/*" }, redirect: "follow" });
  if (!res.ok) throw new HttpError(res.status, url);
  return res.text();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  for (const listing of WCR_LISTINGS) {
    const html = await get(listing);
    for (const [, path, id] of html.matchAll(/href=["'](\/stories\/[a-z0-9-]+,(\d+))/g)) {
      if (!known.has(`wcr:${id}`)) ids.set(`wcr:${id}`, `${WCR}${path}`);
    }
  }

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

async function collectScores() {
  const items = rssItems(await get(STLTODAY));
  return items.flatMap(({ title, link, pubDate }) => {
    if (!/^box:/i.test(title) || !WRIGHT_CITY.test(title)) return [];
    const path = link.match(/\/sports\/high-school\/([a-z-]+)\//)?.[1] ?? "";
    return [
      {
        id: link,
        line: title.replace(/^box:\s*/i, ""),
        url: link,
        sport: detectSport(path.replace(/-/g, " ")) ?? "Score",
        published: new Date(pubDate).toISOString(),
      },
    ];
  });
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

function mergeScores(existing, incoming) {
  const cutoff = Date.now() - MAX_SCORE_AGE_DAYS * 864e5;
  const byId = new Map([...existing, ...incoming].map((s) => [s.id, s]));
  return [...byId.values()]
    .filter((s) => Date.parse(s.published) >= cutoff)
    .sort((a, b) => Date.parse(b.published) - Date.parse(a.published))
    .slice(0, MAX_SCORES);
}

// ---------- render ----------

const fmtDate = (iso, opts) => new Intl.DateTimeFormat("en-US", { timeZone: TZ, ...opts }).format(new Date(iso));
const shortDate = (iso) => fmtDate(iso, { month: "short", day: "numeric" });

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

function renderFront({ stories, scores, updated }) {
  // Lead: newest story with a photo; sidebar: next three of any kind; photo grid: next six with photos;
  // everything else, newest first, as a text headline list.
  const lead = stories.find((s) => s.image) ?? stories[0];
  const rest = stories.filter((s) => s !== lead);
  const side = rest.slice(0, 3);
  const grid = rest.slice(3).filter((s) => s.image).slice(0, 6);
  const more = rest.slice(3).filter((s) => !grid.includes(s)).slice(0, 15);

  const scoreStrip = scores.length
    ? `<section class="scores" aria-label="Latest scores">
      <h2 class="scores-label">Scores</h2>
      <ul>${scores
        .map(
          (s) =>
            `<li><a href="${escapeHtml(s.url)}" rel="noopener"><span class="score-sport">${escapeHtml(s.sport)}</span> ${escapeHtml(s.line)} <time datetime="${s.published}">${shortDate(s.published)}</time></a></li>`,
        )
        .join("")}</ul>
    </section>`
    : "";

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

  return `<!-- front:start (generated by scripts/build-stories.mjs; do not edit by hand) -->
  <div class="dateline">
    <span>Wright City R-II Athletics</span>
    <span>Updated <time datetime="${updated}">${fmtDate(updated, { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit" })}</time></span>
  </div>
  ${scoreStrip}
  <section class="front" aria-label="Top stories">
    ${leadHtml}
    ${side.length ? `<aside class="side" aria-label="More top stories">${sideHtml}</aside>` : ""}
  </section>
  ${grid.length ? `<section class="grid" aria-label="Latest stories">${gridHtml}</section>` : ""}
  ${more.length ? `<section class="more" aria-labelledby="more-title"><h2 id="more-title" class="section-title">More Headlines</h2><ul>${moreHtml}</ul></section>` : ""}
  <!-- front:end -->`;
}

// ---------- main ----------

async function settle(label, promise, fallback) {
  try {
    return await promise;
  } catch (err) {
    console.warn(`${label} failed: ${err.message}`);
    return fallback;
  }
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
  const cache = JSON.parse(await readFile(DATA_FILE, "utf8").catch(() => '{"stories":[],"scores":[],"skipped":[]}'));
  // Snapshot before merging: merged stories are the cached objects, and measuring photos mutates them.
  const before = JSON.stringify([cache.stories, cache.scores]);

  const [wcr, gn, scores] = await Promise.all([
    settle("wcr", collectWcr(cache), { stories: [], skipped: [] }),
    settle("google news", collectGoogleNews(), []),
    settle("stltoday", collectScores(), []),
  ]);

  const next = {
    stories: mergeStories(cache.stories, [...wcr.stories, ...gn]),
    scores: mergeScores(cache.scores, scores),
    skipped: [...new Set([...cache.skipped, ...wcr.skipped])].slice(-MAX_SKIPPED_IDS),
  };
  await addImageSizes(next.stories);

  const changed = JSON.stringify([next.stories, next.scores]) !== before;
  const updated = changed || !cache.updated ? new Date().toISOString() : cache.updated;
  if (changed || JSON.stringify(next.skipped) !== JSON.stringify(cache.skipped)) {
    await writeFile(DATA_FILE, `${JSON.stringify({ updated, ...next }, null, 2)}\n`);
  }

  // Always re-render so layout changes ship without waiting for a new story; write only on a diff.
  const index = await readFile(INDEX_FILE, "utf8");
  const start = index.indexOf("<!-- front:start");
  const endMarker = "<!-- front:end -->";
  const end = index.indexOf(endMarker);
  if (start === -1 || end === -1) throw new Error("index.html is missing the <!-- front:start/end --> markers");
  const rendered = index.slice(0, start) + renderFront({ ...next, updated }) + index.slice(end + endMarker.length);
  if (rendered !== index) await writeFile(INDEX_FILE, rendered);

  console.log(
    changed
      ? `Stories: ${next.stories.length} (+${wcr.stories.length} WCR, ${gn.length} other); scores: ${next.scores.length}`
      : "No new stories or scores.",
  );
}

await main();
