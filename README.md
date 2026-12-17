# Portau Assistant


Dealer mode uses a local opening book and automatically matches the opening once the full deal and first turn are recognized. You can also confirm it manually. Against the fixed model it covers 151,852 openings: 151,850 wins, one draw, one loss. The compact book reconstructs the card order locally from its model seeds, which are not shown in the UI. Guidance stops if the observed board diverges.

**English** | [简体中文](README.zh-CN.md)

A free browser extension for Warframe's Portau card game. It reads the cards and scores on your screen, suggests what to play, and saves matches for review.

- **100% local and offline.** No internet, no account, nothing is uploaded.
- **Read-only.** It only looks at the picture of your game window. It doesn't read game memory, change game files, or play for you.
- **Works with Borderless Fullscreen or Windowed mode,** and can float on top of the game in a small pinned window.
- **Switch between a full panel and a mini capsule** at any time, even in the middle of a match.
- **Reads cards and scores automatically.** The tip stays steady when you hover over a card. Click a card or score to correct it.
- **Records every match** and saves a review when it ends.

![Portau Assistant in a live match: the pinned panel floats over the table and switches to the mini capsule mid-match](docs/media/demo.gif)

| Full panel | Mini capsule |
| --- | --- |
| ![Full panel](docs/media/full-panel.jpg) | ![Mini capsule](docs/media/mini-capsule.jpg) |

## Install

Install the extension on the computer that runs the game. You need Chrome or Edge 116 or newer on Windows or macOS.

1. Download this repository (green **Code** button → **Download ZIP**) and unzip it.
2. Open `chrome://extensions` in Chrome, or `edge://extensions` in Edge.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and choose the **`extension`** folder.
5. Click the Portau Assistant icon in the toolbar (pin it from the puzzle-piece menu if you can't see it).

## Use it

1. In Warframe, set the display mode to **Borderless Fullscreen** or **Windowed**. Exclusive fullscreen can't be captured.
2. Open Portau Assistant and click **Pick game window**. Choose the Warframe window in the browser's picker.
3. Start a Portau match. When it's your turn, the assistant shows its suggested move:
   - the headline action: **Play**, **Take Joker**, **Trade 1** or **Trade all**,
   - for plays and Joker take-backs, an arrow on the full panel from your card to the target slot,
   - your estimated win odds and the reason for the move (for example, “Stop your opponent from scoring 7 next turn”),
   - a **Close Call** badge when the top two moves are almost equal, plus up to three alternatives.
4. Click **Pin on top** to float the table over the game. Use **Mini capsule / Full panel** to switch size whenever you like.
5. If something was misread, just click it:
   - click a board slot to cycle empty / card / Joker,
   - click a hand card to pick the right one (or lock a card you've already traded),
   - click a score to type the right number (0–84).

   The tip updates instantly.
6. Turn on **Voice** to hear short tips when an on-device voice is available in the selected language. Leave **Auto-record** on to save a review when the match ends.

The assistant automatically adapts to **16:9, 16:10 and 21:9**. Share the full game window so the outermost cards, both portraits and both scores stay visible. The assistant ignores black bars and locates the table and the side controls independently.

Choose the match strategy manually. **Dealer · Opening book** uses the offline book when the opening and subsequent cards match; no seed is displayed. **Player · General strategy** uses tactical analysis. **Tenno · Try to lose** is opt-in and off by default. Use it only with another consenting Tenno. It shows legal moves aiming for a loss, with no probability estimates or voice tips in this mode. The outcome still depends on the cards and on how the other player plays.

If the dealer book has no matching move, a confirmed position still gets a labeled general recommendation. An unclear card, score or turn hides both kinds of advice until confirmed.

Each board slot can be empty, hold a Joker, or hold an ordinary card whose rank is fixed by the slot. The assistant combines the scores for all ordinary ranks on the board. It still reads individual ranks in both hands and waits when the image is unclear.

If a single board slot previously read as an ordinary card now looks like a Joker, the assistant checks it again. Five consecutive fresh readings with at least 90% Joker confidence can correct the old value if the card counts and remaining moves are valid. An ordinary card you set manually is protected for that match.

The assistant targets 20 frames per second and slows recognition under sustained load. During a match, two clear, matching frames can confirm a change. New matches, Joker or lock changes, and conflicting readings need additional checks.

When a play, trade or score change contradicts a tip, the assistant clears the tip and stops speaking. While confirming a change, it requests a fresh frame after roughly 150 ms without an update. Delivery depends on the browser and the shared window.

When supported, one worker captures and reads the latest frame while a second calculates the next move. The panel shows the confirmed cards immediately and discards pending tips when the position changes.

A single refresh arriving ahead of the normal stream no longer triggers a channel switch. The assistant attempts recovery if frames stop arriving. If stream transfer fails, capture continues in the window or through a backup video.

Enable **Diagnostics** to see the capture method, channel switches, source and received frame rates, longest check interval, time spent drawing, reading cards and searching for a move, and time since the latest reading and confirmation. Total recognition time includes worker communication and excludes the move search. The source rate comes from browser track statistics when available. A rising confirmation age while readings continue means the position is still being checked.

### Language

The assistant starts in Simplified Chinese if your browser is set to Chinese, and in English otherwise. Switch with **EN / 中** in the top bar. The assistant remembers your choice and uses it for tips, voice prompts and new reviews.

### Saved reviews

With **Auto-record** on, a brief interruption near the end of a match saves a draft in the browser. When the result screen appears, the assistant updates the same review with the confirmed scores. Unconfirmed final scores and opponents stay unknown. If you start another match or stop sharing, the assistant also saves unfinished matches with at least three recorded steps.

The latest 40 reviews stay in the browser. Open **Edit cards and view reviews** to download each review as `.md` or `.json`. If you use **Link folder**, the assistant writes both files to that folder when it finalizes the review. **Save match** creates a separate copy and downloads the `.md` immediately if no folder is linked.

## Privacy

- Everything runs on your computer. The extension makes no network requests and uses local `storage` for your reviews and language choice. Your browser asks you which window to share and which folder to write to if you choose to link one.
- Screen frames are looked at in memory and thrown away. Screenshots are never saved.
- It doesn't touch Warframe in any way: no memory reading, no file changes, no keyboard or mouse automation. You make every move yourself.
- Use strategy assistance only where the rules and other participants allow it. The optional practice mode requires both players’ agreement.

## Known limits

- Automatic detection of whose turn it is and of the result screen was built with the Chinese game client. In other game languages, card and score reading should still work, but turn and result detection may be less reliable. Click a card or score to correct it.
- **Pin on top** requires picture-in-picture support. If the button is disabled, use the regular assistant window.
- After 1.2 seconds without a new frame, the assistant tries another capture method on the same share. It can switch sooner if the shared window responds but the active reader stalls. If backup video freezes, it rebuilds the direct reader. If the warning persists, make sure the game is visible and select its window again.
- The odds are estimates. A win counts as 1, a draw as ½, and a loss as 0. An estimate of 50% can include a draw or a mix of wins and losses.

## For developers

```bash
node tests/verify_all.mjs
```

This runs offline with Node 22.7 or newer. It checks strategy, the examples in `tests/golden-vectors.json`, match tracking and review export, both languages, capture recovery, manual corrections, and the extension package.

With FFmpeg installed, run `node tests/vision.mjs` to check cards, scores, turns and results. The 16:10 and 21:9 tests rearrange the two demo screenshots into 1920×1200, 2560×1600, 2560×1080 and 3440×1440 frames. Both aspect ratios still need verification with native game captures.

```
extension/            the extension you load in the browser
  manifest.json
  _locales/           name and description for the browser's extension page (en, zh_CN)
  app.html, app.css, app.js, background.js
  src/                recognition, rules, search, recorder, i18n
  assets/             bundled recognition models
tests/                regression tests and golden vectors
docs/media/           screenshots and demo cover images
```

Game logic and the golden vectors use stable internal identifiers. Everything the player reads goes through `extension/src/i18n.js`, so adding a language means adding one dictionary.

## Disclaimer

Portau Assistant is an independent fan project. It is not affiliated with, endorsed by, or sponsored by Digital Extremes. Warframe is a trademark of Digital Extremes Ltd. Use it at your own discretion.

## License

[MIT](LICENSE) © 2026 SadWood


## Acknowledgment

Thanks to [Portau Lens](https://github.com/furyth666/portau-lens-public) for the reference work on dealer card order.
