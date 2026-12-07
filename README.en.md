# dsh-feishu-mcp

[![DSH](https://img.shields.io/badge/DSH-DeepSeek%20Harness-blue?labelColor=555555&color=1f6feb)](https://github.com/deepseek-ai/deepseek-harness) [![Node.js](https://img.shields.io/badge/Node.js-22%2B-blue?labelColor=555555&color=1f6feb)](https://nodejs.org/) ![JavaScript](https://img.shields.io/badge/JavaScript-ESM-blue?labelColor=555555&color=6f42c1) ![Cordis](https://img.shields.io/badge/Cordis-plugin-orange?labelColor=555555&color=e3632d) ![tests](https://img.shields.io/badge/tests-79%2F79-green?labelColor=555555&color=2ea043) ![license](https://img.shields.io/badge/license-MIT-green?labelColor=555555&color=2ea043)

**Drive DeepSeek Harness from Feishu, and get a strong reminder when each turn finishes.** Send a private message to drive a DSH session; text, images, files and folders all work, and the result card comes back to the same chat. Two channels, pick what you need.

## What it does

**1. Private-chat control, results return to the same chat.** A private message enters a DSH session. Busy turns default to inline steering; `/queue` explicitly queues. Switch sessions with buttons; `/id` shows the full status at a glance.

<img src="docs/screenshots/sessions.png" alt="Session list: tap a button to switch" style="zoom:50%;" />

**2. Turn-end reminders.** A card with the conclusion, duration and failure reason; cancelled and sub-agent turns stay silent. Choose a group webhook (`@all` embedded in the card, no extra text) or the Feishu app bot (reply to the original chat, approval/question cards and typing reactions).

**3. Model visibility and switching.** Every result/status card carries the current model in a small footer to warn about paid routes. Send `/model` in Feishu for a button card that switches only this session's model, effective next turn.

<img src="docs/screenshots/model-switch.png" alt="Switch the session model" style="zoom:50%;" />

**4. Rich media.** Images are downloaded as real bytes; `file` and `folder` messages first show a choice card ("do nothing" / "type instructions"), then download and upload by receipt. Ignore several files and still reference them in text to include all of them. Replying to an old message or restarting the plugin still retrieves the original file by message ID.

**5. Per-chat permissions and sessions.** Four modes (readonly / workspace / Auto Review / full), isolated per Feishu chat; approve or answer from cards. `/help` lists all commands and Chinese aliases. The scanning owner can always drive the bot even if not on the allowlist; re-scanning merges the new owner into the allowlist while keeping existing members; strangers outside the allowlist get an explicit "no permission" reply instead of being silently ignored.

<img src="docs/screenshots/help.png" alt="Usage and command list" style="zoom:50%;" />

**6. `/current` recalls the last message.** Forgot what DSH last said hours ago? Send `/current` (`/last`, `/当前`) in the chat to get back the latest reply from the current session — only what was actually sent to you, never the internal reasoning; `##` headings, lists and bold are preserved and over-long bodies paginate. Cold-start reads work even after a DSH restart, and a brand-new session is told it has no reply yet. With session following on, a card lets you pick which session to read.

**7. See which files changed each turn.** The turn-end card lists the files a turn actually modified or delivered, right in the same card: modified files show `+N -M` line counts (from the Host summary, the same source as DSH's Web UI) alongside delivered files. Line counts need the working directory to be a git repo; outside git only paths are listed. Scratch files in the system temp directory are filtered out using DSH's own rule, and turns that touched no files get no section at all.

## Two channels

| Channel | Best for | Capabilities |
| --- | --- | --- |
| Group webhook reminders | Only want completion notices in a group | Simple setup; one card per turn with embedded `@all` |
| Feishu app bot | Want real control from private chat | Text/image/file/folder control, approval/question cards, typing, session binding; long connection, no public callback |

First-time app credentials apply a template default (webhook off, private-chat intake on, `@all`, session and timeout preferences); secrets, allowlists and bindings stay yours, and later explicit choices always win. Two separate test entries: `/test` for the webhook, `/test-app` for the app bot.

## Prerequisites

1. Create an enterprise self-built app in the Feishu Open Platform and enable the bot capability.
2. Grant private-message read, message send, bot-chat read and resource-download scopes (mapped through our own `FSMCP_*` constants in `lib/constants.js`).
3. Under event subscriptions, choose "use long connection to receive events" and add the message receive event; no public IP, domain or callback whitelist needed.
4. Publish a version so permissions and events take effect.
5. Create a custom-bot webhook in a Feishu group for outbound reminders.

Scan-to-create uses the Feishu device-code flow; if your tenant disables it, enter App ID / App Secret manually — same functionality.

## Settings

Open "Settings → Feishu Notification" in the Web GUI, organized into three cards:

- **Global**: turn-end / approval / question notification switches, card title, per-card summary length, session folder, workspace name and default permission. Over-long bodies paginate automatically, never truncated.
- **Feishu app bot**: scan/manual onboarding, test / verify / disconnect, inbound control, reply-back-to-chat, follow-notice switching, session-button limit, dual-surface asking, wait window and allowlist.
- **Group webhook (optional)**: webhook address, `@all`, enable switch, save / test.

Secrets live in `$DSH_HOME/dsh-feishu-mcp/state.json` (mode `0600`); the browser only sees masked tails.

## Commands

Just send a message to enter DSH; commands start with `/`:

| Command | Purpose |
| --- | --- |
| `/help` | Command list and Chinese aliases |
| `/current` (`/last`, `/当前`) | Last message: the latest DSH reply in the current session (reasoning filtered out, formatting kept, auto-paginated, cold-start reads); with session following on, a card lets you pick which session |
| `/id` (`/编号`, `/标识`, `/绑定`) | Session status: turns/steps, tokens and cache hit, context, model, permission |
| `/fork` (`/分叉`, `/分支`) | List the last 5 messages of the current session; tap one to fork a new session from there and follow it |
| Switch session / `/sessions` (`/会话`, `/历史`) | List session buttons, tap to switch |
| `/new` | Start a new session |
| `/queue` | Queue this message instead of steering |
| `/permission` (`/mode`, `/权限`) | View or switch permission mode |
| `/model` | View or switch this session's model |
| `/stop` | Stop the current session |
| `/restart` | Restart DSH (refused while a task is running) |

`/resume` is deprecated; use session buttons instead.

## Status

- `npm test`: 79/79 passing (11 test files); all JS/MJS files pass `node --check`.
- Outbound webhook verified against a real Feishu bot (`StatusCode:0`, `code:0`).
- App bot connection and test message verified in the UI; inbound long connection is implemented and unit-tested, ready for live verification with App credentials and event subscription.
- File/folder recognition, model visibility/switching and follow-notice session switching are covered by unit tests over the full chain and failure branches.
- The turn-files section: produced/presented folding and dedup, Host-summary `+N -M` line counts, temp-draft filtering and no-file no-section are all unit-tested.
- Inbound authentication: owner allow-through, re-scan allowlist merge/dedup, and explicit stranger rejection are all covered by unit tests.

## Install

```bash
npm install
```

Then install the local directory with the DSH plugin manager, or update the installed version in settings. Plugin entry: `include:feishu-mcp`.

> **After the first install or an upgrade**: **fully quit the whole DeepSeek Harness process and launch it again** (closing the settings window or the DSH window is not enough). The Host module and new routes are only loaded on a full restart. Reopen "Settings → Feishu Notification" afterwards. Without a restart the plugin will not take effect and the page may show `HTTP 404` or a stale version.

More implementation detail: [docs/DETAIL.md](docs/DETAIL.md).
