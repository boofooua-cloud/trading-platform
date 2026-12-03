// Сквозная проверка сбора сделок на сервере: сервер (server/alerts с JOURNAL=on) + учебная биржа
// + учебные Telegram и Crypto Pay + журнал в Chromium.
//   node scripts/e2e-collector.mjs [--shots папка]
// Проверяется весь путь пользователя: подключение через бота, оплата счёта, добавление ключей
// (ключ с правом торговли отклоняется), загрузка сделок в журнал, догрузка новых, удаление счёта.
// Настоящие биржи и Crypto Pay из облачной сессии недоступны — их заменяют модели по документации.
import { createServer } from 'node:http'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { startMockExchange } from './mock-exchange.mjs'

const { chromium } = createRequire(import.meta.url)('playwright')
const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const shotsArg = process.argv.indexOf('--shots')
const shots = shotsArg > 0 ? process.argv[shotsArg + 1] : ''
const work = mkdtempSync(join(tmpdir(), 'tvx-col-'))
const procs = []
const servers = []
let failed = 0
let serverLog = ''
const check = (ok, what, note = '') => {
  console.log(`${ok ? '✓' : '✗'} ${what}${ok || !note ? '' : ' — ' + note}`)
  if (!ok) failed++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, what, ms = 20000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn().catch(() => null)
    if (v) return v
    await sleep(200)
  }
  throw new Error('не дождался: ' + what)
}
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => (servers.push(srv), r(srv.address().port))))
const freePort = async () => {
  const s = createServer()
  const p = await new Promise((r) => s.listen(0, '127.0.0.1', () => r(s.address().port)))
  await new Promise((r) => s.close(r))
  return p
}
const readBody = (req) =>
  new Promise((resolve) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => resolve(body ? JSON.parse(body) : {}))
  })

// ---------- учебный Telegram ----------
const updates = []
const sent = []
const commands = []
let updateId = 1
const tg = createServer(async (req, res) => {
  const method = req.url.split('/').pop()
  const p = await readBody(req)
  const ok = (result) => res.end(JSON.stringify({ ok: true, result }))
  if (method === 'getMe') return ok({ username: 'tvx_test_bot' })
  if (method === 'setMyCommands') return ok((commands.push(p), true))
  if (method === 'answerCallbackQuery') return ok(true)
  if (method === 'sendMessage') {
    sent.push(p)
    return ok({})
  }
  if (method === 'getUpdates') {
    const end = Date.now() + 1000
    while (!updates.some((u) => u.update_id >= (p.offset ?? 0)) && Date.now() < end) await sleep(50)
    return ok(updates.filter((u) => u.update_id >= (p.offset ?? 0)))
  }
  res.end(JSON.stringify({ ok: false, error_code: 404, description: 'Not Found' }))
})
const say = (text) => updates.push({ update_id: updateId++, message: { text, chat: { id: 777, type: 'private' }, from: { language_code: 'ru' } } })
// нажатие кнопки под сообщением бота
const press = (data) => updates.push({ update_id: updateId++, callback_query: { id: 'cb' + updateId, data, from: { language_code: 'ru' }, message: { chat: { id: 777, type: 'private' } } } })
const buttonsOf = (m) => (m.reply_markup?.inline_keyboard ?? []).flat()

// ---------- учебный Crypto Pay ----------
const invoices = new Map()
const pay = createServer(async (req, res) => {
  const p = await readBody(req)
  const out = (body) => res.end(JSON.stringify(body))
  if (req.headers['crypto-pay-api-token'] !== '1:TEST') return out({ ok: false, error: { code: 401, name: 'UNAUTHORIZED' } })
  const method = req.url.split('/').pop()
  if (method === 'getMe') return out({ ok: true, result: { app_id: 1, name: 'test' } })
  if (method === 'createInvoice') {
    const inv = { invoice_id: invoices.size + 1, status: 'active', payload: p.payload, amount: p.amount, fiat: p.fiat, bot_invoice_url: `https://t.me/CryptoBot?start=IV${invoices.size + 1}` }
    invoices.set(inv.invoice_id, inv)
    return out({ ok: true, result: inv })
  }
  if (method === 'getInvoices')
    return out({ ok: true, result: { items: String(p.invoice_ids).split(',').map((id) => invoices.get(Number(id))).filter(Boolean) } })
  out({ ok: false, error: { code: 405, name: 'METHOD_NOT_FOUND' } })
})

try {
  const tgPort = await listen(tg)
  const payPort = await listen(pay)
  const apiPort = await freePort()
  const sitePort = await freePort()
  const exchange = await startMockExchange(await freePort())
  servers.push(exchange.server)
  const api = `http://127.0.0.1:${apiPort}`

  // ---------- сервер ----------
  const bin = join(work, 'alerts')
  execFileSync('go', ['build', '-o', bin, '.'], { cwd: join(root, 'server/alerts'), stdio: 'inherit' })
  const masterKey = execFileSync(bin, ['genkey']).toString().trim()
  const dataDir = join(work, 'data')
  const server = spawn(bin, [], {
    env: {
      ...process.env,
      TELEGRAM_TOKEN: 'TEST',
      TELEGRAM_API: `http://127.0.0.1:${tgPort}`,
      ALLOWED_ORIGINS: `http://localhost:${sitePort}`,
      LISTEN: `127.0.0.1:${apiPort}`,
      DATA_DIR: dataDir,
      JOURNAL: 'on',
      JOURNAL_KEY: masterKey,
      JOURNAL_MOCK: exchange.url,
      JOURNAL_IPS: '203.0.113.7',
      CRYPTOPAY_TOKEN: '1:TEST',
      CRYPTOPAY_API: `http://127.0.0.1:${payPort}`,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  procs.push(server)
  server.stderr.on('data', (d) => (serverLog += d))
  const stats = async () => (await (await fetch(api + '/healthz')).json()).stats
  await until(stats, 'сервер')

  // ---------- журнал ----------
  const vite = spawn('npx', ['vite', '--config', 'journal/vite.config.ts', '--port', String(sitePort), '--strictPort', '--host', 'localhost'], {
    cwd: root,
    env: { ...process.env, VITE_ALERTS_URL: api },
    stdio: 'ignore',
  })
  procs.push(vite)
  const site = `http://localhost:${sitePort}/`
  await until(async () => (await fetch(site)).ok, 'vite')

  const browser = await chromium.launch()
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: shots ? 2 : 1 })
  await ctx.addInitScript(() => {
    localStorage.setItem('tvx:lang', 'ru')
    // ссылки на бота и на счёт открываются в новой вкладке — в проверке их открывать некуда
    window.open = (url) => ((window.__opened = url), null)
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => console.log('pageerror:', e.message))
  await page.goto(site + '#accounts')
  const card = page.locator('section.col')
  await until(async () => (await card.count()) === 1, 'карточка сбора на сервере')
  check((await card.textContent()).includes('от 5 $ за 30 дней, до 5 счетов') && (await card.textContent()).includes('20 $ за 6 месяцев'), 'карточка показывает оба срока подписки с сервера')
  const boxes = await page.locator('.ac > section').evaluateAll((list) => list.map((el) => el.querySelector('h3')?.textContent ?? ''))
  check(boxes[0].includes('Сбор сделок на сервере') && boxes[1].includes('Бесплатно: расширение'), 'платный сбор идёт первым, бесплатное расширение — вторым', boxes.join(' | '))
  await until(async () => (await page.getByRole('button', { name: 'Настроить бесплатно' }).count()) === 1, 'кнопка «Настроить бесплатно»')
  check((await page.locator('.install').count()) === 0, 'установка расширения свёрнута до нажатия «Настроить бесплатно»')
  if (shots) await card.screenshot({ path: join(shots, 'collector-offer.png') })

  // ---------- подключение через бота ----------
  await card.getByRole('button', { name: 'Подключить через Telegram' }).click()
  const href = await until(async () => page.evaluate(() => window.__opened), 'ссылка на бота')
  check(href.startsWith('https://t.me/tvx_test_bot?start='), 'ссылка ведёт на бота с кодом')
  say('/start ' + href.split('start=')[1])
  await until(async () => (await card.getByText('Telegram подключён').count()) > 0, '«Telegram подключён»')
  check(sent.some((m) => m.chat_id === 777 && m.text.includes('журнал сделок подключён')), 'бот ответил про журнал')

  // ---------- пробный срок ----------
  check((await card.getByRole('button', { name: 'Добавить счёт' }).count()) === 0, 'до пробного срока и оплаты счёт добавить нельзя')
  await card.getByRole('button', { name: 'Попробовать 15 дней бесплатно' }).click()
  await until(async () => (await card.getByText(/Оплачено до/).count()) > 0, 'пробный срок включился')
  check((await card.getByRole('button', { name: 'Попробовать 15 дней бесплатно' }).count()) === 0, 'пробный срок включён, второй раз его не предлагают')
  const trialText = await card.locator('.br b').textContent()

  // ---------- оплата ----------
  await page.evaluate(() => (window.__opened = ''))
  check((await card.locator('.plans').textContent()).includes('−33%'), 'у полугода показана выгода')
  await card.getByRole('button', { name: /30 дней за 5 \$/ }).click()
  const invUrl = await until(async () => page.evaluate(() => window.__opened), 'ссылка на счёт')
  const inv = invoices.get(1)
  check(invUrl === inv?.bot_invoice_url && inv.amount === '5' && inv.fiat === 'USD' && inv.payload === '777', 'счёт выставлен на 5 долларов этому чату')
  if (shots) await card.screenshot({ path: join(shots, 'collector-invoice.png') })
  inv.status = 'paid'
  await until(async () => (await card.locator('.br b').textContent()) !== trialText, 'оплата прибавила срок', 30000)
  check(sent.some((m) => m.text.includes('Оплата получена')), 'бот сообщил об оплате')

  // ---------- ключи ----------
  const addKey = async (exchange, kind, label, key) => {
    if (!(await card.locator('form.keyform').count())) await card.getByRole('button', { name: 'Добавить счёт' }).click()
    const selects = card.locator('form.keyform select')
    await selects.nth(0).selectOption(exchange)
    await selects.nth(1).selectOption(kind)
    const inputs = card.locator('form.keyform input')
    await inputs.nth(0).fill(label)
    await inputs.nth(1).fill(key)
    await inputs.nth(2).fill('mock-secret')
    await card.locator('form.keyform button[type=submit]').click()
  }
  await card.getByRole('button', { name: 'Добавить счёт' }).click()
  check((await card.locator('form.keyform').textContent()).includes('203.0.113.7'), 'форма показывает IP-адрес сервера для привязки ключа')
  if (shots) await card.screenshot({ path: join(shots, 'collector-form.png') })

  let seenSecret = false
  page.on('request', (r) => {
    if ((r.postData() ?? '').includes('mock-secret') || r.url().includes('mock-secret')) seenSecret = true
  })
  await addKey('bybit', 'live', 'Торговый', 'mock-bybit-trade')
  await until(async () => (await card.getByText(/У ключа есть права, кроме чтения/).count()) > 0, 'отказ ключу с торговлей')
  check((await stats()).journal_accounts === 0, 'ключ с правом торговли отклонён')

  await addKey('bybit', 'live', 'Bybit основной', 'mock-bybit-read')
  await until(async () => (await stats()).journal_accounts === 1, 'счёт Bybit на сервере')
  await addKey('binance', 'live', 'Binance основной', 'mock-binance-read')
  await until(async () => (await stats()).journal_accounts === 2, 'счёт Binance на сервере')
  check(!seenSecret, 'секрет ключа не уходит в сеть открытым текстом')

  const rows = page.locator('.acct-row')
  const tradesOf = async (name) => {
    const text = (await rows.filter({ hasText: name }).locator('.acct-sub').textContent()) ?? ''
    return Number(text.match(/(\d+) сдел/)?.[1] ?? 0)
  }
  await until(async () => (await tradesOf('Bybit основной')) > 0 && (await tradesOf('Binance основной')) > 0, 'сделки обоих счетов в журнале', 60000)
  const before = await tradesOf('Bybit основной')
  check(before > 20, `сделки Bybit загружены в журнал (${before})`)
  check((await tradesOf('Binance основной')) > 20, `сделки Binance загружены в журнал (${await tradesOf('Binance основной')})`)
  check((await rows.filter({ hasText: 'Bybit основной' }).locator('.tag', { hasText: 'сервер' }).count()) === 1, 'счёт помечен как серверный')
  if (shots) await page.screenshot({ path: join(shots, 'collector-accounts.png'), fullPage: true })

  // ключи на диске сервера — только зашифрованные
  const ownerFile = readFileSync(join(dataDir, 'journal', '777.json'), 'utf8')
  check(!ownerFile.includes('mock-secret') && !ownerFile.includes('mock-bybit-read'), 'на диске сервера ключи зашифрованы')

  // ---------- новая сделка на бирже ----------
  exchange.mock.addTrade('demo-bybit', { sym: 'ETHUSDT', side: 1, entry: 3000, exit: 3030, qty: 1 })
  await rows.filter({ hasText: 'Bybit основной' }).getByRole('button', { name: 'Обновить с биржи' }).click()
  await until(async () => (await tradesOf('Bybit основной')) === before + 1, 'новая сделка в журнале', 30000)
  check(true, 'новая сделка догружена по просьбе журнала')

  // сводка считает по сделкам с сервера
  await page.goto(site + '#trades')
  await until(async () => (await page.locator('.main').textContent()).includes('ETHUSDT'), 'сделки в списке')
  check(true, 'сделки видны в разделе «Сделки»')
  if (shots) await page.screenshot({ path: join(shots, 'collector-trades.png') })

  // ---------- перезагрузка страницы ----------
  await page.goto(site + '#accounts')
  await page.reload()
  await until(async () => (await card.getByText(/Оплачено до/).count()) > 0, 'подписка после перезагрузки')
  check((await tradesOf('Bybit основной')) === before + 1, 'после перезагрузки сделки на месте')

  // ---------- глубина истории серверного счёта ----------
  const bybitRow = rows.filter({ hasText: 'Bybit основной' })
  const sinceOf = async () => /история с ([^·]+)/.exec((await bybitRow.locator('.acct-sub').textContent()) ?? '')?.[1]?.trim() ?? ''
  await until(async () => !!(await sinceOf()), 'видно начало загруженной истории')
  const sinceBefore = await sinceOf()
  check((await rows.filter({ hasText: 'Binance основной' }).locator('select').count()) === 0, 'у Binance выбирать глубину не из чего')
  await bybitRow.locator('select').selectOption({ label: 'всю доступную' })
  const yearOf = (s) => Number(/\d{4}/.exec(s)?.[0] ?? 0)
  await until(async () => yearOf(await sinceOf()) > 0 && yearOf(await sinceOf()) <= new Date().getFullYear() - 1, 'история загружена на всю глубину Bybit', 60000)
  await until(async () => (await tradesOf('Bybit основной')) === before + 1, 'сделки на месте после загрузки заново', 30000)
  check(true, `глубина серверного счёта сменилась, история загружена заново без потерь (${sinceBefore} → ${await sinceOf()})`)

  // ---------- бот ----------
  say('/journal')
  await until(async () => sent.some((m) => m.text.includes('оплачен до') && m.text.includes('2 из 5')), '/journal')
  check(true, '/journal показывает подписку и счета')
  const status = sent.findLast((m) => m.text.includes('оплачен до'))
  check(buttonsOf(status).some((b) => b.callback_data === '/pay 30' && b.text.includes('Продлить')) && buttonsOf(status).some((b) => b.callback_data === '/pay 180'), 'под сообщением — кнопки продления на оба срока')
  const mark = sent.length
  press('/pay 180') // пользователь нажал кнопку
  await until(async () => sent.slice(mark).some((m) => m.text.includes('20 $ за 6 месяцев') && buttonsOf(m).some((b) => (b.url ?? '').startsWith('https://t.me/CryptoBot?start=IV'))), 'счёт по кнопке')
  check(true, 'кнопка «Продлить» присылает счёт с кнопкой оплаты')
  check(commands.length === 2 && commands[1].language_code === 'ru' && commands[0].commands.some((c) => c.command === 'journal'), 'меню команд бота задано на двух языках')
  press('/lang en')
  await until(async () => sent.some((m) => m.text.includes('Message language: English')), 'смена языка')
  press('/journal')
  await until(async () => sent.some((m) => m.text.includes('paid until')), '/journal по-английски')
  check(true, 'язык бота переключается кнопкой')

  // ---------- полгода ----------
  await page.evaluate(() => (window.__opened = ''))
  await card.getByRole('button', { name: /6 месяцев за 20 \$/ }).click()
  const longUrl = await until(async () => page.evaluate(() => window.__opened), 'ссылка на счёт за полгода')
  const long = [...invoices.values()].find((x) => x.bot_invoice_url === longUrl)
  check(long?.amount === '20', 'счёт за полгода выставлен на 20 долларов')
  const paidText = await card.locator('.br b').textContent()
  long.status = 'paid'
  await until(async () => (await card.locator('.br b').textContent()) !== paidText, 'срок подписки вырос', 30000)
  check(true, 'оплата полугода продлила подписку')

  // ---------- удаление счёта ----------
  const row = rows.filter({ hasText: 'Binance основной' })
  await row.getByRole('button', { name: 'Удалить счёт и его сделки из журнала' }).click()
  await row.getByRole('button', { name: 'Удалить', exact: true }).click()
  await until(async () => (await stats()).journal_accounts === 1, 'удаление на сервере')
  await until(async () => (await rows.filter({ hasText: 'Binance основной' }).count()) === 0, 'счёт исчез из списка')
  check(true, 'счёт удалён из журнала')
  const left = readdirSync(join(dataDir, 'journal', '777'))
  check(left.length === 2, 'история удалённого счёта стёрта с сервера', left.join(','))

  await browser.close()
} catch (e) {
  failed++
  console.log('✗', e.message)
  if (serverLog) console.log('--- журнал сервера ---\n' + serverLog.split('\n').slice(-25).join('\n'))
} finally {
  for (const p of procs) p.kill()
  for (const s of servers) s.close()
  rmSync(work, { recursive: true, force: true })
}
console.log(failed ? `\nне прошло проверок: ${failed}` : '\nвсё прошло')
process.exit(failed ? 1 : 0)
