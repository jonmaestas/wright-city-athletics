# Wright City Wildcats Athletics

Static site at https://wrightcityathletics.org (GitHub Pages). `scripts/build-stories.mjs` writes `data/stories.json`, the generated blocks of `index.html`, the story pages in `stories/`, `llms.txt`, `llms-full.txt`, and `sitemap.xml`. Do not edit generated files or blocks by hand. GitHub Actions (`.github/workflows/stories.yml`) runs the build every two hours, and on a push that changes the script, the workflow, `data/social-stories.json`, or `assets/stories/`.

## Stories from shared social posts

The user pastes Facebook (or X) post links in chat. For each link, write a story into `data/social-stories.json`. The build publishes these entries as written, with no filters. Each entry gets its own page, `stories/<id with ":" replaced by "-">.html` (for example `stories/fb-1560003436151084.html`), and its card on the front page links to that page.

1. Resolve the link. Share links (`facebook.com/share/p/…`, `/share/v/…`) redirect:
   `curl -sL -A "facebookexternalhit/1.1" -o post.html -w '%{url_effective}\n' '<link>'`
   The final URL holds the post id (`story_fbid=…&id=<page id>`) or the reel id (`/reel/<id>/`). In `post.html`, `og:url` is the canonical URL, `og:image` the main photo, and `og:title` the page name (reels: the post text).
2. Read the full post in a browser tab. No login is needed: a login dialog covers the page, but the post is in the DOM. The first `[data-ad-preview="message"]` element holds the post text.
3. Get the post time: the first `"creation_time":<unix seconds>` in the page HTML (reels: `"publish_time"`). Compare it with the relative time on the post (`11h`, `3d`).
4. See every photo. Albums show 5 tiles; open `/photo/?fbid=<photo id>&set=pcb.<post id>` and click "Next photo" until the first photo comes back. Read the text in each image: names, schools, and times are often only in the flyer or graphic.
5. Check the facts. Compare names with the image text, game results with `mshsaa` in `data/stories.json`, and athletes with Warren County Record stories (web search). Write only facts from the post or from these checks. If a fact is unknown, leave it out.
6. Save the main photo as `assets/stories/fb-<id>.jpg`. Facebook CDN URLs expire in a few days, so never link them. The `og:image` URL downloads with the `facebookexternalhit/1.1` user agent. Shrink a photo only if a side is over 1600 px: `sips -Z 1600 -s formatOptions 75 in.jpg --out assets/stories/fb-<id>.jpg`.
7. Add the entry to `data/social-stories.json` (newest first). Fields:
   - `id`: `fb:<post or reel id>` (X: `x:<status id>`). Any prefix other than `wcr:` and `gn:` marks a hand-written story.
   - `title`: news headline in sentence case, with the names and the main fact.
   - `dek`: 1 to 3 sentences: who, what, when, where. Dates as "Dec. 18". It shows on the card and opens the story page.
   - `body`: the rest of the story, as a list of paragraphs, shown below the dek on the story page. Give every checked detail: times, places, prices, results, quotes. Quote the post or image text word for word, or paraphrase it. Do not repeat the dek. `[]` if the dek tells the whole story.
   - `url`: `https://www.facebook.com/<page>/posts/<id>/`, or `https://www.facebook.com/reel/<id>/`.
   - `image`: `assets/stories/fb-<id>.jpg`, or `null`.
   - `source`: `<page name> on Facebook`, for example `Wright City R-II Schools on Facebook`.
   - `published`: the post time in UTC, for example `2026-12-13T18:46:53.000Z`.
   - `sport`: one name from `SPORTS` in the build script (`Football`, `Girls Basketball`, …), or `null` if the story covers more than one sport or none.
8. Run `git pull`, then `node scripts/build-stories.mjs`. It fetches every source (about a minute); a source warning (for example a 403 or 429 from the Record) does not stop the run. Confirm the story is in `index.html` and `llms-full.txt`, and that its page is in `stories/`. Look at its card and its page in a browser.
9. Commit the entry, the photo, and the generated files (including `stories/`), and push to `main`. If the push is refused because the scheduled build committed first, run `git pull --rebase`; on a conflict in a generated file, take the remote version and run the build again.

Stories older than 365 days drop off the front page; their entries can stay in the file, and their pages stay up. Removing an entry deletes its page.

Known pages: Wright City R-II Schools (`facebook.com/wrightcityr2`, page id 100064243287267), Wright City Athletic Boosters (page id 100064686939085).
