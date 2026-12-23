# AlphaPush on iPhone and iPad

## Which problem are we solving?

First verify that Apple accepts the Web Push request. A rejected request never reaches the phone. The [2.0 transport](https://github.com/block65/webcrypto-web-push/releases/tag/v2.0.0) uses RFC 8291 encryption and RFC 8292 VAPID authentication, preserving existing keys. See [Apple’s Web Push requirements and error codes](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers).

[Home Screen web apps](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/) support Web Push from iOS and iPadOS 16.4. Both Web Push and native iOS push use APNs. [Declarative Web Push](https://webkit.org/blog/16535/meet-declarative-web-push/) on iOS and iPadOS 18.4+ can display the proposal when the worker is unavailable. [Mutable notifications](https://developer.apple.com/videos/play/wwdc2025/235/) allow the worker to decrypt a preview, report display and update open clients. Without that worker, the system can display the proposal and the app can report a later open. A missing receipt alone cannot establish a missed alert.

## Release and measurement

1. Release the Pages server and `sw.js` together. Use the same HTTPS origin for the push API and the installed app. For multi-origin deployments, set the existing optional `APP_URL` to the canonical app origin. Reopen a test installation after updating. An older worker may show a generic alert for the new envelope until the update activates. Do not rotate VAPID keys or reinstall as a routine upgrade step.
2. Use an opted-in test account and labeled test devices. Install from Safari, launch from the Home Screen, sign in and allow notifications. Record iOS version, installation, network, Focus and notification settings. Apple endpoints also cover macOS, and one phone can have multiple installations.
3. Run `pnpm exec wrangler d1 execute DB --remote --command "$(cat scripts/apple-delivery.sql)"` for an aggregate check after the release. Adjust the time window to exclude pre-release traffic. The query is read-only. It joins current subscriptions, so deletion, renewal or message retention can change historical counts.
4. Compare counts per registration with a log of expected test IDs. Separate provider rejection, provider acceptance, worker receipt, user open and observed system alerts. Record visible alerts within 60 seconds, latency distribution, missing IDs, duplicate alerts and the sample size by condition. Check delayed cases again after reconnect. Keep private identifiers, endpoints, keys, tokens and message contents out of logs.

| Evidence | Interpretation |
| --- | --- |
| `web-push-send-failed` | Inspect the HTTP status and allowlisted reason. Check encryption for `BadWebPushRequest`, key pairing for `VapidPkHashMismatch` and signing for `BadJwtToken`. No automatic key rotation. |
| `accepted` | Apple returned success and no receipt has been recorded. Only the provider response is known. |
| `acked` | A display or open receipt arrived. Opening can populate the display timestamp. An OS presentation request does not prove the user saw a banner. |
| `unconfirmed` | Transport result unknown or a legacy attempt expired without a receipt. Late receipts can still change this to `acked`. |
| `pending` or `processing` past the deadline | Inspect retry Worker scheduling and errors. Do not count these as confirmations. |
| Bark and receipt for the same attempt | Investigate possible duplicates and explicit parallel delivery. This alone cannot prove two visible alerts. |

Attempt timestamps precede the network request. The per-message sent timestamp represents success on **any** subscription. A test API response can include a delivery warning, and mixed successes can hide a failed device. Check each attempt. A 404 or 410 marks the registration inactive. Later messages for it only create Bark attempts with the reason `web-push-subscription-inactive`, so exclude those from Web Push reach. The registration and its attempts are deleted after 30 days without a replacement. Keep aggregate rejection counts separately when measuring a rollout.

### Device checks

- Compare an older worker-based iOS version with a declarative version. Exercise foreground, locked screen, closed app, worker unavailable, Wi-Fi, cellular, offline then reconnect, Focus, denied permission and restored permission separately. Confirm the inbox reconciles even when APNs coalesces offline messages.
- Send plain, long Unicode, encrypted and approval messages. Verify one alert per ID, independent alerts with the same subtitle, zero and nonzero badge updates, one approval side effect, a same-origin detail link and a clean external URL. A large payload may omit optional metadata and use an inbox preview. Never show ciphertext.
- With the app closed for more than six hours, send a push and confirm that `/api/session/keepalive` is called and the session expiry moves. Repeat with the worker unavailable, where no renewal is expected.
- Lose the receipt response, then reopen. Verify a late acknowledgement without a Bark alert. Explicit **Always send to Bark** is a separate dual-channel test. Re-register the same endpoint and rotate an endpoint while an earlier send is in flight.
- Repeat under normal, online conditions for several days on more than one device. Investigate repeatable late or missing alerts after acceptance. Exclude suppressed alerts, provider errors, deliberate message replacement and invalid subscriptions from the normal-condition comparison, reporting each separately.

## Conditional SwiftUI pilot

The native client and pairing protocol below are a proposal. Start a pilot if controlled tests still show repeatable misses or delays on eligible devices after Web Push acceptance, or if native notification actions or diagnostics become product requirements. [APNs delivery is best effort](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns). Compare matched runs on the same phones with only one channel enabled at a time, including [APNs metrics](https://developer.apple.com/documentation/usernotifications/viewing-the-status-of-push-notifications-using-metrics-and-apns). Expand only if measured timeliness improves without increasing duplicate alerts.

### One active route per paired device

1. The SwiftUI client starts in inbox-only mode. Authenticate through a browser session with a one-time code and PKCE, store the session in Keychain, and register a random installation ID. Refresh APNs registration on launch. Store token generation, environment, bundle topic, permission state and last contact separately from Web Push endpoints. A token identifies a route and can change.
2. In the signed-in PWA, select **Use iOS app on this device**. Resolve the current installation by account and actual subscription endpoint. Issue a random, expiring single-use challenge, store its hash and rate-limit attempts. Open the app via a Universal Link or enter the short code. Both authenticated clients must confirm the same account and the displayed pair. Never send session cookies, APNs tokens or sender credentials in the link.
3. Keep PWA delivery active while testing a single native-only challenge notification. On confirmed receipt and user approval, atomically put the two installations into one device group with native as primary. The PWA continues to sync the inbox. An explicit **Separate device** choice creates another group. Offer to link additional Home Screen installations individually. Neither browser fingerprints, IP addresses, user agents nor manifest IDs reliably prove physical co-location. See [Apple’s privacy guidance](https://developer.apple.com/support/user-privacy-and-data-use/).
4. Before dispatch, atomically insert a route record unique on `(account_id, notification_id, device_group_id)`. Freeze the primary installation and token generation for that message. A single owner sends it. Web Push, APNs, Bark, retries and cron consult this record. A route switch only affects subsequent messages. A worker crash after dispatch leaves an uncertain outcome. Do not race a second channel or use silence as a failover signal. Web Push topics, tags and APNs collapse IDs only help within a channel.
5. For definitive invalidation, such as a [410 response](https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns) for the matching token generation, disable only that registration. Use an explicitly authorized standby for subsequent sends. Provide **Switch back to PWA**, unpair and sign-out controls from both clients. Respect denied permissions. An uninstall may go undetected until a later send. Test reinstalls, token renewal, stale retries, two iPhones, multiple PWA copies and simultaneous pairing attempts. Exactly-once display cannot be guaranteed.

### Feature and design parity before release

- Reuse the AlphaPush icon, palette, grouped inbox, compact spacing and light/dark appearance with native SwiftUI navigation, Dynamic Type and VoiceOver.
- Cover account access, filters, pagination, refresh, read state, badges, swipe and multi-select deletion, Markdown details, approval actions, deep links, sender, test notification, token management and per-device fallback settings.
- Use the existing encryption format and cross-language test vectors. Protect local keys in Keychain. A notification service extension may decrypt a preview with authorized key access. Always supply a safe visible placeholder when keys are unavailable or the extension times out.
- Keep server history authoritative. Reconcile on launch, resume and reconnect. Verify development and production APNs environments independently before expanding the pilot.
