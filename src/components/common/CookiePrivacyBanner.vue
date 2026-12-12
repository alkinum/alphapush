<script setup lang="ts">
import { ref, onMounted } from 'vue';
import { Button } from '@/components/ui/button';

defineProps<{ welcome: boolean }>();
const isVisible = ref(false);

onMounted(() => {
  isVisible.value = !localStorage.getItem('cookiesAccepted');
});

const acceptCookies = () => {
  localStorage.setItem('cookiesAccepted', 'true');
  isVisible.value = false;
};
</script>

<template>
  <footer v-if="welcome || isVisible" class="privacy" :class="{ 'sticky bottom-0 z-10': !welcome }">
    <div v-if="isVisible" class="app-surface mx-auto flex max-w-2xl items-center gap-3 rounded-xl border bg-card px-4 py-3 sm:gap-5">
      <p class="text-xs leading-relaxed text-muted-foreground">
        We use cookies and device information to improve your experience. By continuing, you agree to our
        <a href="/privacy-policy" class="text-foreground underline underline-offset-2">Privacy Policy</a>.
      </p>
      <Button class="shrink-0" @click="acceptCookies" variant="secondary" size="sm">Accept</Button>
    </div>
    <a v-else href="/privacy-policy" class="app-link text-xs">Privacy Policy</a>
  </footer>
</template>

<style scoped>
.privacy {
  display: grid;
  justify-items: center;
  padding: 1rem 1rem max(1.25rem, env(safe-area-inset-bottom));
}
.privacy.sticky { padding-inline: 0; }
</style>
