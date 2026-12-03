// Renders one card per account in accounts.json using each platform's official embed.
// Swapping to a different ingest method later only needs a new renderer per platform.

const EMBED_HEIGHT = 720;
const FB_HEADER_HEIGHT = 72; // Page Plugin with no tabs and small_header: name + follow button only
const FB_MIN_WIDTH = 180;
const FB_MAX_WIDTH = 500; // Facebook Page Plugin hard limits
const X_RENDER_TIMEOUT_MS = 12000;
const X_MIN_RENDERED_HEIGHT = 80;

const PLATFORM_LABEL = { x: "X", facebook: "Facebook" };

function showFallback(card, account, message) {
  const embed = card.querySelector(".embed");
  embed.replaceChildren();
  const box = document.createElement("div");
  box.className = "fallback";
  const text = document.createElement("p");
  text.textContent = message;
  const cta = document.createElement("a");
  cta.className = "fallback-cta";
  cta.href = account.url;
  cta.rel = "noopener";
  cta.target = "_blank";
  cta.textContent = `See latest posts on ${PLATFORM_LABEL[account.platform]}`;
  box.append(text, cta);
  embed.append(box);
  card.dataset.state = "fallback";
}

const renderers = {
  facebook(card, account) {
    const embed = card.querySelector(".embed");
    const timeline = account.timeline !== false;
    const width = Math.max(FB_MIN_WIDTH, Math.min(FB_MAX_WIDTH, Math.floor(embed.clientWidth)));
    const height = timeline ? EMBED_HEIGHT : FB_HEADER_HEIGHT;
    // adapt_container_width must stay off: with it on, the plugin lays out wider than the frame and clips.
    const params = new URLSearchParams({
      href: account.url,
      tabs: timeline ? "timeline" : "",
      width: String(width),
      height: String(height),
      small_header: "true",
      adapt_container_width: "false",
      hide_cover: "false",
      show_facepile: "false",
    });
    const frame = document.createElement("iframe");
    frame.src = `https://www.facebook.com/plugins/page.php?${params}`;
    frame.width = String(width);
    frame.height = String(height);
    frame.loading = "lazy";
    frame.title = `${account.name} on Facebook`;
    frame.allow = "encrypted-media; clipboard-write; web-share";
    frame.setAttribute("scrolling", "no");
    embed.append(frame);

    if (!timeline) {
      card.dataset.state = "header-only";
      const note = document.createElement("div");
      note.className = "fallback";
      note.innerHTML = "<p>Facebook doesn't allow this page's posts to be shown on other sites.</p>";
      const cta = document.createElement("a");
      cta.className = "fallback-cta";
      cta.href = account.url;
      cta.rel = "noopener";
      cta.target = "_blank";
      cta.textContent = "See latest posts on Facebook";
      note.append(cta);
      embed.append(note);
    }
  },

  x(card, account) {
    const link = document.createElement("a");
    link.className = "twitter-timeline";
    link.href = `https://twitter.com/${account.handle}`;
    link.dataset.height = String(EMBED_HEIGHT);
    link.dataset.dnt = "true";
    link.dataset.chrome = "noheader nofooter";
    link.textContent = `Loading posts by @${account.handle}…`;
    card.querySelector(".embed").append(link);

    // X serves timelines to signed-in visitors only and rate-limits the rest; blockers also stop widgets.js.
    // Whatever the cause, a timeline that has not drawn by the deadline gets a direct link instead.
    setTimeout(() => {
      const frame = card.querySelector(".embed iframe");
      if (!frame || frame.offsetHeight < X_MIN_RENDERED_HEIGHT) {
        showFallback(card, account, `X only shows @${account.handle}'s posts to people signed in to X.`);
      }
    }, X_RENDER_TIMEOUT_MS);
  },
};

function handleLabel(account) {
  return account.platform === "x" ? `@${account.handle}` : "Open page";
}

function buildCard(template, account) {
  const card = template.content.firstElementChild.cloneNode(true);
  card.dataset.group = account.group;
  card.dataset.platform = account.platform;

  const badge = card.querySelector(".badge");
  badge.textContent = PLATFORM_LABEL[account.platform];
  badge.dataset.platform = account.platform;

  card.querySelector("h3").textContent = account.name;
  card.querySelector(".about").textContent = account.about;

  const open = card.querySelector(".open");
  open.href = account.url;
  open.textContent = handleLabel(account);
  open.setAttribute("aria-label", `${account.name} on ${PLATFORM_LABEL[account.platform]}`);

  return card;
}

function loadScript(src) {
  const script = document.createElement("script");
  script.src = src;
  script.async = true;
  script.charset = "utf-8";
  document.body.append(script);
}

function wireFilters(container) {
  const chips = document.querySelectorAll(".chip");
  for (const chip of chips) {
    chip.addEventListener("click", () => {
      const group = chip.dataset.group;
      for (const other of chips) other.setAttribute("aria-pressed", String(other === chip));
      for (const card of container.children) {
        card.hidden = group !== "all" && card.dataset.group !== group;
      }
    });
  }
}

async function main() {
  const container = document.getElementById("feeds");
  const template = document.getElementById("feed-card");

  let accounts;
  try {
    const res = await fetch("accounts.json", { cache: "no-cache" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    accounts = await res.json();
  } catch (err) {
    container.innerHTML = '<p class="notice">Feeds failed to load. Refresh to try again.</p>';
    console.error("accounts.json:", err);
    return;
  }

  // Cards must be in the DOM before rendering so embeds can size to their container.
  const cards = accounts.map((account) => {
    const card = buildCard(template, account);
    container.append(card);
    return [card, account];
  });
  for (const [card, account] of cards) renderers[account.platform](card, account);

  if (accounts.some((a) => a.platform === "x")) loadScript("https://platform.twitter.com/widgets.js");
  wireFilters(container);
}

main();
