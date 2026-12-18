# Portau Assistant

**English** | [简体中文](README.zh-CN.md)

A free offline browser extension for Warframe's Portau card game, intended mainly for matches against the NPC **House dealer** and post-match review (not recommended for matches against human players). It reads the cards and scores on your screen, suggests your best move, and saves matches for review.

- **100% local and offline.** No internet, no account, nothing is uploaded.
- **Read-only.** Looks at the shared game window only — never reads game memory, modifies game files, or plays for you.
- **Dealer opening book.** Against the House dealer, matches a complete `0:0` opening automatically across 151,852 openings (151,850 wins, 1 draw, 1 loss). Click the status pill to view expected final scores, and seamlessly switches to general estimation if the game leaves the book.
- **Works in Borderless Fullscreen or Windowed mode.** Pin it on top of your game in a floating window and switch between the **Full panel** and **Mini capsule** anytime.
- **Automatic reading with one-click fixes.** Tips stay steady while hovering over cards, and clicking any card or score lets you correct a misread immediately.
- **Match history & backup.** Auto-saves finished matches, syncs to a chosen local folder, or exports everything in one click.

![Portau Assistant in a live match: the pinned panel floats over the table and switches to the mini capsule mid-match](docs/media/demo.gif)

| Full panel | Mini capsule |
| --- | --- |
| ![Full panel](docs/media/full-panel.jpg) | ![Mini capsule](docs/media/mini-capsule.jpg) |

## Install

Install the extension on the PC running Warframe. Requires Chrome or Edge 116 or newer (Windows or macOS).

1. Download this repository (**Code → Download ZIP**) or grab the latest package from Releases, then unzip it.
2. Open `chrome://extensions` in Chrome or `edge://extensions` in Edge.
3. Turn on **Developer mode** in the top right.
4. Click **Load unpacked** and select the **`extension`** folder (or the unzipped release folder).
5. Click the Portau Assistant icon in your toolbar (pin it from the puzzle-piece menu if hidden).

## How to use

1. Set Warframe display mode to **Borderless Fullscreen** or **Windowed** (exclusive fullscreen cannot be captured).
2. Open Portau Assistant, click **Pick game window** (or use the prompt button inside the main card), and select the Warframe window.
3. Start a Portau match. On your turn, the assistant displays:
   - the suggested action: **Play**, **Take Joker**, **Trade 1**, or **Trade all**,
   - an arrow pointing from your card to the target board slot on the full panel,
   - estimated win odds and a short reason (e.g., “Stop your opponent from scoring 7 next turn”),
   - a **Close Call** badge with up to 3 alternatives when the top moves are nearly tied.
4. Click **Pin on top** to float the assistant over Warframe, and toggle **Mini capsule / Full panel** anytime. Click **Stop sharing** in the top bar whenever you want to end screen sharing.
5. Click anything to fix a misread — advice recalculates right away:
   - **Board slot**: cycles empty / rank / Joker,
   - **Hand card**: pick the right card (for your hand you can also toggle its trade lock),
   - **Score box**: type a score from `0` to `84`.

The layout automatically handles **16:9, 16:10, 4:3, and 21:9** aspect ratios (including bordered or floating game windows on a shared desktop) with no resolution setup needed. Share the full game window so both hands, portraits, and scores remain visible.

### Opponent modes & dealer book controls

Choose who you are playing in the bar above the table:

- **Dealer (default):** Automatically matches the local opening book once a full `0:0` opening and first turn are visible (the manual Confirm button stays disabled until a valid opening is present). Click the book status pill to expand or hide expected score details. Click **Stop** to pause book advice while keeping tracking ready in the background — click **Resume** anytime to restore it mid-match. If the match diverges from the book, the assistant labels tips as **General estimate · off-book**.
- **Player:** Uses general tactical estimation. If a finished match shows that your opponent was actually the House dealer while you were in Player or Try-to-lose mode, a banner offers a one-click switch back to Dealer mode.
- **Tenno · Try to lose:** Opt-in and off by default, meant only for mutually agreed practice matches with another Tenno. Speaks suggested moves when Voice is enabled and prefers faster legal finishes without showing win odds (losing is not guaranteed).

### More menu & keyboard shortcuts

The top bar keeps primary actions front and center (**Pick / Switch window**, **Pause / Resume**, **Stop sharing**, **Pin on top**, **More ▾**). **Voice**, **Auto-record**, **Diagnostics**, **Save match**, **Link folder**, and **Export all** live inside **More ▾**.

Your language, toggle preferences, mini-capsule state, opponent mode (excluding Try to lose), and window size/position are automatically remembered between sessions.

While the assistant window or pinned window has focus, press:

- `C` — toggle Mini capsule / Full panel
- `P` — pause or resume card reading
- `V` — toggle Voice tips

You can also assign or enable global shortcuts (`Alt+Shift+C`, `Alt+Shift+P`, `Alt+Shift+V`) under `chrome://extensions/shortcuts` (or `edge://extensions/shortcuts`) so they work even while Warframe has focus.

### Language

Starts in Simplified Chinese if your browser language is Chinese, or English otherwise. Use **EN / 中** in the header to switch; tips, voice prompts, and newly saved reviews follow your selection.

### Saved reviews

With **Auto-record** enabled, finished matches are saved automatically (if sharing stops or a new match begins mid-game, partial matches with at least 3 recorded steps are also preserved).

Browser storage keeps up to your latest 40 reviews. Expand **Edit cards and view reviews** to download individual `.md` or `.json` files, click **Export all** to back up every saved match in one JSON file, or click **Clear** (requires a second click within 3 seconds to prevent accidental deletion). When 35 or more reviews are stored without a linked folder, a reminder prompts you to back them up. Use **More ▾ → Link folder** to mirror every saved `.md` and `.json` file directly to disk without the 40-match browser cap.

## Privacy & safety

- Everything runs locally on your computer. The extension makes zero network requests and only requests `storage` permission to save preferences and recent reviews.
- Screen frames are analyzed in memory and discarded immediately; no screenshots are stored.
- Does not inspect Warframe memory, modify files, or automate mouse/keyboard input. You play every card yourself.
- Use assistance only where game rules and participants allow.

## Troubleshooting & known limits

- Turn-indicator, score, and result-screen detection natively supports both the **Simplified Chinese** and **English** Warframe clients. Card reading still works in other client languages; click any score or card to correct turn/state if needed.
- **Pin on top** requires browser Picture-in-Picture support. On unsupported setups, use the regular popup window.
- Win percentages are estimates counting a win as 1, a draw as ½, and a loss as 0 (so `50%` can mean either a toss-up or a projected draw).
- If advice seems stuck, open **More ▾ → Diagnostics**: if both the read age and confirmation age keep climbing, ensure Warframe is not minimized or in exclusive fullscreen, or click **Switch window**; if only the confirmation age climbs, move the cursor off your hand or wait for play animations to settle.

## For developers

```bash
node tests/verify_all.mjs
```

Requires Node 22.7 or newer. Runs offline checks covering strategy behavior, state transitions, localization dictionaries, review exports, capture recovery, and package integrity.

With FFmpeg installed, you can also run visual layout verification:

```bash
node tests/vision.mjs
```

Covers card, score, turn, and settlement reading across 16:9, 16:10, 4:3, and 21:9 layouts (including bordered and floating windows such as `1600×1200`, `1920×1200`, `2560×1600`, `2560×1080`, `3440×1440`).

```
extension/            browser extension source loaded unpacked
  manifest.json
  _locales/           extension store/management strings (en, zh_CN)
  app.html, app.css, app.js, background.js
  src/                vision, rules, search, dealer routes, recorder, i18n
  assets/             bundled recognition models & dealer opening routes
tests/                offline regression & vision test scripts
docs/media/           demo GIF and panel screenshots
```

## Disclaimer

Portau Assistant is an independent fan project. It is not affiliated with, endorsed by, or sponsored by Digital Extremes. Warframe is a trademark of Digital Extremes Ltd. Use at your own discretion.
