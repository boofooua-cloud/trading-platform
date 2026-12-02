import { reactive } from 'vue'
import { deleteTest, loadShot, loadTests, onTestsChanged, saveTest } from '../../../src/lib/testJournal'
import type { TestEntry, TestPos } from '../../../src/lib/scene'
import { onWake } from '../../../src/lib/wake'
import { kvGet, kvSet } from './db'
import { state } from './journal'
import { registerUserDocFamily } from './userdocs'

/**
 * Журнал тестов: записи, которые терминал tvx сохраняет кнопкой «В журнал тестов» — графики с
 * уровнями, позицией и текстами. Журнал показывает их списком, считает итог в R и открывает запись
 * на графике так же, как она была сохранена. Записи синхронизируются между устройствами по одной;
 * картинка-миниатюра остаётся на устройстве, где запись сделана.
 */
export const tests = reactive<Record<string, TestEntry>>({})
export const shots = reactive<Record<string, string>>({})
export const testsState = reactive({ loaded: false })

/** удалённые записи: идентификатор → когда; нужны, чтобы удаление дошло до других устройств */
const gone: Record<string, number> = {}
const GONE_KEEP = 90 * 86_400_000

const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '')
const num = (v: unknown): v is number => typeof v === 'number' && isFinite(v)

function cleanPos(raw: unknown): TestPos | undefined {
  const p = (raw ?? {}) as Partial<TestPos>
  if (!num(p.entry) || !num(p.stop) || !num(p.target) || !num(p.t)) return undefined
  const out: TestPos = { side: p.side === 'short' ? 'short' : 'long', entry: p.entry, stop: p.stop, target: p.target, t: p.t, t2: num(p.t2) ? p.t2 : p.t }
  if (typeof p.status === 'string' && ['pending', 'open', 'tp', 'sl', 'closed', 'missed'].includes(p.status)) out.status = p.status
  if (num(p.r)) out.r = p.r
  return out
}

/** Запись в одном виде — и своя, и присланная с другого устройства. Сцену разбирает сам терминал */
function clean(raw: unknown): TestEntry | null {
  const e = (raw ?? {}) as Partial<TestEntry>
  if (typeof e.id !== 'string' || !/^[A-Za-z0-9]{4,32}$/.test(e.id) || !e.scene || typeof e.scene !== 'object' || !e.ref || typeof e.ref.symbol !== 'string') return null
  return {
    id: e.id,
    at: num(e.at) ? e.at : 0,
    title: str(e.title, 120),
    text: str(e.text, 8000),
    tags: Array.isArray(e.tags) ? e.tags.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 32)).slice(0, 12) : [],
    ref: { exchange: e.ref.exchange === 'bybit' ? 'bybit' : 'binance', market: e.ref.market === 'spot' ? 'spot' : 'futures', symbol: str(e.ref.symbol, 24) },
    pos: cleanPos(e.pos),
    scene: e.scene,
  }
}

async function reload() {
  const list = await loadTests()
  const next = new Set<string>()
  for (const raw of list) {
    const e = clean(raw)
    if (!e || gone[e.id]) continue
    next.add(e.id)
    if (JSON.stringify(tests[e.id]) !== JSON.stringify(e)) {
      tests[e.id] = e
      // запись могли обновить в терминале — миниатюра тоже новая
      delete shots[e.id]
    }
  }
  for (const id of Object.keys(tests)) if (!next.has(id)) delete tests[id]
  for (const id of next) if (!(id in shots)) void loadShot(id).then((s) => s && (shots[id] = s))
  testsState.loaded = true
  state.rev++
}

export async function initTests() {
  const saved = await kvGet<Record<string, number>>('testsGone')
  const now = Date.now()
  for (const [id, at] of Object.entries(saved ?? {})) if (now - at < GONE_KEEP) gone[id] = at
  await reload()
  // терминал в соседней вкладке или в окне поверх журнала сохранил запись
  onTestsChanged(() => void reload())
  onWake(() => void reload())

  registerUserDocFamily({
    prefix: 'test-',
    ids: () => [...Object.keys(tests), ...Object.keys(gone)],
    // null — запись удалена: так удаление доходит до других устройств
    get: (id) => (gone[id] ? null : (tests[id] ?? undefined)),
    set(id, v) {
      if (v === null) {
        if (tests[id]) {
          delete tests[id]
          delete shots[id]
          void deleteTest(id)
        }
        gone[id] = gone[id] ?? Date.now()
        void kvSet('testsGone', { ...gone })
        return
      }
      const e = clean(v)
      if (!e || e.id !== id) return
      delete gone[id]
      tests[id] = e
      void saveTest(e, undefined, true)
    },
  })
}

/** Правка названия, описания и меток записи */
export function patchTest(id: string, patch: Partial<Pick<TestEntry, 'title' | 'text' | 'tags'>>) {
  const e = tests[id]
  if (!e) return
  Object.assign(e, patch)
  void saveTest(e, undefined, true)
  state.rev++
}

export function removeTest(id: string) {
  if (!tests[id]) return
  delete tests[id]
  delete shots[id]
  gone[id] = Date.now()
  void kvSet('testsGone', { ...gone })
  void deleteTest(id)
  state.rev++
}

export interface TestStats {
  count: number
  /** закрытые по тейку или стопу (и по времени) — у них есть итог */
  done: number
  wins: number
  losses: number
  /** сумма и среднее в R по закрытым */
  sumR: number
  avgR: number
  /** доля прибыльных среди закрытых, 0…1 */
  winRate: number
}

const CLOSED = new Set(['tp', 'sl', 'closed'])

/** Итог набора записей: сколько тестов закрылось в плюс и что это дало в R */
export function testStats(list: TestEntry[]): TestStats {
  const done = list.filter((e) => e.pos?.status && CLOSED.has(e.pos.status))
  const rs = done.map((e) => e.pos!.r ?? 0)
  const wins = rs.filter((r) => r > 0).length
  const sumR = rs.reduce((a, b) => a + b, 0)
  return { count: list.length, done: done.length, wins, losses: rs.filter((r) => r < 0).length, sumR, avgR: done.length ? sumR / done.length : 0, winRate: done.length ? wins / done.length : 0 }
}
