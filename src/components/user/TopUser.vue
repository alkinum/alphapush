<template>
  <div class="flex items-center" :style="{ display: isVisible ? 'flex' : 'none' }">
    <DropdownMenu>
      <DropdownMenuTrigger class="flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-lg" aria-label="Account settings">
        <Avatar class="size-9 border border-border font-semibold">
          <AvatarFallback>{{ userInitials }}</AvatarFallback>
        </Avatar>
        <span class="hidden max-w-[140px] truncate text-sm font-medium sm:block">{{ displayName }}</span>
        <ChevronDown class="hidden size-4 text-muted-foreground sm:block" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" class="w-52 rounded-xl p-1.5">
        <DropdownMenuItem v-if="localPushToken" class="min-h-10" @select="copyPushToken">
          <Copy aria-hidden="true" /> Copy push token
        </DropdownMenuItem>
        <DropdownMenuItem class="min-h-10" @select="openUserSettings">
          <Settings aria-hidden="true" /> Settings
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem class="min-h-10" @select="handleLogout">
          <LogOut aria-hidden="true" /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <UserSettings ref="userSettingsRef" :initial-push-token="localPushToken" :user-info="props.userInfo" />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from '@/components/ui/dropdown-menu';
import { Avatar, AvatarFallback } from '@/components/ui/avatar';
import { ChevronDown, Copy, LogOut, Settings } from '@lucide/vue';

import type { UserRole } from '@/auth';
import { useToast } from '@/components/ui/sonner';

import UserSettings from './UserSettings.vue';

interface UserInfo {
  email: string;
  nickname?: string;
  pushToken?: string;
  role?: UserRole;
}

const props = defineProps<{
  userInfo: UserInfo;
}>();

const isVisible = ref(false);
const localPushToken = ref(props.userInfo.pushToken);
const userSettingsRef = ref<InstanceType<typeof UserSettings> | null>(null);

const displayName = computed(() => {
  if (props.userInfo.nickname) {
    return props.userInfo.nickname;
  }
  const email = props.userInfo.email;
  if (email.length > 20) {
    const [prefix, suffix] = email.split('@');
    return `${prefix.slice(0, 3)}...${prefix.slice(-3)}@${suffix}`;
  }
  return email;
});

const userInitials = computed(() => {
  const name = props.userInfo.nickname || props.userInfo.email.split('@')[0];
  return name.slice(0, 2).toUpperCase();
});

const handleLogout = () => {
  document.dispatchEvent(new CustomEvent('logout'));
};

const { toast } = useToast();

const copyPushToken = () => {
  if (localPushToken.value) {
    navigator.clipboard
      .writeText(localPushToken.value)
      .then(() => {
        toast({
          title: 'Success',
          description: 'Push token copied to clipboard!',
          duration: 3000,
        });
      })
      .catch((err) => {
        console.error('Failed to copy push token: ', err);
        toast({
          title: 'Error',
          description: 'Failed to copy push token. Please try again.',
          variant: 'destructive',
          duration: 3000,
        });
      });
  }
};

const openUserSettings = () => {
  if (userSettingsRef.value) {
    userSettingsRef.value.openSettings();
  }
};

const handleNewPushToken = (event: CustomEvent<{ pushToken: string }>) => {
  localPushToken.value = event.detail.pushToken;
};

onMounted(() => {
  document.addEventListener('newPushToken', handleNewPushToken as EventListener);
  const topUserServer = document.getElementById('top-user-server');
  if (topUserServer) {
    topUserServer.remove();
  }
  isVisible.value = true;
});

onUnmounted(() => {
  document.removeEventListener('newPushToken', handleNewPushToken as EventListener);
});

// Watch for changes in the userInfo prop
watch(
  () => props.userInfo.pushToken,
  (newToken) => {
    if (newToken !== undefined) {
      localPushToken.value = newToken;
    }
  },
);
</script>
