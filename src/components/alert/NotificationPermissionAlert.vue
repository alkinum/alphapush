<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue';
import { BellRing, LoaderCircle, RefreshCw } from '@lucide/vue';
import { Button } from '@/components/ui/button';
import { useToast } from '@/components/ui/sonner/use-toast';
import { getUserFingerprint, hasActiveWebPushSubscription, repairPushSubscription } from '@/modules/pushSubscription';

type AlertMode = 'permission' | 'repair' | null;

interface SubscriptionHealthResponse {
  total: number;
  needsRepair: boolean;
  failingCount: number;
  staleCount: number;
}

const alertMode = ref<AlertMode>(null);
const isIOS = ref(false);
const isCheckingHealth = ref(false);
const isRepairing = ref(false);
const repairDescription = ref('Notifications need to be repaired on this device.');
const { toast } = useToast();

onMounted(() => {
  isIOS.value = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  void evaluateNotificationState();
  document.addEventListener('subscriptionSuccess', handleSubscriptionSuccess);
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('online', handleOnline);
});

onUnmounted(() => {
  document.removeEventListener('subscriptionSuccess', handleSubscriptionSuccess);
  document.removeEventListener('visibilitychange', handleVisibilityChange);
  window.removeEventListener('online', handleOnline);
});

const requestPermission = async () => {
  if ('Notification' in window) {
    const permission = await Notification.requestPermission();
    if (permission === 'granted') {
      alertMode.value = null;
      document.dispatchEvent(new Event('notificationPermissionGranted'));
      window.dispatchEvent(new Event('notificationPermissionGranted'));
      setTimeout(() => {
        void evaluateNotificationState();
      }, 1000);
    } else if (permission === 'denied') {
      if (isIOS.value) {
        toast({
          title: 'Notification Permission Denied',
          description: 'Open Settings → Notifications → AlphaPush and turn on Allow Notifications.',
          variant: 'destructive',
        });
      } else {
        toast({
          title: 'Notification Permission Denied',
          description: 'Please enable notifications in your browser settings to receive push messages.',
          variant: 'destructive',
        });
      }
    }
  }
};

const repairNotifications = async () => {
  try {
    isRepairing.value = true;
    const success = await repairPushSubscription();

    if (!success) {
      throw new Error('Repair failed');
    }

    toast({
      title: 'Subscription updated',
      description: 'Send a test message to check delivery on this device.',
    });

    alertMode.value = null;
    await evaluateNotificationState();
  } catch (error) {
    console.error('Failed to repair notification subscription:', error);
    toast({
      title: 'Repair Failed',
      description: 'Please reload the app and try again.',
      variant: 'destructive',
    });
  } finally {
    isRepairing.value = false;
  }
};

async function evaluateNotificationState() {
  if (!('Notification' in window)) {
    alertMode.value = null;
    return;
  }

  if (Notification.permission === 'default') {
    alertMode.value = 'permission';
    return;
  }

  if (Notification.permission !== 'granted' || !supportsWebPush()) {
    alertMode.value = null;
    return;
  }

  try {
    isCheckingHealth.value = true;
    const [hasLocalSubscription, serverHealth] = await Promise.all([
      hasActiveWebPushSubscription(),
      getSubscriptionHealth(),
    ]);

    if (!hasLocalSubscription) {
      repairDescription.value = 'Notifications are allowed, but this browser has no active subscription.';
      alertMode.value = 'repair';
      return;
    }

    if (serverHealth?.needsRepair) {
      repairDescription.value =
        serverHealth.total === 0
          ? 'This device is not registered on the server.'
          : 'Recent push delivery attempts indicate this subscription may be stale.';
      alertMode.value = 'repair';
      return;
    }

    alertMode.value = null;
  } catch (error) {
    console.debug('Skipping subscription health alert:', error);
  } finally {
    isCheckingHealth.value = false;
  }
}

async function getSubscriptionHealth(): Promise<SubscriptionHealthResponse | null> {
  const fingerprint = getUserFingerprint(document.body.dataset.userEmail || '');
  if (!fingerprint) return { total: 0, needsRepair: true, failingCount: 0, staleCount: 0 };
  const response = await fetch(`/api/subscription?fingerprint=${encodeURIComponent(fingerprint)}`, {
    method: 'GET',
    credentials: 'include',
  });

  if (!response.ok) {
    return null;
  }

  return (await response.json()) as SubscriptionHealthResponse;
}

function supportsWebPush(): boolean {
  return ('serviceWorker' in navigator && 'PushManager' in window) || 'pushManager' in window;
}

function handleSubscriptionSuccess() {
  void evaluateNotificationState();
}

function handleVisibilityChange() {
  if (document.visibilityState === 'visible') {
    void evaluateNotificationState();
  }
}

function handleOnline() {
  void evaluateNotificationState();
}
</script>

<template>
  <aside v-if="alertMode" class="mb-6 flex flex-wrap items-center gap-3 rounded-xl border bg-card p-4">
    <div class="flex flex-1 items-start gap-3">
      <BellRing class="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
      <div class="min-w-40">
        <p class="text-sm font-semibold">{{ alertMode === 'permission' ? 'Enable notifications' : 'Reconnect this device' }}</p>
        <p class="mt-1 text-[13px] leading-5 text-muted-foreground">
          {{ alertMode === 'permission' ? 'Get alerts even when your inbox is closed.' : repairDescription }}
        </p>
      </div>
    </div>
    <Button v-if="alertMode === 'permission'" class="w-full sm:w-auto" size="sm" @click="requestPermission">
      Allow notifications
    </Button>
    <Button v-else class="w-full sm:w-auto" @click="repairNotifications" size="sm" :disabled="isCheckingHealth || isRepairing">
      <component :is="isRepairing ? LoaderCircle : RefreshCw" :class="{ 'motion-safe:animate-spin': isRepairing }" aria-hidden="true" />
      {{ isRepairing ? 'Repairing…' : 'Repair notifications' }}
    </Button>
  </aside>
</template>
