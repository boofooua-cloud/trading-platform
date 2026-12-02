<script setup lang="ts">
import { computed } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import type { Period } from '../core/filters'
import { t } from '../lib/i18n'
import { PERIODS, periodLabel } from '../store/view'
import Popover from './Popover.vue'

/** Выбор периода: готовые отрезки и свой диапазон дат */
const props = defineProps<{ modelValue: Period; align?: 'left' | 'right' }>()
const emit = defineEmits<{ 'update:modelValue': [p: Period] }>()

const iso = (ms?: number) => {
  if (ms == null) return ''
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
const from = computed(() => (props.modelValue.id === 'custom' ? iso(props.modelValue.from) : ''))
const to = computed(() => (props.modelValue.id === 'custom' ? iso(props.modelValue.to) : ''))

/** Свой диапазон: с начала первого дня до конца последнего, по местному времени */
function setCustom(which: 'from' | 'to', value: string) {
  const cur = props.modelValue.id === 'custom' ? props.modelValue : { id: 'custom' as const }
  const next: Period = { id: 'custom', from: cur.from, to: cur.to }
  if (!value) delete next[which]
  else {
    const [y, m, d] = value.split('-').map(Number)
    next[which] = which === 'from' ? new Date(y, m - 1, d).getTime() : new Date(y, m - 1, d + 1).getTime() - 1
  }
  emit('update:modelValue', next)
}
</script>

<template>
  <Popover :align="align">
    <template #button="{ toggle, open }">
      <button class="btn bordered pp-btn" :class="{ on: open }" @click="toggle"><Icon name="clock" :size="16" /> {{ periodLabel(modelValue) }} <Icon name="chevron" :size="14" /></button>
    </template>
    <template #default="{ close }">
      <button v-for="p in PERIODS" :key="p.id" class="menu-item" :class="{ on: modelValue.id === p.id }" @click="(emit('update:modelValue', { id: p.id }), close())">{{ p.label() }}</button>
      <div class="menu-sep" />
      <div class="pp-custom">
        <span class="muted">{{ t('Свой период') }}</span>
        <div class="pp-dates">
          <input type="date" class="field" :value="from" :aria-label="t('С даты')" @change="setCustom('from', ($event.target as HTMLInputElement).value)" />
          <span class="muted">–</span>
          <input type="date" class="field" :value="to" :aria-label="t('По дату')" @change="setCustom('to', ($event.target as HTMLInputElement).value)" />
        </div>
      </div>
    </template>
  </Popover>
</template>

<style>
.pp-btn {
  gap: 6px;
}
.pp-custom {
  padding: 6px 10px 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  font-size: 12px;
}
.pp-dates {
  display: flex;
  align-items: center;
  gap: 6px;
}
.pp-dates .field {
  width: 140px;
  padding: 0 6px;
}
</style>
