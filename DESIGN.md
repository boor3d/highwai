# highwAI panel design

The VS Code panel shares the terminal's identity (monochrome, the ◆/◇ glyphs, the block logo, the scanner) but not its constraint: a terminal has one font, the panel does not. Reading long answers in a monospace font is tiring, and when everything is the same font and weight nothing stands out. This spec replaces the earlier "terminal in a webview" notes.

## Principles

1. **Prose is for reading, mono is for machines.** What people wrote or will read at length (the prompt, the answer) is set in the sans. What the tool did or decided (models, efforts, tool steps, timings, keys, code) is set in mono, smaller. A glance tells you which is which.
2. **One thing leads each block.** The prompt, then the model that took it, then the answer. Everything else (the reason, steps, timing, rating) steps back in size and contrast.
3. **Structure from space and rules, not boxes everywhere.** Turns are separated by the lane marking. Steps hang off a single vertical rail. Cards are used only where content is a separate object (your prompt, code, the composer, the boot cards).
4. **Monochrome, by contrast.** No hue. Emphasis comes from the ink scale, weight and inversion (white chip, black text) and is used sparingly: one inverted element per turn header at most.

## Type

| Role | Family | Size (at the 13 px default) | Weight | Ink |
|---|---|---|---|---|
| Prompt | sans | 14 | 500 | max |
| Answer prose | sans | 14, line height 1.6, at most 74 characters wide | 400 (strong 600) | ink |
| Headings in answers | sans | 17 / 15 / 14 | 650 | max |
| Model name in a turn header | sans | 13 | 600 | max |
| Reason under the header | sans | 12 | 400 | ink-2 |
| Harness chip, effort, steps, timings, keys, labels | mono | 11–12 | 400–600 | ink-2 to ink-4 |
| Section labels (SYSTEM, CONTROLS…) | mono, uppercase, tracked 0.14em | 11 | 600 | ink-3 |
| Code | mono | 12, line height 1.55 | 400 | ink |

- **sans** is the VS Code UI font (`--vscode-font-family`: SF Pro on macOS, Segoe UI on Windows).
- **mono** is the user's editor font (`--vscode-editor-font-family`), so code in the panel looks like code in their editor.
- All sizes are offsets from `--vscode-font-size`, so the panel follows the user's zoom and font-size settings.
- Uppercase only for short labels, never for sentences or headings in answers.

## Ink and surfaces

| Token | Dark | Light | Use |
|---|---|---|---|
| `--bg` | #0b0b0b | #fafafa | panel |
| `--surface` | #131313 | #f2f2f2 | cards: prompt, code, boot cards, composer |
| `--raised` | #1b1b1b | #ffffff | chips, keys |
| `--line` | #242424 | #e4e4e4 | card borders |
| `--line-strong` | #383838 | #cdcdcd | step rail, chip borders, lane markings |
| `--ink-max` | #f5f5f5 | #0a0a0a | prompt, model name, headings, inverted chips |
| `--ink` | #dcdcdc | #262626 | prose |
| `--ink-2` | #b4b4b4 | #454545 | reasons, secondary values, tool targets |
| `--ink-3` | #959595 | #5c5c5c | labels, meta |
| `--ink-4` | #848484 | #696969 | hints: the quietest ink a word may use |

**Contrast floor.** Every ink used for words is at least 4.5:1 against the panel and card surfaces, hints included. Quieter greys (`--line`, `--line-strong`) are for rules, rails and empty meter cells only. The terminal follows the same split: grey 243 and up for words, 236–239 for ornaments.

High-contrast themes raise `--ink-3`/`--ink-4` and the lines.

## Spacing

A 4 px base: 4, 8, 12, 16, 24. A turn has 16 above and below its lane marking; header to body 10; body blocks 8–12. Radius 6 for cards, 4 for chips, 8 for the composer.

## Anatomy of a turn

```
┌──────────────────────────────────────────┐
│ ❯ Fix the race condition in the cache    │  prompt card · sans 14/500
└──────────────────────────────────────────┘
[◆ CLAUDE]  opus  (high)                      chip mono · name sans 600 · effort mono
Hard coding task · best fit                   reason · sans 12 · ink-2
│ ◌ thinking                                  steps on one rail · mono 12
│ ● Read  src/cache/session.ts      1 line
│ ● $ npm test -- session           2 lines
Fixed. Two concurrent get() calls…            prose · sans 13/1.62
4.1s · 2.7k new · 26.1k cached · 98 out   + Good  − Bad  Why?    meta mono 11 · ghost buttons
━━━   ━━━   ━━━   ━━━                         lane marking
```

- Consecutive tool and thinking events collect on one rail, so a long run reads as one block of activity between pieces of prose.
- The working state is the terminal's scanner, then an uppercase mono label and a timer.
- The footer puts facts on the left and actions on the right. Actions are ghost buttons; a chosen one inverts.
- `/compare`: the second answer hangs under the first on its own rail, and each footer carries its pick button.

## Plain words

- The header reason is one short sentence: what kind of task it is, then what decided it. "Coding task · good enough, with 2.6× less usage than 6.3 Astra". No arrows, no scores.
- Numbers live behind **Why?**, which opens in the chat under its answer: how the task was read (three-step meters), the closest options as a table, and one or two sentences. It closes the same way.
- `/why` in the terminal shows the same data in the same order.

## Long runs and code

- Five or more steps fold to one line once the answer starts: "12 steps · 6 reads, 3 edits, 3 commands". A click opens them. Failed steps stay in view.
- Code is shaded without hue: comments step back (ink-3, italic), keywords step forward (max, 600), strings sit between. In diffs, additions are bright and removals are struck through.
- In the terminal, headings keep their case, tables are drawn in aligned columns, links show their target, and file reads show a line count instead of their first lines.

## Composer

A single card: the caret and input (sans 14), a route preview line (mono 11: where this prompt will go, and why), then a toolbar of mono chips (route, effort) and the send key. An effort pin inverts its chip, so a pinned effort is visible at a glance. Below the card: routing mode, what it has learned, and the keys, in mono 11 ink-4.

## Boot screen

The block logo (the one place the display treatment lives), a tracked mono tagline, a single sentence in sans saying what the panel does, then three cards (System, Shortcuts, Controls), each with a mono section label. Keys are shown as `kbd` chips with a sans description beside them.
