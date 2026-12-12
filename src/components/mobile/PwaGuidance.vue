<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { Download } from '@lucide/vue';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';

defineProps<{ compact?: boolean }>();

const installed = ref(false);
const steps = ref([
  'Open your browser’s menu or select the install icon in the address bar.',
  'Choose “Install AlphaPush” or “Add to Dock” if available.',
  'Confirm, then open AlphaPush from your apps.',
]);

onMounted(() => {
  installed.value = window.matchMedia('(display-mode: standalone)').matches;
  if (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
    steps.value = ['Open this page in Safari and tap Share.', 'Choose “Add to Home Screen”.', 'Tap Add, then open AlphaPush from your Home Screen.', 'Sign in and tap “Allow notifications” to receive alerts.'];
  } else if (/Android/.test(navigator.userAgent)) {
    steps.value = ['Open the browser menu.', 'Choose “Install app” or “Add to Home screen”.', 'Confirm, then open AlphaPush from your Home screen.'];
  }
});
</script>

<template>
  <Dialog v-if="!installed">
    <DialogTrigger class="app-link min-w-11" aria-label="Install app" title="Install app">
      <Download class="size-4" aria-hidden="true" />
      <span :class="{ 'hidden sm:inline': compact }">Install app</span>
    </DialogTrigger>
    <DialogContent class="max-w-sm">
      <DialogHeader class="text-left">
        <img src="/icons/favicon.png?v=2" width="44" height="44" alt="" class="brand-icon mb-3" />
        <DialogTitle>Install AlphaPush</DialogTitle>
        <DialogDescription>Open your inbox directly from your device.</DialogDescription>
      </DialogHeader>
      <ol class="space-y-4 pt-2">
        <li v-for="(step, index) in steps" :key="step" class="flex items-start gap-3 text-sm leading-6">
          <span class="grid size-6 shrink-0 place-items-center rounded-full bg-muted text-xs font-semibold" aria-hidden="true">{{ index + 1 }}</span>
          {{ step }}
        </li>
      </ol>
    </DialogContent>
  </Dialog>
</template>
