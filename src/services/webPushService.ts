import { buildPushPayload, type PushSubscription, type PushMessage, type VapidKeys } from '@block65/webcrypto-web-push';
import { isApplePushEndpoint } from '@/utils/applePush';

const DEFAULT_PUSH_TTL_SECONDS = 60 * 60 * 24 * 28;
const MAX_ATTEMPTS = 3;
const REQUEST_TIMEOUT_MS = 8000;
const MAX_RETRY_DELAY_MS = 2000;

// VAPID tokens issued by the builder expire in 12 hours. Reuse the same
// authorization across Worker isolates, with ample margin before expiry.
const APPLE_AUTH_TTL_SECONDS = 6 * 60 * 60;
const APPLE_REASONS = new Set([
  'BadTtl', 'BadUrgency', 'BadWebPushRequest', 'BadWebPushTopic', 'VapidPkHashMismatch',
  'IdleTimeout', 'BadAuthorizationHeader', 'BadJwtToken', 'BadVapidPublicKey', 'BadPath',
  'MethodNotAllowed', 'PayloadTooLarge', 'TooManyRequests', 'InternalServerError', 'ServiceUnavailable',
]);

export interface PushAuthCache {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options: { expirationTtl: number }): Promise<void>;
}

export interface WebPushHttpError extends Error {
  statusCode: number;
  statusText: string;
  providerReason?: string;
  deliveryUnknown?: boolean;
}

export class WebPushService {
  private vapid: VapidKeys;

  constructor(vapidPublicKey: string, vapidPrivateKey: string, vapidSubject: string, private readonly cache?: PushAuthCache) {
    this.vapid = {
      publicKey: vapidPublicKey,
      privateKey: vapidPrivateKey,
      subject: vapidSubject,
    };
  }

  private async appleAuthorization(endpoint: string, fresh: string): Promise<string> {
    if (!this.cache) return fresh;
    try {
      const identity = JSON.stringify([new URL(endpoint).origin, this.vapid.publicKey, this.vapid.subject]);
      const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
      const key = 'webpush:vapid:' + Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('');
      const existing = await this.cache.get(key);
      if (existing) return existing;
      await this.cache.put(key, fresh, { expirationTtl: APPLE_AUTH_TTL_SECONDS });
    } catch {
      // A cache outage must not block the already signed request.
    }
    return fresh;
  }

  async sendNotification(subscription: PushSubscription, message: string, options?: PushMessage['options']) {
    const pushMessage: PushMessage = {
      data: message,
      options: { ttl: DEFAULT_PUSH_TTL_SECONDS, ...options },
    };

    const payload = await buildPushPayload(pushMessage, subscription, this.vapid);

    const apple = isApplePushEndpoint(subscription.endpoint);
    if (apple) {
      payload.headers.authorization = await this.appleAuthorization(subscription.endpoint, payload.headers.authorization);
    }

    let deliveryUnknown = false;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let response: Response;
      try {
        response = await fetch(subscription.endpoint, {
          method: payload.method,
          headers: payload.headers,
          body: payload.body as BodyInit,
          // A redirect must not forward the signed request to a different host.
          redirect: 'manual',
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch {
        // A timeout may follow acceptance. Never infer a definite failure from
        // a later rejection of a retry for the same delivery.
        deliveryUnknown = true;
        if (attempt === MAX_ATTEMPTS - 1) {
          throw Object.assign(new Error('Web Push delivery could not be confirmed'), { deliveryUnknown });
        }
        await waitBeforeRetry(attempt);
        continue;
      }

      const retryable = response.status === 429 || response.status >= 500;
      const retryAfter = getRetryAfterMs(response.headers.get('Retry-After'));
      if (retryable && attempt < MAX_ATTEMPTS - 1 && retryAfter <= MAX_RETRY_DELAY_MS) {
        await response.body?.cancel();
        await waitBeforeRetry(attempt, retryAfter);
        continue;
      }

      if (!response.ok) {
        const providerReason = apple ? await readAppleReason(response) : undefined;
        if (!apple) await response.body?.cancel();
        const statusText = response.statusText || 'Unknown status';
        const bodySuffix = providerReason ? `: ${providerReason}` : '';
        const error = new Error(`Web Push endpoint returned ${response.status} ${statusText}${bodySuffix}`) as WebPushHttpError;
        error.statusCode = response.status;
        error.statusText = statusText;
        error.providerReason = providerReason;
        error.deliveryUnknown = deliveryUnknown;
        throw error;
      }

      return true;
    }
    return false;
  }
}

function getRetryAfterMs(value: string | null): number {
  if (!value) return 0;
  const seconds = Number(value);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(delay) ? Math.max(0, delay) : 0;
}

async function waitBeforeRetry(attempt: number, minimum = 0): Promise<void> {
  const delay = Math.max(minimum, 250 * 2 ** attempt + Math.floor(Math.random() * 250));
  await new Promise((resolve) => setTimeout(resolve, delay));
}

async function readAppleReason(response: Response): Promise<string | undefined> {
  try {
    const { reason } = await response.json() as { reason?: unknown };
    return typeof reason === 'string' && APPLE_REASONS.has(reason) ? reason : undefined;
  } catch {
    return undefined;
  }
}
