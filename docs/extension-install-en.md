# Browser extension "Warsaw Beer Overlay" — install & setup

The extension overlays your personal **"already had it"** status and, when the
match is exact, **your rating** for beers from your Untappd history on craft beer
shop pages. The supported shops, grouped by where they ship from, are:

- **Ukraine:** [BeerFreak](https://beerfreak.org/),
  [WineTime](https://winetime.com.ua/), [Flasker](https://flasker.com.ua/)
- **Poland:** [OneMoreBeer](https://onemorebeer.pl/),
  [Piwne Mosty](https://piwnemosty.pl/) (Polish and English versions), [Funkyshop](https://funkyshop.pl/)
- **The Netherlands:** [Beer Republic](https://beerrepublic.eu/),
  [Bierloods22](https://bierloods22.nl/en/), [Hoptimaal](https://hoptimaal.com/en/)
- **Czechia:** [Beershop](https://beershop.eu/) — one shop with language storefronts
  at `beershop.pl`, `beershop.cz`, `beershop.sk`, `beershop.eu`, and `beershop.de`;
  the extension checks the beer name against the product address so a trailing
  style label is not mistaken for part of the name
- **Spain:** [Extra Magazin](https://extramagazin.es/) — localized storefronts for
  Spanish (`/`), Ukrainian (`/uk/`), Polish (`/pl/`), Catalan (`/ca/`), Russian (`/ru/`),
  and Romanian (`/ro/`) (beer, cider, and kvass sections);
  [Bubbles Beers](https://bubblesbeers.com/shop/);
  [La Mundial](https://lamundial.es/tienda-online-cerveza/)

To get everything working you need three things: (1) upload your beer
history to the bot, (2) get an access token, (3) install and configure the
extension. Step by step below.

### What you see without a token

The extension works even **without a token**: shop pages show **global
Untappd ratings** (the gold star badge) and links to the beer/search. This lets you see
right away how it works.

Products that a supported shop itself files under a "not beer" category also get
a grey `✕`; it needs no token and is not a link.

**"Sync my check-ins"** works without a token too: your check-ins are kept **in this browser
only** (never sent to the server), and shop pages show a green check "you already had this" with
your own rating, and a dashed `?` outline for uncertain matches. See "Without Telegram" in Part 4.

A **token** (Part 2) adds what only the bot does: recommendations and sync across devices (your
check-ins live on the server rather than in one browser).

---

## Prerequisites

- A Chromium-based browser: **Chrome, Edge, Brave, or Opera** (MV3 extension format).
- An **Untappd** account with check-in history (Supporter recommended — so you can export your history).
- _Node.js is only needed for developers building from source (see the note in Part 2)._

---

## Part 1. Register in the bot and import your beer list

This is done **once** in the Telegram bot. It's your Untappd history that
gives the extension the data on what you've already had (without it, no
badges will appear).

### 1.1. Start the bot and pick a language

1. Open the bot in Telegram, send **`/start`**.
2. Change the language if needed: **`/lang`**.

### Without Telegram: check-ins in this browser only

Without a token, "Sync my check-ins" reads your Untappd feed within your session and keeps the beers
you've had and your ratings **in this browser only** — they are not sent to our server. No need to
link your account in the bot: being logged in on untappd.com is enough.

- After a sync, shop pages show ✅ for beers you've had and your rating. New check-ins keep
  arriving on their own, as with a token.
- The options page shows how many check-ins are stored and when they last synced, under
  **"Local check-ins"**. **"Clear local check-ins"** (after a confirmation) deletes them; your
  Untappd account is not affected. Uninstalling the extension deletes them too.
- If you're logged in to untappd.com as a **different account**, the popup says `Untappd account
  changed`, names the account whose check-ins are stored, and gives two ways out: sign back in to
  it on untappd.com, or **"Clear and sync"**. The button asks first: "OK" deletes the stored
  check-ins and syncs the new account, "Cancel" deletes nothing and just syncs — use it once you've
  signed back in to the account the check-ins belong to.
- Until you press "Sync my check-ins" once, the extension does not read your Untappd feed at all.
- On another computer or browser, sync again. To have your history everywhere and get
  recommendations from the bot, get a token (Part 1.4).
### 1.2. Link your Untappd account

Send:

```
/link <username>
```

where `<username>` is your Untappd handle (a full URL
`untappd.com/user/<username>` also works). Reply: `✅ Linked to
untappd.com/user/<username>`.

### 1.3. Import your beer history — this is your "beer list"

1. Send the **`/import`** command.
2. The bot will ask for an Untappd export file: **CSV, JSON, or ZIP (up to 20 MB)**.
3. Where to get the export: in Untappd → **Supporter → Account → Download History**.
   - If the JSON is large (> 20 MB) — **zip it** (compresses roughly 10×)
     and send the ZIP: Telegram won't let the bot download a file larger than 20 MB.
4. Send the file to the bot as a **document** (attachment, not text).
5. The bot will show progress and finish with: `✅ Imported N check-ins`.

After this, the bot knows exactly what you've had and how you rated it —
the extension will use this.

> You can update your history any time by sending a new export via `/import`.

### 1.4. Get an access token for the extension

Send:

```
/extension
```

The bot will reply with instructions and a token in a copyable block
(`<code>…</code>`), plus the **API address** and a **Chrome Web Store link**.
The bot no longer sends zip files.

> **Important:** the token rotates **1:1** — every `/extension` call creates
> a new token and **invalidates the previous one**. If you ever run
> `/extension` again, don't forget to update the token in the extension
> settings.

Copy the token — you'll need it in Part 3.

---

## Part 2. Install the extension

The extension is installed **from the Chrome Web Store** — building from
source is **not required**, and the bot **no longer sends zip files**.

### 2.1. Install from the store

Open the extension's store page and click **"Add to Chrome"**:

```
https://chromewebstore.google.com/detail/fdelmnhijeiojadcaihfdpecfcldbndg
```

> **If you see "This item is not available"** — sign in to your Google
> account in the browser and reload the page. The extension is flagged
> **18+** (beer content), so the store hides it from signed-out visitors and
> never shows it in store search. The direct link works for anyone signed in.

The extension will appear in the list. Pin its icon to the toolbar
(optional, but handy).

### 2.2. Updating

Updates arrive **automatically** — Chrome pulls new versions from the store
on its own. Nothing to download, unpack, or reload.

If you have an extension token, the bot sends you a Telegram message once a
new version actually reaches users (not when it's merely submitted for
review). Don't want those — send the bot `/announce off`.

> **Switching from an older unpacked build?** Paste the token in Options
> (Part 3) and **remove the old copy** in `chrome://extensions`. It's the
> same token — no need to re-issue it: it isn't tied to an extension ID and
> works in both copies at once until you remove the old one. Do remove the
> old copy, though: two installed copies both draw badges on the same shop
> page and duplicate each other.

> **For developers: building from source.** If you want to build it
> yourself: `cd extension && npm install && npm run build` → load
> `extension/dist/`. The same `npm run build` also writes
> `extension/warsaw-beer-overlay-<version>.zip` next to it.

---

## Part 3. Configure the extension

The settings page itself has a **"Read the setup guide →"** link at the top
that brings you back here — handy if you land on Options without having seen
this guide first.

1. Open the extension's settings page:
   - right-click the extension icon → **"Options"**, or
   - `chrome://extensions` → on the extension's card → **"Details" → "Extension options"**.
2. Paste the token you got from the bot (`/extension`) into the **"Token"** field.
3. Leave the **"API URL"** field at its default:
   `https://beer-api.ysilvestrov-ai.uk`
   (change it only if you're running your own API instance).
4. _(Optional)_ Check **"Find missing beers via Untappd (uses your Untappd
   session)"** — then the extension will **search** for beers not yet in the
   bot's catalog, **using your own Untappd session/IP**: the bot returns the
   search parameters, and the extension makes a browser request to
   Untappd's public Algolia API and sends the bot only the resulting JSON
   candidates. Search is limited to a few requests per page, respecting
   anti-ban limits. The browser will ask for permission to access
   `untappd.com` and `*.algolia.net` — allow it.
   **Off** by default. It works without a token too, through the anonymous install below.
5. The **"Anonymous usage statistics"** checkbox (**on** by default). Without a token, the
   extension gets a random install ID from the server once. It isn't linked to you, the bot or
   Untappd, and it lets "Find missing beers" work without a token. Per day and shop domain, the
   server counts how many pages and beers were checked, how many weren't found, and how many
   missing beers were found. Beers that weren't found are kept by brewery and name, without who
   sent them; this also happens with a token, whatever the checkbox says. No IP address is stored,
   and records are kept for 90 days. **Uncheck it** and the ID stops being sent at once and is
   deleted from the server. If the server can't be reached, `Deletion not finished yet — will
   retry.` appears and the extension finishes the deletion at the next browser start.

   > **Separately from the enrichment checkbox, on Flasker.** On `flasker.com.ua` pages, the
   > extension automatically loads the pages of all visible products in the
   > background, even without this permission. From there it reads the product
   > category, the brewery, and the Untappd link the shop publishes. This way beers
   > with no volume listed aren't lost, and glasses, souvenirs, and other products
   > the shop confirms aren't sent for matching as beer and get a red `✕`. Requests
   > go only to `flasker.com.ua` itself — no new browser permission is needed. It
   > also works for imported items that Flasker labels with the generic brand
   > "Імпортне пиво" (imported beer): the extension doesn't treat that label as a
   > brewery name and instead checks the product against the published Untappd link.
6. Click **"Save"**.
   - If you changed the URL to a non-default one, the browser will ask for
     permission to access that host — allow it, otherwise the extension
     won't be able to reach the API.
7. Click **"Test connection"**:
   - **✅ Connected** — all good.
   - **❌ Failed (health)** — API/URL unreachable (check the address and your internet connection).
   - **❌ Failed (unauthorized)** — wrong or expired token (run `/extension` again).
   - **❌ Failed (network)** — the browser couldn't reach the API: no
     permission for the host (for a non-default URL) or no network.
   - **❌ Failed (server)** — a temporary server error, try again later.

---

## Part 4. Using it

1. Open any shop from the supported list above, either directly or from the
   popup's **"Supported shops"** directory described below.
2. The extension **automatically** reads the beer grid on the page, sends it
   to the bot for matching, and draws a **corner badge** on the cards. What
   the badges mean:

   On a large page the finished cards get their usual badge while later ones may still
   be showing a check-in-progress state — you do not have to wait for the whole catalog.

   **Only two marks carry colour** — the green check and the gold star. Those are the
   cards you choose between; everything else is grey on purpose, so it does not compete
   for your attention.

   | Badge | What it means |
   |---|---|
   | **green check** + a rating (e.g. `4.2`) | you've **already had** this beer — shows **your** rating; click opens Untappd |
   | **green check** + **gold star** with a rating | you've had it but never rated it — the **global** rating is shown; click opens Untappd |
   | **green check** with no number | you've had it; there is neither your rating nor a global one yet |
   | **gold star** + a rating | you haven't had it yet — shows the **global** rating; click opens Untappd |
   | **gold star** with no number | you haven't had it, and Untappd has too few ratings to show one |
   | any of those in a **dashed outline** with `?` | the match is **uncertain** — the beer was found, but we are not sure; click opens Untappd to check. Here a check only means “you probably had this”, so we **do not show your rating**. If a star and number appear, that number is still the **global** rating — not evidence that you did not leave your own |
   | a **magnifier** | not found on Untappd; click opens a search pre-filled with the name |
   | a grey **ring** | the card is waiting its turn |
   | a grey spinning **arc** | this beer is being checked right now |
   | a grey **reload arrow** | we did not get to this one this time. Hover for the hint; reload the page and these cards carry on being checked |
   | a **triangle with `!`** | the check failed: Untappd did not answer, the connection dropped, or the card could not be parsed. Hover to see which |
   | a grey **✕** | the shop itself filed the product as **not beer**; the badge is **not clickable** |

   Every badge carries a screen-reader label that spells the state out, and hovering it
   shows the same wording. For example, `✅ ? ⭐ 3.6` is read and shown as “Uncertain
   match. You probably had this. Global rating 3.6”.
   **No badge at all** now means one thing only: the overlay does not run on this page
   (a whole not-beer category).

3. This also works with SPA navigation: when the shop re-renders the list
   (filters, pagination), the overlay updates itself.

> **The check + your rating** only appear for beers from your own history (requires
> `/import` or "Sync my check-ins"; without a token, "Sync my check-ins" into this browser). **The star** is also shown for beers you haven't had yet, if
> they're already in the bot's catalog. A number **without** a star after the check is
> always yours; a number **with** a star is the global one.
>
> **The dashed `?` outline** means every table row about your own rating is qualified: we
> do not know for certain that this is the same beer. For example, `✅ ? ⭐ 3.6` means
> “you probably had this; 3.6 is the global rating”, not “you did not rate it”. The outline
> now appears on beers you have *not* had, too: an uncertain match used to look exactly like
> a certain one, with no cue to check for yourself.

> When a shop's product page links to Untappd itself, the extension follows that link — the
> badge then shows exactly that beer, even if the shop spells its name differently. When the
> link disagrees with the brewery the shop names on the same page, the badge stays cautious
> (a dashed `?` outline): the beer was found, but we are not certain — click to check.

### The toolbar button (popup)

Clicking the extension's icon on the browser toolbar opens a small menu. The
buttons are ordered **by importance** — the main action on top, the
housekeeping one at the bottom:

<figure class="popup-screenshot">
  <img src="../assets/popup-supported-shops-collapsed.png"
       alt="Extension popup with the Supported shops row collapsed"
       width="284" height="268" loading="lazy">
  <figcaption>The shop directory stays compact until you need it.</figcaption>
</figure>

- **"Sync my check-ins"** (the large amber button at the top) — pulls in your
  check-ins from Untappd (see below). This is the popup's main action with or
  without a token (without one, your check-ins stay in this browser — see
  "Without Telegram"). Under the button sit a label, a bar and a detail line: while a sync
  is running they show `Syncing… 42 %` and `5 210 of 12 407`, and the button
  becomes **Stop** — that means "working", not "broken". Once your whole
  history is in, the label says **"✓ Fully synced"** and the large button hides: new
  check-ins keep arriving on their own, and a small refresh button next to the label lets you
  check for new ones immediately (showing a brief result once done). If a sync stops, the label says why and
  the button offers what to do (**Sync**, **Retry**, **Try now**). Only two
  messages about Untappd and `Sync failed` are red: `Untappd did not return
  your feed` — open untappd.com and check you are signed in to the account
  you linked in the bot; `Untappd sent an unexpected page` — what was loaded
  before that is kept; try again later, and if it keeps happening, load your
  history with `/import` in the bot instead.
- **"Refresh this page"** (the outlined button) — resets the overlay cache for
  the **current** page and redraws the badges (handy if the shop loaded new
  items, or you just ran `/import`). With beer search enabled, a beer that reached
  the catalog after the first check swaps its magnifier for the rating on an
  ordinary page reload. The result lands in the caption right
  below the button: `Nothing to refresh — no beers found on this page.` when
  the extension didn't find any beer cards there, or `Refreshed — 3 beers will
  be rechecked.` when it did. On a page the extension doesn't support, the
  button is **greyed out and inactive**, with that same caption explaining why
  — and clearing the cache no longer wipes that explanation away.
- **"Supported shops · 13"** — click this row to expand or collapse the shop
  directory. Shops are grouped by the country they ship from. Select any shop
  to open it in a new tab of the current browser window; Ctrl-click (Cmd on a Mac) opens it in a
  background tab and Shift-click in a new window, as with any link. Beershop and Extra Magazin each appear once and choose
  the storefront that best matches your browser languages.
- **"Clear all cache"** (the quiet button at the bottom, under a thin rule —
  once a token is saved, the "Read the setup guide →" link sits just above it)
  — clears the **entire** local overlay cache (all sites). It asks first: the initial
  click shows how many would go (`Clear cache for 412 entries?`), the second clears
  and reports (`Cleared 412 entries.`) right below the button. Changed your mind?
  Close the popup — nothing happens.

<figure class="popup-screenshot">
  <img src="../assets/popup-supported-shops-expanded.png"
       alt="Expanded Supported shops directory grouped by shipping country"
       width="284" height="554" loading="lazy">
  <figcaption>The expanded directory is grouped by shipping origin; scroll the list to see every shop.</figcaption>
</figure>

Until a token is saved, the popup shows a **"Works without Telegram"** block directly under the
header, with a secondary **"Get a token"** button: it says what works without the bot (global
ratings, ✅ from check-ins you sync into this browser, and — with an anonymous install —
missing-beer search) and what a token adds (recommendations and sync across devices). "Sync my
check-ins" stays the main button.

Once you save a token (Part 3), that block disappears. The **"Read the setup guide →"**
link doesn't go anywhere — it just moves down to the bottom of the popup,
above "Clear all cache".

The popup follows your **browser theme**: in dark mode it's dark too.

### "Sync my check-ins" — sync check-ins without Supporter

The **"Sync my check-ins"** button in the popup loads your check-in history
**directly from your Untappd session** in the browser and sends it to the
bot — this is an alternative to `/import` that does **not require** Untappd
Supporter.

- **Prerequisite:** first link your account in the bot — `/link <username>`.
  Without this the popup will show "Link Untappd in the bot".
- **Without a token** the button works too, but your check-ins stay in this
  browser and are not sent to the bot — see "Without Telegram" below.
- **The first time**, the browser will ask for permission to access
  `untappd.com` (to read your feed within your session) — click
  **Allow**. The popup closes and the sync starts on its own; open the
  popup again to see the progress. If you decline, the sync won't
  start — press **Sync** again when you're ready to allow access.
- **What it does:** pages through your check-in feed from newest to oldest
  and uploads to the bot the ones it doesn't have yet. Progress is shown
  right there: a bar and `Syncing… 42 %`.
- **One press runs to the end:** even a large history syncs on its own, in
  parts, with no further presses; you can close the popup, and if the browser
  restarts mid-sync, the extension picks it up again. **Stop** stops it. The
  bar shows the share of your profile's check-ins the bot already has;
  **"✓ Fully synced"** appears only once the bot has confirmed your history is
  complete with no holes — even at 100 % on the bar you may see **"Synced
  12 407 of 12 407"** with **Sync again** if a hole remains inside the history.
- **New check-ins arrive on their own:** when the browser starts, every 6
  hours, after an extension update when due, and when you open a supported shop (at most once every
  2 hours, keeping one check reserved for the 6-hour schedule), the extension quietly checks your
  feed (at most 10 requests at a time and 4 times a day) and tops up new check-ins, so ✅
  appears on a shop page without pressing Sync — the next time you open or
  reload that page. The quiet check only runs once access to untappd.com has
  been allowed; it never asks for it by itself.
- **An amber "!" on the extension icon** — there are more new check-ins than
  the quiet check pulls in at once (e.g. after a festival). Open the popup: it
  says how many (**"152 new check-ins"**) — and press **Sync**.
- **Who needs this:** Supporters — to quickly top up new check-ins (e.g.
  after a festival where you tried 30+ beers in a day, but the background
  server sync only picks up 25); non-Supporters — to upload their history
  at all.
- **Pauses** (not errors, so not red):
  - **"Paused: Untappd is limiting requests"** — Untappd started limiting
    requests. The extension leaves it alone until tomorrow (**"Resumes
    tomorrow"**); **Try now** tries straight away. What's already uploaded
    won't be lost.
  - **"Paused: sign in to untappd.com"** — your Untappd session has expired:
    open untappd.com (the link is right there), sign in and press **Sync**. If
    this happened during a quiet check, the popup only suggests **"Sign in to
    untappd.com to keep ✅ fresh"**, with no badge.
  - **"Untappd account changed"** — the browser is signed in to a different
    Untappd account than the one linked in the bot, or you have just re-linked
    in the bot; the line below says which one to sign in as (**"Sign in as …,
    then Sync"**) — sign in and press **Sync**.

---

## Troubleshooting

| Symptom | What to do |
|---|---|
| `Test connection` → **health** | Check the "API URL" field and your internet/tunnel access. |
| `Test connection` → **unauthorized** | The token expired or is wrong. Run `/extension`, paste the new token, **Save**. |
| `Test connection` → **network** | The browser couldn't reach the API: for a non-default URL, grant permission for the host (**Save** again, or `chrome://extensions → Details`); check your network. |
| Badges don't appear | 1) Are you on a supported site from the list above? 2) Have you run `/import`? 3) Reload the page. |
| Ran `/extension` again — it stopped working | The old token was invalidated. Paste the **new** token in the settings and **Save**. |
| Changed the API URL — it's not fetching | During **Save** the browser asks for host permission — allow it (or add the permission via `chrome://extensions → Details`). |
| Something else is wrong: a wrong beer or rating, a missing badge, a button that does nothing | Send `/report` to the bot, choose **Extension**, describe what you saw and attach a screenshot. The bot checks whether it is already known and replies with a link. Screenshots stay on our server and are not published. |

---

## In short (quick start)

1. In the bot: `/start` → `/link <username>` → `/import` (send your Untappd export) → `/extension` (copy the token; the bot also gives you the store link).
2. Install the extension from the store:
   `https://chromewebstore.google.com/detail/fdelmnhijeiojadcaihfdpecfcldbndg`
   (if you see "Item not available" — sign in to Google and reload).
3. Extension Options → paste the token → Save → Test connection → ✅.
4. Go to a supported shop — "already had it" badges + ratings will appear on their own.
5. Updating: automatic, straight from the store — nothing to download.
