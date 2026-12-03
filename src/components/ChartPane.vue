<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import Icon from './Icon.vue'
import ChartLegend from './ChartLegend.vue'
import DrawingBar from './DrawingBar.vue'
import AtrTable from './AtrTable.vue'
import Dropdown from './Dropdown.vue'
import { ChartController } from '../chart/controller'
import { registerChart } from '../chart/registry'
import { symbolKey } from '../types'
import { app, activeIndex, paneCount, isPhone, phoneWide, setZen, theme, toast, type ScaleMode } from '../stores/app'
import { stepInfo, stepSymbol } from '../stores/screener'
import { tickers, useTickers } from '../stores/tickers'
import { addAlert, moveAlert, removeAlert, shownAlerts, type PriceAlert } from '../stores/alerts'
import { ghosts } from '../stores/journalDay'
import { m1, sim, simNow, simPrice } from '../stores/sim'
import { clearDrawings, drawings, drawingsOf, selection } from '../stores/drawings'
import { crosshairBus, dateFocus, timeBus } from '../stores/sync'
import { useDayStats } from '../stores/atr'
import { fmtPrice } from '../lib/format'
import { getTf } from '../lib/timeframes'
import { fmtOffset, TIMEZONES, tzMenuLabel, tzOffsetSec } from '../lib/timezone'
import { i18n, t } from '../lib/i18n'

const props = defineProps<{ index: number }>()
const pane = app.panes[props.index]

const host = ref<HTMLElement>()
const overlay = ref<HTMLElement>()
const ctrl = shallowRef<ChartController>()
const key = computed(() => symbolKey(pane.symbol))
const isActive = computed(() => activeIndex.value === props.index)
const precision = computed(() => ctrl.value?.ui.precision ?? 2)

const menu = reactive({ open: false, x: 0, y: 0, price: 0, alertId: '' })

// таблица ATR — на «рабочих» интервалах (15 минут и младше): там, где выбирают вход
const atrCapable = computed(() => getTf(pane.tf).sec <= 900)
const showAtr = computed(() => atrCapable.value && app.atrTable && !(isPhone.value && app.phoneStack && paneCount.value > 1))

// живая цена инструмента панели: и для списка, и для «докраски» последней свечи
useTickers(() => [pane.symbol])
// дневной ATR: показывается в легенде и задаёт размер стопа новой позиции
useDayStats(() => [pane.symbol])

let unregister = () => {}

onMounted(() => {
  const c = new ChartController(host.value!, pane, props.index)
  ctrl.value = c
  unregister = registerChart(props.index, c)
  c.draw.bind(overlay.value!)
  c.draw.setList(drawingsOf(key.value))
  c.setAlertLines(alertPrices.value)
  c.draw.setGhosts(ghosts.value[key.value] ?? [])
  c.load()
  window.addEventListener('keydown', onKey)
  document.addEventListener('pointerdown', closeMenu, true)
  measurePane()
  sizeObs = new ResizeObserver(measurePane)
  sizeObs.observe(host.value!)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
  document.removeEventListener('pointerdown', closeMenu, true)
  sizeObs?.disconnect()
  onAlertUp()
  if (selection.value?.pane === props.index) selection.value = null
  unregister()
  ctrl.value?.destroy()
})

watch(
  () => [key.value, pane.tf],
  () => {
    const c = ctrl.value
    if (!c) return
    if (selection.value?.pane === props.index) selection.value = null
    c.draw.setList(drawingsOf(key.value))
    c.load()
  },
)
watch(() => pane.chartType, () => ctrl.value?.setChartType())
watch(() => app.view.tz, () => ctrl.value?.applyTz())
// смена языка: подписи шкалы времени и рисунков на canvas перерисовываются
watch(
  () => i18n.lang,
  () => {
    ctrl.value?.applyLocale()
    ctrl.value?.draw.redraw()
  },
)
// подпись пояса в углу под ценовой шкалой, как в TradingView
const tzLabel = computed(() => fmtOffset(tzOffsetSec(app.view.tz)))
const tzTitle = computed(() => {
  const o = TIMEZONES.find((z) => z.id === app.view.tz)
  return t('Часовой пояс графиков: {tz}', { tz: o ? tzMenuLabel(o) : app.view.tz })
})
watch(() => [pane.scale, pane.invert], () => ctrl.value?.applyScale())
watch(() => pane.indicators, () => ctrl.value?.syncIndicators(), { deep: true })
watch([theme, () => app.colors], () => ctrl.value?.applyTheme(), { deep: true })
watch(() => app.drawingsHidden, () => ctrl.value?.draw.redraw())
watch(() => [app.view.scaleFont, app.view.countdown, app.view.thinBars, app.view.priceLine, app.view.marginTop, app.view.marginBottom, app.risk.deposit, app.risk.pct], () => ctrl.value?.applyView())
watch(() => app.view.marginRight, () => ctrl.value?.applyRightMargin())

// ---------- синхронизация с другими панелями ----------

watch(crosshairBus, (v) => {
  const c = ctrl.value
  if (!c) return
  if (!v || !app.sync.crosshair) c.clearSyncCrosshair()
  // цену показываем только на том же инструменте: у другого она ничего не значит
  else if (v.pane !== props.index) c.showSyncCrosshair(v.time, v.key === key.value ? v.price : NaN, v.span)
})
watch(dateFocus, () => ctrl.value?.onDateFocus())
watch(timeBus, (v) => {
  if (v && app.sync.time && v.pane !== props.index) ctrl.value?.syncToTime(v.time, v.realtime)
})
watch(
  () => app.tool,
  (tool) => {
    if (tool === 'cursor') ctrl.value?.draw.cancelDraft()
    else ctrl.value?.draw.layoutOverlay()
  },
)
// рисунки могли изменить извне (очистка, удаление) — перерисовываем
watch(() => drawings[key.value], (list) => {
  const c = ctrl.value
  if (!c) return
  if (list !== c.draw.list) c.draw.setList(drawingsOf(key.value))
  else c.draw.redraw()
}, { deep: true })

watch(
  () => tickers[key.value]?.last,
  (last) => {
    if (last) ctrl.value?.patchLast(last)
  },
)

// ---------- день журнала и симулятор ----------

// сделки дня журнала по этой монете — «призраки» поверх графика
watch(() => ghosts.value[key.value], (list) => ctrl.value?.draw.setGhosts(list ?? []))
// симуляцию включили, выключили или сменили её день — окно загружается заново: с историей до дня либо с живыми свечами
watch(() => [sim.on, sim.day], () => ctrl.value?.load())
watch(simNow, (now) => ctrl.value?.simApply(now))
// минутки монеты пришли позже, чем загрузился график
watch(() => m1[key.value], () => ctrl.value?.simApply(simNow.value))
/** Цена, от которой считается сторона оповещения: в симуляции — её цена, а не живая */
const lastPrice = (fallback: number) => (sim.on ? simPrice(pane.symbol) : tickers[key.value]?.last) ?? ctrl.value?.legend.value?.c ?? fallback

const alertPrices = computed(() => shownAlerts.value.filter((a) => a.active && symbolKey(a.ref) === key.value).map((a) => ({ price: a.price, repeat: a.repeat })))
watch(alertPrices, (p) => ctrl.value?.setAlertLines(p))

// ---------- рисунки ----------

const selected = computed(() => ctrl.value?.draw.selectedId.value ?? null)
const paneWidth = ref(0)
const paneHeight = ref(0)
// размер окна нужен панели рисунка, чтобы не вылезать за край; следим за ним постоянно
let sizeObs: ResizeObserver | null = null
function measurePane() {
  paneWidth.value = host.value?.clientWidth ?? 0
  paneHeight.value = host.value?.clientHeight ?? 0
}

function onKey(e: KeyboardEvent) {
  if (!selected.value) return
  const el = e.target as HTMLElement
  if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') return
  if (e.key === 'Delete' || e.key === 'Backspace') {
    e.preventDefault()
    ctrl.value?.draw.removeSelected()
  }
}

function activate() {
  app.active = props.index
  // рисунок, выбранный в другом окне, теряет фокус: выбранным может быть только один
  if (selection.value && selection.value.pane !== props.index) selection.value = null
  measurePane()
}

// ---------- линии оповещений: их можно тянуть мышью или пальцем ----------

const paneAlerts = computed(() => shownAlerts.value.filter((a) => a.active && symbolKey(a.ref) === key.value))
const overAlert = ref(false)
let alertDrag: PriceAlert | null = null
let alertMoved = false
let alertDownY = 0

/**
 * Кнопка «удалить» у линии оповещения: мышью — при наведении на линию, пальцем — после касания линии.
 * y — вертикаль линии в окне графика.
 */
const alertTip = reactive({ id: '', y: 0 })
let tipTimer = 0
function showTip(a: PriceAlert, ms = 0) {
  const y = ctrl.value?.yOf(a.price)
  if (y == null) return
  clearTimeout(tipTimer)
  tipTimer = 0
  alertTip.id = a.id
  alertTip.y = y
  // после касания кнопка висит несколько секунд: курсора, который с неё уйдёт, у пальца нет
  if (ms) tipTimer = window.setTimeout(hideTip, ms)
}
function hideTip() {
  clearTimeout(tipTimer)
  tipTimer = 0
  alertTip.id = ''
}
const tipAlert = computed(() => (alertTip.id ? paneAlerts.value.find((a) => a.id === alertTip.id) : undefined))
function deleteAlert(a: PriceAlert) {
  removeAlert(a.id)
  hideTip()
  toast(t('Оповещение удалено: {symbol} {price}', { symbol: pane.symbol.symbol, price: fmtPrice(a.price, precision.value) }))
}

function alertAt(e: PointerEvent): PriceAlert | null {
  const c = ctrl.value
  const el = host.value
  if (!c || !el || !paneAlerts.value.length) return null
  const r = el.getBoundingClientRect()
  const x = e.clientX - r.left
  const y = e.clientY - r.top
  const size = c.chart.paneSize(0)
  if (x < 0 || x > size.width || y < 0 || y > size.height) return null
  const tol = e.pointerType === 'mouse' ? 5 : 12
  for (const a of paneAlerts.value) {
    const ay = c.yOf(a.price)
    if (ay != null && Math.abs(ay - y) <= tol) return a
  }
  return null
}
function onAlertDown(e: PointerEvent) {
  // рисунок под курсором важнее: его выбирает и двигает слой рисунков
  if (app.tool !== 'cursor' || e.button > 0 || host.value?.classList.contains('over-drawing')) return
  const a = alertAt(e)
  if (!a) return
  // график не должен начать прокручиваться, а слой рисунков — снимать выделение
  e.stopImmediatePropagation()
  e.preventDefault()
  alertDrag = a
  alertMoved = false
  alertDownY = e.clientY
  hideTip()
  window.addEventListener('pointermove', onAlertMove)
  window.addEventListener('pointerup', onAlertUp)
  window.addEventListener('pointercancel', onAlertUp)
}
function onAlertMove(e: PointerEvent) {
  const c = ctrl.value
  if (!alertDrag || !c || !host.value) return
  // дрожание пальца при касании — ещё не перенос
  if (!alertMoved && Math.abs(e.clientY - alertDownY) < 4) return
  alertMoved = true
  const price = c.priceAt(e.clientY - host.value.getBoundingClientRect().top)
  if (price == null || !(price > 0)) return
  moveAlert(alertDrag, +price.toFixed(precision.value), lastPrice(price))
}
function onAlertUp(e?: Event) {
  const a = alertDrag
  if (a && alertMoved) toast(t('Оповещение перенесено: {symbol} {price}', { symbol: pane.symbol.symbol, price: fmtPrice(a.price, precision.value) }))
  // коснулись линии, не сдвинув, — показываем кнопку «удалить» (мышью она видна уже при наведении)
  else if (a) showTip(a, (e as PointerEvent | undefined)?.pointerType === 'mouse' ? 0 : 4000)
  alertDrag = null
  window.removeEventListener('pointermove', onAlertMove)
  window.removeEventListener('pointerup', onAlertUp)
  window.removeEventListener('pointercancel', onAlertUp)
}
function onAlertHover(e: PointerEvent) {
  if (e.pointerType !== 'mouse' || alertDrag) return
  const a = app.tool === 'cursor' && !host.value?.classList.contains('over-drawing') ? alertAt(e) : null
  overAlert.value = !!a
  if (a) showTip(a)
  else if (alertTip.id && !tipTimer) hideTip()
}
/** Указатель ушёл с графика — кнопку прячем, если только он не ушёл на неё саму */
function onHostLeave(e: PointerEvent) {
  overAlert.value = false
  if (!(e.relatedTarget as HTMLElement | null)?.closest?.('.alert-tip') && e.pointerType === 'mouse') hideTip()
}

// ---------- контекстное меню ----------

function onContext(e: MouseEvent) {
  const c = ctrl.value
  if (!c || app.tool !== 'cursor') return
  const r = host.value!.getBoundingClientRect()
  const price = c.priceAt(e.clientY - r.top)
  if (price == null || !(price > 0)) return
  menu.price = price
  // щёлкнули по линии оповещения — в меню будет «удалить оповещение»
  const y = e.clientY - r.top
  const near = paneAlerts.value.find((a) => {
    const ay = c.yOf(a.price)
    return ay != null && Math.abs(ay - y) <= 8
  })
  menu.alertId = near?.id ?? ''
  menu.x = Math.min(e.clientX - r.left, r.width - 250)
  menu.y = Math.min(e.clientY - r.top, r.height - 205)
  menu.open = true
}
function closeMenu(e: Event) {
  if (menu.open && !(e.target as HTMLElement).closest?.('.ctx-menu')) menu.open = false
}
function menuAlert() {
  addAlert(pane.symbol, +menu.price.toFixed(precision.value), lastPrice(menu.price))
  toast(t('Оповещение: {symbol} {price}', { symbol: pane.symbol.symbol, price: fmtPrice(menu.price, precision.value) }))
  menu.open = false
}
/** Окно настроек: условие, «каждый раз», срок, сообщение — для нового оповещения или того, что под курсором */
function menuAlertSettings() {
  app.alertEdit = { id: menuAlertItem.value?.id, ref: { ...pane.symbol }, price: +menu.price.toFixed(precision.value) }
  menu.open = false
}
const menuAlertItem = computed(() => (menu.alertId ? paneAlerts.value.find((a) => a.id === menu.alertId) : undefined))
function menuDeleteAlert() {
  if (menuAlertItem.value) deleteAlert(menuAlertItem.value)
  menu.open = false
}
function menuLine() {
  ctrl.value?.draw.addHLine(+menu.price.toFixed(precision.value))
  menu.open = false
}
function menuReset() {
  ctrl.value?.resetView()
  menu.open = false
}
function menuClear() {
  clearDrawings(key.value)
  menu.open = false
}

const SCALES: { id: ScaleMode; label: string; title: string }[] = [
  { id: 'log', label: 'лог', title: 'Логарифмическая шкала (Alt+L)' },
  { id: 'percent', label: '%', title: 'Процентная шкала (Alt+P)' },
]
function toggleScale(id: ScaleMode) {
  pane.scale = pane.scale === id ? 'normal' : id
}
// окно становится активным ещё при нажатии (activate), поэтому дата по умолчанию — из него
function openGoTo() {
  app.gotoOpen = true
}
</script>

<template>
  <section class="pane" :class="{ active: isActive && paneCount > 1 && !app.maximized && (!isPhone || app.phoneStack) }" @pointerdown.capture="activate">
    <div
      ref="host"
      class="chart-host"
      :class="{ drawing: app.tool !== 'cursor', 'over-alert': overAlert }"
      @pointerdown.capture="onAlertDown"
      @pointermove="onAlertHover"
      @pointerleave="onHostLeave"
      @wheel.passive="hideTip"
      @contextmenu.prevent="onContext"
    >
      <div v-show="app.tool !== 'cursor'" ref="overlay" class="draw-overlay" />
    </div>

    <ChartLegend
      v-if="ctrl"
      :pane="pane"
      :index="index"
      :legend="ctrl.legend.value"
      :precision="precision"
      :last-time="ctrl.ui.lastTime"
      :tiny="isPhone && app.phoneStack && paneCount > 1"
      :pane-tops="ctrl.ui.paneTops"
      :ind-pane="ctrl.ui.indPane"
      :compact="isPhone || (paneCount > 1 && !app.maximized)"
    />

    <AtrTable v-if="ctrl && showAtr" class="pane-atr" :symbol="pane.symbol" :precision="precision" />
    <div v-if="ctrl" class="pane-tools">
      <button class="chip" :title="t('Сбросить масштаб (Alt+R)')" @click="ctrl.resetView()">{{ t('авто') }}</button>
      <button v-for="s in SCALES" :key="s.id" class="chip" :class="{ on: pane.scale === s.id }" :title="t(s.title)" @click="toggleScale(s.id)">
        {{ t(s.label) }}
      </button>
      <button class="chip" :title="t('Перейти к дате (Alt+G)')" :aria-label="t('Перейти к дате (Alt+G)')" @click="openGoTo"><Icon name="calendar" :size="13" /></button>
      <button v-if="atrCapable" class="chip" :class="{ on: app.atrTable }" :title="t('Таблица ATR: стоп, тейк, люфт, границы дня')" @click="app.atrTable = !app.atrTable">ATR</button>
      <button v-if="isPhone && !app.zen" class="chip" :title="t('Только график: убрать панели, на весь экран')" @click="setZen(true)"><Icon name="maximize" :size="13" /></button>
      <!-- телефон набок или «только график»: полосы с монетами под графиком нет — листаем отсюда -->
      <template v-if="isPhone && (phoneWide || app.zen) && isActive && stepInfo.count > 1">
        <button class="chip step" :title="t('Предыдущая монета списка: {symbol}', { symbol: stepInfo.prev?.symbol ?? '' })" @click="stepSymbol(-1)"><Icon name="prev" :size="15" /></button>
        <button class="chip step" :title="t('Следующая монета списка: {symbol}', { symbol: stepInfo.next?.symbol ?? '' })" @click="stepSymbol(1)"><Icon name="next" :size="15" /></button>
      </template>
      <button
        v-if="paneCount > 1 && !isPhone"
        class="chip"
        :class="{ on: app.maximized }"
        :title="app.maximized ? t('Вернуть раскладку (Alt+Enter)') : t('Развернуть график (Alt+Enter)')"
        @click="app.maximized = !app.maximized"
      >
        <Icon name="expand" :size="12" />
      </button>
    </div>

    <Dropdown v-if="ctrl && ctrl.ui.corner.w && ctrl.ui.corner.h" align="right" class="tz-corner" :style="{ width: ctrl.ui.corner.w + 'px', height: ctrl.ui.corner.h + 'px' }">
      <template #trigger="{ toggle }">
        <button class="tz-btn" :title="tzTitle" @click="toggle">{{ tzLabel }}</button>
      </template>
      <template #default="{ close }">
        <div class="menu-title">{{ t('Часовой пояс') }}</div>
        <button v-for="z in TIMEZONES" :key="z.id" class="menu-item" :class="{ on: app.view.tz === z.id }" @click="(app.view.tz = z.id), close()">
          {{ tzMenuLabel(z) }}
        </button>
      </template>
    </Dropdown>

    <button v-if="ctrl?.ui.scrolledBack" class="rt-btn" :title="t('К текущей цене')" @click="ctrl.goRealtime()">
      <Icon name="skip" :size="16" />
    </button>

    <DrawingBar v-if="ctrl && selected" :layer="ctrl.draw" :host="host" :pane-w="paneWidth" :pane-h="paneHeight" :precision="precision" />

    <button
      v-if="tipAlert && ctrl"
      class="alert-tip"
      :style="{ top: alertTip.y + 'px', right: ctrl.ui.corner.w + 58 + 'px' }"
      :title="t('Удалить оповещение')"
      :aria-label="t('Удалить оповещение')"
      @pointerleave="($event.pointerType === 'mouse' && !overAlert) ? hideTip() : null"
      @click="deleteAlert(tipAlert)"
    >
      <Icon name="x" :size="13" />
    </button>

    <div v-if="menu.open" class="menu ctx-menu" :style="{ left: Math.max(4, menu.x) + 'px', top: Math.max(4, menu.y) + 'px' }">
      <button v-if="menuAlertItem" class="menu-item" @click="menuDeleteAlert">
        <Icon name="trash" :size="16" />{{ t('Удалить оповещение на {price}', { price: fmtPrice(menuAlertItem.price, precision) }) }}
      </button>
      <button class="menu-item" @click="menuAlert"><Icon name="bell" :size="16" />{{ t('Оповещение на {price}', { price: fmtPrice(menu.price, precision) }) }}</button>
      <button class="menu-item" @click="menuAlertSettings">
        <Icon name="gear" :size="16" />{{ menuAlertItem ? t('Настроить оповещение на {price}…', { price: fmtPrice(menuAlertItem.price, precision) }) : t('Оповещение с настройками…') }}
      </button>
      <button class="menu-item" @click="menuLine"><Icon name="hline" :size="16" />{{ t('Линия на {price}', { price: fmtPrice(menu.price, precision) }) }}</button>
      <div class="menu-sep" />
      <button class="menu-item" @click="menuReset"><Icon name="maximize" :size="16" />{{ t('Сбросить масштаб') }}</button>
      <button class="menu-item" @click="menuClear"><Icon name="trash" :size="16" />{{ t('Удалить все рисунки') }}</button>
    </div>

    <div v-if="ctrl && (ctrl.ui.loading || ctrl.ui.error)" class="pane-state">
      <div v-if="ctrl.ui.loading" class="spinner" />
      <template v-else>
        <p>{{ ctrl.ui.error }}</p>
        <button class="btn primary" @click="ctrl.load()">{{ t('Повторить') }}</button>
      </template>
    </div>
  </section>
</template>

<style scoped>
.pane {
  position: relative;
  min-width: 0;
  min-height: 0;
  background: var(--bg);
  overflow: hidden;
}
.pane.active::after {
  content: '';
  position: absolute;
  inset: 0;
  border: 1px solid var(--sel-border);
  pointer-events: none;
  z-index: 6;
}
.chart-host {
  position: absolute;
  inset: 0;
  touch-action: none;
}
.chart-host.over-drawing :deep(canvas) {
  cursor: pointer !important;
}
.alert-tip {
  position: absolute;
  z-index: 3;
  width: 20px;
  height: 20px;
  margin-top: -10px;
  display: grid;
  place-items: center;
  border-radius: 4px;
  color: #fff;
  background: var(--alert-line, #f5a623);
  box-shadow: 0 1px 4px rgba(0, 0, 0, 0.25);
}
.alert-tip:hover {
  filter: brightness(1.1);
}
@media (pointer: coarse) {
  .alert-tip {
    width: 30px;
    height: 30px;
    margin-top: -15px;
  }
}
.chart-host.over-alert :deep(canvas) {
  cursor: ns-resize !important;
}
.chart-host[data-cursor='move'] :deep(canvas) {
  cursor: move !important;
}
.chart-host[data-cursor='ns-resize'] :deep(canvas) {
  cursor: ns-resize !important;
}
.chart-host[data-cursor='ew-resize'] :deep(canvas) {
  cursor: ew-resize !important;
}
.chart-host[data-cursor='grab'] :deep(canvas) {
  cursor: grab !important;
}
.draw-overlay {
  position: absolute;
  left: 0;
  top: 0;
  z-index: 5;
  cursor: crosshair;
  touch-action: none;
}
.pane-tools {
  position: absolute;
  /* левее — обязательный знак библиотеки графиков */
  left: 52px;
  bottom: 34px;
  z-index: 4;
  display: flex;
  gap: 4px;
  opacity: 0.75;
}
.pane-atr {
  position: absolute;
  left: 8px;
  bottom: 62px;
  z-index: 4;
  opacity: 0.92;
}
.pane-tools:hover {
  opacity: 1;
}
.chip {
  display: inline-flex;
  align-items: center;
  height: 22px;
  padding: 0 7px;
  border-radius: 4px;
  border: 1px solid var(--border);
  background: var(--panel);
  color: var(--muted);
  font-size: 11px;
}
.chip:hover {
  color: var(--text);
}
.chip.on {
  color: var(--sel);
  border-color: var(--sel-border);
}
.rt-btn {
  position: absolute;
  right: 72px;
  bottom: 36px;
  z-index: 4;
  width: 30px;
  height: 30px;
  display: grid;
  place-items: center;
  border-radius: 50%;
  border: 1px solid var(--border);
  background: var(--panel);
  color: var(--text);
  box-shadow: var(--shadow);
}
.rt-btn:hover {
  background: var(--hover);
}
.pane .tz-corner {
  position: absolute;
  right: 0;
  bottom: 0;
  z-index: 3;
}
.tz-btn {
  width: 100%;
  height: 100%;
  display: grid;
  place-items: center;
  border: 0;
  border-top: 1px solid var(--border);
  background: var(--bg);
  color: var(--muted);
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  cursor: pointer;
}
.menu-title {
  padding: 6px 10px 4px;
  font-size: 11px;
  color: var(--muted);
  text-transform: uppercase;
  letter-spacing: 0.04em;
}
.tz-btn:hover {
  color: var(--text);
  background: var(--hover);
}
.ctx-menu {
  position: absolute;
  z-index: 8;
}
.pane-state {
  position: absolute;
  inset: 0;
  z-index: 3;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 16px;
  text-align: center;
  color: var(--muted);
  pointer-events: none;
}
.pane-state .btn {
  pointer-events: auto;
}
.pane-state p {
  margin: 0;
  max-width: 320px;
}
@media (max-width: 719px), (pointer: coarse) {
  .chip {
    height: 26px;
    padding: 0 9px;
  }
  .chip.step {
    padding: 0 12px;
  }
}
</style>
