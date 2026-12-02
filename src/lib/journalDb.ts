import type { Account, Trade } from '../../journal/src/core/types'

/**
 * Сделки настоящих счетов из базы журнала сделок (IndexedDB «tvx-journal») — только чтение.
 * Журнал открыт с того же адреса, поэтому терминал видит его базу: так день журнала можно
 * посмотреть на графиках. Базы нет или она недоступна — пустой ответ.
 */
export type JournalAccount = Pick<Account, 'id' | 'exchange' | 'label'>
export type { Trade }

function open(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open('tvx-journal', 1)
      // базу создаёт журнал; здесь её только читают
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains('kv')) req.result.createObjectStore('kv')
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

function get<T>(db: IDBDatabase, key: string): Promise<T | undefined> {
  return new Promise((resolve) => {
    try {
      const req = db.transaction('kv', 'readonly').objectStore('kv').get(key)
      req.onsuccess = () => resolve(req.result as T | undefined)
      req.onerror = () => resolve(undefined)
    } catch {
      resolve(undefined)
    }
  })
}

export async function readJournal(): Promise<{ accounts: JournalAccount[]; trades: Record<string, Trade[]> }> {
  const db = await open()
  if (!db) return { accounts: [], trades: {} }
  try {
    const accounts = ((await get<Account[]>(db, 'accounts')) ?? []).filter((a) => a && typeof a.id === 'string' && (a.exchange === 'binance' || a.exchange === 'bybit'))
    const trades: Record<string, Trade[]> = {}
    for (const a of accounts) trades[a.id] = ((await get<Trade[]>(db, 'trades:' + a.id)) ?? []).filter((x) => x && x.open > 0 && !x.partial)
    return { accounts: accounts.map((a) => ({ id: a.id, exchange: a.exchange, label: a.label })), trades }
  } finally {
    db.close()
  }
}
