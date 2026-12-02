<script setup lang="ts">
import { computed, ref } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import { filterCount, type TradeFilter } from '../core/filters'
import { METRICS, isOrdered, type Bucket, type DimId } from '../core/metrics'
import { BUCKET_LABELS, DIM_LABELS, METRIC_HINTS, VIEW_LABELS, metricLabel, viewsFor, type WidgetDef } from '../lib/catalog'
import { plural, t } from '../lib/i18n'
import FilterDialog from './FilterDialog.vue'
import PeriodPicker from './PeriodPicker.vue'

/** Состав виджета: показатель, разрез, вид и свои условия. Правит переданный виджет на месте */
const props = defineProps<{ widget: WidgetDef; symbols: string[] }>()
const w = computed(() => props.widget)
const filterOpen = ref(false)

const DIMS: DimId[] = ['time', 'weekday', 'hour', 'session', 'symbol', 'side', 'account', 'tag', 'exit', 'category', 'combo', 'hold', 'size', 'result']
const BUCKETS: Bucket[] = ['auto', 'hour', 'day', 'week', 'month']
const metrics = computed(() => METRICS.map((m) => ({ id: m.id, label: metricLabel(m.id) })).sort((a, b) => a.label.localeCompare(b.label)))
const views = computed(() => viewsFor(w.value.dim))

function setDim(v: string) {
  const dim = (v || undefined) as DimId | undefined
  if (dim) w.value.dim = dim
  else delete w.value.dim
  if (!viewsFor(dim).includes(w.value.view)) w.value.view = viewsFor(dim)[0]
  if (!dim || !isOrdered(dim)) delete w.value.cumulative
  if (dim !== 'time') delete w.value.bucket
  if (dim && !isOrdered(dim) && !w.value.limit) w.value.limit = 8
  // размер под новый вид, если виджет был «числом»
  if (dim && w.value.h < 3) {
    w.value.h = 4
    w.value.w = Math.max(w.value.w, isOrdered(dim) ? 6 : 4)
  }
}
const ownPeriod = computed({
  get: () => !!w.value.period,
  set: (on: boolean) => {
    if (on) w.value.period = { id: '30d' }
    else delete w.value.period
  },
})
const filterN = computed(() => (w.value.filter ? filterCount(w.value.filter, []) : 0))
function setFilter(f: TradeFilter) {
  if (Object.keys(f).length) w.value.filter = f
  else delete w.value.filter
}
</script>

<template>
  <div class="wf">
    <label v-if="!w.special" class="wf-row">
      <span>{{ t('Показатель') }}</span>
      <select v-model="w.metric" class="field">
        <option v-for="m in metrics" :key="m.id" :value="m.id">{{ m.label }}</option>
      </select>
    </label>
    <p v-if="!w.special && METRIC_HINTS[w.metric]" class="muted wf-hint">{{ METRIC_HINTS[w.metric]() }}</p>

    <label v-if="!w.special" class="wf-row">
      <span>{{ t('Разрез') }}</span>
      <select class="field" :value="w.dim ?? ''" @change="setDim(($event.target as HTMLSelectElement).value)">
        <option value="">{{ t('без разреза — одно число') }}</option>
        <option v-for="d in DIMS" :key="d" :value="d">{{ DIM_LABELS[d]() }}</option>
      </select>
    </label>

    <div v-if="!w.special && w.dim" class="wf-row">
      <span>{{ t('Вид') }}</span>
      <div class="segs">
        <button v-for="v in views" :key="v" class="sg" :class="{ on: w.view === v }" @click="w.view = v">{{ VIEW_LABELS[v]() }}</button>
      </div>
    </div>

    <label v-if="!w.special && w.dim === 'time'" class="wf-row">
      <span>{{ t('Шаг времени') }}</span>
      <select class="field" :value="w.bucket ?? 'auto'" @change="(($event.target as HTMLSelectElement).value === 'auto' ? delete w.bucket : (w.bucket = ($event.target as HTMLSelectElement).value as Bucket))">
        <option v-for="b in BUCKETS" :key="b" :value="b">{{ BUCKET_LABELS[b]() }}</option>
      </select>
    </label>

    <label v-if="!w.special && w.dim && isOrdered(w.dim) && w.view !== 'table'" class="wf-check">
      <input type="checkbox" :checked="!!w.cumulative" @change="(($event.target as HTMLInputElement).checked ? (w.cumulative = true) : delete w.cumulative)" />
      {{ t('Нарастающим итогом') }}
    </label>

    <template v-if="!w.special && w.dim && !isOrdered(w.dim)">
      <label class="wf-row">
        <span>{{ t('Строк') }}</span>
        <input class="field wf-num" type="number" min="1" max="50" :value="w.limit ?? 8" @change="w.limit = Math.max(1, Math.min(50, Number(($event.target as HTMLInputElement).value) || 8))" />
      </label>
      <label class="wf-check">
        <input type="checkbox" :checked="!!w.bothEnds" @change="(($event.target as HTMLInputElement).checked ? (w.bothEnds = true) : delete w.bothEnds)" />
        {{ t('Показывать и лучшие, и худшие') }}
      </label>
    </template>

    <div v-if="w.special === 'trades'" class="wf-row">
      <span>{{ t('Какие сделки') }}</span>
      <div class="segs">
        <button class="sg" :class="{ on: (w.list ?? 'recent') === 'recent' }" @click="w.list = 'recent'">{{ t('Последние') }}</button>
        <button class="sg" :class="{ on: w.list === 'best' }" @click="w.list = 'best'">{{ t('Лучшие') }}</button>
        <button class="sg" :class="{ on: w.list === 'worst' }" @click="w.list = 'worst'">{{ t('Худшие') }}</button>
      </div>
    </div>

    <template v-if="w.special !== 'text' && w.special !== 'positions' && w.special !== 'risk'">
      <div class="wf-sep" />
      <label class="wf-check">
        <input v-model="ownPeriod" type="checkbox" />
        {{ t('Свой период вместо периода доски') }}
      </label>
      <PeriodPicker v-if="w.period" v-model="w.period" />
      <button class="btn bordered wf-filter" @click="filterOpen = true">
        <Icon name="filter" :size="16" />
        {{ filterN ? t('Свои условия: {n}', { n: plural(filterN, ['условие', 'условия', 'условий'], ['filter', 'filters']) }) : t('Добавить свои условия отбора') }}
      </button>
    </template>

    <FilterDialog v-if="filterOpen" :model-value="w.filter ?? {}" :symbols="symbols" :title="t('Условия этого виджета')" @update:model-value="setFilter" @close="filterOpen = false" />
  </div>
</template>

<style>
.wf {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.wf-row {
  display: grid;
  grid-template-columns: 110px 1fr;
  align-items: center;
  gap: 10px;
}
.wf-hint {
  margin: -4px 0 0 120px;
  font-size: 12px;
  line-height: 1.4;
}
.wf-check {
  display: flex;
  align-items: center;
  gap: 8px;
}
.wf-num {
  width: 90px;
}
.wf-sep {
  height: 1px;
  background: var(--border);
  margin: 2px 0;
}
.wf-filter {
  align-self: flex-start;
}
@media (max-width: 520px) {
  .wf-row {
    grid-template-columns: 1fr;
    gap: 4px;
  }
  .wf-hint {
    margin-left: 0;
  }
}
</style>
