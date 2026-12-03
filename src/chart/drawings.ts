import { learn } from '../stores/tips'
import type { IChartApi, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, ISeriesPrimitiveAxisView, Logical, SeriesType, Time } from 'lightweight-charts'
import { computed, shallowRef, watch } from 'vue'
import type { Bar } from '../types'
import { app } from '../stores/app'
import { checkpoint, clipboard, defaultVisibility, selection, setDefaultStyle, setVisibleTfs, styleFor, visibleOn, type Dash, type Drawing, type DrawingType, type DrawStyle, type Pt } from '../stores/drawings'
import { formatSignal, type Signal } from '../lib/signal'
import { i18n, locale, t } from '../lib/i18n'
import { fmtPct, fmtPrice, fmtSpan } from '../lib/format'
import { withAlpha, type ChartColors } from './theme'
import { textOn } from '../lib/color'
import { lowerBound } from './bars'
import { evaluatePosition, fmtQty, fmtR, fmtUsd, movePositionHandle, positionSize, riskReward, setPositionPrices } from './position'
import { STOP_PART } from '../lib/atr'
import { distToSegment, simplifyPath } from '../lib/path'

/** Что слою рисунков нужно знать о графике */
export interface DrawHost {
  chart: IChartApi
  el: HTMLElement
  paneIndex: number
  series(): ISeriesApi<SeriesType>
  bars(): Bar[]
  tfSec(): number
  tz(): number
  precision(): number
  symbol(): string
  /** дневной ATR инструмента, если уже известен */
  atr(): number | undefined
  colors(): ChartColors
  timeToLogical(t: number): number | null
  logicalToTime(l: number): number
  /** панели индикаторов, на которых тоже можно рисовать */
  indSurfaces(): Surface[]
}

/**
 * Где рисуют: область цены или панель индикатора. У каждой — своя шкала значений,
 * точки рисунков в ней — во времени и значениях этой шкалы.
 */
export interface Surface {
  /** '' — область цены, иначе тип индикатора (он же Drawing.ind) */
  key: string
  /** номер панели графика */
  pane: number
  /** серия панели: по ней значения переводятся в координаты и обратно */
  series: ISeriesApi<SeriesType>
  /** знаков после запятой у значений точек */
  precision: number
  /** значения под свечой i — к ним притягивает магнит */
  values(i: number): number[]
  /** подпись значения на шкале */
  format(v: number): string
}

interface XY {
  x: number
  y: number
}

interface Geometry {
  /** экранные координаты точек рисунка */
  sp: XY[]
  /** маркеры, за которые рисунок можно тянуть */
  handles: XY[]
}

/** Перетаскивание рисунка: start и orig — в координатах панели его поверхности s; rr — R/R позиции в начале, если включена привязка R/R (иначе 0) */
interface Drag {
  d: Drawing
  s: Surface
  handle: number
  start: XY
  orig: XY[]
  moved: boolean
  copy: boolean
  rr: number
}

const FIB_LEVELS = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1]
/** половина стороны квадратного маркера */
const HANDLE = 4.5
/** попадание по квадратному маркеру с допуском tol */
const onHandle = (p: XY, x: number, y: number, tol: number) => Math.max(Math.abs(x - p.x), Math.abs(y - p.y)) <= tol + HANDLE
/** отступ маркера горизонтального уровня от правого края области цены, px */
const HLINE_HANDLE_INSET = 36
/** шрифт подписей рисунков — того же размера, что шкалы (размер задаётся в настройках вида) */
const font = () => `${app.view.scaleFont}px -apple-system, "Segoe UI", Roboto, sans-serif`
const DASHES: Record<Dash, number[]> = { solid: [], dashed: [6, 4], dotted: [1.5, 3.5] }

const SINGLE = new Set<DrawingType>(['hline', 'vline', 'hray', 'cross', 'text'])
const isSingle = (t: DrawingType) => SINGLE.has(t)
/** Линии через весь экран: под ними выбранный рисунок остаётся доступен */
const ENDLESS = new Set<DrawingType>(['hline', 'hray', 'vline', 'cross'])
export const isPosition = (t: DrawingType) => t === 'long' || t === 'short'
/** Инструменты, у которых настраиваются цвет, толщина и вид линии */
export const hasLineStyle = (t: DrawingType) => !isPosition(t) && t !== 'measure' && t !== 'text'
export const TEXT_SIZES = [10, 12, 14, 18, 24]
export const hasText = (t: DrawingType) => t === 'hline' || t === 'hray' || t === 'trend' || t === 'ray' || t === 'rect'
const uid = () => Math.random().toString(36).slice(2, 10)
/** карандаш: следующая точка штриха — не ближе этого к прошлой, px */
const BRUSH_STEP = 2
/** карандаш: при сохранении убираются точки, отклоняющиеся от прямой меньше этого, px */
const BRUSH_TOLERANCE = 0.6


// Новая позиция: стоп — 10% дневного ATR, цель — вчетверо дальше (как в индикаторе, см. lib/atr.ts)
const STOP_ATR = STOP_PART
const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек']
const MONTHS_EN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']


const axisLabel = (coordinate: number, text: string, bg: string): ISeriesPrimitiveAxisView => ({
  coordinate: () => coordinate,
  text: () => text,
  textColor: () => textOn(bg),
  backColor: () => bg,
})


/** Конец луча: продолжение a→b до границы области w×h */
function rayEnd(a: XY, b: XY, w: number, h: number): XY {
  const dx = b.x - a.x
  const dy = b.y - a.y
  if (!dx && !dy) return b
  let t = Infinity
  if (dx > 0) t = Math.min(t, (w - a.x) / dx)
  else if (dx < 0) t = Math.min(t, -a.x / dx)
  if (dy > 0) t = Math.min(t, (h - a.y) / dy)
  else if (dy < 0) t = Math.min(t, -a.y / dy)
  if (!isFinite(t) || t < 1) t = 1
  return { x: a.x + dx * t, y: a.y + dy * t }
}

export class DrawingsLayer {
  /** Рисунки текущего инструмента (реактивный массив из хранилища) */
  list: Drawing[] = []
  /** «Призраки»: сделки дня журнала. Рисуются как обычные рисунки, но их нельзя выбрать и сдвинуть */
  private ghosts: Drawing[] = []
  readonly selectedId = computed(() => (selection.value?.pane === this.host.paneIndex ? selection.value.id : null))
  /** Позиция выбранного рисунка на экране — для панели действий */
  readonly anchor = shallowRef<XY | null>(null)

  private draft: Drawing | null = null
  private measure: Drawing | null = null
  private hoverId: string | null = null
  /** зажат Shift — магнит временно выключен */
  private shiftHeld = false
  private hoverCursor = ''
  private pressing = false
  private downAt: XY = { x: 0, y: 0 }
  private drag: Drag | null = null
  /** палец опустился на невыбранный рисунок: если не сдвинется — это выбор, иначе прокрутка графика */
  private tap: { id: string; x: number; y: number; at: number } | null = null
  /** последний указатель — палец: ему нужны расстояния побольше */
  private coarse = false
  /** где на экране нарисован каждый текст — чтобы попадать по нему указателем */
  private textBoxes = new Map<string, { x: number; y: number; w: number; h: number }>()
  /** метки на шкалах для каждой поверхности */
  private labels = new Map<string, { prices: ISeriesPrimitiveAxisView[]; times: ISeriesPrimitiveAxisView[] }>()
  /** прокрутка графика отключена на время жеста над рисунком */
  private scrollLocked = false
  /** перерисовка каждой поверхности: ключ — Surface.key */
  private updaters = new Map<string, () => void>()
  private overlay: HTMLElement | null = null
  private offs: (() => void)[] = []
  /**
   * Поверхность, в которой сейчас считаются координаты (см. within). Все расчёты синхронные,
   * поэтому хватает одного поля; вне within — область цены.
   */
  private ctx: Surface | null = null

  constructor(private host: DrawHost) {
    // выбор сменился (в том числе в другом окне) — перерисовываем, чтобы маркеры и подписи не оставались
    this.offs.push(watch(this.selectedId, () => this.redraw()))
  }

  /**
   * Подключает слой к серии: key '' — основная серия (область цены), иначе — серия панели индикатора
   * этого типа. Серии индикаторов пересоздаются при каждой их правке — подключаем заново.
   */
  attach(series: ISeriesApi<SeriesType>, key = '') {
    const renderer: IPrimitivePaneRenderer = {
      draw: (target) =>
        target.useMediaCoordinateSpace((scope) => this.render(key, scope.context, scope.mediaSize.width, scope.mediaSize.height)),
    }
    const views: IPrimitivePaneView[] = [{ zOrder: () => 'top', renderer: () => renderer }]
    const none: ISeriesPrimitiveAxisView[] = []
    let update: (() => void) | null = null
    const primitive: ISeriesPrimitive<Time> = {
      attached: (p) => {
        update = p.requestUpdate
        this.updaters.set(key, p.requestUpdate)
      },
      detached: () => {
        if (this.updaters.get(key) === update) this.updaters.delete(key)
      },
      updateAllViews: () => {
        if (!key) this.buildAxisLabels()
      },
      paneViews: () => views,
      priceAxisViews: () => this.labels.get(key)?.prices ?? none,
      timeAxisViews: () => this.labels.get(key)?.times ?? none,
    }
    series.attachPrimitive(primitive)
  }

  // ---------- поверхности ----------

  private mainSurface(): Surface {
    const prec = this.host.precision()
    return {
      key: '',
      pane: 0,
      series: this.host.series(),
      precision: prec,
      values: (i) => {
        const b = this.host.bars()[i]
        return b ? [b.open, b.high, b.low, b.close] : []
      },
      format: (v) => fmtPrice(v, prec),
    }
  }

  private surfaces(): Surface[] {
    return [this.mainSurface(), ...this.host.indSurfaces()]
  }

  /** Поверхность рисунка; null — его индикатора на этом графике нет */
  private surfaceOf(d: Drawing): Surface | null {
    const key = d.ind ?? ''
    return key ? (this.host.indSurfaces().find((s) => s.key === key) ?? null) : this.mainSurface()
  }

  private get sf(): Surface {
    return this.ctx ?? this.mainSurface()
  }

  /** Выполняет fn в координатах поверхности s */
  private within<T>(s: Surface, fn: () => T): T {
    const prev = this.ctx
    this.ctx = s
    try {
      return fn()
    } finally {
      this.ctx = prev
    }
  }

  /** Верхний край панели графика в окне, px (панели разделены полосой в 1 px) */
  private paneTop(pane: number): number {
    let top = 0
    for (let i = 0; i < pane; i++) top += this.host.chart.paneSize(i).height + 1
    return top
  }

  /** Размер панели текущей поверхности */
  private size() {
    return this.host.chart.paneSize(this.sf.pane)
  }

  /** Поверхность под точкой окна и вертикаль внутри её панели; null — шкалы или панель без рисования */
  private surfaceAt(x: number, y: number): { s: Surface; y: number } | null {
    if (x < 0 || x > this.host.chart.paneSize(0).width) return null
    for (const s of this.surfaces()) {
      const top = this.paneTop(s.pane)
      if (y >= top && y <= top + this.host.chart.paneSize(s.pane).height) return { s, y: y - top }
    }
    return null
  }

  private onSurface(d: Drawing, s: Surface): boolean {
    return (d.ind ?? '') === s.key
  }

  setList(list: Drawing[]) {
    this.textBoxes.clear()
    this.list = list
    this.draft = null
    this.measure = null
    this.hoverId = null
    this.redraw()
  }

  setGhosts(list: Drawing[]) {
    if (!list.length && !this.ghosts.length) return
    this.ghosts = list
    this.redraw()
  }

  redraw() {
    this.buildAxisLabels()
    for (const update of this.updaters.values()) update()
  }

  private shown(d: Drawing): boolean {
    return visibleOn(d, this.host.tfSec())
  }

  /**
   * Метки на шкалах. Цена горизонтальных уровней, цель и стоп позиций видны на ценовой шкале всегда;
   * у выбранного рисунка на шкалы проецируются все его цены и моменты времени.
   */
  private buildAxisLabels() {
    this.labels.clear()
    for (const s of this.surfaces()) this.within(s, () => this.labels.set(s.key, this.axisLabelsOf(s)))
  }

  private axisLabelsOf(s: Surface) {
    const prices: ISeriesPrimitiveAxisView[] = []
    const times: ISeriesPrimitiveAxisView[] = []
    const c = this.host.colors()
    const addPrice = (price: number, bg: string) => {
      const y = s.series.priceToCoordinate(price)
      if (y != null) prices.push(axisLabel(y, s.format(price), bg))
    }
    const addTime = (t: number) => {
      const x = this.xOf(t)
      if (x != null) times.push(axisLabel(x, this.timeText(t), c.accent))
    }
    const sel = this.selectedId.value
    const items = app.drawingsHidden ? [] : this.list.filter((d) => this.onSurface(d, s) && this.shown(d))
    if (this.draft && this.onSurface(this.draft, s)) items.push(this.draft)
    for (const d of items) {
      const active = d.id === sel || d === this.draft
      if (d.type === 'hline' || d.type === 'hray' || d.type === 'cross') addPrice(d.pts[0].p, d.color)
      else if (isPosition(d.type) && d.pts.length >= 3) {
        // цель и стоп позиции видны на ценовой шкале всегда, вход — у выбранной
        addPrice(d.pts[1].p, c.profit)
        addPrice(d.pts[2].p, c.loss)
        if (active) addPrice(d.pts[0].p, c.crossLabel)
      } else if (active && d.type !== 'vline' && d.type !== 'text' && d.type !== 'brush') d.pts.forEach((p) => addPrice(p.p, d.color))
      if (active && d.type !== 'hline' && d.type !== 'text' && d.type !== 'brush') {
        addTime(d.pts[0].t)
        if (d.pts.length > 1 && d.pts[1].t !== d.pts[0].t) addTime(d.pts[1].t)
      }
    }
    return { prices, times }
  }

  /** Подпись времени на шкале — в том же часовом поясе, что и сама шкала */
  private timeText(t: number): string {
    const d = new Date((t + this.host.tz()) * 1000)
    const pad = (n: number) => String(n).padStart(2, '0')
    const date = `${pad(d.getUTCDate())} ${(i18n.lang === 'en' ? MONTHS_EN : MONTHS)[d.getUTCMonth()]} '${String(d.getUTCFullYear()).slice(2)}`
    return this.host.tfSec() >= 86400 ? date : `${date}  ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`
  }

  // ---------- координаты ----------

  private xOf(t: number): number | null {
    const raw = this.host.timeToLogical(t)
    if (raw == null) return null
    // Момент внутри свечи (точку ставили на младшем интервале) — на свече, в которую он попадает,
    // как в TradingView: иначе точка висела бы между свечами и рисунок «съезжал» с бара
    const lg = Math.floor(raw + 1e-6)
    // Библиотека переводит в координату только целый номер существующей свечи. Время рисунка
    // может попадать между свечами (другой интервал) или за край данных, поэтому берём
    // ближайшую свечу и сдвигаемся от неё на дробную часть шага.
    const ts = this.host.chart.timeScale()
    const base = Math.min(this.host.bars().length - 1, Math.max(0, Math.round(lg)))
    const x0 = ts.logicalToCoordinate(base as Logical)
    return x0 == null ? null : x0 + (lg - base) * ts.options().barSpacing
  }

  /** Координата времени без привязки к свече — для штриха карандаша, который идёт и между свечами */
  private xExact(t: number): number | null {
    const raw = this.host.timeToLogical(t)
    if (raw == null) return null
    const ts = this.host.chart.timeScale()
    const base = Math.min(this.host.bars().length - 1, Math.max(0, Math.round(raw)))
    const x0 = ts.logicalToCoordinate(base as Logical)
    return x0 == null ? null : x0 + (raw - base) * ts.options().barSpacing
  }

  /**
   * Точка карандаша: точно под курсором, без магнита и без привязки к свече. Время — дробное:
   * внутри промежутка между свечами, поэтому штрих не ступенчатый и на любом интервале встаёт на место.
   */
  private freePoint(x: number, y: number): Pt | null {
    // библиотека отдаёт номер свечи целым — дробную часть досчитываем от центра этой свечи
    const ts = this.host.chart.timeScale()
    const base = ts.coordinateToLogical(x)
    const bx = base == null ? null : ts.logicalToCoordinate(base)
    const price = this.sf.series.coordinateToPrice(y) as number | null
    if (base == null || bx == null || price == null) return null
    const lg = base + (x - bx) / ts.options().barSpacing
    const i = Math.floor(lg)
    const t0 = this.host.logicalToTime(i)
    const t = t0 + (lg - i) * (this.host.logicalToTime(i + 1) - t0)
    return { t: Math.round(t * 1000) / 1000, p: +price.toFixed(this.sf.precision + 2) }
  }

  /**
   * Время, на котором точку показывать на этом графике. Точку ставили на старшем интервале — ищем
   * внутри той свечи младшую, где цена точки была хаем или лоу: луч, проведённый через хай часовой
   * свечи, на пятиминутках проходит через хай той самой пятиминутки, а не через начало часа.
   */
  private anchorTime(p: Pt): number {
    const span = p.s ?? 0
    // в панели индикатора хаев и лоу свечей нет — точка стоит, где поставили
    if (span <= this.host.tfSec() || this.sf.key) return p.t
    const bars = this.host.bars()
    const tol = 0.5 / 10 ** this.host.precision()
    for (let i = lowerBound(bars, p.t); i < bars.length && bars[i].time < p.t + span; i++) {
      if (Math.abs(bars[i].high - p.p) <= tol || Math.abs(bars[i].low - p.p) <= tol) return bars[i].time
    }
    return p.t
  }

  private toScreen(p: Pt, exact = false): XY | null {
    const x = exact ? this.xExact(p.t) : this.xOf(this.anchorTime(p))
    const y = this.sf.series.priceToCoordinate(p.p)
    if (x == null || y == null) return null
    return { x, y }
  }

  /**
   * С какого расстояния (px) точка притягивается к ценам свечи: 0 — магнит выключен,
   * слабый — только вблизи цены, сильный — всегда к ближайшей из OHLC.
   */
  private snapRadius(mode = app.magnet, ruler = false): number {
    // зажатый Shift временно выключает магнит (у линейки магнит остаётся: Shift+щелчок её и ставит)
    if (this.shiftHeld && !ruler) return 0
    if (mode === 'strong') return Infinity
    if (mode === 'weak') return this.coarse ? 40 : 28
    return 0
  }

  /**
   * magnet — радиус притяжения к ценам свечи (в панели индикатора — к его значениям), px;
   * 0 — точка ставится точно под курсором. y — внутри панели текущей поверхности.
   */
  private toPoint(x: number, y: number, magnet = this.snapRadius()): Pt | null {
    const s = this.sf
    const lg = this.host.chart.timeScale().coordinateToLogical(x)
    let price = s.series.coordinateToPrice(y) as number | null
    if (lg == null || price == null) return null
    const idx = Math.round(lg)
    // У индикатора одна-две линии: сильный магнит не дал бы поставить точку мимо них (уровень 70 на RSI).
    // В его панели магнит не сильнее слабого и не дальше восьмой части высоты — панель обычно низкая
    if (s.key && magnet > 0) magnet = Math.min(magnet, this.snapRadius('weak'), this.size().height / 8)
    if (magnet > 0) {
      let best = magnet
      for (const v of s.values(idx)) {
        if (!isFinite(v)) continue
        const vy = s.series.priceToCoordinate(v)
        if (vy != null && Math.abs(vy - y) < best) {
          best = Math.abs(vy - y)
          price = v
        }
      }
    }
    // цена — с шагом инструмента, без «хвоста» от пересчёта из пикселей
    return { t: this.host.logicalToTime(idx), p: +price.toFixed(s.precision), s: this.host.tfSec() }
  }

  private geometry(d: Drawing, w: number, h: number): Geometry | null {
    if (d.pin) {
      const at = { x: d.pin.x * w, y: d.pin.y * h }
      if (d.note && !this.sf.key) {
        // в окне поменьше легенда занимает больше строк — заметка чеклиста не должна под неё уходить
        const legend = this.host.el.parentElement?.querySelector<HTMLElement>('.legend')
        if (legend && at.x < legend.offsetWidth + 8) at.y = Math.max(at.y, legend.offsetHeight + 10)
      }
      return { sp: [at], handles: [at] }
    }
    const s = d.pts.map((p) => this.toScreen(p, d.type === 'brush'))
    if (s.some((p) => !p)) return null
    const sp = s as XY[]
    switch (d.type) {
      case 'brush':
        // у штриха нет маркеров: тянут его целиком
        return { sp, handles: [] }
      case 'hline':
        // маркер уровня — у правого края, как в TradingView: не закрывает свечи в середине экрана
        return { sp, handles: [{ x: Math.max(w / 2, w - HLINE_HANDLE_INSET), y: sp[0].y }] }
      case 'vline':
        return { sp, handles: [{ x: sp[0].x, y: h / 2 }] }
      case 'long':
      case 'short':
        if (sp.length < 3) return null
        return {
          sp,
          handles: [
            { x: sp[0].x, y: sp[0].y },
            { x: sp[0].x, y: sp[1].y },
            { x: sp[0].x, y: sp[2].y },
            { x: sp[1].x, y: sp[0].y },
          ],
        }
      default:
        return { sp, handles: sp }
    }
  }

  // ---------- события ----------

  /** overlay — прозрачный слой над областью цены; активен, пока выбран инструмент рисования */
  bind(overlay: HTMLElement) {
    this.overlay = overlay
    const el = this.host.el
    const rel = (e: PointerEvent): XY => {
      const r = el.getBoundingClientRect()
      return { x: e.clientX - r.left, y: e.clientY - r.top }
    }
    const on = <K extends keyof HTMLElementEventMap>(
      target: HTMLElement | Window,
      type: K,
      fn: (e: HTMLElementEventMap[K]) => void,
      opts?: AddEventListenerOptions,
    ) => {
      target.addEventListener(type, fn as EventListener, opts)
      this.offs.push(() => target.removeEventListener(type, fn as EventListener, opts))
    }

    // режим рисования
    on(overlay, 'pointerdown', (e) => {
      if (e.button > 0) return
      this.coarse = e.pointerType !== 'mouse'
      overlay.setPointerCapture(e.pointerId)
      const p = rel(e)
      this.toolDown(p.x, p.y)
    })
    on(overlay, 'pointermove', (e) => {
      const p = rel(e)
      this.toolMove(p.x, p.y, e.pointerType === 'mouse')
    })
    on(overlay, 'pointerup', (e) => {
      const p = rel(e)
      this.toolUp(p.x, p.y)
    })
    on(overlay, 'pointercancel', () => this.cancelDraft())
    on(overlay, 'pointerleave', () => this.host.chart.clearCrosshairPosition())

    // обычный режим: выбор и перетаскивание готовых рисунков.
    // capture — чтобы успеть отключить прокрутку графика до того, как он сам обработает нажатие
    on(
      el,
      'pointerdown',
      (e) => {
        if (app.tool !== 'cursor' || e.button > 0) return
        const p = rel(e)
        this.coarse = e.pointerType !== 'mouse'
        this.idleDown(p.x, p.y, this.coarse ? 14 : 6, e.shiftKey, e.ctrlKey || e.metaKey, this.coarse)
      },
      { capture: true },
    )
    on(el, 'pointermove', (e) => {
      if (e.pointerType !== 'mouse' || app.tool !== 'cursor' || this.drag) return
      const p = rel(e)
      const hit = this.hit(p.x, p.y, 6)
      const id = hit?.d.id ?? null
      // маркеры видны при наведении, и рисунок можно тянуть сразу, не выбирая его заранее
      const cur = hit && hit.handle >= 0 ? this.handleCursor(hit.d, hit.handle) : hit ? 'move' : ''
      if (cur !== this.hoverCursor) {
        this.hoverCursor = cur
        el.dataset.cursor = cur
      }
      if (id !== this.hoverId) {
        this.hoverId = id
        el.classList.toggle('over-drawing', !!id)
        this.redraw()
      }
    })
    // перекрестие с магнитом: библиотека двигает перекрестие по mousemove (он приходит после
    // pointermove) в своих элементах внутри окна — наш обработчик на окне срабатывает следом
    on(el, 'mousemove', (e) => {
      if (!app.crossMagnet || app.tool !== 'cursor' || this.drag) return
      const p = rel(e as unknown as PointerEvent)
      this.snapCrosshair(p.x, p.y)
    })
    // указатель ушёл из окна — рисунок под ним больше не «наведён», маркеры и подписи прячем
    on(el, 'pointerleave', () => this.clearHover())
    on(el, 'dblclick', (e) => {
      if (app.tool !== 'cursor') return
      const r = el.getBoundingClientRect()
      const h = this.hit(e.clientX - r.left, e.clientY - r.top, 6)
      if (h?.d.type === 'text') this.editText(h.d)
    })
    // Shift отслеживаем и по клавиатуре: нажали посреди перетаскивания — магнит выключается сразу
    const onShift = (e: KeyboardEvent | PointerEvent) => {
      this.shiftHeld = e.shiftKey
    }
    on(window, 'keydown', onShift as (e: Event) => void)
    on(window, 'keyup', onShift as (e: Event) => void)
    on(window, 'pointerdown', onShift as (e: Event) => void, { capture: true })
    on(window, 'blur', () => (this.shiftHeld = false))
    on(window, 'pointermove', (e) => {
      if (!this.drag) return
      const p = rel(e as PointerEvent)
      this.dragMove(p.x, p.y)
    })
    on(window, 'pointerup', (e) => {
      const t = this.tap
      this.tap = null
      if (t) {
        // палец почти не сдвинулся и не задержался — это касание: выбираем рисунок
        const p = rel(e as PointerEvent)
        if (Math.hypot(p.x - t.x, p.y - t.y) <= 10 && Date.now() - t.at < 600 && this.list.some((d) => d.id === t.id)) {
          selection.value = { pane: this.host.paneIndex, id: t.id }
          this.redraw()
        }
      }
      this.dragEnd()
    })
    on(window, 'pointercancel', () => {
      this.tap = null
      this.dragEnd()
    })
  }

  private clearHover() {
    if (this.drag || (!this.hoverId && !this.hoverCursor)) return
    this.hoverCursor = ''
    this.host.el.dataset.cursor = ''
    this.host.el.classList.remove('over-drawing')
    if (this.hoverId) {
      this.hoverId = null
      this.redraw()
    }
  }

  /** Подгоняет слой рисования под панели графика — область цены и панели индикаторов (без шкал) */
  layoutOverlay() {
    if (!this.overlay) return
    const n = this.host.chart.panes().length
    this.overlay.style.width = this.host.chart.paneSize(0).width + 'px'
    this.overlay.style.height = this.paneTop(n - 1) + this.host.chart.paneSize(n - 1).height + 'px'
  }

  destroy() {
    this.offs.forEach((off) => off())
    this.offs = []
  }

  private lockScroll(on: boolean) {
    if (this.scrollLocked === on) return
    this.scrollLocked = on
    this.host.chart.applyOptions({ handleScroll: !on, handleScale: !on })
  }

  /** ind — тип индикатора, в панели которого рисунок; без него — область цены */
  private newDrawing(type: DrawingType, pts: Pt[], ind = ''): Drawing {
    const st = styleFor(type)
    const d: Drawing = { id: uid(), type, pts, color: st.color, width: st.width, dash: st.dash }
    if (ind) d.ind = ind
    // видимость, сохранённая для инструмента кнопкой «по умолчанию»
    const tf = this.host.tfSec()
    if (st.vis === 'tf') d.tfs = [tf]
    // набор интервалов; тот, где рисуют, в него входит всегда — иначе рисунок пропал бы сразу
    else if (st.tfs?.length) d.tfs = [...new Set([...st.tfs, tf])].sort((a, b) => a - b)
    else if (st.vis && st.vis !== defaultVisibility(type)) d.vis = st.vis
    return d
  }

  /**
   * Позиция по умолчанию: стоп — 10% дневного ATR, цель — вчетверо дальше, ширина ~15% видимых свечей.
   * Пока ATR неизвестен, цель ставится на ~12% высоты экрана от входа.
   */
  private newPosition(type: 'long' | 'short', entry: Pt, x: number): Drawing {
    const sign = type === 'long' ? 1 : -1
    const size = this.host.chart.paneSize(0)
    const atr = this.host.atr()
    let stopDist: number
    if (atr) stopDist = atr * STOP_ATR
    else {
      const top = this.host.series().coordinateToPrice(0) as number | null
      const bottom = this.host.series().coordinateToPrice(size.height) as number | null
      stopDist = (top != null && bottom != null ? Math.abs(top - bottom) * 0.12 : entry.p * 0.01) / app.posRR
    }
    const round = (v: number) => +v.toFixed(this.host.precision())
    const right = this.toPoint(x + Math.max(60, size.width * 0.15), 0, 0)
    const t2 = Math.max(right?.t ?? 0, entry.t + this.host.tfSec())
    return this.newDrawing(type, [entry, { t: t2, p: round(entry.p + sign * stopDist * app.posRR) }, { t: entry.t, p: round(entry.p - sign * stopDist) }])
  }

  /** Поверхность и вертикаль внутри неё для точки окна: у начатой фигуры — её поверхность, даже если указатель ушёл за край */
  private placeAt(x: number, y: number): { s: Surface; y: number } | null {
    const s = this.draft ? this.surfaceOf(this.draft) : null
    return s ? { s, y: y - this.paneTop(s.pane) } : this.surfaceAt(x, y)
  }

  private toolDown(x: number, y: number) {
    const tool = app.tool
    if (tool === 'cursor') return
    const at = this.placeAt(x, y)
    if (!at) return
    // позиция — про цену инструмента: в панели индикатора её не ставим
    if (at.s.key && !this.draft && isPosition(tool)) return
    this.within(at.s, () => {
      if (tool === 'brush') {
        const pt = this.freePoint(x, at.y)
        if (!pt) return
        this.measure = null
        this.draft = this.newDrawing('brush', [pt], at.s.key)
        this.downAt = { x, y }
        this.pressing = true
        this.redraw()
        return
      }
      const pt = this.toPoint(x, at.y, this.snapRadius(app.magnet, tool === 'measure'))
      if (!pt) return
      this.measure = null
      if (this.draft) {
        // второй щелчок завершает фигуру
        this.draft.pts[1] = pt
        this.commit()
        return
      }
      if (tool === 'text') {
        // текст вводится в отдельном окне; рисунок появится после подтверждения
        app.tool = 'cursor'
        app.textEdit = { pane: this.host.paneIndex, id: null, pt, text: '', ...(at.s.key ? { ind: at.s.key } : {}) }
        return
      }
      if (tool === 'long' || tool === 'short') this.draft = this.newPosition(tool, pt, x)
      else this.draft = this.newDrawing(tool, isSingle(tool) ? [pt] : [pt, { ...pt }], at.s.key)
      this.downAt = { x, y }
      this.pressing = true
      this.redraw()
    })
  }

  private toolMove(x: number, y: number, isMouse: boolean) {
    const at = this.placeAt(x, y)
    if (!at) {
      if (isMouse) this.host.chart.clearCrosshairPosition()
      return
    }
    this.within(at.s, () => this.toolMoveIn(x, at.y, isMouse))
  }

  private toolMoveIn(x: number, y: number, isMouse: boolean) {
    if (app.tool === 'brush' || this.draft?.type === 'brush') {
      const d = this.draft
      if (!d || !this.pressing) {
        if (isMouse) {
          // перекрестие — на свече под курсором, как у других инструментов (без магнита)
          const pt = this.toPoint(x, y, 0)
          if (pt) this.syncCrosshair(pt)
        }
        return
      }
      const last = this.toScreen(d.pts[d.pts.length - 1], true)
      if (last && Math.hypot(x - last.x, y - last.y) < BRUSH_STEP) return
      const pt = this.freePoint(x, y)
      if (pt) d.pts.push(pt)
      this.redraw()
      return
    }
    const pt = this.toPoint(x, y, this.snapRadius(app.magnet, app.tool === 'measure' || this.draft?.type === 'measure'))
    if (!pt) return
    if (isMouse) this.syncCrosshair(pt)
    const d = this.draft
    if (!d) return
    if (isPosition(d.type)) {
      // протяжка задаёт цель и правый край; стоп — вчетверо ближе цели
      if (this.pressing && Math.hypot(x - this.downAt.x, y + this.paneTop(this.sf.pane) - this.downAt.y) > 8) {
        const sign = d.type === 'long' ? 1 : -1
        const round = (v: number) => +v.toFixed(this.host.precision())
        const dist = Math.max(Math.abs(pt.p - d.pts[0].p), 1 / 10 ** this.host.precision())
        d.pts[1] = { t: Math.max(pt.t, d.pts[0].t + this.host.tfSec()), p: round(d.pts[0].p + sign * dist) }
        d.pts[2].p = round(d.pts[0].p - (sign * dist) / app.posRR)
      }
    } else if (isSingle(d.type)) {
      if (this.pressing) d.pts[0] = pt
    } else if (this.pressing || isMouse) {
      d.pts[1] = pt
    }
    this.redraw()
  }

  private toolUp(x: number, y: number) {
    this.lockScroll(false)
    if (!this.pressing) return
    this.pressing = false
    const d = this.draft
    if (!d) return
    if (d.type === 'brush') {
      // щелчок без движения — не рисунок
      if (d.pts.length > 1) this.commit()
      else this.cancelDraft()
      return
    }
    // протянули — фигура готова; просто щёлкнули — ждём второй щелчок
    if (isSingle(d.type) || isPosition(d.type) || Math.hypot(x - this.downAt.x, y - this.downAt.y) > 8) this.commit()
  }

  private commit() {
    const d = this.draft
    this.draft = null
    this.pressing = false
    if (!d) return
    if (d.type === 'brush') {
      // лишние точки не нужны ни в хранилище, ни в истории отмены
      const surface = this.surfaceOf(d)
      if (surface)
        this.within(surface, () => {
          const sp = d.pts.map((p) => this.toScreen(p, true))
          if (sp.every(Boolean)) d.pts = simplifyPath(sp as XY[], BRUSH_TOLERANCE).map((i) => d.pts[i])
        })
      checkpoint()
      this.list.push(d)
      // карандаш остаётся в руке: можно рисовать следующий штрих; выход — Esc или курсор
      this.redraw()
      return
    }
    if (d.type === 'measure') {
      this.measure = d
    } else {
      checkpoint()
      this.list.push(d)
      selection.value = { pane: this.host.paneIndex, id: d.id }
    }
    app.tool = 'cursor'
    this.host.chart.clearCrosshairPosition()
    this.redraw()
  }

  cancelDraft() {
    this.lockScroll(false)
    if (!this.draft && !this.pressing) return
    this.draft = null
    this.pressing = false
    this.redraw()
  }

  /**
   * Перекрестие с магнитом: горизонтальная линия притягивается к цене свечи под курсором —
   * на шкале видна точная цена хая, лоя, открытия или закрытия. Сила — как у магнита рисования;
   * при выключенном магните перекрестие притягивается как слабым. Библиотека ставит перекрестие
   * по мыши раньше (её обработчики глубже в разметке), здесь его поправляем.
   */
  private snapCrosshair(x: number, y: number) {
    const at = this.surfaceAt(x, y)
    if (!at) return
    const { s } = at
    const raw = s.series.coordinateToPrice(at.y) as number | null
    const pt = this.within(s, () => this.toPoint(x, at.y, this.snapRadius(app.magnet === 'off' ? 'weak' : app.magnet)))
    if (!pt || raw == null) return
    const bars = this.host.bars()
    const n = bars.length
    // правее последней свечи притягивать не к чему — там остаётся обычное перекрестие
    if (!n || pt.t < bars[0].time || pt.t > bars[n - 1].time) return
    if (pt.p === +raw.toFixed(s.precision)) return
    this.host.chart.setCrosshairPosition(pt.p, (pt.t + this.host.tz()) as Time, s.series)
  }

  /** Убирает линейку с графика; true — она была */
  clearMeasure(): boolean {
    if (!this.measure && this.draft?.type !== 'measure') return false
    this.measure = null
    if (this.draft?.type === 'measure') this.cancelDraft()
    this.redraw()
    return true
  }

  private syncCrosshair(pt: Pt) {
    const bars = this.host.bars()
    const n = bars.length
    if (!n || pt.t < bars[0].time || pt.t > bars[n - 1].time) {
      this.host.chart.clearCrosshairPosition()
      return
    }
    this.host.chart.setCrosshairPosition(pt.p, (pt.t + this.host.tz()) as Time, this.sf.series)
  }

  private idleDown(x: number, y: number, tol: number, shift: boolean, ctrl: boolean, touch = false) {
    this.tap = null
    if (this.measure) {
      this.measure = null
      this.redraw()
    }
    const at = this.surfaceAt(x, y)
    if (!at) return
    // Shift на рисунке — тянуть его без магнита; Shift+щелчок по пустому месту — линейка
    if (shift && !this.hit(x, y, tol)) {
      // линейка: первая точка здесь, вторая — следующим щелчком
      const pt = this.within(at.s, () => this.toPoint(x, at.y, this.snapRadius(app.magnet, true)))
      if (!pt) return
      this.lockScroll(true)
      window.addEventListener('pointerup', () => this.lockScroll(false), { once: true })
      app.tool = 'measure'
      learn('ruler')
      this.draft = this.newDrawing('measure', [pt, { ...pt }], at.s.key)
      this.redraw()
      return
    }
    const h = this.hit(x, y, tol)
    if (!h) {
      // щелчок мимо рисунков снимает выбор, даже если рисунок выбран в другом окне
      if (selection.value) selection.value = null
      return
    }
    if (touch && h.d.id !== this.selectedId.value) {
      // Палец на рисунке, который не выбран: чаще всего так начинают прокрутку графика.
      // Рисунок не двигаем; выберем его, если палец поднимется на том же месте.
      this.tap = { id: h.d.id, x, y, at: Date.now() }
      return
    }
    selection.value = { pane: this.host.paneIndex, id: h.d.id }
    const ly = y - this.paneTop(h.s.pane)
    const size = this.host.chart.paneSize(h.s.pane)
    const orig = this.within(h.s, () => this.geometry(h.d, size.width, size.height))?.sp ?? h.d.pts.map(() => ({ x, y: ly }))
    // с зажатым Ctrl тянется копия: оригинал остаётся на месте
    const rr = isPosition(h.d.type) && app.rrLock ? riskReward(h.d) : 0
    this.drag = { d: h.d, s: h.s, handle: ctrl ? -1 : h.handle, start: { x, y: ly }, orig, moved: false, copy: ctrl, rr }
    this.lockScroll(true)
    this.redraw()
  }

  private dragMove(x: number, y: number) {
    const g = this.drag
    if (!g) return
    this.within(g.s, () => this.dragMoveIn(g, x, y - this.paneTop(g.s.pane)))
  }

  private dragMoveIn(g: Drag, x: number, y: number) {
    const dx = x - g.start.x
    const dy = y - g.start.y
    if (!g.moved) {
      if (Math.hypot(dx, dy) < 3) return
      g.moved = true
      checkpoint()
      if (this.shiftHeld) learn('no-magnet')
      if (g.copy) {
        learn('copy-drag')
        const clone: Drawing = { ...JSON.parse(JSON.stringify(g.d)), id: uid() }
        this.list.push(clone)
        g.d = this.list[this.list.length - 1]
        selection.value = { pane: this.host.paneIndex, id: clone.id }
      }
    }
    // позиции тоже притягиваются: вход, стоп, тейк — к ценам свечи под курсором (Shift — без магнита)
    const magnet = this.snapRadius()
    if (g.d.pin) {
      // закреплённый текст двигается по экрану, а не по времени и цене
      const size = this.size()
      const clamp = (v: number) => Math.min(0.97, Math.max(0, v))
      g.d.pin = { x: clamp((g.orig[0].x + dx) / size.width), y: clamp((g.orig[0].y + dy) / size.height) }
    } else if (g.handle >= 0) {
      const pt = this.toPoint(x, y, magnet)
      if (pt) {
        if (isPosition(g.d.type)) movePositionHandle(g.d, g.handle, pt, 1 / 10 ** this.host.precision(), this.host.tfSec(), g.rr)
        else g.d.pts[g.handle] = pt
      }
    } else if (g.d.type === 'hline' || g.d.type === 'hray') {
      // уровень тянут за любое место: магнит ищет цены той свечи, что под курсором,
      // а не той, где когда-то поставили точку линии (она может быть далеко за экраном)
      const snap = this.toPoint(x, g.orig[0].y + dy, magnet)
      const own = g.d.type === 'hray' ? this.toPoint(g.orig[0].x + dx, g.orig[0].y + dy, 0) : null
      if (snap) g.d.pts[0] = { t: own?.t ?? g.d.pts[0].t, p: snap.p }
    } else if (g.d.type === 'brush') {
      // штрих двигается целиком, без магнита — иначе каждая точка прилипла бы к своей свече
      g.orig.forEach((o, i) => {
        const pt = this.freePoint(o.x + dx, o.y + dy)
        if (pt) g.d.pts[i] = pt
      })
    } else {
      g.orig.forEach((o, i) => {
        const pt = this.toPoint(o.x + dx, o.y + dy, magnet)
        if (pt) g.d.pts[i] = pt
      })
    }
    this.redraw()
  }

  private dragEnd() {
    if (!this.drag) return
    this.drag = null
    this.lockScroll(false)
  }

  // ---------- действия ----------

  selected(): Drawing | null {
    const id = this.selectedId.value
    return id ? (this.list.find((d) => d.id === id) ?? null) : null
  }

  setStyle(patch: Partial<Pick<Drawing, 'color' | 'width' | 'dash' | 'text'>>) {
    const d = this.selected()
    if (!d) return
    checkpoint()
    Object.assign(d, patch)
    if (!d.text) delete d.text
    this.redraw()
  }

  /** Длина свечи графика, сек */
  tfSec(): number {
    return this.host.tfSec()
  }

  /** Видимость выбранного рисунка набором интервалов (длины свечей, сек); пустой набор не принимается */
  setTfs(set: number[]) {
    const d = this.selected()
    if (!d || !set.length) return
    checkpoint()
    setVisibleTfs(d, set)
    this.redraw()
  }

  /** Курсор над маркером: у позиции стоп и цель двигаются по вертикали, правый край — по горизонтали */
  private handleCursor(d: Drawing, handle: number): string {
    if (isPosition(d.type)) return handle === 0 ? 'move' : handle === 3 ? 'ew-resize' : 'ns-resize'
    if (d.type === 'hline' || d.type === 'hray') return 'ns-resize'
    if (d.type === 'vline') return 'ew-resize'
    return 'grab'
  }

  /** Сдвиг выбранного рисунка клавишами: на свечи по времени и на шаги цены по вертикали */
  nudge(bars: number, ticks: number): boolean {
    const d = this.selected()
    const s = d && this.surfaceOf(d)
    if (!d || !s) return false
    return this.within(s, () => this.nudgeIn(d, bars, ticks))
  }

  private nudgeIn(d: Drawing, bars: number, ticks: number): boolean {
    checkpoint()
    const prec = this.sf.precision
    const tick = 1 / 10 ** prec
    // по времени рисунок встаёт на границу свечи: сдвиг с 17:12 влево даёт 17:10, а не 17:07
    const tf = this.host.tfSec()
    const t0 = d.pts[0]?.t ?? 0
    const snapped = bars > 0 ? Math.floor(t0 / tf) * tf + bars * tf : bars < 0 ? Math.ceil(t0 / tf) * tf + bars * tf : t0
    const dt = snapped - t0
    if (d.pin) {
      // закреплённый текст сдвигается по экрану: шаг — 4 пикселя
      const size = this.size()
      d.pin = { x: d.pin.x + (bars * 4) / size.width, y: d.pin.y - (ticks * 4) / size.height }
    } else d.pts = d.pts.map((p) => ({ t: p.t + dt, p: +(p.p + ticks * tick).toFixed(prec) }))
    this.redraw()
    return true
  }

  /** Цены точек выбранного рисунка числами (линии, прямоугольник, Фибоначчи): index — номер точки */
  setPointPrice(index: number, price: number): boolean {
    const d = this.selected()
    if (!d || isPosition(d.type) || d.pin || !(price > 0) || !d.pts[index]) return false
    if (d.pts[index].p === price) return true
    checkpoint()
    d.pts = d.pts.map((pt, i) => (i === index ? { t: pt.t, p: price } : pt))
    this.redraw()
    return true
  }

  /** Вход, стоп и цель выбранной позиции числами. false — значения несовместимы */
  setPosition(entry: number, stop: number, target: number): boolean {
    const d = this.selected()
    if (!d || !isPosition(d.type)) return false
    const copy: Drawing = JSON.parse(JSON.stringify(d))
    if (!setPositionPrices(copy, entry, stop, target)) return false
    checkpoint()
    setPositionPrices(d, entry, stop, target)
    this.redraw()
    return true
  }

  /** Раскладывает цены из текста сделки по выбранной позиции. Недостающие значения остаются прежними */
  applySignal(sig: Signal): boolean {
    const d = this.selected()
    if (!d || !isPosition(d.type)) return false
    return this.setPosition(sig.entry ?? d.pts[0].p, sig.stop ?? d.pts[2].p, sig.target ?? d.pts[1].p)
  }

  /** Текст для системного буфера при копировании: у позиции — её цены в формате сделки */
  copyText(): string {
    const d = this.selected()
    if (!d) return ''
    if (isPosition(d.type)) return formatSignal(this.host.symbol(), d.type as 'long' | 'short', d.pts[0].p, d.pts[2].p, d.pts[1].p, this.host.precision())
    return `tvx:${d.type}:${d.id}`
  }

  // ---------- текст ----------

  editText(d: Drawing) {
    app.textEdit = { pane: this.host.paneIndex, id: d.id, pt: null, text: d.text ?? '' }
  }

  /** Новый текст в точке графика; ind — тип индикатора, если текст ставят в его панель */
  addText(pt: Pt, text: string, ind = ''): Drawing | null {
    if (!text.trim()) return null
    const d: Drawing = { ...this.newDrawing('text', [pt], ind), text, size: 12 }
    checkpoint()
    this.list.push(d)
    selection.value = { pane: this.host.paneIndex, id: d.id }
    this.redraw()
    return d
  }

  /** Меняет текст рисунка; пустой текст удаляет рисунок */
  setText(id: string, text: string) {
    const i = this.list.findIndex((d) => d.id === id)
    if (i < 0) return
    checkpoint()
    if (text.trim()) this.list[i].text = text
    else {
      this.list.splice(i, 1)
      if (this.selectedId.value === id) selection.value = null
    }
    this.redraw()
  }

  /** Закрепляет текст на экране или возвращает привязку к времени и цене — не сдвигая его с места */
  togglePin() {
    const d = this.selected()
    const s = d && this.surfaceOf(d)
    if (!d || !s || d.type !== 'text') return
    this.within(s, () => {
      const size = this.size()
      const at = this.geometry(d, size.width, size.height)?.sp[0]
      if (!at) return
      checkpoint()
      if (d.pin) {
        const pt = this.toPoint(at.x, at.y, 0)
        if (pt) d.pts = [pt]
        delete d.pin
      } else d.pin = { x: at.x / size.width, y: at.y / size.height }
    })
    this.redraw()
  }

  setTextStyle(patch: { size?: number; bg?: boolean; color?: string }) {
    const d = this.selected()
    if (!d) return
    checkpoint()
    Object.assign(d, patch)
    this.redraw()
  }

  /**
   * Заметка из чеклиста: одна на инструмент. Есть — обновляется на месте, нет — ставится
   * в левый верхний угол видимой части графика. Пустой текст убирает заметку.
   */
  upsertNote(text: string): boolean {
    const i = this.list.findIndex((d) => d.note)
    if (!text.trim()) {
      if (i < 0) return false
      checkpoint()
      this.list.splice(i, 1)
      this.redraw()
      return true
    }
    checkpoint()
    if (i >= 0) this.list[i].text = text
    else {
      // заметка закреплена в левом верхнем углу окна, под легендой
      const size = this.host.chart.paneSize(0)
      const legend = this.host.el.parentElement?.querySelector<HTMLElement>('.legend')
      const top = (legend?.offsetHeight ?? 56) + 14
      const pt = this.toPoint(14, top, 0) ?? { t: 0, p: 0 }
      const base = this.newDrawing('text', [pt])
      // заметка видна на всех внутридневных интервалах, что бы ни было задано для обычного текста
      delete base.tfs
      this.list.push({
        ...base,
        text,
        size: 12,
        bg: true,
        note: true,
        vis: 'intraday',
        pin: { x: 14 / Math.max(size.width, 200), y: Math.min(0.6, top / Math.max(size.height, 200)) },
      })
    }
    this.redraw()
    return true
  }

  /** Запоминает стиль выбранного рисунка как стиль по умолчанию для этого инструмента */
  saveAsDefault() {
    const d = this.selected()
    if (!d) return
    const style: DrawStyle = { color: d.color, width: d.width ?? 1, dash: d.dash ?? 'solid' }
    // один интервал — «где нарисовали», несколько — этот набор, иначе — группа
    if (d.tfs?.length === 1) style.vis = 'tf'
    else if (d.tfs?.length) style.tfs = d.tfs
    else style.vis = d.vis ?? defaultVisibility(d.type)
    setDefaultStyle(d.type, style)
  }

  removeSelected() {
    const id = this.selectedId.value
    if (!id) return
    const i = this.list.findIndex((d) => d.id === id)
    if (i >= 0) {
      checkpoint()
      this.list.splice(i, 1)
    }
    selection.value = null
    this.redraw()
  }

  copySelected(): boolean {
    const d = this.selected()
    if (!d) return false
    clipboard.item = JSON.parse(JSON.stringify(d))
    clipboard.text = this.copyText()
    return true
  }

  /** Вставляет скопированный рисунок со сдвигом на несколько свечей вправо */
  paste(): boolean {
    const src = clipboard.item
    // рисунок из панели индикатора вставляется только туда, где этот индикатор есть
    if (!src || !this.surfaceOf(src)) return false
    const shift = this.host.tfSec() * 3
    const d: Drawing = { ...JSON.parse(JSON.stringify(src)), id: uid() }
    d.pts = d.pts.map((p) => ({ t: p.t + shift, p: p.p }))
    if (d.pin) d.pin = { x: d.pin.x + 0.02, y: d.pin.y + 0.04 }
    // рисунок «только своего интервала» вставили на другом — он становится рисунком этого интервала
    if (d.tfs?.length && !d.tfs.includes(this.host.tfSec())) d.tfs = [this.host.tfSec()]
    // копия заметки чеклиста — обычный текст: заметка у инструмента одна
    delete d.note
    checkpoint()
    this.list.push(d)
    selection.value = { pane: this.host.paneIndex, id: d.id }
    this.redraw()
    return true
  }

  /** Горизонтальная линия на заданной цене (из контекстного меню) */
  addHLine(price: number) {
    const bars = this.host.bars()
    if (!bars.length) return
    checkpoint()
    this.list.push(this.newDrawing('hline', [{ t: bars[bars.length - 1].time, p: price }]))
    this.redraw()
  }

  // ---------- попадание ----------

  /**
   * Что под указателем. Выбранный рисунок важнее остальных: его маркеры проверяются первыми,
   * а сам он — раньше линий, идущих через весь экран. Иначе позицию, вход которой стоит на уровне,
   * не взять ни за край, ни за линию входа: уровень перехватывал бы каждое нажатие.
   * Маркеры невыбранных рисунков тоже ловятся — их показывают при наведении, и тянуть можно сразу.
   */
  private hit(x: number, y: number, tol: number): { d: Drawing; s: Surface; handle: number } | null {
    if (app.drawingsHidden) return null
    const at = this.surfaceAt(x, y)
    if (!at) return null
    const h = this.within(at.s, () => this.hitIn(at.s, x, at.y, tol))
    return h && { ...h, s: at.s }
  }

  /** Попадание среди рисунков поверхности s; y — внутри её панели */
  private hitIn(s: Surface, x: number, y: number, tol: number): { d: Drawing; handle: number } | null {
    const size = this.size()
    const sel = this.selected()
    const cur = sel && this.onSurface(sel, s) ? sel : null
    const curGeo = cur && this.shown(cur) ? this.geometry(cur, size.width, size.height) : null
    if (cur && curGeo && !isSingle(cur.type)) {
      const { handles } = curGeo
      for (let k = 0; k < handles.length; k++) if (onHandle(handles[k], x, y, tol)) return { d: cur, handle: k }
    }
    for (let i = this.list.length - 1; i >= 0; i--) {
      const d = this.list[i]
      if (!this.onSurface(d, s) || !this.shown(d)) continue
      const g = d === cur ? curGeo : this.geometry(d, size.width, size.height)
      if (!g) continue
      if (d !== cur && !isSingle(d.type)) {
        const k = g.handles.findIndex((p) => onHandle(p, x, y, tol))
        if (k >= 0) return { d, handle: k }
      }
      if (!this.bodyHit(d, g.sp, x, y, tol, size)) continue
      if (d !== cur && cur && curGeo && ENDLESS.has(d.type) && !ENDLESS.has(cur.type) && this.bodyHit(cur, curGeo.sp, x, y, tol, size)) return { d: cur, handle: -1 }
      return { d, handle: -1 }
    }
    return null
  }

  /** Попадает ли точка в сам рисунок (маркеры проверяются отдельно) */
  private bodyHit(d: Drawing, sp: XY[], x: number, y: number, tol: number, size: { width: number; height: number }): boolean {
    switch (d.type) {
      case 'hline':
        return Math.abs(y - sp[0].y) <= tol
      case 'vline':
        return Math.abs(x - sp[0].x) <= tol
      case 'hray':
        return Math.abs(y - sp[0].y) <= tol && x >= sp[0].x - tol
      case 'cross':
        return Math.abs(y - sp[0].y) <= tol || Math.abs(x - sp[0].x) <= tol
      case 'text': {
        const b = this.textBoxes.get(d.id)
        return !!b && x >= b.x - tol && x <= b.x + b.w + tol && y >= b.y - tol && y <= b.y + b.h + tol
      }
      case 'trend':
        return distToSegment(x, y, sp[0], sp[1]) <= tol
      case 'brush':
        return sp.some((p, i) => i > 0 && distToSegment(x, y, sp[i - 1], p) <= tol + (d.width ?? 1) / 2)
      case 'ray':
        return distToSegment(x, y, sp[0], rayEnd(sp[0], sp[1], size.width, size.height)) <= tol
      case 'rect':
      case 'fib':
        return this.inBox(x, y, sp[0], sp[1], tol)
      case 'long':
      case 'short':
        return this.inBox(x, y, { x: sp[0].x, y: sp[1].y }, { x: sp[1].x, y: sp[2].y }, tol)
    }
    return false
  }

  private inBox(x: number, y: number, a: XY, b: XY, tol: number): boolean {
    return x >= Math.min(a.x, b.x) - tol && x <= Math.max(a.x, b.x) + tol && y >= Math.min(a.y, b.y) - tol && y <= Math.max(a.y, b.y) + tol
  }

  // ---------- отрисовка ----------

  /** Отрисовка рисунков поверхности key в её панели (w×h) */
  private render(key: string, ctx: CanvasRenderingContext2D, w: number, h: number) {
    const s = key ? this.host.indSurfaces().find((x) => x.key === key) : this.mainSurface()
    if (s) this.within(s, () => this.renderIn(s, ctx, w, h))
  }

  private renderIn(s: Surface, ctx: CanvasRenderingContext2D, w: number, h: number) {
    const sel = this.selectedId.value
    const selected = this.selected()
    // место панели действий считает та поверхность, где выбранный рисунок
    const owner = selected ? this.onSurface(selected, s) || (!s.key && !this.surfaceOf(selected)) : !s.key
    let anchor: XY | null = null
    ctx.save()
    ctx.font = font()
    ctx.lineJoin = 'round'
    // сделки журнала видны и при скрытых рисунках: их включают и выключают панелью «Журнал»
    if (!s.key) for (const d of this.ghosts) this.drawOne(ctx, d, w, h, false, false)
    if (!app.drawingsHidden) {
      for (const d of this.list) {
        if (!this.onSurface(d, s) || !this.shown(d)) continue
        const pts = this.drawOne(ctx, d, w, h, d.id === this.hoverId, d.id === sel)
        if (d.id === sel && pts) anchor = { x: Math.min(...pts.map((p) => p.x)), y: Math.min(...pts.map((p) => p.y)) + this.paneTop(s.pane) }
      }
    }
    if (this.draft && this.onSurface(this.draft, s)) this.drawOne(ctx, this.draft, w, h, false, true)
    if (this.measure && this.onSurface(this.measure, s)) this.drawOne(ctx, this.measure, w, h, false, false)
    ctx.restore()
    if (!owner) return
    const prev = this.anchor.value
    if (anchor?.x !== prev?.x || anchor?.y !== prev?.y) {
      // панель действий — вне цикла отрисовки, чтобы не трогать DOM посреди кадра
      const next = anchor
      queueMicrotask(() => (this.anchor.value = next))
    }
  }

  /** Подпись в цветной плашке; x — центр плашки либо (left = true) её левый край, y — центр */
  private tag(ctx: CanvasRenderingContext2D, lines: string[], x: number, cy: number, bg: string, w: number, h: number, left = false) {
    const lh = Math.round(app.view.scaleFont * 1.36)
    const bw = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 14
    const bh = lines.length * lh + 6
    const bx = Math.max(2, Math.min(w - bw - 2, left ? x : x - bw / 2))
    const by = Math.max(2, Math.min(h - bh - 2, cy - bh / 2))
    ctx.fillStyle = bg
    ctx.beginPath()
    ctx.roundRect(bx, by, bw, bh, 4)
    ctx.fill()
    ctx.fillStyle = '#fff'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    lines.forEach((l, i) => ctx.fillText(l, bx + bw / 2, by + 3 + lh / 2 + i * lh))
  }

  private drawOne(ctx: CanvasRenderingContext2D, d: Drawing, w: number, h: number, hover: boolean, handles: boolean): XY[] | null {
    const g = this.geometry(d, w, h)
    if (!g) return null
    const { sp } = g
    const c = this.host.colors()
    const sf = this.sf
    const prec = sf.precision
    const width = (d.width ?? 1) + (hover ? 1 : 0)
    const dash = DASHES[d.dash ?? 'solid']
    ctx.strokeStyle = d.color
    ctx.fillStyle = d.color
    ctx.lineWidth = width
    ctx.setLineDash(dash)
    const line = (a: XY, b: XY) => {
      ctx.beginPath()
      ctx.moveTo(a.x, a.y)
      ctx.lineTo(b.x, b.y)
      ctx.stroke()
    }
    const label = (text: string, x: number, y: number, align: CanvasTextAlign = 'left') => {
      ctx.textAlign = align
      ctx.textBaseline = 'bottom'
      ctx.fillStyle = d.color
      ctx.fillText(text, x, y)
    }
    // координата тонкой линии — на середине пикселя, иначе она размывается
    const crisp = (v: number) => (width % 2 ? Math.round(v) + 0.5 : Math.round(v))

    switch (d.type) {
      case 'brush': {
        ctx.lineCap = 'round'
        ctx.beginPath()
        ctx.moveTo(sp[0].x, sp[0].y)
        // одна точка (только начали) — видна кружком
        if (sp.length === 1) ctx.lineTo(sp[0].x + 0.01, sp[0].y)
        for (let i = 1; i < sp.length; i++) ctx.lineTo(sp[i].x, sp[i].y)
        ctx.stroke()
        ctx.lineCap = 'butt'
        // у штриха нет маркеров; точки нужны, чтобы поставить панель действий у выбранного
        return sp
      }
      case 'trend':
        line(sp[0], sp[1])
        if (d.text) label(d.text, (sp[0].x + sp[1].x) / 2, (sp[0].y + sp[1].y) / 2 - 4, 'center')
        break
      case 'ray':
        line(sp[0], rayEnd(sp[0], sp[1], w, h))
        if (d.text) label(d.text, (sp[0].x + sp[1].x) / 2, (sp[0].y + sp[1].y) / 2 - 4, 'center')
        break
      case 'hline': {
        const y = crisp(sp[0].y)
        line({ x: 0, y }, { x: w, y })
        if (d.text) label(d.text, 8, y - 3)
        break
      }
      case 'hray': {
        const y = crisp(sp[0].y)
        line({ x: sp[0].x, y }, { x: w, y })
        if (d.text) label(d.text, Math.max(8, sp[0].x + 6), y - 3)
        break
      }
      case 'vline': {
        const x = crisp(sp[0].x)
        line({ x, y: 0 }, { x, y: h })
        break
      }
      case 'cross': {
        const x = crisp(sp[0].x)
        const y = crisp(sp[0].y)
        line({ x: 0, y }, { x: w, y })
        line({ x, y: 0 }, { x, y: h })
        break
      }
      case 'text': {
        // точка привязки — левый верхний угол текста
        const size = d.size ?? 12
        const lines = (d.text ?? '').split('\n')
        const lh = Math.round(size * 1.35)
        ctx.font = `${size}px -apple-system, "Segoe UI", Roboto, sans-serif`
        const tw = Math.max(...lines.map((l) => ctx.measureText(l).width), 8)
        const box = { x: sp[0].x - 5, y: sp[0].y - 4, w: tw + 10, h: lines.length * lh + 7 }
        this.textBoxes.set(d.id, box)
        ctx.setLineDash([])
        if (d.bg) {
          ctx.fillStyle = withAlpha(c.bg, 0.88)
          ctx.beginPath()
          ctx.roundRect(box.x, box.y, box.w, box.h, 4)
          ctx.fill()
          ctx.strokeStyle = withAlpha(d.color, 0.5)
          ctx.lineWidth = 1
          ctx.stroke()
        }
        if (hover || handles) {
          ctx.strokeStyle = d.color
          ctx.lineWidth = 1
          ctx.setLineDash([3, 3])
          ctx.strokeRect(box.x + 0.5, box.y + 0.5, box.w - 1, box.h - 1)
          ctx.setLineDash([])
        }
        ctx.fillStyle = d.color
        ctx.textAlign = 'left'
        ctx.textBaseline = 'top'
        lines.forEach((l, i) => ctx.fillText(l, sp[0].x, sp[0].y + i * lh))
        ctx.font = font()
        // маркеры тексту не нужны: его рамка и так показывает выделение
        return [{ x: box.x, y: box.y }]
      }
      case 'rect': {
        const x = Math.min(sp[0].x, sp[1].x)
        const y = Math.min(sp[0].y, sp[1].y)
        const rw = Math.abs(sp[1].x - sp[0].x)
        const rh = Math.abs(sp[1].y - sp[0].y)
        ctx.fillStyle = withAlpha(d.color, 0.12)
        ctx.fillRect(x, y, rw, rh)
        ctx.strokeRect(x, y, rw, rh)
        if (d.text) label(d.text, x + 4, y + 16)
        break
      }
      case 'fib': {
        const x0 = Math.min(sp[0].x, sp[1].x)
        const x1 = Math.max(sp[0].x, sp[1].x, x0 + 60)
        const p0 = d.pts[0].p
        const p1 = d.pts[1].p
        ctx.setLineDash([4, 4])
        ctx.lineWidth = 1
        ctx.strokeStyle = withAlpha(d.color, 0.6)
        line(sp[0], sp[1])
        ctx.setLineDash(dash)
        ctx.strokeStyle = d.color
        ctx.lineWidth = width
        for (const lvl of FIB_LEVELS) {
          // уровень 0 — в конечной точке, 1 — в начальной
          const price = p1 + (p0 - p1) * lvl
          const yy = sf.series.priceToCoordinate(price)
          if (yy == null) continue
          const y = crisp(yy)
          line({ x: x0, y }, { x: x1, y })
          label(`${lvl} (${sf.format(price)})`, x0 + 2, y - 2)
        }
        break
      }
      case 'long':
      case 'short': {
        const x1 = sp[0].x
        const x2 = Math.max(sp[1].x, x1 + 8)
        const yE = sp[0].y
        const yT = sp[1].y
        const yS = sp[2].y
        const entry = d.pts[0].p
        const target = d.pts[1].p
        const stop = d.pts[2].p
        ctx.setLineDash([])
        ctx.fillStyle = withAlpha(c.profit, hover || handles ? 0.26 : 0.18)
        ctx.fillRect(x1, Math.min(yE, yT), x2 - x1, Math.abs(yT - yE))
        ctx.fillStyle = withAlpha(c.loss, hover || handles ? 0.26 : 0.18)
        ctx.fillRect(x1, Math.min(yE, yS), x2 - x1, Math.abs(yS - yE))
        // Ход сделки: яркая область от исполнения входа до текущей цены (или до закрытия по стопу/цели)
        // и пунктир от точки входа к этой цене — видно, где сделка сейчас и чем закончилась.
        // Пока цена не дошла до входа, сделки нет и ход не рисуется.
        const bars = this.host.bars()
        const st = evaluatePosition(d, bars)
        if (st.status !== 'pending' && st.status !== 'missed') {
          const xf = Math.max(x1, this.xOf(st.fillTime) ?? x1)
          const xe = this.xOf(st.exitTime)
          const ye = sf.series.priceToCoordinate(st.exitPrice)
          if (xe != null && ye != null && xe >= xf) {
            const col = (d.type === 'long' ? st.exitPrice >= entry : st.exitPrice <= entry) ? c.profit : c.loss
            ctx.fillStyle = withAlpha(col, 0.32)
            ctx.fillRect(xf, Math.min(yE, ye), Math.max(1, xe - xf), Math.abs(ye - yE))
            ctx.strokeStyle = col
            ctx.lineWidth = 1
            ctx.setLineDash([4, 3])
            line({ x: xf, y: yE }, { x: xe, y: ye })
            ctx.setLineDash([])
          }
        }
        ctx.strokeStyle = c.text
        ctx.lineWidth = 1
        line({ x: x1, y: Math.round(yE) + 0.5 }, { x: x2, y: Math.round(yE) + 0.5 })
        // подписи — только у позиции в фокусе (выбранной или под указателем): остальные не закрывают свечи
        if (!hover && !handles) break
        const pct = (v: number) => fmtPct(entry ? ((v - entry) / entry) * 100 : 0)
        // расстояние от входа в пунктах — шагах цены инструмента, как в TradingView
        const points = (v: number) => t('{n} п.', { n: Math.round(Math.abs(v - entry) * 10 ** prec).toLocaleString(locale()) })
        const status =
          st.status === 'open'
            ? t('сейчас {r}', { r: fmtR(st.r) })
            : st.status === 'tp'
              ? t('тейк {r}', { r: fmtR(st.r) })
              : st.status === 'sl'
                ? t('стоп -1R')
                : st.status === 'closed'
                  ? t('закрыта {r}', { r: fmtR(st.r) })
                  : st.status === 'missed'
                    ? t('вход не исполнен')
                    : bars.length && bars[bars.length - 1].time >= d.pts[0].t
                      ? t('ждёт входа')
                      : ''
        const result = status ? ` · ${status}` : ''
        const size = positionSize(d, app.risk.deposit, app.risk.pct)
        const texts = [
          `${t('Цель')} ${fmtPrice(target, prec)} (${pct(target)}) · ${points(target)}${size ? ` · +${fmtUsd(size.risk * riskReward(d))}` : ''}`,
          `${t('Стоп')} ${fmtPrice(stop, prec)} (${pct(stop)}) · ${points(stop)}${size ? ` · −${fmtUsd(size.risk)}` : ''}`,
          `${d.type === 'long' ? t('Лонг') : t('Шорт')} ${fmtPrice(entry, prec)} · R/R ${riskReward(d).toFixed(2)}${result}`,
        ]
        // объём — второй строкой у входа, если в настройках задан депозит
        const entryLines = size ? [texts[2], `${t('Объём')} ${fmtQty(size.qty)} · ${fmtUsd(size.notional)}`] : [texts[2]]
        // узкая позиция: подписи не помещаются между маркерами — выносим их вправо от неё
        const outside = x2 - x1 < Math.max(...texts.map((t) => ctx.measureText(t).width)) + 40
        const x = outside ? x2 + 10 : (x1 + x2) / 2
        const up = d.type === 'long' ? -1 : 1
        // под указателем, но не выбрана — подписи чуть прозрачнее
        ctx.globalAlpha = handles ? 1 : 0.9
        // подписи цели и стопа — снаружи позиции, на полвысоты плашки от своей линии
        const off = Math.round(app.view.scaleFont * 1.2)
        this.tag(ctx, [texts[0]], x, yT + up * off, c.profit, w, h, outside)
        this.tag(ctx, [texts[1]], x, yS - up * off, c.loss, w, h, outside)
        this.tag(ctx, entryLines, x, yE, c.muted, w, h, outside)
        ctx.globalAlpha = 1
        break
      }
      case 'measure': {
        const up = d.pts[1].p >= d.pts[0].p
        const col = up ? c.profit : c.loss
        const x = Math.min(sp[0].x, sp[1].x)
        const y = Math.min(sp[0].y, sp[1].y)
        const rw = Math.abs(sp[1].x - sp[0].x)
        const rh = Math.abs(sp[1].y - sp[0].y)
        ctx.setLineDash([])
        ctx.fillStyle = withAlpha(col, 0.14)
        ctx.fillRect(x, y, rw, rh)
        ctx.strokeStyle = col
        ctx.lineWidth = 1
        const mx = x + rw / 2
        const my = y + rh / 2
        line({ x: mx, y: sp[0].y }, { x: mx, y: sp[1].y })
        line({ x: sp[0].x, y: my }, { x: sp[1].x, y: my })
        const diff = d.pts[1].p - d.pts[0].p
        const pct = d.pts[0].p ? (diff / d.pts[0].p) * 100 : 0
        const dt = d.pts[1].t - d.pts[0].t
        const nBars = Math.round(dt / this.host.tfSec())
        const span = `${t('{n} бар.', { n: nBars })}, ${fmtSpan(dt)}`
        let lines: string[]
        if (sf.key) {
          // в панели индикатора — разница значений индикатора: пункты и ATR цены тут ни при чём
          const from = Math.abs(d.pts[0].p)
          const sign = diff >= 0 ? '+' : '−'
          lines = [`${sign}${sf.format(Math.abs(diff))}${from ? ` (${fmtPct(pct)})` : ''}`, span]
        } else {
          // в пунктах (шагах цены) и в долях дневного ATR — удобно сравнивать расстояния до уровней
          const pts = t('{n} п.', { n: Math.round(Math.abs(diff) * 10 ** prec).toLocaleString(locale()) })
          const atr = this.host.atr()
          const inAtr = atr ? ` · ${(Math.abs(diff) / atr).toFixed(2)} ATR` : ''
          lines = [`${diff >= 0 ? '+' : ''}${fmtPrice(diff, prec)} (${fmtPct(pct)}) · ${pts}`, `${span}${inAtr}`]
        }
        this.tag(
          ctx,
          lines,
          mx,
          up ? y - 24 : y + rh + 24,
          col,
          w,
          h,
        )
        return sp
      }
    }

    // маркеры — у выбранного рисунка и у рисунка под указателем: за них можно тянуть сразу
    if (handles || hover) {
      ctx.setLineDash([])
      ctx.lineWidth = 1.5
      for (const p of g.handles) {
        // квадратные маркеры, как в TradingView; координаты — на середине пикселя, чтобы рамка была чёткой
        const x = Math.round(p.x - HANDLE) + 0.5
        const y = Math.round(p.y - HANDLE) + 0.5
        const side = Math.round(HANDLE * 2)
        ctx.beginPath()
        ctx.roundRect(x, y, side, side, 1.5)
        ctx.fillStyle = c.bg
        ctx.fill()
        ctx.strokeStyle = isPosition(d.type) ? c.text : d.color
        ctx.stroke()
      }
    }
    return g.handles
  }
}
