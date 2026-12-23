import { and, eq, isNull, sql } from 'drizzle-orm';
import type { PushSubscription } from '@block65/webcrypto-web-push';
import type { D1Database } from '@cloudflare/workers-types';
import { createId } from '@paralleldrive/cuid2';
import { getDb } from '@/db';
import { userCredentials, subscriptions, pushNotifications } from '@/schema';
import { isApplePushEndpoint } from '@/utils/applePush';
import { WebPushService, type PushAuthCache, type WebPushHttpError } from '@/services/webPushService';
import { SubscriptionService } from '@/services/subscriptionService';
import { ApprovalProcessService } from '@/services/approvalProcessService';
import { StreamService } from '@/services/streamService';
import { DeliveryRetryService, type DeliveryRetryEnv } from '@/services/deliveryRetryService';
import type { Notification } from '@/types/notification';
import { isLocalNetworkUrl } from '@/utils/network';
import { logger } from '@/utils/logger';

// Leave room for Web Push encryption framing and provider-specific overhead.
export const MAX_MESSAGE_SIZE = 3800;
const DEFAULT_PUSH_TTL_SECONDS = 60 * 60 * 24 * 28;
// A removed or reinstalled app may never return to claim its old row. Bound how
// long that row keeps forwarding to Bark.
const INACTIVE_SUBSCRIPTION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export type PushUrgency = 'normal' | 'high';

export type PushServiceEnv = DeliveryRetryEnv & {
  DB: D1Database;
  KV: PushAuthCache;
  APP_URL?: string;
};

export interface PushResult {
  success: boolean;
  notificationId?: string;
  approvalId?: string;
  error?: string;
  successfulPushes?: number;
  failedPushes?: Array<{ subscriptionId: string; reason: string }>;
  ignoredPushFailures?: Array<{ subscriptionId: string; reason: string }>;
  removedSubscriptions?: number;
  barkFallbackSent?: boolean;
  barkFallbackReason?: string;
  barkFallbackError?: string;
}

/**
 * Checks if a webhook URL is valid and not a local network URL.
 * @param url The webhook URL to check
 * @returns An object with a boolean indicating if the URL is valid and a possible error message
 */
export function validateWebhookUrl(url: string): { isValid: boolean; error?: string } {
  if (!url) {
    return { isValid: false, error: 'Webhook URL is required' };
  }

  try {
    const parsedUrl = new URL(url);
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
      return { isValid: false, error: 'Webhook URL must use http or https' };
    }
  } catch (error) {
    return { isValid: false, error: 'Invalid URL format' };
  }

  if (isLocalNetworkUrl(url)) {
    return { isValid: false, error: 'Local network URLs are not allowed for webhooks' };
  }

  return { isValid: true };
}

export class PushService {
  private db: ReturnType<typeof getDb>;
  private env: PushServiceEnv;
  private streamService: StreamService;

  constructor(db: ReturnType<typeof getDb>, env: PushServiceEnv, private readonly requestOrigin: string) {
    this.db = db;
    this.env = env;
    this.streamService = new StreamService();
  }

  /**
   * Validate push token and get user
   * @param pushToken User's push token
   * @returns User or null if token is invalid
   */
  async validatePushToken(pushToken: string) {
    logger.debug('Validating push token');
    return await this.db.select().from(userCredentials).where(eq(userCredentials.pushToken, pushToken)).get();
  }

  /**
   * Create an approval process for a notification
   * @param notification The notification
   * @param webhookUrl Webhook URL for the approval process
   * @param userEmail User's email
   * @returns Object containing approvalId and tempAccessToken
   */
  async createApprovalProcess(notification: Notification, webhookUrl: string, userEmail: string) {
    logger.debug(`Creating approval process for notification: ${notification.id}`, {
      webhookUrl,
      userEmail
    });

    const approvalProcessService = new ApprovalProcessService(this.db);

    // SSRF check
    const { isValid, error } = validateWebhookUrl(webhookUrl);
    if (!isValid && import.meta.env.DISABLE_SSRF_PROTECTION !== 'true') {
      logger.error(`Invalid webhook URL: ${error}`, { webhookUrl });
      throw new Error(error);
    }

    // Insert approval process
    const approvalProcess = await approvalProcessService.addApprovalProcess({
      notificationId: notification.id,
      webhookUrl,
      userEmail,
    });

    if (!approvalProcess) {
      logger.error(`Failed to create approval process for notification: ${notification.id}`);
      throw new Error('Failed to create approval process');
    }

    // Generate and store temporary access token
    const tempAccessToken = createId();
    await this.env.KV.put(
      `approval_token:${approvalProcess.id}`,
      tempAccessToken,
      { expirationTtl: 300 }, // 5 minutes in seconds
    );

    logger.debug(`Approval process created: ${approvalProcess.id}`);
    return {
      approvalId: approvalProcess.id,
      tempAccessToken
    };
  }

  /** Preserve receipt identity even when WebKit displays the proposal without running the worker. */
  private formatSafariMessage(
    notification: Notification,
    options: {
      approvalId?: string;
      tempAccessToken?: string;
      approvalState?: string;
      badgeCount?: number;
      subscriptionId?: string;
      attemptId?: string;
      receiptToken?: string;
    } = {}
  ): string {
    const home = new URL('/', this.env.APP_URL || this.requestOrigin);
    const approval = notification.type === 'approval-process';
    const encrypted = notification.type === 'encrypted';
    const badge = options.badgeCount?.toString();
    const createdAt = Date.now();
    const receipt = {
      notificationId: notification.id,
      subscriptionId: options.subscriptionId,
      attemptId: options.attemptId,
      receiptToken: options.receiptToken,
    };

    // Only the app may receive a receipt token. The worker can open a separate
    // external link after reporting the click, without decorating that link.
    let target = home;
    if (notification.navigate_url) {
      try {
        const url = new URL(notification.navigate_url, home);
        if (url.origin !== 'null' && url.origin === home.origin && url.protocol === home.protocol &&
            !url.username && !url.password) target = url;
      } catch { /* Invalid optional destinations fall back to the inbox. */ }
    }

    function link(base: URL, action?: string): string {
      const url = new URL(base);
      for (const [key, value] of Object.entries(receipt)) {
        if (value) url.searchParams.set(key, value);
      }
      if (action) url.searchParams.set('action', action);
      if (approval && options.approvalId) url.searchParams.set('approvalId', options.approvalId);
      return url.href;
    }

    const render = (body: string, compact: boolean) => {
      const base = compact ? home : target;
      const actions = approval && options.approvalId && options.tempAccessToken
        ? [
          { action: 'reject', title: 'Reject', navigate: link(base, 'reject') },
          { action: 'approve', title: 'Approve', navigate: link(base, 'approve') },
        ]
        : [{ action: 'detail', title: 'View Details', navigate: link(base, 'detail') }];
      return JSON.stringify({
        web_push: 8030,
        mutable: true,
        app_badge: badge,
        notification: {
          title: compact ? compactTitle(notification.title) : notification.title || 'AlphaPush',
          body,
          navigate: link(base),
          silent: false,
          tag: notification.id,
          // Early WebKit releases looked for these fields inside notification.
          mutable: true,
          app_badge: badge,
          icon: compact ? undefined : notification.iconUrl || undefined,
          data: {
            id: notification.id,
            subscriptionId: options.subscriptionId,
            attemptId: options.attemptId,
            receiptToken: options.receiptToken,
            type: notification.type || undefined,
            approvalId: options.approvalId,
            approvalState: options.approvalState,
            tempAccessToken: options.tempAccessToken,
            createdAt,
            badgeCount: options.badgeCount,
            category: notification.categoryId || undefined,
            notification_group: notification.groupId || undefined,
            navigate_url: compact || approval ? undefined : notification.navigate_url || undefined,
            content: encrypted && !compact ? notification.content : undefined,
            extraInfo: encrypted && !compact ? notification.extraInfo : undefined,
          },
          actions,
        },
      });
    };

    const body = encrypted ? 'Open AlphaPush to read this encrypted message.' : notification.content;
    const full = render(body, false);
    if (messageFits(full)) return full;
    // A ciphertext cannot be truncated. On overflow, only send a visible
    // placeholder. The complete stored notification is fetched by ID.
    return fitPreview(body, preview => render(preview, true));
  }

  private async recordWebPushSent(notificationId: string, userEmail: string): Promise<void> {
    const now = new Date();
    await this.db
      .update(pushNotifications)
      .set({
        webPushSentAt: now,
        updatedAt: now,
      })
      .where(and(eq(pushNotifications.id, notificationId), eq(pushNotifications.userEmail, userEmail)));
  }

  private async getUnreadCount(userEmail: string): Promise<number> {
    const result = await this.db
      .select({ count: sql`COUNT(*)` })
      .from(pushNotifications)
      .where(and(eq(pushNotifications.userEmail, userEmail), isNull(pushNotifications.readAt)))
      .get();

    return Number(result?.count || 0);
  }

  /**
   * Send push notifications to all user subscriptions
   * @param user User to send notifications to
   * @param notification Notification to send
   * @param options Additional options for the notification
   * @returns Result of the push operation
   */
  async sendPushNotifications(
    user: { email: string; publicKey: string; privateKey: string },
    notification: Notification,
    options: {
      approvalId?: string;
      tempAccessToken?: string;
      approvalState?: string;
      topic?: string;
      urgency?: PushUrgency;
      badgeCount?: number;
    } = {}
  ): Promise<PushResult> {
    const urgency = options.urgency ?? getDefaultUrgency(notification);
    logger.debug(`Sending push notifications for user: ${user.email}`, {
      notificationId: notification.id,
      approvalId: options.approvalId,
      topic: options.topic
    });

    const failedPushes: Array<{ subscriptionId: string; reason: string }> = [];
    const ignoredPushFailures: Array<{ subscriptionId: string; reason: string }> = [];
    let removedSubscriptions = 0;
    let successfulPushes = 0;
    let barkFallbackSent = false;
    let barkFallbackReason: string | undefined;
    let barkFallbackError: string | undefined;

    try {
      // Get user subscriptions
      const storedSubscriptions = await this.db
        .select()
        .from(subscriptions)
        .where(eq(subscriptions.userEmail, user.email))
        .all();
      const inactiveCutoff = Date.now() - INACTIVE_SUBSCRIPTION_MAX_AGE_MS;
      const isAbandoned = (sub: typeof subscriptions.$inferSelect) =>
        !!sub.disabledAt && sub.disabledAt.getTime() <= inactiveCutoff;
      const userSubscriptions = storedSubscriptions.filter(sub => !isAbandoned(sub));
      const activeCount = userSubscriptions.filter(sub => !sub.disabledAt).length;

      logger.debug(`Found ${userSubscriptions.length} subscriptions for user: ${user.email}`);

      const webPushService = new WebPushService(user.publicKey, user.privateKey, `mailto:${user.email}`, this.env.KV);
      const subscriptionService = new SubscriptionService(this.env.DB);
      const deliveryRetryService = new DeliveryRetryService(this.db, this.env);
      const subscriptionsToDeactivate = new Map<string, { snapshot: string; statusCode: number | null }>();
      const sentEndpoints = new Set<string>();
      const badgeCount = options.badgeCount ?? await this.getUnreadCount(user.email);

      const sendDeviceFallback = async (
        sub: typeof subscriptions.$inferSelect,
        reason: string,
        existingAttemptId?: string,
        detail?: string
      ): Promise<void> => {
        if (!sub.barkFallbackEnabled || !sub.barkDeviceKey) {
          if (existingAttemptId) {
            await deliveryRetryService.markAttemptTerminal(existingAttemptId, reason, detail || reason);
          }
          return;
        }

        try {
          const attemptId = existingAttemptId || (await deliveryRetryService.createAttempt({
              notificationId: notification.id,
              subscriptionId: sub.id,
              userEmail: user.email,
            })).id;
          const sent = await deliveryRetryService.sendFallbackForAttempt(
            attemptId,
            notification,
            sub,
            reason,
            { urgency }
          );

          if (sent) {
            barkFallbackSent = true;
            barkFallbackReason ||= reason;
            barkFallbackError = undefined;
          } else if (!barkFallbackSent) {
            barkFallbackReason ||= reason;
            barkFallbackError ||= 'Bark fallback failed';
          }
        } catch (error) {
          logger.error(`Failed to send Bark fallback for subscription ${sub.id}:`, error);
          if (!barkFallbackSent) {
            barkFallbackReason ||= reason;
            barkFallbackError ||= error instanceof Error ? error.message : 'Bark fallback failed';
          }
        }
      };

      // One phone can leave an inactive row behind after a reinstall. Alert each
      // Bark target once, and leave it to the active row when there is one.
      const barkTarget = (sub: typeof subscriptions.$inferSelect) =>
        sub.barkFallbackEnabled && sub.barkDeviceKey ? `${sub.barkServerUrl || ''}|${sub.barkDeviceKey}` : null;
      const coveredBarkTargets = new Set(userSubscriptions.filter(sub => !sub.disabledAt).map(barkTarget));
      const sendInactiveFallback = async (sub: typeof subscriptions.$inferSelect): Promise<void> => {
        const target = barkTarget(sub);
        if (!target || coveredBarkTargets.has(target)) return;
        coveredBarkTargets.add(target);
        await sendDeviceFallback(sub, 'web-push-subscription-inactive');
      };

      // Concurrent registrations can leave two rows for one endpoint. Retain
      // distinct installations even when they share a device fingerprint.
      userSubscriptions.sort((a, b) => (b.updatedAt?.getTime() || 0) - (a.updatedAt?.getTime() || 0));
      for (const sub of userSubscriptions) {
        let subscription: PushSubscription;
        let message: string;

        try {
          subscription = parseStoredPushSubscription(sub.subscription);
        } catch (error) {
          if (sub.disabledAt) {
            await sendInactiveFallback(sub);
            continue;
          }
          const reason = error instanceof Error ? error.message : 'Invalid stored push subscription';
          logger.warn(`Deactivating invalid stored push subscription ${sub.id}: ${reason}`, {
            subscriptionId: sub.id,
            userEmail: user.email,
          });
          ignoredPushFailures.push({
            subscriptionId: sub.id,
            reason,
          });
          subscriptionsToDeactivate.set(sub.id, { snapshot: sub.subscription, statusCode: null });
          await sendDeviceFallback(sub, 'stored-subscription-invalid');
          continue;
        }

        if (sentEndpoints.has(subscription.endpoint)) continue;
        sentEndpoints.add(subscription.endpoint);
        if (sub.disabledAt) {
          await sendInactiveFallback(sub);
          continue;
        }
        const apple = !!sub.isSafari || isApplePushEndpoint(subscription.endpoint);

        let attempt: Awaited<ReturnType<DeliveryRetryService['createAttempt']>> | undefined;
        try {
          attempt = await deliveryRetryService.createAttempt({
            notificationId: notification.id,
            subscriptionId: sub.id,
            userEmail: user.email,
          });
        } catch (error) {
          // A tracking write must not prevent the actual notification from being sent.
          logger.error(`Failed to create delivery attempt for subscription ${sub.id}:`, error);
        }

        try {
          const deliveryOptions = {
            approvalId: options.approvalId,
            tempAccessToken: options.tempAccessToken,
            approvalState: options.approvalState,
            badgeCount,
            subscriptionId: sub.id,
            attemptId: attempt?.id,
            receiptToken: attempt?.receiptToken || undefined,
          };

          // Format message based on subscription type (Safari vs standard)
          message = apple
            ? this.formatSafariMessage(notification, deliveryOptions)
            : JSON.stringify({
              ...notification,
              ...deliveryOptions,
            });

          if (!apple && !messageFits(message)) {
            const encrypted = notification.type === 'encrypted';
            message = fitPreview(encrypted ? '' : notification.content, content => JSON.stringify({
              id: notification.id,
              title: compactTitle(notification.title),
              type: notification.type,
              createdAt: notification.createdAt,
              content,
              ...deliveryOptions,
            }));
          }
          if (!messageFits(message)) {
            logger.error(`Message size exceeds 4KB limit for notification: ${notification.id}`);
            failedPushes.push({
              subscriptionId: sub.id,
              reason: 'Message size exceeds 4KB limit',
            });
            await sendDeviceFallback(sub, 'web-push-message-too-large', attempt?.id);
            continue;
          }
        } catch (error) {
          logger.error(`Failed to prepare push notification for subscription ${sub.id}:`, error);
          failedPushes.push({
            subscriptionId: sub.id,
            reason: error instanceof Error ? error.message : 'Invalid subscription payload',
          });
          await sendDeviceFallback(sub, 'web-push-message-prepare-failed', attempt?.id);

          continue;
        }

        try {
          logger.debug(`Sending notification to subscription: ${sub.id} (Apple: ${apple})`);
          await webPushService.sendNotification(subscription, message, {
            ttl: DEFAULT_PUSH_TTL_SECONDS,
            topic: getPushTopic(options.topic, notification.id),
            urgency,
          });
        } catch (error) {
          const statusCode = getPushErrorStatusCode(error);
          const pushError = error as Partial<WebPushHttpError> | null;
          const uncertain = apple && pushError?.deliveryUnknown;
          if (!uncertain && isExpiredPushSubscriptionStatusCode(statusCode)) {
            const reason = getPushErrorReason(error, `Web Push subscription expired (${statusCode})`);
            logger.info(`Deactivating expired push subscription ${sub.id}: ${reason}`, {
              subscriptionId: sub.id,
              userEmail: user.email,
              statusCode,
            });
            ignoredPushFailures.push({
              subscriptionId: sub.id,
              reason,
            });
            subscriptionsToDeactivate.set(sub.id, { snapshot: sub.subscription, statusCode });
            await sendDeviceFallback(sub, 'web-push-subscription-expired', attempt?.id);
            continue;
          }

          logger.error(`Failed to send push notification to subscription ${sub.id}:`, error);
          failedPushes.push({
            subscriptionId: sub.id,
            reason: getPushErrorReason(error, 'Web Push send failed'),
          });

          if (uncertain && !sub.barkFallbackAlways) {
            if (attempt) await deliveryRetryService.markAttemptTerminal(attempt.id, 'unconfirmed', 'transport-unknown');
            continue;
          }
          const detail = apple && statusCode
            ? [statusCode, pushError?.providerReason].filter(Boolean).join('/')
            : undefined;
          await sendDeviceFallback(sub, 'web-push-send-failed', attempt?.id, detail);

          try {
            await this.db
              .update(subscriptions)
              .set({
                lastFailureAt: new Date(),
                lastStatusCode: statusCode,
                failureCount: (sub.failureCount || 0) + 1,
                updatedAt: new Date(),
              })
              .where(and(eq(subscriptions.id, sub.id), eq(subscriptions.subscription, sub.subscription)));
          } catch (updateError) {
            logger.error(`Failed to update subscription failure state for ${sub.id}:`, updateError);
          }

          continue;
        }

        successfulPushes += 1;

        // Do not put accepted Apple messages on the automatic fallback queue.
        // recordAck can still promote this state, including a late open.
        if (apple && attempt) {
          try {
            await deliveryRetryService.markAttemptTerminal(attempt.id, 'accepted');
          } catch (error) {
            logger.error('Failed to record Apple Web Push acceptance:', error);
          }
        }

        try {
          await this.db
            .update(subscriptions)
            .set({
              lastSuccessAt: new Date(),
              lastStatusCode: null,
              failureCount: 0,
              updatedAt: new Date(),
            })
            .where(and(eq(subscriptions.id, sub.id), eq(subscriptions.subscription, sub.subscription)));
        } catch (error) {
          logger.error(`Failed to update subscription success state for ${sub.id}:`, error);
        }

        try {
          if (attempt?.id && await deliveryRetryService.shouldSendImmediateFallback(sub)) {
            const reason = sub.barkFallbackAlways ? 'always' : 'subscription-unhealthy';
            const sent = await deliveryRetryService.sendFallbackForAttempt(
              attempt.id,
              notification,
              sub,
              reason,
              { urgency }
            );

            if (sent) {
              barkFallbackSent = true;
              barkFallbackReason ||= reason;
              barkFallbackError = undefined;
            } else if (!barkFallbackSent) {
              barkFallbackReason ||= reason;
              barkFallbackError ||= 'Bark fallback failed';
            }
          }
        } catch (error) {
          logger.error(`Failed to send immediate Bark fallback for subscription ${sub.id}:`, error);
          if (!barkFallbackSent) {
            barkFallbackReason ||= sub.barkFallbackAlways ? 'always' : 'subscription-unhealthy';
            barkFallbackError ||= error instanceof Error ? error.message : 'Bark fallback failed';
          }
        }
      }

      // Clean up invalid or expired subscriptions after the send loop so iteration stays stable.
      for (const [subscriptionId, { snapshot, statusCode }] of subscriptionsToDeactivate) {
        if (await subscriptionService.deactivateSubscription(subscriptionId, snapshot, statusCode)) {
          removedSubscriptions += 1;
          logger.info(`Deactivated invalid or expired subscription: ${subscriptionId}`);
        } else {
          logger.warn(`Invalid or expired subscription was already replaced or could not be updated: ${subscriptionId}`);
        }
      }
      for (const sub of storedSubscriptions.filter(isAbandoned)) {
        await subscriptionService.deleteSubscriptionById(sub.id, sub.subscription);
      }

      if (successfulPushes > 0) {
        try {
          await this.recordWebPushSent(notification.id, user.email);
        } catch (error) {
          logger.error(`Failed to record Web Push sent time for notification ${notification.id}:`, error);
        }
      }

      // Always send server-sent event for new notifications
      try {
        await this.streamService.sendNewNotificationEvent(user.email, notification, {
          approvalState: options.approvalState,
          approvalId: options.approvalId,
        });
      } catch (error) {
        logger.error(`Error sending SSE event for notification ${notification.id}:`, error);
        // Continue execution as SSE failure should not affect the web push result
      }

      // Return result
      if (failedPushes.length > 0) {
        logger.warn(`Some push notifications failed to send for notification: ${notification.id}`, {
          failedCount: failedPushes.length,
          ignoredFailureCount: ignoredPushFailures.length,
          totalCount: userSubscriptions.length
        });
      }

      const deliverySucceeded = successfulPushes > 0 || barkFallbackSent;
      if (!deliverySucceeded) {
        const error = getNoDeliveryError(activeCount, failedPushes, barkFallbackError);
        logger.warn(`No push delivery channel succeeded for notification: ${notification.id}`, {
          totalCount: userSubscriptions.length,
          failedCount: failedPushes.length,
          ignoredFailureCount: ignoredPushFailures.length,
          barkFallbackError,
        });

        return {
          success: false,
          error,
          successfulPushes,
          failedPushes,
          ignoredPushFailures: ignoredPushFailures.length > 0 ? ignoredPushFailures : undefined,
          removedSubscriptions: removedSubscriptions || undefined,
          notificationId: notification.id,
          approvalId: options.approvalId,
          barkFallbackSent,
          barkFallbackReason,
          barkFallbackError,
        };
      }

      logger.debug(`Push delivery succeeded for notification: ${notification.id}`, {
        successfulPushes,
        failedPushes: failedPushes.length,
        ignoredPushFailures: ignoredPushFailures.length,
        removedSubscriptions,
        barkFallbackSent,
      });
      return {
        success: true,
        notificationId: notification.id,
        approvalId: options.approvalId,
        successfulPushes,
        failedPushes: failedPushes.length > 0 ? failedPushes : undefined,
        ignoredPushFailures: ignoredPushFailures.length > 0 ? ignoredPushFailures : undefined,
        removedSubscriptions: removedSubscriptions || undefined,
        barkFallbackSent,
        barkFallbackReason,
        barkFallbackError,
      };
    } catch (error) {
      logger.error(`Error in push service for notification: ${notification.id}:`, error);
      const deliverySucceeded =
        successfulPushes > 0 ||
        barkFallbackSent;

      return {
        success: deliverySucceeded,
        error: deliverySucceeded ? undefined : 'Internal Server Error',
        notificationId: notification.id,
        approvalId: options.approvalId,
        successfulPushes,
        failedPushes: failedPushes.length > 0 ? failedPushes : undefined,
        ignoredPushFailures: ignoredPushFailures.length > 0 ? ignoredPushFailures : undefined,
        removedSubscriptions: removedSubscriptions || undefined,
        barkFallbackSent,
        barkFallbackReason,
        barkFallbackError,
      };
    }
  }
}

const encoder = new TextEncoder();

function messageFits(message: string): boolean {
  return encoder.encode(message).byteLength <= MAX_MESSAGE_SIZE;
}

function compactTitle(value?: string | null): string {
  return value ? Array.from(value.slice(0, 161)).slice(0, 80).join('') : 'AlphaPush';
}

// Budget the actual serialized JSON, including escaping and multi-byte characters.
// Cap the work for very long messages and split only at Unicode code point boundaries.
function fitPreview(body: string, render: (preview: string) => string): string {
  const points = Array.from(body.slice(0, MAX_MESSAGE_SIZE + 1));
  let low = 0;
  let high = Math.min(points.length, MAX_MESSAGE_SIZE);
  const preview = (length: number) => points.slice(0, length).join('') + (length < points.length ? '…' : '');
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (messageFits(render(preview(mid)))) low = mid;
    else high = mid - 1;
  }
  return render(preview(low));
}

function getPushErrorStatusCode(error: unknown): number | null {
  if (error instanceof Error && 'statusCode' in error) {
    const statusCode = (error as Error & { statusCode?: unknown }).statusCode;
    if (typeof statusCode === 'number') {
      return statusCode;
    }
  }

  return null;
}

function getPushErrorReason(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/** Lower urgencies let the push service weigh device power against timeliness. */
function getDefaultUrgency(notification: Notification): PushUrgency {
  return notification.type === 'approval-process' || notification.type === 'critical' ||
    notification.category === 'critical' || notification.category === 'timeSensitive'
    ? 'high'
    : 'normal';
}

function isExpiredPushSubscriptionStatusCode(statusCode: number | null): boolean {
  return statusCode === 404 || statusCode === 410;
}

function getPushTopic(topic: string | undefined, notificationId: string): string {
  const explicitTopic = topic?.trim();
  if (explicitTopic && /^[A-Za-z0-9_-]{1,32}$/.test(explicitTopic)) {
    return explicitTopic;
  }

  return notificationId.slice(0, 32);
}

function parseStoredPushSubscription(subscriptionJson: string): PushSubscription {
  let parsed: unknown;

  try {
    parsed = JSON.parse(subscriptionJson);
  } catch {
    throw new Error('Stored push subscription JSON is invalid');
  }

  const invalidReason = getInvalidPushSubscriptionReason(parsed);
  if (invalidReason) {
    throw new Error(invalidReason);
  }

  return parsed as PushSubscription;
}

function getInvalidPushSubscriptionReason(value: unknown): string | null {
  if (!value || typeof value !== 'object') {
    return 'Stored push subscription is not an object';
  }

  const subscription = value as {
    endpoint?: unknown;
    keys?: {
      auth?: unknown;
      p256dh?: unknown;
    };
  };

  if (typeof subscription.endpoint !== 'string' || !subscription.endpoint.trim()) {
    return 'Stored push subscription endpoint is missing';
  }

  try {
    new URL(subscription.endpoint);
  } catch {
    return 'Stored push subscription endpoint is invalid';
  }

  if (!subscription.keys || typeof subscription.keys !== 'object') {
    return 'Stored push subscription keys are missing';
  }

  if (typeof subscription.keys.auth !== 'string' || !subscription.keys.auth.trim()) {
    return 'Stored push subscription auth key is missing';
  }

  if (typeof subscription.keys.p256dh !== 'string' || !subscription.keys.p256dh.trim()) {
    return 'Stored push subscription p256dh key is missing';
  }

  return null;
}

function getNoDeliveryError(
  subscriptionCount: number,
  failedPushes: Array<{ subscriptionId: string; reason: string }>,
  barkFallbackError?: string
): string {
  if (barkFallbackError) {
    return `No Web Push delivery succeeded; Bark fallback failed: ${barkFallbackError}`;
  }

  if (subscriptionCount === 0) {
    return 'No active Web Push subscriptions';
  }

  if (failedPushes.length > 0) {
    return 'No push delivery channels succeeded';
  }

  return 'No push delivery channels configured';
}
