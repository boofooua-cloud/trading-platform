import { kvDel, kvGet, kvKeys, kvSet } from '../../journal/src/store/db'
import type { TestEntry } from './scene'

/**
 * Хранилище журнала тестов. Записи лежат в базе журнала сделок (она на том же адресе, что и терминал),
 * по одной на ключ: терминал добавляет запись, журнал показывает список — и они не затирают друг
 * друга, даже если открыты одновременно. Картинка-миниатюра лежит отдельно и между устройствами
 * не синхронизируется.
 */
const ENTRY = 'tst:'
const SHOT = 'tsh:'
const CHANNEL = 'tvx-tests'

/** Сообщает другим вкладкам (журналу), что записи изменились */
function announce(id: string) {
  try {
    const ch = new BroadcastChannel(CHANNEL)
    ch.postMessage({ id })
    ch.close()
  } catch {
    /* нет BroadcastChannel — журнал перечитает записи при возврате на вкладку */
  }
}

export function onTestsChanged(cb: (id: string) => void): () => void {
  try {
    const ch = new BroadcastChannel(CHANNEL)
    ch.onmessage = (e) => cb(String((e.data as { id?: string } | null)?.id ?? ''))
    return () => ch.close()
  } catch {
    return () => {}
  }
}

export async function saveTest(entry: TestEntry, shot?: string | null, quiet = false) {
  await kvSet(ENTRY + entry.id, JSON.parse(JSON.stringify(entry)))
  if (shot) await kvSet(SHOT + entry.id, shot)
  else if (shot === null) await kvDel(SHOT + entry.id)
  if (!quiet) announce(entry.id)
}

export const loadTest = (id: string) => kvGet<TestEntry>(ENTRY + id)
export const loadShot = (id: string) => kvGet<string>(SHOT + id)

export async function deleteTest(id: string) {
  await Promise.all([kvDel(ENTRY + id), kvDel(SHOT + id)])
  announce(id)
}

export async function loadTests(): Promise<TestEntry[]> {
  const keys = await kvKeys(ENTRY)
  const list = await Promise.all(keys.map((k) => kvGet<TestEntry>(k)))
  return list.filter((x): x is TestEntry => !!x && typeof x.id === 'string')
}

export const newTestId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
