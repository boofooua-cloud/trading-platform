import { computed, reactive } from 'vue'
import { KLINE_TFS, klinesFrom } from '../lib/klines'
import { load, persist } from '../lib/storage'
import { embedded } from '../lib/embed'
import { loadTest, saveTest } from '../lib/testJournal'
import type { TestEntry as SceneEntry } from '../lib/scene'
import { BOOK_COLORS, DAY_SEC, DEFAULT_BOOK, entryKey, freshResult, levelsOf, resultValid, uid, walk, type TestBook, type TestEntry, type TestResult } from '../lib/tests'

/**
 * Журналы тестов — общие для терминала и журнала сделок: оба приложения открыты с одного адреса
 * и читают одно хранилище. Изменение в одной вкладке сразу видно в другой.
 */
interface Saved {
  books?: Partial<TestBook>[]
  def?: string
  entries?: Partial<TestEntry>[]
}

const num = (v: unknown, def: number, min: number, max: number) => (typeof v === 'number' && isFinite(v) ? Math.min(max, Math.max(min, v)) : def)

function cleanBook(raw: Partial<TestBook> | undefined, i: number): TestBook | null {
  if (!raw || typeof raw.id !== 'string' || !raw.id) return null
  return {
    id: raw.id.slice(0, 16),
    name: String(raw.name ?? '').slice(0, 40) || '—',
    color: typeof raw.color === 'string' && /^#[0-9a-f]{6}$/i.test(raw.color) ? raw.color : BOOK_COLORS[i % BOOK_COLORS.length],
    stopPct: num(raw.stopPct, DEFAULT_BOOK.stopPct, 0.01, 50),
    rr: num(raw.rr, DEFAULT_BOOK.rr, 0.1, 100),
    riskUsd: num(raw.riskUsd, DEFAULT_BOOK.riskUsd, 0.01, 1e9),
    horizon: num(raw.horizon, DEFAULT_BOOK.horizon, 1, 365),
  }
}

function cleanEntry(raw: Partial<TestEntry> | undefined): TestEntry | null {
  if (!raw || typeof raw.id !== 'string' || typeof raw.book !== 'string' || typeof raw.sym !== 'string') return null
  if ((raw.ex !== 'binance' && raw.ex !== 'bybit') || (raw.mk !== 'spot' && raw.mk !== 'futures')) return null
  if (!(Number(raw.entry) > 0) || !isFinite(Number(raw.t)) || !/^\d{4}-\d{2}-\d{2}$/.test(String(raw.day))) return null
  const e: TestEntry = {
    id: raw.id,
    book: raw.book,
    ex: raw.ex,
    mk: raw.mk,
    sym: raw.sym.slice(0, 24),
    side: raw.side === -1 ? -1 : 1,
    day: String(raw.day),
    t: Number(raw.t),
    until: Number(raw.until) > Number(raw.t) ? Number(raw.until) : Number(raw.t) + DAY_SEC,
    entry: Number(raw.entry),
    at: Number(raw.at) || 0,
  }
  if (Number(raw.stop) > 0) e.stop = Number(raw.stop)
  if (Number(raw.target) > 0) e.target = Number(raw.target)
  if (raw.note) e.note = String(raw.note).slice(0, 2000)
  if (raw.sit) e.sit = String(raw.sit).slice(0, 16)
  if (raw.dr) e.dr = String(raw.dr).slice(0, 24)
  if (raw.sc) e.sc = String(raw.sc).slice(0, 32)
  if (raw.res && typeof raw.res === 'object' && typeof raw.res.k === 'string') e.res = raw.res as TestResult
  return e
}

function parse(saved: Saved | null) {
  const books = (saved?.books ?? []).map(cleanBook).filter((b): b is TestBook => !!b)
  const ids = new Set(books.map((b) => b.id))
  const entries = (saved?.entries ?? []).map(cleanEntry).filter((e): e is TestEntry => !!e && ids.has(e.book))
  return { books, def: ids.has(String(saved?.def)) ? String(saved?.def) : (books[0]?.id ?? ''), entries }
}

export const tests = reactive(parse(load<Saved | null>('tests', null)))
persist('tests', tests, () => tests, 300)

// другая вкладка (терминал или журнал) изменила журналы — подхватываем
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== 'tvx:tests' || !e.newValue) return
    try {
      const next = parse(JSON.parse(e.newValue))
      if (JSON.stringify(next) === JSON.stringify(tests)) return
      tests.books.splice(0, tests.books.length, ...next.books)
      tests.entries.splice(0, tests.entries.length, ...next.entries)
      tests.def = next.def
    } catch {
      /* чужая запись с ошибкой — остаёмся при своём */
    }
  })
}

// ---------- журналы ----------

export const bookOf = (id: string) => tests.books.find((b) => b.id === id)
export const defaultBook = computed(() => bookOf(tests.def) ?? tests.books[0])

export function createBook(name: string, patch: Partial<TestBook> = {}): TestBook {
  const b: TestBook = { id: uid(), name: name.trim().slice(0, 40) || '—', color: BOOK_COLORS[tests.books.length % BOOK_COLORS.length], ...DEFAULT_BOOK, ...patch }
  tests.books.push(b)
  if (!bookOf(tests.def)) tests.def = b.id
  return tests.books[tests.books.length - 1]
}

/** Журнал по умолчанию; первого ещё нет — создаётся с названием name */
export function ensureBook(name: string): TestBook {
  return defaultBook.value ?? createBook(name)
}

export function deleteBook(id: string) {
  const i = tests.books.findIndex((b) => b.id === id)
  if (i < 0) return
  tests.books.splice(i, 1)
  for (let k = tests.entries.length - 1; k >= 0; k--) if (tests.entries[k].book === id) tests.entries.splice(k, 1)
  if (tests.def === id) tests.def = tests.books[0]?.id ?? ''
}

// ---------- записи ----------

export const entriesOf = (book: string) => tests.entries.filter((e) => e.book === book)

export function addEntries(list: TestEntry[]) {
  tests.entries.push(...list)
}

export function removeEntry(id: string) {
  const i = tests.entries.findIndex((e) => e.id === id)
  if (i >= 0) tests.entries.splice(i, 1)
}

/**
 * Удаляет запись; если она взята с сохранённых графиков — убирает позицию и оттуда, иначе запись
 * вернулась бы при следующей сверке со сценой.
 */
export async function dropEntry(id: string) {
  const e = tests.entries.find((x) => x.id === id)
  removeEntry(id)
  if (!e?.sc || !e.dr) return
  try {
    const scene = await loadTest(e.sc)
    if (!scene || !scene.list.some((p) => p.id === e.dr)) return
    scene.list = scene.list.filter((p) => p.id !== e.dr)
    await saveTest(scene)
  } catch {
    /* база журнала недоступна — запись удалена только здесь */
  }
}

// ---------- сохранённые графики ----------

/** идентификатор записи позиции сцены: один и тот же на всех устройствах */
export const sceneEntryId = (scene: string, pos: string) => `${scene}-${pos}`

/**
 * Приводит записи в соответствие сохранённым графикам: каждая позиция сцены — запись журнала тестов
 * (журнал сцены или журнал по умолчанию). Позицию убрали из сцены — уходит и запись. Возвращает,
 * изменилось ли что-нибудь. dayOf — день по моменту времени в поясе графиков.
 */
export function syncSceneEntries(scene: SceneEntry, dayOf: (sec: number) => string, defaultName: string): boolean {
  const book = bookOf(scene.book ?? '') ?? ensureBook(defaultName)
  let changed = false
  const keep = new Set<string>()
  for (const p of scene.list) {
    if (!(p.entry > 0) || !(p.stop > 0) || !(p.target > 0)) continue
    const id = sceneEntryId(scene.id, p.id)
    // позицию уже ведут в этом журнале (колба на её панели) — второй записи не нужно
    if (tests.entries.some((e) => e.dr === p.id && !e.sc && e.book === book.id)) continue
    keep.add(id)
    const fresh = {
      book: book.id,
      ex: p.ref.exchange,
      mk: p.ref.market,
      sym: p.ref.symbol,
      side: (p.side === 'long' ? 1 : -1) as 1 | -1,
      day: dayOf(p.t),
      t: p.t,
      until: Math.max(p.t2, p.t + 60),
      entry: p.entry,
      stop: p.stop,
      target: p.target,
    }
    const have = tests.entries.find((e) => e.id === id)
    if (!have) {
      tests.entries.push({ id, ...fresh, dr: p.id, sc: scene.id, at: scene.at || Date.now() })
      changed = true
    } else if ((Object.keys(fresh) as (keyof typeof fresh)[]).some((k) => have[k] !== fresh[k])) {
      Object.assign(have, fresh)
      changed = true
    }
  }
  for (let i = tests.entries.length - 1; i >= 0; i--) {
    const e = tests.entries[i]
    if (e.sc === scene.id && !keep.has(e.id)) {
      tests.entries.splice(i, 1)
      changed = true
    }
  }
  return changed
}

/** Запись, по которой ведётся позиция сохранённых графиков: своя или уже заведённая с панели позиции */
export const entryOfPos = (sceneId: string, posId: string) =>
  tests.entries.find((e) => e.id === sceneEntryId(sceneId, posId)) ?? tests.entries.find((e) => e.dr === posId && !e.sc)

/** Сохранённые графики удалены — их записи тоже */
export function dropSceneEntries(sceneId: string) {
  for (let i = tests.entries.length - 1; i >= 0; i--) if (tests.entries[i].sc === sceneId) tests.entries.splice(i, 1)
}

export function patchEntry(id: string, patch: Partial<Pick<TestEntry, 'entry' | 'stop' | 'target' | 'note' | 'side'>>) {
  const e = tests.entries.find((x) => x.id === id)
  if (!e) return
  Object.assign(e, patch)
  for (const k of ['stop', 'target', 'note'] as const) if (!e[k]) delete e[k]
}

/**
 * Копирует запись в другие журналы — ту же ситуацию можно вести по разным правилам и сравнивать.
 * Свои стоп и цель копии не получает, если keepLevels = false: тогда там действуют правила того журнала.
 * Возвращает, во сколько журналов запись добавлена (где такая уже есть — пропускается).
 */
export function copyEntry(id: string, books: string[], keepLevels = true): number {
  const e = tests.entries.find((x) => x.id === id)
  if (!e) return 0
  e.sit ??= uid()
  let n = 0
  for (const book of books) {
    if (book === e.book || !bookOf(book)) continue
    if (tests.entries.some((x) => x.book === book && (x.sit === e.sit || entryKey(x) === entryKey(e)))) continue
    const copy: TestEntry = { ...JSON.parse(JSON.stringify(e)), id: uid(), book, at: Date.now() }
    delete copy.res
    delete copy.dr
    if (!keepLevels) {
      delete copy.stop
      delete copy.target
    }
    tests.entries.push(copy)
    n++
  }
  return n
}

/** Копии той же ситуации в других журналах */
export const siblingsOf = (e: TestEntry) => (e.sit ? tests.entries.filter((x) => x.sit === e.sit && x.id !== e.id) : [])

/** Дни, в которых есть записи выбранных журналов (пусто — всех): день → число записей */
export function daysOf(books: string[]): Map<string, number> {
  const out = new Map<string, number>()
  for (const e of tests.entries) if (!books.length || books.includes(e.book)) out.set(e.day, (out.get(e.day) ?? 0) + 1)
  return out
}

// ---------- расчёт результатов по свечам ----------

export const evalState = reactive({ busy: 0, failed: 0 })

const RECHECK_MS = 5 * 60_000
/** сколько записей считаются одновременно: биржа ограничивает частоту запросов */
const PARALLEL = 3
const queue: string[] = []
const running = new Set<string>()

/**
 * Интервал свечей по тому, сколько времени прошло от начала записи: первые сутки с небольшим —
 * минутки (точный порядок «вход — стоп — цель»), потом пятиминутки, дальше часовики.
 */
const tfFor = (elapsed: number) => (elapsed < 30 * 3600 ? '1m' : elapsed < 4 * DAY_SEC ? '5m' : '1h')

async function evaluate(id: string) {
  const find = () => tests.entries.find((x) => x.id === id)
  let e = find()
  const book = e && bookOf(e.book)
  if (!e || !book) return
  const levels = levelsOf(e, book)
  let res = resultValid(e, book) && e.res!.st !== 'nodata' ? { ...e.res! } : freshResult(e, book)
  const now = Date.now() / 1000
  try {
    for (let page = 0; page < 12 && !res.done && res.upto + 60 < now; page++) {
      const tfId = tfFor(res.upto - e.t)
      const tfSec = KLINE_TFS[tfId].sec
      // страница начинается с границы свечи этого интервала
      const from = Math.floor(res.upto / tfSec) * tfSec
      const bars = await klinesFrom(e.ex, e.mk, e.sym, tfId, from)
      if (!bars.length) {
        // свечей нет вовсе (монеты тогда ещё не было) либо дальше истории пока нет
        if (page === 0 && res.upto === e.t && from + 1000 * tfSec < now) res = { ...res, st: 'nodata', done: true }
        break
      }
      const before = res.upto
      res = walk(res, bars, e, levels, tfSec, book.horizon)
      if (res.upto === before && !res.done) break
    }
    // вход так и не случился, а окно входа уже позади
    if (res.fill === undefined && !res.done && now > e.until && res.upto >= e.until) res = { ...res, st: 'missed', done: true }
  } catch {
    evalState.failed++
    // монеты нет на бирже или биржа недоступна: не оставляем запись «вечно считающейся»
    if (!e.res || !resultValid(e, book)) res = { ...res, st: 'nodata' }
  }
  res.at = Date.now()
  e = find()
  if (e) e.res = res
}

function pump() {
  while (running.size < PARALLEL && queue.length) {
    const id = queue.shift()!
    running.add(id)
    evalState.busy = running.size + queue.length
    evaluate(id).finally(() => {
      running.delete(id)
      evalState.busy = running.size + queue.length
      pump()
    })
  }
}

/**
 * Считает результаты записей, которым это нужно: новых, изменённых и ещё не завершённых
 * (те — не чаще раза в несколько минут). only — только эти записи; force — не ждать паузы.
 */
export function evaluateTests(only?: TestEntry[], force = false) {
  // график в окне журнала ничего не считает и не сохраняет: этим занят сам журнал
  if (embedded) return
  const now = Date.now()
  for (const e of only ?? tests.entries) {
    const b = bookOf(e.book)
    if (!b || queue.includes(e.id) || running.has(e.id)) continue
    const valid = resultValid(e, b)
    if (valid && e.res!.done && e.res!.st !== 'nodata') continue
    if (valid && !force && now - e.res!.at < RECHECK_MS) continue
    // день записи ещё не начался — считать нечего
    if (e.t * 1000 > now) continue
    queue.push(e.id)
  }
  evalState.busy = running.size + queue.length
  pump()
}

// ---------- синхронизация между устройствами ----------

/** Журналы без записей: названия и правила */
export const exportBooks = () => ({ books: tests.books, def: tests.def })

export function importBooks(raw: unknown) {
  const next = parse({ books: (raw as Saved)?.books, def: (raw as Saved)?.def })
  if (!Array.isArray((raw as Saved)?.books)) return
  tests.books.splice(0, tests.books.length, ...next.books)
  tests.def = next.def
}

const monthOf = (e: TestEntry) => e.day.slice(0, 7)
/** Месяцы, в которых есть записи, — каждый синхронизируется отдельным документом */
export const entryMonths = () => [...new Set(tests.entries.map(monthOf))]

/** Записи месяца без результатов: каждое устройство считает их само */
export const exportMonth = (month: string) =>
  tests.entries.filter((e) => monthOf(e) === month).map((e) => {
    const { res: _res, ...rest } = e
    return rest
  })

export function importMonth(month: string, raw: unknown) {
  if (!Array.isArray(raw)) return
  const have = new Map(tests.entries.filter((e) => monthOf(e) === month).map((e) => [e.id, e]))
  const next: TestEntry[] = []
  for (const r of raw) {
    const e = cleanEntry(r)
    if (!e || monthOf(e) !== month) continue
    const old = have.get(e.id)
    if (old?.res) e.res = old.res
    next.push(e)
  }
  const rest = tests.entries.filter((e) => monthOf(e) !== month)
  tests.entries.splice(0, tests.entries.length, ...rest, ...next)
}
