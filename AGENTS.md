# Wright City Wildcats Athletics

Static site at https://wrightcityathletics.org (GitHub Pages). `scripts/build-stories.mjs` writes `data/stories.json`, the generated blocks of `index.html`, the story pages in `stories/`, `llms.txt`, `llms-full.txt`, and `sitemap.xml`. Do not edit generated files or blocks by hand. GitHub Actions (`.github/workflows/stories.yml`) runs the build every two hours, and on a push that changes `scripts/`, the workflow, `data/written-stories.json`, or `assets/stories/`.

## Writing stories

The site writes its own stories into `data/written-stories.json`. The user sends one of these in chat:

- a link to a post (Facebook, X, Instagram) or to a web page;
- a photo and a note to expand into a story;
- a note alone.

The build publishes each entry as written, with no filters. Each entry gets its own page, `stories/<page name>.html`. The page name is the `id` with ":" replaced by "-" (`fb:1560003436151084` → `stories/fb-1560003436151084.html`). The story's card on the front page opens that page.

### 1. Collect the material

Facebook post or reel:
- Share links (`facebook.com/share/p/…`, `/share/v/…`) redirect. Resolve them:
  `curl -sL -A "facebookexternalhit/1.1" -o post.html -w '%{url_effective}\n' '<link>'`
  The final URL holds the post id (`story_fbid=…&id=<page id>`) or the reel id (`/reel/<id>/`). In `post.html`, `og:url` is the canonical URL, `og:image` the main photo, and `og:title` the page name (reels: the post text).
- Read the full post in a browser tab. No login is needed: a login dialog covers the page, but the post is in the DOM. The first `[data-ad-preview="message"]` element holds the post text.
- The post time is the first `"creation_time":<unix seconds>` in the page HTML (reels: `"publish_time"`). Compare it with the relative time on the post (`11h`, `3d`).
- Albums show 5 tiles; `"all_subattachments":{"count":<n>` in the page HTML gives the real number of photos. Open `/photo/?fbid=<photo id>&set=pcb.<post id>` and click "Next photo" until the first photo comes back. A login dialog covers the viewer: click its "Close" button, or click "Next photo" from page JavaScript. The largest `img` on each photo page is the full-size photo. Save every photo in the album, not only the first.

X post: `curl -s https://api.fxtwitter.com/i/status/<status id>` returns JSON with `tweet.text`, `tweet.created_timestamp` (unix seconds), `tweet.author.screen_name`, and `tweet.media` (photos and videos).

Any other link (Instagram, a school or league page): read it in a browser tab. In the HTML, `og:title`, `og:description`, and `og:image` give the title, the summary, and the main photo. If the page needs a login, ask the user for a screenshot or the text.

Photo and note from the user: use the file path the user gives. If the photo is only in the chat, ask for the file. A note without a photo is fine; the story then has no photo.

Read all the text in every photo: names, schools, scores, times, jersey numbers, scoreboards. Names, schools, and times are often only in a flyer or graphic. Name a person in a photo only if the material names them; never guess from a face or a jersey.

### 2. Check the facts

Compare names with the text in the photos, game results and schedules with `mshsaa` in `data/stories.json`, and athletes with earlier stories in `data/stories.json` and Warren County Record stories (web search). Write only facts from the material or from these checks. If a fact is unknown, leave it out.

To expand a note, add context that you can check: the score and the opponent from `mshsaa`, the team's record, the next game, an athlete's earlier results in the Record. Never make up quotes, scores, statistics, plays, or what a photo shows. If a key fact is missing (the date, the opponent, a full name), ask the user. A short story with true facts is better than a long story with guesses.

### 3. Save the photo

```
magick '<file>' -auto-orient -resize '1600x1600>' -profile '/System/Library/ColorSync/Profiles/sRGB Profile.icc' -strip -quality 82 assets/stories/<page name>.jpg
```

The command reads JPEG, HEIC, PNG, and WebP. It turns the photo upright, shrinks it to at most 1600 px on a side, converts it to sRGB, and removes all metadata. Phone photos record the GPS position where they were taken, so the build refuses a story photo that still has metadata.

Save the first photo as `<page name>.jpg`. Save the other photos of the story as `<page name>-2.jpg`, `<page name>-3.jpg`, and so on, in the order they appear on the story page: the `image` group first, then `photos`.

For a photo on the web, download it first: `curl -sL -A "facebookexternalhit/1.1" -o /tmp/photo '<URL>'` (Facebook `og:image` URLs need this user agent). Facebook CDN URLs expire in a few days, so always save the photo; never link it.

### 4. Add the entry

Add the entry to `data/written-stories.json`, newest first. Fields:

- `id`: `<kind>:<id>`, made of letters, digits, `-`, and `_`.
  - A post: `fb:<post or reel id>`, `x:<status id>`, `ig:<post code>`.
  - A web page: `web:<short-name>`.
  - A photo or note from the user: `sub:<YYYY-MM-DD>-<short-name>`, for example `sub:2026-12-14-girls-wrestling-burroughs`.
  - The collected stories use `wcr:` and `gn:`. Never use them.
- `title`: news headline in sentence case, with the names and the main fact.
- `dek`: 1 to 3 sentences: who, what, when, where. Dates as "Dec. 18". It shows on the card and opens the story page.
- `body`: the rest of the story, as a list of paragraphs, shown below the dek on the story page. Give every checked detail: times, places, prices, results, quotes. Quote the material word for word, or paraphrase it. Do not repeat the dek. `[]` if the dek tells the whole story.
- `url`: the post or page that the story comes from, for example `https://www.facebook.com/<page>/posts/<id>/`, `https://www.facebook.com/reel/<id>/`, or `https://x.com/<account>/status/<id>`. `null` for a photo or note from the user. The story page links to it.
- `image`: the photo at the top of the story page and on the front-page card.
  - One photo: `"assets/stories/<page name>.jpg"`.
  - A group of 2 to 12 photos: a list, for example `["assets/stories/<page name>.jpg", "assets/stories/<page name>-2.jpg", …]`. Use a group when the story honors several people and each has their own photo or graphic (awards, all-district teams, signing day). The build shows the whole group in the top spot of the page and on the card. Every photo shows whole, in rows, at close to the same size. On the story page, each photo opens at full size. Put the photos in the order that the story names the people. Photos of the same shape pack better when they are next to each other.
  - `null` if the story has no photo.
- `photos` (optional): more photos, shown below the text, in this order. For example, a signing-day story puts each athlete's signing photo in the `image` group and each athlete's signing graphic in `photos`. Leave `photos` out if there are none. A story with `photos` must have an `image`.
- `source`: the credit in the byline.
  - A post: `<page name> on Facebook`, `@<account> on X`.
  - A web page: the site's name.
  - A photo or note from the user: `Submitted by <name>` if the user names who sent it, else `Wright City Wildcats Athletics`.
- `published`: a UTC time, for example `2026-12-13T18:46:53.000Z`. A post: the post time. A photo or note from the user: the time you write the story.
- `sport`: a name from `SPORTS` in the build script, with `Girls` or `Boys` before `Basketball` and `Soccer` (`Football`, `Girls Basketball`, …). `null` if the story covers more than one sport or none.

The build checks every entry. If an entry is wrong, the build stops before it writes anything, and the error names the entry and the field.

### 5. Build and publish

1. Run `git pull`, then `node scripts/build-stories.mjs`. It fetches every source (about a minute). A source warning (for example a 403 or 429 from the Record) does not stop the run.
2. Confirm that the story is in `index.html` and `llms-full.txt`, and that its page is in `stories/`. Look at its card and its page in a browser.
3. Commit the entry, the photo, and the generated files (including `stories/`), and push to `main`. If the push is refused because the scheduled build committed first, run `git pull --rebase`. On a conflict in a generated file, take the remote version and run the build again.

Stories older than 365 days drop off the front page. Their entries can stay in the file, and their pages stay up. Removing an entry deletes its page.

Known accounts: Wright City R-II Schools on Facebook (`facebook.com/wrightcityr2`, page id 100064243287267), Wright City Athletic Boosters on Facebook (page id 100064686939085), Wright City Activities & Athletics on X (`@WCR2Athletics`).
