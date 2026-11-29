<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import { dayOf, dayStartMs } from '../core/filters'
import { netOf, type Trade } from '../core/types'
import { fmtDate, fmtMoney, fmtShort } from '../lib/format'
import { locale, plural, t } from '../lib/i18n'

/**
 * Календарь одного месяца: в клетке итог дня, цвет — знак и величина. Месяц листается;
 * справа — итоги недель.
 */
const props = defineProps<{ trades: Trade[]; tzMin: number; weekStart: number; now: number; compact?: boolean; weeks?: boolean; /** без заголовка с листанием: месяц задаёт страница */ bare?: boolean; /** какой месяц показать (любой момент в нём) */ at?: number }>()
const emit = defineEmits<{ pick: [day: number] }>()

interface DayStat {
  net: number
  trades: number
}
const byDay = computed(() => {
  const map = new Map<number, DayStat>()
  for (const x of props.trades) {
    if (!x.close || x.partial) continue
    const day = dayOf(x.close, props.tzMin)
    const d = map.get(day)
    if (d) {
      d.net += netOf(x)
      d.trades++
    } else map.set(day, { net: netOf(x), trades: 1 })
  }
  return map
})

/** показываемый месяц: год × 12 + месяц; по умолчанию — месяц последней сделки */
const month = ref(0)
const lastMonth = computed(() => {
  const days = [...byDay.value.keys()]
  const d = new Date((days.length ? Math.max(...days) : dayOf(props.now, props.tzMin)) * 86_400_000)
  return d.getUTCFullYear() * 12 + d.getUTCMonth()
})
const fixed = computed(() => {
  if (props.at == null) return null
  const d = new Date(dayOf(props.at, props.tzMin) * 86_400_000)
  return d.getUTCFullYear() * 12 + d.getUTCMonth()
})
watch([lastMonth, fixed], ([m, f]) => (month.value = f ?? m), { immediate: true })

const WD = () => [t('Пн'), t('Вт'), t('Ср'), t('Чт'), t('Пт'), t('Сб'), t('Вс')]
const weekdays = computed(() => Array.from({ length: 7 }, (_, i) => WD()[(i + props.weekStart) % 7]))

const view = computed(() => {
  const y = Math.floor(month.value / 12)
  const m = month.value % 12
  const start = Math.floor(Date.UTC(y, m, 1) / 86_400_000)
  const end = Math.floor(Date.UTC(y, m + 1, 0) / 86_400_000)
  const today = dayOf(props.now, props.tzMin)
  const lead = (((start + 3 - props.weekStart) % 7) + 7) % 7
  const rows: { cells: ({ day: number; n: number; stat?: DayStat; future: boolean } | null)[]; net: number; trades: number }[] = []
  let row: (typeof rows)[number] = { cells: Array(lead).fill(null), net: 0, trades: 0 }
  let net = 0
  let count = 0
  let max = 1e-9
  for (let d = start; d <= end; d++) {
    const stat = byDay.value.get(d)
    row.cells.push({ day: d, n: d - start + 1, stat, future: d > today })
    if (stat) {
      row.net += stat.net
      row.trades += stat.trades
      net += stat.net
      count += stat.trades
      max = Math.max(max, Math.abs(stat.net))
    }
    if (row.cells.length === 7) {
      rows.push(row)
      row = { cells: [], net: 0, trades: 0 }
    }
  }
  if (row.cells.length) {
    while (row.cells.length < 7) row.cells.push(null)
    rows.push(row)
  }
  const name = new Date(Date.UTC(y, m, 15)).toLocaleDateString(locale(), { month: 'long', timeZone: 'UTC' })
  return { rows, net, count, max, title: name.charAt(0).toUpperCase() + name.slice(1) + ' ' + y }
})

function tint(stat: DayStat | undefined, max: number) {
  if (!stat || !stat.net) return undefined
  const k = 10 + Math.round(Math.sqrt(Math.abs(stat.net) / max) * 38)
  return { background: `color-mix(in srgb, var(${stat.net > 0 ? '--up' : '--down'}) ${k}%, transparent)` }
}
const hint = (c: { day: number; stat?: DayStat }) => {
  const date = fmtDate(dayStartMs(c.day, props.tzMin), true)
  return c.stat ? `${date} · ${fmtMoney(c.stat.net)} · ${plural(c.stat.trades, ['сделка', 'сделки', 'сделок'], ['trade', 'trades'])}` : date
}
const tone = (v: number) => (v > 0 ? 'up' : v < 0 ? 'down' : '')
</script>

<template>
  <div class="mg" :class="{ compact, 'with-weeks': weeks }">
    <header v-if="!bare" class="mg-head">
      <button class="btn sm" :aria-label="t('Предыдущий месяц')" @click="month--"><Icon name="prev" :size="16" /></button>
      <b class="mg-title">{{ view.title }}</b>
      <button class="btn sm" :aria-label="t('Следующий месяц')" :disabled="month >= lastMonth && view.count === 0" @click="month++"><Icon name="next" :size="16" /></button>
      <span class="grow" />
      <span class="muted mg-sum">
        {{ plural(view.count, ['сделка', 'сделки', 'сделок'], ['trade', 'trades']) }} · <b :class="tone(view.net)">{{ fmtMoney(view.net) }}</b>
      </span>
    </header>
    <div class="mg-grid" role="grid">
      <div v-for="w in weekdays" :key="w" class="mg-wd muted">{{ w }}</div>
      <div v-if="weeks" class="mg-wd muted wk">{{ t('Неделя') }}</div>
      <template v-for="(row, ri) in view.rows" :key="ri">
        <template v-for="(c, ci) in row.cells" :key="ci">
          <div v-if="!c" class="mg-cell empty" />
          <button v-else class="mg-cell" :class="{ has: c.stat, future: c.future }" :style="tint(c.stat, view.max)" :title="hint(c)" :disabled="!c.stat" @click="emit('pick', c.day)">
            <span class="mg-n">{{ c.n }}</span>
            <template v-if="c.stat">
              <span class="mg-v">{{ fmtShort(c.stat.net) }}</span>
              <span v-if="!compact" class="mg-t muted">{{ c.stat.trades }}</span>
            </template>
          </button>
        </template>
        <div v-if="weeks" class="mg-cell wk">
          <template v-if="row.trades">
            <span class="mg-v" :class="tone(row.net)">{{ fmtShort(row.net) }}</span>
            <span class="mg-t muted">{{ row.trades }}</span>
          </template>
        </div>
      </template>
    </div>
  </div>
</template>

<style>
.mg {
  display: flex;
  flex-direction: column;
  gap: 8px;
  height: 100%;
  min-height: 0;
}
.mg-head {
  display: flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.mg-title {
  min-width: 110px;
  text-align: center;
  font-size: 13px;
}
.mg-sum {
  font-size: 12px;
  white-space: nowrap;
}
.mg-grid {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: repeat(7, minmax(0, 1fr));
  grid-auto-rows: minmax(34px, 1fr);
  grid-template-rows: auto;
  gap: 4px;
}
.with-weeks .mg-grid {
  grid-template-columns: repeat(7, minmax(0, 1fr)) minmax(0, 0.9fr);
}
.mg-wd {
  font-size: 11px;
  text-align: center;
  align-self: end;
}
.mg-cell {
  position: relative;
  border-radius: 7px;
  background: var(--panel-2);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 12px 2px 2px;
  color: var(--text);
  cursor: default;
  min-height: 0;
  overflow: hidden;
}
.mg-cell.empty {
  background: transparent;
}
.mg-cell.future {
  opacity: 0.4;
}
.mg-cell.has {
  cursor: pointer;
}
.mg-cell.has:hover {
  outline: 2px solid var(--focus);
  outline-offset: -2px;
}
.mg-cell.wk {
  background: transparent;
  border: 1px dashed var(--border);
  padding-top: 2px;
}
.mg-n {
  position: absolute;
  top: 3px;
  left: 5px;
  font-size: 10.5px;
  color: var(--muted);
}
.mg-v {
  font-size: 12.5px;
  font-weight: 600;
  line-height: 1.1;
}
.mg-t {
  font-size: 10px;
  line-height: 1.1;
}
.compact .mg-v {
  font-size: 11px;
}
@media (max-width: 719px) {
  .with-weeks .mg-grid {
    grid-template-columns: repeat(7, minmax(0, 1fr));
  }
  .mg .wk {
    display: none;
  }
  .mg-v {
    font-size: 11px;
  }
}
</style>
