import { reactive, computed, ref, watch } from 'vue'
import { isTimeZone, LOCAL_TZ } from '../lib/timezone'
import type { ExchangeId, MarketId, SymbolRef } from '../types'
import { load, persist } from '../lib/storage'
import { embedded } from '../lib/embed'
import { indicatorDef, type IndicatorInstance } from '../lib/indicators'
import { DEFAULT_FAVORITE_TFS, getTf, isTf, TIMEFRAMES } from '../lib/timeframes'

export type ChartType = 'candles' | 'hollow' | 'bars' | 'heikin' | 'line' | 'area'
export type ScaleMode = 'normal' | 'log' | 'percent'
export type PanelId = 'screener' | 'watchlist' | 'checklist' | 'alerts' | 'journal'
export type MobileTab = 'chart' | PanelId
/** Разделы телефонной навигации */
export const MOBILE_TABS: { id: MobileTab; label: string; icon: string }[] = [
  { id: 'chart', label: 'График', icon: 'chart' },
  { id: 'screener', label: 'Отбор', icon: 'filter' },
  { id: 'watchlist', label: 'Список', icon: 'list' },
  { id: 'checklist', label: 'Чеклист', icon: 'checklist' },
  { id: 'alerts', label: 'Оповещения', icon: 'bell' },
]
export type Tool = 'cursor' | 'trend' | 'ray' | 'hline' | 'hray' | 'vline' | 'cross' | 'rect' | 'fib' | 'long' | 'short' | 'text' | 'measure' | 'brush'
export type Theme = 'dark' | 'light'
/** Магнит, как в TradingView: слабый притягивает только вблизи цены свечи, сильный — всегда к ближайшей */
export type MagnetMode = 'off' | 'weak' | 'strong'
export type ThemePref = 'system' | Theme

/** Цвета, которые можно задать самому — отдельно для тёмной и светлой темы */
export type ColorKey = 'up' | 'down' | 'bg' | 'grid' | 'text' | 'accent'
export type CustomColors = Partial<Record<ColorKey, string>>
const COLOR_KEYS: ColorKey[] = ['up', 'down', 'bg', 'grid', 'text', 'accent']

function sanitizeColors(raw: unknown): CustomColors {
  const out: CustomColors = {}
  if (raw && typeof raw === 'object') {
    for (const k of COLOR_KEYS) {
      const v = (raw as Record<string, unknown>)[k]
      if (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v)) out[k] = v
    }
  }
  return out
}

export interface PaneState {
  symbol: SymbolRef
  tf: string
  chartType: ChartType
  scale: ScaleMode
  invert: boolean
  indicators: IndicatorInstance[]
}

export const CHART_TYPES: { id: ChartType; label: string; icon: string }[] = [
  { id: 'bars', label: 'Бары', icon: 'bars' },
  { id: 'candles', label: 'Свечи', icon: 'candles' },
  { id: 'hollow', label: 'Пустые свечи', icon: 'hollow' },
  { id: 'heikin', label: 'Хейкен Аши', icon: 'candles' },
  { id: 'line', label: 'Линия', icon: 'line' },
  { id: 'area', label: 'Область', icon: 'area' },
]

// ---------- раскладка ----------

/**
 * Раскладка — группы панелей. dir = 'rows': группы идут сверху вниз, панели внутри группы — слева направо;
 * dir = 'cols': группы слева направо, панели внутри — сверху вниз. groups — сколько панелей в каждой группе.
 */
export interface LayoutDef {
  dir: 'rows' | 'cols'
  groups: number[]
}
export interface LayoutState extends LayoutDef {
  /** доли групп и панелей внутри групп (меняются перетаскиванием границ) */
  groupSizes: number[]
  cellSizes: number[][]
}

export const MAX_PANES = 8
export const MAX_GROUPS = 4
export const MAX_PER_GROUP = 4

export const LAYOUT_PRESETS: LayoutDef[] = [
  { dir: 'rows', groups: [1] },
  { dir: 'rows', groups: [2] },
  { dir: 'rows', groups: [1, 1] },
  { dir: 'rows', groups: [1, 2] },
  { dir: 'rows', groups: [2, 1] },
  { dir: 'cols', groups: [1, 2] },
  { dir: 'cols', groups: [2, 1] },
  { dir: 'rows', groups: [3] },
  { dir: 'rows', groups: [1, 1, 1] },
  { dir: 'rows', groups: [2, 2] },
  { dir: 'rows', groups: [1, 3] },
  { dir: 'cols', groups: [1, 3] },
  { dir: 'rows', groups: [4] },
  { dir: 'rows', groups: [3, 3] },
  { dir: 'rows', groups: [2, 2, 2] },
  { dir: 'rows', groups: [4, 4] },
]

export const layoutCount = (l: LayoutDef) => l.groups.reduce((a, b) => a + b, 0)
export const sameLayout = (a: LayoutDef, b: LayoutDef) => a.dir === b.dir && a.groups.join() === b.groups.join()

export function makeLayout(def: LayoutDef): LayoutState {
  return {
    dir: def.dir,
    groups: def.groups.slice(),
    groupSizes: def.groups.map(() => 1),
    cellSizes: def.groups.map((n) => new Array(n).fill(1)),
  }
}

export function sanitizeLayout(raw: Partial<LayoutState> | undefined): LayoutState {
  const fallback = makeLayout({ dir: 'rows', groups: [1, 2] })
  if (!raw || (raw.dir !== 'rows' && raw.dir !== 'cols') || !Array.isArray(raw.groups)) return fallback
  const groups = raw.groups.map((n) => Math.floor(Number(n)))
  const okGroups =
    groups.length >= 1 && groups.length <= MAX_GROUPS && groups.every((n) => n >= 1 && n <= MAX_PER_GROUP) && layoutCount({ dir: raw.dir, groups }) <= MAX_PANES
  if (!okGroups) return fallback
  const sizes = (arr: unknown, n: number) =>
    Array.isArray(arr) && arr.length === n && arr.every((v) => typeof v === 'number' && v > 0 && isFinite(v)) ? (arr as number[]).slice() : new Array(n).fill(1)
  return {
    dir: raw.dir,
    groups,
    groupSizes: sizes(raw.groupSizes, groups.length),
    cellSizes: groups.map((n, i) => sizes(raw.cellSizes?.[i], n)),
  }
}

// ---------- панели ----------

const DEFAULT_SYMBOL: SymbolRef = { exchange: 'binance', market: 'futures', symbol: 'BTCUSDT' }
// сверху 5 минут, снизу слева день, снизу справа час
const DEFAULT_TFS = ['5m', '1d', '1h']

function defaultPane(i: number): PaneState {
  return { symbol: { ...DEFAULT_SYMBOL }, tf: DEFAULT_TFS[i] ?? '1h', chartType: 'bars', scale: 'normal', invert: false, indicators: [] }
}

/** Приводит сохранённую панель к актуальной схеме (на случай старых/битых данных) */
export function sanitizePane(raw: Partial<PaneState> | undefined, i: number): PaneState {
  const d = defaultPane(i)
  if (!raw || typeof raw !== 'object') return d
  const s = raw.symbol
  const okSymbol =
    s && (s.exchange === 'binance' || s.exchange === 'bybit') && (s.market === 'spot' || s.market === 'futures') && typeof s.symbol === 'string' && s.symbol
  return {
    symbol: okSymbol ? { exchange: s.exchange, market: s.market, symbol: s.symbol } : d.symbol,
    tf: isTf(raw.tf) ? raw.tf : d.tf,
    chartType: CHART_TYPES.some((t) => t.id === raw.chartType) ? raw.chartType! : d.chartType,
    scale: raw.scale === 'log' || raw.scale === 'percent' ? raw.scale : 'normal',
    invert: raw.invert === true,
    indicators: Array.isArray(raw.indicators)
      ? raw.indicators
          .filter((x) => x && indicatorDef(x.type))
          .map((x) => ({
            id: String(x.id),
            type: x.type,
            params: { ...x.params },
            visible: x.visible !== false,
            ...(Array.isArray(x.colors) ? { colors: x.colors.slice() } : {}),
          }))
      : d.indicators,
  }
}

const clonePane = (p: PaneState): PaneState => sanitizePane(JSON.parse(JSON.stringify(p)), 0)

// ---------- синхронизация и шаблоны ----------

export interface SyncState {
  symbol: boolean
  interval: boolean
  crosshair: boolean
  time: boolean
}

/** Шаблон рабочего пространства: раскладка, настройки всех панелей и синхронизация */
export interface Template {
  id: string
  name: string
  /** false — при применении панели остаются на текущем инструменте */
  withSymbols: boolean
  layout: LayoutState
  panes: PaneState[]
  sync: SyncState
  /** избранный: кнопка шаблона (первая буква названия) стоит прямо на верхней панели */
  fav?: boolean
}

interface Saved {
  themePref?: ThemePref
  layout?: Partial<LayoutState>
  panes?: Partial<PaneState>[]
  active?: number
  panel?: PanelId
  panelOpen?: boolean
  /** раньше хранился флажком: true — нынешний слабый магнит */
  magnet?: boolean | MagnetMode
  crossMagnet?: boolean
  posRR?: number
  rrLock?: boolean
  sync?: Partial<SyncState>
  favTfs?: string[]
  templates?: Template[]
  templateId?: string | null
  tabTemplates?: { screener?: string | null; watchlist?: string | null }
  searchFilter?: { exchange?: ExchangeId | 'all'; market?: MarketId | 'all' }
  drawingsHidden?: boolean
  phoneStack?: boolean
  defaults?: { exchange?: ExchangeId; market?: MarketId }
  colors?: Partial<Record<Theme, CustomColors>>
  atrTable?: boolean
  panelWidth?: number
  listTab?: BoundTab
  /** прежнее место панели — доли окна графика; не переносится: теперь панель ставится в окне браузера */
  drawBarPos?: unknown
  drawBarAt?: { x: number; y: number } | null
  view?: Partial<ViewSettings>
  risk?: Partial<RiskSettings>
}

/** Вид: размеры шрифтов (для тех, кому мелко) и таймер свечи */
export interface ViewSettings {
  /** шрифт шкал цены и времени и подписей рисунков, px */
  scaleFont: number
  /** шрифт легенды (цены свечи, ATR) и таблицы ATR, px */
  legendFont: number
  /** время до закрытия свечи под последней ценой на шкале */
  countdown: boolean
  /** тонкие бары: при увеличении бар остаётся линией в пиксель, как «Тонкие бары» в TradingView */
  thinBars: boolean
  /** горизонтальная линия текущей цены через весь график; метка цены и таймер на шкале остаются в любом случае */
  priceLine: boolean
  /** часовой пояс внутридневных графиков: 'local' — как на устройстве, 'UTC' или пояс IANA */
  tz: string
  /**
   * false (как в TradingView) — новая монета открывается в том же масштабе и на том же месте, что и прежняя;
   * true — у каждой монеты свой запомненный вид
   */
  coinView: boolean
  /** поля, как в TradingView: отступ графика от верхнего и нижнего края, % высоты */
  marginTop: number
  marginBottom: number
  /** отступ справа от последней свечи, бары */
  marginRight: number
}

/** Объём позиции: депозит и риск на сделку в процентах от него */
export interface RiskSettings {
  deposit: number
  pct: number
}

export const SCALE_FONTS = [11, 12, 13, 14, 16, 18, 20, 24]
export const LEGEND_FONTS = [12, 13, 14, 16, 18, 20, 24]
const clampInt = (v: unknown, min: number, max: number, def: number) => (typeof v === 'number' && isFinite(v) ? Math.min(max, Math.max(min, Math.round(v))) : def)
const pick = (v: unknown, list: number[], def: number) => (typeof v === 'number' && list.includes(v) ? v : def)
const sanitizeView = (v?: Partial<ViewSettings>): ViewSettings => ({
  scaleFont: pick(v?.scaleFont, SCALE_FONTS, 11),
  legendFont: pick(v?.legendFont, LEGEND_FONTS, 12),
  countdown: v?.countdown !== false,
  thinBars: v?.thinBars !== false,
  priceLine: v?.priceLine !== false,
  tz: isTimeZone(v?.tz) ? (v?.tz as string) : LOCAL_TZ,
  coinView: v?.coinView === true,
  marginTop: clampInt(v?.marginTop, 0, 40, 8),
  marginBottom: clampInt(v?.marginBottom, 0, 40, 8),
  marginRight: clampInt(v?.marginRight, 0, 300, 6),
})
const positive = (v: unknown, def: number, max: number) => (typeof v === 'number' && isFinite(v) && v >= 0 ? Math.min(max, v) : def)
const sanitizeRisk = (v?: Partial<RiskSettings>): RiskSettings => ({ deposit: positive(v?.deposit, 0, 1e12), pct: positive(v?.pct, 1, 100) })

const saved = load<Saved>('app', {})
/** Самый первый запуск: настроек ещё нет — показываем онбординг (язык, тема, пояс, биржа) */
const firstRun = (() => {
  try {
    return !embedded && !localStorage.getItem('tvx:app') && !localStorage.getItem('tvx:onboarded')
  } catch {
    return false
  }
})()
const PANELS: PanelId[] = ['screener', 'watchlist', 'checklist', 'alerts', 'journal']

function sanitizeTemplates(raw: unknown): Template[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((t) => t && typeof t.name === 'string' && Array.isArray(t.panes))
    .map((t) => ({
      id: String(t.id),
      name: t.name,
      withSymbols: t.withSymbols === true,
      fav: t.fav !== false,
      layout: sanitizeLayout(t.layout),
      panes: t.panes.map((p: Partial<PaneState>, i: number) => sanitizePane(p, i)),
      sync: { symbol: t.sync?.symbol !== false, interval: t.sync?.interval === true, crosshair: t.sync?.crosshair !== false, time: t.sync?.time === true },
    }))
}

export const app = reactive({
  themePref: (saved.themePref === 'dark' || saved.themePref === 'light' ? saved.themePref : 'system') as ThemePref,
  layout: sanitizeLayout(saved.layout),
  panes: Array.from({ length: MAX_PANES }, (_, i) => sanitizePane(saved.panes?.[i], i)),
  active: Math.min(MAX_PANES - 1, Math.max(0, saved.active ?? 0)),
  panel: (PANELS.includes(saved.panel as PanelId) ? saved.panel : 'screener') as PanelId,
  // во встроенном окне (график внутри журнала) всё место — графикам
  panelOpen: embedded ? false : (saved.panelOpen ?? true),
  /** ширина боковой панели, px; 0 — стандартная */
  panelWidth: typeof saved.panelWidth === 'number' && saved.panelWidth >= 220 ? Math.min(900, saved.panelWidth) : 0,
  magnet: (saved.magnet === 'off' || saved.magnet === 'weak' || saved.magnet === 'strong' ? saved.magnet : saved.magnet === false ? 'off' : 'weak') as MagnetMode,
  /** перекрестие притягивается к ценам свечи (силой магнита; при выключенном магните — как слабый) */
  crossMagnet: saved.crossMagnet === true,
  /** R/R новой позиции: последнее введённое в поле R/R, по умолчанию 5 к 1 */
  posRR: typeof saved.posRR === 'number' && saved.posRR > 0 && saved.posRR <= 100 ? saved.posRR : 5,
  /** привязка R/R: тянешь стоп — тейк следует за ним (и наоборот), соотношение сохраняется */
  rrLock: saved.rrLock !== false,
  sync: {
    symbol: saved.sync?.symbol ?? true,
    interval: saved.sync?.interval ?? false,
    crosshair: saved.sync?.crosshair ?? true,
    time: saved.sync?.time ?? false,
  } as SyncState,
  favTfs: (Array.isArray(saved.favTfs) ? saved.favTfs.filter(isTf) : DEFAULT_FAVORITE_TFS.slice()) as string[],
  templates: sanitizeTemplates(saved.templates),
  templateId: (saved.templateId ?? null) as string | null,
  /** шаблон, который включается сам при открытии вкладки «Отбор» или «Список» */
  tabTemplates: {
    screener: (saved.tabTemplates?.screener ?? null) as string | null,
    watchlist: (saved.tabTemplates?.watchlist ?? null) as string | null,
  },
  searchFilter: {
    exchange: (saved.searchFilter?.exchange ?? 'binance') as ExchangeId | 'all',
    market: (saved.searchFilter?.market ?? 'futures') as MarketId | 'all',
  },
  drawingsHidden: saved.drawingsHidden ?? false,
  /** свои цвета поверх стандартных, по темам */
  colors: { dark: sanitizeColors(saved.colors?.dark), light: sanitizeColors(saved.colors?.light) } as Record<Theme, CustomColors>,
  /** биржа и рынок, на которых открывается монета из вставленной строки или ссылки */
  defaults: {
    exchange: (saved.defaults?.exchange === 'bybit' ? 'bybit' : 'binance') as ExchangeId,
    market: (saved.defaults?.market === 'spot' ? 'spot' : 'futures') as MarketId,
  },
  /** таблица ATR (стоп, тейк, люфт, границы дня) на младших интервалах */
  atrTable: saved.atrTable ?? true,
  /** телефон: показывать все окна раскладки сразу (столбцом), а не одно */
  phoneStack: saved.phoneStack ?? false,
  /** телефон: откуда листаются монеты на графике — последняя открытая вкладка, «Отбор» или «Список» */
  listTab: (saved.listTab === 'screener' ? 'screener' : 'watchlist') as BoundTab,
  /**
   * Куда пользователь перетащил панель свойств рисунка: доли свободного места окна браузера (0…1) —
   * панель может стоять и за пределами графика, на котором выбран рисунок.
   * null — панель встаёт сама: у рисунка, а на телефоне — внизу графика.
   */
  drawBarAt: (saved.drawBarAt && isFinite(saved.drawBarAt.x) && isFinite(saved.drawBarAt.y)
    ? { x: Math.min(1, Math.max(0, saved.drawBarAt.x)), y: Math.min(1, Math.max(0, saved.drawBarAt.y)) }
    : null) as { x: number; y: number } | null,

  view: sanitizeView(saved.view),
  risk: sanitizeRisk(saved.risk),

  // не сохраняется
  tool: 'cursor' as Tool,
  mobileTab: 'chart' as MobileTab,
  drawBarOpen: false,
  /** активная панель развёрнута на всё поле графиков */
  maximized: false,
  search: null as null | { query: string },
  indicatorsOpen: false,
  indSettings: null as null | { pane: number; id: string },
  intervalInput: null as null | { text: string },
  hotkeysOpen: false,
  gotoOpen: false,
  /** «Перейти к дате» — во всех окнах раскладки */
  gotoAll: true,
  /** счётчик запросов «поставить курсор в поле цены оповещения» (Alt+A) */
  alertFocus: 0,
  /** окно настроек оповещения: правка существующего (id) или новое на цене price */
  alertEdit: null as null | { id?: string; ref: SymbolRef; price: number },
  /** окно «В журнал тестов» */
  testSaveOpen: false,
  /** запись журнала тестов, открытая на графике: её можно обновить, а не создавать новую */
  testEntry: null as null | { id: string; title: string },
  /** окно ввода текста: новый текст в точке pt либо правка рисунка id */
  textEdit: null as null | { pane: number; id: string | null; pt: { t: number; p: number } | null; text: string; ind?: string },
  tradeTextOpen: false,
  /** текст, с которым открывается окно вставки (например, не распознанный автоматически) */
  pasteDraft: '',
  /** режим «только график»: панели и навигация скрыты (на телефоне — вместе с системным полным экраном) */
  zen: false,
  shareOpen: false,
  /** окно «Поделиться списком»: картинки графиков и строки монет */
  listShareOpen: false,
  dashboardOpen: false,
  screenerFilterOpen: false,
  syncOpen: false,
  tutorialOpen: false,
  /** часть видео-обзора, с которой открыть «Обучение» (из подсказки дня); null — с начала */
  tutorialChapter: null as number | null,
  donateOpen: false,
  onboardingOpen: firstRun,
  /** код синхронизации, пришедший по ссылке: окно синхронизации откроется с ним */
  syncCode: '',
  colorsOpen: false,
  viewOpen: false,
  /** окно переноса настроек; code — данные, пришедшие по ссылке с другого устройства */
  transfer: null as null | { code: string },
})

persist(
  'app',
  () => [app.themePref, app.layout, app.panes, app.active, app.panel, app.panelOpen, app.magnet, app.crossMagnet, app.posRR, app.rrLock, app.sync, app.favTfs, app.templates, app.templateId, app.tabTemplates, app.searchFilter, app.drawingsHidden, app.phoneStack, app.defaults, app.colors, app.atrTable, app.panelWidth, app.listTab, app.drawBarAt, app.view, app.risk],
  () => ({
    themePref: app.themePref,
    layout: app.layout,
    panes: app.panes,
    active: app.active,
    panel: app.panel,
    panelOpen: app.panelOpen,
    magnet: app.magnet,
    crossMagnet: app.crossMagnet,
    posRR: app.posRR,
    rrLock: app.rrLock,
    sync: app.sync,
    favTfs: app.favTfs,
    templates: app.templates,
    templateId: app.templateId,
    tabTemplates: app.tabTemplates,
    searchFilter: app.searchFilter,
    drawingsHidden: app.drawingsHidden,
    phoneStack: app.phoneStack,
    defaults: app.defaults,
    colors: app.colors,
    atrTable: app.atrTable,
    panelWidth: app.panelWidth,
    listTab: app.listTab,
    drawBarAt: app.drawBarAt,
    view: app.view,
    risk: app.risk,
  }),
)

// ---------- тема ----------

const systemDark = window.matchMedia('(prefers-color-scheme: dark)')
const systemTheme = ref<Theme>(systemDark.matches ? 'dark' : 'light')
systemDark.addEventListener('change', (e) => (systemTheme.value = e.matches ? 'dark' : 'light'))

/** Действующая тема: выбранная вручную либо как в системе */
export const theme = computed<Theme>(() => (app.themePref === 'system' ? systemTheme.value : app.themePref))

// ---------- размеры экрана ----------

export const viewport = reactive({ w: window.innerWidth, h: window.innerHeight })
window.addEventListener('resize', () => {
  viewport.w = window.innerWidth
  viewport.h = window.innerHeight
})

/** Телефон (в том числе повёрнутый набок): нижняя навигация, панели на весь экран */
export const isPhone = computed(() => viewport.w < 720 || viewport.h < 500)
export const isLandscape = computed(() => viewport.w > viewport.h)
/** Телефон набок: высоты мало, поэтому панели уходят с верха и низа в узкую колонку сбоку */
export const phoneWide = computed(() => isPhone.value && viewport.h < 500 && viewport.w > viewport.h)

export const paneCount = computed(() => layoutCount(app.layout))
export const activeIndex = computed(() => Math.min(app.active, paneCount.value - 1))
export const activePane = computed(() => app.panes[activeIndex.value])
export const modalOpen = computed(
  () => !!(app.search || app.indicatorsOpen || app.indSettings || app.intervalInput || app.hotkeysOpen || app.gotoOpen || app.textEdit || app.tradeTextOpen || app.alertEdit || app.testSaveOpen || app.shareOpen || app.listShareOpen || app.dashboardOpen || app.screenerFilterOpen || app.syncOpen || app.tutorialOpen || app.donateOpen || app.onboardingOpen || app.colorsOpen || app.viewOpen || app.transfer),
)

// ---------- действия ----------

/** Меняет инструмент активной панели, а при синхронизации инструмента — всех панелей раскладки */
export function setSymbol(ref: SymbolRef) {
  const next = () => ({ exchange: ref.exchange, market: ref.market, symbol: ref.symbol })
  if (app.sync.symbol) for (let i = 0; i < paneCount.value; i++) app.panes[i].symbol = next()
  else activePane.value.symbol = next()
  if (isPhone.value) app.mobileTab = 'chart'
}

export function setTf(id: string) {
  const tf = getTf(id).id
  if (app.sync.interval) for (let i = 0; i < paneCount.value; i++) app.panes[i].tf = tf
  else activePane.value.tf = tf
}

export function toggleFavTf(id: string) {
  const i = app.favTfs.indexOf(id)
  if (i >= 0) app.favTfs.splice(i, 1)
  else {
    app.favTfs.push(id)
    // порядок как в общем списке интервалов
    app.favTfs.sort((a, b) => TIMEFRAMES.findIndex((t) => t.id === a) - TIMEFRAMES.findIndex((t) => t.id === b))
  }
}

export function setLayout(def: LayoutDef) {
  const before = paneCount.value
  const symbol = activePane.value.symbol
  app.layout = makeLayout(def)
  app.maximized = false
  // новые панели открываются на текущем инструменте
  if (app.sync.symbol) for (let i = before; i < paneCount.value; i++) app.panes[i].symbol = { ...symbol }
  if (app.active >= paneCount.value) app.active = 0
}

export function cyclePane(step: number) {
  const n = paneCount.value
  app.active = (activeIndex.value + step + n) % n
}

// ---------- режим «только график» ----------

let zenFullscreen = false
/** Убирает панели и навигацию, оставляя одни графики; где браузер умеет — ещё и на весь экран */
export function setZen(on: boolean) {
  app.zen = on
  if (on) {
    app.mobileTab = 'chart'
    app.drawBarOpen = false
    document.documentElement
      .requestFullscreen?.()
      .then(() => (zenFullscreen = true))
      .catch(() => {})
  } else if (zenFullscreen && document.fullscreenElement) document.exitFullscreen().catch(() => {})
  if (!on) zenFullscreen = false
}
// из системного полного экрана вышли жестом или кнопкой «назад» — возвращаем и панели
if (typeof document !== 'undefined')
  document.addEventListener('fullscreenchange', () => {
    if (!document.fullscreenElement && zenFullscreen) {
      zenFullscreen = false
      app.zen = false
    }
  })

export function openSearch(query = '') {
  app.search = { query }
}

export function togglePanel(id: PanelId) {
  if (app.panelOpen && app.panel === id) app.panelOpen = false
  else {
    app.panel = id
    app.panelOpen = true
  }
}

export function showPanel(id: PanelId) {
  if (isPhone.value) app.mobileTab = id
  else {
    app.panel = id
    app.panelOpen = true
  }
}

// ---------- шаблоны ----------

const snapshot = (name: string, withSymbols: boolean, id: string, fav = true): Template => ({
  id,
  name,
  withSymbols,
  fav,
  layout: sanitizeLayout(JSON.parse(JSON.stringify(app.layout))),
  panes: app.panes.slice(0, paneCount.value).map(clonePane),
  sync: { ...app.sync },
})

export function saveTemplate(name: string, withSymbols: boolean) {
  const t = snapshot(name, withSymbols, Math.random().toString(36).slice(2, 10))
  app.templates.push(t)
  app.templateId = t.id
}

/** Перезаписывает шаблон текущим состоянием */
export function updateTemplate(id: string) {
  const i = app.templates.findIndex((t) => t.id === id)
  if (i < 0) return
  const old = app.templates[i]
  app.templates[i] = snapshot(old.name, old.withSymbols, old.id, old.fav !== false)
  app.templateId = id
}

export function deleteTemplate(id: string) {
  const i = app.templates.findIndex((t) => t.id === id)
  if (i >= 0) app.templates.splice(i, 1)
  if (app.templateId === id) app.templateId = null
  if (app.tabTemplates.screener === id) app.tabTemplates.screener = null
  if (app.tabTemplates.watchlist === id) app.tabTemplates.watchlist = null
}

export type BoundTab = 'screener' | 'watchlist'

/** Привязывает шаблон к вкладке (повторный вызов снимает привязку) */
export function bindTemplate(tab: BoundTab, id: string) {
  app.tabTemplates[tab] = app.tabTemplates[tab] === id ? null : id
}

export function applyTemplate(id: string) {
  const t = app.templates.find((x) => x.id === id)
  if (!t) return
  const current = { ...activePane.value.symbol }
  app.layout = sanitizeLayout(JSON.parse(JSON.stringify(t.layout)))
  app.sync = { ...t.sync }
  app.maximized = false
  t.panes.forEach((p, i) => {
    if (i >= MAX_PANES) return
    const next = clonePane(p)
    if (!t.withSymbols) next.symbol = { ...current }
    // панель обновляется на месте: график держит ссылку на этот объект
    Object.assign(app.panes[i], next)
  })
  app.active = 0
  app.templateId = id
}

/** Открытая сейчас вкладка боковой панели (на телефоне — раздел нижней навигации) */
export const currentTab = computed<MobileTab | null>(() => (isPhone.value ? app.mobileTab : app.panelOpen ? app.panel : null))

watch(currentTab, (tab) => {
  if (tab !== 'screener' && tab !== 'watchlist') return
  app.listTab = tab
  const id = app.tabTemplates[tab]
  if (id && id !== app.templateId && app.templates.some((t) => t.id === id)) {
    const keep = app.mobileTab
    applyTemplate(id)
    app.mobileTab = keep
  }
})

// ---------- всплывающие сообщения ----------

export interface Toast {
  id: number
  text: string
  kind: 'info' | 'alert' | 'error'
}
export const toasts = reactive<Toast[]>([])
let toastId = 1
export function toast(text: string, kind: Toast['kind'] = 'info', ms = 4000) {
  const id = toastId++
  toasts.push({ id, text, kind })
  if (ms > 0) setTimeout(() => dismissToast(id), ms)
}
export function dismissToast(id: number) {
  const i = toasts.findIndex((t) => t.id === id)
  if (i >= 0) toasts.splice(i, 1)
}

// ---------- синхронизация между устройствами ----------

/**
 * Общие настройки, которые одинаковы на всех устройствах: шаблоны, избранные интервалы, цвета,
 * биржа по умолчанию. Раскладка, открытая монета и тема — у каждого устройства свои.
 */
export function exportSettings() {
  return { favTfs: app.favTfs, templates: app.templates, tabTemplates: app.tabTemplates, colors: app.colors, defaults: app.defaults, atrTable: app.atrTable, risk: app.risk }
}

export function importSettings(raw: unknown) {
  if (!raw || typeof raw !== 'object') return
  const v = raw as Saved
  if (Array.isArray(v.favTfs)) app.favTfs = v.favTfs.filter(isTf)
  if (Array.isArray(v.templates)) {
    app.templates = sanitizeTemplates(v.templates)
    if (!app.templates.some((t) => t.id === app.templateId)) app.templateId = null
  }
  const has = (id: unknown) => (typeof id === 'string' && app.templates.some((t) => t.id === id) ? id : null)
  app.tabTemplates = { screener: has(v.tabTemplates?.screener), watchlist: has(v.tabTemplates?.watchlist) }
  if (v.colors) app.colors = { dark: sanitizeColors(v.colors.dark), light: sanitizeColors(v.colors.light) }
  if (v.defaults) app.defaults = { exchange: v.defaults.exchange === 'bybit' ? 'bybit' : 'binance', market: v.defaults.market === 'spot' ? 'spot' : 'futures' }
  if (typeof v.atrTable === 'boolean') app.atrTable = v.atrTable
  if (v.risk) app.risk = sanitizeRisk(v.risk)
}

// ---------- первый запуск ----------

/** Онбординг пройден: биржа и рынок по умолчанию — и на них же открываются графики первого запуска */
export function finishOnboarding(o: { exchange: ExchangeId; market: MarketId }) {
  app.defaults = { exchange: o.exchange, market: o.market }
  for (const p of app.panes) p.symbol = { exchange: o.exchange, market: o.market, symbol: p.symbol.symbol }
  app.onboardingOpen = false
  try {
    localStorage.setItem('tvx:onboarded', '1')
  } catch {
    /* без сохранения — окно покажется снова только если и настройки не сохранились */
  }
}
