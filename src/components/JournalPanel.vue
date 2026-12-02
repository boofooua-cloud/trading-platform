<script setup lang="ts">
import { computed, onMounted, watch } from 'vue'
import Icon from './Icon.vue'
import Dropdown from './Dropdown.vue'
import { symbolKey } from '../types'
import { app, activeIndex, activePane, toast } from '../stores/app'
import { drawings, selection } from '../stores/drawings'
import { removeAlert } from '../stores/alerts'
import { copyEntry, dropEntry, evalState, evaluateTests, tests } from '../stores/tests'
import { BAR_SPEEDS, DAY_SPEEDS, m1, pause, seek, sim, simAlerts, simLoad, simNow, stepBars, stopSim, togglePlay } from '../stores/sim'
import {
  addPositionToTests,
  beginSim,
  chartTz,
  dayCounts,
  dayItems,
  jd,
  journalAccounts,
  loadJournal,
  materialize,
  nextDayWith,
  openItem,
  setDay,
  simResult,
  stepDay,
  todayKey,
  type DayItem,
} from '../stores/journalDay'
import { latestPosition } from '../chart/position'
import { applyScene } from '../chart/scene'
import { loadTest } from '../lib/testJournal'
import { chartAt } from '../chart/registry'
import { fmtR, isFilled, levelsOf, parseDayKey, type TestResult, type TestStatus } from '../lib/tests'
import { priceAt } from '../lib/replay'
import { fmtPrice, precisionOf } from '../lib/format'
import { getTf } from '../lib/timeframes'
import { tzOffsetSec } from '../lib/tzoffset'
import { locale, plural, t } from '../lib/i18n'
import { learn } from '../stores/tips'

// День журнала: записи журналов тестов и сделки счетов за выбранный день. Строка открывает монету
// на графике в этот день; здесь же — симулятор дня: он идёт сразу по всем окнам и по всему списку.

onMounted(() => {
  void loadJournal()
  evaluateTests()
})
// результаты новых записей считаются сразу, как они появились
watch(() => tests.entries.length, () => evaluateTests())

// ---------- что показываем ----------

const bookOn = (id: string) => !jd.books.length || jd.books.includes(id)
function toggleBook(id: string) {
  const set = new Set(jd.books.length ? jd.books : tests.books.map((b) => b.id))
  if (set.has(id)) set.delete(id)
  else set.add(id)
  jd.books = set.size === tests.books.length || !set.size ? [] : tests.books.map((b) => b.id).filter((x) => set.has(x))
}
function toggleAccount(id: string) {
  jd.accounts = jd.accounts.includes(id) ? jd.accounts.filter((x) => x !== id) : [...jd.accounts, id]
}
const sourceLabel = computed(() => {
  const books = tests.books.filter((b) => bookOn(b.id))
  const accts = journalAccounts.value.filter((a) => jd.accounts.includes(a.id))
  const names = [...books.map((b) => b.name), ...accts.map((a) => a.label)]
  if (!names.length) return t('Журнал тестов')
  if (names.length === 1) return names[0]
  return !accts.length && books.length === tests.books.length ? t('Все тесты') : names[0] + ' +' + (names.length - 1)
})

// ---------- день ----------

const dayTitle = computed(() => {
  const { y, m, d } = parseDayKey(jd.day)
  return new Date(y, m - 1, d).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' })
})
const shortDay = (day: string) => {
  const { y, m, d } = parseDayKey(day)
  return new Date(y, m - 1, d).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' })
}
const isToday = computed(() => jd.day === todayKey())
/** дни с записями, от новых к старым */
const days = computed(() => [...dayCounts.value].sort((a, b) => (a[0] < b[0] ? 1 : -1)).slice(0, 120))
const prevWith = computed(() => nextDayWith(-1))
const nextWith = computed(() => nextDayWith(1))
function pickDate(e: Event) {
  const v = (e.target as HTMLInputElement).value
  if (/^\d{4}-\d{2}-\d{2}$/.test(v)) setDay(v)
}

// ---------- строки ----------

/** момент симуляции с точностью до минуты: список чаще не пересчитывается */
const listNow = computed(() => Math.floor(simNow.value / 60) * 60)

interface Row {
  it: DayItem
  price: string
  /** цена сейчас (в симуляции) и изменение от начала дня, % */
  last: string
  chg: number | null
  res: TestResult | null
  status: string
  r: string
  rTone: string
  peak: string
  alert: boolean
  fired: boolean
}

const STATUS: Record<TestStatus, () => string> = {
  pending: () => t('ждёт'),
  open: () => t('идёт'),
  tp: () => t('тейк'),
  sl: () => t('стоп'),
  closed: () => t('по сроку'),
  missed: () => t('не дошла'),
  nodata: () => t('нет свечей'),
}
const tone = (v: number) => (v > 0.0001 ? 'up' : v < -0.0001 ? 'down' : '')

const rows = computed<Row[]>(() =>
  dayItems.value.map((it) => {
    const key = symbolKey(it.ref)
    const prec = precisionOf(key, it.entry)
    const row: Row = { it, price: fmtPrice(it.entry, prec), last: '', chg: null, res: null, status: '', r: '', rTone: '', peak: '', alert: false, fired: false }
    if (sim.on) {
      const bars = m1[key]
      if (bars?.length) {
        const now = priceAt(bars, listNow.value)
        const open = bars.find((b) => b.time >= sim.start)?.open
        if (now != null) row.last = fmtPrice(now, prec)
        if (now != null && open) row.chg = ((now - open) / open) * 100
      }
      row.alert = simAlerts.some((a) => a.active && symbolKey(a.ref) === key)
      row.fired = !!sim.fired && symbolKey(sim.fired.ref) === key
    }
    if (it.e && it.book) {
      const res = sim.on ? simResult(it.e, it.book, listNow.value) : (it.e.res ?? null)
      row.res = res
      if (res) {
        row.status = STATUS[res.st]()
        if (isFilled(res)) {
          row.r = fmtR(res.r)
          row.rTone = tone(res.r)
          // ход заметно дальше цели — то, ради чего ведётся журнал
          row.peak = res.peak >= 0.05 ? res.peak.toFixed(1) + 'R' : ''
        }
      }
    } else if (it.tr && !sim.on) {
      const net = it.tr.gross - it.tr.fee + it.tr.funding
      row.status = it.tr.close ? '' : t('открыта')
      row.r = it.tr.close ? (net >= 0 ? '+' : '−') + Math.abs(net).toFixed(2) + ' $' : ''
      row.rTone = tone(net)
    }
    return row
  }),
)
const farPeak = (row: Row) => !!row.res && !!row.it.e && !!row.it.book && row.res.peak >= levelsOf(row.it.e, row.it.book).rr + 1

function drop(row: Row) {
  if (!row.it.e) return
  void dropEntry(row.it.e.id)
  toast(t('Запись {symbol} удалена из журнала тестов', { symbol: row.it.ref.symbol }))
}
/** Запись с сохранённых графиков: раскладка, окна и рисунки встают так же, как при сохранении */
async function openScene(row: Row) {
  const sc = row.it.e?.sc
  const entry = sc ? await loadTest(sc).catch(() => null) : null
  if (entry && applyScene(entry.scene)) {
    app.testEntry = { id: entry.id, title: entry.title }
    toast(t('Запись журнала тестов «{title}» открыта: графики и рисунки — как при сохранении', { title: entry.title }), 'info', 6000)
  } else toast(t('Запись журнала тестов не найдена: возможно, её удалили'), 'error')
}
function toPosition(row: Row) {
  if (!row.it.e) return
  openItem(row.it)
  if (materialize(row.it.e)) toast(t('Позиция на графике: двигайте стоп и цель — запись в журнале изменится вместе с ней'))
  else toast(t('У этой записи уже есть позиция на графике'))
}
function copyTo(row: Row, book: string) {
  if (!row.it.e) return
  learn('tests-many')
  const n = copyEntry(row.it.e.id, [book])
  toast(n ? t('Запись скопирована в журнал «{name}»', { name: tests.books.find((b) => b.id === book)?.name ?? '' }) : t('В том журнале такая запись уже есть'))
  evaluateTests()
}
const otherBooks = (row: Row) => tests.books.filter((b) => b.id !== row.it.e?.book)

// ---------- запись с графика ----------

function addFromChart(bookId?: string) {
  const pane = activePane.value
  const key = symbolKey(pane.symbol)
  const sel = selection.value?.pane === activeIndex.value ? chartAt(activeIndex.value)?.draw.selected() : null
  const d = sel && (sel.type === 'long' || sel.type === 'short') ? sel : latestPosition(drawings[key])
  if (!d) {
    toast(t('Нарисуйте на графике позицию (лонг или шорт) — она и станет записью журнала'), 'error')
    return
  }
  addPositionToTests(d, pane.symbol, bookId)
}

// ---------- симулятор ----------

const clock = computed(() => {
  const s = simNow.value
  return new Date((s + tzOffsetSec(chartTz(), s * 1000)) * 1000).toISOString().slice(11, 16)
})
const progress = computed(() => (sim.end > sim.start ? ((simNow.value - sim.start) / (sim.end - sim.start)) * 100 : 0))
const speedValue = computed(() => (sim.mode === 'day' ? 'd' + sim.dayMin : 'b' + sim.bps))
function setSpeed(e: Event) {
  const v = (e.target as HTMLSelectElement).value
  if (v[0] === 'd') Object.assign(sim, { mode: 'day', dayMin: +v.slice(1) })
  else Object.assign(sim, { mode: 'bars', bps: +v.slice(1) })
}
const tfLabel = computed(() => getTf(activePane.value.tf).label)
function onSeek(e: Event) {
  pause()
  seek(sim.start + ((sim.end - sim.start) * +(e.target as HTMLInputElement).value) / 1000)
}
function openFired() {
  const a = sim.fired
  if (!a) return
  const row = rows.value.find((r) => symbolKey(r.it.ref) === symbolKey(a.ref))
  if (row) openItem(row.it)
  else for (let i = 0; i < app.panes.length; i++) app.panes[i].symbol = { ...a.ref }
  sim.fired = null
}
const fmtAlert = (a: (typeof simAlerts)[number]) => fmtPrice(a.price, precisionOf(symbolKey(a.ref), a.price))
const journalUrl = new URL('./journal/', location.href).href + '#/tests'
</script>

<template>
  <div class="jp">
    <div class="jp-bar">
      <Dropdown>
        <template #trigger="{ toggle }">
          <button class="btn sm jp-src" :title="t('Чьи записи показывать: журналы тестов и счета')" @click="toggle">
            <Icon name="flask" :size="15" /><span>{{ sourceLabel }}</span><Icon name="chevron" :size="13" />
          </button>
        </template>
        <div class="jp-menu">
          <div class="jp-cap">{{ t('Журналы тестов') }}</div>
          <button v-for="b in tests.books" :key="b.id" class="menu-item" :class="{ on: bookOn(b.id) }" @click="toggleBook(b.id)">
            <i class="jp-dot" :style="{ background: b.color }" /><span class="grow">{{ b.name }}</span>
            <Icon v-if="b.id === tests.def" name="star" :size="13" :title="t('Журнал по умолчанию: сюда попадают записи с графика')" />
            <Icon v-if="bookOn(b.id)" name="check" :size="14" />
          </button>
          <p v-if="!tests.books.length" class="muted jp-none">{{ t('Журналов пока нет: первый появится с первой записью') }}</p>
          <template v-if="journalAccounts.length">
            <div class="menu-sep" />
            <div class="jp-cap">{{ t('Сделки счетов') }}</div>
            <button v-for="a in journalAccounts" :key="a.id" class="menu-item" :class="{ on: jd.accounts.includes(a.id) }" @click="toggleAccount(a.id)">
              <span class="tag" :class="a.exchange">{{ a.exchange }}</span><span class="grow">{{ a.label }}</span>
              <Icon v-if="jd.accounts.includes(a.id)" name="check" :size="14" />
            </button>
          </template>
          <div class="menu-sep" />
          <a class="menu-item" :href="journalUrl" target="_blank" rel="noopener"><Icon name="external" :size="14" /> {{ t('Журналы, правила и статистика') }}</a>
        </div>
      </Dropdown>
      <span class="grow" />
      <span v-if="evalState.busy" class="spinner jp-spin" :title="t('Считаю результаты по свечам')" />
      <Dropdown v-if="tests.books.length > 1" align="right">
        <template #trigger="{ toggle }">
          <button class="btn sm" :title="t('Позицию с графика — в журнал тестов (выбрать журнал)')" @click="toggle"><Icon name="plus" :size="15" /></button>
        </template>
        <template #default="{ close }">
          <div class="jp-cap">{{ t('Позицию с графика — в журнал') }}</div>
          <button v-for="b in tests.books" :key="b.id" class="menu-item" @click="(addFromChart(b.id), close())">
            <i class="jp-dot" :style="{ background: b.color }" /><span class="grow">{{ b.name }}</span><Icon v-if="b.id === tests.def" name="star" :size="13" />
          </button>
        </template>
      </Dropdown>
      <button v-else class="btn sm" :title="t('Позицию с графика — в журнал тестов')" @click="addFromChart()"><Icon name="plus" :size="15" /></button>
      <button class="btn sm" :title="t('Вставить список сетапов в журнал тестов (или Ctrl+V при открытой панели)')" @click="app.tradeTextOpen = true"><Icon name="paste" :size="15" /></button>
    </div>

    <div class="jp-day">
      <button class="btn sm" :title="t('Предыдущий день')" :aria-label="t('Предыдущий день')" @click="stepDay(-1)"><Icon name="prev" :size="15" /></button>
      <Dropdown>
        <template #trigger="{ toggle }">
          <button class="btn sm jp-date" :title="t('Выбрать день')" @click="toggle"><b>{{ dayTitle }}</b><Icon name="chevron" :size="13" /></button>
        </template>
        <template #default="{ close }">
          <div class="jp-menu">
            <input class="field jp-input" type="date" :value="jd.day" :aria-label="t('Дата')" @change="(pickDate($event), close())" />
            <button v-if="!isToday" class="menu-item" @click="(setDay(todayKey()), close())">{{ t('Сегодня') }}</button>
            <div v-if="days.length" class="menu-sep" />
            <button v-for="[day, n] in days" :key="day" class="menu-item" :class="{ on: day === jd.day }" @click="(setDay(day), close())">
              <span class="grow">{{ shortDay(day) }}</span><span class="muted">{{ n }}</span>
            </button>
          </div>
        </template>
      </Dropdown>
      <button class="btn sm" :title="t('Следующий день')" :aria-label="t('Следующий день')" :disabled="isToday" @click="stepDay(1)"><Icon name="next" :size="15" /></button>
      <span class="grow" />
      <span class="muted jp-count">{{ rows.length || '' }}</span>
    </div>

    <div class="jp-sim" :class="{ on: sim.on }">
      <button v-if="!sim.on" class="btn jp-start" :title="t('Проиграть этот день заново: все графики и список идут по времени вместе')" @click="beginSim"><Icon name="play" :size="16" /> {{ t('Симулятор дня') }}</button>
      <template v-else>
        <div class="jp-ctl">
          <button class="btn sm" :title="t('В начало дня')" :aria-label="t('В начало дня')" @click="(pause(), seek(sim.start))"><Icon name="rewind" :size="15" /></button>
          <button class="btn sm primary" :title="sim.playing ? t('Пауза (Alt+X)') : t('Пуск (Alt+X)')" :aria-label="sim.playing ? t('Пауза') : t('Пуск')" data-test="sim-play" @click="togglePlay"><Icon :name="sim.playing ? 'pause' : 'play'" :size="16" /></button>
          <button class="btn sm" :title="t('Шаг: одна свеча {tf} (Alt+N)', { tf: tfLabel })" :aria-label="t('Шаг на одну свечу')" data-test="sim-step" @click="stepBars(1)"><Icon name="stepForward" :size="15" /></button>
          <b class="jp-clock" data-test="sim-clock">{{ clock }}</b>
          <span class="grow" />
          <select class="field jp-speed" :value="speedValue" :title="t('Скорость: за сколько минут проходит день — либо по свечам интервала активного окна')" :aria-label="t('Скорость симуляции')" @change="setSpeed">
            <optgroup :label="t('День за')">
              <option v-for="m in DAY_SPEEDS" :key="m" :value="'d' + m">{{ t('{n} мин', { n: m }) }}</option>
            </optgroup>
            <optgroup :label="t('По свечам {tf}', { tf: tfLabel })">
              <option v-for="n in BAR_SPEEDS" :key="n" :value="'b' + n">{{ t('{n} в секунду', { n }) }}</option>
            </optgroup>
          </select>
          <button class="btn sm" :title="t('Выйти из симулятора: графики вернутся к текущей цене')" :aria-label="t('Выйти из симулятора')" data-test="sim-stop" @click="stopSim"><Icon name="x" :size="15" /></button>
        </div>
        <input class="jp-range" type="range" min="0" max="1000" step="1" :value="Math.round(progress * 10)" :aria-label="t('Момент дня')" :title="t('Перемотка по дню')" @input="onSeek" />
        <p v-if="simLoad.busy" class="muted jp-note"><span class="spinner jp-spin" /> {{ t('загружаю минутные свечи: {n}', { n: simLoad.busy }) }}</p>
        <p v-if="simLoad.failed.length" class="down jp-note">{{ t('нет минутных свечей: {list}', { list: simLoad.failed.join(', ') }) }}</p>
        <div v-if="sim.fired" class="jp-fired" data-test="sim-fired">
          <Icon name="bellRing" :size="16" />
          <span class="grow">{{ t('{symbol} дошёл до {price}', { symbol: sim.fired.ref.symbol, price: fmtAlert(sim.fired) }) }}</span>
          <button class="btn sm primary" @click="openFired">{{ t('Открыть график') }}</button>
          <button class="btn sm" :aria-label="t('Закрыть')" @click="sim.fired = null"><Icon name="x" :size="14" /></button>
        </div>
        <div v-if="simAlerts.length" class="jp-alerts">
          <span v-for="a in simAlerts" :key="a.id" class="jp-alert" :class="{ done: !a.active }" :title="a.active ? t('Оповещение симуляции: остановит её, когда цена дойдёт до уровня') : t('Сработало')">
            <Icon name="bell" :size="12" /> {{ a.ref.symbol.replace(/USDT$/, '') }} {{ a.dir === 'up' ? '↑' : '↓' }} {{ fmtAlert(a) }}
            <button :aria-label="t('Удалить')" @click="removeAlert(a.id)"><Icon name="x" :size="11" /></button>
          </span>
        </div>
        <p v-else class="muted jp-note">{{ t('Поставьте оповещение на графике (правая кнопка мыши или Alt+A): симуляция остановится, когда цена дойдёт до уровня.') }}</p>
      </template>
    </div>

    <div class="jp-list scroll">
      <div
        v-for="row in rows"
        :key="row.it.id"
        class="jp-row"
        :class="{ on: jd.focus === row.it.id, fired: row.fired }"
        :data-sym="row.it.ref.symbol"
        role="button"
        tabindex="0"
        @click="openItem(row.it)"
        @keydown.enter="openItem(row.it)"
      >
        <i class="jp-dot" :style="{ background: row.it.color }" :title="row.it.source" />
        <div class="jp-main">
          <div class="jp-l1">
            <b>{{ row.it.ref.symbol }}</b>
            <span class="jp-side" :class="row.it.side > 0 ? 'up' : 'down'">{{ row.it.side > 0 ? 'L' : 'S' }}</span>
            <Icon v-if="row.alert" name="bell" :size="12" class="jp-bell" />
            <span class="grow" />
            <b v-if="row.r" :class="row.rTone">{{ row.r }}</b>
            <span v-else class="muted">{{ row.status }}</span>
          </div>
          <div class="jp-l2 muted">
            <span>{{ row.price }}</span>
            <template v-if="sim.on && row.last">
              <span class="jp-now">{{ row.last }}</span>
              <span v-if="row.chg !== null" :class="tone(row.chg)">{{ (row.chg > 0 ? '+' : '') + row.chg.toFixed(2) }}%</span>
            </template>
            <span class="grow" />
            <span v-if="row.r && row.status">{{ row.status }}</span>
            <span v-if="row.peak" class="jp-peak" :class="{ far: farPeak(row) }" :title="t('Наибольший ход в сторону сделки до стопа')">{{ t('ход') }} {{ row.peak }}</span>
          </div>
        </div>
        <Dropdown v-if="row.it.e" align="right">
          <template #trigger="{ toggle }">
            <button class="btn sm jp-more" :aria-label="t('Действия с записью')" @click.stop="toggle"><Icon name="more" :size="15" /></button>
          </template>
          <template #default="{ close }">
            <button v-if="row.it.e.sc" class="menu-item" @click="(openScene(row), close())"><Icon name="flask" :size="15" /> {{ t('Открыть сохранённый график') }}</button>
            <button v-else class="menu-item" @click="(toPosition(row), close())"><Icon name="long" :size="15" /> {{ t('Позицией на график: двигать стоп и цель') }}</button>
            <template v-if="otherBooks(row).length">
              <div class="menu-sep" />
              <div class="jp-cap">{{ t('Вести ещё и в журнале') }}</div>
              <button v-for="b in otherBooks(row)" :key="b.id" class="menu-item" @click="(copyTo(row, b.id), close())"><i class="jp-dot" :style="{ background: b.color }" />{{ b.name }}</button>
            </template>
            <div class="menu-sep" />
            <button class="menu-item" @click="(drop(row), close())"><Icon name="trash" :size="15" /> {{ t('Удалить запись') }}</button>
          </template>
        </Dropdown>
      </div>

      <div v-if="!rows.length" class="jp-empty muted">
        <p>{{ t('На этот день записей нет.') }}</p>
        <div class="jp-near">
          <button v-if="prevWith" class="btn sm" @click="setDay(prevWith)"><Icon name="prev" :size="14" /> {{ shortDay(prevWith) }}</button>
          <button v-if="nextWith" class="btn sm" @click="setDay(nextWith)">{{ shortDay(nextWith) }} <Icon name="next" :size="14" /></button>
        </div>
        <p class="jp-how">
          {{ t('Вставьте список (Ctrl+V): «29.11.2026 #SSVUSDT Short 2,493» — по записи в строке. Или нарисуйте позицию и нажмите «+».') }}
        </p>
      </div>
      <p v-else class="muted jp-foot">{{ plural(rows.length, ['запись', 'записи', 'записей'], ['entry', 'entries']) }} · {{ t('↑ ↓ — листать') }}</p>
    </div>
  </div>
</template>

<style scoped>
.jp {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}
.jp-bar,
.jp-day {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 6px 8px;
  flex: none;
}
.jp-day {
  padding-top: 0;
}
.jp-src {
  gap: 6px;
  min-width: 0;
  max-width: 190px;
}
.jp-src span,
.jp-date b {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.jp-date {
  gap: 6px;
  font-size: 13px;
}
.jp-count {
  font-size: 12px;
  padding-right: 4px;
}
.grow {
  flex: 1;
  min-width: 0;
}
.jp-menu {
  min-width: 220px;
  max-height: 60vh;
}
.jp-cap {
  padding: 6px 12px 2px;
  font-size: 11px;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.jp-none {
  margin: 0;
  padding: 6px 12px;
  font-size: 12px;
}
.jp-input {
  margin: 8px;
  width: calc(100% - 16px);
}
.jp-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 3px;
  margin-right: 2px;
}
.jp-spin {
  width: 13px;
  height: 13px;
  border-width: 2px;
  flex: none;
}
.jp-sim {
  flex: none;
  padding: 0 8px 8px;
  border-bottom: 1px solid var(--border);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.jp-sim.on {
  padding-top: 8px;
  background: color-mix(in srgb, var(--sel) 8%, transparent);
  border-top: 1px solid var(--border);
}
.jp-start {
  justify-content: center;
  gap: 8px;
  border: 1px solid var(--border);
}
.jp-ctl {
  display: flex;
  align-items: center;
  gap: 4px;
}
.jp-clock {
  font-size: 15px;
  font-variant-numeric: tabular-nums;
  padding: 0 6px;
}
.jp-speed {
  height: 26px;
  padding: 0 4px;
  font-size: 12px;
  max-width: 108px;
}
.jp-range {
  width: 100%;
  margin: 0;
  accent-color: var(--sel);
}
.jp-note {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0;
  font-size: 11.5px;
  line-height: 1.4;
}
.jp-fired {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--warn) 22%, transparent);
  font-size: 12.5px;
  animation: jp-pulse 1s ease-in-out 3;
}
.jp-alerts {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
.jp-alert {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 4px 2px 7px;
  border-radius: 999px;
  background: var(--hover);
  font-size: 11.5px;
  font-variant-numeric: tabular-nums;
}
.jp-alert.done {
  opacity: 0.55;
  text-decoration: line-through;
}
.jp-alert button {
  display: inline-flex;
  padding: 2px;
  border-radius: 50%;
  color: var(--muted);
}
.jp-alert button:hover {
  color: var(--text);
  background: var(--border);
}
.jp-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
}
.jp-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 4px 6px 10px;
  border-bottom: 1px solid color-mix(in srgb, var(--border) 55%, transparent);
  cursor: pointer;
}
.jp-row:hover {
  background: var(--hover);
}
.jp-row.on {
  background: var(--sel-bg);
  box-shadow: inset 2px 0 0 var(--sel-border);
}
.jp-row.fired {
  background: color-mix(in srgb, var(--warn) 24%, transparent);
  animation: jp-pulse 1s ease-in-out infinite;
}
@keyframes jp-pulse {
  50% {
    background: color-mix(in srgb, var(--warn) 42%, transparent);
  }
}
.jp-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
  font-variant-numeric: tabular-nums;
}
.jp-l1,
.jp-l2 {
  display: flex;
  align-items: baseline;
  gap: 6px;
  white-space: nowrap;
}
.jp-l1 b:first-child {
  overflow: hidden;
  text-overflow: ellipsis;
}
.jp-l2 {
  font-size: 11.5px;
}
.jp-side {
  font-size: 11px;
  font-weight: 700;
}
.jp-bell {
  color: var(--warn);
  align-self: center;
}
.jp-now {
  color: var(--text);
}
.jp-peak.far {
  color: var(--up);
  font-weight: 600;
}
.jp-more {
  opacity: 0.45;
}
.jp-row:hover .jp-more {
  opacity: 1;
}
.jp-empty {
  padding: 18px 14px;
  text-align: center;
  font-size: 12.5px;
  line-height: 1.5;
}
.jp-empty p {
  margin: 0 0 10px;
}
.jp-near {
  display: flex;
  justify-content: center;
  gap: 8px;
  margin-bottom: 12px;
}
.jp-near .btn {
  border: 1px solid var(--border);
  gap: 4px;
}
.jp-how {
  font-size: 12px;
}
.jp-foot {
  margin: 0;
  padding: 8px 10px;
  font-size: 11.5px;
}
</style>
