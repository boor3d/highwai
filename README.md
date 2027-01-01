# highwAI

A VS Code chat panel that sends each prompt to **Claude Code** or **Codex**, whichever route fits the task. It drives the real `claude` and `codex` CLIs in headless mode, so it uses the logins and subscriptions you already have. No API keys.

## How it works

```
your prompt ──► rubric reading ──► match against every model ──► claude -p --model … --effort …
               (what it needs)     (benchmarks + what you taught)   codex exec -m … -c model_reasoning_effort=…
```

In the default `adaptive` mode, Auto chooses among **every** Claude Code and Codex model **at every reasoning effort** (low to max), about 60 options:

1. **Read the task.** Claude Haiku scores the prompt 0–3 on seven scales: coding, multi-step tool work, visual (UI, images, 3D, shaders…), reasoning difficulty, how much speed matters, how open-ended the request is, and what a mistake would cost. Every level has a definition and examples, so the same prompt gets the same score. Haiku only fills in the scores; the choice itself is the formula in step 3. It starts while you type, so it is usually ready when you press Enter. If it takes more than 1.5 seconds after that, word lists and the shape of the request (a question, a bug report, a tiny edit, a sweeping change…) decide instead. Simple look-only commands (`ls`, `git status`, `cat package.json`) and greetings skip it. It runs through your Claude Code login. With `rubric: keywords`, word lists do it instantly instead.
2. **Profile every model at every effort.** Each option gets scores on the same dimensions: intelligence, coding, agentic, visual, speed. They come from [Artificial Analysis](https://artificialanalysis.ai/), which benchmarks each model at each effort: its Intelligence Index, output speed and time to first answer. The free data has no Coding or Agentic Index, so those are built-in estimates that move halfway with the measured intelligence. Visual skill has no free benchmark either, so it is a built-in estimate. Without a key, everything uses built-in estimates. Override any number with `modelProfiles`.
3. **Match.** Each option's fit is how well its strengths cover what the task needs, quality first:
   - Capability above what the task needs counts for a quarter. An easy question gains little from the strongest model at max; a hard one gains from all of it.
   - Speed always counts 5%, plus up to 30% more as far as the task says speed matters. So a higher effort has to buy real quality to be worth its wait. Waits under about 5 seconds count as instant. On long multi-step work, which takes minutes either way, speed counts up to 60% less.
   - High stakes (production, payments, deleting data) ask for a stronger model even when the work is easy, make speed count up to half less, and switch off trying other options. Open-ended requests ask for somewhat more thinking. Ordinary work is unaffected by both.
   - Plan usage breaks near-ties: the benchmark's cost per task, compared within each harness (Claude and Codex plans are separate budgets), can cost a heavy option up to 2 points.
   - **Good enough.** On easy, low-stakes prompts, Auto takes the option that uses the least of your plan among those within 3 points of the best (after learning), if it saves at least a fifth. Usage is the benchmark's cost per task, compared across all models. "Add unit tests for the date utils" goes to Sol instead of Astra: 1.3 points behind, 2.6× less usage. It never applies when the task takes real thinking, a mistake would be costly, the job is very large, the look is the point, the request has no concrete target, or only word lists read the prompt. Models and efforts you pick yourself are left alone. If you redo a light pick or rate it down, similar prompts move back to a stronger model. `goodEnough` sets the points; `0` turns it off.
   - Nothing above `maxEffort` (default `xhigh`) is picked unless you ask for it.

   On real data this gives, for example: a quick question → a fast model at low or medium; a real bug → high; an architecture question → xhigh (max when allowed and nothing is in a hurry). The line under each model name says why in plain words. `/why` (or **Why?** in the panel) shows how the task was read, the closest options with their fit, wait and usage, and what one level higher would add.
4. **Learn.** What you do afterwards adjusts the ranking. See [Learning](#learning).
5. **Fall back.** If a model turns out not to be available to you (plan, credits, access), the turn moves to the next-best model by itself, and Auto skips that model for a week.

**Checking the reader.** `test/rubric-prompts.csv` holds 40 prompts with the scores they should get. Correct any you disagree with, then run `node test/rubric-eval.js` to see how close the reader comes (`--models haiku,sonnet` compares two). On the 20 prompts not used for tuning (December 2026), Sonnet matched more scores than Haiku (83% vs 72% on the first five scales) and landed on the exact model and effort more often (78% vs 65%). But the picks that differed were near-ties: both lost under 0.3 points of fit on average. Sonnet was also 0.3 seconds slower, so Haiku is the default. `classifierModel` changes it.

**Benchmarks key.** The Artificial Analysis API is free but needs a key. Create one at [artificialanalysis.ai/data-api](https://artificialanalysis.ai/data-api), then run `highwai aa-key` or **highwAI: Set Artificial Analysis API Key**. It is stored in `~/.config/highwai/credentials.json` (mode 600), or set `ARTIFICIAL_ANALYSIS_API_KEY`. The data is cached locally and refreshed daily. If a model's score stops being published, highwAI keeps the last one, adjusted when the index changes scale; `highwai models` shows its date. Only your key goes to Artificial Analysis; your prompts never do. Benchmark data: Artificial Analysis (artificialanalysis.ai).

- **Shortcuts.** The three lanes stay as shortcuts: `@code` (Claude Opus), `@visual` (Codex Astra), `@quick` (Claude Sonnet). Edit them under **Settings → highwAI → Routes**.
- **Routing modes.**
  - `adaptive` (default): rubric, benchmarks and learning over every model, as above.
  - `rules`: the three lanes by keyword only. Instant, uses no model, no learning.
  - `ai`: the three lanes, with Claude Haiku picking one for every prompt.
- **Overrides.** Start a prompt with `@claude`, `@codex`, `@<lane>`, or any model: `@terra`, `@luna`, `@haiku`, `@gpt-6.2-sol`. A family name means its newest model. The dropdown lists Auto, the lanes, then every model. Codex's list is read from the Codex CLI's own model cache, so new models appear on their own. `excludeModels` keeps Auto away from models you don't want it to pick.
- **Effort.** With a model picked but no effort, Auto still picks the effort. To set it yourself:
  - `@opus:max` for a model at an effort, or `!high` anywhere in a prompt for that effort on whichever model Auto picks.
  - The effort dropdown next to the model dropdown in the panel; `/effort high` or `-e high` in the terminal; `/route opus:max` or `-r opus:max` to pin both.
  - Say **"think harder"** (or "be more careful", "dig deeper"…) after a reply: the same model runs again one effort up.
- **Follow-ups stay put.** A short prompt that continues the last one, like "ok do it" or "try again", stays on the previous model. A short prompt that starts something new ("orders vanish after a refresh") is read and routed on its own; if it can't be read in time, it stays put too.
- **Sessions.** Each harness keeps its own native session, resumed every turn, so Claude and Codex each have their full history. When the route switches harness, the turns that harness missed go along with the prompt as context.

## Learning

One shared model learns corrections on top of the benchmark fit, per need: how this model, its family (Astra, Sol, Opus…) and its harness actually do for you on coding, visual, multi-step and hard work, plus the words you use. It learns effort the same way: per kind of work, per model family, and per word ("carefully", "quick"). Lessons carry over to similar tasks and to related models, including new ones, without spilling onto unrelated work: if you keep redoing 3D work on Terra, 3D prompts move to Terra, while UI styling and coding stay where they were. On day one it follows the benchmarks.

Most turns go fine whichever model ran them, so an uneventful turn says little about the model. Auto learns how often things go well for you in general, and credits or blames a model only for what stands out. One bad rating moves similar work by a few points; a clear change of model usually takes two.

**What it learns from**, strongest first:

| Signal | Means |
|---|---|
| You pick the better of two answers with `/compare` | the winner good, the other bad |
| You rate a reply (`+`/`−` in the terminal, ▲/▼ in the panel) | good / bad |
| You redo the prompt on another model (`@terra try again`) | the first model was bad, the second one is a candidate |
| You say "think harder", or redo it at a higher effort (`!xhigh`) | that effort was too low for this kind of work. Taught as an effort lesson only, so the model itself isn't blamed |
| You stop a run | bad |
| Your next message says it's wrong ("no, that broke…") or says thanks | bad / good |
| You ask the same thing again | bad |
| You force a model or effort Auto wouldn't have picked | yours good, Auto's pick bad |
| You move on to something new | mildly good |

**Trying other options.** On up to 15% of prompts, Auto tries an option other than its top pick (`learning.explore`). Which one depends on how plausible it is: a near tie, or a model whose gap to the best is small enough that estimate error could explain it. Each option knows how much of its fit rests on benchmarks (±2 points) or on built-in estimates (±5 to 8), and that doubt shrinks as your own outcomes for it come in. Models clearly behind are never tried. The reply says so: "trying opus · high: gpt-6.3-astra leads by 3 pt, mostly on estimates". Old outcomes fade with a 60-day half-life, so it follows you as your habits change.

**Compare.** `/compare <prompt>`, in the terminal or the panel, runs the best option and the strongest other model on the same prompt at the same time. It prefers the other harness when that is within 5 points. You pick the better answer (`1`/`2`/`=` in the terminal, buttons in the panel), the strongest lesson Auto gets. Both run read-only (Claude in plan mode, Codex in a read-only sandbox), so neither changes files. The chat continues on the one you pick: ask it to apply its changes. A compare uses both plans for that prompt.

**Tokens.** The line under each reply counts that reply only: new input, cached input (cheaper and faster) and output. Most of the input is the harness's own instructions and tools, sent with every model call, so even `ls` shows thousands.

**Seeing it.** `/why` (or **highwAI: Why This Model?**) shows the rubric reading, the top models with their fit, learned adjustment and capability numbers, and where each number came from. `/models` or `highwai models` lists every model's profile. `/stats`, `highwai stats` or the graph icon on the panel show per-model quality, ratings, aborts and redos.

**Privacy.** Everything stays on your machine in `~/.local/state/highwai/`: the learning log `learn/events.jsonl` and its snapshot, and the benchmark cache `aa-benchmarks.json`. Prompts are stored only as hashed features, never as text. The AI reading sends the prompt to Claude through your own Claude Code login, as any prompt you send does. The CLI and the VS Code panel share all of it. `highwai forget` (or **highwAI: Forget Learned Routing**) deletes the learning. Set `learning.enabled` to `false` to stop recording.

## Install

```bash
code --install-extension highwai-0.1.0.vsix
```

Or in VS Code: Extensions view → `…` → **Install from VSIX…**. The router icon appears in the activity bar. `Cmd+Alt+R` opens the panel. `Cmd+Alt+L` (or right-click → **Add Selection to Chat**) puts the selected code into the composer.

## Command line: `highwai`

The same router in your terminal, with the same routes, handoff and sticky follow-ups.

```bash
highwai                                  # interactive, like `claude` / `codex`
highwai "fix the flaky login test"       # interactive, starting with this prompt
highwai -p "explain src/cache.ts"        # one-shot: print the reply and exit
git diff | highwai -p "review this"      # piped input is appended to the prompt
highwai -c                               # continue the last chat in this folder
highwai --which "make the navbar pop"    # show the reading and ranking, don't run it
highwai -r visual                        # pin a route for the whole session
highwai -r terra                         # …or any model
highwai -r opus:max                      # …at a set effort
highwai -e high                          # pin the effort, Auto picks the model
highwai models                           # list every Claude and Codex model
highwai -p --json "…"                    # stream events as JSON Lines
highwai stats                            # what the router has learned
highwai rate good                        # rate the last turn in this folder (handy after -p)
highwai forget                           # wipe what it learned (asks first)
highwai aa-key                           # set the Artificial Analysis key (benchmarks)
highwai models --refresh                 # re-fetch benchmarks now
highwai models --clear                   # let Auto use models it set aside again
```

Interactive mode shows where a prompt will go as you type. Tab completes `/commands` and `@routes`. Esc or Ctrl+C stops a run, and pressing Enter during a run queues the prompt. After a reply, pressing `+` or `-` on the empty prompt rates it. Type `/help` for the commands (`/new`, `/route`, `/effort`, `/compare`, `/routes`, `/models`, `/mode`, `/why`, `/stats`, `/config`, `/exit`). A line ending in `\` continues on the next line, and pasted multi-line text is sent as one prompt.

Settings live in `~/.config/highwai/config.json`. Run `highwai config` to create it with the defaults. Its keys mirror the VS Code settings: `routes`, `routingMode`, `goodEnough`, `classifierModel`, `stickyFollowUps`, `shareContextAcrossHarnesses`, `rubric`, `maxEffort`, `excludeModels`, `modelProfiles`, `learning`, `explore`, `claudePath`, `claudePermissionMode`, `codexPath`, `codexSandbox`. Anything you leave out uses the default. Chats are saved per folder under `~/.local/state/highwai/` so `-c` can pick them up.

Install it from this folder with `npm run install-cli`. That copies it into your global npm packages, so it keeps working if this folder goes away.

## Requirements

- Claude Code CLI, logged in (`claude` on PATH, or set `highwai.claude.path`)
- Codex CLI, logged in. If it is not on PATH, the extension uses the copy bundled with the ChatGPT VS Code extension or the ChatGPT app. You can also set `highwai.codex.path`.

## Permissions

The panel can't answer permission prompts mid-run, so:

- **Claude Code** runs with `highwai.claude.permissionMode` (default `acceptEdits`): file edits go through, and anything else that would ask is denied. Use `auto` to let Claude Code's classifier approve safe commands.
- **Codex** runs with `approval_policy=never` inside `highwai.codex.sandbox` (default `workspace-write`). Commands outside the sandbox fail instead of asking.

## Develop

```bash
npm install
npm run compile      # or: npm run watch, then F5 in VS Code
npm run package      # builds highwai-0.1.0.vsix
```

`test/preview.html` renders the panel in a plain browser with a replayed conversation, for UI work.

`npm test` runs offline tests of routing and learning. `node test/routing-eval.js` measures routing quality offline: new tasks in a running chat, follow-ups, prompts read by word lists, and simulated users who are content, unlucky or picky. It uses made-up benchmarks, so compare two builds (`--lib <other out dir>`) rather than reading its numbers as real-world quality.

## Copyright

Copyright © 2026 Brad Powell. All rights reserved. See [LICENSE](LICENSE).

highwAI is an independent project, not affiliated with Anthropic, OpenAI or Artificial Analysis. Their names and products belong to them.
