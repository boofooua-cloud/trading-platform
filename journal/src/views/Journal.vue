<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import AccountChips from '../components/AccountChips.vue'
import ColumnBars, { type Column } from '../components/ColumnBars.vue'
import MonthGrid from '../components/MonthGrid.vue'
import SeriesChart, { type Point } from '../components/SeriesChart.vue'
import { dayOf, dayStartMs, matchTrades, weekdayOf } from '../core/filters'
import { aggregate, metricOf, series, type Agg } from '../core/metrics'
import { netOf } from '../core/types'
import { fmtAxis, fmtMetric, fmtValue, metricLabel, rowLabel } from '../lib/catalog'
import { fmtDate, fmtMoney, fmtTime } from '../lib/format'
import { locale, plural, t } from '../lib/i18n'
import { periodNotes, setPeriodNote, settings } from '../store/extras'
import { marks, tzMin } from '../store/journal'
import { allTrades, labelCtx, ui } from '../store/view'

/**
 * Журнал по периодам: месяц, неделя или день — итоги, сравнение с предыдущим таким же периодом,
 * ход по дням и заметка к периоду. Из месяца можно провалиться в неделю и день.
 */
type Mode = 'month' | 'week' | 'day'
const mode = ref<Mode>('month')
/** любой момент внутри показываемого периода */
const anchor = ref(ui.now)

const DAY = 86_400_000
const iso = (day: number) => new Date(day * DAY).toISOString().slice(0, 10)

/** Границы периода и ключ его заметки */
function periodOf(m: Mode, at: number) {
  const day = dayOf(at, tzMin)
  if (m === 'day') return { from: dayStartMs(day, tzMin), to: dayStartMs(day + 1, tzMin) - 1, key: 'd:' + iso(day), first: day, days: 1 }
  if (m === 'week') {
    const first = day - ((weekdayOf(at, tzMin) - settings.weekStart + 7) % 7)
    return { from: dayStartMs(first, tzMin), to: dayStartMs(first + 7, tzMin) - 1, key: 'w:' + iso(first), first, days: 7 }
  }
  const d = new Date(day * DAY)
  const first = Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / DAY)
  const next = Math.floor(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) / DAY)
  return { from: dayStartMs(first, tzMin), to: dayStartMs(next, tzMin) - 1, key: 'm:' + iso(first).slice(0, 7), first, days: next - first }
}
const cur = computed(() => periodOf(mode.value, anchor.value))
const prev = computed(() => periodOf(mode.value, cur.value.from - 1))

const title = computed(() => {
  const d = new Date(cur.value.from)
  if (mode.value === 'day') return d.toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
  if (mode.value === 'week') return `${fmtDate(cur.value.from)} – ${fmtDate(cur.value.to, true)}`
  const name = d.toLocaleDateString(locale(), { month: 'long' })
  return name.charAt(0).toUpperCase() + name.slice(1) + ' ' + d.getFullYear()
})

function step(dir: 1 | -1) {
  anchor.value = dir < 0 ? cur.value.from - 1 : cur.value.to + 1
}
const isCurrent = computed(() => ui.now >= cur.value.from && ui.now <= cur.value.to)

const trades = computed(() => matchTrades(allTrades.value, { from: cur.value.from, to: cur.value.to }, marks, tzMin))
const before = computed(() => matchTrades(allTrades.value, { from: prev.value.from, to: prev.value.to }, marks, tzMin))
const agg = computed(() => aggregate(trades.value, tzMin))
const aggPrev = computed(() => aggregate(before.value, tzMin))
const ctx = { balance: 0 }

const TILES = ['net', 'winRate', 'profitFactor', 'count', 'expectancy', 'fees', 'longShare', 'avgHold']
const tiles = computed(() =>
  TILES.map((id) => {
    const def = metricOf(id)
    const v = def.calc(agg.value, ctx)
    const was = def.calc(aggPrev.value, ctx)
    let delta: { text: string; good: boolean | null } | null = null
    if (isFinite(v) && isFinite(was) && aggPrev.value.n && Math.abs(v - was) > 1e-9) {
      const diff = v - was
      delta = { text: (diff > 0 ? '▲ ' : '▼ ') + fmtValue(def.unit, Math.abs(diff)), good: def.better === 'none' ? null : def.better === 'up' ? diff > 0 : diff < 0 }
    }
    return { id, label: metricLabel(id), text: fmtMetric(id, v), tone: def.signed && isFinite(v) ? (v > 0 ? 'up' : v < 0 ? 'down' : '') : '', delta, was: fmtMetric(id, was) }
  }),
)

const opts = computed(() => ({ tzMin, weekStart: settings.weekStart, marks, bucket: (mode.value === 'day' ? 'hour' : 'day') as 'hour' | 'day', from: cur.value.from, to: Math.min(cur.value.to, Math.max(ui.now, cur.value.from)) }))
const daily = computed(() => series(trades.value, 'net', 'time', ctx, opts.value))
const columns = computed<Column[]>(() => {
  const c = labelCtx(daily.value.bucket)
  return daily.value.rows.map((r) => {
    const l = rowLabel('time', r.key, c)
    return { key: r.key, label: l.short, title: l.full, net: r.value, trades: r.agg.n, wins: r.agg.wins }
  })
})
const cumulative = computed<Point[]>(() => {
  const s = series(trades.value, 'net', 'time', ctx, { ...opts.value, cumulative: true })
  const c = labelCtx(s.bucket)
  return s.rows.map((r) => {
    const l = rowLabel('time', r.key, c)
    return { label: l.short, full: l.full, value: r.value }
  })
})

/** Дни периода со сделками — строки для перехода в день */
const dayRows = computed(() => {
  const map = new Map<number, Agg>()
  const groups = new Map<number, typeof trades.value>()
  for (const x of trades.value) {
    if (!x.close || x.partial) continue
    const d = dayOf(x.close, tzMin)
    const g = groups.get(d)
    if (g) g.push(x)
    else groups.set(d, [x])
  }
  for (const [d, g] of groups) map.set(d, aggregate(g, tzMin))
  return [...map].sort((a, b) => b[0] - a[0]).map(([day, a]) => ({ day, a, date: new Date(dayStartMs(day, tzMin)).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' }), note: periodNotes['d:' + iso(day)] }))
})
const dayTrades = computed(() => trades.value.slice().sort((a, b) => (b.close || Infinity) - (a.close || Infinity)))

function openDay(day: number) {
  mode.value = 'day'
  anchor.value = dayStartMs(day, tzMin) + DAY / 2
}

// ---------- заметка периода ----------

const note = ref('')
watch(
  () => cur.value.key,
  (key) => (note.value = periodNotes[key] ?? ''),
  { immediate: true },
)
// заметку могли прислать с другого устройства, пока она на экране
watch(
  () => periodNotes[cur.value.key],
  (v) => {
    if (document.activeElement?.id !== 'period-note') note.value = v ?? ''
  },
)
let timer = 0
function saveNote() {
  clearTimeout(timer)
  const key = cur.value.key
  timer = window.setTimeout(() => setPeriodNote(key, note.value), 400)
}
const NOTE_TITLE = () => ({ month: t('Заметка месяца'), week: t('Заметка недели'), day: t('Заметка дня') })[mode.value]
const tone = (v: number) => (v > 0 ? 'up' : v < 0 ? 'down' : '')
</script>

<template>
  <div class="jr">
    <div class="bar">
      <div class="segs" role="group" :aria-label="t('Период')">
        <button class="sg" :class="{ on: mode === 'month' }" @click="mode = 'month'">{{ t('Месяц') }}</button>
        <button class="sg" :class="{ on: mode === 'week' }" @click="mode = 'week'">{{ t('Неделя') }}</button>
        <button class="sg" :class="{ on: mode === 'day' }" @click="mode = 'day'">{{ t('День') }}</button>
      </div>
      <div class="jr-nav">
        <button class="btn bordered sm" :aria-label="t('Предыдущий период')" @click="step(-1)"><Icon name="prev" :size="16" /></button>
        <b class="jr-title">{{ title }}</b>
        <button class="btn bordered sm" :aria-label="t('Следующий период')" :disabled="cur.to >= ui.now" @click="step(1)"><Icon name="next" :size="16" /></button>
      </div>
      <button v-if="!isCurrent" class="btn bordered" @click="anchor = ui.now">{{ t('К текущему') }}</button>
      <span class="grow" />
      <AccountChips />
    </div>

    <section class="tiles">
      <div v-for="x in tiles" :key="x.id" class="card tile">
        <div class="cap">{{ x.label }}</div>
        <div class="tile-num" :class="x.tone">{{ x.text }}</div>
        <div v-if="x.delta" class="tile-sub" :class="x.delta.good == null ? '' : x.delta.good ? 'up' : 'down'" :title="t('В прошлом таком же периоде: {v}', { v: x.was })">{{ x.delta.text }}</div>
        <div v-else class="tile-sub">&nbsp;</div>
      </div>
    </section>

    <p v-if="!agg.n" class="card muted none">{{ t('За этот период закрытых сделок нет') }}</p>

    <template v-else>
      <section class="jr-charts">
        <div class="card">
          <h3>{{ mode === 'day' ? t('Результат по часам') : t('Результат по дням') }}</h3>
          <ColumnBars :items="columns" :height="190" :label="t('Результат по дням')" @pick="mode !== 'day' && openDay(Number($event))" />
        </div>
        <div class="card">
          <h3>{{ t('Накопленный результат') }}</h3>
          <SeriesChart :points="cumulative" :height="190" area signed :fmt="(v) => fmtMoney(v)" :axis="(v) => fmtAxis('usd', v)" :label="t('Накопленный результат')" />
        </div>
      </section>

      <section v-if="mode === 'month'" class="card jr-cal">
        <MonthGrid :trades="trades" :tz-min="tzMin" :week-start="settings.weekStart" :now="ui.now" :at="cur.from + 86_400_000" weeks bare @pick="openDay" />
      </section>

      <section v-if="mode !== 'day'" class="card jr-days">
        <h3>{{ t('Дни') }}</h3>
        <button v-for="d in dayRows" :key="d.day" class="jr-day" @click="openDay(d.day)">
          <b class="jr-date">{{ d.date }}</b>
          <span class="muted">{{ plural(d.a.n, ['сделка', 'сделки', 'сделок'], ['trade', 'trades']) }}</span>
          <span class="muted hide-s">{{ t('в плюс {p}', { p: d.a.wins + d.a.losses ? Math.round((d.a.wins / (d.a.wins + d.a.losses)) * 100) + '%' : '—' }) }}</span>
          <span v-if="d.note" class="muted jr-note hide-s"><Icon name="note" :size="13" /> {{ d.note }}</span>
          <span class="grow" />
          <b :class="tone(d.a.net)">{{ fmtMoney(d.a.net) }}</b>
          <Icon name="next" :size="16" class="muted" />
        </button>
      </section>

      <section v-else class="card jr-days">
        <h3>{{ t('Сделки дня') }}</h3>
        <button v-for="x in dayTrades" :key="x.id" class="jr-day" @click="ui.open = x.id">
          <b>{{ x.sym }}</b>
          <span class="pill" :class="x.side > 0 ? 'long' : 'short'">{{ x.side > 0 ? 'Long' : 'Short' }}</span>
          <span class="muted">{{ x.close ? fmtTime(x.open) + ' – ' + fmtTime(x.close) : t('открыта') }}</span>
          <span v-for="tag in marks.tags(x.id) ?? []" :key="tag" class="tg hide-s">#{{ tag }}</span>
          <span class="grow" />
          <b :class="tone(netOf(x))">{{ fmtMoney(netOf(x)) }}</b>
        </button>
      </section>
    </template>

    <section class="card">
      <h3>{{ NOTE_TITLE() }}</h3>
      <textarea id="period-note" v-model="note" class="field jr-text" rows="4" maxlength="8000" :placeholder="t('Что получилось, что мешало, что изменить в следующий раз')" @input="saveNote" @blur="setPeriodNote(cur.key, note)" />
    </section>
  </div>
</template>

<style>
.jr {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.jr-nav {
  display: flex;
  align-items: center;
  gap: 8px;
}
.jr-title {
  min-width: 150px;
  text-align: center;
  font-size: 14px;
}
.jr-charts {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}
.jr-cal {
  height: 340px;
}
.jr-days {
  display: flex;
  flex-direction: column;
}
.jr-day {
  display: flex;
  align-items: center;
  gap: 12px;
  min-height: 38px;
  padding: 0 8px;
  margin: 0 -8px;
  border-radius: 8px;
  text-align: left;
  white-space: nowrap;
  border-top: 1px solid color-mix(in srgb, var(--border) 50%, transparent);
}
.jr-days h3 + .jr-day {
  border-top: 0;
}
.jr-day:hover {
  background: var(--hover);
}
.jr-date {
  min-width: 120px;
}
.jr-note {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 320px;
  font-size: 12px;
}
.jr-text {
  width: 100%;
}
@media (max-width: 899px) {
  .jr-charts {
    grid-template-columns: minmax(0, 1fr);
  }
  .jr-cal {
    height: 330px;
  }
  .jr-title {
    min-width: 0;
  }
}
</style>
