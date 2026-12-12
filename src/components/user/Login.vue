<template>
  <section class="flex flex-col items-center text-center" aria-labelledby="welcome-heading">
    <img src="/icons/icon-192x192.png?v=2" width="92" height="92" alt="" class="brand-icon welcome-icon" />
    <h1 id="welcome-heading" class="mt-6 text-[clamp(2.25rem,2rem+1.4vw,3rem)] leading-tight font-semibold tracking-[-0.055em]">
      AlphaPush
    </h1>
    <p class="mt-3 max-w-[34ch] text-base leading-6 text-balance text-muted-foreground">
      One inbox for push notifications from your apps and services.
    </p>
    <Button type="button" class="mt-8 min-h-12 w-full max-w-72 rounded-xl text-[15px] shadow-md" @click="handleSubmit">
      <svg viewBox="0 0 24 24" fill="currentColor" class="size-5!" aria-hidden="true"><path d="M12 .5a12 12 0 0 0-3.793 23.385c.6.111.82-.261.82-.577v-2.234c-3.338.726-4.043-1.416-4.043-1.416-.546-1.387-1.333-1.756-1.333-1.756-1.09-.745.083-.729.083-.729 1.205.085 1.839 1.237 1.839 1.237 1.07 1.834 2.807 1.304 3.492.997.108-.775.419-1.305.762-1.604-2.665-.303-5.467-1.334-5.467-5.931 0-1.31.469-2.381 1.236-3.221-.124-.303-.536-1.524.117-3.176 0 0 1.008-.322 3.301 1.23a11.52 11.52 0 0 1 6.006 0c2.291-1.552 3.297-1.23 3.297-1.23.655 1.652.243 2.873.119 3.176.77.84 1.235 1.911 1.235 3.221 0 4.609-2.807 5.625-5.479 5.922.431.372.815 1.103.815 2.222v3.293c0 .319.216.694.825.576A12.001 12.001 0 0 0 12 .5Z" /></svg>
      Continue with GitHub
    </Button>
    <div class="mt-4 flex flex-wrap items-center justify-center gap-x-4">
      <PwaGuidance />
      <a href="/sender" class="app-link">
        <Send class="size-4" aria-hidden="true" />
        Send notification
      </a>
    </div>
  </section>
</template>

<script lang="ts" setup>
import { Send } from '@lucide/vue';
import PwaGuidance from '@/components/mobile/PwaGuidance.vue';
import { Button } from '@/components/ui/button';

const handleSubmit = () => {
  const loginEvent = new CustomEvent('login', {
    detail: { provider: 'github' },
    bubbles: true,
    composed: true,
  });

  document.dispatchEvent(loginEvent);
};
</script>

<style scoped>
.welcome-icon {
  box-shadow:
    0 0 0 1px hsl(0 0% 52% / 0.5),
    0 0 0 5px hsl(0 0% 60% / 0.08),
    0 12px 24px -8px hsl(225 20% 5% / 0.35),
    0 0 70px hsl(220 32% 76% / 0.2);
}
</style>
