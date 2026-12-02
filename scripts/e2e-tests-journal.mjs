// Сквозная проверка журнала тестов, графика в окне журнала и настроек оповещений — на собранном
// приложении (терминал и журнал на одном адресе, как при публикации). Свечи и цены — учебные,
// считаются здесь же: проверка не зависит от доступа к бирже, а ценой можно управлять.
//   npm run build && node scripts/e2e-tests-journal.mjs [папка для снимков]
// - оповещение «каждый раз» остаётся после срабатывания и срабатывает при обратном пересечении;
// - кнопка «В журнал тестов» сохраняет раскладку, место графиков, уровни, позицию и тексты;
// - запись открывается из журнала в окне поверх него — так же, как сохранена, и ничего не меняет
//   в самом терминале;
// - сделка из журнала открывается в таком же окне: вход, выход, стоп и тейк.
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) {
  const r = spawnSync(process.execPath, ['--no-warnings', ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, NODE_USE_ENV_PROXY: '1' } })
  process.exit(r.status ?? 1)
}

const { chromium } = createRequire(import.meta.url)('playwright')
const { fakeStreams } = await import('./tutorial/market.mjs')
const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const dist = join(root, 'dist')
const shots = process.argv[2]
if (shots) mkdirSync(shots, { recursive: true })
if (!existsSync(join(dist, 'journal', 'index.html'))) {
  console.log('Нет сборки: сначала npm run build')
  process.exit(1)
}

let failed = 0
const check = (ok, what, extra = '') => {
  console.log(`${ok ? '✓' : '✗'} ${what}${ok || !extra ? '' : ' — ' + extra}`)
  if (!ok) failed++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' }
const server = createServer((req, res) => {
  let path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname))
  if (path.endsWith('/')) path += 'index.html'
  const file = join(dist, path)
  if (!file.startsWith(dist) || !existsSync(file) || !statSync(file).isFile()) return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const site = `http://localhost:${server.address().port}/`

// ---------- учебный рынок ----------
const SEC = { '1m': 60, '3m': 180, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '2h': 7200, '4h': 14400, '6h': 21600, '8h': 28800, '12h': 43200, '1d': 86400, '3d': 259200, '1w': 604800, '1M': 2592000 }
/** цена в момент t (с): плавные волны разной длины — свечи любого интервала согласованы между собой */
const priceAt = (t) => +(60000 + 3000 * Math.sin(t / 86400) + 800 * Math.sin(t / 2770) + 150 * Math.sin(t / 290)).toFixed(1)
function candles(interval, limit, endMs, startMs) {
  const sec = SEC[interval] ?? 3600
  const now = Date.now() / 1000
  let last = Math.floor(Math.min(now, endMs ? endMs / 1000 : now) / sec) * sec
  const first = startMs ? Math.max(Math.ceil(startMs / 1000 / sec) * sec, last - (limit - 1) * sec) : last - (limit - 1) * sec
  const rows = []
  for (let t = first; t <= last; t += sec) {
    const pts = []
    for (let k = 0; k <= 8; k++) pts.push(priceAt(Math.min(now, t + (sec * k) / 8)))
    rows.push([t * 1000, String(pts[0]), String(Math.max(...pts)), String(Math.min(...pts)), String(pts[8]), '100', (t + sec) * 1000 - 1, '6000000', 100, '50', '3000000', '0'])
  }
  return rows
}
/** цена BTCUSDT в тикерах — управляемая: так проверяются срабатывания оповещений */
let forced = 0
const ticker = (symbol) => ({ symbol, lastPrice: String(forced || priceAt(Date.now() / 1000)), openPrice: '60000', highPrice: '64000', lowPrice: '56000', volume: '1000', quoteVolume: '60000000', priceChangePercent: '1.0' })
async function market(route) {
  const u = new URL(route.request().url())
  const q = u.searchParams
  const headers = { 'access-control-allow-origin': '*' }
  if (u.pathname.endsWith('/klines')) return route.fulfill({ json: candles(q.get('interval'), Math.min(1000, +(q.get('limit') ?? 500)), +(q.get('endTime') ?? 0), +(q.get('startTime') ?? 0)), headers })
  if (u.pathname.endsWith('/ticker/24hr')) return route.fulfill({ json: q.get('symbol') ? ticker(q.get('symbol')) : [ticker('BTCUSDT')], headers })
  if (u.pathname.endsWith('/exchangeInfo')) return route.fulfill({ json: { symbols: [] }, headers })
  return route.fulfill({ json: [], headers })
}

// позиция «в прошлом»: 80 часов назад
const T0 = Math.floor(Date.now() / 1000 / 3600) * 3600 - 80 * 3600
const P0 = priceAt(T0)
const LAST = priceAt(Date.now() / 1000)
const KEY = 'binance:futures:BTCUSDT'
const drawings = {
  [KEY]: [
    { id: 'lvl1', type: 'hline', pts: [{ t: T0, p: +(P0 * 1.004).toFixed(1) }], color: '#e8a838', width: 1, dash: 'solid' },
    { id: 'txt1', type: 'text', pts: [{ t: T0 - 6 * 3600, p: +(P0 * 1.008).toFixed(1) }], color: '#d6dbe4', text: 'проверка пробоя', size: 14, bg: true },
    // эта позиция — три года назад: на экране её нет, в запись она попасть не должна
    { id: 'old1', type: 'short', color: '#4c8dff', pts: [{ t: T0 - 1100 * 86400, p: P0 }, { t: T0 - 1099 * 86400, p: +(P0 * 0.97).toFixed(1) }, { t: T0 - 1100 * 86400, p: +(P0 * 1.01).toFixed(1) }] },
    { id: 'pos1', type: 'long', color: '#4c8dff', pts: [{ t: T0, p: P0 }, { t: T0 + 30 * 3600, p: +(P0 * 1.02).toFixed(1) }, { t: T0, p: +(P0 * 0.99).toFixed(1) }] },
  ],
}

let browser
try {
  browser = await chromium.launch()
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 850 } })
  await ctx.route(/^https:\/\/(fapi\.binance\.com|data-api\.binance\.vision|api\.binance\.com|api\.bybit\.com)\//, (route) => market(route).catch(() => route.abort()))
  await ctx.addInitScript(fakeStreams)
  await ctx.addInitScript((d) => {
    if (localStorage.getItem('tvx:onboarded')) return
    localStorage.setItem('tvx:onboarded', '1')
    localStorage.setItem('tvx:lang', 'ru')
    localStorage.setItem('tvx:drawings', JSON.stringify(d))
    localStorage.setItem('tvx:tips', JSON.stringify({ enabled: false }))
    localStorage.setItem('tvx:j:tips', JSON.stringify({ enabled: false }))
  }, drawings)
  const page = await ctx.newPage()
  page.on('pageerror', (e) => {
    console.log('pageerror:', e.message)
    failed++
  })
  await page.clock.install()
  await page.goto(site)
  await page.waitForSelector('.chart-host canvas', { timeout: 30000 })
  await sleep(4000)
  const snap = async (name, target = page) => shots && (await target.screenshot({ path: join(shots, name + '.png') }))

  // ---------- оповещения ----------
  await page.keyboard.press('Alt+KeyA')
  await page.waitForSelector('#alert-price')
  await page.locator('.al-repeat input').check()
  const level = Math.round(LAST * 1.001)
  forced = LAST
  await page.fill('#alert-price', String(level))
  await page.click('.al-form button[type=submit]')
  await page.waitForSelector('.al-row')
  check((await page.locator('.al-row').count()) === 1, 'оповещение создано')
  forced = Math.round(LAST * 1.002)
  await page.waitForSelector('.toast.alert', { timeout: 20000 })
  const up = await page.locator('.toast.alert').first().innerText()
  check(/поднялась до/.test(up), 'первое пересечение: цена поднялась', up)
  const row1 = await page.locator('.al-row').first().innerText()
  check(/Ждёт · сработало 1 раз/.test(row1), 'повторяющееся оповещение осталось ждать', row1)
  await snap('alerts-repeat')
  await page.locator('.toast.alert .btn').first().click()
  // обратное пересечение — через минуту (чаще раза в минуту оповещение не сообщает)
  await page.clock.fastForward(61_000)
  forced = Math.round(LAST * 0.999)
  await page.waitForSelector('.toast.alert', { timeout: 20000 })
  const down = await page.locator('.toast.alert').first().innerText()
  check(/опустилась до/.test(down), 'обратное пересечение: цена опустилась', down)
  const row2 = await page.locator('.al-row').first().innerText()
  check(/сработало 2 раз/.test(row2), 'счётчик срабатываний', row2)
  await page.locator('.toast.alert .btn').first().click()
  // окно настроек: условие, срок, сообщение
  await page.locator('.al-row button[title="Настройки оповещения"]').click()
  await page.waitForSelector('#ad-cond')
  await page.selectOption('#ad-cond', 'above')
  await page.fill('#ad-name', 'пробой')
  await page.fill('#ad-msg', 'смотреть объём')
  await snap('alert-dialog')
  await page.locator('.ad button[type=submit]').click()
  forced = Math.round(LAST * 1.003)
  await page.waitForSelector('.toast.alert', { timeout: 20000 })
  const above = await page.locator('.toast.alert').first().innerText()
  check(/цена выше/.test(above) && /пробой — смотреть объём/.test(above), 'условие «больше» с названием и сообщением', above)
  await page.locator('.toast.alert .btn').first().click()
  await page.locator('.al-row button[title="Удалить"]').click()
  forced = 0

  // ---------- в журнал тестов ----------
  await page.keyboard.press('Alt+KeyG')
  await page.waitForSelector('.gt input[type=date]')
  const d = new Date((T0 + 8 * 3600) * 1000)
  const pad = (n) => String(n).padStart(2, '0')
  await page.fill('.gt input[type=date]', `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`)
  await page.fill('.gt input[type=time]', `${pad(d.getHours())}:${pad(d.getMinutes())}`)
  await page.click('.gt button[type=submit]')
  await sleep(5000)
  await snap('terminal-before-save')
  const appBefore = await page.evaluate(() => localStorage.getItem('tvx:app'))
  await page.locator('button[title^="В журнал тестов"]').click()
  await page.waitForSelector('#ts-title')
  check((await page.locator('.ts-pos').count()) === 1, 'в запись идёт только позиция, которая видна на экране')
  const posLine = await page.locator('.ts-pos').innerText()
  check(/BTCUSDT Long/.test(posLine) && /R\/R 2\.00/.test(posLine), 'в окне сохранения видна позиция', posLine)
  await page.fill('#ts-title', 'Пробой уровня BTC')
  await page.fill('#ts-tags', 'пробой, тест')
  await page.fill('#ts-text', 'Проверка входа на пробое')
  await snap('test-save-dialog')
  await page.locator('.ts button[type=submit]').click()
  await page.waitForSelector('.ts-ok')
  const stored = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const req = indexedDB.open('tvx-journal', 1)
        req.onsuccess = () => {
          const all = req.result.transaction('kv').objectStore('kv').getAll(IDBKeyRange.bound('tst:', 'tst:￿'))
          all.onsuccess = () => resolve(all.result)
        }
      }),
  )
  const entry = stored[0]
  check(stored.length === 1 && entry.title === 'Пробой уровня BTC' && entry.tags.join() === 'пробой,тест', 'запись легла в базу журнала')
  const pos = entry?.list?.[0]
  check(entry?.list?.length === 1 && pos.side === 'long' && pos.entry === P0 && ['tp', 'sl', 'open', 'closed'].includes(pos.status) && pos.ft > 0, 'позиция и её итог в R записаны', JSON.stringify(entry?.list))
  check(entry?.scene.panes.length === 3 && entry.scene.panes.every((p) => p.view && Math.abs(p.view.center - (T0 + 8 * 3600)) < 40 * 86400), 'у каждого окна записано место графика', JSON.stringify(entry?.scene.panes.map((p) => p.view?.center)))
  check(entry?.scene.drawings[KEY]?.length === 3 && !entry.scene.drawings[KEY].some((x) => x.id === 'old1'), 'уровень, текст и позиция — в записи; рисунок за экраном — нет', (entry?.scene.drawings[KEY] ?? []).map((x) => x.id).join())
  await page.locator('.ts-btns .btn').last().click()

  // ---------- журнал: раздел «Тесты» и запись на графике ----------
  const jr = await ctx.newPage()
  jr.on('pageerror', (e) => {
    console.log('pageerror (журнал):', e.message)
    failed++
  })
  await jr.goto(site + 'journal/#/tests')
  await jr.waitForSelector('.tj-card', { timeout: 15000 })
  const card = await jr.locator('.tj-card').first().innerText()
  check(/Пробой уровня BTC/.test(card) && /Long/.test(card) && /#пробой/.test(card), 'запись видна в журнале тестов', card.replace(/\s+/g, ' '))
  check((await jr.locator('.tj-shot img').count()) === 1, 'у записи есть картинка')
  const books = await jr.evaluate(() => JSON.parse(localStorage.getItem('tvx:tests') ?? '{}'))
  const made = (books.entries ?? []).filter((e) => e.sc === entry.id)
  check(made.length === 1 && made[0].dr === pos.id && made[0].book === books.def && made[0].entry === pos.entry, 'позиция сохранённого графика — запись журнала тестов по умолчанию', JSON.stringify(made))
  check((await jr.locator('.ts-row').count()) === 1, 'запись видна в списке журнала тестов')
  await snap('journal-tests', jr)
  await jr.locator('.tj-shot').first().click()
  await jr.waitForSelector('.cm-frame')
  const frame = jr.frameLocator('.cm-frame')
  await frame.locator('.chart-host canvas').first().waitFor({ timeout: 30000 })
  await sleep(7000)
  check((await frame.locator('.chart-host').count()) === 3, 'в окне журнала — те же три графика')
  check(new URL(jr.url()).pathname.endsWith('/journal/'), 'журнал остался на своей странице')
  await snap('journal-test-chart', jr)
  await jr.keyboard.press('Escape')
  check((await jr.locator('.cm-frame').count()) === 0, 'Esc закрывает окно графика')
  check((await page.evaluate(() => localStorage.getItem('tvx:app'))) === appBefore, 'встроенный график не изменил рабочее место терминала')

  // ---------- журнал тестов как обычный журнал: позиции — сделки, результат в R ----------
  await jr.goto(site + 'journal/#/tests')
  await jr.waitForSelector('.tj-card')
  await jr.getByText('Разобрать как журнал').click()
  await jr.waitForSelector('.demo-bar')
  await sleep(1500)
  await snap('journal-tests-board', jr)
  await jr.goto(site + 'journal/#/trades')
  await jr.waitForSelector('table tbody tr', { timeout: 15000 })
  check((await jr.locator('table tbody tr').count()) === 1, 'позиция теста — сделка в списке сделок')
  await jr.locator('table tbody tr').first().click()
  await jr.waitForSelector('.dr-chart')
  const hero = await jr.locator('.dr .hero-num').innerText()
  check(new RegExp(`^[+−]?${Math.abs(pos.r).toFixed(2).replace('.', '[.,]')}\\s*R$`).test(hero.trim()), 'результат сделки — в R', hero)
  await snap('journal-tests-trade', jr)
  await jr.locator('.dr-chart').click()
  await jr.waitForSelector('.cm-frame')
  check(/#test=/.test((await jr.locator('.cm-frame').getAttribute('src')) ?? ''), 'сделка теста открывает сохранённый график')
  await jr.keyboard.press('Escape')
  await jr.keyboard.press('Escape')
  await jr.locator('.mode button').first().click()

  // ---------- журнал: сделка на графике ----------
  await jr.goto(site + 'journal/')
  await jr.getByText('Посмотреть на демо-данных').click()
  await jr.goto(site + 'journal/#/trades')
  await jr.waitForSelector('table tbody tr, .tr-row', { timeout: 15000 })
  await jr.locator('table tbody tr, .tr-row').first().click()
  await jr.waitForSelector('.dr-chart')
  const entryText = await jr.locator('.dr-grid dd').first().innerText()
  const entryPx = parseFloat(entryText.replace(/\s/g, '').replace(',', '.'))
  const long = (await jr.locator('.dr-title .pill').innerText()) === 'Long'
  const plan = jr.locator('.dr-plan input')
  await plan.nth(0).fill(String(+(entryPx * (long ? 0.98 : 1.02)).toPrecision(6)))
  await plan.nth(0).blur()
  await plan.nth(1).fill(String(+(entryPx * (long ? 1.05 : 0.95)).toPrecision(6)))
  await plan.nth(1).blur()
  check(/R\/R 2\.50/.test(await jr.locator('.dr-plan').innerText()), 'стоп и тейк записаны в карточке сделки')
  await jr.locator('.dr-chart').click()
  await jr.waitForSelector('.cm-frame')
  const src = await jr.locator('.cm-frame').getAttribute('src')
  check(/\?embed=1#trade=/.test(src ?? ''), 'сделка открывается в окне журнала', src ?? '')
  await jr.frameLocator('.cm-frame').locator('.chart-host canvas').first().waitFor({ timeout: 30000 })
  await sleep(7000)
  await snap('journal-trade-chart', jr)

  // ---------- сделка с ценами учебного рынка: вход, выход, стоп и тейк видны на графике ----------
  const tOpen = (T0 + 20 * 3600) * 1000
  const tClose = tOpen + 5 * 3600_000
  const pIn = priceAt(tOpen / 1000)
  const pOut = priceAt(tClose / 1000)
  const code = Buffer.from(JSON.stringify(['BTCUSDT', 0, 1, pIn, tOpen, pOut, tClose, +(pIn * 0.985).toFixed(1), +(pIn * 1.03).toFixed(1), +(pOut - pIn).toFixed(2)])).toString('base64url')
  const tv = await ctx.newPage()
  await tv.goto(`${site}?embed=1#trade=${code}`)
  await tv.waitForSelector('.chart-host canvas', { timeout: 30000 })
  await sleep(7000)
  check((await tv.locator('.side-dock').count()) === 0, 'во встроенном окне боковая панель скрыта')
  check((await tv.evaluate(() => JSON.parse(localStorage.getItem('tvx:drawings') ?? '{}')['binance:futures:BTCUSDT']?.some((d) => d.id.startsWith('jt-')))) !== true, 'рисунки сделки не сохраняются')
  await snap('trade-embed', tv)
} finally {
  await browser?.close()
  server.close()
}
console.log(failed ? `\nОшибок: ${failed}` : '\nВсё в порядке')
process.exit(failed ? 1 : 0)
