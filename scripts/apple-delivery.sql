-- Read-only. Current Apple endpoints include Safari on Mac. No identifiers or message text.
-- Retained attempts from the past seven days, excluding the latest 15 minutes.
WITH apple AS (
  SELECT id FROM subscriptions
  WHERE CASE WHEN json_valid(subscription) THEN
    lower(json_extract(subscription, '$.endpoint')) GLOB 'https://*.push.apple.com/*'
    OR lower(json_extract(subscription, '$.endpoint')) GLOB 'https://push.apple.com/*'
  ELSE 0 END
)
SELECT date(d.sent_at, 'unixepoch') AS day_utc,
       d.status,
       CASE WHEN d.status IN ('web-push-send-failed', 'unconfirmed')
            THEN d.fallback_reason END AS diagnostic,
       count(*) AS attempts,
       count(DISTINCT d.subscription_id) AS registrations,
       count(d.acked_at) AS with_receipt,
       sum(CASE WHEN d.acked_at <= d.sent_at + 60 THEN 1 ELSE 0 END) AS receipt_within_60s,
       count(d.opened_at) AS opened,
       count(d.fallback_sent_at) AS bark_sent,
       sum(CASE WHEN d.fallback_sent_at IS NOT NULL AND d.acked_at IS NOT NULL
                THEN 1 ELSE 0 END) AS bark_and_receipt
FROM push_delivery_attempts d
JOIN apple a ON a.id = d.subscription_id
WHERE d.sent_at BETWEEN unixepoch() - 7 * 86400 AND unixepoch() - 900
GROUP BY 1, 2, 3
ORDER BY 1 DESC, 2, 3;
