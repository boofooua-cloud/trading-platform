import { describe, expect, it } from 'vitest'
import { cleanServerUrl, firedToMark, outgoing, RECENT_MS } from '../src/lib/notify'
import type { PriceAlert } from '../src/stores/alerts'

const NOW = 1_800_000_000_000

const alert = (over: Partial<PriceAlert> = {}): PriceAlert => ({
  id: 'a1',
  ref: { exchange: 'bybit', market: 'futures', symbol: 'BTCUSDT' },
  price: 100000,
  dir: 'up',
  active: true,
  createdAt: NOW - 60_000,
  ...over,
})

describe('уведомления: обмен с сервером', () => {
  it('отправляются ожидающие и недавно сработавшие, давние — нет', () => {
    const list = [
      alert(),
      alert({ id: 'fresh', active: false, triggeredAt: NOW - 1000, triggeredPrice: 100010 }),
      alert({ id: 'old', active: false, triggeredAt: NOW - RECENT_MS - 1 }),
      alert({ id: 're', armedAt: NOW - 10 }),
    ]
    expect(outgoing(list, NOW)).toEqual([
      { id: 'a1', exchange: 'bybit', market: 'futures', symbol: 'BTCUSDT', price: 100000, dir: 'up', armed: NOW - 60_000 },
      { id: 'fresh', exchange: 'bybit', market: 'futures', symbol: 'BTCUSDT', price: 100000, dir: 'up', armed: NOW - 60_000, triggered: NOW - 1000, last: 100010 },
      { id: 're', exchange: 'bybit', market: 'futures', symbol: 'BTCUSDT', price: 100000, dir: 'up', armed: NOW - 10 },
    ])
  })

  it('сработавшее на сервере отмечается, только если оповещение с тех пор не меняли', () => {
    const same = alert()
    const moved = alert({ id: 'm', price: 1 })
    const done = alert({ id: 'd', active: false, triggeredAt: NOW })
    const sent = outgoing([alert(), alert({ id: 'm' }), alert({ id: 'd' })], NOW)
    const fired = [
      { id: 'a1', at: NOW, last: 100001 },
      { id: 'm', at: NOW, last: 100001 },
      { id: 'd', at: NOW, last: 100001 },
      { id: 'чужое', at: NOW, last: 1 },
    ]
    const marks = firedToMark([same, moved, done], sent, fired)
    expect(marks.map((m) => m.alert.id)).toEqual(['a1'])
    expect(marks[0]).toMatchObject({ at: NOW, last: 100001 })
  })

  it('адрес сервера: только https, без завершающей косой черты', () => {
    expect(cleanServerUrl(' https://alerts.example.com/ ')).toBe('https://alerts.example.com')
    expect(cleanServerUrl('http://alerts.example.com')).toBe('')
    expect(cleanServerUrl('http://localhost:8080')).toBe('http://localhost:8080')
    expect(cleanServerUrl('alerts.example.com')).toBe('https://alerts.example.com')
    expect(cleanServerUrl('ftp://alerts.example.com')).toBe('')
    expect(cleanServerUrl('не адрес')).toBe('')
    expect(cleanServerUrl('')).toBe('')
  })
})

describe('уведомления: ключ VAPID', () => {
  it('base64url → байты и сравнение с ключом подписки', async () => {
    const { b64ToBytes, sameKey } = await import('../src/lib/notify')
    const k = b64ToBytes('BAEC_-8')
    expect([...k]).toEqual([4, 1, 2, 255, 239])
    expect(sameKey(k.buffer, k)).toBe(true)
    expect(sameKey(new Uint8Array([4, 1]).buffer, k)).toBe(false)
    expect(sameKey(null, k)).toBe(false)
  })
})
