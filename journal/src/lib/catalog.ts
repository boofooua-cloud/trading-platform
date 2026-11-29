import type { Period, TradeFilter } from '../core/filters'
import { RESULT_EDGES, SIZE_EDGES, isOrdered, metricOf, timeStart, type Bucket, type DimId, type MetricId, type Unit } from '../core/metrics'
import { fmtMoney, fmtRatio, fmtShort, fmtSpan } from './format'
import { locale, t } from './i18n'

/**
 * Каталог виджетов доски. Виджет — это метрика, разрез и вид; готовые виджеты каталога —
 * именованные сочетания, а «Свой виджет» собирается из тех же частей вручную.
 */
export type ViewId = 'number' | 'bars' | 'line' | 'area' | 'rows' | 'table'
/** Виджеты, которые не сводятся к «метрика × разрез» */
export type SpecialId = 'calendar' | 'heatmap' | 'trades' | 'positions' | 'balance' | 'risk' | 'text'

export interface WidgetDef {
  id: string
  /** своё название; пусто — название собирается само */
  title?: string
  /** из какого готового виджета сделан — по нему берётся название */
  preset?: string
  special?: SpecialId
  metric: MetricId
  dim?: DimId
  view: ViewId
  cumulative?: boolean
  bucket?: Bucket
  limit?: number
  bothEnds?: boolean
  /** для списка сделок: последние, лучшие или худшие */
  list?: 'recent' | 'best' | 'worst'
  /** текст заметки на доске */
  text?: string
  /** дополнительные условия отбора только для этого виджета */
  filter?: TradeFilter
  /** свой период вместо периода доски */
  period?: Period
  /** ширина в колонках (из 12) и высота в строках сетки */
  w: number
  h: number
}

export type CatId = 'profit' | 'stats' | 'risk' | 'volume' | 'fees' | 'balance' | 'trades' | 'time' | 'marks' | 'other'

export const CATEGORIES: { id: CatId; label: () => string }[] = [
  { id: 'profit', label: () => t('Доходы и прибыль') },
  { id: 'stats', label: () => t('Статистика') },
  { id: 'risk', label: () => t('Риск') },
  { id: 'balance', label: () => t('Баланс') },
  { id: 'trades', label: () => t('Сделки') },
  { id: 'time', label: () => t('Время') },
  { id: 'marks', label: () => t('Метки и категории') },
  { id: 'volume', label: () => t('Объём и оборот') },
  { id: 'fees', label: () => t('Комиссии и фандинг') },
  { id: 'other', label: () => t('Прочее') },
]

// ---------- названия частей ----------

export const METRIC_LABELS: Record<string, () => string> = {
  net: () => t('Чистая прибыль'),
  gross: () => t('Прибыль до комиссий'),
  profit: () => t('Сумма прибылей'),
  loss: () => t('Сумма убытков'),
  fees: () => t('Комиссии'),
  funding: () => t('Фандинг'),
  count: () => t('Число сделок'),
  winRate: () => t('Доля прибыльных'),
  lossRate: () => t('Доля убыточных'),
  profitFactor: () => t('Профит-фактор'),
  expectancy: () => t('Средняя сделка'),
  avgWin: () => t('Средняя прибыльная сделка'),
  avgLoss: () => t('Средняя убыточная сделка'),
  payoff: () => t('Прибыль к убытку'),
  avgPct: () => t('Средний процент сделки'),
  sumPct: () => t('Сумма процентов'),
  avgWinPct: () => t('Средняя прибыльная сделка, %'),
  avgLossPct: () => t('Средняя убыточная сделка, %'),
  best: () => t('Лучшая сделка'),
  worst: () => t('Худшая сделка'),
  bestPct: () => t('Лучшая сделка, %'),
  worstPct: () => t('Худшая сделка, %'),
  avgHold: () => t('Среднее время в сделке'),
  maxHold: () => t('Самая долгая сделка'),
  minHold: () => t('Самая короткая сделка'),
  volume: () => t('Оборот'),
  avgVolume: () => t('Средний оборот сделки'),
  size: () => t('Объём позиций'),
  avgSize: () => t('Средний размер позиции'),
  maxDD: () => t('Максимальная просадка'),
  maxDDPct: () => t('Максимальная просадка, % депозита'),
  recovery: () => t('Коэффициент восстановления'),
  growthPct: () => t('Прирост к депозиту'),
  avgDay: () => t('Средняя прибыль за день'),
  lossDev: () => t('Разброс убытков'),
  longShare: () => t('Доля лонгов'),
  winStreak: () => t('Серия прибыльных'),
  lossStreak: () => t('Серия убыточных'),
  feeShare: () => t('Доля комиссий в прибыли'),
  tradesPerDay: () => t('Сделок в день'),
}
export const metricLabel = (id: MetricId) => (METRIC_LABELS[id] ?? METRIC_LABELS.net)()

/** Пояснения к метрикам, смысл которых не очевиден из названия */
export const METRIC_HINTS: Record<string, () => string> = {
  profitFactor: () => t('Сумма прибылей, делённая на сумму убытков. Больше 1 — торговля в плюсе.'),
  expectancy: () => t('Сколько в среднем приносит одна сделка с учётом комиссий.'),
  payoff: () => t('Средняя прибыльная сделка, делённая на среднюю убыточную.'),
  recovery: () => t('Чистая прибыль, делённая на максимальную просадку: во сколько раз заработанное перекрывает худшее падение.'),
  maxDD: () => t('Самое большое падение накопленного результата от его максимума.'),
  maxDDPct: () => t('Та же просадка в процентах от средств на её вершине. Средства в прошлом восстановлены от нынешних, без пополнений и выводов.'),
  growthPct: () => t('Чистая прибыль в процентах от средств на начало периода. Пополнения и выводы не учитываются.'),
  lossDev: () => t('Насколько убытки отличаются друг от друга: чем меньше, тем ровнее стопы.'),
  sumPct: () => t('Сумма процентов по сделкам; процент сделки — её итог от стоимости позиции.'),
  feeShare: () => t('Какая часть заработанного «по ценам» ушла на комиссии.'),
  avgPct: () => t('Итог сделки в процентах от стоимости позиции, в среднем.'),
}

export const DIM_LABELS: Record<DimId, () => string> = {
  time: () => t('по времени'),
  weekday: () => t('по дням недели'),
  hour: () => t('по часу входа'),
  session: () => t('по торговым сессиям'),
  symbol: () => t('по монетам'),
  side: () => t('лонг и шорт'),
  account: () => t('по счетам'),
  tag: () => t('по причинам входа'),
  exit: () => t('по причинам выхода'),
  category: () => t('по категориям'),
  combo: () => t('по сочетаниям причин входа'),
  hold: () => t('по времени в сделке'),
  size: () => t('по размеру позиции'),
  result: () => t('по результату сделки'),
}

export const VIEW_LABELS: Record<ViewId, () => string> = {
  number: () => t('Число'),
  bars: () => t('Столбики'),
  line: () => t('Линия'),
  area: () => t('Область'),
  rows: () => t('Рейтинг'),
  table: () => t('Таблица'),
}

/** Какие виды подходят разрезу: по порядку — графики, без порядка — рейтинг; таблица — всегда */
export function viewsFor(dim: DimId | undefined): ViewId[] {
  if (!dim) return ['number']
  return isOrdered(dim) ? ['bars', 'line', 'area', 'table'] : ['rows', 'table']
}

export const BUCKET_LABELS: Record<Bucket, () => string> = {
  auto: () => t('шаг: авто'),
  hour: () => t('по часам'),
  day: () => t('по дням'),
  week: () => t('по неделям'),
  month: () => t('по месяцам'),
}

// ---------- подписи значений и строк ----------

export function fmtValue(unit: Unit, v: number, signed = false): string {
  if (Number.isNaN(v)) return '—'
  if (unit === 'usd') return fmtMoney(v, { sign: signed })
  if (unit === 'pct') return (signed && v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toFixed(Math.abs(v) >= 100 ? 0 : 1) + '%'
  if (unit === 'ratio') return fmtRatio(v)
  if (unit === 'time') return fmtSpan(v)
  return Number.isInteger(v) ? String(v) : v.toFixed(1)
}

/** Коротко — для осей */
export function fmtAxis(unit: Unit, v: number): string {
  if (unit === 'pct') return Math.abs(v) >= 10 || Number.isInteger(v) ? v.toFixed(0) + '%' : v.toFixed(1) + '%'
  if (unit === 'time') return fmtSpan(v)
  if (unit === 'ratio') return v.toFixed(1)
  return fmtShort(v, false)
}

export const fmtMetric = (id: MetricId, v: number) => {
  const d = metricOf(id)
  return fmtValue(d.unit, v, d.signed)
}

const WEEKDAYS = () => [t('Пн'), t('Вт'), t('Ср'), t('Чт'), t('Пт'), t('Сб'), t('Вс')]
const WEEKDAYS_FULL = () => [t('Понедельник'), t('Вторник'), t('Среда'), t('Четверг'), t('Пятница'), t('Суббота'), t('Воскресенье')]
const SESSION_NAMES = () => [t('Азия'), t('Европа'), t('США'), t('Вечер')]
const HOLD_NAMES = () => [t('до 5 мин'), t('5–15 мин'), t('15–60 мин'), t('1–4 ч'), t('4–24 ч'), t('дольше суток')]

function edgeLabel(edges: number[], i: number, fmt: (v: number) => string): string {
  const lo = i > 0 ? edges[i - 1] : -Infinity
  const hi = edges[i]
  if (lo === -Infinity) return '< ' + fmt(hi)
  if (hi === Infinity) return '≥ ' + fmt(lo)
  return `${fmt(lo)}…${fmt(hi)}`
}

export interface LabelCtx {
  weekStart: number
  tzMin: number
  bucket?: Exclude<Bucket, 'auto'>
  accountName(id: string): string
}

/** Подпись строки разреза: короткая (для оси) и полная (для подсказки и таблицы) */
export function rowLabel(dim: DimId, key: string, c: LabelCtx): { short: string; full: string } {
  const same = (s: string) => ({ short: s, full: s })
  switch (dim) {
    case 'time': {
      const b = c.bucket ?? 'day'
      const ms = timeStart(Number(key), b, c)
      const d = new Date(ms)
      if (b === 'hour') return { short: d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }), full: d.toLocaleString(locale(), { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) }
      if (b === 'month') return { short: d.toLocaleDateString(locale(), { month: 'short' }), full: d.toLocaleDateString(locale(), { month: 'long', year: 'numeric' }) }
      const short = d.toLocaleDateString(locale(), { day: 'numeric', month: 'numeric' })
      if (b === 'week') return { short, full: `${d.toLocaleDateString(locale(), { day: 'numeric', month: 'short' })} – ${new Date(ms + 6 * 86_400_000).toLocaleDateString(locale(), { day: 'numeric', month: 'short', year: 'numeric' })}` }
      return { short, full: d.toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) }
    }
    case 'weekday': {
      const i = (Number(key) + c.weekStart) % 7
      return { short: WEEKDAYS()[i], full: WEEKDAYS_FULL()[i] }
    }
    case 'hour':
      return { short: key, full: `${key}:00–${Number(key) + 1}:00` }
    case 'session':
      return same(SESSION_NAMES()[Number(key)] ?? key)
    case 'hold':
      return same(HOLD_NAMES()[Number(key)] ?? key)
    case 'size':
      return same(edgeLabel(SIZE_EDGES, Number(key), (v) => fmtShort(v, false) + ' $'))
    case 'result':
      return same(edgeLabel(RESULT_EDGES, Number(key), (v) => fmtShort(v, true) + ' $'))
    case 'side':
      return same(key === 'long' ? t('Лонг') : t('Шорт'))
    case 'account':
      return same(c.accountName(key))
    default:
      return same(key)
  }
}

// ---------- готовые виджеты ----------

export interface Preset {
  id: string
  cat: CatId
  title: () => string
  def: Omit<WidgetDef, 'id' | 'preset'>
}

const num = (metric: MetricId): Preset['def'] => ({ metric, view: 'number', w: 3, h: 2 })
const chart = (metric: MetricId, dim: DimId, view: ViewId = 'bars', extra: Partial<WidgetDef> = {}): Preset['def'] => ({ metric, dim, view, w: 6, h: 4, ...extra })
const rank = (metric: MetricId, dim: DimId, extra: Partial<WidgetDef> = {}): Preset['def'] => ({ metric, dim, view: 'rows', limit: 8, w: 4, h: 5, ...extra })
const special = (id: SpecialId, w: number, h: number, extra: Partial<WidgetDef> = {}): Preset['def'] => ({ special: id, metric: 'net', view: 'number', w, h, ...extra })

export const PRESETS: Preset[] = [
  // доходы и прибыль
  { id: 'net', cat: 'profit', title: () => t('Чистая прибыль ($)'), def: num('net') },
  { id: 'net-time', cat: 'profit', title: () => t('Прибыль по дням'), def: chart('net', 'time') },
  { id: 'net-cum', cat: 'profit', title: () => t('Накопленная прибыль ($)'), def: chart('net', 'time', 'area', { cumulative: true, w: 8 }) },
  { id: 'calendar', cat: 'profit', title: () => t('Календарь прибыли'), def: special('calendar', 6, 6) },
  { id: 'months', cat: 'profit', title: () => t('Итоги по месяцам'), def: chart('net', 'time', 'table', { bucket: 'month', h: 5 }) },
  { id: 'profit-factor', cat: 'profit', title: () => t('Профит-фактор'), def: num('profitFactor') },
  { id: 'expectancy', cat: 'profit', title: () => t('Математическое ожидание ($)'), def: num('expectancy') },
  { id: 'avg-win', cat: 'profit', title: () => t('Средняя плюсовая сделка ($)'), def: num('avgWin') },
  { id: 'avg-loss', cat: 'profit', title: () => t('Средняя минусовая сделка ($)'), def: num('avgLoss') },
  { id: 'avg-win-pct', cat: 'profit', title: () => t('Средняя плюсовая сделка (%)'), def: num('avgWinPct') },
  { id: 'avg-loss-pct', cat: 'profit', title: () => t('Средняя минусовая сделка (%)'), def: num('avgLossPct') },
  { id: 'avg-pct', cat: 'profit', title: () => t('Средний процент по сделке (%)'), def: num('avgPct') },
  { id: 'sum-pct', cat: 'profit', title: () => t('Сумма процентов (%)'), def: num('sumPct') },
  { id: 'avg-day', cat: 'profit', title: () => t('Средняя прибыль за день ($)'), def: num('avgDay') },
  { id: 'best', cat: 'profit', title: () => t('Лучшая сделка ($)'), def: num('best') },
  { id: 'worst', cat: 'profit', title: () => t('Худшая сделка ($)'), def: num('worst') },
  { id: 'net-symbol', cat: 'profit', title: () => t('Прибыль по монетам ($)'), def: rank('net', 'symbol', { bothEnds: true }) },
  { id: 'profit-symbol', cat: 'profit', title: () => t('Распределение прибыли по монетам'), def: rank('profit', 'symbol') },
  { id: 'loss-symbol', cat: 'profit', title: () => t('Распределение убытков по монетам'), def: rank('loss', 'symbol') },
  { id: 'pf-symbol', cat: 'profit', title: () => t('Профит-фактор по монетам'), def: rank('profitFactor', 'symbol') },
  { id: 'sum-pct-symbol', cat: 'profit', title: () => t('Сумма процентов по монетам (%)'), def: rank('sumPct', 'symbol', { bothEnds: true }) },
  { id: 'net-side', cat: 'profit', title: () => t('Прибыль: лонг и шорт'), def: rank('net', 'side', { h: 3 }) },
  { id: 'net-account', cat: 'profit', title: () => t('Прибыль по счетам ($)'), def: rank('net', 'account', { h: 3 }) },
  { id: 'net-hold', cat: 'profit', title: () => t('Прибыль по времени в сделке'), def: chart('net', 'hold') },
  { id: 'net-size', cat: 'profit', title: () => t('Прибыль по размеру позиции'), def: chart('net', 'size') },
  { id: 'result-dist', cat: 'profit', title: () => t('Распределение сделок по результату'), def: chart('count', 'result') },
  { id: 'net-session', cat: 'profit', title: () => t('Прибыль по торговым сессиям'), def: chart('net', 'session', 'bars', { w: 4 }) },

  // статистика
  { id: 'win-rate', cat: 'stats', title: () => t('Процент плюсовых сделок'), def: num('winRate') },
  { id: 'loss-rate', cat: 'stats', title: () => t('Процент минусовых сделок'), def: num('lossRate') },
  { id: 'payoff', cat: 'stats', title: () => t('Коэффициент прибыльности'), def: num('payoff') },
  { id: 'win-streak', cat: 'stats', title: () => t('Лучшая серия прибыльных сделок'), def: num('winStreak') },
  { id: 'loss-streak', cat: 'stats', title: () => t('Худшая серия убыточных сделок'), def: num('lossStreak') },
  { id: 'win-rate-time', cat: 'stats', title: () => t('Процент плюсовых сделок во времени'), def: chart('winRate', 'time', 'line', { cumulative: true }) },
  { id: 'win-rate-symbol', cat: 'stats', title: () => t('Процент выигрыша по монетам'), def: rank('winRate', 'symbol') },
  { id: 'expectancy-session', cat: 'stats', title: () => t('Мат. ожидание по торговым сессиям ($)'), def: chart('expectancy', 'session', 'bars', { w: 4 }) },
  { id: 'expectancy-symbol', cat: 'stats', title: () => t('Мат. ожидание по монетам ($)'), def: rank('expectancy', 'symbol', { bothEnds: true }) },
  { id: 'best-pct', cat: 'stats', title: () => t('Лучшая сделка (%)'), def: num('bestPct') },
  { id: 'worst-pct', cat: 'stats', title: () => t('Худшая сделка (%)'), def: num('worstPct') },

  // риск
  { id: 'risk-today', cat: 'risk', title: () => t('Лимиты на сегодня'), def: special('risk', 4, 4) },
  { id: 'max-dd', cat: 'risk', title: () => t('Максимальная просадка ($)'), def: num('maxDD') },
  { id: 'max-dd-pct', cat: 'risk', title: () => t('Максимальная просадка депозита (%)'), def: num('maxDDPct') },
  { id: 'recovery', cat: 'risk', title: () => t('Коэффициент восстановления'), def: num('recovery') },
  { id: 'loss-dev', cat: 'risk', title: () => t('Отклонение от среднего убытка ($)'), def: num('lossDev') },
  { id: 'loss-time', cat: 'risk', title: () => t('Убытки по дням ($)'), def: chart('loss', 'time') },
  { id: 'dd-time', cat: 'risk', title: () => t('Просадка во времени ($)'), def: chart('maxDD', 'time', 'area', { cumulative: true }) },
  { id: 'worst-list', cat: 'risk', title: () => t('Худшие сделки'), def: special('trades', 6, 5, { list: 'worst' }) },

  // баланс
  { id: 'balance', cat: 'balance', title: () => t('Баланс'), def: special('balance', 8, 4) },
  { id: 'growth', cat: 'balance', title: () => t('Прирост к депозиту (%)'), def: num('growthPct') },
  { id: 'growth-time', cat: 'balance', title: () => t('Прирост к депозиту по дням (%)'), def: chart('growthPct', 'time') },
  { id: 'growth-cum', cat: 'balance', title: () => t('Накопленный прирост к депозиту (%)'), def: chart('growthPct', 'time', 'area', { cumulative: true }) },
  { id: 'positions', cat: 'balance', title: () => t('Открытые позиции'), def: special('positions', 6, 3) },

  // сделки
  { id: 'count', cat: 'trades', title: () => t('Счётчик сделок'), def: num('count') },
  { id: 'count-time', cat: 'trades', title: () => t('Число сделок по дням'), def: chart('count', 'time') },
  { id: 'per-day', cat: 'trades', title: () => t('Сделок в день в среднем'), def: num('tradesPerDay') },
  { id: 'count-symbol', cat: 'trades', title: () => t('Распределение по монетам'), def: rank('count', 'symbol') },
  { id: 'count-side', cat: 'trades', title: () => t('Распределение по лонг/шорт'), def: rank('count', 'side', { h: 3 }) },
  { id: 'count-account', cat: 'trades', title: () => t('Счётчик сделок по счетам'), def: rank('count', 'account', { h: 3 }) },
  { id: 'long-share', cat: 'trades', title: () => t('Доля лонгов (%)'), def: num('longShare') },
  { id: 'avg-size', cat: 'trades', title: () => t('Средний размер позиции ($)'), def: num('avgSize') },
  { id: 'recent', cat: 'trades', title: () => t('Последние сделки'), def: special('trades', 6, 5, { list: 'recent' }) },
  { id: 'best-list', cat: 'trades', title: () => t('Лучшие сделки'), def: special('trades', 6, 5, { list: 'best' }) },

  // время
  { id: 'heatmap', cat: 'time', title: () => t('Прибыль: день недели × час'), def: special('heatmap', 8, 5) },
  { id: 'net-hour', cat: 'time', title: () => t('Прибыль по времени суток'), def: chart('net', 'hour') },
  { id: 'win-rate-hour', cat: 'time', title: () => t('Процент выигрыша по времени суток'), def: chart('winRate', 'hour') },
  { id: 'count-hour', cat: 'time', title: () => t('Число сделок по времени суток'), def: chart('count', 'hour') },
  { id: 'net-weekday', cat: 'time', title: () => t('Прибыль по дням недели'), def: chart('net', 'weekday', 'bars', { w: 4 }) },
  { id: 'win-rate-weekday', cat: 'time', title: () => t('Процент выигрыша по дням недели'), def: chart('winRate', 'weekday', 'bars', { w: 4 }) },
  { id: 'avg-hold', cat: 'time', title: () => t('Среднее время удержания'), def: num('avgHold') },
  { id: 'max-hold', cat: 'time', title: () => t('Максимальное время удержания'), def: num('maxHold') },
  { id: 'min-hold', cat: 'time', title: () => t('Минимальное время удержания'), def: num('minHold') },
  { id: 'hold-symbol', cat: 'time', title: () => t('Среднее время сделки по монетам'), def: rank('avgHold', 'symbol') },
  { id: 'win-rate-hold', cat: 'time', title: () => t('Процент выигрыша по времени в сделке'), def: chart('winRate', 'hold') },

  // метки и категории
  { id: 'net-tag', cat: 'marks', title: () => t('Прибыль по причинам входа'), def: rank('net', 'tag', { bothEnds: true }) },
  { id: 'win-rate-tag', cat: 'marks', title: () => t('Процент выигрыша по причинам входа'), def: rank('winRate', 'tag') },
  { id: 'count-tag', cat: 'marks', title: () => t('Число сделок по причинам входа'), def: rank('count', 'tag') },
  { id: 'net-combo', cat: 'marks', title: () => t('Прибыль по сочетаниям причин входа'), def: rank('net', 'combo', { bothEnds: true, w: 6 }) },
  { id: 'win-rate-combo', cat: 'marks', title: () => t('Процент выигрыша по сочетаниям причин входа'), def: rank('winRate', 'combo', { w: 6 }) },
  { id: 'net-exit', cat: 'marks', title: () => t('Прибыль по причинам выхода'), def: rank('net', 'exit', { bothEnds: true }) },
  { id: 'count-exit', cat: 'marks', title: () => t('Типы выхода'), def: rank('count', 'exit') },
  { id: 'net-category', cat: 'marks', title: () => t('Прибыль по категориям ($)'), def: rank('net', 'category') },
  { id: 'win-rate-category', cat: 'marks', title: () => t('Процент выигрыша по категориям'), def: rank('winRate', 'category') },

  // объём и оборот
  { id: 'volume', cat: 'volume', title: () => t('Оборот ($)'), def: num('volume') },
  { id: 'volume-time', cat: 'volume', title: () => t('Оборот по дням ($)'), def: chart('volume', 'time') },
  { id: 'volume-cum', cat: 'volume', title: () => t('Накопленный оборот ($)'), def: chart('volume', 'time', 'area', { cumulative: true }) },
  { id: 'volume-symbol', cat: 'volume', title: () => t('Оборот по монетам ($)'), def: rank('volume', 'symbol') },
  { id: 'avg-volume', cat: 'volume', title: () => t('Средний оборот сделки ($)'), def: num('avgVolume') },
  { id: 'size-symbol', cat: 'volume', title: () => t('Средний размер позиции по монетам ($)'), def: rank('avgSize', 'symbol') },
  { id: 'size-time', cat: 'volume', title: () => t('Объём позиций по дням ($)'), def: chart('size', 'time') },

  // комиссии и фандинг
  { id: 'fees', cat: 'fees', title: () => t('Комиссия ($)'), def: num('fees') },
  { id: 'fees-time', cat: 'fees', title: () => t('Комиссия по дням ($)'), def: chart('fees', 'time') },
  { id: 'fees-cum', cat: 'fees', title: () => t('Накопленная комиссия ($)'), def: chart('fees', 'time', 'area', { cumulative: true }) },
  { id: 'fees-symbol', cat: 'fees', title: () => t('Комиссия по монетам ($)'), def: rank('fees', 'symbol') },
  { id: 'fee-share', cat: 'fees', title: () => t('Доля комиссий в прибыли (%)'), def: num('feeShare') },
  { id: 'funding', cat: 'fees', title: () => t('Фандинг ($)'), def: num('funding') },
  { id: 'funding-time', cat: 'fees', title: () => t('Фандинг по дням ($)'), def: chart('funding', 'time') },
  { id: 'gross', cat: 'fees', title: () => t('Прибыль до комиссий ($)'), def: num('gross') },

  // прочее
  { id: 'text', cat: 'other', title: () => t('Заметка на доске'), def: special('text', 4, 3) },
]

const PRESET_BY_ID = new Map(PRESETS.map((p) => [p.id, p]))
export const presetOf = (id: string | undefined) => (id ? PRESET_BY_ID.get(id) : undefined)

let seq = 0
export const newId = () => Date.now().toString(36) + (seq++).toString(36) + Math.random().toString(36).slice(2, 6)

export function fromPreset(id: string, extra: Partial<WidgetDef> = {}): WidgetDef {
  const p = PRESET_BY_ID.get(id) ?? PRESETS[0]
  return { ...p.def, ...extra, id: newId(), preset: p.id }
}

/** Название виджета: своё, из каталога (пока состав не меняли) или собранное из частей */
export function widgetTitle(w: WidgetDef): string {
  if (w.title) return w.title
  const p = presetOf(w.preset)
  if (p && p.def.metric === w.metric && p.def.dim === w.dim && p.def.special === w.special && !!p.def.cumulative === !!w.cumulative && (p.def.list ?? '') === (w.list ?? '')) return p.title()
  if (w.special) return p?.title() ?? ''
  const base = metricLabel(w.metric)
  if (!w.dim) return base
  return `${base} ${DIM_LABELS[w.dim]()}${w.cumulative ? ' · ' + t('нарастающим итогом') : ''}`
}

// ---------- шаблоны досок ----------

export interface BoardTemplate {
  id: string
  name: () => string
  about: () => string
  widgets: () => WidgetDef[]
}

const make = (list: (string | [string, Partial<WidgetDef>])[]): WidgetDef[] => list.map((x) => (typeof x === 'string' ? fromPreset(x) : fromPreset(x[0], x[1])))

export const TEMPLATES: BoardTemplate[] = [
  {
    id: 'overview',
    name: () => t('Обзор'),
    about: () => t('Главное на одном экране: результат, кривая итога, календарь, монеты.'),
    widgets: () => make(['net', 'win-rate', 'profit-factor', 'max-dd', ['net-cum', { w: 8 }], ['positions', { w: 4, h: 4 }], ['net-time', { w: 8 }], ['net-symbol', { h: 4 }], 'calendar', ['recent', { h: 6 }]]),
  },
  {
    id: 'risk',
    name: () => t('Риск и дисциплина'),
    about: () => t('Лимиты на сегодня, просадка, серии убытков, худшие сделки.'),
    widgets: () => make(['risk-today', ['dd-time', { w: 8 }], 'max-dd', 'max-dd-pct', 'recovery', 'loss-streak', ['loss-time', { w: 6 }], ['result-dist', { w: 6 }], 'worst-list', ['loss-symbol', { w: 6 }]]),
  },
  {
    id: 'time',
    name: () => t('Время и привычки'),
    about: () => t('В какие дни и часы торговля удаётся, сколько держатся сделки.'),
    widgets: () => make(['heatmap', ['net-weekday', { h: 5 }], 'net-hour', 'win-rate-hour', 'avg-hold', 'max-hold', 'per-day', 'count', ['net-hold', { w: 6 }], ['net-session', { w: 6 }]]),
  },
  {
    id: 'marks',
    name: () => t('Монеты и причины входа'),
    about: () => t('Что приносит деньги: монеты, причины входа и выхода, стороны.'),
    widgets: () => make([['net-symbol', { w: 6, limit: 12 }], ['win-rate-symbol', { w: 6 }], ['net-tag', { w: 6 }], ['win-rate-tag', { w: 6 }], ['net-exit', { w: 6 }], ['net-combo', { w: 6 }], ['net-side', { w: 6 }], ['count-side', { w: 6 }]]),
  },
  {
    id: 'costs',
    name: () => t('Комиссии и оборот'),
    about: () => t('Сколько стоит торговля: комиссии, фандинг, оборот.'),
    widgets: () => make(['fees', 'funding', 'fee-share', 'volume', ['fees-cum', { w: 6 }], ['volume-time', { w: 6 }], ['fees-symbol', { w: 6 }], ['volume-symbol', { w: 6 }]]),
  },
  { id: 'empty', name: () => t('Пустая доска'), about: () => t('Соберите свою с нуля.'), widgets: () => [] },
]
