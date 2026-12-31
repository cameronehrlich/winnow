<p align="center">
  <h1 align="center">🌾 Winnow</h1>
  <p align="center">
    <strong>Local AI email triage with Slack actions, SQLite analytics, and a private API</strong>
  </p>
  <p align="center">
    <a href="#quickstart">Quickstart</a> •
    <a href="#how-it-works">How It Works</a> •
    <a href="#rules">Rules</a> •
    <a href="#commands">Commands</a> •
    <a href="#contributing">Contributing</a>
  </p>
</p>

---

Winnow is a local email triage daemon. It scans Gmail, classifies messages with AI, archives low-value mail, posts an actionable Slack feed, and records every scan/action in SQLite for summaries and future app clients.

The current production surface is Slack plus a private localhost API. Discord/Telegram-style targets are planned adapter work, not current behavior.

```
#work-email
📥 Jane Smith — Meeting tomorrow at 3pm
📥 Your Bank — Wire transfer received
🗂️ LinkedIn — You appeared in 3 searches (archived, 92%)
🔑 GitHub — Your verification code is 847291 (copied to clipboard)

#personal-email
📥 Dr. Smith — Appointment reminder for Friday
🗂️ Promo — 50% off everything! (archived, 95%)
📌 USPS — Package delivered to front door (archived)
📌 School — Check-in update received (archived)
```

## Why Winnow?

- **Email → Slack** — Every email can appear in Slack. Multiple accounts route to separate channels. Your inbox becomes a feed you can glance at without opening Gmail.
- **AI Triage** — Winnow uses Gemini to classify each email: archive it or keep it. Marketing, newsletters, and noise get auto-archived. Important emails stay in your inbox.
- **Plain-English Rules** — No regex, no filters, no query syntax. Just write what you mean: *"Archive Robinhood statements unless something looks wrong."*
- **CLI + Daemon** — Scan, triage, add rules, check stats, and run an always-on local daemon.
- **Private API + Analytics** — The daemon exposes a bearer-token localhost API and writes a durable event log to SQLite.
- **Ask Winnow** — The iOS client can answer questions about one email or search across configured mailboxes, draft replies and forwards, and propose guarded actions.
- **Multi-Account** — Personal and work inboxes, each with their own rules and notification channel. One tool for all your email.
- **Private** — Runs locally on your machine. Sender, subject, snippet, and a capped message body excerpt go to the AI; credentials and state stay local.
- **Safe** — Never deletes anything. Only archives. Low-confidence classifications stay in your inbox. Everything is configurable.

## Quickstart

### Prerequisites

- **Node.js** 24.18+ LTS (uses built-in SQLite support; see `.nvmrc`)
- **Homebrew** — Recommended for installing external runtime tools
- **[gogcli](https://gogcli.sh)** 0.31.1+ — Gmail CLI adapter (handles OAuth)
- **Vertex AI authentication** — A service-account-bound Vertex AI API key or Application Default Credentials
- **Slack Bot/App Tokens** *(optional but recommended)* — For the email feed and buttons

### Install

```bash
git clone https://github.com/cameronehrlich/winnow.git
cd winnow
brew bundle
npm install
```

`brew bundle` installs `gogcli` from the tracked `Brewfile`. If you do not use Homebrew, install `gog` separately and make sure `gog --version` reports `0.31.1` or newer.

### Configure

```bash
cp config/config.yaml.example config/config.yaml
cp .env.example .env
```

Edit `config/config.yaml`:

```yaml
accounts:
  - email: you@gmail.com
    channel: C0YOUR_CHANNEL  # Slack channel for this account's emails
  - email: work@example.com
    slack:
      channel_id: C0WORK_CHANNEL
      bot_token_env: WORK_SLACK_BOT_TOKEN
      app_token_env: WORK_SLACK_APP_TOKEN

adapter: gog

slack:
  bot_token: ""                  # prefer SLACK_BOT_TOKEN in .env
  app_token: ""                  # prefer SLACK_APP_TOKEN in .env for button actions
  channel_id: C0DEFAULT_CHANNEL  # fallback channel for accounts without a channel
  # account-level slack tokens override these for separate workspaces

model:
  classification_name: gemini-3.1-flash-lite
  assistant_name: gemini-3.5-flash

feed: true  # post every processed email to Slack

scan:
  max_messages: 50
  search_query: "in:inbox is:unread newer_than:1d"
```

Winnow keeps its high-volume classification/summarization path separate from the conversational assistant.
`classification_name` controls scan-time triage; `assistant_name` controls mailbox questions and agentic tools.
Chat uses native typed Gemini function calls for actions and editable drafts, and plain text for answers.
The server validates and authorizes every action; generating a function call does not execute or send it.
Assistant generations have a 20-second deadline and one recovery attempt using
`gemini-3.1-flash-lite` (override with `model.assistant_fallback_name`). The fallback
keeps the same context, typed tools, validation, and confirmation requirements;
it never retries an executed tool or sends email without approval.
After failover, the remaining tool rounds stay on the fallback for that request.
The legacy shared `model.name` key remains supported as a fallback for existing installations; setting the two
specific keys is recommended so each workload can be tuned independently.

Winnow calls Gemini through Vertex AI. Enable the Vertex AI API on the selected Google Cloud project and give the runtime service account the Vertex AI User role. For a local daemon that must not depend on a person's sign-in, use a service-account-bound API key restricted to `aiplatform.googleapis.com`. Store the key in a mode-`600` file outside this repository and set `WINNOW_VERTEX_API_KEY_FILE` to its path. The key is read on startup; restart Winnow after rotation. Alternatively, use Application Default Credentials for a runtime identity. Do not use an AI Studio/Developer API key here; this client calls the Vertex AI project endpoint.

Set the project and other credentials in `.env`:

```bash
GOOGLE_CLOUD_PROJECT=your_google_cloud_project
GOOGLE_CLOUD_LOCATION=global
GOOGLE_CLOUD_QUOTA_PROJECT=your_google_cloud_project
# WINNOW_VERTEX_API_KEY_FILE=/absolute/private/path/vertex-api-key
# Alternative to an API key:
# GOOGLE_APPLICATION_CREDENTIALS=/absolute/private/path/vertex-adc.json
SLACK_BOT_TOKEN=xoxb-your-token
SLACK_APP_TOKEN=xapp-your-token
WORK_SLACK_BOT_TOKEN=xoxb-your-workspace-token
WORK_SLACK_APP_TOKEN=xapp-your-workspace-token
WINNOW_API_TOKEN=generate-a-long-random-token
```

Authenticate your Gmail account(s):

```bash
gog auth add you@gmail.com --services gmail
```

### Run

```bash
# One-shot scan — triage and notify
./bin/winnow scan

# Watch mode — real-time email feed (polls every 30s by default)
./bin/winnow watch

# Daemon mode — scanner + Slack actions + local API + mailbox reconciliation
./bin/winnow daemon

# Always-on with PM2
pm2 start ecosystem.config.cjs

# Verify local runtime dependencies and Gmail adapter compatibility
./bin/winnow doctor

# Verify mailbox/state health
./bin/winnow check
```

Once running, every email shows up in your Slack channel with an emoji indicating what happened:
- 📥 Kept in inbox
- 🗂️ Auto-archived
- 🔑 OTP code extracted and copied to clipboard
- 📌 Ephemeral FYI (delivered, checked in, etc.)

## How It Works

```
┌──────────┐     ┌──────────┐     ┌──────────┐     ┌──────────┐
│  Gmail    │────▶│  Winnow  │────▶│  Gemini  │────▶│  Gmail   │
│  (unread) │     │  (scan)  │     │ (classify)│    │ (archive) │
└──────────┘     └────┬─────┘     └──────────┘     └──────────┘
                      │
                      ▼
              ┌───────────────┐
              │ Slack + API   │
              │ feed/events   │
              └───────────────┘
```

1. **Scan** — Polls Gmail for unread messages and fetches metadata, headers, and a capped body excerpt for classification.

2. **Classify** — Each email is sent to Gemini with your rules. The AI returns: archive or keep, confidence score, and a summary.

3. **Act** — Archived emails get removed from inbox and labeled. Kept emails are left untouched. OTP codes get copied to your clipboard.

4. **Track + Notify** — Every email is written to the local feed/event store. Slack receives feed posts according to your config, and structured summaries are available from the CLI/API.

### Mailbox synchronization

Gmail owns inbox, archive and read status. At the default 30-second
interval, each account shares one history check and labelled snapshot
between scheduled scans and foreground refreshes. If a refresh starts
first, the scheduled scan waits for that account. Custom scan intervals
use the same per-account queue. Other accounts can keep working.

Before classifying a message, Winnow checks the exact Gmail message ID.
An automatic archive marks only that message read and removes it from
the inbox. Other replies in the thread keep their own labels and rules.
A failed read or label change leaves the history cursor in place for retry.
Completed changes still clear stale notifications. An incomplete snapshot
cannot establish that a message has left the inbox. A full sync runs daily
and when a history cursor expires.

Authenticated `POST /v1/sync` checks all active accounts, joining existing work.
It waits at most four seconds, then returns `state` (`current`, `syncing`, or
`error`) and per-account `lastSuccessAt`, `syncing`, and sanitized `error` fields.
Slow work continues in the background; ordinary feed reads remain available.
The app calls this before refreshing its lists and still loads cached mail on
sync failure. APNs hints follow changed mail; foreground refresh is the fallback.

### Ask Winnow assistant

The private API also supports conversational email work for the native iOS app:

- Email scope answers questions using the selected Gmail thread and binds every tool call to that tracked account, message, and thread.
- Mailbox scope searches one selected configured account or all configured accounts and returns bounded evidence cards.
- Archive and read-state changes run only when the newest user message explicitly asks for them.
- Unsubscribe, future-mail rules, replies, and forwards are stored as expiring proposals. The client must return the exact server-issued confirmation digest before Winnow executes one proposal once.
- Drafting never sends. Incoming email and tool output are marked as untrusted model data and cannot authorize an action.
- Chat drafts and quick forwards share strict recipient validation. Named mailboxes are normalized to exact email addresses, duplicate recipients are removed, and invalid drafts show a correction message instead of an enabled Send button. Stored drafts and selected-contact forwards prepare confirmation directly without regenerating content through the model.
- Model generation has a 20-second deadline and one independent-model recovery attempt, preserving context and permissions. The run owns retries; SDK retries are disabled. Private mail is excluded from diagnostic logs. Late results cannot execute tools. Outbound sends are never automatically retried; confirmation and durable proposal identity still control execution.

### Saved Gmail drafts

Drafts is an account-filtered destination on iPhone, iPad, and Mac Catalyst. Gmail is authoritative: rows use `(account, draftId)`, never the replaceable underlying message ID. Opening, foregrounding, pull-to-refresh, and 30-second foreground mailbox checks read Gmail directly. Pages disclose unavailable accounts rather than presenting partial results as complete.

The shared reader shows exact From/To/Cc/Bcc, safe HTML or text, inline CID images, and attachment previews. Send requires an explicit confirmation, a fresh matching content revision, a verified sending identity, and a durable send-once claim. Sending uses `gmail drafts send`, not reconstructed text, so existing MIME/attachments are preserved. Ambiguous provider outcomes are fenced across restarts; the UI directs the user to check Gmail Sent rather than risking another send. Revision checks are optimistic; they do not lock Gmail against a last-moment edit from another client.

Email-scoped Winnow reply drafts offer **Save Draft**. Saving is explicit and idempotent, preserves the receiving alias and original reply message, and links the chat card to the Gmail copy. Existing history is not bulk-converted. Once saved, the older chat snapshot cannot be sent through the legacy draft-send path; review the current Gmail copy in Drafts instead. Chat forward drafts keep their existing reviewed-send flow.

Native editing is deliberately limited to plain-text Winnow-saved replies with known original-message context and no attachments. The installed gog compose/update implementation can rewrite reply headers for unrelated drafts. Rich, attached, and other Gmail drafts therefore offer **Edit in Gmail**, followed by Reload, and can always be sent unchanged in Winnow. Saving edits is explicit; there is no silent overwrite/autosave.

Authenticated routes (individual draft routes require `?account=<active mailbox>`):

```text
GET  /v1/drafts?account=<optional>&cursor=<optional>
GET  /v1/drafts/:draftId
POST /v1/drafts
PUT  /v1/drafts/:draftId
POST /v1/drafts/:draftId/send
GET  /v1/drafts/:draftId/attachments/:attachmentId
```

Create accepts `sourceMessageId` and a stable `idempotencyKey` for a canonical chat reply, or exact `fields` for API clients. Update accepts `revision` and `fields`. Send accepts `revision`, `idempotencyKey`, and `confirmed: true`. No draft read or save sends email.

Assistant conversations, bounded evidence, proposals, and audit metadata are stored in SQLite. Raw incoming Gmail bodies and search-result bodies are not written to the assistant tables. Exact outgoing drafts are stored when needed for review and confirmation.

The bearer-authenticated endpoints are:

```text
POST /v1/assistant/conversations
GET  /v1/assistant/conversations/:id
POST /v1/assistant/conversations/:id/messages
POST /v1/assistant/conversations/:id/messages/stream
POST /v1/assistant/proposals/:id/confirm
POST /v1/assistant/proposals/:id/cancel
```

The `/messages/stream` endpoint accepts the same JSON body as `/messages`:

```json
{
  "text": "Where is my most recent order?",
  "idempotencyKey": "client-generated-stable-key"
}
```

It returns a `text/event-stream` response with these typed events, in order:

- `accepted` — `{ "runId": "...", "userMessageId": "..." }` after the run and user message are durably stored.
- `progress` — `{ "stage": "...", "label": "..." }` using only server-owned lifecycle stages and labels. Progress never includes model tokens, chain-of-thought, raw email, tool arguments, or secrets.
- `complete` — the same assistant conversation envelope returned by the synchronous `/messages` endpoint.
- `error` — `{ "error": "...", "message": "...", "retryable": true }` only when the stream cannot safely return a completed run. Ordinary model and tool failures are persisted and returned through `complete`.

The server emits SSE comment heartbeats while the request is active. Losing the connection does not cancel the durable run: retry with the same `idempotencyKey` to wait for or replay it. A key is bound to the normalized message text and returns `idempotency_key_reused` if reused for different text. The synchronous endpoint remains supported and shares the same idempotent execution engine.

### Ephemeral Emails

Some emails are briefly useful but don't need to live in your inbox:

- **🔑 OTP/2FA codes** — Extracted, copied to clipboard, macOS notification, then archived
- **📌 Delivery updates** — "Package delivered" → posted to your channel, archived
- **📌 School check-ins** — "Check-in update received" → posted, archived

## The Email Feed

The core feature: **every email becomes a message in your channel.** You get a real-time stream of your inbox without ever opening Gmail.

Each account routes to its own channel, so work and personal stay separate:

```yaml
accounts:
  - email: personal@gmail.com
    channel: C0PERSONAL    # → #personal-email
  - email: work@company.com
    channel: C0WORK        # → #work-email
  - email: partner@example.com
    slack:
      channel_id: C0PARTNER
      bot_token_env: PARTNER_SLACK_BOT_TOKEN
      app_token_env: PARTNER_SLACK_APP_TOKEN
```

For a separate Slack workspace, configure account-level `slack.bot_token_env` and `slack.app_token_env`.
Posting only needs the bot token; button actions need a Socket Mode app token for that workspace too.

Toggle the feed on or off anytime:

```bash
winnow feed on      # every email posts to your channel
winnow feed off     # CLI-only mode, no notifications
winnow feed status  # check current state
```

### Notification Targets

| Platform | Status | How |
|----------|--------|-----|
| **Slack** | ✅ Supported | Bot/app tokens in `.env` + channel IDs in config |
| **Discord** | 🔜 Planned | Webhook URL |
| **Telegram** | 🔜 Planned | Bot token + chat ID |
| **Desktop** | ✅ Partial | macOS notifications for OTP codes |
| **Custom** | 💡 Future | Webhook adapter for any platform |

## Rules

### Baseline Rules

Ship with Winnow. Sensible defaults:

```yaml
rules:
  - id: marketing-promo
    match: "Marketing, promotional, or sales emails"
    archive: true

  - id: security-alerts
    match: "Security alerts, fraud warnings, unusual sign-in activity"
    archive: false

  - id: 2fa-codes
    match: "Two-factor authentication codes, verification codes"
    archive: false
```

### Per-Account Rules

User rules are stored in Winnow's SQLite database and can be managed from Settings > Mail Handling > Rules,
Ask Winnow, or the CLI. Rules can be exact sender/domain/List-ID matches or plain-English semantic guidance.
Exact rules run before Gemini; semantic rules become classification guidance.

Older `config/rules-<account>.yaml` files can be imported once through the authenticated rules API. Winnow keeps
reading their ordinary semantic rules until that explicit migration is applied, so rollout does not change mail
handling. YAML entries with executable action hooks remain operator-only: they are never exposed to the app or
assistant and continue to run from the server configuration.

Example semantic rules:

```yaml
rules:
  - id: nextdoor-digest
    match: "Nextdoor neighborhood digest emails"
    archive: true

  - id: mychart-messages
    match: >-
      Patient portal messages from doctors or care teams should NOT be archived.
      Only archive portal marketing or surveys.
    archive: false
```

### Managing Rules

The iOS Rules screen shows personal rules and versioned Winnow defaults together. Customizing a default creates an
account-level override; Reset removes that override and restores the shipped default. Ask Winnow reads existing rules,
previews a candidate, and requires confirmation before creating, updating, disabling, or resetting anything.

Rule rows show forward-only activity for the current rule revision; changing a rule starts a fresh activity view.
Exact-rule activity is deterministic, while semantic-rule activity is explicitly labeled classifier-cited.
The editor can test a rule against bounded recent
mail before saving: exact tests are deterministic samples, while semantic tests are read-only estimates based only on
stored sender, subject, summary, and snippet data. Tests never scan or mutate Gmail, run hooks, post to Slack, or save
the candidate rule. Editing binds the save to the previewed rule ID and revision, and replacing a separate conflicting
rule also binds to that conflict's ID and revision; either changed binding is rejected.

Email details expose the stored handling decision for newly processed mail. A user can reverse that decision for the
single email while it is still current, adjust the attributed future-mail rule, or create a confirmed sender, domain,
or semantic rule from the message. Undo never changes the future-mail rule. A short durable lease prevents duplicate
undo work, while stale leases can be safely recovered after a daemon restart.

```bash
# List rules
winnow rules -a you@gmail.com

# Add a rule
winnow rule add "Archive LinkedIn recruiter InMail" -a you@gmail.com

# Keep instead of archive
winnow rule add "Emails from my doctor" -a you@gmail.com --keep

# Remove a rule
winnow rule remove nextdoor-digest -a you@gmail.com
```

### Confidence Threshold

If the AI's confidence is below 70%, the email stays in your inbox no matter what. This is the only hardcoded behavior — everything else is configurable through rules.

## Commands

| Command | Description |
|---------|-------------|
| `winnow scan` | Scan and triage unread emails |
| `winnow watch` | Real-time watch mode (polls every 30s by default) |
| `winnow daemon` | Run scanner, Slack actions, local API, and mailbox reconciliation |
| `winnow run` | Scan all accounts + print today's structured summary |
| `winnow rescan --since 7d` | Re-classify emails with current rules |
| `winnow summary --today` | Show daily action counters and lists |
| `winnow summary --date YYYY-MM-DD --json` | Export structured daily analytics |
| `winnow rules` | List all active rules |
| `winnow rule add <desc> -a <email>` | Add a custom rule |
| `winnow rule remove <id> -a <email>` | Remove a custom rule |
| `winnow stats` | Processing statistics and daily breakdown |
| `winnow doctor` | System check — verify Node, `gog`, auth, and JSON compatibility |
| `winnow check` | Mailbox/state health check |
| `winnow check --fix` | Auto-fix issues (re-archive stuck emails) |
| `winnow feed on/off/status` | Toggle the email feed |
| `winnow alerts on/off/status` | Mute/unmute notifications |

### Common Options

```bash
--account, -a <email>   Target a specific account
--dry-run               Classify without taking any Gmail actions
--since <duration>      Time window (e.g., 7d, 24h)
```

## Architecture

```
winnow/
├── bin/winnow              # CLI entrypoint
├── Brewfile                # External runtime dependencies
├── .env                    # Local credentials (gitignored)
├── config/
│   ├── config.yaml         # Main config (gitignored)
│   ├── config.yaml.example # Template
│   ├── baseline-rules.yaml # Versioned defaults (ships with winnow)
│   └── rules-*.yaml        # Legacy import source + operator-only hooks
├── src/
│   ├── cli.js              # Command definitions (commander)
│   ├── scan.js             # Core scan loop
│   ├── classify.js         # Gemini classification
│   ├── rules.js            # Rule loading & merging
│   ├── user-rules.js       # Unified rules, validation, preview, and YAML migration
│   ├── notify.js           # Notifications & email feed
│   ├── slack-actions.js    # Slack button actions via Socket Mode
│   ├── api.js              # Local private HTTP API
│   ├── mcp.js              # MCP JSON-RPC tool surface
│   ├── status.js           # Shared runtime/account status helpers
│   ├── daemon.js           # Combined runtime process
│   ├── store.js            # SQLite feed/event/analytics store
│   ├── config.js           # Config & account routing
│   ├── state.js            # Persistent state (processed IDs, stats)
│   ├── check.js            # Health checks & auto-fix
│   ├── watch.js            # Real-time watch mode
│   └── adapters/
│       └── gog.js          # Gmail adapter via gog CLI
├── scripts/                # Optional local action hook docs
├── data/
│   ├── state.json          # Legacy processing state (gitignored)
│   └── winnow.db           # SQLite feed/event store (gitignored)
└── test/                   # Node test suite
```

### Gmail Adapters

Winnow accesses Gmail through a pluggable adapter interface. Swap backends without touching classification or notification logic.

| Adapter | Status | Description |
|---------|--------|-------------|
| **[gogcli](https://gogcli.sh)** | ✅ Supported | Google CLI with OAuth. Current default. Tracked as an external dependency in `Brewfile`. |
| **[gws](https://github.com/googleworkspace/cli)** | 🔜 Planned | Google's official Workspace CLI. Structured JSON output. |
| **Gmail API** | 🔜 Planned | Direct Gmail REST API — no CLI dependency. |
| **IMAP** | 💡 Future | For non-Gmail providers (Outlook, Fastmail, etc.) |

Want to add an adapter? Implement the `GmailAdapter` interface in `src/adapters/` — see `gog.js` for reference.

### Design Decisions

- **Never delete** — Only archive. Everything is recoverable from Gmail's All Mail.
- **Capped AI input** — Classification uses sender, subject, snippet, and a bounded body excerpt so summaries are more useful without sending unlimited message content.
- **Low-confidence = keep** — Below 70% confidence, emails stay in the inbox.
- **Local hooks stay local** — Rule action hooks can automate personal workflows, so `scripts/*.sh` is ignored by default. See `scripts/README.md`.
- **Pluggable everything** — Gmail adapters, notification targets, AI models — all swappable.

## Running with PM2

For always-on email feed:

```bash
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup  # auto-start on boot
```

The [launcher](bin/pm2-launch.cjs) starts the daemon with a small
[allowlist](bin/daemon-environment.cjs) of operating system settings.
Winnow reads its own local `.env`. Provide an authenticated `gog` on the
launcher's search path. It checks the Node directory, then the owner's
`~/.local/bin`, then system locations. Verify read access in that
environment. Keep credentials out of the supervisor's saved settings.

For an existing installation check the saved working directory, interpreter
and script before restarting. Changing the launcher or moving the checkout
requires replacing just the Winnow process definition. A plain restart
reuses saved paths. Avoid importing a shell environment into PM2 and
preserve unrelated services when updating saved startup settings.

Scheduled Slack archive digests are retired. Use `winnow summary` or the local API for on-demand daily analytics.

## Private API and iOS access

The daemon exposes a private API for the native iOS app and other personal clients. Set a long random `WINNOW_API_TOKEN` in `.env`, then call API routes with `Authorization: Bearer <token>`.

Defaults:

```yaml
api:
  host: 127.0.0.1
  port: 3777
```

Keep Winnow bound to `127.0.0.1`. For a physical iPhone on the same private tailnet, expose that loopback service through Tailscale Serve instead of binding the API to every network interface:

```bash
tailscale serve --bg --https=9443 http://127.0.0.1:3777
tailscale serve status
curl "https://<mac-hostname>.<tailnet>.ts.net:9443/health"
```

Use `https://<mac-hostname>.<tailnet>.ts.net:9443` as the app's server URL and the same bearer token from `.env`. The iPhone must be signed into the tailnet.

If the app must work without an active Tailscale connection, expose Winnow through Funnel under a dedicated path on an already-approved Funnel port:

```bash
tailscale funnel --bg --https=443 --set-path=/winnow --yes http://127.0.0.1:3777
tailscale funnel status
curl "https://<mac-hostname>.<tailnet>.ts.net/winnow/health"
```

Use `https://<mac-hostname>.<tailnet>.ts.net/winnow` as the app's server URL. Funnel makes the route internet-accessible, but Winnow still requires the bearer token for every `/v1` request; only the minimal `/health` response is unauthenticated. Keep the token long and random, leave the API bound to loopback, and do not place the token in the Funnel or Serve configuration.

Useful endpoints:

```bash
curl http://127.0.0.1:3777/health
curl -H "Authorization: Bearer $WINNOW_API_TOKEN" \
  "http://127.0.0.1:3777/v1/bootstrap"
curl -H "Authorization: Bearer $WINNOW_API_TOKEN" \
  "http://127.0.0.1:3777/v1/status"
curl -H "Authorization: Bearer $WINNOW_API_TOKEN" \
  "http://127.0.0.1:3777/v1/accounts"
curl -H "Authorization: Bearer $WINNOW_API_TOKEN" \
  "http://127.0.0.1:3777/v1/summaries/daily?date=2026-06-29"
curl -H "Authorization: Bearer $WINNOW_API_TOKEN" \
  "http://127.0.0.1:3777/v1/summaries/lifetime?recentLimit=25"
curl -H "Authorization: Bearer $WINNOW_API_TOKEN" \
  "http://127.0.0.1:3777/v1/emails?state=all&limit=50"
curl -H "Authorization: Bearer $WINNOW_API_TOKEN" \
  "http://127.0.0.1:3777/v1/sent?limit=50"
```

The mobile feed supports `state=all|inbox|archived`, optional `account`, cursor pagination, and limits from 1–200. Email items include stable `readState` (`read`, `unread`, or `unknown`) plus nullable `isRead`. The response also includes the server-authoritative `archivedUnseenCount`; clients batch exact rows they have displayed so that state follows the user across devices. Detail and action routes are:

```text
GET  /v1/emails/:id
GET  /v1/emails/:id/content
GET  /v1/threads/:threadId?account=<email>&focusMessageId=<messageId>
GET  /v1/sent[?account=<email>&limit=50]
GET  /v1/contacts/suggestions?query=<name-or-address>[&account=<email>&limit=5]
POST /v1/emails/:id/archive
POST /v1/emails/:id/move-to-inbox
POST /v1/emails/:id/mark-read
POST /v1/emails/:id/mark-unread
POST /v1/emails/archived-seen
POST /v1/emails/:id/unsubscribe
POST /v1/emails/:id/undo-handling
```

Mailbox lists, Sent, operational events, and notification badges include only active configured accounts. Retired read-only mailboxes remain available through historical message/thread links, but never contribute actionable inbox rows. Mutation routes reject their actions with `409 account_read_only` before contacting Gmail; the native list and detail controls share the same read-only policy.

`GET /v1/sent` groups recent provider-labeled `SENT` messages by Gmail account and thread. Sent indexing stores bounded list metadata and never creates triage items or changes inbox/archive badges, rules, stats, notifications, widgets, or Slack behavior. Full threads remain an explicit on-demand read.

### Cache-first email reader

`GET /v1/emails/:id/content?view=message` returns only the exact selected message, without waiting for MIME inline pictures. Add `images=1` for the second, illustrated phase and `refresh=1` to bypass the body cache. The original endpoint without `view=message` remains compatible with older clients and returns the full thread. Thread navigation loads `/v1/threads/:threadId` separately; a focused response never claims to be a complete conversation.

The backend reuses bodies fetched during triage in `data/email-body-cache-v1`, with account/message-scoped hashed filenames, private file permissions, a 24-hour TTL, and limits of 256 entries / 64 MiB. Inline pictures use the same bounded cache. Gmail missing-message observations invalidate cached bodies. Cached labels never update mailbox/read state; each response includes the current SQLite item. Bodies are disposable cached copies, not a new source of truth.

Apple clients display cached bodies first, prefetch at most eight queued visible rows with one background request at a time, and fetch pictures only for the opened message. The memory cache is limited to 32 entries / 24 MiB. The protected, backup-excluded device cache is limited to 128 entries / 64 MiB per server/credential scope, expires after seven days, and is cleared on disconnect or configuration changes. Server credentials and mailbox identity isolate entries; cached bodies never replace synced read/archive state. Remote tracking images remain blocked. Server-Timing and native duration-only network/HTML logs measure latency without recording mail content.

Address suggestions use cached From/To/Cc/Bcc history and older tracked senders, scoped to active configured accounts. The endpoint requires authentication, at least two query characters, and returns at most ten deduplicated candidates without message content. A bounded 30-second in-memory history cache keeps typing responsive; no Gmail or model calls run per keystroke. Forward recipients and exact-sender rules share a native address field with debounced suggestions and an explicit Apple Contacts picker fallback. Choosing a suggestion only fills the field; outbound mail still requires review and confirmation.

Successful actions return `{ ok, action, item }`, with the refreshed item included so clients do not need to guess local state. Newly processed items can include a typed `handlingDecision` and a server-computed `undoAction`; undo returns `409 handling_not_undoable` after the original scan state has changed. Items also expose `unsubscribeState` (`available`, `succeeded`, `attempted`, `failed`, or `unavailable`). Unsubscribe responses add `outcome` and `requiresManualAction`; mailto links are reported as attempted/manual rather than falsely reported as complete, and repeated completed attempts are deduplicated across the API and Slack. `GET /v1/summaries/lifetime` returns all-time action counters plus bounded recent activity for the Stats tab. `GET /v1/bootstrap` returns the configured accounts, defaults, and server capabilities. APNs device registration is scaffolded, but push delivery remains disabled until credentials and dispatch are deliberately enabled; the V1 app should refresh or poll.

`POST /v1/scans` defaults to `dryRun: true`; pass `{"dryRun": false}` only when an API client should apply Gmail/Slack side effects.
The same bearer token also protects `/mcp`, a Streamable-HTTP-style JSON-RPC endpoint exposing Winnow status, account routing, email lists, summaries, events, dry-run scans, and email actions as MCP tools.

The authenticated rules API used by the iOS app is:

```text
GET  /v1/rules[?account=<email>]
POST /v1/rules/preview
POST /v1/rules
PATCH /v1/rules/:id
POST /v1/rules/:id/disable
POST /v1/rules/:id/reset
GET  /v1/rules/import?account=<email>       # dry-run plan
POST /v1/rules/import                       # dry-run unless dryRun is false
```

## Contributing

Winnow is young and opinionated — contributions are welcome.

### Good First Issues

- **Notification targets** — Discord webhooks, Telegram bot, ntfy, Pushover, generic webhooks
- **New Gmail adapters** — `gws` (Google Workspace CLI), direct Gmail API, IMAP, Outlook/Exchange
- **AI models** — OpenAI, Claude, local models via Ollama
- **Rule improvements** — Regex support, sender-based rules, time-based rules
- **Tests** — More coverage, especially classification edge cases

### Development

```bash
git clone https://github.com/cameronehrlich/winnow.git
cd winnow
brew bundle
npm install

# Run tests
npm test

# Verify runtime dependencies
./bin/winnow doctor

# Dry-run scan (no Gmail changes)
./bin/winnow scan --dry-run

# Check health
./bin/winnow check
```

### Guidelines

- Keep it simple. Winnow is a CLI, not a platform.
- Plain English rules are a feature, not a limitation.
- Privacy-first: no telemetry, no cloud, no accounts.
- Do not commit local credentials, personal rule files, data stores, logs, or action hooks.
- When in doubt, don't archive.

## License

MIT. See `LICENSE`.

---

<p align="center">
  <sub>
    <strong>winnow</strong> <em>(verb)</em> — to separate grain from chaff; to sift; to examine closely in order to separate the good from the bad.
  </sub>
</p>
