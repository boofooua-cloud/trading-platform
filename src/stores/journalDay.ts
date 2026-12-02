import { computed, reactive, shallowReactive, shallowRef, watch } from 'vue'
import { symbolKey, type SymbolRef } from '../types'
import { load, persist } from '../lib/storage'
import { dayInTz, dayStartSec } from '../lib/tzoffset'
import { DAY_SEC, entriesFromSetups, freshResult, levelsOf, parseTestText, shiftDay, uid, walk, type TestBook, type TestEntry, type TestResult } from '../lib/tests'
import { readJournal, type JournalAccount, type Trade } from '../lib/journalDb'
import { t } from '../lib/i18n'
import { app, currentTab, isPhone, paneCount, toast } from './app'
import { addDrawing, drawings, selection, type Drawing } from './drawings'
import { dateFocus } from './sync'
import { ensureM1, m1, sim, simNow, startSim, stopSim } from './sim'
import { embedded } from '../lib/embed'
import { addEntries, bookOf, ensureBook, evaluateTests, tests } from './tests'
import { chartAt } from '../chart/registry'
import { learn } from './tips'

/**
 * День журнала в терминале: записи журналов тестов и сделки настоящих счетов за выбранный день
 * списком в боковой панели. Строка открывает монету на графике в этот день, сама сделка рисуется
 * на графике «призраком» — позицией, которую нельзя сдвинуть и которой нет среди рисунков.
 * С этим же днём работает симулятор (stores/sim.ts).
 */
export const chartTz = () => app.view.tz
export const dayStart = (day: string) => dayStartSec(day, chartTz())
export const todayKey = () => dayInTz(Date.now() / 1000, chartTz())

const saved = load<{ day?: string; books?: string[]; accounts?: string[] }>('journalDay', {})
export const jd = reactive({
  day: /^\d{4}-\d{2}-\d{2}$/.test(saved.day ?? '') ? saved.day! : todayKey(),
  /** журналы тестов, чьи записи показаны; пусто — все */
  books: Array.isArray(saved.books) ? saved.books.filter((x) => typeof x === 'string') : ([] as string[]),
  /** настоящие счета, чьи сделки показаны */
  accounts: Array.isArray(saved.accounts) ? saved.accounts.filter((x) => typeof x === 'string') : ([] as string[]),
  /** запись, открытая на графике */
  focus: '',
})
persist('journalDay', jd, () => ({ day: jd.day, books: jd.books, accounts: jd.accounts }))

// ---------- сделки настоящих счетов (из базы журнала) ----------

export const journalAccounts = shallowRef<JournalAccount[]>([])
const journalTrades = shallowReactive<Record<string, Trade[]>>({})
let journalAt = 0

/** Перечитывает базу журнала сделок (не чаще раза в полминуты) */
export async function loadJournal(force = false) {
  if (!force && Date.now() - journalAt < 30_000) return
  journalAt = Date.now()
  const { accounts, trades } = await readJournal()
  journalAccounts.value = accounts
  for (const k of Object.keys(journalTrades)) if (!(k in trades)) delete journalTrades[k]
  Object.assign(journalTrades, trades)
}

// ---------- записи дня ----------

export interface DayItem {
  id: string
  kind: 'test' | 'trade'
  ref: SymbolRef
  side: 1 | -1
  day: string
  /** время записи: вход сделки либо начало окна входа, сек */
  t: number
  entry: number
  /** название журнала или счёта и его цвет */
  source: string
  color: string
  e?: TestEntry
  book?: TestBook
  tr?: Trade
}

const bookOn = (id: string) => !jd.books.length || jd.books.includes(id)

function testItem(e: TestEntry): DayItem | null {
  const book = bookOf(e.book)
  if (!book) return null
  return { id: e.id, kind: 'test', ref: { exchange: e.ex, market: e.mk, symbol: e.sym }, side: e.side, day: e.day, t: e.t, entry: e.entry, source: book.name, color: book.color, e, book }
}
function tradeItem(tr: Trade, a: JournalAccount): DayItem {
  const t0 = tr.open / 1000
  return { id: tr.id, kind: 'trade', ref: { exchange: a.exchange, market: 'futures', symbol: tr.sym }, side: tr.side, day: dayInTz(t0, chartTz()), t: t0, entry: tr.entry, source: a.label, color: '#7d8799', tr }
}

/** Записи выбранного дня: тесты выбранных журналов и сделки выбранных счетов */
export const dayItems = computed<DayItem[]>(() => {
  const out: DayItem[] = []
  for (const e of tests.entries) {
    if (e.day !== jd.day || !bookOn(e.book)) continue
    const it = testItem(e)
    if (it) out.push(it)
  }
  const from = dayStart(jd.day) * 1000
  const to = from + DAY_SEC * 1000
  for (const a of journalAccounts.value) {
    if (!jd.accounts.includes(a.id)) continue
    for (const tr of journalTrades[a.id] ?? []) if (tr.open >= from && tr.open < to) out.push(tradeItem(tr, a))
  }
  return out.sort((a, b) => a.t - b.t || (a.ref.symbol < b.ref.symbol ? -1 : 1))
})

/** Дни, в которых есть что показать: день → число записей (по выбранным журналам и счетам) */
export const dayCounts = computed(() => {
  const out = new Map<string, number>()
  const add = (day: string) => out.set(day, (out.get(day) ?? 0) + 1)
  for (const e of tests.entries) if (bookOn(e.book)) add(e.day)
  const tz = chartTz()
  for (const a of journalAccounts.value) if (jd.accounts.includes(a.id)) for (const tr of journalTrades[a.id] ?? []) add(dayInTz(tr.open / 1000, tz))
  return out
})

/** Ближайший день с записями в сторону step; null — дальше записей нет */
export function nextDayWith(step: 1 | -1): string | null {
  const days = [...dayCounts.value.keys()].sort()
  if (step > 0) return days.find((d) => d > jd.day) ?? null
  return days.reverse().find((d) => d < jd.day) ?? null
}

export function setDay(day: string) {
  if (day === jd.day) return
  jd.day = day
  jd.focus = ''
  if (sim.on) beginSim()
}
export const stepDay = (step: 1 | -1) => setDay(shiftDay(jd.day, step))

/** Панель «Журнал» открыта (или идёт симуляция) — тогда сделки дня видны на графиках */
export const journalActive = computed(() => sim.on || currentTab.value === 'journal')

// ---------- открыть запись на графике ----------

/** Открывает монету записи во всех окнах; вне симуляции графики встают на день записи */
export function openItem(it: DayItem) {
  jd.focus = it.id
  for (let i = 0; i < paneCount.value; i++) {
    const p = app.panes[i].symbol
    if (p.exchange !== it.ref.exchange || p.market !== it.ref.market || p.symbol !== it.ref.symbol) app.panes[i].symbol = { ...it.ref }
  }
  selection.value = null
  if (isPhone.value) app.mobileTab = 'chart'
  if (sim.on) return
  const [y, m, d] = it.day.split('-').map(Number)
  // вошедшая сделка — график встаёт на момент входа, иначе на начало дня
  const at = it.e ? (it.e.res?.fill ?? dayStart(it.day)) : it.tr ? it.tr.open / 1000 : dayStart(it.day)
  dateFocus.value = { id: Date.now(), key: symbolKey(it.ref), y, m, d, at: Date.now(), t: at }
  for (let i = 0; i < paneCount.value; i++) chartAt(i)?.onDateFocus()
}

/** Следующая или предыдущая запись дня (стрелки, пробел) */
export function stepItem(step: number) {
  const list = dayItems.value
  if (!list.length) return
  let cur = list.findIndex((x) => x.id === jd.focus)
  if (cur < 0) cur = list.findIndex((x) => symbolKey(x.ref) === symbolKey(app.panes[Math.min(app.active, paneCount.value - 1)].symbol))
  const next = cur < 0 ? (step > 0 ? 0 : list.length - 1) : (cur + step + list.length) % list.length
  const keep = app.mobileTab
  openItem(list[next])
  app.mobileTab = keep
}

/** Открывает запись по идентификатору сделки журнала (ссылка из журнала сделок: параметр j) */
export async function openJournalLink(id: string): Promise<boolean> {
  const entryId = id.startsWith('tj_') ? id.slice(id.lastIndexOf(':') + 1) : ''
  let it: DayItem | null = null
  if (entryId) {
    const e = tests.entries.find((x) => x.id === entryId)
    it = e ? testItem(e) : null
    if (it && jd.books.length && !jd.books.includes(e!.book)) jd.books = []
  } else {
    await loadJournal(true)
    const acct = id.slice(0, id.indexOf(':'))
    const a = journalAccounts.value.find((x) => x.id === acct)
    const tr = a && (journalTrades[acct] ?? []).find((x) => x.id === id)
    if (a && tr) {
      if (!jd.accounts.includes(acct)) jd.accounts = [...jd.accounts, acct]
      it = tradeItem(tr, a)
    }
  }
  if (!it) return false
  if (sim.on) stopSim()
  jd.day = it.day
  app.panel = 'journal'
  app.panelOpen = true
  openItem(it)
  return true
}

// ---------- сделки дня на графике ----------

const posColor = '#4c8dff'

/** Позиция записи теста: вход, стоп и цель; в симуляции — без подсказок о том, чем всё кончилось */
function testGhost(e: TestEntry, book: TestBook): Drawing {
  const l = levelsOf(e, book)
  const r = sim.on ? undefined : e.res
  const t0 = r?.fill ?? e.t
  const end = sim.on ? Math.max(sim.end, e.until) : (r?.exit ?? Math.max(e.until, t0 + DAY_SEC))
  return { id: 'ghost:' + e.id, type: e.side > 0 ? 'long' : 'short', color: posColor, pts: [{ t: t0, p: l.entry }, { t: Math.max(end, t0 + 60), p: l.target }, { t: t0, p: l.stop }] }
}

/** Настоящая сделка: линия от входа к выходу; в симуляции — только то, что уже случилось */
function tradeGhost(tr: Trade, now: number | null): Drawing | null {
  const t0 = tr.open / 1000
  const t1 = tr.close / 1000
  if (now !== null && t0 > now) return null
  const win = tr.gross - tr.fee + tr.funding >= 0
  const base = { id: 'ghost:' + tr.id, color: tr.side > 0 ? '#1fb28a' : '#f0566b', width: 2 }
  if (!tr.close || !tr.exit || (now !== null && t1 > now)) return { ...base, type: 'hray', pts: [{ t: t0, p: tr.entry }], text: tr.side > 0 ? 'Long' : 'Short' }
  return { ...base, type: 'trend', color: win ? '#1fb28a' : '#f0566b', dash: 'dashed', pts: [{ t: t0, p: tr.entry }, { t: t1, p: tr.exit }], text: (tr.side > 0 ? 'Long ' : 'Short ') + (win ? '+' : '−') + Math.abs(tr.gross - tr.fee + tr.funding).toFixed(2) + ' $' }
}

/** момент симуляции с точностью до минуты: чаще призраки сделок пересчитывать незачем */
const simMinute = computed(() => (sim.on ? Math.floor(simNow.value / 60) * 60 : null))

/** «Призраки» дня по инструментам: позиции тестов и линии настоящих сделок */
export const ghosts = computed<Record<string, Drawing[]>>(() => {
  const out: Record<string, Drawing[]> = {}
  if (!journalActive.value) return out
  for (const it of dayItems.value) {
    const key = symbolKey(it.ref)
    let g: Drawing | null = null
    if (it.e && it.book) {
      // запись сделана с позиции на графике, и та ещё на месте — второй раз её не рисуем
      if (it.e.dr && drawings[key]?.some((d) => d.id === it.e!.dr)) continue
      g = testGhost(it.e, it.book)
    } else if (it.tr) g = tradeGhost(it.tr, simMinute.value)
    if (g) (out[key] ??= []).push(g)
  }
  return out
})

// ---------- запись с графика ----------

/** Запись из позиции на графике: день — по времени входа, окно входа — до правого края позиции */
function entryFromDrawing(d: Drawing, ref: SymbolRef, book: string): TestEntry {
  const t0 = d.pts[0].t
  return {
    id: uid(),
    book,
    ex: ref.exchange,
    mk: ref.market,
    sym: ref.symbol,
    side: d.type === 'long' ? 1 : -1,
    day: dayInTz(t0, chartTz()),
    t: t0,
    until: Math.max(d.pts[1].t, t0 + 60),
    entry: d.pts[0].p,
    stop: d.pts[2].p,
    target: d.pts[1].p,
    dr: d.id,
    at: Date.now(),
  }
}

/**
 * Добавляет позицию с графика в журнал тестов (по умолчанию — в журнал по умолчанию).
 * Позиция уже есть в этом журнале — её цены обновляются.
 */
export function addPositionToTests(d: Drawing, ref: SymbolRef, bookId?: string) {
  if ((d.type !== 'long' && d.type !== 'short') || d.pts.length < 3) return
  const book = (bookId && bookOf(bookId)) || ensureBook(t('Тесты'))
  const fresh = entryFromDrawing(d, ref, book.id)
  const have = tests.entries.find((e) => e.book === book.id && e.dr === d.id && !e.sc)
  if (have) {
    Object.assign(have, { side: fresh.side, day: fresh.day, t: fresh.t, until: fresh.until, entry: fresh.entry, stop: fresh.stop, target: fresh.target })
    toast(t('Запись в журнале «{name}» обновлена', { name: book.name }))
  } else {
    // та же позиция в другом журнале — это одна ситуация: её потом можно сравнить
    const twin = tests.entries.find((e) => e.dr === d.id && !e.sc)
    if (twin) {
      fresh.sit = twin.sit ??= uid()
      learn('tests-many')
    }
    addEntries([fresh])
    toast(t('{symbol} добавлен в журнал тестов «{name}»', { symbol: ref.symbol, name: book.name }))
  }
  evaluateTests()
}

/**
 * Записи из текста — по строке на запись: «29.11.2026 #SSVUSDT Short 2,493». Возвращает false,
 * если в тексте нет ни одной такой строки (тогда это не для журнала тестов).
 */
export function addTestsFromText(text: string, bookId?: string): boolean {
  const { list, lines } = parseTestText(text)
  if (!list.length) return false
  const book = (bookId && bookOf(bookId)) || ensureBook(t('Тесты'))
  const made = entriesFromSetups(list, { book: book.id, exchange: app.defaults.exchange, market: app.defaults.market, today: todayKey(), dayStart, existing: tests.entries })
  addEntries(made.entries)
  evaluateTests()
  const parts = [t('В журнал тестов «{name}» добавлено записей: {n}', { name: book.name, n: made.entries.length })]
  if (made.dups) parts.push(t('повторов пропущено: {n}', { n: made.dups }))
  if (lines.length) parts.push(t('не разобрано строк: {n}', { n: lines.length }))
  toast(parts.join('; '), lines.length ? 'error' : 'info', 7000)
  // показываем самый поздний из добавленных дней
  const last = made.entries.map((e) => e.day).sort().pop()
  if (last && !sim.on) {
    jd.day = last
    if (jd.books.length && !jd.books.includes(book.id)) jd.books = []
  }
  return true
}

/**
 * Превращает запись теста в настоящую позицию на графике: её стоп и цель можно двигать,
 * а запись следует за ней. Возвращает false, если позиция у записи уже есть.
 */
export function materialize(e: TestEntry): boolean {
  const book = bookOf(e.book)
  const key = symbolKey({ exchange: e.ex, market: e.mk, symbol: e.sym })
  if (!book || e.sc || (e.dr && drawings[key]?.some((d) => d.id === e.dr))) return false
  const g = testGhost(e, book)
  const d: Drawing = { ...g, id: uid(), pts: [{ t: e.t, p: g.pts[0].p }, { t: Math.max(e.until, e.t + 3600), p: g.pts[1].p }, { t: e.t, p: g.pts[2].p }] }
  addDrawing(key, d)
  Object.assign(e, { dr: d.id, stop: d.pts[2].p, target: d.pts[1].p })
  return true
}

/** В каких журналах уже есть эта позиция */
export const booksOfDrawing = (id: string) => tests.entries.filter((e) => e.dr === id && !e.sc).map((e) => e.book)

// позицию на графике подвинули — её записи в журналах следуют за ней
let syncTimer = 0
watch(
  drawings,
  () => {
    if (embedded) return
    clearTimeout(syncTimer)
    syncTimer = window.setTimeout(() => {
      let changed = false
      for (const e of tests.entries) {
        // запись с сохранённых графиков — снимок: за рисунком она не следует
        if (!e.dr || e.sc) continue
        const d = drawings[symbolKey({ exchange: e.ex, market: e.mk, symbol: e.sym })]?.find((x) => x.id === e.dr)
        if (!d || d.pts.length < 3 || (d.type !== 'long' && d.type !== 'short')) continue
        const side = d.type === 'long' ? 1 : -1
        if (e.entry === d.pts[0].p && e.stop === d.pts[2].p && e.target === d.pts[1].p && e.t === d.pts[0].t && e.side === side) continue
        Object.assign(e, { side, t: d.pts[0].t, until: Math.max(d.pts[1].t, d.pts[0].t + 60), entry: d.pts[0].p, stop: d.pts[2].p, target: d.pts[1].p, day: dayInTz(d.pts[0].t, chartTz()) })
        changed = true
      }
      if (changed) evaluateTests()
    }, 900)
  },
  { deep: true },
)

// ---------- симулятор ----------

/** Включает симуляцию выбранного дня (или начинает её заново) */
export function beginSim() {
  const start = dayStart(jd.day)
  if (start * 1000 >= Date.now()) {
    toast(t('Этот день ещё не начался — проигрывать нечего'), 'error')
    return
  }
  learn('sim')
  startSim(jd.day, start, start + DAY_SEC)
  loadSimBars()
}

/** Минутки нужны всем монетам дня (по ним идут оповещения и цены в списке) и монетам в окнах */
function loadSimBars() {
  if (!sim.on) return
  for (const it of dayItems.value) void ensureM1(it.ref)
  for (let i = 0; i < paneCount.value; i++) void ensureM1(app.panes[i].symbol)
}
watch([dayItems, () => app.panes.slice(0, paneCount.value).map((p) => symbolKey(p.symbol)).join()], loadSimBars)

// сработало оповещение симуляции — показываем журнал: там подсвеченная строка и кнопка «Открыть график»
watch(
  () => sim.fired,
  (a) => {
    if (!a || isPhone.value) return
    app.panel = 'journal'
    app.panelOpen = true
  },
)

/** Состояние записи теста на момент симуляции — по минуткам до этого момента, без взгляда в будущее */
export function simResult(e: TestEntry, book: TestBook, now: number): TestResult | null {
  const bars = m1[symbolKey({ exchange: e.ex, market: e.mk, symbol: e.sym })]
  if (!bars) return null
  const upto: typeof bars = []
  for (const b of bars) {
    if (b.time + 60 > now) break
    if (b.time + 60 > e.t) upto.push(b)
  }
  return walk(freshResult(e, book), upto, e, levelsOf(e, book), 60, book.horizon)
}
