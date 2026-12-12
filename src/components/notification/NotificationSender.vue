<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue';
import { useToast } from '@/components/ui/sonner/use-toast';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { Card } from '@/components/ui/card';
import { ChevronDown, Eye, EyeOff, LoaderCircle, Send, SlidersHorizontal } from '@lucide/vue';
import { Checkbox } from '@/components/ui/checkbox';
import { getPushDeliveryWarning, hasConfirmedPushDelivery, type PushApiResponse } from '@/utils/pushResponse';

interface Session {
  user?: {
    email?: string;
    name?: string;
  };
}

interface Props {
  session: Session | null;
  initialPushToken: string | null;
}

interface PushPayload {
  pushToken: string;
  content: string;
  title?: string;
  subtitle?: string;
  category?: string;
  group?: string;
  icon_url?: string;
  type?: string;
  webhook_url?: string;
  topic?: string;
  navigate_url?: string;
  extra?: Record<string, any>;
}

const props = defineProps<Props>();
const { toast } = useToast();

// Form state
const pushToken = ref(props.initialPushToken || '');
const showToken = ref(false);
const title = ref('');
const body = ref('');
const group = ref('');
const category = ref('');
const url = ref('');
const icon = ref('');
const isSubmitting = ref(false);
const preserveInputs = ref(true); // Default to true for preserving inputs

// Handle new push token event
const handleNewPushToken = (event: CustomEvent) => {
  const { pushToken: newPushToken } = event.detail;
  if (newPushToken) {
    pushToken.value = newPushToken;
  }
};

// Setup event listeners
onMounted(() => {
  document.addEventListener('newPushToken', handleNewPushToken as EventListener);
});

onUnmounted(() => {
  document.removeEventListener('newPushToken', handleNewPushToken as EventListener);
});

// Clear form function
function clearForm() {
  showToken.value = false;
  title.value = '';
  body.value = '';
  group.value = '';
  category.value = '';
  url.value = '';
  icon.value = '';

  toast({
    title: 'Message cleared',
    description: 'Your push token is unchanged.',
  });
}

// Send notification
async function sendNotification() {
  if (isSubmitting.value) return;
  if (!pushToken.value.trim()) {
    toast({
      title: 'Error',
      description: 'Push token is required',
      variant: 'destructive',
    });
    return;
  }

  if (!body.value.trim()) {
    toast({
      title: 'Error',
      description: 'Notification body is required',
      variant: 'destructive',
    });
    return;
  }

  isSubmitting.value = true;

  try {
    // Build the payload for the /api/push endpoint
    const payload: PushPayload = {
      pushToken: pushToken.value.trim(),
      content: body.value,
    };

    // Add optional fields if they exist
    if (title.value) {
      payload.title = title.value;
    }

    if (group.value) {
      payload.group = group.value;
    }

    if (category.value) {
      payload.category = category.value;
    }

    if (url.value) {
      payload.navigate_url = url.value;
    }

    if (icon.value) {
      payload.icon_url = icon.value;
    }

    // Send the notification using the proper API endpoint
    const response = await fetch('/api/push', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });

    const result = (await response.json().catch(() => ({}))) as PushApiResponse;
    const deliveryWarning = getPushDeliveryWarning(result);

    if (hasConfirmedPushDelivery(result)) {
      toast({
        title: deliveryWarning ? 'Notification sent' : 'Success',
        description: deliveryWarning || `Notification sent successfully (ID: ${result.notificationId})`,
        variant: deliveryWarning ? 'warning' : undefined,
      });

      // Clear form fields if preserve inputs is not checked
      if (!preserveInputs.value) {
        title.value = '';
        body.value = '';
        category.value = '';
        group.value = '';
        url.value = '';
        icon.value = '';
      }
    } else if (!response.ok) {
      toast({
        title: 'Error',
        description: result.error || 'Failed to send notification',
        variant: 'destructive',
      });
    } else {
      toast({
        title: 'Error',
        description: result.error || 'Failed to send notification',
        variant: 'destructive',
      });
    }
  } catch (error) {
    console.error('Error sending notification:', error);
    toast({
      title: 'Error',
      description: 'An unexpected error occurred',
      variant: 'destructive',
    });
  } finally {
    isSubmitting.value = false;
  }
}
</script>

<template>
  <h1 class="page-title mb-5">Send notification</h1>
  <Card>
    <form id="notification-sender" @submit.prevent="sendNotification">
      <div class="space-y-5 p-4 sm:p-6">
        <div class="grid gap-2">
          <Label for="push-token">Push token</Label>
          <div class="relative">
            <Input
              id="push-token"
              v-model="pushToken"
              :type="showToken ? 'text' : 'password'"
              autocomplete="off"
              autocapitalize="none"
              :spellcheck="false"
              placeholder="Enter a recipient’s token"
              class="pr-12"
              required
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              class="absolute inset-y-0 right-0 h-full text-muted-foreground"
              :aria-label="showToken ? 'Hide push token' : 'Show push token'"
              @click="showToken = !showToken"
            >
              <component :is="showToken ? EyeOff : Eye" aria-hidden="true" />
            </Button>
          </div>
          <p v-if="!props.session" class="text-xs leading-5 text-muted-foreground">
            <a href="/" class="text-foreground underline underline-offset-2">Sign in</a> to use your own token.
          </p>
        </div>
        <div class="grid gap-2">
          <Label for="title">Title <span class="ml-1 text-xs font-normal text-muted-foreground">Optional</span></Label>
          <Input id="title" v-model="title" placeholder="Notification title" />
        </div>
        <div class="grid gap-2">
          <Label for="body">Message</Label>
          <Textarea id="body" v-model="body" placeholder="Write your notification…" rows="5" required />
        </div>
      </div>

      <details class="group border-y px-4 sm:px-6">
        <summary class="flex min-h-13 list-none items-center gap-2 rounded-sm text-sm font-medium [&::-webkit-details-marker]:hidden">
          <SlidersHorizontal class="size-4 text-muted-foreground" aria-hidden="true" />
          Delivery options
          <span class="hidden text-xs font-normal text-muted-foreground sm:inline">Group, category and URLs</span>
          <ChevronDown class="ml-auto size-4 text-muted-foreground group-open:rotate-180" aria-hidden="true" />
        </summary>
        <div class="grid gap-4 pt-1 pb-6 sm:grid-cols-2">
          <div class="grid gap-2">
            <Label for="group">Group</Label>
            <Input id="group" v-model="group" placeholder="Group name" />
          </div>
          <div class="grid gap-2">
            <Label for="category">Category</Label>
            <Input id="category" v-model="category" placeholder="Category name" />
          </div>
          <div class="grid gap-2 sm:col-span-2">
            <Label for="url">Open on tap</Label>
            <Input id="url" v-model="url" type="url" placeholder="https://example.com" />
          </div>
          <div class="grid gap-2 sm:col-span-2">
            <Label for="icon">Icon URL</Label>
            <Input id="icon" v-model="icon" type="url" placeholder="https://example.com/icon.png" />
          </div>
        </div>
      </details>

      <div class="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:px-6 sm:py-5">
        <div class="mr-auto flex items-center gap-2">
          <Checkbox id="preserve-inputs" v-model="preserveInputs" />
          <Label for="preserve-inputs" class="flex min-h-11 cursor-pointer items-center text-[13px] font-normal">Keep message after sending</Label>
        </div>
        <div class="flex items-center gap-2">
          <Button variant="ghost" @click="clearForm" type="button" :disabled="isSubmitting">Clear</Button>
          <Button type="submit" :disabled="isSubmitting" class="min-w-28 flex-1">
            <LoaderCircle v-if="isSubmitting" class="motion-safe:animate-spin" aria-hidden="true" />
            <Send v-else aria-hidden="true" />
            {{ isSubmitting ? 'Sending…' : 'Send' }}
          </Button>
        </div>
      </div>
    </form>
  </Card>
</template>
