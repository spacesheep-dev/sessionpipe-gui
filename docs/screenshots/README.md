# Screenshots

The README shows the app on a throwaway demo receiver. Run `shoot.mjs` from the
repo root. It uses the built app, Playwright Chromium and the default Machined skin.
The desktop window is 1440 × 900 at 1.5×. The three phone shots are 393 × 852 at 2×.
Both GIFs are 800 px wide.

| File | Appearance | What to look for |
|---|---|---|
| `board.gif` | Light | A working session asks to deploy. The board moves it to Needs you and the decision count changes. |
| `search.png` | Light | Best match for `webhook` across generated history and the receiver. |
| `search-palette.png` | Dark | The first transcript hit in ⌘K and its preview. |
| `board.png` | Light | Sessions grouped by state beside three starred projects. |
| `shelves.gif` | Dark | Fold billing, open Decisions, jump to the deploy request and start from the search-api shelf. The loop stops at the first-message preview. |
| `shelves.png` | Light | Open decisions with their projects and sessions. |
| `focus.png` | Dark | One project at a time with billing selected in the sidebar. |
| `session-simple.png` | Light | Two turns, folded tools and a pending Bash approval. |
| `new-session.png` | Dark | The global New session sheet on studio-mac. |
| `project-start.png` | Light | The folder from the shelf and one quoted reply in the first message. |
| `inbox.png` | Light | The top 420 px with open requests. |
| `labels.png` | Light | The row menu with the Label submenu open. |
| `subagents.png` | Dark | Three agents under the turn that started them. |
| `triggers.png` | Light | A dry run of the demo card-todo rule. |
| `review.png` | Light | Files by repo over seven days. |
| `canvas.png` | Dark | Windows grouped by machine and fitted to the canvas. |
| `devices.png` | Both | The same staging request in eight touch layouts. |
| `phone-board.png` | Dark | The Status tab on the phone board. |
| `phone-session.png` | Light | The staging request, composer and tab bar. |
| `phone-wifi-phone.png` | Dark | The phone's steps for sending over the same Wi-Fi. |

## Devices

The lineup uses Chromium touch viewports, not photographs. The top row shows
iPhone (393 × 852), Android (412 × 915) and iPad (820 × 1180 and 1180 × 820).
The second row shows iPhone Duo outside (466 × 678), inside (669 × 951),
turned (951 × 669) and in Split View (470 × 669). The Duo sizes and safe areas
come from [the Duo tests](../../test/e2e/duo.ts). The clock in the right-hand
system band and the rounded frames belong to the lineup. The individual captures
show the app alone. Screens are scaled to fit the rows.

## Regenerating

Use a free local port and a fresh state directory for each run. The test door
enrols a synthetic studio-mac and passkey. The script posts two turns, a usage
report and a deployment request, stars three projects and labels four stale
sessions. The demo keeps running, so counts, times and row order vary. No command
is signed. The phone setup page uses local fixture responses.

Build the GUI with dependencies already installed. The build includes Canvas
and Office from the tracked bundle when there is no sibling themes checkout.
You need `ffmpeg` and `ffprobe` on the PATH for the animations.

```sh
npm run build
S=$(mktemp -d)
node bench/search/gen.mjs --out "$S/gen" --profile demo
cp -R "$S/gen/state" "$S/state"
SPGUI_HOSTNAME=studio-mac node dist/cli.js --port 7391 --state "$S/state" --no-outbox \
  --demo --speed 4 --test-door --search-home "$S/gen/home" --quiet &
pid=$!
sleep 15
node docs/screenshots/shoot.mjs --base http://localhost:7391 --out "$S/shots"
kill "$pid"
```

Use `localhost` so Chromium treats the page as a secure context. Keep the
generated search home. A real one would put private transcripts into Search.
Leave the bundled notification plugin off.

The script checks the live connection, records PNG frames at 10 fps and uses
a lossless intermediate video to make a single palette for each loop. It checks
the encoded frame count. Watch both loops through the end, check each still
for stray toasts or clipped controls and keep each GIF below 3 MB.

Reduce the PNGs to a 256-colour palette before adding the set. Run this only
after the whole capture succeeds. Remove the scratch directory after review.

```sh
for f in "$S"/shots/*.png; do
  ffmpeg -loglevel error -y -i "$f" \
    -vf 'split[a][b];[a]palettegen=reserve_transparent=0[p];[b][p]paletteuse=dither=none' \
    -compression_level 9 -frames:v 1 -update 1 "docs/screenshots/$(basename "$f")"
done
cp "$S"/shots/*.gif docs/screenshots/
```

## Options

- `--screens DIR` also saves the eight unframed device captures for review.
- `--only board.png,shelves.png` takes just the named files. `--no-gif` skips both loops.
- `--scheme dark|light` sets the base appearance. `--light a.png,b.png` lists
  exceptions in light. Pass `--light` with no list for none. The lineup mixes
  appearances unless you override them.
- `--themes DIR` also takes Canvas, Office in both views and the ping-a-human
  settings form for the themes repo. Leave this off for the GUI README.
