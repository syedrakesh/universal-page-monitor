# Universal Page Monitor

A Chrome Manifest V3 extension that monitors one or more web pages inside your logged-in Chrome browser for watched text appearing or disappearing—with configurable polling frequency, random jitter, exponential backoff, SPA load settlement, multi-channel alerts, and report exports.

## Features

- **Multi-Page Monitoring**: Configure multiple independent pages, each with its own URL, watched phrases, trigger rule, check interval, delays, and tab handling.
- **Reversible Trigger Rules**:
  - **Alert when phrase disappears** (default): stays quiet while *any* watched phrase is present (e.g., `"You're all caught up"` or `"Still Looking for a Comparison"`) and alerts once none remain.
  - **Alert when phrase appears (reversed)**: alerts as soon as *any* watched phrase appears on the page.
- **Uses Your Logged-In Chrome Session**: Reloads or opens tabs in your active Chrome profile—no cookie copying or external browser login scripts required.
- **Best-Practice Polling & Resilience**:
  - Configurable base interval (`60s` default) with a `30s` MV3 guardrail floor (overrideable).
  - Random jitter (`±25%` default) to avoid fixed-interval request spikes.
  - Exponential backoff on HTTP `429` rate limits and transient network/`5xx` errors (up to `maxBackoffSeconds`).
  - Optional local **active hours** window (`HH:MM`–`HH:MM`).
  - Waits for `document.readyState === "complete"`, active same-origin requests, loading indicators, and DOM text stability before classifying, plus an optional non-reloading confirmation re-check (`confirmOnChange`).
  - Auto-pauses a page and alerts once if it encounters login/terms gates (`/sign-in`, `/login`, `/terms`, `401`/`403`) or anti-bot/human-verification screens, then optionally auto-retries in the background (default every `15m`, with optional exponential backoff up to `pausedRetryMaxMinutes`) with **zero repeat alerts** until the page returns to normal (optional recovery notification via `notifyOnRecovery`).
- **Multi-Channel Notifications**:
  - Chrome desktop notifications (clicking focuses that page's tab)
  - Background Web Audio chime via MV3 offscreen document (`offscreen.html`)
  - Discord, Slack, Telegram, and generic JSON webhooks
  - Cause-based notification deduplication (`alertRepeatMode: "once"` default) fires once per state/reason change—staying silent across repeated matches or persistent errors until the page returns to normal or a new cause occurs—with optional timed repeat reminders (`"cooldown"`) or `"every_check"` mode.
- **Check History & Report Exports**:
  - Stores up to 500 recent check records in `chrome.storage.local`.
  - Export **Markdown (`.md`)**, **CSV (`.csv`)**, or **JSON (`.json`)** reports from either the popup or Settings page (webhook URLs and bot tokens are excluded from JSON exports).

## Installation (Unpacked Extension)

1. Clone or download this repository.
2. Open `chrome://extensions` in Google Chrome.
3. Enable **Developer mode** (top right).
4. Click **Load unpacked** and select this repository folder.
5. Pin **Universal Page Monitor** to your Chrome toolbar.

> **Security note:** If you pack the extension with Chrome, keep your private signing key (`*.pem`) out of version control (`.gitignore` excludes `chrome-extension.pem`).

## Quick Start

1. Click the **Universal Page Monitor** toolbar icon and open **Settings / Pages**.
2. Add or edit page cards under **Monitored Pages**:
   - **Page name**: Label shown in popup, logs, and alerts.
   - **Target URL**: Any `http://` or `https://` URL (Chrome prompts once to grant permission for custom domains).
   - **Watched phrases (one per line)**: Enter one or more phrases to match (case-insensitive by default; curly/straight apostrophes and whitespace are normalized).
   - **Trigger rule**: Choose `Alert when phrase disappears` or `Alert when phrase appears`.
3. Configure **Global Polling & Best Practices** and **Notifications & Webhooks**, then click **Save Settings**.
4. Click **Test Alerts** to verify desktop, sound, and webhook delivery, then click **Start Monitor** in the popup.

## Exporting & Importing Configuration

From **Settings / Pages -> Backup & Restore Configuration**:
- **Export Configuration**: Downloads a JSON backup (`universal-page-monitor-config-*.json`) of all monitored pages, polling rules, and alert preferences. Webhook URLs and Telegram bot tokens are redacted by default unless you check **Include webhook URLs & Telegram bot tokens in exported JSON**.
- **Import Configuration**: Restores a previously exported configuration JSON (also supports legacy single-target configs or JSON report files). Importing a redacted backup preserves any webhook settings already saved in your browser.

## Exporting Reports

From the toolbar popup (**Recent Checks** header) or **Settings -> Reports & History Export**:
- **Report / Download Markdown Report (`.md`)**: Summary counts, per-page breakdown table, and recent check log.
- **CSV / Download CSV (`.csv`)**: Spreadsheet-ready check history (`timestamp,page_id,page_name,state,trigger_mode,http_status,elapsed_ms,alerted,cooldown_remaining_sec,reason`).
- **JSON / Download JSON (`.json`)**: Structured report with summary stats, non-secret page/polling configuration, and raw history.

## Permissions

| Permission | Purpose |
| --- | --- |
| `alarms` | Wake the MV3 service worker reliably for scheduled checks |
| `notifications` | Display Chrome desktop alerts and focus the monitored tab on click |
| `offscreen` | Play background Web Audio alert chimes in MV3 |
| `scripting` | Read visible page text (`document.body.innerText`) and ready/busy state |
| `storage` | Persist page configuration, per-page state, and recent check history |
| `tabs` | Reuse, open, reload, and focus monitored tabs |
| `webRequest` | Capture main-frame HTTP status codes (`200`, `429`, `401`, etc.) and wait for same-origin XHR settlement |
| `optional_host_permissions` | Request access to custom `http://` / `https://` URLs or generic webhook origins added in Settings |

## Project Structure

```text
.
├── manifest.json            # Chrome Extension Manifest V3 definition
├── background.js            # MV3 service worker: scheduler, tab reload/settle, alerts
├── popup.html / popup.js    # Toolbar popup status, per-page controls, quick exports
├── options.html / options.js# Multi-page settings editor and report exports
├── offscreen.html / .js     # Background Web Audio chime player
├── styles.css               # Shared popup and settings dark-slate theme
├── shared/
│   ├── classifier.js        # Pure page-state classification and URL matching
│   ├── defaults.js          # Defaults, storage migration, and config validation
│   ├── notifier_payloads.js # Discord, Slack, Telegram, and generic webhook builders
│   ├── polling.js           # Jitter, exponential backoff, active hours, cooldown helpers
│   └── report.js            # Summary statistics and Markdown/CSV/JSON report builders
└── icons/                   # Extension toolbar and notification icons (16, 48, 128)
```
