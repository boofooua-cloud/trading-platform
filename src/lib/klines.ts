import type { Bar, ExchangeId, MarketId } from '../types'

/**
 * Свечи биржи одним запросом — без подписок, словарей и прочего, что тянет за собой терминал:
 * этим модулем пользуется и журнал сделок (расчёт журнала тестов), и симулятор.
 * Адреса и формат — те же, что у клиентов бирж в src/exchanges.
 */
export const KLINE_TFS: Record<string, { sec: number; binance: string; bybit: string }> = {
  '1m': { sec: 60, binance: '1m', bybit: '1' },
  '5m': { sec: 300, binance: '5m', bybit: '5' },
  '1h': { sec: 3600, binance: '1h', bybit: '60' },
  '1d': { sec: 86_400, binance: '1d', bybit: 'D' },
}

const BINANCE: Record<MarketId, string[]> = {
  spot: ['https://data-api.binance.vision', 'https://api.binance.com', 'https://api-gcp.binance.com'],
  futures: ['https://fapi.binance.com'],
}
const BINANCE_PATH: Record<MarketId, string> = { spot: '/api/v3/klines', futures: '/fapi/v1/klines' }
const BYBIT = ['https://api.bybit.com', 'https://api.bytick.com']
const BYBIT_CATEGORY: Record<MarketId, string> = { spot: 'spot', futures: 'linear' }
const PAGE = 1000

async function getJson(hosts: string[], path: string): Promise<any> {
  let last: unknown
  for (const host of hosts) {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 12_000)
    try {
      const res = await fetch(host + path, { signal: ctl.signal })
      if (!res.ok) throw new Error('HTTP ' + res.status)
      return await res.json()
    } catch (e) {
      last = e
    } finally {
      clearTimeout(timer)
    }
  }
  throw last
}

/**
 * Закрытые свечи интервала tf начиная с момента from (сек UTC), по возрастанию времени — не больше
 * одной страницы (1000 штук). Свеча, которая ещё идёт, не возвращается.
 */
export async function klinesFrom(ex: ExchangeId, mk: MarketId, sym: string, tf: string, from: number, now = Date.now()): Promise<Bar[]> {
  const def = KLINE_TFS[tf]
  if (!def) throw new Error('tf')
  const end = (from + PAGE * def.sec) * 1000
  const past = end < now
  let bars: Bar[]
  if (ex === 'binance') {
    const rows: any[][] = await getJson(BINANCE[mk], `${BINANCE_PATH[mk]}?symbol=${sym}&interval=${def.binance}&limit=${PAGE}${past ? `&endTime=${end - 1}` : ''}`)
    if (!Array.isArray(rows)) throw new Error('klines')
    bars = rows.map((r) => ({ time: r[0] / 1000, open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] }))
  } else {
    const res = await getJson(BYBIT, `/v5/market/kline?category=${BYBIT_CATEGORY[mk]}&symbol=${sym}&interval=${def.bybit}&limit=${PAGE}${past ? `&end=${end - 1}` : ''}`)
    if (res?.retCode !== 0) throw new Error(String(res?.retMsg ?? 'klines'))
    const rows: string[][] = res.result?.list ?? []
    // биржа отдаёт от новых к старым
    bars = rows.map((r) => ({ time: +r[0] / 1000, open: +r[1], high: +r[2], low: +r[3], close: +r[4], volume: +r[5] })).reverse()
  }
  return bars.filter((b) => b.time >= from && (b.time + def.sec) * 1000 <= now)
}

/** Свечи за отрезок [from, to) — столько страниц, сколько нужно (не больше maxPages) */
export async function klinesRange(ex: ExchangeId, mk: MarketId, sym: string, tf: string, from: number, to: number, maxPages = 6): Promise<Bar[]> {
  const sec = KLINE_TFS[tf].sec
  const out: Bar[] = []
  let at = Math.floor(from / sec) * sec
  for (let page = 0; page < maxPages && at < to; page++) {
    const bars = await klinesFrom(ex, mk, sym, tf, at)
    const fresh = bars.filter((b) => b.time < to && (!out.length || b.time > out[out.length - 1].time))
    out.push(...fresh)
    if (!bars.length) {
      // в этом куске истории пусто (монета появилась позже) — идём дальше, пока не упрёмся в сегодня
      if ((at + PAGE * sec) * 1000 >= Date.now()) break
      at += PAGE * sec
      continue
    }
    const next = bars[bars.length - 1].time + sec
    if (next <= at) break
    at = next
  }
  return out
}
