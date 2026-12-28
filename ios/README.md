# Winnow for Apple Platforms

A personal, native SwiftUI client for Winnow. V1 keeps the useful, dynamic parts of the Slack cards while making inbox triage faster and less rigid.

## What V1 includes

- Separate Inbox and Archived tabs, each with account filtering and its own search
- An account-filtered Sent destination on iPhone, iPad, and Mac Catalyst
- A shared Gmail Drafts mailbox, reader, attachment previews, explicit send confirmation, and safe plain-text editing of Winnow-saved replies across iPhone, iPad, and Mac Catalyst
- Save Draft on email-scoped Winnow reply cards, with stable Gmail identity, receiving-alias preservation, and cross-device refresh; rich/attached Gmail drafts remain intact and offer Edit in Gmail
- Account-scoped email-history suggestions for Forward and sender-rule address fields, with Apple Contacts selection as a fallback
- Compact cards with bold unread typography, quieter read messages, and Gmail account-photo badges
- Swipe right from Inbox to archive; swipe left from Archived to restore
- One Winnow summary in detail, followed by a compact next-step, deadline, impact, handling, and confidence card
- Opening an in-app detail marks the message read; manual read/unread remains available in detail
- A safe confirmation step and truthful manual-action state for unsubscribe flows
- A chronological, expandable Gmail thread reader that includes received mail and sent replies without leaving Winnow
- Lifetime and Today stats plus recent activity
- Server health merged with per-account scan state in Settings
- Pull to refresh, refresh whenever the app becomes active, and 30-second foreground refresh
- APNs alerts for Inbox mail with the receiving account's avatar, silent refreshes for automatically archived mail, and push deep links
- Inbox app-icon/tab badges plus a server-synchronized Archived tab badge that clears as archived rows become visible on any signed-in device
- Small and medium Inbox widgets with current attention count and email deep links
- A global Ask tab for mailbox questions and search, with an explicit account scope
- A persistent inline Winnow conversation on every email for questions, drafting, unsubscribe, and future-mail handling
- Evidence cards, draft review/revision, and exact confirmation sheets for persistent or outbound actions
- Loading, empty, offline, and action-error states
- Server URL in preferences and bearer token in the iOS Keychain

There are no third-party app dependencies.

## Behavior to preserve

- Keep the selected mailbox, account and list position when leaving detail.
  Show the focused message first. Load the complete conversation, including
  sent replies, when the reader requests the thread.
- Keep email-scoped Ask conversations separate from global Ask. A chat draft
  becomes a Gmail draft only after Save Draft. Use the latest Gmail revision
  and preserve the reviewed [sender](../docs/shared-mailboxes.md) and attachments.
- Check Inbox badges against unread threads and Archived counts against unseen
  items. Test alert delivery, notification cleanup and foreground refresh
  independently. Provider acceptance alone cannot confirm device delivery.

## Requirements

- Xcode 26 or newer
- iOS 17 or newer
- A reachable Winnow API with `WINNOW_API_TOKEN` configured
- For a physical phone, the phone and Mac connected to the same Tailscale tailnet

## Private device connection

Keep Winnow bound to localhost and expose only that port to the private tailnet with Tailscale Serve:

```bash
tailscale serve --bg --https=9443 http://127.0.0.1:3777
tailscale serve status
```

Use this URL in the app:

```text
https://<mac-hostname>.<tailnet>.ts.net:9443
```

Tailscale provides HTTPS transport and tailnet access control. The app intentionally has no App Transport Security exception for plain HTTP.

## Build and run

Open `Winnow.xcodeproj`, select the **Winnow** scheme, choose an iPhone, and Run. The project uses automatic signing with the existing Thirty Seven Inc development team.

Command-line simulator build:

```bash
xcodebuild \
  -project ios/Winnow.xcodeproj \
  -scheme Winnow \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' \
  -derivedDataPath /tmp/WinnowDerivedData \
  CODE_SIGNING_ALLOWED=NO \
  build
```

Run unit tests:

```bash
xcodebuild test \
  -project ios/Winnow.xcodeproj \
  -scheme Winnow \
  -destination 'platform=iOS Simulator,name=iPhone 17 Pro' \
  -derivedDataPath /tmp/WinnowDerivedData \
  CODE_SIGNING_ALLOWED=NO
```

## First-launch setup

Normally, enter the private HTTPS server URL and bearer token in onboarding. The URL is stored in preferences and the token is stored with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` in Keychain.

Debug builds can also be seeded without embedding secrets:

- `WINNOW_SERVER_URL`
- `WINNOW_API_TOKEN`

The values are persisted once to preferences/Keychain, so a signed development build remains configured on the next normal launch. For Simulator, pass them through `SIMCTL_CHILD_WINNOW_SERVER_URL` and `SIMCTL_CHILD_WINNOW_API_TOKEN` when launching with `simctl`. Never put a real hostname or token in this repository or a shared Xcode scheme.

## Push and widget provisioning

The app identifiers are `technology.37.Winnow` and
`technology.37.Winnow.WinnowWidget`. They retain the existing
`group.com.cameronehrlich.Winnow` App Group so the app and widget continue to
share data. Xcode automatic signing manages development and distribution
profiles.

To configure backend push delivery:

1. Use the team's existing token-based APNs key, or create one under **Apple
   Developer → Certificates, Identifiers & Profiles → Keys** with **Apple Push
   Notifications service (APNs)** enabled. Apple permits the `.p8` download only
   once.
2. Put the key outside the repository with owner-only permissions and configure
   `APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_BUNDLE_ID=technology.37.Winnow`, and
   `APNS_PRIVATE_KEY_PATH` in Winnow's private runtime environment.
3. Enable **Communication Notifications** for `technology.37.Winnow` in the
   Apple Developer portal and register the embedded extension identifier
   `technology.37.Winnow.NotificationService`.

The backend uses the same token-based key for development and production APNs,
while keeping each registered device token's environment explicit.

Visible alerts use the account's HTTPS `avatar_url` from `config/config.yaml` as
the prominent communication-notification image. The notification service
extension generates a stable account monogram if that image is unavailable.

## V1 boundaries

- Slack remains a notification fallback if APNs credentials are not installed.
- Full message content is fetched from the correct Gmail account only when the reader opens. Raw bodies are not added to Winnow's list responses or stored in its SQLite email index.
- The normal feed keeps email bodies in Gmail and shows bounded snippets and structured triage fields. Ask Winnow fetches a bounded thread excerpt on demand and sends it to the configured Gemini model, but does not persist the incoming raw body in assistant tables.
- Each email reopens its canonical Winnow conversation and saved history; there is no general conversation-history picker yet.
- Draft changes are requested conversationally. There is no direct rich-text draft editor in V1.
- This is deliberately personal-use infrastructure: no user accounts, onboarding service, analytics, or multi-tenant product work.
