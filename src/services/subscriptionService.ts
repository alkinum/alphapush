import { and, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { subscriptions } from '@/schema';
import type { D1Database } from '@cloudflare/workers-types';
import { logger } from '@/utils/logger';

export class SubscriptionService {
  private db: ReturnType<typeof getDb>;

  constructor(d1: D1Database) {
    this.db = getDb(d1);
    logger.debug('SubscriptionService initialized');
  }

  /** Stop Web Push to a dead endpoint, unless the device has already replaced it. */
  async deactivateSubscription(id: string, snapshot: string, statusCode: number | null): Promise<boolean> {
    try {
      const now = new Date();
      const result = await this.db
        .update(subscriptions)
        .set({ disabledAt: now, lastFailureAt: now, lastStatusCode: statusCode, updatedAt: now })
        .where(and(eq(subscriptions.id, id), eq(subscriptions.subscription, snapshot)))
        .returning({ id: subscriptions.id })
        .get();
      return !!result;
    } catch (error) {
      logger.error(`Error deactivating subscription with ID: ${id}:`, error);
      return false;
    }
  }

  async deleteSubscriptionById(id: string, snapshot: string): Promise<boolean> {
    try {
      logger.debug(`Attempting to delete subscription with ID: ${id}`);
      const result = await this.db
        .delete(subscriptions)
        .where(and(eq(subscriptions.id, id), eq(subscriptions.subscription, snapshot)))
        .returning({ deletedId: subscriptions.id })
        .get();

      const success = !!result;
      if (success) {
        logger.info(`Successfully deleted subscription with ID: ${id}`);
      } else {
        logger.warn(`No subscription found with ID: ${id}`);
      }
      return success;
    } catch (error) {
      logger.error(`Error deleting subscription with ID: ${id}:`, error);
      return false;
    }
  }
}
