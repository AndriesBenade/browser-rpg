# Browser-RPG

Offline-capable, browser-based modular tabletop RPG engine with five built-in campaigns:

| Campaign | Tone | Currency |
| --- | --- | --- |
| **The Wayfarer's Proving: First Steps** | Warm, compact guided tutorial adventure | Coins |
| **The Northern Realms** | Nordic open-world highland saga | Silver Crowns |
| **The Ashen Ledger: Frontier of the Toll** | Expansive original dark fantasy of debt and ash | Silver Tallies |
| **What Remains of Vermin Black** | Intimate psychological horror and mystery | Tokens |
| **Too Far Past the Shore** | 1928 New England cosmic horror investigation | Dollars |

## Quick Start

* **Play offline:** open `index.html` in any modern browser. All campaign data and maps are embedded.
* **Play through a local server:** run `python server.py` and open `http://localhost:8000/index.html`.
* **Install build tools (once):** `npm install`

## Everyday Commands

| Command | What it does |
| --- | --- |
| `npm run sync:embedded` | Repack the offline bundle inside `index.html`. Run after editing anything under `content/`. |
| `npm test` | Run all 10 test suites and verify the offline bundle matches `content/`. |
| `npm run test:browser` | Real-browser smoke test (needs Playwright installed). |
| `npm run build` | Minified standalone release in `dist/`, tested after building. |
| `npm run build:web` | Smaller hosted release in `dist/` (no offline bundle, adds Cloudflare headers). |
| `npm run deploy` | `build:web`, then deploy `dist/` to Cloudflare Workers Static Assets. |

## Folder Organization

* `index.html` - the complete game engine (UI, rules, combat, crafting, magic, maps and the embedded offline bundle).
* `content/` - campaign manifests, world data and `map.svg` artwork. **Edit text here**, then run `npm run sync:embedded`.
* `tests/` - unit, behaviour, campaign, combat, magic and browser tests.
* `scripts/` - bundle packer (`sync-embedded-content.js`) and release minifier (`build-release.js`).
* `scripts/generator/` - one-time world generators. **Re-running them overwrites hand-edited content and text.**
* `documentation/` - architecture, content schema, authoring templates (`templates/`) and campaign planning (`planning/`).
* `schemas/` - JSON Schemas for campaign manifests and content packs.
* `src/` - standalone `EventBus.js` module. The game does not load it; engine events are handled inside `index.html`.
* `DEVELOPER_NOTES.md` - chronological engineering hand-off log, newest first.

## Writing Conventions

* Keep every ID unchanged: saves and quests depend on them.
* Do not use Unicode em or en dashes in content.
* Location, creature and character `appearance` text must be at least 160 characters.
* Match each campaign's voice (see the tone column above).
* Mortar ingredient names can be set per campaign with `minigames.mortar.herbs` in `campaign.json`.
