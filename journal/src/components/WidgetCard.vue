<script setup lang="ts">
import { computed, ref } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import { filterCount } from '../core/filters'
import { heatmap, metricOf, scalar, series } from '../core/metrics'
import { todayStatus } from '../core/risk'
import { netOf, type Trade } from '../core/types'
import { DIM_LABELS, METRIC_HINTS, fmtAxis, fmtMetric, fmtValue, metricLabel, rowLabel, widgetTitle, type WidgetDef } from '../lib/catalog'
import { fmtDate, fmtMoney, fmtPrice, fmtQty, fmtTime } from '../lib/format'
import { plural, t } from '../lib/i18n'
import type { Board } from '../store/boards'
import { settings } from '../store/extras'
import { marks, prefs, snapshots, tzMin } from '../store/journal'
import { accountName, labelCtx, periodLabel, ui, widgetData, type BoardData } from '../store/view'
import ColumnBars, { type Column } from './ColumnBars.vue'
import MonthGrid from './MonthGrid.vue'
import RowBars, { type Row as BarRow } from './RowBars.vue'
import SeriesChart, { type Point } from './SeriesChart.vue'
import { useBox } from './useSize'

/**
 * Виджет доски: считает свои данные из сделок доски (с учётом собственного периода и условий)
 * и показывает их выбранным видом. В режиме настройки у карточки появляются ручки.
 */
const props = defineProps<{ board: Board; data: BoardData; widget: WidgetDef; editing?: boolean; preview?: boolean }>()
const emit = defineEmits<{ settings: []; remove: []; drag: [e: PointerEvent]; resize: [e: PointerEvent]; day: [day: number]; filter: [patch: Record<string, unknown>] }>()

const body = ref<HTMLElement | null>(null)
const box = useBox(body)

const w = computed(() => props.widget)
const def = computed(() => metricOf(w.value.metric))
const own = computed(() => widgetData(props.data, props.board, w.value))
const fmt = (v: number) => fmtMetric(w.value.metric, v)
const axis = (v: number) => fmtAxis(def.value.unit, v)
// в журнале тестов результат в рисках: «($)» в названии виджета — это «(R)»
const title = computed(() => (prefs.tests && !w.value.title ? widgetTitle(w.value).replace(/\(\$\)/g, '(R)') : widgetTitle(w.value)))
const hint = computed(() => METRIC_HINTS[w.value.metric]?.() ?? '')
const kind = computed(() => w.value.special ?? (w.value.dim ? w.value.view : 'number'))
/** показатель «прибыль/убыток» — красим по знаку; иначе один цвет */
const neutral = computed(() => !def.value.signed)

const seriesOpts = computed(() => ({
  tzMin,
  weekStart: settings.weekStart,
  marks,
  bucket: w.value.bucket ?? 'auto',
  from: own.value.range.from,
  to: own.value.range.to ?? ui.now,
  cumulative: w.value.cumulative,
  limit: w.value.limit,
  bothEnds: w.value.bothEnds,
}))

// ---------- число ----------

const value = computed(() => scalar(own.value.trades, w.value.metric, own.value.ctx, tzMin))
const prevValue = computed(() => (own.value.prev ? scalar(own.value.prev, w.value.metric, own.value.prevCtx, tzMin) : NaN))
const delta = computed(() => {
  const now = value.value
  const was = prevValue.value
  if (!isFinite(now) || !isFinite(was) || !own.value.prev?.length) return null
  const diff = now - was
  if (Math.abs(diff) < 1e-9) return null
  const better = def.value.better
  const good = better === 'none' ? null : better === 'up' ? diff > 0 : diff < 0
  return { text: (diff > 0 ? '▲ ' : '▼ ') + fmtValue(def.value.unit, Math.abs(diff)), good, was: fmt(was) }
})
const tone = computed(() => (def.value.signed && isFinite(value.value) ? (value.value > 0 ? 'up' : value.value < 0 ? 'down' : '') : ''))
/** маленький график под числом: тот же показатель по времени (нарастающим итогом, если его можно копить) */
const spark = computed(() => {
  if (kind.value !== 'number' || box.value.h < 70) return ''
  const s = series(own.value.trades, w.value.metric, 'time', own.value.ctx, { ...seriesOpts.value, cumulative: true, bucket: 'auto' })
  const vals = s.rows.map((r) => r.value).filter((v) => isFinite(v))
  if (vals.length < 3) return ''
  const lo = Math.min(...vals)
  const hi = Math.max(...vals)
  const W = 100
  const H = 24
  return vals.map((v, i) => `${i ? 'L' : 'M'}${((i / (vals.length - 1)) * W).toFixed(1)},${(H - ((v - lo) / (hi - lo || 1)) * H).toFixed(1)}`).join('')
})

// ---------- ряды ----------

const data = computed(() => (w.value.dim && !w.value.special ? series(own.value.trades, w.value.metric, w.value.dim, own.value.ctx, seriesOpts.value) : { rows: [] }))
const labels = computed(() => {
  const c = labelCtx('bucket' in data.value ? data.value.bucket : undefined)
  return data.value.rows.map((r) => rowLabel(w.value.dim!, r.key, c))
})
const columns = computed<Column[]>(() => data.value.rows.map((r, i) => ({ key: r.key, label: labels.value[i].short, title: labels.value[i].full, net: r.value, trades: r.agg.n, wins: r.agg.wins })))
const points = computed<Point[]>(() => data.value.rows.map((r, i) => ({ label: labels.value[i].short, full: labels.value[i].full, value: r.value })))
const bars = computed<BarRow[]>(() => data.value.rows.map((r, i) => ({ key: r.key, label: labels.value[i].full, net: r.value, trades: r.agg.n, wins: r.agg.wins })))
const tableRows = computed(() => {
  const rows = data.value.rows.map((r, i) => ({ r, label: labels.value[i].full })).filter((x) => x.r.agg.n > 0)
  return w.value.dim === 'time' ? rows.reverse() : rows
})
const empty = computed(() => !own.value.trades.some((x) => x.close && !x.partial))

/** Щелчок по строке рейтинга — отбор списка сделок по ней */
function pickRow(key: string) {
  const d = w.value.dim
  if (d === 'symbol') emit('filter', { syms: [key] })
  else if (d === 'tag') emit('filter', { tags: [key] })
  else if (d === 'exit') emit('filter', { exits: [key] })
  else if (d === 'category') emit('filter', { cats: [key] })
  else if (d === 'side') emit('filter', { side: key === 'long' ? 1 : -1 })
  else if (d === 'account') emit('filter', { accounts: [key] })
}
const clickable = computed(() => !props.preview && ['symbol', 'tag', 'exit', 'category', 'side', 'account'].includes(w.value.dim ?? ''))
function pickColumn(key: string | number) {
  if (w.value.dim === 'time' && 'bucket' in data.value && data.value.bucket === 'day' && !props.preview) emit('day', Number(key))
}

// ---------- особые виджеты ----------

const heat = computed(() => (kind.value === 'heatmap' ? heatmap(own.value.trades, w.value.metric, own.value.ctx, { tzMin, weekStart: settings.weekStart }) : null))
const heatDays = computed(() => Array.from({ length: 7 }, (_, i) => rowLabel('weekday', String(i), labelCtx()).short))
function heatStyle(v: number, max: number) {
  if (!isFinite(v) || !v || !max) return undefined
  const k = 12 + Math.round(Math.sqrt(Math.abs(v) / max) * 60)
  const color = neutral.value ? '--accent' : v > 0 ? '--up' : '--down'
  return { background: `color-mix(in srgb, var(${color}) ${k}%, transparent)` }
}

const list = computed<Trade[]>(() => {
  if (kind.value !== 'trades') return []
  const closed = own.value.trades.filter((x) => x.close && !x.partial)
  const mode = w.value.list ?? 'recent'
  const sorted = mode === 'recent' ? own.value.trades.slice().sort((a, b) => (b.close || Infinity) - (a.close || Infinity)) : closed.sort((a, b) => (mode === 'best' ? netOf(b) - netOf(a) : netOf(a) - netOf(b)))
  return sorted.slice(0, Math.max(3, Math.floor((box.value.h - 4) / 34)))
})

const positions = computed(() => (kind.value === 'positions' ? props.data.accounts.flatMap((id) => (snapshots[id]?.positions ?? []).map((p) => ({ ...p, acct: id }))) : []))

const balance = computed<Point[]>(() => {
  if (kind.value !== 'balance') return []
  const s = series(own.value.trades, 'net', 'time', own.value.ctx, { ...seriesOpts.value, cumulative: true })
  const c = labelCtx(s.bucket)
  return s.rows.map((r) => {
    const l = rowLabel('time', r.key, c)
    return { label: l.short, full: l.full, value: own.value.ctx.balance + r.value }
  })
})

const risk = computed(() => {
  if (kind.value !== 'risk') return null
  const rules = settings.rules
  const st = todayStatus(props.data.pool, rules, ui.now, { tzMin, balanceAt: props.data.balanceAt })
  const rows: { label: string; text: string; used: number; hit: boolean }[] = []
  const add = (label: string, used: number, limit: number, text: string, hit: boolean) => rows.push({ label, text, used: Math.max(0, Math.min(1, limit > 0 ? used / limit : 0)), hit })
  if (rules.dayLossPct) add(t('Убыток за день'), isFinite(st.lossPct) ? Math.max(0, st.lossPct) : 0, rules.dayLossPct, isFinite(st.lossPct) ? `${Math.max(0, st.lossPct).toFixed(2)}% / ${rules.dayLossPct}%` : '—', st.hit.includes('dayLossPct'))
  if (rules.dayLossUsd) add(t('Убыток за день'), Math.max(0, -st.net), rules.dayLossUsd, `${fmtMoney(Math.max(0, -st.net), { sign: false })} / ${fmtMoney(rules.dayLossUsd, { sign: false })}`, st.hit.includes('dayLossUsd'))
  if (rules.maxTrades) add(t('Сделок сегодня'), st.count, rules.maxTrades, `${st.count} / ${rules.maxTrades}`, st.hit.includes('maxTrades'))
  if (rules.maxLossStreak) add(t('Убыточных подряд'), st.streak, rules.maxLossStreak, `${st.streak} / ${rules.maxLossStreak}`, st.hit.includes('maxLossStreak'))
  return { st, rows, stop: st.hit.length > 0 }
})

const tags = computed(() => {
  const out: string[] = []
  if (w.value.period) out.push(periodLabel(w.value.period))
  const n = w.value.filter ? filterCount(w.value.filter, []) : 0
  if (n) out.push(plural(n, ['условие', 'условия', 'условий'], ['filter', 'filters']))
  return out
})
const chartH = computed(() => Math.max(60, box.value.h))
const toneOf = (v: number) => (v > 0 ? 'up' : v < 0 ? 'down' : '')
</script>

<template>
  <article class="wc" :class="{ editing, preview }">
    <header class="wc-head">
      <button v-if="editing" class="wc-grip" :title="t('Перетащите, чтобы переставить')" :aria-label="t('Перетащите, чтобы переставить')" @pointerdown.prevent="emit('drag', $event)"><Icon name="grip" :size="16" /></button>
      <h3 class="wc-title" :title="hint || title">{{ title }}</h3>
      <span v-for="x in tags" :key="x" class="wc-tag">{{ x }}</span>
      <span class="grow" />
      <template v-if="editing">
        <button class="btn sm" :title="t('Настроить виджет')" :aria-label="t('Настроить виджет')" @click="emit('settings')"><Icon name="gear" :size="15" /></button>
        <button class="btn sm" :title="t('Убрать виджет')" :aria-label="t('Убрать виджет')" @click="emit('remove')"><Icon name="x" :size="15" /></button>
      </template>
    </header>

    <div ref="body" class="wc-body" :class="'k-' + kind">
      <!-- число -->
      <div v-if="kind === 'number'" class="wn">
        <div class="wn-val" :class="tone">{{ fmt(value) }}</div>
        <div v-if="delta" class="wn-delta" :class="delta.good == null ? '' : delta.good ? 'up' : 'down'" :title="t('В прошлом таком же периоде: {v}', { v: delta.was })">{{ delta.text }}</div>
        <div v-else-if="hint && box.h > 90" class="wn-hint muted">{{ hint }}</div>
        <svg v-if="spark" class="wn-spark" :class="tone || 'neu'" viewBox="0 0 100 24" preserveAspectRatio="none" aria-hidden="true"><path :d="spark" /></svg>
      </div>

      <!-- записка -->
      <textarea v-else-if="kind === 'text'" class="wt field" :value="w.text ?? ''" :placeholder="t('План на неделю, правила, напоминание себе…')" :readonly="preview" @input="w.text = ($event.target as HTMLTextAreaElement).value" />

      <!-- лимиты на сегодня -->
      <div v-else-if="kind === 'risk' && risk" class="wr">
        <template v-if="risk.rows.length">
          <div class="wr-state" :class="risk.stop ? 'stop' : 'ok'">
            <Icon :name="risk.stop ? 'lock' : 'check'" :size="18" />
            <b>{{ risk.stop ? t('На сегодня стоп') : t('Можно торговать') }}</b>
            <span class="grow" />
            <span :class="toneOf(risk.st.net)">{{ fmtMoney(risk.st.net) }}</span>
          </div>
          <div v-for="(r, i) in risk.rows" :key="i" class="wr-row">
            <div class="wr-line">
              <span>{{ r.label }}</span><span class="grow" /><span :class="{ down: r.hit }">{{ r.text }}</span>
            </div>
            <div class="wr-bar" :class="{ hit: r.hit, warn: !r.hit && r.used >= 0.7 }"><span :style="{ width: r.used * 100 + '%' }" /></div>
          </div>
        </template>
        <div v-else class="wc-empty">
          <p class="muted">{{ t('Лимиты не заданы.') }}</p>
          <button v-if="!preview" class="btn bordered sm" @click="ui.tab = 'risk'">{{ t('Задать правила') }}</button>
        </div>
      </div>

      <!-- открытые позиции -->
      <div v-else-if="kind === 'positions'" class="wl scroll">
        <div v-for="p in positions" :key="p.acct + p.sym + p.side" class="wl-row static">
          <b>{{ p.sym }}</b>
          <span class="pill" :class="p.side > 0 ? 'long' : 'short'">{{ (p.side > 0 ? 'Long' : 'Short') + (p.leverage ? ' ' + p.leverage + '×' : '') }}</span>
          <span class="muted wl-sub">{{ fmtQty(p.qty) }} @ {{ fmtPrice(p.entry) }} · {{ accountName(p.acct) }}</span>
          <span class="grow" />
          <span :class="toneOf(p.upnl)">{{ fmtMoney(p.upnl) }}</span>
        </div>
        <p v-if="!positions.length" class="muted wc-empty">{{ t('Открытых позиций нет') }}</p>
      </div>

      <p v-else-if="empty && kind !== 'calendar'" class="muted wc-empty">{{ t('За этот период закрытых сделок нет') }}</p>

      <!-- список сделок -->
      <div v-else-if="kind === 'trades'" class="wl">
        <button v-for="x in list" :key="x.id" class="wl-row" :disabled="preview" @click="ui.open = x.id">
          <b>{{ x.sym }}</b>
          <span class="pill" :class="x.side > 0 ? 'long' : 'short'">{{ x.side > 0 ? 'Long' : 'Short' }}</span>
          <span class="muted wl-sub">{{ x.close ? fmtDate(x.close) + ', ' + fmtTime(x.close) : t('открыта') }}</span>
          <span class="grow" />
          <b :class="toneOf(netOf(x))">{{ fmtMoney(netOf(x)) }}</b>
        </button>
      </div>

      <MonthGrid v-else-if="kind === 'calendar'" :trades="own.trades" :tz-min="tzMin" :week-start="settings.weekStart" :now="ui.now" :compact="box.w < 360" :weeks="box.w >= 480" @pick="!preview && emit('day', $event)" />

      <!-- день недели × час -->
      <div v-else-if="kind === 'heatmap' && heat" class="wh" role="img" :aria-label="title">
        <div class="wh-grid">
          <span />
          <span v-for="h in 24" :key="h" class="wh-h muted">{{ (h - 1) % 3 === 0 ? h - 1 : '' }}</span>
          <template v-for="(row, d) in heat.cells" :key="d">
            <span class="wh-d muted">{{ heatDays[d] }}</span>
            <span
              v-for="(c, h) in row"
              :key="h"
              class="wh-c"
              :style="c ? heatStyle(c.value, heat.max) : undefined"
              :title="c ? `${heatDays[d]}, ${h}:00 · ${fmt(c.value)} · ${plural(c.agg.n, ['сделка', 'сделки', 'сделок'], ['trade', 'trades'])}` : undefined"
            />
          </template>
        </div>
        <p class="muted wh-note">{{ t('По часу входа, в вашем часовом поясе') }}</p>
      </div>

      <SeriesChart v-else-if="kind === 'balance'" :points="balance" :height="chartH" area :fmt="(v) => fmtMoney(v, { sign: false })" :axis="(v) => fmtAxis('usd', v)" :label="title" />

      <ColumnBars v-else-if="kind === 'bars'" :items="columns" :height="chartH" :label="title" :fmt="fmt" :axis="axis" :neutral="neutral" @pick="pickColumn" />

      <SeriesChart v-else-if="kind === 'line' || kind === 'area'" :points="points" :height="chartH" :area="kind === 'area'" :signed="def.signed" :fmt="fmt" :axis="axis" :label="title" />

      <div v-else-if="kind === 'rows'" class="scroll wrows">
        <RowBars :items="bars" :fmt="fmt" :neutral="neutral" :clickable="clickable" @pick="pickRow" />
        <p v-if="!bars.length" class="muted wc-empty">{{ w.dim && ['tag', 'exit', 'category', 'combo'].includes(w.dim) ? t('Сделки ещё не размечены: добавьте метки в карточке сделки') : t('Нет данных') }}</p>
      </div>

      <div v-else-if="kind === 'table'" class="scroll wtbl">
        <table>
          <thead>
            <tr>
              <th class="l">{{ w.dim ? DIM_LABELS[w.dim]() : '' }}</th>
              <th>{{ metricLabel(w.metric) }}</th>
              <th>{{ t('Сделок') }}</th>
              <th>{{ t('В плюс') }}</th>
              <th v-if="w.metric !== 'net'">{{ t('Итог') }}</th>
              <th class="hide-n">{{ t('Комиссии') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="x in tableRows" :key="x.r.key">
              <td class="l">{{ x.label }}</td>
              <td :class="def.signed ? toneOf(x.r.value) : ''">
                <b>{{ fmt(x.r.value) }}</b>
              </td>
              <td>{{ x.r.agg.n }}</td>
              <td>{{ x.r.agg.wins + x.r.agg.losses ? Math.round((x.r.agg.wins / (x.r.agg.wins + x.r.agg.losses)) * 100) + '%' : '—' }}</td>
              <td v-if="w.metric !== 'net'" :class="toneOf(x.r.agg.net)">{{ fmtMoney(x.r.agg.net) }}</td>
              <td class="hide-n">{{ fmtMoney(-x.r.agg.fees) }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <button v-if="editing" class="wc-resize" :title="t('Потяните, чтобы изменить размер')" :aria-label="t('Потяните, чтобы изменить размер')" @pointerdown.prevent="emit('resize', $event)" />
  </article>
</template>

<style>
.wc {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  border: 1px solid var(--border);
  border-radius: 14px;
  background: var(--panel);
  overflow: hidden;
}
.wc.editing {
  border-style: dashed;
  border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
}
.wc-head {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 10px 12px 0 14px;
  min-height: 34px;
}
.wc.editing .wc-head {
  padding-left: 6px;
}
.wc-title {
  margin: 0;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.wc-tag {
  flex: none;
  font-size: 10.5px;
  padding: 2px 6px;
  border-radius: 9px;
  background: var(--accent-soft);
  color: var(--text);
  white-space: nowrap;
}
.wc-grip {
  flex: none;
  display: grid;
  place-items: center;
  width: 22px;
  height: 26px;
  color: var(--muted);
  cursor: grab;
  touch-action: none;
}
.wc-grip:active {
  cursor: grabbing;
}
.wc-body {
  flex: 1;
  min-height: 0;
  padding: 6px 14px 12px;
  display: flex;
  flex-direction: column;
}
.wc-body.k-bars,
.wc-body.k-line,
.wc-body.k-area,
.wc-body.k-balance {
  padding-right: 6px;
  padding-bottom: 8px;
}
.wc-empty {
  margin: auto;
  text-align: center;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
}
.wc-resize {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 22px;
  height: 22px;
  cursor: nwse-resize;
  touch-action: none;
  background: linear-gradient(135deg, transparent 50%, color-mix(in srgb, var(--accent) 70%, transparent) 50%);
  border-bottom-right-radius: 13px;
}
/* число */
.wn {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
  position: relative;
}
.wn-val {
  font-size: clamp(20px, 2.1vw, 30px);
  font-weight: 650;
  letter-spacing: -0.02em;
  line-height: 1.1;
  white-space: nowrap;
}
.wn-delta {
  font-size: 12px;
  color: var(--muted);
}
.wn-hint {
  font-size: 11.5px;
  line-height: 1.35;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}
.wn-spark {
  position: absolute;
  right: 0;
  bottom: 0;
  width: 46%;
  height: 26px;
  overflow: visible;
  opacity: 0.85;
}
.wn-spark path {
  fill: none;
  stroke-width: 2;
  vector-effect: non-scaling-stroke;
  stroke-linejoin: round;
}
.wn-spark.up path {
  stroke: var(--up);
}
.wn-spark.down path {
  stroke: var(--down);
}
.wn-spark.neu path {
  stroke: var(--accent);
}
/* записка */
.wt {
  flex: 1;
  height: auto;
  resize: none;
  padding: 8px 10px;
  line-height: 1.45;
  font: inherit;
  background: transparent;
  border-color: transparent;
  user-select: text;
  -webkit-user-select: text;
}
.wt:hover,
.wt:focus {
  border-color: var(--border);
}
/* лимиты */
.wr {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 10px;
  justify-content: center;
}
.wr-state {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 9px;
}
.wr-state.ok {
  background: color-mix(in srgb, var(--up) 14%, transparent);
}
.wr-state.ok .icon {
  color: var(--up);
}
.wr-state.stop {
  background: color-mix(in srgb, var(--down) 16%, transparent);
}
.wr-state.stop .icon {
  color: var(--down);
}
.wr-line {
  display: flex;
  font-size: 12.5px;
  margin-bottom: 4px;
}
.wr-bar {
  height: 6px;
  border-radius: 3px;
  background: var(--panel-2);
  overflow: hidden;
}
.wr-bar span {
  display: block;
  height: 100%;
  border-radius: 3px;
  background: var(--up);
}
.wr-bar.warn span {
  background: var(--warn);
}
.wr-bar.hit span {
  background: var(--down);
}
/* списки */
.wl {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  margin: 0 -6px;
}
.wl-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 34px;
  padding: 0 6px;
  border-radius: 7px;
  text-align: left;
  white-space: nowrap;
}
button.wl-row:hover {
  background: var(--hover);
}
.wl-sub {
  font-size: 12px;
  overflow: hidden;
  text-overflow: ellipsis;
}
.wrows {
  flex: 1;
  min-height: 0;
  margin: 0 -6px;
}
/* тепловая карта */
.wh {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.wh-grid {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: 26px repeat(24, minmax(0, 1fr));
  grid-template-rows: 14px repeat(7, minmax(0, 1fr));
  gap: 2px;
}
.wh-h,
.wh-d {
  font-size: 10.5px;
  display: flex;
  align-items: center;
}
.wh-h {
  justify-content: flex-start;
}
.wh-c {
  border-radius: 3px;
  background: var(--panel-2);
  min-height: 8px;
}
.wh-c[title]:hover {
  outline: 2px solid var(--focus);
  outline-offset: -1px;
}
.wh-note {
  margin: 0;
  font-size: 11px;
}
/* таблица */
.wtbl {
  flex: 1;
  min-height: 0;
  margin: 0 -8px;
}
.wtbl table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}
.wtbl th,
.wtbl td {
  text-align: right;
  padding: 5px 8px;
  white-space: nowrap;
}
.wtbl th {
  position: sticky;
  top: 0;
  background: var(--panel);
  color: var(--muted);
  font-weight: 500;
  font-size: 11.5px;
}
.wtbl .l {
  text-align: left;
}
.wtbl tbody tr {
  border-top: 1px solid color-mix(in srgb, var(--border) 55%, transparent);
}
@container (max-width: 380px) {
  .hide-n {
    display: none;
  }
}
</style>
