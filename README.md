# Claude Studio

Notion-style AI inside Obsidian, powered by the agent CLI you already use: **Claude Code**, **OpenAI Codex** or **Google Gemini CLI**. It runs with the CLI's own login (your Claude, ChatGPT or Google plan), so there is no API key to configure. The CLI runs with the vault as its working directory, so the vault's `CLAUDE.md`, `AGENTS.md` or `GEMINI.md` shapes every answer.

Desktop only. It needs one of these installed and logged in: [Claude Code](https://code.claude.com/docs), [OpenAI Codex CLI](https://developers.openai.com/codex) or [Gemini CLI](https://github.com/google-gemini/gemini-cli). Pick it in **Settings → Claude Studio → Agent**.

**Interface languages:** English, 简体中文, 日本語, 한국어, Español, Deutsch, Français, Português (Brasil), Русский and Italiano, following Obsidian's language setting. A translation that reads wrong? [Open an issue](https://github.com/perezamadorluisenrique-gif/claude-studio/issues/new/choose) with the text and what it should say.

![Claude Studio inline card under the selected text](https://raw.githubusercontent.com/perezamadorluisenrique-gif/claude-studio/main/docs/screenshot.png)

## What it does

| | |
|---|---|
| **AI palette** | Type a prompt or pick an action. The context Claude will see shows up as chips (selection, around cursor, note, project hub, linked notes, snap range, profile), and you can switch each one off. `Tab` sends the question to the vault chat instead. |
| **Inline card** | Answers stream into a card under your text. `Enter` replaces (or inserts), `Shift+Enter` does the other, typing in the box refines the answer, `Alt+R` retries and `Esc` discards. Accepted edits are normal editor changes, so `Ctrl+Z` undoes them. |
| **Link checker** | Any `[[link]]` in an answer that points to a note that doesn't exist is flagged before you accept, with a one-click *Unlink them*. |
| **Selection toolbar** | Appears when you select text. It shows *Ask Claude* plus every action with `bubble: true`. |
| **Ghost text** | *Continue writing* streams a suggestion in grey at the cursor. `Tab` accepts it; typing or `Esc` dismisses it. |
| **Chat panel** | Asks questions about the vault and, if you want, changes notes. The agent searches and reads your notes and cites them as `[[links]]` you can click. Conversations resume per chat. Sibling vaults (Settings) can be searched read-only and are cited with `obsidian://` links. |
| **Agent edits you approve** | By default the chat's agent never writes a file: it proposes each change, you see a diff, and only **Accept** writes it (each accepted change is in History and can be undone). Switch to *Edit directly* and the agent edits with its own tools instead: your notes are snapshotted before the turn, the turn lists every file it added, changed or deleted, and **Revert all** puts them back. Or keep the chat *Read only*. |
| **Three agents** | Claude Code, OpenAI Codex CLI and Google Gemini CLI, each with its own path, *Detect* and *Test*, its own fast/write/chat models and its own *Use my subscription* switch. Actions written for Claude (`model: haiku`) keep working on the others. |
| **Whole-note actions** | Rewrites always go through a diff view first and are applied as a minimal edit, so undo, folds and scroll position survive. |
| **History** | Logs every run with model, time and cost. Applied changes keep before/after snapshots, so you can **revert** them from the panel. |
| **Usage limits** | Your current 5-hour session and weekly usage as two bars, with when each one resets. The status bar shows the session percentage; click it for the full view. It updates after every run at no extra cost, and *Check now* sends one tiny request. Claude Code only: the other CLIs don't report their limits. |
| **Vault tools** | Suggest tags/categories (from your existing vocabulary only) · Extract selection to a new note · Recap today / last 7 days · Carry open tasks into today's daily note · Create a Base from a description · Send tasks to the project hub · Project status from the hub and related notes. |
| **Clippings** (opt-in) | New notes in `Clippings/` get a `summary` property. |

## Actions and profiles are notes

On first run the plugin creates `Templates/AI/` (configurable):

- `Actions/*.md`: one action per note. The frontmatter sets `scope`, `output`, `model`, `tools`, `icon`, `group`, `bubble` and `index`, and the body is the prompt. Available variables are `{{selection}}`, `{{cursor}}`, `{{note}}`, `{{title}}`, `{{path}}`, `{{tags}}`, `{{hub}}`, `{{snap}}`, `{{today}}` and `{{input}}`. Any context the prompt doesn't use is attached at the end.
- `Profiles/*.md`: extra instructions picked by the active note's `match_tags`, `match_folders` and `match_categories`. A profile with no rules is the fallback.
- `Cómo funciona.md`: the full reference.

Edits reload instantly, and every action also becomes a command you can bind to a hotkey.

## Privacy

*Never send these notes* (paths, names, folders) and *never send notes with these tags* are enforced twice with Claude Code:

1. The plugin never puts those notes into the context it sends.
2. Every CLI call receives them as `--settings` deny rules for `Read`/`Edit`.

The second layer matters for sibling vaults: a vault's own `.claude/settings.json` only applies when the CLI runs inside that vault. This was tested: without the plugin's rules, a cross-vault search returns a note the deny list names; with them, it doesn't.

**With Codex or Gemini CLI only the first layer applies.** Those CLIs can't take per-run deny rules, so the plugin still never sends excluded notes itself and the chat asks the agent not to open them, but the agent's own file tools could read them. Settings and the chat say so when you have exclusions. Use Claude Code if that matters. Codex and Gemini also never get sibling vaults as extra writable folders, and in the chat's review mode they run read-only (Codex `--sandbox read-only`, Gemini `--approval-mode default`, which refuses edits when nothing can ask).

## For other plugins and scripts

```js
const cs = app.plugins.plugins["claude-studio"].api;
await cs.run("Three title ideas for: " + tp.file.title);   // Templater
await cs.runAction("resumir-nota");
cs.ask("¿Qué tengo pendiente?");
```

URIs:

- `obsidian://claude-studio?do=chat&prompt=…`
- `obsidian://claude-studio?do=palette`
- `obsidian://claude-studio?do=usage`
- `obsidian://claude-studio?do=recap&days=7`
- `obsidian://claude-studio?do=run&action=Resumir%20nota&file=Notes/X.md`

## Requirements and disclosures

- **Desktop only.** The plugin starts the agent's command-line program (`claude`, `codex` or `gemini`) on your computer, which Obsidian on mobile cannot do.
- **Install and log in to your agent first.** Run `claude`, `codex` or `gemini` once in a terminal. The plugin looks for it in the usual install locations, or you can set the path in its settings.
- **Your notes leave your computer.** What you send (the selection, the note around the cursor, linked notes, or what the agent reads while answering in the chat) is processed by the agent's provider through its CLI: Anthropic for Claude Code, OpenAI for Codex, Google for Gemini CLI, under the terms of your own plan with them. The plugin has no server of its own and no telemetry; it makes no network requests itself.
- **Cost.** Runs use your plan's limits with that provider; the history shows what each run took (cost only where the CLI reports it).
- **Why it uses Node.js modules, and exactly what for.** The plugin's whole job is to run your own agent program, so it needs things Obsidian's API doesn't offer. Each use is listed here:
  - `child_process` (shell execution): starts the agent's command-line program (`claude`, `codex` or `gemini`) for each run (`spawn`, no shell except for a Windows npm `.cmd` shim, whose arguments are then quoted), with the prompt written to its standard input. It also asks it for `--version` when you press *Test*, looks for it with `where <name>` (Windows) or `sh -lc "command -v <name>"` (macOS/Linux) when you press *Detect* or when the path is empty at startup, and runs `taskkill` on Windows to stop a run you cancel.
  - `fs` (direct filesystem access), only for these reads, none of them in your vault: checking that the agent program exists at its usual install paths and, for a Windows `.cmd` shim, reading that one small file to find the real `.exe`; and reading Obsidian's own `obsidian.json` to list your other vaults for the *Sibling vaults* setting. The plugin never writes outside your vault through `fs`; vault notes are always read and written through Obsidian's API.
  - Environment and system information (`os.homedir()`, `process.platform` and the `HOME` and `APPDATA` variables): only to build those install and `obsidian.json` paths per operating system. Nothing is sent anywhere or used to identify you. The CLI process also receives a copy of your environment (so it finds its own login and `PATH`), minus that agent's API key variables when *Use my subscription* is on: `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` for Claude Code, `CODEX_API_KEY` and `OPENAI_API_KEY` for Codex, `GEMINI_API_KEY` and `GOOGLE_API_KEY` for Gemini CLI.
- **Vault listing.** The plugin lists your notes to find the ones that link to the note you're working on, to match project hubs and profiles, to suggest tags, folders and properties, and to find your Actions and Profiles notes. File paths stay on your computer unless a note you chose as context is sent.
- **Snapshots for direct edits.** Only when the chat is set to *Edit directly*: before each turn the plugin reads your text files through Obsidian's API (up to 50 MB in total, smallest first) and keeps them in memory, so it can show and revert what the agent changed. The before/after of each changed file is saved in the plugin's `history.json` in your vault, like every other applied change; nothing is sent anywhere. Files over that budget, binary files and anything outside the vault or in hidden folders can't be reverted, and the turn says so.
- **Clipboard.** Only when you press a *Copy* button on an answer; the plugin never reads the clipboard.
- **No default hotkey.** *Open AI palette* has no shortcut so it can't clash with yours. Assign one in **Settings → Hotkeys** (search "Claude Studio"); every action is also a command you can bind.
- **Nothing is changed without you.** Answers are inserted only after you accept them, whole-note rewrites and the chat's proposed changes go through a diff first, and every applied change can be reverted from the History panel. The one exception is the chat's *Edit directly* mode, which you turn on yourself: the agent writes with its own tools, and each turn can be reverted at once.

## Installation

In Obsidian, open **Settings → Community plugins → Browse** and search for "Claude Studio".

## Development

```
npm ci
npm run lint
npm test             # unit tests for the pure helpers (Node ≥ 22.18)
npm run build        # tsc + esbuild → main.js
```

Code map:

- `src/agents.ts`: one adapter per agent CLI (Claude Code, Codex, Gemini CLI): arguments, API key variables, install paths and the parser of its JSON stream. Adding an agent is one more adapter
- `src/runner.ts`: the one place a CLI is started (stdin prompt, Windows `.cmd` shim, cancel)
- `src/edits.ts`, `src/agent-edits.ts`: the chat's proposed changes (parse, apply, review with a diff) and direct-edit turns (snapshot, list, revert)
- `src/core.ts`: exclusions and deny rules, model aliases, status
- `src/context.ts`: chips and prompt assembly
- `src/library.ts`: actions and profiles
- `src/actions.ts`: output routing
- `src/editor/*`: CodeMirror card, ghost text and bubble
- `src/ui/*`: palette, chat, history, usage limits, diff and result modal
- `src/usage.ts`: last usage-limit snapshot from the CLI (`rate_limit_event`), saved to `usage.json`
- `src/icon.ts`: the plugin's own burst icon
- `src/features.ts`: vault tools
- `src/integrations.ts`: clippings, API and URI

## More plugins by Siulved54

| Plugin | What it does | Source |
| --- | --- | --- |
| [Shared Blocks](https://obsidian.md/plugins?id=shared-blocks) | Write a block of text once and reuse it in any note. Edit the source and every reference re-renders live. | [shared-blocks](https://github.com/perezamadorluisenrique-gif/shared-blocks) |
| [Text Case and Cleanup](https://obsidian.md/plugins?id=text-format) | Change case, make camelCase or slugs, sort lines and remove duplicates, and repair text pasted out of a PDF, without touching code or URLs. | [text-format](https://github.com/perezamadorluisenrique-gif/text-format) |
| [Typography as You Type](https://obsidian.md/plugins?id=typography-as-you-type) | Curly quotes, dashes and ellipses as you type, kept out of code and maths, with Backspace to take one back. | [smart-typography-plugin](https://github.com/perezamadorluisenrique-gif/smart-typography-plugin) |
| [Section Numbering](https://obsidian.md/plugins?id=section-numbering) | Number headings as an outline (1, 1.1, 1.2) and keep every link to them working when they renumber. | [section-numbering](https://github.com/perezamadorluisenrique-gif/section-numbering) |
| [Spreadsheet to Table](https://obsidian.md/plugins?id=spreadsheet-to-table) | Paste cells from Excel or Google Sheets as a Markdown table with a real header, insert CSV files, and copy tables back out. | [spreadsheet-to-table](https://github.com/perezamadorluisenrique-gif/spreadsheet-to-table) |
| [Hybrid Line Numbers](https://obsidian.md/plugins?id=hybrid-line-numbers) | Relative and hybrid line numbers for Vim-style jumps, where a folded section counts as one line. | [hybrid-line-numbers](https://github.com/perezamadorluisenrique-gif/hybrid-line-numbers) |
| [List Item Callouts](https://obsidian.md/plugins?id=list-item-callouts) | Colour a single list item as a callout by starting it with a character such as `&`, `!` or `?`. | [list-item-callouts](https://github.com/perezamadorluisenrique-gif/list-item-callouts) |
| [Folder Counts](https://obsidian.md/plugins?id=folder-counts) | See how many notes or files each folder holds, right in the file explorer, with a vault total and folder exclusions. | [folder-counts](https://github.com/perezamadorluisenrique-gif/folder-counts) |
| [Note Reading Time](https://obsidian.md/plugins?id=note-reading-time) | Reading time of the current note or your selection in the status bar, optionally saved to a property. | [note-reading-time](https://github.com/perezamadorluisenrique-gif/note-reading-time) |
| [Task Rollover](https://obsidian.md/plugins?id=task-rollover) | Roll unfinished tasks from your last daily note into today's when it is created, with a real undo. | [task-rollover](https://github.com/perezamadorluisenrique-gif/task-rollover) |
| [Zoom Into Section](https://obsidian.md/plugins?id=zoom-into-section) | Zoom into a heading or list item to see only it and its contents, with a breadcrumb bar to climb back out. | [zoom-into-section](https://github.com/perezamadorluisenrique-gif/zoom-into-section) |
| [Link Title on Paste](https://obsidian.md/plugins?id=link-title-on-paste) | Paste a web address and get a Markdown link with the page's title, fetched in the background and undone in one step. | [link-title-on-paste](https://github.com/perezamadorluisenrique-gif/link-title-on-paste) |
| [Update Radar](https://obsidian.md/plugins?id=update-radar) | Checks your installed community plugins for updates in the background, shows what changed, and flags the ones that look abandoned. | [community-update-checker](https://github.com/perezamadorluisenrique-gif/community-update-checker) |
| [Dataview to Bases](https://obsidian.md/plugins?id=dataview-to-bases) | Convert Dataview queries into Bases blocks, and see which queries in your vault can be converted. | [dataview-to-bases](https://github.com/perezamadorluisenrique-gif/dataview-to-bases) |
| [Line Editing Commands](https://obsidian.md/plugins?id=line-editing-commands) | Duplicate, join, sort and reverse lines, insert blank lines and jump to a line number, with multi-cursor support. | [line-editing-commands](https://github.com/perezamadorluisenrique-gif/line-editing-commands) |
| [Note Mover Rules](https://obsidian.md/plugins?id=note-mover-rules) | Move notes into folders by ordered rules on tags, properties, titles and paths, with a preview before any bulk move. | [note-mover-rules](https://github.com/perezamadorluisenrique-gif/note-mover-rules) |
| [Tab History](https://obsidian.md/plugins?id=tab-history) | Keeps each tab's back and forward history across restarts, and adds commands to move, maximize and close tabs. | [tab-history](https://github.com/perezamadorluisenrique-gif/tab-history) |
| [URL Cards](https://obsidian.md/plugins?id=url-cards) | Shows web addresses as cards with title, description and image, and reads existing cardlink blocks. | [url-cards](https://github.com/perezamadorluisenrique-gif/url-cards) |
| [Vim Config](https://obsidian.md/plugins?id=vim-config) | Loads a vimrc-style file from your vault so your key mappings and editor commands are ready when vim mode starts. | [vim-config](https://github.com/perezamadorluisenrique-gif/vim-config) |
| [Task Archive](https://obsidian.md/plugins?id=task-archive) | Moves completed tasks, with their sub-items, into an archive section or note. | [task-archive](https://github.com/perezamadorluisenrique-gif/task-archive) |
| [Revisit Later](https://obsidian.md/plugins?id=revisit-later) | Link the current note into a future daily note, with a date typed in plain English, so it comes back when you want to review it. | [revisit-later](https://github.com/perezamadorluisenrique-gif/revisit-later) |
| [Explorer Colors Plus](https://obsidian.md/plugins?id=explorer-colors-plus) | Color files and folders in the file explorer, with a palette, cascading to children, and import from File Color. | [explorer-colors-plus](https://github.com/perezamadorluisenrique-gif/explorer-colors-plus) |
| [Book Lookup](https://obsidian.md/plugins?id=book-lookup) | Create book notes from Open Library or Google Books, with cover images, ISBN search and Book Search compatible templates. | [book-lookup](https://github.com/perezamadorluisenrique-gif/book-lookup) |
| [Web Search Menu](https://obsidian.md/plugins?id=web-search-menu) | Search the web for selected text or the note title from the right-click menu, with engines you define. | [web-search-menu](https://github.com/perezamadorluisenrique-gif/web-search-menu) |
| [Word Lookup](https://obsidian.md/plugins?id=word-lookup) | Look up any word in a sidebar dictionary with definitions, phonetics, synonyms and antonyms, or create a note for it. | [word-lookup](https://github.com/perezamadorluisenrique-gif/word-lookup) |
| [Quick Translate](https://obsidian.md/plugins?id=quick-translate) | Translate the selection or a whole note into another language with no account, keeping links, code and front matter untouched. | [quick-translate](https://github.com/perezamadorluisenrique-gif/quick-translate) |
| [Dice Rolls](https://obsidian.md/plugins?id=dice-rolls) | Inline dice rolls you click to reroll, in Live Preview and Reading view, with full dice notation, a roll dialog and a roll history. Reads Dice Roller notes. | [dice-rolls](https://github.com/perezamadorluisenrique-gif/dice-rolls) |
| [Book Studio](https://obsidian.md/plugins?id=book-studio) | Turn notes into a print-ready paperback PDF and an EPUB 3, entirely on your device. | [book-studio](https://github.com/perezamadorluisenrique-gif/book-studio) |
| [Emoji Search](https://obsidian.md/plugins?id=emoji-search) | Insert emojis from a searchable picker or by typing a :shortcode. | [emoji-search](https://github.com/perezamadorluisenrique-gif/emoji-search) |
| [Inline TOC](https://obsidian.md/plugins?id=inline-toc) | Show a live table of contents inside any note with a toc code block, or insert a plain Markdown one. | [inline-toc](https://github.com/perezamadorluisenrique-gif/inline-toc) |

All of them are in the community directory: Settings -> Community plugins ->
Browse, then search for the name. Demos and install links for every one:
[the catalog](https://perezamadorluisenrique-gif.github.io/catalog/).

Follow new plugins and updates on X: [@luenpereza](https://x.com/luenpereza)
