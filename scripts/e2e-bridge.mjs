// Сквозная проверка: расширение-мост + журнал + учебная биржа в настоящем Chromium.
//
// Что проверяется: ключ с правом торговли мост отклоняет; ключи только для чтения принимает;
// мост сам, в фоне, загружает историю счетов — журнал для этого открывать не нужно; журнал
// показывает готовые сделки; сайт не может получить ключи. С флагом --sync (нужны общедоступные
// ретрансляторы Nostr): второе устройство без расширения получает сделки через синхронизацию,
// а свежая сделка доходит до него, когда вкладка журнала на «компьютере» закрыта.
//
// Запуск (нужны собранный dist и Playwright с Chromium):
//   npm run build && node scripts/e2e-bridge.mjs [--sync] [--shots <папка>]
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockExchange } from './mock-exchange.mjs'

const { chromium, devices } = createRequire(import.meta.url)('playwright')
const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const withSync = process.argv.includes('--sync')
const shotsAt = process.argv.indexOf('--shots')
const shots = shotsAt > 0 ? process.argv[shotsAt + 1] : ''
if (shots) mkdirSync(shots, { recursive: true })

const MOCK_PORT = 8787
const SITE_PORT = 8090
const SITE = `http://localhost:${SITE_PORT}/trading-platform/journal/`

/** Число сделок на доске и выбор периода «Всё время» */
const boardCount = (pg) => pg.evaluate(() => Number(document.querySelector('.bd')?.dataset.trades ?? 0))
async function allTime(pg) {
  await pg.click('.bd-bar .pp-btn')
  await pg.click('.pop-panel .menu-item:has-text("Всё время")')
}

let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? '  ok ' : 'FAIL '} ${name}${detail ? ' — ' + detail : ''}`)
}

// ---------- окружение: учебная биржа, сайт, проверочная сборка расширения ----------

if (!existsSync(join(root, 'dist/journal/index.html'))) throw new Error('нет сборки журнала: сначала npm run build')
const { server: mockServer } = await startMockExchange(MOCK_PORT)

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.zip': 'application/zip' }
const site = createServer((req, res) => {
  const path = decodeURIComponent(new URL(req.url, 'http://x').pathname)
  if (!path.startsWith('/trading-platform/')) return res.writeHead(404).end()
  let file = join(root, 'dist', normalize(path.slice('/trading-platform/'.length)))
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html')
  if (!file.startsWith(join(root, 'dist')) || !existsSync(file)) return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file))
})
await new Promise((r) => site.listen(SITE_PORT, '127.0.0.1', r))

const extDir = join(root, 'dist-extension-e2e')
execFileSync(process.execPath, [join(root, 'scripts/build-extension.mjs'), '--dev'], {
  // расписание фоновой догрузки ускорено: раз в 12 секунд вместо пяти минут
  env: { ...process.env, TVX_BRIDGE_MOCK: `http://localhost:${MOCK_PORT}`, TVX_EXT_OUT: 'dist-extension-e2e', TVX_BRIDGE_TICK: '0.2' },
  stdio: 'inherit',
})

const profile = mkdtempSync(join(tmpdir(), 'tvx-e2e-'))
const ctx = await chromium.launchPersistentContext(profile, {
  channel: 'chromium',
  headless: true,
  viewport: { width: 1440, height: 900 },
  locale: 'ru-RU',
  args: [`--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`],
})

try {
  const sw = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent('serviceworker', { timeout: 15_000 }))
  const extId = new URL(sw.url()).host
  check('расширение загрузилось', !!extId, extId)

  // ---------- страница расширения: добавление ключей ----------

  const opt = await ctx.newPage()
  await opt.goto(`chrome-extension://${extId}/options.html`)
  await opt.waitForSelector('form.form')

  async function addKey(exchange, apiKey, label) {
    await opt.click(`.seg-btn:has-text("${exchange}")`)
    await opt.fill('.row:has-text("Название") input', label)
    await opt.fill('.row:has-text("API Key") input', apiKey)
    await opt.fill('.row:has-text("API Secret") input', 'mock-secret')
    await opt.click('button.submit')
    await opt.waitForFunction(() => !document.querySelector('button.submit')?.disabled)
  }

  await addKey('Binance', 'mock-binance-trade', 'Торговый')
  const rejected = await opt.textContent('.err').catch(() => '')
  check('ключ с правом торговли отклонён', /кроме чтения/.test(rejected ?? '') && /торговля фьючерсами/.test(rejected ?? ''), (rejected ?? '').slice(0, 90))
  check('отклонённый ключ не сохранён', (await opt.locator('.acct').count()) === 0)
  if (shots) await opt.screenshot({ path: join(shots, 'bridge-rejected.png') })

  await addKey('Binance', 'mock-binance-read', 'Binance основной')
  await addKey('Bybit', 'mock-bybit-read', 'Bybit')
  check('два ключа только для чтения добавлены', (await opt.locator('.acct').count()) === 2)
  check('поля ключа очищены после добавления', (await opt.inputValue('.row:has-text("API Secret") input')) === '')
  check('у ключа Bybit показан срок действия', (await opt.locator('.acct .exp').count()) === 1)
  // журнал ещё ни разу не открывали — историю грузит сама фоновая часть расширения
  const loaded = await opt
    .waitForFunction(() => [...document.querySelectorAll('.acct .st')].length === 2 && [...document.querySelectorAll('.acct .st')].every((el) => /обновлено/.test(el.textContent ?? '')), null, { timeout: 120_000 })
    .then(() => true, () => false)
  check('мост сам загрузил историю обоих счетов, журнал не открыт', loaded, (await opt.locator('.acct .st').allTextContents()).join(' | '))
  if (shots) await opt.screenshot({ path: join(shots, 'bridge-accounts.png'), fullPage: true })

  // секрет в хранилище расширения — только не извлекаемый ключ подписи
  const stored = await opt.evaluate(
    () =>
      new Promise((resolve) => {
        const req = indexedDB.open('tvx-bridge')
        req.onsuccess = () => {
          const all = req.result.transaction('accounts').objectStore('accounts').getAll()
          all.onsuccess = () => resolve(all.result.map((a) => ({ fields: Object.keys(a).sort(), type: String(a.key), extractable: a.key.extractable, text: JSON.stringify(a) })))
        }
      }),
  )
  check('секрет хранится как не извлекаемый CryptoKey', stored.length === 2 && stored.every((a) => a.extractable === false && /CryptoKey/.test(a.type)))
  check('строки секрета в хранилище нет', stored.every((a) => !a.text.includes('mock-secret')))

  // ---------- журнал ----------

  const page = await ctx.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  // недоступный ретранслятор — не ошибка журнала: он работает с теми, что на связи
  page.on('console', (m) => m.type() === 'error' && !/WebSocket connection/.test(m.text()) && errors.push(m.text()))
  const opened = Date.now()
  await page.goto(SITE)
  await page.waitForSelector('.bd-grid .wc', { timeout: 30_000 })
  await allTime(page)
  // сделки уже собраны мостом — журналу остаётся их забрать
  await page.waitForFunction(() => Number(document.querySelector('.bd')?.dataset.trades ?? 0) > 150, null, { timeout: 30_000 }).catch(() => {})
  const shownIn = Date.now() - opened
  const count = await boardCount(page)
  const hero = ((await page.textContent('.bd-grid .wn-val').catch(() => '')) ?? '').trim()
  check('журнал получил от моста готовые сделки', count > 150, `${count} сделок · чистая прибыль ${hero} · через ${shownIn} мс после открытия`)
  check('оба счёта показаны в отборе', (await page.locator('.achip').count()) === 2)
  if (shots) await page.screenshot({ path: join(shots, 'journal-live.png') })

  // сайт не может вытащить ключи: мост отвечает только на запросы из протокола
  const probe = await page.evaluate(async () => {
    const ask = (req) =>
      new Promise((resolve) => {
        const id = Math.floor(Math.random() * 1e9)
        const on = (e) => {
          if (e.data?.from === 'tvx-bridge' && e.data.id === id) {
            removeEventListener('message', on)
            resolve(e.data.res)
          }
        }
        addEventListener('message', on)
        postMessage({ to: 'tvx-bridge', id, req }, location.origin)
        setTimeout(() => resolve({ timeout: true }), 4000)
      })
    return { hello: await ask({ op: 'hello' }), secrets: await ask({ op: 'secrets' }), order: await ask({ op: 'order', account: 'x', symbol: 'BTCUSDT' }), own: await ask({ own: 'removed', account: 'x' }) }
  })
  const helloText = JSON.stringify(probe.hello)
  check('в ответе моста нет ни ключа, ни секрета', probe.hello.ok && !helloText.includes('mock-binance-read') && !helloText.includes('mock-secret') && !/apiKey|"key"/.test(helloText))
  check('неизвестные запросы мост отклоняет', probe.secrets.ok === false && probe.order.ok === false, `${probe.secrets.error}, ${probe.order.error}`)
  check('служебные запросы страницы расширения сайту недоступны', probe.own.ok === false, String(probe.own.error))

  // со страницы другого сайта моста нет вовсе
  const other = await ctx.newPage()
  await other.goto(`http://127.0.0.1:${MOCK_PORT}/bybit/v5/market/time`).catch(() => {})
  await other.goto('data:text/html,<title>other</title>')
  const foreign = await other.evaluate(
    () =>
      new Promise((resolve) => {
        addEventListener('message', (e) => e.data?.from === 'tvx-bridge' && resolve('answered'))
        postMessage({ to: 'tvx-bridge', id: 1, req: { op: 'hello' } }, '*')
        setTimeout(() => resolve('silent'), 1500)
      }),
  )
  check('на постороннем сайте мост не отвечает', foreign === 'silent')
  await other.close()

  // сделка открывается в карточке, пометка сохраняется
  await page.click('.tabs .tab:nth-child(2)')
  await page.waitForSelector('.tbl tbody tr')
  await page.click('.tbl tbody tr:nth-child(4)')
  await page.fill('.dr .te-in >> nth=0', 'пробой')
  await page.keyboard.press('Enter')
  await page.fill('.dr .te-in >> nth=1', 'по стопу')
  await page.keyboard.press('Enter')
  await page.fill('.dr .note >> nth=0', 'вход по уровню')
  await page.keyboard.press('Escape')
  await page.waitForTimeout(300)
  check('причина входа появилась в списке сделок', (await page.locator('.tbl .tg', { hasText: '#пробой' }).count()) >= 1)
  // график сделки открывается в окне поверх журнала: терминал во встроенном режиме, со сделкой в адресе
  await page.evaluate(() => document.querySelector('.tbl tbody tr:nth-child(4)').click())
  await page.click('.dr-chart')
  const frame = (await page.locator('.cm-frame').getAttribute('src')) ?? ''
  check('график tvx открывается в окне журнала, со сделкой', frame.startsWith(`http://localhost:${SITE_PORT}/trading-platform/?embed=1#trade=`), frame)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')

  // ---------- доска: каталог, свой набор виджетов, перестановка ----------

  await page.click('.tabs .tab:nth-child(1)')
  await page.waitForSelector('.bd-grid .wc')
  const before = await page.evaluate(() => Number(document.querySelector('.bd').dataset.widgets))
  await page.click('.bd-bar >> text=Виджет')
  await page.click('.aw-cats .menu-item:has-text("Метки и категории")')
  await page.click('.aw-items .menu-item:has-text("Прибыль по причинам входа")')
  const previewText = (await page.textContent('.aw-frame')) ?? ''
  check('каталог показывает виджет на своих данных до добавления', /пробой/.test(previewText), previewText.replace(/\s+/g, ' ').slice(0, 60))
  await page.click('.aw-add')
  await page.waitForTimeout(400)
  check('виджет из каталога добавлен на доску', (await page.evaluate(() => Number(document.querySelector('.bd').dataset.widgets))) === before + 1)

  const titles = () => page.$$eval('.bd-grid .wc-title', (els) => els.map((e) => e.textContent.trim()))
  const orderBefore = await titles()
  await page.click('.bd-bar >> text=Настроить')
  const grip = await page.locator('.bd-grid .wc-grip').nth(0).boundingBox()
  const target = await page.locator('.bd-grid .bd-cell').nth(2).boundingBox()
  await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
  await page.mouse.down()
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 })
  await page.mouse.up()
  await page.waitForTimeout(400)
  const orderAfter = await titles()
  check('виджет переставлен перетаскиванием', orderAfter[0] !== orderBefore[0] && orderAfter.indexOf(orderBefore[0]) === 2, `${orderBefore.slice(0, 3).join(' | ')} → ${orderAfter.slice(0, 3).join(' | ')}`)

  const cell = page.locator('.bd-grid .bd-cell').nth(2)
  const sizeBefore = await cell.boundingBox()
  const handle = await cell.locator('.wc-resize').boundingBox()
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2)
  await page.mouse.down()
  await page.mouse.move(handle.x + 230, handle.y + 160, { steps: 10 })
  await page.mouse.up()
  await page.waitForTimeout(300)
  const sizeAfter = await cell.boundingBox()
  check('размер виджета меняется за угол', sizeAfter.width > sizeBefore.width + 100 && sizeAfter.height > sizeBefore.height + 100, `${Math.round(sizeBefore.width)}×${Math.round(sizeBefore.height)} → ${Math.round(sizeAfter.width)}×${Math.round(sizeAfter.height)}`)
  await page.click('.bd-bar >> text=Готово')
  if (shots) await page.screenshot({ path: join(shots, 'board-custom.png') })

  // правило риска: нарушения и бэктест считаются по загруженной истории
  await page.click('.tabs .tab:nth-child(4)')
  await page.fill('.rk-rule >> nth=1 >> input', '30')
  await page.keyboard.press('Tab')
  await page.waitForTimeout(400)
  const riskText = ((await page.textContent('.rk')) ?? '').replace(/\s+/g, ' ')
  check('риск: нарушения найдены и бэктест посчитан', /Нарушения\s*[1-9]/.test(riskText) && /Было бы по правилам/.test(riskText), (/Нарушения\s*\d+/.exec(riskText) ?? [''])[0])

  // глубина истории подключённого счёта: «всю доступную» — мост догружает старую часть, загруженное не теряется
  await page.click('.tabs .tab:has-text("Счета")')
  const bybitRow = page.locator('.acct-row', { has: page.locator('.tag.bybit') })
  const sinceText = async () => /история с ([^·]+)/.exec((await bybitRow.locator('.acct-sub').textContent()) ?? '')?.[1]?.trim() ?? ''
  await page.waitForFunction(() => /история с/.test(document.querySelector('.acct-row .acct-sub')?.textContent ?? ''), null, { timeout: 15_000 }).catch(() => {})
  const sinceBefore = await sinceText()
  check('у счёта видно, с какого дня загружена история', !!sinceBefore, sinceBefore)
  check('у Binance выбирать глубину не из чего — биржа отдаёт 3 месяца', (await page.locator('.acct-row', { has: page.locator('.tag.binance') }).locator('select').count()) === 0)
  await bybitRow.locator('select').selectOption({ label: 'всю доступную' })
  let sinceAfter = sinceBefore
  for (let i = 0; i < 40 && sinceAfter === sinceBefore; i++) {
    await page.waitForTimeout(500)
    sinceAfter = await sinceText()
  }
  const yearOf = (s) => Number(/\d{4}/.exec(s)?.[0] ?? 0)
  check('после выбора «всю доступную» история догружена на всю глубину Bybit', yearOf(sinceAfter) > 0 && yearOf(sinceAfter) <= new Date().getFullYear() - 1, `${sinceBefore} → ${sinceAfter}`)
  if (shots) await page.screenshot({ path: join(shots, 'accounts-depth.png') })
  await page.click('.tabs .tab:nth-child(1)')

  // после перезагрузки всё на месте: сделки, своя доска, правило
  await page.goto('about:blank')
  await page.goto(SITE)
  await page.waitForSelector('.bd-grid .wc')
  await page.waitForTimeout(1500)
  check('после перезагрузки сделки на месте', (await boardCount(page)) === count, String(await boardCount(page)))
  check('после перезагрузки доска осталась своей', (await titles()).join('|') === orderAfter.join('|'))

  // ---------- второе устройство: сделки приходят через синхронизацию ----------

  if (withSync) {
    await page.click('button[aria-label="Синхронизация устройств"]')
    await page.click('text=Включить синхронизацию')
    await page.waitForSelector('.qr svg', { timeout: 15_000 })
    const syncUrl = await page.inputValue('.modal input[readonly]')
    check('ссылка подключения создана', /#sync=[A-Za-z0-9_-]{43}$/.test(syncUrl))
    if (shots) await page.screenshot({ path: join(shots, 'sync-dialog.png') })
    // даём первому устройству выгрузить документы
    await page.waitForFunction(() => /на связи [1-9]/.test(document.querySelector('.modal')?.textContent ?? ''), null, { timeout: 30_000 }).catch(() => {})
    await page.waitForTimeout(12_000)

    const browser2 = await chromium.launch()
    const phone = await browser2.newContext({ ...devices['iPhone 13'], locale: 'ru-RU' })
    const p2 = await phone.newPage()
    await p2.goto(syncUrl)
    await p2.click('text=Подключить это устройство')
    await p2.keyboard.press('Escape')
    await p2.waitForSelector('.bd-grid .wc', { timeout: 30_000 })
    let got = 0
    for (let i = 0; i < 40 && got < count; i++) {
      await p2.waitForTimeout(1500)
      // период доски приедет вместе с самой доской; до тех пор выбираем «Всё время» сами
      if (i === 2 && !/Всё время/.test((await p2.textContent('.bd-bar .pp-btn')) ?? '')) await allTime(p2).catch(() => {})
      got = await boardCount(p2)
    }
    check('телефон без расширения получил сделки через синхронизацию', got === count, `${got} из ${count}`)
    const phoneTitles = await p2.$$eval('.bd-grid .wc-title', (els) => els.map((e) => e.textContent.trim()))
    check('своя доска тоже дошла до телефона', phoneTitles.includes('Прибыль по причинам входа') && phoneTitles.length === orderAfter.length, `${phoneTitles.length} виджетов`)
    await p2.click('.btab:nth-child(2)')
    await p2.waitForTimeout(500)
    check('пометка тоже дошла до телефона', (await p2.locator('.tbl .tg', { hasText: '#пробой' }).count()) >= 1)
    await p2.click('.btab:nth-child(4)')
    await p2.waitForTimeout(300)
    check('правило риска дошло до телефона', (await p2.inputValue('.rk-rule >> nth=1 >> input')) === '30')
    // «Счета» на телефоне — первым пунктом меню «Ещё» в шапке
    await p2.click('.top .more')
    await p2.click('.top .pop-panel .menu-item >> nth=0')
    const acctText = (await p2.textContent('.acct-list').catch(() => '')) ?? ''
    check('на телефоне счета помечены как «ключ на другом устройстве»', /ключ на другом устройстве/.test(acctText))
    await p2.click('.btab:nth-child(1)')
    if (shots) {
      await p2.waitForTimeout(400)
      await p2.screenshot({ path: join(shots, 'phone-synced.png') })
    }

    // На «компьютере» закрываем и журнал, и страницу расширения: остаётся только его фоновая часть.
    // На бирже появляется новая сделка — телефон должен её увидеть.
    await page.close()
    await opt.close()
    await fetch(`http://localhost:${MOCK_PORT}/control/trade?account=demo-bybit`)
    let fresh = got
    for (let i = 0; i < 50 && fresh <= count; i++) {
      await p2.waitForTimeout(1500)
      fresh = await boardCount(p2)
    }
    check('свежая сделка дошла до телефона при закрытом журнале на компьютере', fresh === count + 1, `${fresh} из ${count + 1}`)
    await browser2.close()
  }

  check('ошибок в консоли журнала нет', errors.length === 0, errors.slice(0, 3).join(' | '))
} finally {
  await ctx.close()
  mockServer.close()
  site.close()
  rmSync(profile, { recursive: true, force: true })
}

console.log(failed ? `\nне прошло проверок: ${failed}` : '\nвсе проверки пройдены')
process.exit(failed ? 1 : 0)
