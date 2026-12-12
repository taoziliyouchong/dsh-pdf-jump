# dsh-pdf-jump

[中文](README.md) | **English**

Read local PDFs **inside the DSH sidebar**. One install ships three tools across two plugin rows:

- **`pdf-view` (default)** — renders pages locally for **jumping to a page number**, **whole-document browsing**, **Ctrl+F full-text search**, **text selection/copy**, **quoting a selection into the prompt box**, **asking about the selection in an in-page panel (whole manual in context, follow-ups kept)**, **Ctrl+wheel zoom** and **middle-button drag panning**. The whole-document view fills the list with thumbnails first, swaps each page to full size when it scrolls into view, and has a page box at the top. Works anywhere, even without the native preview. When the model opens a PDF with this tool, that page is dropped into the sidebar automatically.
- **`pdf-text`** — lets the model read the text directly: `query` searches the whole book (one call returns the hit pages with context), `pages` returns the text of a few pages (`12` / `12-18` / `1,3,5-7`, up to 12 at a time), and calling it with neither returns the page count and the bookmark outline. It reuses the viewer's full-text index and persistent render process, so a second query on the same file takes milliseconds.
- **`pdf-open`** — opens the PDF with **DSH's native PDF preview** (client-side rendering, no image generation, no local server, selectable text). Used when you explicitly ask for the native preview, the fastest path, or no images. It calls `sidebar_open` itself; when the current session has no `sidebar_open` (the third-party sidebar plugin that provides it is not installed, or its "model opens the sidebar" switch is off), it falls back to the `pdf-view` renderer and returns a clickable link (`opened=false`).

Page numbers follow **PDF page order** (1 = first page of the file). The plugin deliberately does not infer the number printed in a footer: manuals often mix whole-book numbering with `chapter-page` numbering.

![Page viewer](assets/screenshot-page.png)

Jump by page number: type it in the toolbar; arrow keys flip pages.

![Whole-document view](assets/screenshot-document.png)

Whole-document view: thumbnails first, full size as each page scrolls into view, with a page box at the top.

## Full-text search

The pages are rendered images, so the browser's own Ctrl+F cannot see any text in them. The viewer has its own search: **Ctrl+F** (or the **Search** button in the toolbar) opens a search bar, typing searches the whole document, hits are grouped by page with a short context line, `Enter` / `Shift+Enter` jump to the next / previous hit, and every hit is highlighted right on the page. The whole-document view has the same search bar.

![Full-text search](assets/screenshot-search.png)

Matching ignores whitespace and letter case. PDF text is delivered in small fragments (a Chinese manual often splits a sentence into several pieces), so a literal search for a phrase that spans fragments would otherwise miss. The first search builds a whole-document text index (3–8 seconds for a few hundred pages, with a "building index n/N" status); the index is cached on disk, so later searches on the same file take tens of milliseconds. Scanned PDFs have no text layer and cannot be searched.

Append `?q=` to a viewer URL to search on open: `/v/<id>/12?q=alarm`.

## Selecting and copying text

Pages are rendered as images, but the viewer lays a transparent text layer over each page: drag over the text and **Quote**, **Copy** and **Ask** appear next to the selection; click Copy, press **Ctrl+C**, or right-click the page and pick from the in-page menu (Quote selection to prompt box / Quote page text to prompt box / Ask about selection / Copy / Copy page text / Select all). `Ctrl+A` selects the text of the current page (in the whole-document view, the pages already loaded). The selection follows the printed text; it is recalculated when the window or sidebar is resized.

The text layer only serves selection: page rendering and sharpness are unchanged. Scanned pages have no text layer and cannot be selected. The whole-document view supports the same selection, and dragging does not navigate away.

## Quote into the prompt box

- Select text in the viewer and click **Quote**, or use the right-click menu (Quote selection to prompt box / Quote page text to prompt box): the text lands in the current session's prompt box as one quote block labelled with the file name and page number; expand it to read the original.
- What the model receives is the text itself, preceded by one line of provenance (file name, page number, clickable link to the file), so it does not have to find the page again.
- The quote goes to the session that owns the preview, whether the PDF sits in the document preview tab or in a tab the session opened on its own.
- After insertion the caret sits right after the quote block, so typing continues after it.
- When the viewer is open outside DSH (for example as a plain browser tab on the local address), the Quote button is still there but reports that it is not connected to a prompt box.

## Ask about the selection in-page

Select text, then click **Ask** on the floating bar (or **Ask about selection** in the right-click menu): a panel opens in the bottom-right corner of the page. Type a question and press Enter; send an empty question to have the selection explained. Answers stream into the panel and you can keep asking.

- Each question brings the whole document text (with page markers): the full text when it fits within about 80k characters; otherwise pages are picked by relevance to your question, and the panel shows whether the whole document or an excerpt was attached. Scanned pages have no text layer, so answers rely on the selection only and the panel says so.
- Only the document text, the selection, page number, file name and the question go to the model. It uses the model selected in the current session and falls back to the default model; an empty selection is not sent, and a missing model is reported in the panel.
- Reopening the panel replays earlier turns so you can keep going; reloading the page starts fresh.
- No session is created: nothing enters the main conversation or the session list, and closing the panel stops the stream.

## Returning to the last position

The viewer remembers the last page and mode (single page / whole document) per file. Switch to another session and come back, or reopen the sidebar document preview, and it returns to that page and mode; tabs opened from a session restore from the same state.

The state lives in the viewer service process (up to 100 files); after a DSH restart it starts fresh — it is not persisted across restarts.

## Zoom (Ctrl+wheel)

- Hold **Ctrl** and scroll the wheel to zoom (trackpad pinch works too), anchored at the pointer; click the percentage chip on the right side of the toolbar to go back to 100%, zoom in / out live in the **⋯** menu.
- Shortcuts: `Ctrl+=` zoom in, `Ctrl+-` zoom out, `Ctrl+0` back to 100% (fit width).
- 100% means fit-to-sidebar width; past that the page scrolls horizontally. Works in both the single-page and whole-document views, keeps the zoom across page turns, and search highlights and selected text scale with the page.
- The zoom anchor follows the pointer (the viewport centre for the menu and shortcuts): the same point stays put while zooming, so the page does not creep sideways step by step.

## Toolbar

- One row for the common controls: previous page, page box (type and press Enter), next page, search, outline (only when the PDF has bookmarks), whole-document / single-page toggle, current zoom, and **⋯**.
- **⋯** holds zoom and theme: zoom in, zoom out, reset zoom, switch light / dark.
- When the sidebar narrows, the file name shortens first and the `/ total` label is dropped below 400 px, so the controls stay on one row.

## Loading and zoom cost

- The text layer is laid down after the first screen: the page image appears first and the transparent text layer follows, so selection is ready a beat later but the page is readable immediately.
- The text layer keeps the layout it was built with; zooming and sidebar resizing only change one scale on the whole layer, so nothing is re-laid out or re-shaped, and hundreds of text fragments are not touched one by one.
- Fragment widths are measured in one pass and written in a second pass, so building a layer costs a single layout.
- Continuous zoom (Ctrl+wheel, trackpad pinch) is previewed as a transform: the compositor scales the page that is already drawn, with no re-layout and no re-raster; only after 140 ms without new wheel events is the page width committed, once. The menu zoom and shortcuts use the same preview pipeline, so rapid clicks collapse into one commit.
- Sidebar resizing works the same way: preview while dragging, commit the new width 150 ms after the last resize, then put the point that was at the centre of the viewport back at the centre — the page you are reading stays the page you are reading.
- In the whole-document view every page reserves its full height from the page aspect ratio, so pages whose thumbnail has not arrived yet are still full white pages and never collapse into thin strips when you zoom.

## Pan (hold the wheel button)

- Hold the wheel button (middle mouse) and drag: the view follows the pointer in all directions. Useful when zoomed in, instead of reaching for the scrollbars.
- The cursor turns into a grab hand while the button is held and a grabbing hand while dragging; releasing stops immediately.
- The left button still selects text: panning is attached to the wheel button only, so selecting, quoting and copying are unaffected.
- Works in both the single-page and whole-document views; when the page does not overflow the viewport, dragging simply does nothing and reports no error.

## PDFs opened from the sidebar

- Opening a PDF from the sidebar file tree or the preview tab uses this plugin's viewer by default (the renderer dropdown at the top of the document preview shows **PDF（pdf-jump）**), with quote / copy buttons and Ctrl+wheel zoom.
- To go back to the native PDF preview, pick the built-in **PDF** renderer in that dropdown.
- This needs the host document-preview service; hosts without it still get `pdf-view`, `pdf-open` and `/pdf`, they just do not replace the manual preview.
- If the page is blank, allow `127.0.0.1` (the viewer port) in the sidebar's local-address allowlist, or switch back to the built-in PDF renderer.

## Outline (PDF bookmarks)

The **Outline** button in the toolbar opens a left drawer listing the PDF's own bookmarks as chapters, indented by level; clicking one jumps to that page. A filter box at the top narrows the list by title, which is faster than paging through a long manual. PDFs without bookmarks do not show the button, and everything else works as usual. Both the single-page and whole-document views have this entry.

## Theme (light / dark)

The rightmost toolbar button switches between light and dark; the icon shows the current theme (moon = dark, sun = light). Dark is the default. The choice is remembered — it is stored in the DSH data directory (`$DSH_HOME/pdf-jump/theme.json`), so it survives viewer port changes and DSH restarts — and applies to both views the next time you open a PDF. This is the plugin's only user setting. Page images are not inverted — only the interface colours change: toolbar, page background, outline and search panels, and the toast.

## Install

```sh
dsh plugin --profile web add dsh-pdf-jump
```

Before the package is on npm, install straight from GitHub:

```sh
dsh plugin --profile web add github:taoziliyouchong/dsh-pdf-jump
```

Then restart DSH. Replace `web` with your profile name if you use another one.

After the restart a `/pdf` command is registered as well: `/pdf manual 300` returns the link without going through the model.

Requirements: DSH with the host `tools` and `systemPrompt` services (both are part of the normal base composition), Node 22.19+ or 24+.

Requires DSH >= 0.2.1-alpha.1 (lower bound inferred from the services and slots the plugin uses, all present in alpha.1); verified on 0.2.1-alpha.3, 0.2.2-rc.1 and 0.2.2-rc.5, later versions untested.

## Use

| You want | Tool |
| --- | --- |
| Open a PDF, jump to page N, browse the whole document | `pdf-view` (default; `page` = PDF page number) |
| Have the model read the text, find where a line is, or read a few pages | `pdf-text` (`query` searches, `pages` reads pages, neither returns the outline) |
| Native preview (no images, selectable text) | `pdf-open` |
| Jump to a page inside the whole-document view | Page box at the top, or a `#p40` URL |
| Find a word in a manual | Ctrl+F in the viewer (single page and whole-document view) |
| Copy text from a page | Drag over the text, click the floating **Copy** button, or use Ctrl+C / the right-click menu |
| Quote PDF content into the prompt box | Click the floating **Quote** button, or the right-click menu (Quote selection / Quote page text) |
| Ask about the selected text | Click the floating **Ask** button, or **Ask about selection** in the right-click menu |
| Jump by chapter | Toolbar **Outline** → click a chapter (PDF bookmarks) |
| Switch light / dark | The sun / moon button at the far right of the toolbar |
| Zoom the page | Ctrl+wheel, Ctrl+= / Ctrl+- / Ctrl+0, or the **⋯** menu |
| Move around while zoomed in | Hold the wheel button (middle mouse) and drag |
| Skip model judgement and open directly | `/pdf <file or fragment> [page]` |
| Extract text / metadata | `pdf-text` for text; install the `dsh-pdf` plugin for `pdf_info` / `pdf_extract_text` when you need coordinates or fonts |

All three tools accept an absolute/relative path or a file-name fragment; relative paths resolve against the session working directory. Results are one clickable document line: `pdf-open` calls `sidebar_open` for the native preview (or falls back to the viewer link), `pdf-view` points at the local viewer page, and `pdf-text` also returns a link to the first hit page.

## How it works

- `pdf-open` resolves the path and calls `sidebar_open` (when the session has it) for the native preview; without `sidebar_open` it falls back to a `pdf-view` viewer link.
- `pdf-view` runs a local HTTP server bound to `127.0.0.1`; it tries ports 8731–8750, reuses a server already started by another DSH process, and starts as soon as the plugin loads. It stays up for the whole DSH session (`idleMinutes: 0`), so links from earlier conversations keep working.
- `pdf-view` renders pages with `pdfjs-dist` and `@napi-rs/canvas` into PNGs cached in the OS temp directory. A call warms the requested page ±2; opening a page warms ±`prefetchWindow` around it, outward one step at a time. Cached pages are served directly without entering the render queue. Page images and thumbnails carry a 1-hour browser cache, so flipping back and forth does not re-download them.
- Rendering runs in a **persistent child process** (`lib/render-worker.mjs`): each PDF is parsed once and a page takes 0.15–0.3 s. If another plugin in the same host ships a different pdf.js version, the later one rewrites `globalThis.pdfjsWorker` and mixing both in one process fails with "API version … does not match Worker version …"; the child has its own module graph and globals, so they cannot interfere. The child renders pages serially, and the queue is ordered "page the user wants → page in the whole-document view → thumbnail → prefetch". Concurrent requests for the same page are merged into one render, and pending prefetch work is dropped when the user turns the page, so fast flipping does not slow down. The process is replaced after 10 idle minutes or when it exceeds 1.2 GB resident memory; the next request restarts it.
- Full-text search: the first search extracts the text of every page in a one-shot child process (`lib/text-child.mjs`) and caches the index; the host scans that index and streams hits page by page (NDJSON). Highlights come from the current page's text layout (`/x/<id>/<page>?q=`) and are positioned as percentages of the page size, independent of the render scale. The same layout feeds the transparent text layer (`/l/<id>/<page>`) used for selection and copying. `pdf-text` reads the same index; reading pages goes through the persistent render process's layout call (`lib/text-tools.mjs`).
- Auto-open in the sidebar: each `pdf-view` call records "which session wants which file at which page" and the client polls the same-origin `/dsh-pdf-jump/auto-open` route every 1.2 s; the browser half then opens that PDF through the sidebar document preview and expands the sidebar, at most once per file per session.
- Whole-document view fills the list with 0.8× JPEG thumbnails first (tens of milliseconds per page) and swaps each page to a 1.5× PNG as it scrolls into view (about a third of the 2× byte size). Every page carries an anchor (`#p40`); the page box at the top scrolls to the requested page.
- Outline: the PDF bookmarks are read once in the render child and cached per file (re-read only when the file changes), flattened to title / level / page number. A PDF without bookmarks returns an empty list and the viewer hides the entry.
- Replacing the document preview is done by the browser half (`src/entry.jsx`): it registers a PDF renderer with `priority: 'extension'` whose body is an iframe pointing at the host's same-origin entry `/dsh-pdf-jump/view?path=…`; the host answers with a 302 to the local viewer page, so the client never hard-codes the port.
- A quote reaches the prompt box through two channels: in the document preview the viewer is an iframe and posts to the client half directly; in a sidebar tab the page runs inside an Electron `<webview>`, which cannot reach the host window, so the viewer drops the quote into its own queue (`/q`) and the client pulls it every 250 ms from the same-origin `/dsh-pdf-jump/pending` route before inserting it into the owning session; each quote is drained once.
- In-page ask: the viewer POSTs the selected text, the question and the file id to `/ask`; the host pulls the document text from the existing full-text index (the whole book when it fits within ~80k characters, otherwise the pages most relevant to the question) and hands it to the current session's model, streaming the answer as NDJSON. The panel first shows whether the whole book or an excerpt was attached. No session is created and nothing is written to disk.
- View state: the viewer POSTs page and mode to `/state`, kept per file in the viewer service (up to 100 entries); the document-preview entry adds `restore=1` to the 302 target and the viewer reads the last position back.
- Theme: the viewer's light/dark switch POSTs `/theme`; the host writes `$DSH_HOME/pdf-jump/theme.json` and inlines it into each page on render. It does not rely on browser storage, so the choice survives port changes and restarts. This is the plugin's only user setting.
- Opening a PDF from the sidebar does not wait for the page count: the entry answers with a 302 straight away and the shell plus page image render first; the page count is filled in by the viewer itself (`/n/<id>`) and updates the page field and upper bound once it arrives.
- The `/pdf` command always goes through `pdf-view` (single-page mode), starting at page 1 when no page is given; call `pdf-open` directly (or ask for the native preview) when you want the native viewer.
- Viewer URLs are short paths (`/v/<id>/<page>`, `/d/<id>`, `/p/<id>/<page>.png`, `/h/<id>/<page>.png`, `/t/<id>/<page>.jpg`) with no query string; the id maps to the file through a small registry in the temp directory. `/x/<id>/<page>?q=`, `/l/<id>/<page>`, `/search/<id>?q=` and `/o/<id>` are API endpoints, not navigation URLs. Combined with the eager start on the same port, a link from an earlier conversation opens again after DSH restarts.
- Nothing is uploaded.

## Configuration

Optional, in the profile patch row (affects `pdf-view` only):

The plugin has no settings page; the only user setting in the UI is the theme (light / dark). The fields below are profile options you may adjust; none of them is required.


| Field | Default | Meaning |
| --- | --- | --- |
| `port` | `8731` | First port to try; the server scans upward for a free or already-running instance |
| `scale` | `2` | Render scale for the single-page viewer; 2 is roughly 144 dpi |
| `docScale` | `1.5` | Render scale for pages in the whole-document view |
| `idleMinutes` | `0` | Shut the server down after this many idle minutes; `0` keeps it running for the DSH session |
| `prefetch` | `true` | Warm pages around the current one in the background |
| `prefetchWindow` | `3` | How many pages on each side of the current page to warm |
| `roots` | `[]` | Extra search roots for file-name fragments |

`PDF_JUMP_ROOTS` (environment variable) adds search roots as well, separated by the platform path delimiter (`;` on Windows, `:` elsewhere).

## Limitations

- `pdf-open`'s native preview needs a sidebar plugin that registers the `sidebar_open` tool; that feature is off by default and must be enabled in its settings ("model opens the sidebar"). Without it, `pdf-open` falls back to the `pdf-view` renderer; no third-party plugin is needed just to read PDFs.
- `pdf-view` pages are images, but the viewer lays a transparent text layer over each page for selection and copying; scanned pages have no text layer to select, find, or read (`pdf-text` says so when the requested pages are blank). Install the `dsh-pdf` plugin and use its `pdf_extract_text` when you need coordinates or fonts.
- Rendering needs the `@napi-rs/canvas` prebuilt binary, which covers Windows, macOS and Linux on x64/arm64.

## Troubleshooting

- **The sidebar shows a blank page or "blocked"** (for `pdf-view` URLs): the in-app Sidebar Browser blocks loopback addresses unless they are allowlisted. Add `127.0.0.1:8731` (and whichever port in 8732–8750 is in use), or set *Settings → General → Open chat links in* to the default browser.
- **A link from an older conversation says "connection refused"**: either the viewer port changed (another program holds 8731) or the PDF file moved. Call the tool again for a fresh link; `pdf-open` paths are unaffected.

## Feedback

- Open an issue: https://github.com/taoziliyouchong/dsh-pdf-jump/issues — searchable, and others can help.
- Or reach me on QQ: **2171960697** (mention which plugin you installed when adding the contact).

Please include: DSH version, plugin version, the exact error text, and a screenshot.

## License

MIT
