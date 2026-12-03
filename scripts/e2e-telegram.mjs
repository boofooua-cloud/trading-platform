// Сквозная проверка уведомлений при закрытом терминале: сервер уведомлений (server/alerts) + учебный Telegram
// + терминал в Chromium.
//   node scripts/e2e-telegram.mjs [--shots папка]
// Биржи из облачной сессии недоступны, поэтому срабатывание по цене здесь не проверяется — его покрывают
// тесты сервера (go test). Проверяется подключение через бота, передача оповещений и отключение.
// Пуши: Chromium без ключей Google обычно не может подписаться в пуш-службе — тогда проверяется, что терминал
// честно показывает ошибку; доставку пушей проверяет go test (шифрование по RFC 8291, подпись VAPID).
import { createServer } from 'node:http'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { generateKeyPairSync } from 'node:crypto'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const { chromium } = createRequire(import.meta.url)('playwright')
const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const shotsArg = process.argv.indexOf('--shots')
const shots = shotsArg > 0 ? process.argv[shotsArg + 1] : ''
const work = mkdtempSync(join(tmpdir(), 'tvx-tg-'))
const procs = []
let failed = 0
let serverLog = ''
const check = (ok, what) => {
  console.log(`${ok ? '✓' : '✗'} ${what}`)
  if (!ok) failed++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, what, ms = 15000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    const v = await fn().catch(() => null)
    if (v) return v
    await sleep(200)
  }
  throw new Error('не дождался: ' + what)
}
const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)))
const freePort = async () => {
  const s = createServer()
  const p = await listen(s)
  await new Promise((r) => s.close(r))
  return p
}

// ---------- учебный Telegram ----------
const updates = []
const sent = []
let updateId = 1
const tg = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', async () => {
    const method = req.url.split('/').pop()
    const p = body ? JSON.parse(body) : {}
    const ok = (result) => res.end(JSON.stringify({ ok: true, result }))
    if (method === 'getMe') return ok({ username: 'tvx_test_bot' })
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
})
const say = (text) => updates.push({ update_id: updateId++, message: { text, chat: { id: 777, type: 'private' }, from: { language_code: 'ru' } } })

try {
  const tgPort = await listen(tg)
  const apiPort = await freePort()
  const sitePort = await freePort()
  const api = `http://127.0.0.1:${apiPort}`

  // ---------- сервер уведомлений ----------
  const bin = join(work, 'alerts')
  execFileSync('go', ['build', '-o', bin, '.'], { cwd: join(root, 'server/alerts'), stdio: 'inherit' })
  const server = spawn(bin, [], {
    env: {
      ...process.env,
      TELEGRAM_TOKEN: 'TEST',
      TELEGRAM_API: `http://127.0.0.1:${tgPort}`,
      ALLOWED_ORIGINS: `http://localhost:${sitePort}`,
      LISTEN: `127.0.0.1:${apiPort}`,
      DATA_DIR: join(work, 'data'),
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  procs.push(server)
  serverLog = ''
  server.stderr.on('data', (d) => (serverLog += d))
  const stats = async () => (await (await fetch(api + '/healthz')).json()).stats
  await until(stats, 'сервер уведомлений')

  // ---------- терминал ----------
  const vite = spawn('npx', ['vite', '--port', String(sitePort), '--strictPort', '--host', 'localhost'], {
    cwd: root,
    env: { ...process.env, VITE_ALERTS_URL: api },
    stdio: 'ignore',
  })
  procs.push(vite)
  const site = `http://localhost:${sitePort}/`
  await until(async () => (await fetch(site)).ok, 'vite')

  const browser = await chromium.launch({ channel: 'chromium' }) // полный Chromium: в упрощённом headless уведомления всегда запрещены
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 })
  await ctx.grantPermissions(['notifications'], { origin: site.replace(/\/$/, '') })
  await ctx.addInitScript(() => {
    localStorage.setItem('tvx:onboarded', '1')
    localStorage.setItem('tvx:lang', 'ru')
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => console.log('pageerror:', e.message))
  await page.goto(site)
  await page.click('button[title="Оповещения (Alt+A)"]')
  await page.fill('#alert-price', '99999999') // недостижимая цена: сервер может получать настоящие цены
  await page.click('.al-form button[type=submit]')
  await page.getByText('Получать оповещения в Telegram или пушами').click()
  const link = page.locator('a', { hasText: 'Подключить Telegram' })
  const href = await until(async () => (await link.getAttribute('href')) || null, 'ссылка на бота')
  check(href.startsWith('https://t.me/tvx_test_bot?start='), 'ссылка ведёт на бота с кодом')
  if (shots) await page.screenshot({ path: join(shots, 'tg-connect.png') })

  // пользователь нажал Start в боте
  say('/start ' + href.split('start=')[1])
  await until(async () => (await page.getByText('Подключено', { exact: true }).count()) > 0, '«Подключено» в окне')
  check(sent.some((m) => m.chat_id === 777 && m.text.includes('Готово')), 'бот ответил в чат')
  await until(async () => (await stats()).alerts === 1, 'оповещение на сервере')
  check(true, 'оповещение передано серверу')
  if (shots) await page.screenshot({ path: join(shots, 'tg-connected.png') })

  await page.getByRole('button', { name: 'Проверить: прислать уведомление' }).click()
  await until(async () => sent.some((m) => m.text.includes('Проверка')), 'тестовое сообщение')
  check(true, 'тестовое сообщение пришло')
  await page.keyboard.press('Escape')
  check((await page.getByText('Telegram: подключено').count()) === 1, 'в панели видно, что Telegram подключён')
  if (shots) await page.screenshot({ path: join(shots, 'tg-panel.png') })

  say('/list')
  await until(async () => sent.some((m) => m.text.includes('Активные оповещения (1)')), '/list')
  check(true, '/list показывает оповещение')

  // удалили оповещение в терминале — сервер перестал за ним следить
  await page.click('.al-row button[title="Удалить"]')
  await until(async () => (await stats()).alerts === 0, 'удаление на сервере')
  check(true, 'удалённое оповещение убрано с сервера')

  // ключ переживает перезагрузку страницы
  await page.reload()
  await page.click('button[title="Оповещения (Alt+A)"]')
  check((await page.getByText('Telegram: подключено').count()) === 1, 'после перезагрузки устройство подключено')

  // /stop в боте — терминал узнаёт об отключении при следующей отправке
  say('/stop')
  await until(async () => (await stats()).devices === 0, '/stop')
  await page.fill('#alert-price', '99999998')
  await page.click('.al-form button[type=submit]')
  await until(async () => (await page.getByText('Получать оповещения в Telegram или пушами').count()) === 1, 'терминал заметил отключение', 10000)
  check(true, 'после /stop терминал показывает, что Telegram не подключён')

  // пуши: попытка включить в Chromium
  await page.getByText('Получать оповещения в Telegram или пушами').click()
  await page.getByRole('button', { name: 'Включить пуш-уведомления' }).click()
  const pushResult = await until(
    async () =>
      (await page.getByText('Включены', { exact: true }).count())
        ? 'on'
        : (await page.getByText('Браузер не смог включить пуш-уведомления').count())
          ? 'failed'
          : null,
    'результат включения пушей',
    20000,
  )
  if (pushResult === 'on') {
    check((await stats()).push === 1, 'пуши включены: подписка на сервере')
    await page.getByRole('button', { name: 'Проверить: прислать уведомление' }).click()
  } else {
    console.log('… пуш-служба недоступна из Chromium в контейнере — терминал показал понятную ошибку')
    await until(async () => (await stats()).devices === 0, 'удаление пустого устройства')
    check(true, 'устройство без каналов не остаётся на сервере')
  }
  // подменяем подписку браузера (как будто пуш-служба ответила) и проверяем путь включения целиком
  const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const p256dh = publicKey.export({ format: 'jwk' })
  const raw = Buffer.concat([Buffer.from([4]), Buffer.from(p256dh.x, 'base64url'), Buffer.from(p256dh.y, 'base64url')]).toString('base64url')
  await page.evaluate((key) => {
    let sub = null
    const make = (opts) => ({
      endpoint: 'https://fcm.googleapis.com/fcm/send/e2e-test',
      options: { applicationServerKey: opts.applicationServerKey.buffer ?? opts.applicationServerKey },
      toJSON: () => ({ endpoint: 'https://fcm.googleapis.com/fcm/send/e2e-test', expirationTime: null, keys: { p256dh: key, auth: 'MDEyMzQ1Njc4OWFiY2RlZg' } }),
      unsubscribe: async () => ((sub = null), true),
    })
    PushManager.prototype.subscribe = async (opts) => (sub = make(opts))
    PushManager.prototype.getSubscription = async () => sub
  }, raw)
  if (pushResult !== 'on') {
    await page.getByRole('button', { name: 'Включить пуш-уведомления' }).click()
    await until(async () => (await page.getByText('Включены', { exact: true }).count()) > 0, 'пуши включены')
  }
  await until(async () => (await stats()).push === 1, 'подписка на сервере')
  check(true, 'пуши включены: сервер принял подписку')
  if (shots) await page.screenshot({ path: join(shots, 'notify-push.png') })
  await page.keyboard.press('Escape')
  check((await page.getByText('Пуш-уведомления: включены').count()) === 1, 'в панели видно, что пуши включены')
  await until(async () => (await stats()).alerts === 1, 'оповещение на сервере при включённых пушах')
  check(true, 'с пушами оповещения отслеживаются без Telegram')
  await page.getByText('Пуш-уведомления: включены').click()
  await page.getByRole('button', { name: 'Выключить' }).click()
  await until(async () => (await stats()).devices === 0, 'выключение пушей')
  check(true, 'выключили пуши — устройство удалено с сервера')

  await browser.close()
} catch (e) {
  failed++
  console.log('✗', e.message)
} finally {
  if (failed) console.log(serverLog.split('\n').filter((l) => !/список монет|связь потеряна|^\s|^[{}]/.test(l)).slice(-20).join('\n'))
  for (const p of procs) p.kill()
  tg.close()
  rmSync(work, { recursive: true, force: true })
}
console.log(failed ? `\nне прошло проверок: ${failed}` : '\nвсе проверки пройдены')
process.exit(failed ? 1 : 0)
