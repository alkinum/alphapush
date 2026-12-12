<script setup lang="ts">
import { useTemplateRef, watch } from 'vue';
import { useResizeObserver, useScroll } from '@vueuse/core';
import { ChevronLeft, ChevronRight } from '@lucide/vue';
import { Button } from '@/components/ui/button';

interface Category {
  id: string;
  name: string;
  count?: number;
}

const props = defineProps<{ categories: Category[]; currentCategory: string }>();
const emit = defineEmits<{ categoryChange: [categoryId: string] }>();

const viewport = useTemplateRef('viewport');
const row = useTemplateRef('row');
const { arrivedState, measure } = useScroll(viewport);
useResizeObserver([viewport, row], measure);

function scrollCategories(direction: number) {
  const el = viewport.value;
  if (el) el.scrollBy({ left: direction * el.clientWidth * 0.75 });
}

// Keep the active filter in view after switching groups or following a push link.
watch(() => [props.currentCategory, props.categories], () => {
  const el = viewport.value;
  const active = row.value?.querySelector<HTMLElement>('[aria-pressed="true"]');
  if (!el || !active) return;
  const left = active.offsetLeft - el.scrollLeft;
  if (left < 48 || left + active.offsetWidth > el.clientWidth - 48) {
    el.scrollLeft = active.offsetLeft - (el.clientWidth - active.offsetWidth) / 2;
  }
}, { flush: 'post' });
</script>

<template>
  <div class="relative min-w-0" role="group" aria-label="Notification category">
    <div
      ref="viewport"
      class="overflow-x-auto scroll-px-12 motion-safe:scroll-smooth [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      :class="{ 'fade-start': !arrivedState.left, 'fade-end': !arrivedState.right }"
    >
      <div ref="row" class="relative flex w-max gap-1">
        <button
          v-for="category in categories"
          :key="category.id"
          type="button"
          :aria-pressed="currentCategory === category.id"
          class="app-action flex min-h-9 items-center gap-1.5 rounded-lg px-3 text-[13px] font-medium transition-colors focus-visible:-outline-offset-2"
          :class="currentCategory === category.id
            ? 'bg-primary text-primary-foreground shadow-sm'
            : 'text-muted-foreground hover:bg-muted hover:text-foreground'"
          @click="emit('categoryChange', category.id)"
        >
          <span class="max-w-40 truncate">{{ category.name }}</span>
          <span
            v-if="category.count"
            class="inline-flex min-h-4 min-w-4 items-center justify-center rounded-sm px-1 text-[10px] font-semibold tabular-nums"
            :class="currentCategory === category.id ? 'bg-primary-foreground/15' : 'bg-muted'"
          >
            {{ category.count }}
          </span>
        </button>
      </div>
    </div>
    <Button
      v-if="!arrivedState.left"
      variant="ghost" size="icon-sm" aria-label="Previous categories"
      class="absolute inset-y-0 left-0 my-auto text-muted-foreground"
      @click="scrollCategories(-1)"
    >
      <ChevronLeft aria-hidden="true" />
    </Button>
    <Button
      v-if="!arrivedState.right"
      variant="ghost" size="icon-sm" aria-label="More categories"
      class="absolute inset-y-0 right-0 my-auto text-muted-foreground"
      @click="scrollCategories(1)"
    >
      <ChevronRight aria-hidden="true" />
    </Button>
  </div>
</template>

<style scoped>
.fade-start { --left: 3.25rem; }
.fade-end { --right: 3.25rem; }
.fade-start, .fade-end {
  mask-image: linear-gradient(to right,
    transparent calc(var(--left, 0px) * 0.6), black var(--left, 0px),
    black calc(100% - var(--right, 0px)), transparent calc(100% - var(--right, 0px) * 0.6));
}
</style>
