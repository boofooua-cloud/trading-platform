<script setup lang="ts">
import Icon from './components/Icon.vue'
import { computed, ref, defineAsyncComponent, onBeforeUnmount, onMounted, watch } from 'vue'
import TopBar from './components/TopBar.vue'
import DrawToolbar from './components/DrawToolbar.vue'
import ChartGrid from './components/ChartGrid.vue'
import SidePanel from './components/SidePanel.vue'
import BottomNav from './components/BottomNav.vue'
import PhoneRail from './components/PhoneRail.vue'
import SymbolStrip from './components/SymbolStrip.vue'
import PullRefresh from './components/PullRefresh.vue'
import Toasts from './components/Toasts.vue'
import { app, activeIndex, activePane, isPhone, phoneWide, modalOpen, paneCount, theme, cyclePane, openSearch, setZen, showPanel, togglePanel, toast, type Tool } from './stores/app'
import { addWatch, activeList, localizeDefaultLists } from './stores/watchlist'
import { localizeDefaultChecklist } from './stores/checklist'
import { clipboard, redo, selection, undo } from './stores/drawings'
import { stepSymbol } from './stores/screener'
import { addTestsFromText, journalActive, openJournalLink } from './stores/journalDay'
import { sim, stepBars, togglePlay } from './stores/sim'
import { scheduleDonatePulse } from './lib/donate'
import { i18n, t } from './lib/i18n'
import { chartAt } from './chart/registry'
import { applyPastedText, applySetup, setupTextFromUrl } from './chart/setup'
import { applyShare } from './chart/share'
import { decodeShare } from './lib/share'
import { applyScene, applyTradeView } from './chart/scene'
import { decodeTrade } from './lib/scene'
import { loadTest } from './lib/testJournal'
import { embedded } from './lib/embed'
// синхронизация устройств запускается сама, если была включена
import './stores/cloud'
import { copyAll, snapshotAll } from './chart/snapshot'
import { refreshAll } from './chart/refresh'
import { parseSetup } from './lib/setup'
import { comboOf } from './lib/tips'
import { learn, learnCombo, startTips, tips } from './stores/tips'

// Диалоги нужны не сразу — грузим их код по первому открытию
const SymbolSearch = defineAsyncComponent(() => import('./components/SymbolSearch.vue'))
const IndicatorsDialog = defineAsyncComponent(() => import('./components/IndicatorsDialog.vue'))
const IndicatorSettings = defineAsyncComponent(() => import('./components/IndicatorSettings.vue'))
const IntervalDialog = defineAsyncComponent(() => import('./components/IntervalDialog.vue'))
const GoToDialog = defineAsyncComponent(() => import('./components/GoToDialog.vue'))
const HotkeysDialog = defineAsyncComponent(() => import('./components/HotkeysDialog.vue'))
const TextDialog = defineAsyncComponent(() => import('./components/TextDialog.vue'))
const TradeTextDialog = defineAsyncComponent(() => import('./components/TradeTextDialog.vue'))
const AlertDialog = defineAsyncComponent(() => import('./components/AlertDialog.vue'))
const TestSaveDialog = defineAsyncComponent(() => import('./components/TestSaveDialog.vue'))
const ColorsDialog = defineAsyncComponent(() => import('./components/ColorsDialog.vue'))
const ViewDialog = defineAsyncComponent(() => import('./components/ViewDialog.vue'))
const Dashboard = defineAsyncComponent(() => import('./components/Dashboard.vue'))
const TutorialDialog = defineAsyncComponent(() => import('./components/TutorialDialog.vue'))
const DonateDialog = defineAsyncComponent(() => import('./components/DonateDialog.vue'))
const OnboardingDialog = defineAsyncComponent(() => import('./components/OnboardingDialog.vue'))
const TipCard = defineAsyncComponent(() => import('./components/TipCard.vue'))

// сменили язык — стандартные списки и чеклист, которые пользователь не менял, переходят на новый язык
watch(
  () => i18n.lang,
  () => {
    localizeDefaultLists()
    localizeDefaultChecklist()
  },
)
const SyncDialog = defineAsyncComponent(() => import('./components/SyncDialog.vue'))
const ShareDialog = defineAsyncComponent(() => import('./components/ShareDialog.vue'))
const ListShareDialog = defineAsyncComponent(() => import('./components/ListShareDialog.vue'))
const ScreenerFilterDialog = defineAsyncComponent(() => import('./components/ScreenerFilterDialog.vue'))
const TransferDialog = defineAsyncComponent(() => import('./components/TransferDialog.vue'))

watch(
  theme,
  (t) => {
    document.documentElement.dataset.theme = t
    document.querySelector('meta[name=theme-color]')?.setAttribute('content', t === 'dark' ? '#161a23' : '#f6f7f9')
  },
  { immediate: true },
)

// Свои цвета перекрывают переменные темы; сброшенный цвет возвращается к стандартному.
// Цвета свечей сюда не входят: рост и падение в цифрах интерфейса — всегда стандартные зелёный и красный
const CSS_VARS = { bg: '--bg', accent: '--accent' } as const
watch(
  [theme, () => app.colors],
  () => {
    const custom = app.colors[theme.value]
    const style = document.documentElement.style
    for (const [key, name] of Object.entries(CSS_VARS)) {
      const v = custom[key as keyof typeof CSS_VARS]
      if (v) style.setProperty(name, v)
      else style.removeProperty(name)
    }
  },
  { immediate: true, deep: true },
)

// Крупная легенда и таблица ATR — для тех, кому мелко: масштаб относительно обычных 12px
watch(
  () => app.view.legendFont,
  (px) => document.documentElement.style.setProperty('--legend-zoom', String(px / 12)),
  { immediate: true },
)

// ---------- что видно на телефоне ----------

/** На телефоне на экране сейчас график, а не раздел поверх него */
const onChart = computed(() => !isPhone.value || app.mobileTab === 'chart')
// Верхняя панель управляет графиком: в разделах телефона (отбор, список…) она не нужна.
// Телефон набок: её заменяет боковая колонка — высота целиком достаётся графику.
const topBar = computed(() => !app.zen && !phoneWide.value && onChart.value)

// ---------- горячие клавиши ----------

const ALT_TOOLS: Record<string, Tool> = { KeyT: 'trend', KeyH: 'hline', KeyJ: 'hray', KeyV: 'vline', KeyC: 'cross', KeyF: 'fib', KeyB: 'brush' }

function addToWatchlist() {
  const s = activePane.value.symbol
  const vars = { s: s.symbol, list: activeList.value.name }
  toast(addWatch(s) ? t('{s} добавлен в список «{list}»', vars) : t('{s} уже есть в списке «{list}»', vars))
}

function fullscreen() {
  if (document.fullscreenElement) document.exitFullscreen()
  else document.documentElement.requestFullscreen?.().catch(() => {})
}

// ---------- ширина боковой панели ----------

const panelDrag = ref(false)
function startPanelResize(e: PointerEvent) {
  if (e.button > 0) return
  e.preventDefault()
  panelDrag.value = true
  const move = (ev: PointerEvent) => {
    // панель прижата к правому краю: её ширина — расстояние от курсора до края окна
    const max = Math.max(260, window.innerWidth - 420)
    app.panelWidth = Math.round(Math.min(max, Math.max(240, window.innerWidth - ev.clientX)))
  }
  const stop = () => {
    panelDrag.value = false
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', stop)
    window.removeEventListener('pointercancel', stop)
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', stop)
  window.addEventListener('pointercancel', stop)
}

/** Сочетания с Alt. Возвращает true, если клавиша обработана */
function onAlt(e: KeyboardEvent): boolean {
  const pane = activePane.value
  const chart = chartAt(activeIndex.value)
  if (e.shiftKey) {
    if (e.code === 'KeyR') app.tool = 'rect'
    else if (e.code === 'KeyM') {
      app.crossMagnet = !app.crossMagnet
      toast(app.crossMagnet ? t('Перекрестие с магнитом: притягивается к ценам свечи') : t('Перекрестие без магнита'))
    }
    else if (e.code === 'KeyS') snapshotAll()
    else if (e.code === 'KeyC') copyAll()
    else return false
    return true
  }
  if (ALT_TOOLS[e.code]) app.tool = ALT_TOOLS[e.code]
  // линейка: повторное нажатие убирает её
  else if (e.code === 'KeyM') {
    if (app.tool === 'measure') app.tool = 'cursor'
    else if (!chart?.draw.clearMeasure()) app.tool = 'measure'
  }
  // журнал по дням; в симуляторе — пуск и пауза
  else if (e.code === 'KeyX') {
    if (sim.on) togglePlay()
    else showPanel('journal')
  } else if (e.code === 'KeyN') {
    if (!sim.on) return false
    stepBars(1)
  }
  else if (e.code === 'KeyW') addToWatchlist()
  else if (e.code === 'KeyK') togglePanel('checklist')
  else if (e.code === 'KeyD') app.dashboardOpen = true
  else if (e.code === 'KeyA') {
    showPanel('alerts')
    app.alertFocus++
  } else if (e.code === 'KeyR') chart?.resetView()
  else if (e.code === 'KeyL') pane.scale = pane.scale === 'log' ? 'normal' : 'log'
  else if (e.code === 'KeyP') pane.scale = pane.scale === 'percent' ? 'normal' : 'percent'
  else if (e.code === 'KeyI') pane.invert = !pane.invert
  else if (e.code === 'KeyG') app.gotoOpen = true
  else if (e.code === 'KeyS') chart?.screenshot()
  else if (e.code === 'Enter' || e.code === 'NumpadEnter') {
    if (paneCount.value > 1) app.maximized = !app.maximized
  } else return false
  return true
}

/** Сочетания с Ctrl (на Mac — Cmd) */
function onCtrl(e: KeyboardEvent): boolean {
  const chart = chartAt(activeIndex.value)
  if (e.altKey) {
    if (e.code === 'KeyH') app.drawingsHidden = !app.drawingsHidden
    else return false
    return true
  }
  // Ctrl+C и Ctrl+V здесь не перехватываются: их обрабатывают события copy и paste (см. ниже)
  if (e.code === 'KeyZ') {
    if (e.shiftKey) redo()
    else undo()
  } else if (e.code === 'KeyY') redo()
  else if (e.code === 'KeyK') openSearch()
  else if (e.code === 'ArrowLeft') chart?.scrollBars(-20)
  else if (e.code === 'ArrowRight') chart?.scrollBars(20)
  else if (e.code === 'ArrowUp') chart?.zoomBy(1.2)
  else if (e.code === 'ArrowDown') chart?.zoomBy(1 / 1.2)
  else return false
  return true
}

/** Стрелки при выбранном рисунке двигают его: по свечам и по шагам цены (с Shift — в 10 раз быстрее) */
function nudgeSelected(e: KeyboardEvent): boolean {
  const sel = selection.value
  const layer = sel ? chartAt(sel.pane)?.draw : undefined
  if (!layer) return false
  const k = e.shiftKey ? 10 : 1
  if (e.code === 'ArrowLeft') return layer.nudge(-k, 0)
  if (e.code === 'ArrowRight') return layer.nudge(k, 0)
  if (e.code === 'ArrowUp') return layer.nudge(0, k)
  if (e.code === 'ArrowDown') return layer.nudge(0, -k)
  return false
}

function onPlain(e: KeyboardEvent): boolean {
  const chart = chartAt(activeIndex.value)
  // последним щёлкали по списку монет — стрелки листают его, даже если на графике выбран рисунок
  const inList = !!(e.target as HTMLElement | null)?.closest?.('aside.side')
  if ((e.code === 'ArrowUp' || e.code === 'ArrowDown') && inList) {
    stepSymbol(e.code === 'ArrowUp' ? -1 : 1)
    return true
  }
  if (nudgeSelected(e)) {
    learn('nudge')
    return true
  }
  switch (e.code) {
    case 'Escape':
      if (app.tool !== 'cursor') app.tool = 'cursor'
      else if (chart?.draw.clearMeasure()) return true
      else if (app.maximized) app.maximized = false
      else return false
      return true
    case 'ArrowLeft':
      chart?.scrollBars(-1)
      return true
    case 'ArrowRight':
      chart?.scrollBars(1)
      return true
    // стрелки вверх и вниз листают монеты открытого списка или отбора; масштаб — клавишами «+» и «−»
    case 'ArrowUp':
      stepSymbol(-1)
      return true
    case 'ArrowDown':
      stepSymbol(1)
      return true
    case 'Equal':
    case 'NumpadAdd':
      chart?.zoomBy(1.2)
      return true
    case 'Minus':
    case 'NumpadSubtract':
      chart?.zoomBy(1 / 1.2)
      return true
    case 'End':
      chart?.goRealtime()
      return true
    case 'Space':
      stepSymbol(e.shiftKey ? -1 : 1)
      return true
    case 'Tab':
      if (paneCount.value < 2) return false
      cyclePane(e.shiftKey ? -1 : 1)
      return true
    case 'Slash':
      if (e.shiftKey) app.hotkeysOpen = true
      else app.indicatorsOpen = true
      return true
    case 'KeyF':
      if (!e.shiftKey) return false
      fullscreen()
      return true
  }
  return false
}

const isTyping = (target: EventTarget | null) => {
  const t = target as HTMLElement | null
  return !!t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)
}

// ---------- копирование и вставка ----------

/** Ctrl+C: рисунок запоминается, а в системный буфер уходит текст (у позиции — её цены в формате сделки) */
function onCopy(e: ClipboardEvent) {
  if (isTyping(e.target) || modalOpen.value) return
  const sel = selection.value
  const layer = sel ? chartAt(sel.pane)?.draw : undefined
  if (!layer?.copySelected()) return
  e.clipboardData?.setData('text/plain', clipboard.text)
  e.preventDefault()
}

/**
 * Ctrl+V: свой скопированный рисунок вставляется копией; текст сделки (ТВХ / SL / TP)
 * раскладывается по выбранной позиции, а если позиция не выбрана — создаёт новую.
 */
function onPaste(e: ClipboardEvent) {
  if (isTyping(e.target) || modalOpen.value) return
  const text = e.clipboardData?.getData('text/plain') ?? ''
  if (clipboard.item && text === clipboard.text) {
    if (chartAt(activeIndex.value)?.draw.paste()) e.preventDefault()
    return
  }
  // открыт журнал по дням — строки «дата монета направление уровень» становятся записями журнала тестов
  if (journalActive.value && addTestsFromText(text)) {
    learn('tests-paste')
    e.preventDefault()
    return
  }
  // сделка (ТВХ / SL / TP), строка сетапа или несколько строк сетапов
  if (applyPastedText(text)) e.preventDefault()
  else if (text.trim()) {
    // молчать нельзя: иначе непонятно, почему вставка «не сработала»
    const one = text.trim().replace(/\s+/g, ' ')
    toast(t('Не понял вставленный текст: «{text}». Нужна монета (#TAOUSDT), можно с датой, направлением и уровнем', { text: one.length > 60 ? one.slice(0, 60) + '…' : one }), 'error', 7000)
  }
}

/**
 * Буква или цифра по физической клавише — независимо от раскладки: в русской раскладке
 * клавиша «И» всё равно даёт «B», и поиск монеты открывается как обычно.
 */
function typedChar(e: KeyboardEvent): string {
  const m = /^(?:Key([A-Z])|(?:Digit|Numpad)(\d))$/.exec(e.code)
  return m ? (m[1] ?? m[2]) : ''
}

function onKey(e: KeyboardEvent) {
  const typing = isTyping(e.target)
  const plain = !e.ctrlKey && !e.metaKey && !e.altKey
  const ch = plain ? typedChar(e) : ''
  // окно поиска или интервала ещё открывается, а пользователь уже печатает — не теряем символы
  if (!typing && ch) {
    if (app.search) {
      app.search.query += ch
      return
    }
    if (app.intervalInput) {
      // регистр важен: m — минуты, M — месяц
      app.intervalInput.text += e.shiftKey ? ch : ch.toLowerCase()
      return
    }
  }
  if (typing || modalOpen.value) return

  let handled: boolean
  if (e.ctrlKey || e.metaKey) handled = onCtrl(e)
  else if (e.altKey) handled = onAlt(e)
  else handled = onPlain(e)
  // приёмом уже пользуются — подсказку дня о нём показывать незачем
  if (handled) learnCombo(comboOf(e))

  if (!handled && ch && !e.shiftKey) {
    // буква открывает поиск инструмента, цифра — выбор интервала (а если это начало тикера — тоже поиск)
    if (/[A-Z]/.test(ch)) openSearch(ch)
    else app.intervalInput = { text: ch }
    learn(/[A-Z]/.test(ch) ? 'search' : 'interval')
    handled = true
  }
  if (handled) e.preventDefault()
  // во встроенном окне Esc, которому здесь нечего закрывать, закрывает само окно в журнале
  else if (embedded && e.code === 'Escape') window.parent?.postMessage({ tvx: 'close' }, location.origin)
}

/** Адрес возвращается к обычному: при обновлении страницы присланное не применяется заново. Во встроенном окне — остаётся */
function cleanUrl() {
  if (!embedded) history.replaceState(null, '', new URL('./', location.href).pathname)
}

/** Сетап в адресе страницы: ссылка, которой поделились, или строка, дописанная к адресу руками */
function openFromUrl() {
  // ссылка на окно доната (её ставят в README и на странице репозитория)
  if (location.hash === '#donate') {
    app.donateOpen = true
    history.replaceState(null, '', new URL('./', location.href).pathname)
    return
  }
  // ссылка переноса данных с другого устройства
  if (location.hash.startsWith('#import=')) {
    app.transfer = { code: location.hash.slice(8) }
    return
  }
  // ссылка подключения к синхронизации устройств
  if (location.hash.startsWith('#sync=')) {
    app.syncCode = location.hash.slice(6)
    app.syncOpen = true
    history.replaceState(null, '', new URL('./', location.href).pathname)
    return
  }
  // ссылка «Поделиться» с несколькими уровнями или позициями
  if (location.hash.startsWith('#share=')) {
    const pack = decodeShare(location.hash.slice(7))
    if (pack) applyShare(pack)
    else toast(t('Ссылка повреждена: не удалось прочитать, чем поделились'), 'error')
    history.replaceState(null, '', new URL('./', location.href).pathname)
    return
  }
  // ссылка из журнала сделок на запись или сделку: открываем её день и рисуем её на графике
  const j = new URLSearchParams(location.search).get('j')
  if (j) {
    history.replaceState(null, '', new URL('./', location.href).pathname)
    void openJournalLink(j).then((ok) => {
      if (!ok) toast(t('Не нашёл эту запись журнала: возможно, её удалили'), 'error')
    })
    return
  }
  // запись журнала тестов: графики встают так же, как при сохранении
  if (location.hash.startsWith('#test=')) {
    const id = location.hash.slice(6)
    loadTest(id).then((entry) => {
      if (entry && applyScene(entry.scene)) {
        app.testEntry = { id: entry.id, title: entry.title }
        if (!embedded) toast(t('Запись журнала тестов «{title}» открыта: графики и рисунки — как при сохранении', { title: entry.title }), 'info', 6000)
      } else toast(t('Запись журнала тестов не найдена: возможно, её удалили'), 'error')
    })
    cleanUrl()
    return
  }
  // сделка из журнала: вход, выход, стоп и тейк на графике
  if (location.hash.startsWith('#trade=')) {
    const trade = decodeTrade(location.hash.slice(7))
    if (trade) applyTradeView(trade)
    else toast(t('Ссылка повреждена: не удалось прочитать сделку'), 'error')
    cleanUrl()
    return
  }
  const text = setupTextFromUrl()
  if (!text) return
  const setup = parseSetup(text)
  if (setup) applySetup(setup)
  // адрес возвращаем к обычному: при обновлении страницы сетап не должен применяться заново
  history.replaceState(null, '', new URL('./', location.href).pathname)
}

onMounted(() => {
  // встроенное в журнал окно только показывает график: без подсказок и напоминаний
  if (!embedded) {
    scheduleDonatePulse()
    startTips()
  }
  openFromUrl()
  // ссылку могли открыть в уже работающем приложении — тогда меняется только часть адреса после решётки
  window.addEventListener('hashchange', openFromUrl)
  window.addEventListener('keydown', onKey)
  document.addEventListener('copy', onCopy)
  document.addEventListener('paste', onPaste)
})
onBeforeUnmount(() => {
  window.removeEventListener('hashchange', openFromUrl)
  window.removeEventListener('keydown', onKey)
  document.removeEventListener('copy', onCopy)
  document.removeEventListener('paste', onPaste)
})
</script>

<template>
  <div class="app" :class="{ phone: isPhone, wide: phoneWide }">
    <TopBar v-if="topBar" />
    <PhoneRail v-if="phoneWide && !app.zen" />
    <div class="body">
      <DrawToolbar v-if="!app.zen && (!isPhone || (app.drawBarOpen && onChart))" :horizontal="isPhone && !phoneWide" />
      <ChartGrid />
      <template v-if="!isPhone && app.panelOpen && !app.zen">
        <div class="side-split" :class="{ on: panelDrag }" :title="t('Потяните, чтобы изменить ширину панели. Двойной щелчок — стандартная ширина')" @pointerdown="startPanelResize" @dblclick="app.panelWidth = 0" />
        <SidePanel class="side-dock" :style="app.panelWidth ? { width: app.panelWidth + 'px' } : undefined" :tab="app.panel" tabs />
      </template>
      <div v-if="isPhone && app.mobileTab !== 'chart' && !app.zen" class="sheet" :class="{ top: !phoneWide }">
        <PullRefresh :refresh="refreshAll">
          <SidePanel :tab="app.mobileTab" :tabs="false" />
        </PullRefresh>
      </div>
      <button v-if="app.zen" class="zen-exit" :title="t('Вернуть панели')" @click="setZen(false)"><Icon name="minimize" :size="18" /></button>
    </div>
    <SymbolStrip v-if="isPhone && !phoneWide && !app.zen && onChart" />
    <BottomNav v-if="isPhone && !phoneWide && !app.zen" />

    <SymbolSearch v-if="app.search" />
    <IndicatorsDialog v-if="app.indicatorsOpen" />
    <IndicatorSettings v-if="app.indSettings" :key="app.indSettings.id" />
    <IntervalDialog v-if="app.intervalInput" />
    <GoToDialog v-if="app.gotoOpen" />
    <HotkeysDialog v-if="app.hotkeysOpen" />
    <TextDialog v-if="app.textEdit" :key="app.textEdit.id ?? 'new'" />
    <TradeTextDialog v-if="app.tradeTextOpen" />
    <AlertDialog v-if="app.alertEdit" :key="app.alertEdit.id ?? 'new'" />
    <TestSaveDialog v-if="app.testSaveOpen" />
    <ColorsDialog v-if="app.colorsOpen" />
    <ViewDialog v-if="app.viewOpen" />
    <TransferDialog v-if="app.transfer" />
    <ShareDialog v-if="app.shareOpen" />
    <ListShareDialog v-if="app.listShareOpen" />
    <SyncDialog v-if="app.syncOpen" />
    <TutorialDialog v-if="app.tutorialOpen" />
    <DonateDialog v-if="app.donateOpen" />
    <OnboardingDialog v-if="app.onboardingOpen" />
    <Dashboard v-if="app.dashboardOpen" />
    <ScreenerFilterDialog v-if="app.screenerFilterOpen" />
    <Transition name="tip">
      <TipCard v-if="tips.current" />
    </Transition>
    <Toasts />
  </div>
</template>

<style>
.app {
  display: flex;
  flex-direction: column;
  /* --app-h задаётся, только если браузер оставил странице устаревшие размеры (см. lib/viewport.ts) */
  height: var(--app-h, 100dvh);
  /* что бы ни вылезло за край, страница не шире экрана: на планшете иначе справа пустая полоса */
  overflow: hidden;
  padding-left: env(safe-area-inset-left);
  padding-right: env(safe-area-inset-right);
}
.body {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
}
/* телефон: панель рисования — полосой под графиком */
.app.phone:not(.wide) .body {
  flex-direction: column;
}
.app.phone:not(.wide) .drawbar {
  order: 2;
}
/* телефон набок: слева колонка с навигацией, остальное — графику */
.app.wide {
  flex-direction: row;
}
.app.wide .body {
  min-width: 0;
}
.zen-exit {
  position: absolute;
  top: calc(6px + env(safe-area-inset-top));
  right: 74px;
  z-index: 30;
  display: grid;
  place-items: center;
  width: 34px;
  height: 34px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: color-mix(in srgb, var(--panel) 82%, transparent);
  color: var(--text);
  backdrop-filter: blur(4px);
}
.side-dock {
  width: 340px;
  flex: none;
}
/* граница боковой панели: за неё панель растягивается */
.side-split {
  flex: none;
  width: 5px;
  margin: 0 -2px;
  z-index: 6;
  cursor: col-resize;
  background: linear-gradient(to right, transparent 2px, var(--border) 2px, var(--border) 3px, transparent 3px);
  touch-action: none;
}
.side-split:hover,
.side-split.on {
  background: var(--accent);
}
.sheet {
  position: absolute;
  inset: 0;
  z-index: 20;
  background: var(--panel);
}
/* верхней панели над разделом нет — отступ под вырез экрана держит сам раздел */
.sheet.top {
  padding-top: env(safe-area-inset-top);
}
@media (max-width: 899px) {
  .side-dock {
    width: 260px;
  }
}
</style>
