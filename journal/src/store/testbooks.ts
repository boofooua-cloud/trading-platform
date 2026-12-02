import { watch } from 'vue'
import { load } from '../../../src/lib/storage'
import { dayInTz, dayStartSec, LOCAL_TZ } from '../../../src/lib/tzoffset'
import { entriesFromSetups, isFilled, levelsOf, parseTestText, type TestBook, type TestEntry } from '../../../src/lib/tests'
import { addEntries, evaluateTests, tests } from '../../../src/stores/tests'
import { sortTrades } from '../core/pack'
import type { Trade } from '../core/types'
import { state, trades } from './journal'

/**
 * Журналы тестов в журнале сделок — отдельные «счета»: их записи становятся сделками, и на них
 * работают те же сводки, список, календарь и риск. Один риск записи — riskUsd долларов журнала,
 * поэтому тесты сравнимы между собой и с настоящими счетами. Хранит их терминал (общее хранилище),
 * здесь они только читаются: в синхронизацию журнала и в базу сделок не попадают.
 */
export const TEST_PREFIX = 'tj_'
export const isTest = (acct: string) => acct.startsWith(TEST_PREFIX)
export const testAcct = (book: string) => TEST_PREFIX + book
export const bookIdOf = (acct: string) => acct.slice(TEST_PREFIX.length)
/** идентификатор записи теста по идентификатору её сделки; '' — это не сделка теста */
export const entryIdOf = (tradeId: string) => (isTest(tradeId) ? tradeId.slice(tradeId.lastIndexOf(':') + 1) : '')

/** Сделка журнала из записи теста; null — входа не было */
export function tradeOfEntry(e: TestEntry, b: TestBook): Trade | null {
  const r = e.res
  if (!isFilled(r)) return null
  const l = levelsOf(e, b)
  if (!(l.risk > 0)) return null
  const qty = b.riskUsd / l.risk
  const closed = r.st !== 'open'
  const exit = closed ? (r.px ?? l.entry) : 0
  return {
    id: `${testAcct(b.id)}:${e.sym}:${e.side > 0 ? 'L' : 'S'}:${e.id}`,
    acct: testAcct(b.id),
    sym: e.sym,
    side: e.side,
    open: r.fill! * 1000,
    close: closed ? (r.exit ?? r.fill!) * 1000 : 0,
    entry: l.entry,
    exit,
    qty,
    vol: qty * l.entry + (closed ? qty * exit : 0),
    gross: closed ? r.r * b.riskUsd : 0,
    fee: 0,
    funding: 0,
    fills: closed ? 2 : 1,
  }
}

function rebuild() {
  const want = new Set(tests.books.map((b) => testAcct(b.id)))
  for (let i = state.accounts.length - 1; i >= 0; i--) {
    const a = state.accounts[i]
    if (a.test && !want.has(a.id)) {
      state.accounts.splice(i, 1)
      delete trades[a.id]
    }
  }
  for (const b of tests.books) {
    const id = testAcct(b.id)
    const have = state.accounts.find((a) => a.id === id)
    if (have) Object.assign(have, { label: b.name, color: b.color })
    else state.accounts.push({ id, exchange: 'binance', label: b.name, hint: '', addedAt: 0, test: true, color: b.color })
    const list: Trade[] = []
    for (const e of tests.entries) {
      if (e.book !== b.id) continue
      const tr = tradeOfEntry(e, b)
      if (tr) list.push(tr)
    }
    trades[id] = sortTrades(list)
  }
}

let timer = 0
export function startTests() {
  rebuild()
  watch(
    tests,
    () => {
      clearTimeout(timer)
      timer = window.setTimeout(rebuild, 60)
    },
    { deep: true },
  )
  evaluateTests()
  // открытые записи живут дальше — время от времени досчитываем
  setInterval(() => document.visibilityState === 'visible' && evaluateTests(), 5 * 60_000)
}

// ---------- записи из текста ----------

interface TerminalPrefs {
  view?: { tz?: string }
  defaults?: { exchange?: 'binance' | 'bybit'; market?: 'spot' | 'futures' }
}
/** Пояс графиков и биржа по умолчанию — те же, что выбраны в терминале */
const terminal = () => load<TerminalPrefs>('app', {})
export const chartTz = () => terminal().view?.tz || LOCAL_TZ
export const dayStart = (day: string) => dayStartSec(day, chartTz())
export const todayKey = () => dayInTz(Date.now() / 1000, chartTz())

/** Что получится из текста: записи, повторы и строки, которые не удалось понять */
export function previewText(text: string, book: string) {
  const { list, lines } = parseTestText(text)
  const d = terminal().defaults
  const made = entriesFromSetups(list, { book, exchange: d?.exchange ?? 'binance', market: d?.market ?? 'futures', today: todayKey(), dayStart, existing: tests.entries })
  return { entries: made.entries, dups: made.dups, lines }
}

/** Добавляет записи из текста в журнал и сразу считает их результат */
export function addFromText(text: string, book: string) {
  const p = previewText(text, book)
  addEntries(p.entries)
  evaluateTests()
  return p
}
