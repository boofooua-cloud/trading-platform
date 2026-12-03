<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import AccountChips from '../components/AccountChips.vue'
import FilterDialog from '../components/FilterDialog.vue'
import PeriodPicker from '../components/PeriodPicker.vue'
import Popover from '../components/Popover.vue'
import { filterCount, holdOf, pctOf, sizeOf } from '../core/filters'
import { aggregate } from '../core/metrics'
import { netOf, type Trade } from '../core/types'
import { fmtDate, fmtMoney, fmtPrice, fmtQty, fmtShort, fmtSpan, fmtTime } from '../lib/format'
import { plural, t } from '../lib/i18n'
import { notes, prefs, state } from '../store/journal'
import { accountOf, allTrades, listPeriod, listTrades, ui } from '../store/view'

/** Список сделок: настраиваемые столбцы, сортировка, условия отбора, итоги и выгрузка */
interface Col {
  id: string
  label: () => string
  /** выравнивание влево (текст); по умолчанию — вправо (числа) */
  left?: boolean
  /** значение для сортировки; без него столбец не сортируется */
  sort?: (x: Trade) => number | string
  /** на телефоне скрывается */
  wide?: boolean
}

const hold = (x: Trade) => (x.close ? holdOf(x) : (ui.now - x.open) / 1000)
const COLS: Col[] = [
  { id: 'closed', label: () => t('Закрыта'), left: true, sort: (x) => x.close || Number.MAX_SAFE_INTEGER },
  { id: 'opened', label: () => t('Открыта'), left: true, sort: (x) => x.open, wide: true },
  { id: 'sym', label: () => t('Монета'), left: true, sort: (x) => x.sym },
  { id: 'account', label: () => t('Счёт'), left: true, sort: (x) => accountOf(x.acct)?.label ?? '', wide: true },
  { id: 'prices', label: () => t('Вход → выход'), left: true, wide: true },
  { id: 'size', label: () => t('Позиция, $'), sort: sizeOf, wide: true },
  { id: 'vol', label: () => t('Оборот'), sort: (x) => x.vol, wide: true },
  { id: 'hold', label: () => t('Длилась'), sort: hold, wide: true },
  { id: 'tags', label: () => t('Причины входа'), left: true, wide: true },
  { id: 'exits', label: () => t('Причины выхода'), left: true, wide: true },
  { id: 'cat', label: () => t('Категория'), left: true, sort: (x) => notes[x.id]?.cat ?? '', wide: true },
  { id: 'gross', label: () => t('По ценам'), sort: (x) => x.gross, wide: true },
  { id: 'fees', label: () => t('Комиссии'), sort: (x) => x.fee, wide: true },
  { id: 'funding', label: () => t('Фандинг'), sort: (x) => x.funding, wide: true },
  { id: 'fills', label: () => t('Исполнений'), sort: (x) => x.fills, wide: true },
  { id: 'pct', label: () => t('Результат, %'), sort: pctOf, wide: true },
  { id: 'net', label: () => t('Результат'), sort: netOf },
]
const DEFAULT = ['closed', 'sym', 'prices', 'size', 'hold', 'tags', 'net']
const picked = computed<string[]>(() => {
  const saved = (prefs as { columns?: string[] }).columns
  return Array.isArray(saved) && saved.length ? saved.filter((id) => COLS.some((c) => c.id === id)) : DEFAULT
})
const cols = computed(() => COLS.filter((c) => picked.value.includes(c.id)))
function toggleCol(id: string) {
  const set = new Set(picked.value)
  if (set.has(id)) set.delete(id)
  else set.add(id)
  ;(prefs as { columns?: string[] }).columns = COLS.map((c) => c.id).filter((x) => set.has(x))
}

const sort = ref<{ key: string; dir: 1 | -1 }>({ key: 'closed', dir: -1 })
const shown = ref(100)
const filterOpen = ref(false)

const sorted = computed(() => {
  const col = COLS.find((c) => c.id === sort.value.key)
  const pick = col?.sort ?? ((x: Trade) => x.close || Number.MAX_SAFE_INTEGER)
  const dir = sort.value.dir
  return listTrades.value.slice().sort((a, b) => {
    const x = pick(a)
    const y = pick(b)
    return (x < y ? -1 : x > y ? 1 : 0) * dir || b.open - a.open
  })
})
const page = computed(() => sorted.value.slice(0, shown.value))
watch([listTrades, sort], () => (shown.value = 100))

function sortBy(c: Col) {
  if (!c.sort) return
  sort.value = sort.value.key === c.id ? { key: c.id, dir: sort.value.dir === 1 ? -1 : 1 } : { key: c.id, dir: c.left ? 1 : -1 }
}

const symbols = computed(() => [...new Set(allTrades.value.map((x) => x.sym))].sort())
const totals = computed(() => aggregate(listTrades.value))
const filterN = computed(() => filterCount(ui.filter))
const multi = computed(() => state.accounts.length > 1)
const tone = (v: number) => (v > 0 ? 'up' : v < 0 ? 'down' : '')
const pctText = (x: Trade) => {
  const p = pctOf(x)
  return x.entry ? (p > 0 ? '+' : p < 0 ? '−' : '') + Math.abs(p).toFixed(2) + '%' : ''
}

function exportCsv() {
  const head = ['account', 'exchange', 'symbol', 'side', 'opened', 'closed', 'entry', 'exit', 'qty', 'position', 'volume', 'gross', 'fees', 'funding', 'net', 'percent', 'fills', 'entry_reasons', 'exit_reasons', 'category', 'description', 'conclusion']
  const esc = (v: unknown) => {
    const s = String(v ?? '')
    return /[",\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
  }
  const rows = sorted.value.map((x) => {
    const a = accountOf(x.acct)
    const n = notes[x.id]
    return [a?.label, a?.exchange, x.sym, x.side > 0 ? 'long' : 'short', new Date(x.open).toISOString(), x.close ? new Date(x.close).toISOString() : '', x.entry, x.exit || '', x.qty, sizeOf(x).toFixed(2), x.vol.toFixed(2), x.gross.toFixed(4), x.fee.toFixed(4), x.funding.toFixed(4), netOf(x).toFixed(4), pctOf(x).toFixed(3), x.fills, n?.tags.join(' ') ?? '', n?.exits?.join(' ') ?? '', n?.cat ?? '', n?.text ?? '', n?.out ?? '']
      .map(esc)
      .join(',')
  })
  const blob = new Blob(['﻿' + [head.join(','), ...rows].join('\n')], { type: 'text/csv;charset=utf-8' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = 'tvx-journal.csv'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}
</script>

<template>
  <div class="tr">
    <div class="bar">
      <PeriodPicker v-model="listPeriod" />
      <AccountChips />
      <div class="segs" role="group" :aria-label="t('Сторона')">
        <button class="sg" :class="{ on: !ui.filter.side }" @click="delete ui.filter.side">{{ t('Все') }}</button>
        <button class="sg" :class="{ on: ui.filter.side === 1 }" @click="ui.filter.side = 1">{{ t('Лонг') }}</button>
        <button class="sg" :class="{ on: ui.filter.side === -1 }" @click="ui.filter.side = -1">{{ t('Шорт') }}</button>
      </div>
      <button class="btn bordered" :class="{ active: filterN }" @click="filterOpen = true">
        <Icon name="filter" :size="16" /> {{ filterN ? plural(filterN, ['условие', 'условия', 'условий'], ['filter', 'filters']) : t('Фильтры') }}
      </button>
      <button v-if="filterN" class="btn sm" @click="ui.filter = {}">{{ t('Сбросить') }}</button>
      <span class="grow" />
      <span class="muted tr-total">
        {{ plural(listTrades.length, ['сделка', 'сделки', 'сделок'], ['trade', 'trades']) }} · <b :class="tone(totals.net)">{{ fmtMoney(totals.net) }}</b>
      </span>
      <Popover align="right">
        <template #button="{ toggle, open }">
          <button class="btn sm" :class="{ on: open }" :title="t('Столбцы таблицы')" :aria-label="t('Столбцы таблицы')" @click="toggle"><Icon name="columns" :size="16" /></button>
        </template>
        <label v-for="c in COLS" :key="c.id" class="menu-item tr-col"><input type="checkbox" :checked="picked.includes(c.id)" @change="toggleCol(c.id)" /> {{ c.label() }}</label>
      </Popover>
      <button class="btn sm" :title="t('Скачать список в CSV')" :aria-label="t('Скачать список в CSV')" :disabled="!listTrades.length" @click="exportCsv"><Icon name="download" :size="16" /></button>
    </div>

    <div v-if="page.length" class="card tbl-card">
      <div class="tbl-scroll">
        <table class="tbl">
          <thead>
            <tr>
              <th v-for="c in cols" :key="c.id" :class="{ l: c.left, 'hide-s': c.wide }">
                <button v-if="c.sort" @click="sortBy(c)">{{ c.label() }} <Icon v-if="sort.key === c.id" :name="sort.dir === 1 ? 'sortUp' : 'sortDown'" :size="13" /></button>
                <template v-else>{{ c.label() }}</template>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="x in page" :key="x.id" :class="{ sel: ui.open === x.id }" tabindex="0" @click="ui.open = x.id" @keydown.enter="ui.open = x.id">
              <td v-for="c in cols" :key="c.id" :class="{ l: c.left, 'hide-s': c.wide }">
                <template v-if="c.id === 'closed'">
                  <template v-if="x.close"><span>{{ fmtDate(x.close) }}</span> <span class="muted when-t">{{ fmtTime(x.close) }}</span></template>
                  <span v-else class="open-badge">{{ t('открыта') }}</span>
                </template>
                <template v-else-if="c.id === 'opened'">{{ fmtDate(x.open) }} <span class="muted">{{ fmtTime(x.open) }}</span></template>
                <template v-else-if="c.id === 'sym'">
                  <div class="sym">
                    <b>{{ x.sym }}</b>
                    <span class="pill" :class="x.side > 0 ? 'long' : 'short'">{{ x.side > 0 ? 'Long' : 'Short' }}</span>
                    <span v-if="x.partial" class="tag" :title="t('Начало сделки не попало в загруженную историю — в статистике она не учитывается')">{{ t('неполная') }}</span>
                    <Icon v-if="notes[x.id]?.text || notes[x.id]?.out" name="note" :size="13" class="muted" />
                  </div>
                  <div class="sub muted show-s">
                    <span v-if="multi">{{ accountOf(x.acct)?.label }}</span>
                    <span v-for="tag in notes[x.id]?.tags ?? []" :key="tag" class="tg">#{{ tag }}</span>
                    <span>{{ fmtSpan(hold(x)) }}</span>
                  </div>
                </template>
                <template v-else-if="c.id === 'account'">{{ accountOf(x.acct)?.label }}</template>
                <template v-else-if="c.id === 'prices'">
                  <div>{{ x.entry ? fmtPrice(x.entry) : '—' }} → {{ x.exit ? fmtPrice(x.exit) : '…' }}</div>
                  <div class="sub muted">{{ fmtQty(x.qty) }}</div>
                </template>
                <template v-else-if="c.id === 'size'">{{ fmtShort(sizeOf(x), false) }}</template>
                <template v-else-if="c.id === 'vol'">{{ fmtShort(x.vol, false) }}</template>
                <template v-else-if="c.id === 'hold'">{{ fmtSpan(hold(x)) }}</template>
                <template v-else-if="c.id === 'tags'"><span v-for="tag in notes[x.id]?.tags ?? []" :key="tag" class="tg">#{{ tag }} </span></template>
                <template v-else-if="c.id === 'exits'"><span v-for="tag in notes[x.id]?.exits ?? []" :key="tag" class="tg">#{{ tag }} </span></template>
                <template v-else-if="c.id === 'cat'">{{ notes[x.id]?.cat ?? '' }}</template>
                <template v-else-if="c.id === 'gross'"><span :class="tone(x.gross)">{{ fmtMoney(x.gross) }}</span></template>
                <template v-else-if="c.id === 'fees'">{{ fmtMoney(-x.fee) }}</template>
                <template v-else-if="c.id === 'funding'">{{ fmtMoney(x.funding) }}</template>
                <template v-else-if="c.id === 'fills'">{{ x.fills }}</template>
                <template v-else-if="c.id === 'pct'"><span :class="tone(pctOf(x))">{{ pctText(x) }}</span></template>
                <template v-else-if="c.id === 'net'">
                  <div :class="tone(netOf(x))">
                    <b>{{ fmtMoney(netOf(x)) }}</b>
                  </div>
                  <div v-if="!picked.includes('pct')" class="sub muted">{{ pctText(x) }}</div>
                </template>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <button v-if="sorted.length > shown" class="btn more" @click="shown += 200">{{ t('Показать ещё {n}', { n: Math.min(200, sorted.length - shown) }) }}</button>
      <footer class="tr-foot">
        <span>{{ t('Закрытых: {n}', { n: totals.n }) }}</span>
        <span>{{ t('в плюс {p}', { p: totals.wins + totals.losses ? Math.round((totals.wins / (totals.wins + totals.losses)) * 100) + '%' : '—' }) }}</span>
        <span>{{ t('оборот {v}', { v: fmtShort(totals.volume, false) }) }}</span>
        <span>{{ t('комиссии {v}', { v: fmtMoney(-totals.fees) }) }}</span>
        <span>{{ t('фандинг {v}', { v: fmtMoney(totals.funding) }) }}</span>
        <span class="grow" />
        <b :class="tone(totals.net)">{{ t('итог {v}', { v: fmtMoney(totals.net) }) }}</b>
      </footer>
    </div>
    <p v-else class="card muted none">{{ filterN ? t('Под этот отбор сделок нет') : t('За этот период сделок нет') }}</p>

    <FilterDialog v-if="filterOpen" v-model="ui.filter" :symbols="symbols" @close="filterOpen = false" />
  </div>
</template>

<style>
.tr {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.tr-total {
  white-space: nowrap;
}
.tr-col {
  gap: 8px;
  cursor: pointer;
}
.tbl-card {
  padding: 0;
  overflow: hidden;
}
.tbl-scroll {
  overflow-x: auto;
}
.tbl {
  width: 100%;
  border-collapse: collapse;
}
.tbl th,
.tbl td {
  text-align: right;
  padding: 5px 12px;
  white-space: nowrap;
  vertical-align: middle;
}
.tbl th {
  font-weight: 500;
  font-size: 12px;
  color: var(--muted);
  background: var(--panel);
  border-bottom: 1px solid var(--border);
}
.tbl th button {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  color: inherit;
}
.tbl th button:hover {
  color: var(--text);
}
.tbl .l {
  text-align: left;
}
.tbl tbody tr {
  cursor: pointer;
  border-top: 1px solid color-mix(in srgb, var(--border) 55%, transparent);
}
.tbl tbody tr:first-child {
  border-top: 0;
}
.tbl tbody tr:hover,
.tbl tbody tr.sel {
  background: var(--hover);
}
.sym {
  display: flex;
  align-items: center;
  gap: 6px;
}
.sub {
  display: flex;
  gap: 6px;
  font-size: 11.5px;
}
td:not(.l) .sub {
  justify-content: flex-end;
}
.tg {
  color: var(--accent);
}
.open-badge {
  font-size: 11px;
  padding: 2px 6px;
  border-radius: 4px;
  background: var(--accent-soft);
  color: var(--text);
}
.more {
  width: 100%;
  border-top: 1px solid var(--border);
  border-radius: 0;
  color: var(--muted);
}
.tr-foot {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
  padding: 9px 12px;
  border-top: 1px solid var(--border);
  background: var(--panel-2);
  font-size: 12.5px;
  color: var(--muted);
}
.tr-foot b {
  color: var(--text);
}
.tr-foot b.up {
  color: var(--up);
}
.tr-foot b.down {
  color: var(--down);
}
.show-s {
  display: none;
}
@media (max-width: 719px) {
  .hide-s {
    display: none;
  }
  .sub.show-s {
    display: flex;
  }
  .tbl th,
  .tbl td {
    padding: 8px 10px;
  }
  .when-t {
    display: block;
    font-size: 11.5px;
  }
  .tr-total {
    order: 9;
    width: 100%;
  }
}
</style>
