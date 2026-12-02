<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'

/** Кнопка с выпадающей панелью. Закрывается по щелчку мимо и по Escape */
defineProps<{ align?: 'left' | 'right' }>()
const open = ref(false)
const root = ref<HTMLElement | null>(null)

function onDown(e: PointerEvent) {
  if (open.value && root.value && !root.value.contains(e.target as Node)) open.value = false
}
function onKey(e: KeyboardEvent) {
  if (e.key === 'Escape' && open.value) {
    e.stopPropagation()
    open.value = false
  }
}
onMounted(() => {
  document.addEventListener('pointerdown', onDown, true)
  document.addEventListener('keydown', onKey, true)
})
onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDown, true)
  document.removeEventListener('keydown', onKey, true)
})
const close = () => (open.value = false)
defineExpose({ close })
</script>

<template>
  <span ref="root" class="pop">
    <slot name="button" :open="open" :toggle="() => (open = !open)" />
    <div v-if="open" class="pop-panel menu" :class="align ?? 'left'"><slot :close="close" /></div>
  </span>
</template>

<style>
.pop {
  position: relative;
  display: inline-flex;
}
.pop-panel {
  position: absolute;
  top: calc(100% + 6px);
  z-index: 40;
  min-width: 200px;
  max-width: min(92vw, 420px);
  max-height: min(70vh, 520px);
  overflow-y: auto;
}
.pop-panel.left {
  left: 0;
}
.pop-panel.right {
  right: 0;
}
</style>
