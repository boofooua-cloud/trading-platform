import {
  AreaSeries,
  BarSeries,
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  PriceScaleMode,
  createChart,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type MouseEventParams,
  type SeriesType,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts'
import { reactive, shallowRef } from 'vue'
import { EXCHANGE_NAMES, symbolKey, type Bar, type SymbolRef } from '../types'
import { adapters } from '../exchanges'
import { getTf, type Timeframe } from '../lib/timeframes'
import { locale, t } from '../lib/i18n'
import { setPrecision } from '../lib/format'
import { indicatorDef, resolveParams, toSource, type IndicatorDef, type IndicatorInstance, type Source } from '../lib/indicators'
import type { OiPoint } from '../exchanges/types'
import { app, paneCount, theme, type ChartType, type PaneState } from '../stores/app'
import { crosshairBus, dateFocus, timeBus } from '../stores/sync'
import { focusFraction } from '../lib/setup'
import { onWake } from '../lib/wake'
import { tzOffsetSec } from '../lib/timezone'
import { dayStats } from '../stores/atr'
import { clearView, getView, setView, takeForcedView, viewKey, type ChartView } from '../stores/views'
import { chartColors, withAlpha, type ChartColors } from './theme'
import { DrawingsLayer, type Surface } from './drawings'
import { countdownPrimitive } from './countdown'
import { heikinAshi, heikinBar, lowerBound } from './bars'

import { m1, sim, simNow } from '../stores/sim'
import { aggregate, bucketStart } from '../lib/replay'

export interface Legend {
  o: number
  h: number
  l: number
  c: number
  v: number
  chg: number
  chgPct: number
  up: boolean
  /** значения индикаторов по id экземпляра */
  ind: Record<string, number[]>
}

interface IndRuntime {
  inst: IndicatorInstance
  def: IndicatorDef
  params: Record<string, number>
  colors: string[]
  series: ISeriesApi<SeriesType>[]
  out: Float64Array[]
  /** номер панели графика; 0 — поверх свечей */
  pane: number
}

const INITIAL_BARS = 1000
/** как часто обновляется открытый интерес, мс */
const OI_POLL_MS = 60_000
/** сколько точек открытого интереса просим за раз, не больше */
const OI_MAX_POINTS = 1500
/** Как часто проверяем, не отстал ли график от времени */
const WATCH_MS = 15_000
/** Больше стольких свечей в памяти не держим: при догрузке дальний от экрана край отрезается */
const MAX_BARS = 30_000
/** Дальше стольких свечей от загруженного — не листаем подряд, а сразу загружаем окно вокруг даты */
const NEAR_BARS = 3000
/** пустых точек будущего: не меньше, с запасом до края экрана и не больше */
const FUTURE_MIN = 300
const FUTURE_MARGIN = 20
const FUTURE_MAX = 20_000
const FONT = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif'

const isOhlc = (t: ChartType) => t !== 'line' && t !== 'area'

/** Сохраняет холст как PNG с отметкой времени в имени файла */
/** Имя файла снимка: «HANAUSDT.P_2026-11-12_09-41-03» — тикер (у бессрочных фьючерсов с «.P»), дата и местное время */
export function snapshotName(ref: SymbolRef, at = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0')
  const date = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`
  const time = `${pad(at.getHours())}-${pad(at.getMinutes())}-${pad(at.getSeconds())}`
  return `${ref.symbol}${ref.market === 'futures' ? '.P' : ''}_${date}_${time}`
}

export function downloadCanvas(canvas: HTMLCanvasElement, name: string) {
  canvas.toBlob((blob) => {
    if (!blob) return
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = `${name}.png`
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 5000)
  })
}

export class ChartController {
  readonly chart: IChartApi
  readonly ui = reactive({
    loading: false,
    error: '',
    scrolledBack: false,
    lastTime: 0,
    precision: 2,
    /** верхняя граница каждой панели графика, px — чтобы подписи индикаторов стояли в своих панелях */
    paneTops: [0] as number[],
    /** id индикатора -> номер его панели (только для индикаторов в отдельных панелях) */
    indPane: {} as Record<string, number>,
    /** угол под ценовой шкалой и справа от шкалы времени, px — там кнопка часового пояса */
    corner: { w: 0, h: 0 },
  })
  readonly legend = shallowRef<Legend | null>(null)
  readonly draw: DrawingsLayer

  bars: Bar[] = []
  precision = 2
  tf: Timeframe

  private main!: ISeriesApi<SeriesType>
  /**
   * Невидимая серия из одних пустых точек времени правее последней свечи. Библиотека ставит
   * отметки шкалы времени (а с ними вертикальную сетку и подписи) только там, где есть точки
   * данных, — без них справа от текущей цены сетка обрывается. Пустые точки не двигают «текущий
   * момент» шкалы: отступ справа и прокрутка к последней свече считаются от настоящих свечей.
   */
  private future!: ISeriesApi<'Line'>
  /** до какого места сейчас достроены пустые точки: «последняя свеча|сдвиг пояса|сколько точек» */
  private futureSig = ''
  private futureCount = 0
  private futureRaf = 0
  /** открытый интерес текущего инструмента: точки по времени и для какого «инструмент|интервал» они */
  private oi: OiPoint[] = []
  private oiKey = ''
  private oiLoading = false
  private oiTimer = 0
  /** То, что показывает основная серия: сами свечи либо Хейкен Аши */
  private shown: Bar[] = []
  private tz = 0
  private inds: IndRuntime[] = []
  private token = 0
  private offLive: (() => void) | null = null
  private loadingMore = false
  private loadingNewer = false
  private refreshing = false
  private noMore = false
  /**
   * Загруженные свечи не доходят до сегодняшнего дня: график показывает «окно» в прошлом
   * (перешли к дате или долистали далеко назад). Поток свечей тогда не применяется, а при прокрутке
   * вправо окно догружается, пока не дойдёт до текущей свечи.
   */
  private detached = false
  /** номер загруженного окна: ответы, пришедшие для прежнего окна, отбрасываются */
  private win = 0
  /** синхронизация времени просит дальний момент: куда прыгнуть после текущего прыжка (undefined — никуда, null — к текущей цене) */
  private syncTarget: number | null | undefined = undefined
  private syncJumping = false
  /** пока вкладка была в фоне, пришли свечи, а график не перерисован */
  private hiddenDirty = false
  private hoverIdx = -1
  private legendRaf = 0
  private colors: ChartColors
  private alertLines: IPriceLine[] = []
  private alertPrices: { price: number; repeat?: boolean }[] = []
  private hasVolume = false
  /** когда поток свечей или запрос в последний раз принёс данные */
  private lastDataAt = 0
  private lastWatchAt = 0
  private watchTimer = 0
  /** повтор неудавшейся дозагрузки хвоста */
  private retryTimer = 0
  private retries = 0
  private offWake: () => void
  private disposed = false
  private resizeObs: ResizeObserver
  /** указатель пользователя сейчас над этой панелью — она источник синхронизации */
  private pointerInside = false
  /** индекс свечи, на которой стоит перекрестие, пришедшее из другой панели; -1 — нет */
  private syncIdx = -1
  /** время, к которому панель привязана синхронизацией, пока догружается история */
  private pendingSyncTime: number | null = null
  /** номер последней выполненной просьбы «показать дату» */
  private focusDone = 0
  /** инструмент, чьи свечи сейчас загружены (в настройках окна он может быть уже другим) */
  private loadedKey = ''
  /** вид графика в момент нажатия — чтобы понять, двигал ли его пользователь */
  private viewAtPress = ''
  private saveViewTimer = 0

  /** false — график для снимка вне экрана: свечи читаются один раз, без потока и самообновления */
  private live: boolean
  /** окно показывает симуляцию: свечи правее её момента не загружаются и не приходят */
  private simOn = false
  /** сколько последних свечей собрано симулятором из минутных (остальные — история до дня симуляции) */
  private simAggLen = 0
  /** дневные свечи от начала текущей недели или месяца до дня симуляции — для интервалов старше дня */
  private simPrefix: Bar[] = []

  constructor(
    private host: HTMLElement,
    private pane: PaneState,
    private paneIndex: number,
    opts: { live?: boolean } = {},
  ) {
    this.live = opts.live !== false
    const el = host
    this.tf = getTf(pane.tf)
    this.colors = chartColors(theme.value)
    const c = this.colors
    this.chart = createChart(el, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: c.bg },
        textColor: c.text,
        fontSize: app.view.scaleFont,
        fontFamily: FONT,
        panes: { separatorColor: c.border, separatorHoverColor: withAlpha(c.accent, 0.25), enableResize: true },
      },
      grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: c.cross, labelBackgroundColor: c.crossLabel, style: LineStyle.Dashed, width: 1 },
        horzLine: { color: c.cross, labelBackgroundColor: c.crossLabel, style: LineStyle.Dashed, width: 1 },
      },
      rightPriceScale: { borderColor: c.border },
      timeScale: {
        borderColor: c.border,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: app.view.marginRight,
        barSpacing: 8,
        minBarSpacing: 0.8,
        // правее последней свечи — пустые точки «будущего»; новая свеча встаёт на такую точку,
        // и без этого флага график не сдвигался бы за ней: свечи уезжали бы за правый край
        allowShiftVisibleRangeOnWhitespaceReplacement: true,
      },
      localization: { locale: locale() },
      kineticScroll: { touch: true, mouse: false },
    })

    this.draw = new DrawingsLayer({
      chart: this.chart,
      el,
      paneIndex,
      series: () => this.main,
      bars: () => this.bars,
      tfSec: () => this.tf.sec,
      tz: () => this.tz,
      precision: () => this.precision,
      symbol: () => this.pane.symbol.symbol,
      atr: () => dayStats[symbolKey(this.pane.symbol)]?.atr,
      colors: () => this.colors,
      timeToLogical: (t) => this.timeToLogical(t),
      logicalToTime: (l) => this.logicalToTime(l),
      indSurfaces: () => this.indSurfaces(),
    })

    this.createMain()
    this.future = this.chart.addSeries(
      LineSeries,
      { color: 'rgba(0,0,0,0)', lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false },
      0,
    )
    this.applyScale()
    this.syncIndicators()

    this.chart.subscribeCrosshairMove(this.onCrosshair)
    this.chart.timeScale().subscribeVisibleLogicalRangeChange(this.onRange)
    this.offWake = this.live ? onWake(this.onWake) : () => {}
    if (this.live) this.watchTimer = window.setInterval(this.watchStale, WATCH_MS)
    if (this.live) this.oiTimer = window.setInterval(() => this.loadOi(true), OI_POLL_MS)
    this.resizeObs = new ResizeObserver(() => requestAnimationFrame(() => this.onResize()))
    this.resizeObs.observe(el)
    // capture: колесо над ценовой шкалой перехватываем раньше, чем библиотека начнёт масштабировать время
    el.addEventListener('wheel', this.onWheel, { capture: true, passive: false })
    el.addEventListener('pointerenter', this.onPointerIn)
    el.addEventListener('pointerdown', this.onPointerIn)
    el.addEventListener('pointerleave', this.onPointerOut)
    el.addEventListener('pointerdown', this.onPress)
    window.addEventListener('pointerup', this.onRelease)
    window.addEventListener('pointercancel', this.onRelease)
    document.addEventListener('visibilitychange', this.onVisible)
  }

  /** Вкладка снова на экране: свечи, пришедшие в фоне, выводим одним разом */
  private onVisible = () => {
    if (document.visibilityState !== 'visible' || !this.hiddenDirty || this.disposed) return
    this.hiddenDirty = false
    this.setAll()
  }

  /** Включает автомасштаб цены; во время перетаскивания мышью — сразу после отпускания кнопки */
  private autoScaleOn() {
    if (this.mouseDown) {
      this.autoAfterRelease = true
      return
    }
    this.chart.priceScale('right', 0).setAutoScale(true)
  }

  // ---------- запоминание вида ----------

  private viewSignature(): string {
    const r = this.chart.timeScale().getVisibleLogicalRange()
    const scale = this.chart.priceScale('right', 0)
    const p = scale.options().autoScale ? null : scale.getVisibleRange()
    return JSON.stringify([r && [Math.round(r.from * 10), Math.round(r.to * 10)], p && [p.from, p.to]])
  }

  private onPress = (e: PointerEvent) => {
    this.viewAtPress = this.viewSignature()
    this.freezePriceScale(e)
  }

  /**
   * Перетаскивание мышью двигает график и по вертикали, как в TradingView. Библиотека двигает цену,
   * только когда автомасштаб выключен, — поэтому при нажатии он выключается с тем же диапазоном,
   * а при отпускании возвращается, если график по вертикали не сдвинули (клик, сдвиг по времени).
   */
  private frozenRange: { from: number; to: number } | null = null
  /** кнопка мыши нажата над графиком: библиотека, возможно, ведёт перетаскивание цены */
  private mouseDown = false
  /** пока кнопка была нажата, график сменил монету — автомасштаб включится после отпускания */
  private autoAfterRelease = false
  private freezePriceScale(e: PointerEvent) {
    this.frozenRange = null
    if (e.pointerType !== 'mouse' || e.button !== 0) return
    this.mouseDown = true
    const r = this.host.getBoundingClientRect()
    const x = e.clientX - r.left
    const y = e.clientY - r.top
    // только над основным графиком: шкалы и окна индикаторов ведут себя как раньше
    if (x > this.chart.paneSize(0).width || y > this.chart.paneSize(0).height) return
    const scale = this.chart.priceScale('right', 0)
    const range = scale.getVisibleRange()
    if (!scale.options().autoScale || !range || !(range.to > range.from)) return
    this.frozenRange = { from: range.from, to: range.to }
    scale.setAutoScale(false)
    scale.setVisibleRange(this.frozenRange)
  }
  private unfreezePriceScale() {
    const was = this.frozenRange
    this.frozenRange = null
    if (!was || this.disposed) return
    const scale = this.chart.priceScale('right', 0)
    if (scale.options().autoScale) return
    const now = scale.getVisibleRange()
    const h = was.to - was.from
    // сдвиг меньше 1,5% высоты — это дрожание руки при прокрутке по времени, а не перенос по вертикали
    if (!now || (Math.abs(now.from - was.from) < h * 0.015 && Math.abs(now.to - was.to) < h * 0.015)) scale.setAutoScale(true)
  }

  /**
   * Автомасштаб возвращаем только после того, как библиотека завершит перетаскивание (её mouseup идёт
   * после нашего pointerup). Иначе при включённом автомасштабе она не сбрасывает запомненное начало
   * перетаскивания, и следующее перетаскивание — уже на другой монете — уносит шкалу к старым ценам.
   */
  private onRelease = () => {
    if (!this.mouseDown && !this.frozenRange && !this.viewAtPress) return
    setTimeout(this.afterRelease, 0)
  }

  private afterRelease = () => {
    this.mouseDown = false
    if (this.disposed) return
    if (this.autoAfterRelease) {
      this.autoAfterRelease = false
      this.frozenRange = null
      this.chart.priceScale('right', 0).setAutoScale(true)
    } else this.unfreezePriceScale()
    if (!this.viewAtPress) return
    const before = this.viewAtPress
    this.viewAtPress = ''
    // после отпускания график ещё доезжает по инерции — сравниваем чуть позже
    setTimeout(() => {
      if (!this.disposed && this.viewSignature() !== before) this.scheduleSaveView()
    }, 60)
  }

  /** Вид меняли руками (мышь, палец, колесо, клавиши) — запоминаем его для этой монеты и интервала */
  private scheduleSaveView() {
    clearTimeout(this.saveViewTimer)
    const token = this.token
    this.saveViewTimer = window.setTimeout(() => {
      this.saveViewTimer = 0
      if (this.disposed || token !== this.token || !this.bars.length || this.ui.loading) return
      const ts = this.chart.timeScale()
      const r = ts.getVisibleLogicalRange()
      if (!r) return
      const scale = this.chart.priceScale('right', 0)
      const range = scale.options().autoScale ? null : scale.getVisibleRange()
      const offset = ts.scrollPosition()
      setView(viewKey(symbolKey(this.pane.symbol), this.tf.id), {
        spacing: ts.options().barSpacing,
        realtime: offset > -3 && !this.detached,
        offset,
        center: this.logicalToTime((r.from + r.to) / 2),
        price: range ? { from: range.from, to: range.to } : null,
        at: Date.now(),
      })
    }, 500)
  }

  /** Вид графика сейчас — для сцены: место задаётся моментом в центре, а не «у текущей цены» */
  currentView(): ChartView | null {
    const ts = this.chart.timeScale()
    const r = ts.getVisibleLogicalRange()
    if (!r || !this.bars.length) return null
    const scale = this.chart.priceScale('right', 0)
    const range = scale.options().autoScale ? null : scale.getVisibleRange()
    return {
      spacing: ts.options().barSpacing,
      realtime: false,
      offset: ts.scrollPosition(),
      center: this.logicalToTime((r.from + r.to) / 2),
      price: range ? { from: range.from, to: range.to } : null,
      at: Date.now(),
    }
  }

  /** Что сейчас видно в области цены: границы по времени (с) и по цене; null — свечей нет */
  visibleBox(): { t1: number; t2: number; p1: number; p2: number } | null {
    const r = this.chart.timeScale().getVisibleLogicalRange()
    if (!r || !this.bars.length) return null
    const a = this.priceAt(0)
    const b = this.priceAt(this.chart.paneSize(0).height)
    if (a == null || b == null) return null
    return { t1: this.logicalToTime(r.from), t2: this.logicalToTime(r.to), p1: Math.min(a, b), p2: Math.max(a, b) }
  }

  /** Ставит график в заданный вид; false — свечи ещё грузятся (вид применится после загрузки) */
  showView(): boolean {
    if (this.ui.loading || !this.bars.length || this.loadedKey !== symbolKey(this.pane.symbol)) return false
    const v = takeForcedView(this.paneIndex)
    if (v) {
      this.autoScaleOn()
      void this.restoreView(v)
    }
    return true
  }

  private async restoreView(v: ChartView) {
    const token = this.token
    const ts = this.chart.timeScale()
    ts.applyOptions({ barSpacing: v.spacing })
    if (v.realtime) ts.scrollToPosition(v.offset, false)
    else await this.goToTime(v.center, v.spacing)
    if (token !== this.token) return
    if (!v.price) {
      if (v.include?.length) this.includePrices(v.include, token)
      return
    }
    // если цена с тех пор ушла за сохранённый диапазон, оставляем автомасштаб — иначе её не будет видно
    const last = this.bars[this.bars.length - 1]?.close
    if (v.realtime && last !== undefined && (last < v.price.from || last > v.price.to)) return
    requestAnimationFrame(() => {
      if (token !== this.token) return
      const scale = this.chart.priceScale('right', 0)
      scale.setAutoScale(false)
      scale.setVisibleRange(v.price!)
    })
  }

  /** Расширяет шкалу цены так, чтобы на экране оказались и свечи, и заданные цены */
  private includePrices(prices: number[], token: number) {
    // автомасштаб подбирает диапазон по свечам на следующем кадре — расширяем уже его
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (token !== this.token || this.disposed) return
        const scale = this.chart.priceScale('right', 0)
        const r = scale.getVisibleRange()
        if (!r) return
        const lo = Math.min(r.from, ...prices)
        const hi = Math.max(r.to, ...prices)
        if (lo >= r.from && hi <= r.to) return
        const pad = (hi - lo) * 0.06
        scale.setAutoScale(false)
        scale.setVisibleRange({ from: lo < r.from ? lo - pad : r.from, to: hi > r.to ? hi + pad : r.to })
      }),
    )
  }

  private onPointerIn = () => {
    this.pointerInside = true
    this.pendingSyncTime = null
  }

  private onPointerOut = () => {
    this.pointerInside = false
    if (crosshairBus.value?.pane === this.paneIndex) crosshairBus.value = null
  }

  /** Колесо мыши над ценовой шкалой сжимает и растягивает график по вертикали */
  private onWheel = (e: WheelEvent) => {
    const r = this.host.getBoundingClientRect()
    const x = e.clientX - r.left
    const y = e.clientY - r.top
    if (x <= this.chart.paneSize(0).width) {
      // над графиком колесо масштабирует время — это делает сама библиотека, нам остаётся запомнить вид
      this.scheduleSaveView()
      return
    }
    const tops = this.ui.paneTops
    let idx = -1
    for (let i = 0; i < tops.length; i++) if (y >= tops[i] && y < tops[i] + this.chart.paneSize(i).height) idx = i
    if (idx < 0) return
    e.preventDefault()
    e.stopPropagation()
    const scale = this.chart.priceScale('right', idx)
    const range = scale.getVisibleRange()
    if (!range || !(range.to > range.from)) return
    const k = Math.exp(Math.sign(e.deltaY) * Math.min(Math.abs(e.deltaY), 120) * 0.0018)
    let from: number
    let to: number
    if (idx === 0 && this.pane.scale === 'log' && range.from > 0) {
      const a = Math.log(range.from)
      const b = Math.log(range.to)
      from = Math.exp((a + b) / 2 - ((b - a) / 2) * k)
      to = Math.exp((a + b) / 2 + ((b - a) / 2) * k)
    } else {
      const c = (range.from + range.to) / 2
      const h = ((range.to - range.from) / 2) * k
      from = c - h
      to = c + h
    }
    scale.setAutoScale(false)
    scale.setVisibleRange({ from, to })
    if (idx === 0) this.scheduleSaveView()
  }

  private onResize() {
    if (this.disposed) return
    this.measurePanes()
    this.draw.layoutOverlay()
  }

  private measurePanes() {
    const n = this.chart.panes().length
    const tops: number[] = []
    let top = 0
    for (let i = 0; i < n; i++) {
      tops.push(top)
      top += this.chart.paneSize(i).height + 1
    }
    const cur = this.ui.paneTops
    if (cur.length !== n || tops.some((t, i) => t !== cur[i])) this.ui.paneTops = tops
    const w = this.chart.priceScale('right', 0).width()
    const h = this.chart.timeScale().height()
    if (w !== this.ui.corner.w || h !== this.ui.corner.h) this.ui.corner = { w, h }
  }

  /** Сдвиг времени графика: внутри дня — по выбранному поясу, дневные и старше — даты биржи (UTC) */
  private tzFor(): number {
    return this.tf.sec >= 86400 ? 0 : tzOffsetSec(app.view.tz)
  }

  /** Сменили часовой пояс — перезаливаем серии с новым сдвигом, не перечитывая свечи */
  applyTz() {
    const tz = this.tzFor()
    if (tz === this.tz) return
    this.tz = tz
    this.setAll()
  }

  destroy() {
    this.disposed = true
    this.resizeObs.disconnect()
    this.host.removeEventListener('wheel', this.onWheel, { capture: true })
    this.host.removeEventListener('pointerenter', this.onPointerIn)
    this.host.removeEventListener('pointerdown', this.onPointerIn)
    this.host.removeEventListener('pointerleave', this.onPointerOut)
    this.host.removeEventListener('pointerdown', this.onPress)
    window.removeEventListener('pointerup', this.onRelease)
    window.removeEventListener('pointercancel', this.onRelease)
    document.removeEventListener('visibilitychange', this.onVisible)
    clearTimeout(this.saveViewTimer)
    clearTimeout(this.retryTimer)
    clearInterval(this.watchTimer)
    clearInterval(this.oiTimer)
    this.offWake()
    if (crosshairBus.value?.pane === this.paneIndex) crosshairBus.value = null
    this.token++
    this.stopLive()
    cancelAnimationFrame(this.legendRaf)
    cancelAnimationFrame(this.futureRaf)
    this.draw.destroy()
    this.chart.remove()
  }

  // ---------- данные ----------

  async load() {
    const token = ++this.token
    // как в TradingView: новая монета встаёт на то же место — тот же масштаб и отступ от правого края
    const carryOffset = this.bars.length ? this.chart.timeScale().scrollPosition() : null
    this.stopLive()
    clearTimeout(this.retryTimer)
    this.retryTimer = 0
    this.retries = 0
    const { symbol } = this.pane
    this.tf = getTf(this.pane.tf)
    // Внутридневные свечи показываем в местном времени; дневные и старше — по датам биржи (UTC)
    this.tz = this.tzFor()
    this.bars = []
    this.loadedKey = ''
    this.oi = []
    this.oiKey = ''
    this.shown = []
    this.noMore = false
    this.loadingMore = false
    this.loadingNewer = false
    this.detached = false
    this.win++
    this.syncTarget = undefined
    this.hoverIdx = -1
    this.syncIdx = -1
    this.pendingSyncTime = null
    const inSim = this.live && sim.on
    this.simOn = inSim
    this.simAggLen = 0
    this.simPrefix = []
    this.setAll()
    this.ui.loading = true
    this.ui.error = ''
    const adapter = adapters[symbol.exchange]
    try {
      const res = inSim ? await this.simHistory() : await adapter.fetchKlines(symbol.market, symbol.symbol, this.tf, INITIAL_BARS)
      if (token !== this.token) return
      if (!res.bars.length && !inSim) throw new Error(t('Нет данных по инструменту'))
      this.bars = res.bars
      this.lastDataAt = Date.now()
      this.loadedKey = symbolKey(symbol)
      this.setPrecision(res.precision)
      this.rebuildShown()
      this.setAll()
      this.loadOi()
      this.autoScaleOn()
      if (inSim) {
        // дальше свечи достраивает симулятор; живого потока и запомненного вида здесь нет
        this.ui.loading = false
        // вид всегда у «текущего» момента: прежняя прокрутка в прошлое здесь не к месту
        this.simApply(simNow.value, true)
        this.chart.timeScale().scrollToPosition(app.view.marginRight, false)
        return
      }
      this.chart.timeScale().scrollToPosition(carryOffset ?? app.view.marginRight, false)
      this.ui.loading = false
      // просьба показать дату важнее запомненного вида; свой вид у каждой монеты — по настройке
      const saved = app.view.coinView ? getView(viewKey(symbolKey(symbol), this.tf.id)) : undefined
      // вид, заданный записью журнала тестов или сделкой, важнее всего остального
      const forced = takeForcedView(this.paneIndex)
      if (forced) this.restoreView(forced)
      else if (!this.applyDateFocus() && saved) this.restoreView(saved)
      if (!this.live) return
      this.offLive = adapter.subscribeKline(
        symbol.market,
        symbol.symbol,
        this.tf,
        (bar) => {
          if (token !== this.token) return
          this.lastDataAt = Date.now()
          this.onBar(bar)
        },
        () => token === this.token && this.refreshTail(),
      )
    } catch (e) {
      if (token === this.token) this.ui.error = e instanceof Error ? e.message : t('Не удалось загрузить данные')
    } finally {
      if (token === this.token) this.ui.loading = false
    }
  }

  // ---------- симулятор ----------

  /**
   * История до дня симуляции: свечи раньше начала суток (UTC), с которых загружены минутки.
   * Свечи самого дня собираются из минуток. У интервалов старше дня последняя свеча (идущая
   * неделя или месяц) убирается, а её начало восстанавливается по дневным свечам.
   */
  private async simHistory(): Promise<{ bars: Bar[]; precision: number }> {
    const { symbol } = this.pane
    const adapter = adapters[symbol.exchange]
    const res = await adapter.fetchKlines(symbol.market, symbol.symbol, this.tf, INITIAL_BARS, sim.from * 1000)
    const bars = res.bars.filter((b) => b.time < sim.from)
    if (this.tf.sec > 86_400 && bars.length) {
      const last = bars[bars.length - 1]
      if (bucketStart(sim.from, this.tf.id, this.tf.sec) === last.time) {
        bars.pop()
        const days = await adapter.fetchKlines(symbol.market, symbol.symbol, getTf('1d'), 40, sim.from * 1000)
        this.simPrefix = days.bars.filter((b) => b.time >= last.time && b.time < sim.from)
      }
    }
    return { bars, precision: res.precision }
  }

  /**
   * Показывает рынок на момент симуляции now: к истории дописываются свечи, собранные из минуток.
   * Обычный ход времени меняет только последнюю свечу — тогда данные не перезаливаются.
   */
  simApply(now: number, full = false) {
    if (!this.simOn || this.ui.loading || this.disposed) return
    const key = symbolKey(this.pane.symbol)
    if (key !== this.loadedKey) return
    const bucket = (t: number) => bucketStart(t, this.tf.id, this.tf.sec)
    const agg = aggregate(this.simPrefix, 86_400, now, bucket)
    const src = m1[key]
    if (src) aggregate(src, 60, now, bucket, agg)
    const prev = this.simAggLen
    const n = agg.length
    this.simAggLen = n
    if (!full && n && (n === prev || n === prev + 1) && prev && this.bars[this.bars.length - prev].time === agg[0].time) {
      if (n === prev + 1) this.applyBar(agg[n - 2])
      this.applyBar(agg[n - 1])
      return
    }
    if (!full && !n && !prev) return
    this.bars = this.bars.slice(0, this.bars.length - prev).concat(agg)
    this.hoverIdx = -1
    this.rebuildShown()
    this.setAll()
  }

  private stopLive() {
    this.offLive?.()
    this.offLive = null
  }

  private setPrecision(p: number) {
    p = Math.min(12, Math.max(0, p))
    if (p === this.precision && this.bars.length) {
      setPrecision(symbolKey(this.pane.symbol), p)
      return
    }
    this.precision = p
    this.ui.precision = p
    setPrecision(symbolKey(this.pane.symbol), p)
    this.main.applyOptions({ priceFormat: { type: 'price', precision: p, minMove: 1 / 10 ** p } })
  }

  private rebuildShown() {
    this.shown = this.pane.chartType === 'heikin' ? heikinAshi(this.bars) : this.bars
  }

  private point(b: Bar) {
    const time = (b.time + this.tz) as UTCTimestamp
    return isOhlc(this.pane.chartType)
      ? { time, open: b.open, high: b.high, low: b.low, close: b.close }
      : { time, value: b.close }
  }

  /** Полная перезаливка данных во все серии */
  private setAll() {
    this.hiddenDirty = false
    this.main.setData(this.shown.map((b) => this.point(b)))
    this.syncFuture()
    this.computeIndicators(true)
    const n = this.bars.length
    this.ui.lastTime = n ? this.bars[n - 1].time : 0
    this.updateLegend()
    this.draw.redraw()
  }

  private onBar(bar: Bar) {
    const bars = this.bars
    const n = bars.length
    // показано окно в прошлом: свежие свечи к нему не пришиваются
    if (!n || this.detached) return
    const last = bars[n - 1]
    if (bar.time < last.time || this.simOn) return
    if (bar.time > last.time && bar.time - last.time > this.tf.sec * 1.5 && this.tf.id !== '1M') {
      // пропущены свечи (соединение рвалось) — дозагружаем хвост целиком
      this.refreshTail()
      return
    }
    this.applyBar(bar)
  }

  /** Обновляет последнюю свечу или добавляет следующую — без полной перезаливки данных */
  private applyBar(bar: Bar) {
    const bars = this.bars
    const n = bars.length
    const isNew = !n || bar.time > bars[n - 1].time
    if (isNew) bars.push(bar)
    else bars[n - 1] = bar
    if (this.pane.chartType === 'heikin') {
      const m = bars.length
      const ha = heikinBar(bar, m > 1 ? this.shown[m - 2] : null)
      if (isNew) this.shown.push(ha)
      else this.shown[m - 1] = ha
    }
    // вкладка в фоне: только запоминаем свечи. Перерисовка и пересчёт индикаторов на каждое
    // сообщение биржи грузят процессор впустую — браузер за это замораживает вкладку
    if (document.visibilityState === 'hidden') {
      this.hiddenDirty = true
      return
    }
    this.main.update(this.point(this.shown[this.shown.length - 1]))
    if (isNew) this.syncFuture()
    this.computeIndicators(false)
    if (isNew) this.ui.lastTime = bar.time
    if (this.hoverIdx < 0 || this.hoverIdx >= bars.length - 1) this.scheduleLegend()
  }

  /** Подтягивает последнюю цену из тикера: он обновляется чаще, чем поток свечей */
  patchLast(price: number) {
    const n = this.bars.length
    if (!n || this.ui.loading || this.detached || this.simOn || !(price > 0)) return
    const last = this.bars[n - 1]
    if (price === last.close) return
    // тикер уже относится к следующей свече — её пришлёт поток свечей
    if (this.tf.id === '1M' || Date.now() / 1000 >= last.time + this.tf.sec) return
    this.onBar({ ...last, close: price, high: Math.max(last.high, price), low: Math.min(last.low, price) })
  }

  /**
   * Перечитывает последние свечи и сшивает с уже загруженными (после обрыва связи или сна приложения).
   * Не получилось — повторяет с растущей паузой: сеть после пробуждения устройства поднимается не сразу.
   */
  private async refreshTail(): Promise<boolean> {
    if (this.detached || this.simOn) return true
    if (this.refreshing || !this.bars.length || this.ui.loading) return false
    this.refreshing = true
    clearTimeout(this.retryTimer)
    this.retryTimer = 0
    const token = this.token
    const win = this.win
    const { symbol } = this.pane
    try {
      const res = await adapters[symbol.exchange].fetchKlines(symbol.market, symbol.symbol, this.tf, 500)
      if (token !== this.token || win !== this.win) return false
      this.retries = 0
      this.lastDataAt = Date.now()
      if (!res.bars.length) return true
      const fresh = res.bars
      const old = this.bars
      // график отмотан в прошлое — новые свечи справа не должны сдвинуть то, что сейчас на экране
      const ts = this.chart.timeScale()
      const pos = ts.scrollPosition()
      if (fresh[0].time > old[old.length - 1].time + this.tf.sec) {
        // разрыв больше загруженного окна — начинаем историю заново
        this.bars = fresh
        this.noMore = false
      } else {
        this.bars = old.slice(0, lowerBound(old, fresh[0].time)).concat(fresh)
      }
      const added = this.bars.length - old.length
      this.rebuildShown()
      this.setAll()
      if (pos < -3 && added > 0) ts.scrollToPosition(pos - added, false)
      return true
    } catch {
      if (token === this.token && !this.disposed && this.retries < 6) {
        this.retryTimer = window.setTimeout(() => this.refreshTail(), Math.min(15_000, 1500 * 2 ** this.retries++))
      }
      return false
    } finally {
      this.refreshing = false
    }
  }

  /** Обновление по просьбе пользователя: график с ошибкой загружается заново, остальным дочитывается хвост */
  async refreshNow() {
    if (this.disposed || this.ui.loading) return
    if (this.ui.error || !this.bars.length) await this.load()
    else {
      this.retries = 0
      await this.refreshTail()
    }
  }

  /** Приложение вернулось на экран (или вернулась сеть): за это время могли пропустить свечи */
  private onWake = (awayMs: number, reason: string) => {
    if (this.disposed) return
    if (this.ui.error && !this.ui.loading) {
      this.load()
      return
    }
    if (awayMs < 20_000 && reason !== 'online') return
    this.retries = 0
    this.refreshTail()
    // в фоне система могла выбросить содержимое холста — просим перерисовать
    this.draw.redraw()
  }

  /**
   * Страховка: новая свеча уже должна была начаться, а данных давно нет — поток молчит,
   * хотя соединение считается живым. Перечитываем хвост сами.
   */
  private watchStale = () => {
    const n = this.bars.length
    if (this.disposed || !n || this.ui.loading || this.detached || this.simOn || this.tf.id === '1M' || document.visibilityState !== 'visible') return
    const now = Date.now()
    if (now / 1000 - this.bars[n - 1].time < this.tf.sec + 20) return
    if (now - this.lastDataAt < 40_000 || now - this.lastWatchAt < 60_000) return
    this.lastWatchAt = now
    this.refreshTail()
  }

  /** Догружает более старую историю, когда пользователь докрутил до левого края */
  private async loadMore(): Promise<boolean> {
    if (this.loadingMore || this.noMore || this.ui.loading || !this.bars.length) return false
    this.loadingMore = true
    const token = this.token
    const win = this.win
    const { symbol } = this.pane
    try {
      const first = this.bars[0].time
      const res = await adapters[symbol.exchange].fetchKlines(symbol.market, symbol.symbol, this.tf, 1000, first * 1000)
      if (token !== this.token || win !== this.win) return false
      const older = res.bars.filter((b) => b.time < first)
      if (!older.length) {
        this.noMore = true
        return false
      }
      let bars = older.concat(this.bars)
      // памяти не бесконечно: отрезаем самые новые свечи — график становится «окном» в прошлом
      const cut = this.simOn ? 0 : Math.max(0, bars.length - MAX_BARS)
      const pos = this.chart.timeScale().scrollPosition()
      if (cut) {
        bars = bars.slice(0, bars.length - cut)
        this.setDetached(true)
      }
      this.bars = bars
      if (res.precision > this.precision) this.setPrecision(res.precision)
      this.rebuildShown()
      this.setAll()
      // экран привязан к последней свече: она отрезана — сдвигаем, чтобы на экране остались те же свечи
      if (cut) this.chart.timeScale().scrollToPosition(pos + cut, false)
      // синхронизация времени просила момент, которого ещё не было в загруженной истории
      if (this.pendingSyncTime !== null) this.centerOn(this.pendingSyncTime)
      return true
    } catch {
      /* повторим при следующей прокрутке */
      return false
    } finally {
      if (token === this.token) {
        this.loadingMore = false
        // если после догрузки левый край всё ещё на экране (сильно отдалили) — грузим дальше
        const r = this.chart.timeScale().getVisibleLogicalRange()
        if (r && r.from < 10 && !this.noMore) setTimeout(() => this.loadMore(), 150)
      }
    }
  }

  /**
   * Окно в прошлом: догружает более новые свечи, когда пользователь докрутил до его правого края.
   * Дошли до текущей свечи — окно снова «живое».
   */
  private async loadNewer(): Promise<boolean> {
    if (!this.detached || this.loadingNewer || this.ui.loading || !this.bars.length) return false
    this.loadingNewer = true
    const token = this.token
    const win = this.win
    const { symbol } = this.pane
    try {
      const last = this.bars[this.bars.length - 1].time
      const end = (last + 1000 * this.tf.sec) * 1000
      const toNow = end >= Date.now()
      const res = await adapters[symbol.exchange].fetchKlines(symbol.market, symbol.symbol, this.tf, 1000, toNow ? undefined : end)
      if (token !== this.token || win !== this.win) return false
      const newer = res.bars.filter((b) => b.time > last)
      if (!newer.length && !toNow) {
        // дальше пропуск в данных — встаём на свежие свечи
        await this.loadWindow(null)
        return true
      }
      const ts = this.chart.timeScale()
      const pos = ts.scrollPosition()
      let bars = this.bars.concat(newer)
      if (bars.length > MAX_BARS) {
        bars = bars.slice(bars.length - MAX_BARS)
        this.noMore = false
      }
      this.bars = bars
      if (toNow) {
        this.lastDataAt = Date.now()
        this.setDetached(false)
      }
      if (res.precision > this.precision) this.setPrecision(res.precision)
      this.rebuildShown()
      this.setAll()
      // новые свечи справа не должны сдвинуть то, что сейчас на экране
      if (newer.length) ts.scrollToPosition(pos - newer.length, false)
      return true
    } catch {
      return false
    } finally {
      if (token === this.token && win === this.win) {
        this.loadingNewer = false
        const r = this.chart.timeScale().getVisibleLogicalRange()
        if (r && this.detached && r.to > this.bars.length - 10) setTimeout(() => this.loadNewer(), 150)
      } else if (token === this.token) this.loadingNewer = false
    }
  }

  /**
   * Загружает свечи вокруг момента t (сек UTC) — без пролистывания всей истории до него.
   * t = null — свежие свечи до текущей. Возвращает false, если загрузить не удалось.
   */
  private async loadWindow(t: number | null): Promise<boolean> {
    // в симуляции окно не заменяется: правее её момента свечей быть не должно
    if ((!this.bars.length && this.ui.loading) || this.simOn) return false
    const token = this.token
    const win = ++this.win
    const { symbol } = this.pane
    // момент встаёт ближе к середине окна: справа от него ещё полтысячи свечей
    const end = t === null ? Infinity : (t + 500 * this.tf.sec) * 1000
    const toNow = end >= Date.now()
    this.loadingMore = this.loadingNewer = false
    try {
      const res = await adapters[symbol.exchange].fetchKlines(symbol.market, symbol.symbol, this.tf, INITIAL_BARS, toNow ? undefined : end)
      if (token !== this.token || win !== this.win || !res.bars.length) return false
      this.bars = res.bars
      this.noMore = false
      this.hoverIdx = -1
      this.pendingSyncTime = null
      if (toNow) this.lastDataAt = Date.now()
      this.setDetached(!toNow)
      if (res.precision > this.precision) this.setPrecision(res.precision)
      this.rebuildShown()
      this.setAll()
      this.oiKey = ''
      this.loadOi()
      return true
    } catch {
      return false
    }
  }

  private setDetached(on: boolean) {
    this.detached = on
    const back = on || this.chart.timeScale().scrollPosition() < -3
    if (back !== this.ui.scrolledBack) this.ui.scrolledBack = back
  }

  private onRange = () => {
    const ts = this.chart.timeScale()
    const r = ts.getVisibleLogicalRange()
    if (r && r.from < 20) this.loadMore()
    if (r && this.detached && r.to > this.bars.length - 20) this.loadNewer()
    // прокрутили правее, чем достроены пустые точки будущего, — достраиваем (не изнутри события шкалы)
    if (r && this.bars.length && r.to > this.bars.length - 1 + this.futureCount - FUTURE_MARGIN && !this.futureRaf) {
      this.futureRaf = requestAnimationFrame(() => {
        this.futureRaf = 0
        if (!this.disposed) this.syncFuture()
      })
    }
    const back = this.detached || ts.scrollPosition() < -3
    if (back !== this.ui.scrolledBack) this.ui.scrolledBack = back
    // график ещё доезжает по инерции после жеста — запомним вид, когда он остановится
    if (this.saveViewTimer && this.pointerInside) this.scheduleSaveView()
    this.draw.layoutOverlay()
    if (r && this.pointerInside && app.sync.time && paneCount.value > 1 && this.bars.length) {
      timeBus.value = { pane: this.paneIndex, time: this.logicalToTime((r.from + r.to) / 2), realtime: !back }
    }
  }

  /** Достраивает пустые точки времени правее последней свечи — на всю видимую часть с запасом */
  private syncFuture() {
    const n = this.bars.length
    if (!n) {
      if (this.futureSig) this.future.setData([])
      this.futureSig = ''
      this.futureCount = 0
      return
    }
    const r = this.chart.timeScale().getVisibleLogicalRange()
    const need = r ? Math.ceil(r.to - (n - 1)) + FUTURE_MARGIN * 2 : 0
    let count = Math.max(FUTURE_MIN, this.futureCount)
    if (need > count) count = Math.min(FUTURE_MAX, Math.ceil(need * 1.5))
    const last = this.bars[n - 1].time
    const sig = `${last}|${this.tz}|${count}`
    if (sig === this.futureSig) return
    this.futureSig = sig
    this.futureCount = count
    const pts: { time: UTCTimestamp }[] = new Array(count)
    for (let k = 1; k <= count; k++) pts[k - 1] = { time: (this.futureTime(last, k) + this.tz) as UTCTimestamp }
    this.future.setData(pts)
  }

  /** Время k-й свечи после свечи last; месячные свечи идут по календарю */
  private futureTime(last: number, k: number): number {
    if (this.tf.id !== '1M') return last + k * this.tf.sec
    const d = new Date(last * 1000)
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + k, 1) / 1000
  }

  // ---------- время <-> индекс ----------

  timeToLogical(t: number): number | null {
    const b = this.bars
    const n = b.length
    if (!n) return null
    const sec = this.tf.sec
    if (t >= b[n - 1].time) return n - 1 + (t - b[n - 1].time) / sec
    if (t <= b[0].time) return (t - b[0].time) / sec
    const i = lowerBound(b, t)
    if (b[i].time === t) return i
    const t0 = b[i - 1].time
    return i - 1 + (t - t0) / (b[i].time - t0)
  }

  logicalToTime(l: number): number {
    const b = this.bars
    const n = b.length
    if (!n) return 0
    const i = Math.round(l)
    if (i >= n) return b[n - 1].time + (i - (n - 1)) * this.tf.sec
    if (i < 0) return b[0].time + i * this.tf.sec
    return b[i].time
  }

  /** Вертикальная координата цены в области графика; null — цена за пределами данных */
  yOf(price: number): number | null {
    return this.main.priceToCoordinate(price) as number | null
  }

  /** Цена под вертикальной координатой области цены */
  priceAt(y: number): number | null {
    if (y > this.chart.paneSize(0).height) return null
    return this.main.coordinateToPrice(y) as number | null
  }

  // ---------- основная серия ----------

  private createMain() {
    const c = this.colors
    const type = this.pane.chartType
    const common = {
      priceFormat: { type: 'price' as const, precision: this.precision, minMove: 1 / 10 ** this.precision },
      priceLineVisible: app.view.priceLine,
    }
    let s: ISeriesApi<SeriesType>
    if (type === 'line') {
      s = this.chart.addSeries(LineSeries, { ...common, color: c.line, lineWidth: 2 }, 0)
    } else if (type === 'area') {
      s = this.chart.addSeries(
        AreaSeries,
        { ...common, lineColor: c.line, lineWidth: 2, topColor: withAlpha(c.line, 0.35), bottomColor: withAlpha(c.line, 0.02) },
        0,
      )
    } else if (type === 'bars') {
      s = this.chart.addSeries(BarSeries, { ...common, upColor: c.up, downColor: c.down, thinBars: app.view.thinBars }, 0)
    } else {
      s = this.chart.addSeries(
        CandlestickSeries,
        {
          ...common,
          upColor: type === 'hollow' ? 'rgba(0,0,0,0)' : c.up,
          downColor: c.down,
          borderVisible: type === 'hollow',
          borderUpColor: c.up,
          borderDownColor: c.down,
          wickUpColor: c.up,
          wickDownColor: c.down,
        },
        0,
      )
    }
    this.main = s
    this.draw.attach(s)
    s.attachPrimitive(
      countdownPrimitive({
        last: () => {
          const b = this.shown[this.shown.length - 1]
          return b ? { time: b.time, close: b.close, up: b.close >= b.open } : null
        },
        tfSec: () => this.tf.sec,
        yOf: (p) => this.main.priceToCoordinate(p) as number | null,
        fontSize: () => app.view.scaleFont,
        enabled: () => app.view.countdown && this.live && !this.detached,
        colors: () => (isOhlc(this.pane.chartType) ? this.colors : { up: this.colors.line, down: this.colors.line }),
        // в процентной шкале метку подписывает библиотека — в процентах
        priceText: (p) => (this.pane.scale === 'percent' ? null : this.main.priceFormatter().format(p)),
        alive: () => !this.disposed,
      }),
    )
    s.applyOptions({ lastValueVisible: this.pane.scale === 'percent' })
    this.alertLines = []
    this.setAlertLines(this.alertPrices)
  }

  /** Смена вида графика: основная серия создаётся заново, индикаторы — поверх неё */
  setChartType() {
    this.removeIndicatorSeries()
    this.chart.removeSeries(this.main)
    this.createMain()
    this.rebuildShown()
    this.main.setData(this.shown.map((b) => this.point(b)))
    this.syncIndicators()
  }

  applyScale() {
    const mode =
      this.pane.scale === 'log' ? PriceScaleMode.Logarithmic : this.pane.scale === 'percent' ? PriceScaleMode.Percentage : PriceScaleMode.Normal
    this.chart.priceScale('right').applyOptions({ mode, invertScale: this.pane.invert })
    this.main.applyOptions({ lastValueVisible: this.pane.scale === 'percent' })
  }

  /** Сдвиг графика на n свечей (отрицательное — в прошлое) */
  scrollBars(n: number) {
    const ts = this.chart.timeScale()
    ts.scrollToPosition(ts.scrollPosition() + n, false)
    this.scheduleSaveView()
  }

  zoomBy(factor: number) {
    const ts = this.chart.timeScale()
    ts.applyOptions({ barSpacing: Math.min(60, Math.max(0.8, ts.options().barSpacing * factor)) })
    this.scheduleSaveView()
  }

  /**
   * Ставит момент t в центр экрана, не меняя масштаб. spacing — ширина свечи, если её только что
   * задали: на свежесозданном графике библиотека сообщает новое значение не сразу.
   * frac — где на экране окажется момент t: 0 — левый край, 0.5 — середина, 1 — правый край.
   */
  private centerOn(t: number, spacing?: number, frac = 0.5) {
    const ts = this.chart.timeScale()
    const l = this.timeToLogical(t)
    if (l == null) return
    // позиция прокрутки — на сколько свечей правый край экрана правее последней свечи
    const visibleBars = ts.width() / (spacing ?? ts.options().barSpacing)
    ts.scrollToPosition(l + visibleBars * (1 - frac) - (this.bars.length - 1), false)
  }

  /**
   * Показывает дату из вставленного сетапа или ссылки. Место даты на экране зависит от интервала:
   * на дневке — в правой трети, на часовике — посередине, на младших — в левой трети.
   */
  private applyDateFocus() {
    const f = dateFocus.value
    if (!f || f.id === this.focusDone || Date.now() - f.at > 120_000) return false
    // данные должны быть именно этой монеты: при смене инструмента старые свечи ещё на месте
    if (f.key !== this.loadedKey || !this.bars.length || this.ui.loading) return false
    this.focusDone = f.id
    // дневные свечи идут по датам биржи (UTC), внутридневные показаны в местном времени
    const t = this.tf.sec >= 86400 ? Date.UTC(f.y, f.m - 1, f.d) / 1000 : (f.t ?? new Date(f.y, f.m - 1, f.d).getTime() / 1000)
    this.autoScaleOn()
    this.goToTime(t, undefined, focusFraction(this.tf.sec)).then(() => this.scheduleSaveView())
    return true
  }

  /** Вызывается, когда появилась новая просьба показать дату */
  onDateFocus() {
    this.applyDateFocus()
  }

  /** Показывает момент t (сек UTC) в центре графика, при необходимости догружая историю */
  async goToTime(t: number, spacing?: number, frac = 0.5) {
    const token = this.token
    if (!this.bars.length) return
    const sec = this.tf.sec
    const first = this.bars[0].time
    const last = this.bars[this.bars.length - 1].time
    if (t < first && !this.noMore) {
      // недалеко — догружаем историю подряд, далеко — сразу окно вокруг даты
      if ((first - t) / sec > NEAR_BARS) await this.loadWindow(t)
      else
        for (let i = 0; i < 10 && this.bars.length && this.bars[0].time > t && !this.noMore; i++) {
          if (!(await this.loadMore()) || token !== this.token) break
        }
    } else if (t > last && this.detached) {
      if ((t - last) / sec > NEAR_BARS) await this.loadWindow(t)
      else
        for (let i = 0; i < 10 && this.detached && this.bars[this.bars.length - 1].time < t; i++) {
          if (!(await this.loadNewer()) || token !== this.token) break
        }
    }
    if (token === this.token) this.centerOn(t, spacing, frac)
  }

  /**
   * «Перейти к дате»: wall — дата и время так, как их показывает шкала времени (в поясе графика;
   * у дневных и старше — дата биржи). Момент встаёт там же, где при переходе по сетапу.
   */
  goToDate(wall: number) {
    this.syncTarget = undefined
    const t = wall - this.tzFor()
    return this.goToTime(t, undefined, focusFraction(this.tf.sec)).then(() => this.scheduleSaveView())
  }

  /** Момент в центре экрана как его показывает шкала времени; null — график у текущей цены */
  viewedWallTime(): number | null {
    const t = this.viewedTime()
    return t === null ? null : t + this.tz
  }

  /** Момент в центре экрана, если график отмотан в прошлое; null — график у текущей цены */
  viewedTime(): number | null {
    const ts = this.chart.timeScale()
    const r = ts.getVisibleLogicalRange()
    if (!r || !this.bars.length || (ts.scrollPosition() > -3 && !this.detached)) return null
    return this.logicalToTime((r.from + r.to) / 2)
  }

  /** Синхронизация времени: другая панель показывает момент t */
  syncToTime(t: number, realtime: boolean) {
    if (this.pointerInside || !this.bars.length) return
    if (realtime) {
      this.pendingSyncTime = null
      if (this.detached || this.syncJumping) this.syncJump(null)
      else this.chart.timeScale().scrollToRealTime()
      return
    }
    const first = this.bars[0].time
    const last = this.bars[this.bars.length - 1].time
    // момент далеко за загруженными свечами — прыгаем к нему окном, а не листаем историю подряд
    if (this.syncJumping || (t < first && !this.noMore && (first - t) / this.tf.sec > NEAR_BARS) || (t > last && this.detached)) {
      this.pendingSyncTime = null
      this.syncJump(t)
      return
    }
    this.pendingSyncTime = t < first && !this.noMore ? t : null
    this.centerOn(t)
  }

  /** Прыжки по синхронизации идут по одному; пока идёт прыжок, запоминается только последняя просьба */
  private async syncJump(t: number | null) {
    this.syncTarget = t
    if (this.syncJumping) return
    this.syncJumping = true
    const token = this.token
    try {
      while (this.syncTarget !== undefined && token === this.token) {
        const target = this.syncTarget
        this.syncTarget = undefined
        if (target === null) await this.toRealtime()
        else await this.goToTime(target)
      }
    } finally {
      this.syncJumping = false
    }
  }

  /** К текущей цене; окно в прошлом сначала заменяется свежими свечами */
  private async toRealtime() {
    if (this.detached && !(await this.loadWindow(null))) return
    this.chart.timeScale().scrollToPosition(app.view.marginRight, false)
  }

  /**
   * Перекрестие, пришедшее из другой панели. price = NaN — показать только момент времени.
   * span — длина свечи панели-источника: если её свеча (например, сегодняшняя дневная) захватывает
   * последнюю свечу этого окна, или курсор там правее данных, перекрестие встаёт на последнюю свечу,
   * а не пропадает и не уезжает на начало дня за край экрана.
   */
  showSyncCrosshair(t: number, price: number, span = 0) {
    const b = this.bars
    const n = b.length
    if (!n || this.pointerInside) return
    const i = t + span > b[n - 1].time ? n - 1 : lowerBound(b, t + 1) - 1
    if (i < 0) {
      this.clearSyncCrosshair()
      return
    }
    this.syncIdx = i
    this.chart.setCrosshairPosition(price === price ? price : b[i].close, (b[i].time + this.tz) as UTCTimestamp, this.main)
    if (this.hoverIdx !== i) {
      this.hoverIdx = i
      this.scheduleLegend()
    }
  }

  clearSyncCrosshair() {
    if (this.syncIdx < 0) return
    this.syncIdx = -1
    this.chart.clearCrosshairPosition()
    this.hoverIdx = -1
    this.scheduleLegend()
  }

  /** Элемент окна графика — по нему общий снимок узнаёт, где окно стоит на экране */
  get element(): HTMLElement {
    return this.host
  }

  /** Картинка графика с подписью «монета · интервал · биржа», без линий алертов */
  capture(): HTMLCanvasElement | null {
    // линии алертов — личная пометка, на снимке они закрывают уровни: снимаем без них.
    // takeScreenshot перерисовывает график сразу, а возвращённые линии появятся к следующему кадру — мигания нет
    for (const l of this.alertLines) this.main.removePriceLine(l)
    this.alertLines = []
    let src: HTMLCanvasElement
    try {
      src = this.chart.takeScreenshot(true)
    } finally {
      this.setAlertLines(this.alertPrices)
    }
    const out = document.createElement('canvas')
    out.width = src.width
    out.height = src.height
    const ctx = out.getContext('2d')
    if (!ctx) return null
    ctx.drawImage(src, 0, 0)
    const k = src.width / Math.max(1, this.host.clientWidth)
    const s = this.pane.symbol
    ctx.font = `600 ${13 * k}px ${FONT}`
    ctx.fillStyle = this.colors.text
    ctx.textBaseline = 'top'
    ctx.fillText(`${s.symbol} · ${this.tf.label} · ${EXCHANGE_NAMES[s.exchange]}`, 8 * k, 8 * k)
    return out
  }

  /** Сохраняет снимок графика в PNG */
  screenshot() {
    const canvas = this.capture()
    if (canvas) downloadCanvas(canvas, snapshotName(this.pane.symbol))
  }

  /** Возврат к виду по умолчанию; запомненный для монеты вид забывается */
  resetView() {
    clearTimeout(this.saveViewTimer)
    clearView(viewKey(symbolKey(this.pane.symbol), this.tf.id))
    this.autoScaleOn()
    this.chart.timeScale().applyOptions({ barSpacing: 8 })
    this.chart.timeScale().scrollToPosition(app.view.marginRight, false)
  }

  goRealtime() {
    this.syncTarget = undefined
    if (this.detached) this.toRealtime().then(() => this.scheduleSaveView())
    else {
      this.chart.timeScale().scrollToRealTime()
      this.scheduleSaveView()
    }
  }

  /** Размер шрифта шкал поменяли в настройках */
  /** Поменяли отступ справа: график, что следит за ценой, встаёт с новым отступом; отмотанный назад — не трогаем */
  applyRightMargin() {
    const ts = this.chart.timeScale()
    const back = ts.scrollPosition() < -3
    ts.applyOptions({ rightOffset: app.view.marginRight })
    if (!back) ts.scrollToPosition(app.view.marginRight, false)
  }

  /** Поля сверху и снизу (как в TradingView); под объёмом снизу остаётся место для его столбиков */
  private applyMargins() {
    const top = app.view.marginTop / 100
    const bottom = Math.max(app.view.marginBottom / 100, this.hasVolume ? 0.2 : 0)
    this.chart.priceScale('right', 0).applyOptions({ scaleMargins: { top, bottom: Math.min(bottom, 0.9 - top) } })
  }

  applyView() {
    this.chart.applyOptions({ layout: { fontSize: app.view.scaleFont } })
    this.applyMargins()
    if (this.pane.chartType === 'bars') this.main.applyOptions({ thinBars: app.view.thinBars })
    this.main.applyOptions({ priceLineVisible: app.view.priceLine })
    this.draw.redraw()
  }

  /** Сменился язык интерфейса: даты на шкале времени и подписи рисунков — на новом языке */
  applyLocale() {
    this.chart.applyOptions({ localization: { locale: locale() } })
    this.draw.redraw()
  }

  applyTheme() {
    this.colors = chartColors(theme.value)
    const c = this.colors
    this.chart.applyOptions({
      layout: {
        background: { type: ColorType.Solid, color: c.bg },
        textColor: c.text,
        panes: { separatorColor: c.border, separatorHoverColor: withAlpha(c.accent, 0.25) },
      },
      grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
      crosshair: {
        vertLine: { color: c.cross, labelBackgroundColor: c.crossLabel },
        horzLine: { color: c.cross, labelBackgroundColor: c.crossLabel },
      },
      rightPriceScale: { borderColor: c.border },
      timeScale: { borderColor: c.border },
    })
    this.setChartType()
  }

  setAlertLines(prices: { price: number; repeat?: boolean }[]) {
    this.alertPrices = prices
    for (const l of this.alertLines) this.main.removePriceLine(l)
    this.alertLines = prices.map(({ price, repeat }) =>
      this.main.createPriceLine({
        price,
        color: this.colors.alert,
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
        axisLabelVisible: true,
        // повторяющееся оповещение остаётся после срабатывания
        title: repeat ? '🔔 ↻ ⇅' : '🔔 ⇅',
      }),
    )
  }

  // ---------- индикаторы ----------

  private removeIndicatorSeries() {
    for (const r of this.inds) for (const s of r.series) this.chart.removeSeries(s)
    this.inds = []
  }

  /** Пересобирает серии индикаторов по описанию в состоянии панели */
  syncIndicators() {
    this.removeIndicatorSeries()
    const c = this.colors
    let nextPane = 1
    let hasVolume = false
    const indPane: Record<string, number> = {}
    for (const inst of this.pane.indicators) {
      let paneIdx = 0
      const def = indicatorDef(inst.type)
      if (!def || !inst.visible) continue
      const colors = def.plots.map((p, i) => inst.colors?.[i] ?? p.color)
      const series: ISeriesApi<SeriesType>[] = []
      if (def.type === 'vol') {
        hasVolume = true
        series.push(
          this.chart.addSeries(
            HistogramSeries,
            { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false },
            0,
          ),
        )
        this.chart.priceScale('vol', 0).applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } })
      } else {
        paneIdx = def.overlay ? 0 : nextPane++
        if (paneIdx) indPane[inst.id] = paneIdx
        const p = def.precision ?? this.precision
        const priceFormat = { type: 'price' as const, precision: p, minMove: 1 / 10 ** p }
        const fmt = def.compact ? { type: 'volume' as const } : priceFormat
        def.plots.forEach((plot, i) => {
          const base = { priceFormat: fmt, priceLineVisible: false, lastValueVisible: !def.overlay }
          series.push(
            plot.kind === 'candle'
              ? this.chart.addSeries(
                  CandlestickSeries,
                  { ...base, upColor: c.up, downColor: c.down, borderVisible: false, wickUpColor: c.up, wickDownColor: c.down },
                  paneIdx,
                )
              : plot.kind === 'hist'
                ? this.chart.addSeries(HistogramSeries, { ...base, lastValueVisible: false }, paneIdx)
                : this.chart.addSeries(LineSeries, { ...base, color: colors[i], lineWidth: 1, crosshairMarkerVisible: false }, paneIdx),
          )
        })
        const host = series[series.length - 1]
        for (const level of def.levels ?? []) {
          host.createPriceLine({ price: level, color: c.muted, lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: false })
        }
        // в панели индикатора тоже рисуют; рисунки привязаны к типу индикатора — у первого такого на графике
        if (paneIdx && !this.inds.some((r) => r.pane && r.inst.type === inst.type)) this.draw.attach(series[0], inst.type)
      }
      this.inds.push({ inst, def, params: resolveParams(def, inst), colors, series, out: [], pane: paneIdx })
    }
    this.hasVolume = hasVolume
    this.applyMargins()
    const panes = this.chart.panes()
    panes.forEach((p, i) => p.setStretchFactor(i === 0 ? Math.max(3, 5 - panes.length * 0.5) : 1))
    this.ui.indPane = indPane
    this.loadOi()
    this.computeIndicators(true)
    this.updateLegend()
    this.draw.redraw()
    // размеры панелей библиотека пересчитывает к следующему кадру
    requestAnimationFrame(() => this.onResize())
  }

  /** Панели индикаторов, где можно рисовать: по одной на тип индикатора (первый на графике) */
  private indSurfaces(): Surface[] {
    const out: Surface[] = []
    for (const r of this.inds) {
      if (!r.pane || out.some((s) => s.key === r.inst.type)) continue
      const series = r.series[0]
      out.push({
        key: r.inst.type,
        pane: r.pane,
        series,
        // у крупных значений (объём, открытый интерес) лишние знаки ни к чему
        precision: r.def.compact ? 2 : (r.def.precision ?? this.precision),
        values: (i) => r.out.map((a) => a[i]),
        format: (v) => series.priceFormatter().format(v),
      })
    }
    return out
  }

  private computeIndicators(full: boolean) {
    if (!this.inds.length) return
    const bars = this.bars
    const n = bars.length
    const src = toSource(bars)
    if (this.inds.some((r) => r.def.needs === 'oi')) src.oi = this.oiSource()
    const c = this.colors
    const upDim = withAlpha(c.up, 0.45)
    const downDim = withAlpha(c.down, 0.45)
    for (const r of this.inds) {
      r.out = r.def.calc(src, r.params)
      const isVol = r.def.type === 'vol'
      r.series.forEach((s, k) => {
        const arr = r.out[k]
        const kind = r.def.plots[k].kind
        const hist = kind === 'hist'
        const pt = (j: number) => {
          const time = (bars[j].time + this.tz) as UTCTimestamp
          // свечи индикатора: ряды [close, open, high, low]
          if (kind === 'candle') return { time, close: r.out[0][j], open: r.out[1][j], high: r.out[2][j], low: r.out[3][j] }
          if (!hist) return { time, value: arr[j] }
          const up = isVol ? bars[j].close >= bars[j].open : arr[j] >= 0
          return { time, value: arr[j], color: up ? upDim : downDim }
        }
        if (full) {
          const data = []
          for (let j = 0; j < n; j++) if (arr[j] === arr[j]) data.push(pt(j))
          s.setData(data)
        } else if (n && arr[n - 1] === arr[n - 1]) {
          s.update(pt(n - 1))
        }
      })
    }
  }

  // ---------- открытый интерес ----------

  /** Нужен ли графику открытый интерес: есть индикатор OI, а инструмент — фьючерс */
  private oiWanted(): boolean {
    return this.pane.symbol.market === 'futures' && this.inds.some((r) => r.def.needs === 'oi')
  }

  /**
   * Загружает открытый интерес под загруженные свечи; refresh — плановое обновление: просим
   * только свежий хвост и вклеиваем его.
   */
  private async loadOi(refresh = false) {
    if (!this.oiWanted() || !this.bars.length || this.oiLoading) return
    const { symbol } = this.pane
    const key = `${symbolKey(symbol)}|${this.tf.id}`
    if (!refresh && key === this.oiKey) return
    if (refresh && key !== this.oiKey) refresh = false
    if (refresh && (document.visibilityState !== 'visible' || this.detached)) return
    const token = this.token
    this.oiLoading = true
    try {
      const n = this.bars.length
      const span = this.tf.sec * (refresh ? 3 : n)
      // шаг точек — не крупнее свечи и не мельче 5 минут
      const step = Math.max(300, Math.min(this.tf.sec, 86400))
      const count = Math.min(OI_MAX_POINTS, Math.ceil(span / step) + 2)
      const pts = await adapters[symbol.exchange].fetchOpenInterest(symbol.market, symbol.symbol, this.tf.sec, refresh ? Math.max(count, 6) : count)
      if (token !== this.token || this.disposed) return
      if (refresh && this.oi.length && pts.length) {
        const from = pts[0].time
        this.oi = this.oi.filter((p) => p.time < from).concat(pts)
      } else {
        this.oi = pts
      }
      this.oiKey = key
      this.computeIndicators(true)
      this.updateLegend()
    } catch {
      /* попробуем при следующем обновлении */
    } finally {
      this.oiLoading = false
    }
  }

  /** Открытый интерес по свечам: на закрытии свечи (последняя точка до её конца) и размах внутри неё */
  private oiSource(): NonNullable<Source['oi']> {
    const bars = this.bars
    const n = bars.length
    const close = new Float64Array(n).fill(NaN)
    const high = new Float64Array(n).fill(NaN)
    const low = new Float64Array(n).fill(NaN)
    const pts = this.oiKey === `${symbolKey(this.pane.symbol)}|${this.tf.id}` ? this.oi : []
    if (!pts.length) return { close, high, low }
    const sec = this.tf.sec
    let k = 0
    for (let i = 0; i < n; i++) {
      const end = i + 1 < n ? bars[i + 1].time : bars[i].time + sec
      // точки раньше начала истории интереса — данных нет
      if (end < pts[0].time) continue
      let hi = -Infinity
      let lo = Infinity
      while (k < pts.length && pts[k].time <= end) {
        if (pts[k].time > bars[i].time) {
          hi = Math.max(hi, pts[k].value)
          lo = Math.min(lo, pts[k].value)
        }
        k++
      }
      if (k === 0) continue
      close[i] = pts[k - 1].value
      high[i] = isFinite(hi) ? hi : close[i]
      low[i] = isFinite(lo) ? lo : close[i]
    }
    return { close, high, low }
  }

  // ---------- легенда ----------

  private onCrosshair = (param: MouseEventParams<Time>) => {
    // событие вызвано перекрестием из другой панели — оно уже учтено
    if (!this.pointerInside && this.syncIdx >= 0) return
    this.syncIdx = -1
    if (this.pointerInside && app.sync.crosshair && paneCount.value > 1) {
      // правее последней свечи библиотека времени не сообщает — считаем его по номеру свечи сами,
      // иначе перекрестие в остальных окнах пропадает, стоит увести курсор за последнюю свечу
      let t: number | null = param.time !== undefined ? (param.time as number) - this.tz : null
      if (t === null && param.point && this.bars.length) {
        const lg = this.chart.timeScale().coordinateToLogical(param.point.x)
        if (lg !== null && lg > this.bars.length - 1) t = this.logicalToTime(lg)
      }
      if (t !== null && param.point) {
        const price = (param.paneIndex ?? 0) === 0 ? (this.main.coordinateToPrice(param.point.y) as number | null) : null
        crosshairBus.value = { pane: this.paneIndex, key: symbolKey(this.pane.symbol), time: t, price: price ?? NaN, span: this.tf.sec }
      } else if (crosshairBus.value?.pane === this.paneIndex) {
        crosshairBus.value = null
      }
    }
    let idx = -1
    if (param.time !== undefined && param.point) {
      const t = (param.time as number) - this.tz
      const i = lowerBound(this.bars, t)
      if (i < this.bars.length && this.bars[i].time === t) idx = i
    }
    if (idx !== this.hoverIdx) {
      this.hoverIdx = idx
      this.scheduleLegend()
    }
    // границу панелей могли перетащить мышью — события об этом нет, сверяемся при движении курсора
    if (this.ui.paneTops.length > 1) this.measurePanes()
  }

  private scheduleLegend() {
    if (this.legendRaf || this.disposed) return
    this.legendRaf = requestAnimationFrame(() => {
      this.legendRaf = 0
      this.updateLegend()
    })
  }

  private updateLegend() {
    const n = this.bars.length
    if (!n) {
      this.legend.value = null
      return
    }
    const i = this.hoverIdx >= 0 && this.hoverIdx < n ? this.hoverIdx : n - 1
    const b = this.bars[i]
    const base = i > 0 ? this.bars[i - 1].close : b.open
    const chg = b.close - base
    const ind: Record<string, number[]> = {}
    for (const r of this.inds) ind[r.inst.id] = r.out.map((a) => a[i])
    this.legend.value = {
      o: b.open,
      h: b.high,
      l: b.low,
      c: b.close,
      v: b.volume,
      chg,
      chgPct: base ? (chg / base) * 100 : 0,
      up: b.close >= b.open,
      ind,
    }
  }
}
