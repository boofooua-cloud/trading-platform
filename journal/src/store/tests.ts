import { reactive, watch } from 'vue'
import { deleteTest, loadShot, loadTests, onTestsChanged, saveTest } from '../../../src/lib/testJournal'
import type { TestEntry, TestPos } from '../../../src/lib/scene'
import { isFilled } from '../../../src/lib/tests'
import { dayInTz } from '../../../src/lib/tzoffset'
import { dropSceneEntries, entryOfPos, evaluateTests, syncSceneEntries } from '../../../src/stores/tests'
import { t } from '../lib/i18n'
import { onWake } from '../../../src/lib/wake'
import { kvGet, kvSet } from './db'
import { state } from './journal'
import { chartTz } from './testbooks'
import { registerUserDocFamily } from './userdocs'

/**
 * Сохранённые графики журнала тестов: записи, которые терминал tvx сохраняет кнопкой «В журнал тестов» —
 * графики с уровнями, позициями и текстами. Журнал показывает их карточками и открывает так же, как они
 * были сохранены. Позиции записи ведутся в журнале тестов (src/stores/tests.ts) как обычные его записи:
 * там считается исход и ход цены. Записи синхронизируются между устройствами по одной; картинка-миниатюра
 * остаётся на устройстве, где запись сделана.
 */
export const tests = reactive<Record<string, TestEntry>>({})
export const shots = reactive<Record<string, string>>({})
export const testsState = reactive({ loaded: false })

/** удалённые записи: идентификатор → когда; нужны, чтобы удаление дошло до других устройств */
const gone: Record<string, number> = {}
const GONE_KEEP = 90 * 86_400_000

const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '')
const num = (v: unknown): v is number => typeof v === 'number' && isFinite(v)

function cleanPos(raw: unknown): TestPos | null {
  const p = (raw ?? {}) as Partial<TestPos>
  if (!num(p.entry) || !num(p.stop) || !num(p.target) || !num(p.t) || typeof p.id !== 'string' || !/^[A-Za-z0-9]{1,24}$/.test(p.id) || typeof p.ref?.symbol !== 'string') return null
  const out: TestPos = {
    id: p.id,
    ref: { exchange: p.ref.exchange === 'bybit' ? 'bybit' : 'binance', market: p.ref.market === 'spot' ? 'spot' : 'futures', symbol: str(p.ref.symbol, 24) },
    side: p.side === 'short' ? 'short' : 'long',
    entry: p.entry,
    stop: p.stop,
    target: p.target,
    t: p.t,
    t2: num(p.t2) ? p.t2 : p.t,
  }
  if (typeof p.status === 'string' && ['pending', 'open', 'tp', 'sl', 'closed', 'missed'].includes(p.status)) out.status = p.status
  if (num(p.r)) out.r = p.r
  if (num(p.ft)) out.ft = p.ft
  if (num(p.xt)) out.xt = p.xt
  if (num(p.xp)) out.xp = p.xp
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
    ...(typeof e.book === 'string' && /^[A-Za-z0-9]{1,24}$/.test(e.book) ? { book: e.book } : {}),
    list: (Array.isArray(e.list) ? e.list : []).slice(0, 200).map(cleanPos).filter((p): p is TestPos => !!p),
    scene: e.scene,
  }
}

/** Позиции сохранённых графиков — записи журналов тестов: сверяем, когда записи появились или изменились */
function syncBooks() {
  let changed = false
  for (const e of Object.values(tests)) if (syncSceneEntries(e, (sec) => dayInTz(sec, chartTz()), t('Тесты'))) changed = true
  if (changed) evaluateTests()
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

watch(tests, syncBooks, { deep: true })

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
        dropSceneEntries(id)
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
  dropSceneEntries(id)
  state.rev++
}

/** Итог сохранённых графиков: сколько их позиций закрылось и что они дали в R — по записям журнала тестов */
export function entryResult(e: TestEntry): { done: number; r: number } {
  let done = 0
  let r = 0
  for (const p of e.list) {
    const res = entryOfPos(e.id, p.id)?.res
    if (!isFilled(res) || res.st === 'open') continue
    done++
    r += res.r
  }
  return { done, r }
}
