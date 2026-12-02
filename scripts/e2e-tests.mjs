// Сквозная проверка журнала тестов и симулятора на настоящих свечах (через официальный адрес
// рыночных данных Binance, как scripts/e2e-chart.mjs):
//   npm run build && node scripts/e2e-tests.mjs [--shots папка]
// - журнал (сборка dist): список из 27 строк вставляется в раздел «Тесты» — 24 записи, три повтора,
//   результаты считаются по свечам; журналы тестов показывает переключатель «Тесты · R»;
// - терминал: вкладка «Журнал» показывает записи дня, строка открывает монету в этот день,
//   запись рисуется на графике позицией;
// - симулятор: все окна идут по времени вместе и не заглядывают вперёд, шаг по свечам,
//   оповещение останавливает проигрывание и подсвечивает строку.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) {
  const r = spawnSync(process.execPath, ['--no-warnings', ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, NODE_USE_ENV_PROXY: '1' } })
  process.exit(r.status ?? 1)
}

const { chromium } = createRequire(import.meta.url)('playwright')
const { routeMarket, fakeStreams } = await import('./tutorial/market.mjs')
const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const dist = join(root, 'dist')
if (!existsSync(join(dist, 'journal/index.html'))) throw new Error('нет сборки: сначала npm run build')
const shotsAt = process.argv.indexOf('--shots')
const shots = shotsAt > 0 ? process.argv[shotsAt + 1] : ''
if (shots) mkdirSync(shots, { recursive: true })
const SAMPLE = readFileSync(join(root, 'tests/fixtures/tests-sample.txt'), 'utf8')

let failed = 0
const check = (ok, what, extra = '') => {
  console.log(`${ok ? '✓' : '✗'} ${what}${ok || !extra ? '' : ' — ' + extra}`)
  if (!ok) failed++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const freePort = () =>
  new Promise((r) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => r(p))
    })
  })
/** Ждёт, пока условие на странице не станет истинным (условие может быть асинхронным) */
async function until(page, fn, timeout = 30000) {
  const end = Date.now() + timeout
  while (Date.now() < end) {
    if (await page.evaluate(fn).catch(() => false)) return true
    await sleep(250)
  }
  throw new Error('не дождался: ' + String(fn).slice(0, 120))
}
const iso = (t) => (t ? new Date(t * 1000).toISOString().slice(0, 16) : '')
const shot = async (page, name) => shots && page.screenshot({ path: join(shots, name + '.png') })

// ---------- журнал: собранный сайт ----------
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' }
const server = createServer((req, res) => {
  let file = join(dist, normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)))
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html')
  if (!file.startsWith(dist) || !existsSync(file)) return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file))
})
const distPort = await freePort()
await new Promise((r) => server.listen(distPort, '127.0.0.1', r))

const vitePort = await freePort()
const vite = spawn('npx', ['vite', '--port', String(vitePort), '--strictPort', '--host', 'localhost'], { cwd: root, stdio: 'ignore' })
const site = `http://localhost:${vitePort}/`
let browser
try {
  browser = await chromium.launch()
  const open = async (seed) => {
    const ctx = await browser.newContext({ viewport: { width: 1500, height: 900 }, timezoneId: 'UTC' })
    await routeMarket(ctx)
    await ctx.addInitScript(fakeStreams)
    await ctx.addInitScript((seed) => {
      localStorage.setItem('tvx:onboarded', '1')
      localStorage.setItem('tvx:lang', 'ru')
      localStorage.setItem('tvx:tips', JSON.stringify({ enabled: false }))
      for (const [k, v] of Object.entries(seed ?? {})) if (localStorage.getItem(k) === null) localStorage.setItem(k, v)
    }, seed)
    const page = await ctx.newPage()
    page.on('pageerror', (e) => {
      console.log('pageerror:', e.message)
      failed++
    })
    return page
  }

  const jp = await open()
  await jp.goto(`http://127.0.0.1:${distPort}/journal/`)
  await jp.locator('nav button, .tabs button, button', { hasText: /^\s*Тесты/ }).first().click()
  await jp.getByRole('button', { name: 'Вставить список' }).first().click()
  await jp.locator('textarea').fill(SAMPLE)
  await sleep(300)
  await shot(jp, '1-journal-paste')
  await jp.getByRole('button', { name: /^Добавить/ }).click()
  await sleep(800)
  const stored = () => jp.evaluate(() => JSON.parse(localStorage.getItem('tvx:tests') ?? '{}'))
  let st = await stored()
  check(st.entries?.length === 24 && st.books?.length === 1, 'журнал: из 27 строк — 24 записи в журнале тестов по умолчанию (три повтора пропущены)', `${st.entries?.length}`)
  const byDay = (d) => st.entries.filter((e) => e.day === d).length
  check(byDay('2026-11-29') === 7 && byDay('2026-11-28') === 5 && byDay('2026-11-27') === 12, 'журнал: записи разложены по дням 29, 28 и 27 ноября')
  // результаты считаются по свечам
  for (let i = 0; i < 90; i++) {
    st = await stored()
    if (st.entries.every((e) => e.res && (e.res.at || e.res.st === 'nodata'))) break
    await sleep(1000)
  }
  const by = {}
  for (const e of st.entries) by[e.res?.st ?? 'нет'] = (by[e.res?.st ?? 'нет'] ?? 0) + 1
  console.log('  исходы:', JSON.stringify(by))
  const filled = st.entries.filter((e) => e.res?.fill)
  check(filled.length >= 10, 'журнал: исходы посчитаны по свечам', JSON.stringify(by))
  check(filled.every((e) => e.res.peak >= 0 && (e.res.st !== 'tp' || e.res.peak >= 2.99)), 'журнал: у вошедших сделок есть наибольший ход; у взявших тейк он не меньше цели')
  await sleep(500)
  await shot(jp, '2-journal-tests')
  // повторная вставка ничего не добавляет
  await jp.getByRole('button', { name: 'Вставить список' }).first().click()
  await jp.locator('textarea').fill(SAMPLE)
  await sleep(300)
  const addBtn = jp.getByRole('button', { name: /^Добавить/ })
  if (await addBtn.isEnabled()) await addBtn.click()
  else await jp.keyboard.press('Escape')
  check((await stored()).entries.length === 24, 'журнал: повторная вставка того же списка ничего не добавляет')
  await jp.keyboard.press('Escape')
  // второй журнал тестов; тесты не подмешиваются в сводку сами — их показывает режим «Тесты · R»
  await jp.getByRole('main').getByRole('button', { name: 'Журнал', exact: true }).click()
  await sleep(400)
  await shot(jp, '3a-journal-rules')
  await jp.getByRole('button', { name: 'Сохранить' }).click().catch(() => jp.keyboard.press('Escape'))
  await sleep(600)
  check((await stored()).books.length === 2, 'журнал: можно завести второй журнал тестов')
  await jp.locator('nav button.tab', { hasText: 'Сводка' }).click()
  check((await jp.locator('.achip.test').count()) === 0, 'журнал: в режиме «Биржа» журналов тестов в сводке нет')
  await jp.locator('.mode button').last().click()
  await sleep(600)
  await shot(jp, '3-journal-mode')
  check((await jp.locator('.achip.test').count()) === 2, 'журнал: в режиме «Тесты · R» журналы тестов выбираются плашками', String(await jp.locator('.achip.test').count()))
  await jp.locator('[data-test="sources"]').click()
  await sleep(300)
  check((await jp.locator('.src-pop .achip.test').count()) === 2, 'журнал: «С чем работаем» в шапке выбирает журналы тестов')
  await jp.keyboard.press('Escape')
  await jp.locator('nav button.tab', { hasText: 'Сделки' }).click()
  await jp.waitForSelector('table tbody tr', { timeout: 15000 }).catch(() => {})
  const rowsN = await jp.locator('table tbody tr').count()
  check(rowsN > 0, 'журнал: записи журнала тестов — сделки в списке, результат в R', String(rowsN))
  await jp.locator('.mode button').first().click()
  st = await stored()
  st.books.length = 1
  await jp.context().close()

  // ---------- терминал ----------
  for (let i = 0; i < 100; i++) {
    if (await fetch(site).then((r) => r.ok).catch(() => false)) break
    await sleep(200)
  }
  const page = await open({ 'tvx:tests': JSON.stringify(st) })
  await page.goto(site)
  await until(page, async () => (await import('/src/chart/registry.ts')).chartAt(0)?.bars.length > 0)
  const app = (fn, arg) => page.evaluate(fn, arg)
  await app(async () => {
    const { app, setLayout, LAYOUT_PRESETS } = await import('/src/stores/app.ts')
    setLayout(LAYOUT_PRESETS.find((l) => l.groups.reduce((a, b) => a + b, 0) === 2))
    app.panes[0].tf = '5m'
    app.panes[1].tf = '1h'
  })
  await sleep(1500)
  await page.keyboard.press('Alt+KeyX')
  await page.waitForSelector('.jp')
  await app(async () => (await import('/src/stores/journalDay.ts')).setDay('2026-11-29'))
  await sleep(400)
  check((await page.locator('.jp-row').count()) === 7, 'терминал: во вкладке «Журнал» семь записей за 29 ноября', String(await page.locator('.jp-row').count()))
  await page.locator('.jp-row[data-sym="SSVUSDT"]').click()
  await sleep(3500)
  const DAY = Date.UTC(2026, 10, 29) / 1000
  const panes = () =>
    app(async () => {
      const { chartAt } = await import('/src/chart/registry.ts')
      const { app } = await import('/src/stores/app.ts')
      return [0, 1].map((i) => {
        const c = chartAt(i)
        const r = c.chart.timeScale().getVisibleRange()
        return { sym: app.panes[i].symbol.symbol, tf: app.panes[i].tf, from: r?.from - c.tz, to: r?.to - c.tz, last: c.bars.at(-1)?.time, n: c.bars.length, ghosts: c.draw.ghosts?.length ?? -1 }
      })
    })
  let ps = await panes()
  check(ps.every((p) => p.sym === 'SSVUSDT'), 'терминал: строка открывает монету во всех окнах', JSON.stringify(ps.map((p) => p.sym)))
  check(ps.every((p) => p.from <= DAY + 86400 && p.to >= DAY), 'терминал: графики открыты на дне записи', JSON.stringify(ps.map((p) => [p.tf, iso(p.from), iso(p.to)])))
  check(ps.every((p) => p.ghosts === 1), 'терминал: запись нарисована на графике позицией', JSON.stringify(ps.map((p) => p.ghosts)))
  await shot(page, '4-terminal-journal')
  await page.keyboard.press('ArrowDown')
  await sleep(1200)
  check((await panes())[0].sym === 'SUIUSDT', 'терминал: стрелка вниз открывает следующую запись дня', (await panes())[0].sym)
  await page.locator('.jp-row[data-sym="SSVUSDT"]').click()
  await sleep(1500)

  // ---------- симулятор ----------
  await page.getByRole('button', { name: 'Симулятор дня' }).click()
  const loaded = async () => {
    const { simLoad, m1 } = await import('/src/stores/sim.ts')
    const { chartAt } = await import('/src/chart/registry.ts')
    return !simLoad.busy && Object.keys(m1).length > 0 && [0, 1].every((i) => chartAt(i)?.bars.length > 0 && !chartAt(i).ui.loading)
  }
  await until(page, loaded, 60000)
  await sleep(500)
  const clock = () => page.locator('[data-test="sim-clock"]').innerText()
  check((await clock()) === '00:00', 'симулятор: день начинается с 00:00', await clock())
  ps = await panes()
  check(ps.every((p) => p.last < DAY && p.last >= DAY - 3600), 'симулятор: в начале дня на графиках нет свечей этого дня', JSON.stringify(ps.map((p) => [p.tf, iso(p.last)])))
  await page.keyboard.press('Alt+KeyN')
  await page.keyboard.press('Alt+KeyN')
  await sleep(500)
  check((await clock()) === '00:10', 'симулятор: Alt+N — шаг на свечу интервала активного окна (M5)', await clock())
  ps = await panes()
  check(ps[0].last === DAY + 300 && ps[1].last === DAY, 'симулятор: оба окна показывают один и тот же момент', JSON.stringify(ps.map((p) => [p.tf, iso(p.last)])))
  // оповещение симуляции: уровень, до которого цена дойдёт в течение дня
  const target = await app(async (DAY) => {
    const { m1, simNow } = await import('/src/stores/sim.ts')
    const { addAlert, alerts } = await import('/src/stores/alerts.ts')
    const { app } = await import('/src/stores/app.ts')
    const ref = app.panes[0].symbol
    const bars = m1[Object.keys(m1).find((k) => k.includes('SSVUSDT'))]
    const now = bars.filter((b) => b.time < simNow.value).at(-1).close
    const later = bars.filter((b) => b.time >= DAY + 3600 && b.time < DAY + 86400)
    const hi = Math.max(...later.map((b) => b.high))
    const lo = Math.min(...later.map((b) => b.low))
    const price = hi - now > now - lo ? now + (hi - now) * 0.8 : now - (now - lo) * 0.8
    const real = alerts.length
    addAlert(ref, price, now)
    return { price, now, kept: alerts.length === real }
  }, DAY)
  check(target.kept, 'симулятор: оповещение в симуляции — учебное, в настоящие не попадает')
  await app(async () => {
    const { sim } = await import('/src/stores/sim.ts')
    Object.assign(sim, { mode: 'day', dayMin: 15 })
  })
  await page.keyboard.press('Alt+KeyX')
  await sleep(400)
  check(await app(async () => (await import('/src/stores/sim.ts')).sim.playing), 'симулятор: Alt+X запускает проигрывание')
  // день за 15 минут — 96 секунд дня в секунду; для проверки ускоряем перемоткой рядом с уровнем
  const hitAt = await app(async (price) => {
    const { m1, seek, simAlerts } = await import('/src/stores/sim.ts')
    const { crossTime } = await import('/src/lib/replay.ts')
    const { simNow, sim } = await import('/src/stores/sim.ts')
    const a = simAlerts[0]
    const bars = m1[Object.keys(m1).find((k) => k.includes('SSVUSDT'))]
    const hit = crossTime(bars, simNow.value, sim.end, a.price, a.dir)
    return hit?.t ?? 0
  }, target.price)
  check(hitAt > 0, 'симулятор: цена в этот день доходит до уровня оповещения', iso(hitAt))
  // ждём срабатывания: проигрывание идёт само (не дольше 60 секунд — иначе подматываем ближе)
  await app(async (hitAt) => {
    const { seek, play, simNow } = await import('/src/stores/sim.ts')
    if (hitAt - simNow.value > 1800) {
      seek(hitAt - 900)
      play()
    }
  }, hitAt)
  await page.waitForSelector('[data-test="sim-fired"]', { timeout: 60000 })
  const fired = await app(async () => {
    const { sim, simNow } = await import('/src/stores/sim.ts')
    return { playing: sim.playing, now: simNow.value, sym: sim.fired?.ref.symbol }
  })
  check(!fired.playing && Math.abs(fired.now - hitAt) <= 60, 'симулятор: оповещение остановило проигрывание в момент касания уровня', `${iso(fired.now)} / ${iso(hitAt)}`)
  check((await page.locator('.jp-row.fired[data-sym="SSVUSDT"]').count()) === 1, 'симулятор: строка монеты подсвечена')
  ps = await panes()
  check(ps.every((p) => p.last <= fired.now), 'симулятор: графики не заглядывают дальше момента остановки', JSON.stringify(ps.map((p) => [p.tf, iso(p.last)])))
  check(ps.every((p) => p.to >= p.last), 'симулятор: текущая свеча видна на графиках', JSON.stringify(ps.map((p) => [p.tf, iso(p.to), iso(p.last)])))
  await shot(page, '5-terminal-sim-fired')
  await app(async () => {
    const { app } = await import('/src/stores/app.ts')
    for (const p of app.panes) p.symbol = { exchange: 'binance', market: 'futures', symbol: 'XRPUSDT' }
  })
  await sleep(500)
  await until(page, loaded, 60000)
  ps = await panes()
  check(ps.every((p) => p.sym === 'XRPUSDT' && p.last <= fired.now && p.last > fired.now - 7200), 'симулятор: другая монета открывается на том же моменте симуляции', JSON.stringify(ps.map((p) => [p.sym, iso(p.last)])))
  await page.getByRole('button', { name: 'Открыть график' }).click()
  await sleep(500)
  await until(page, loaded, 60000)
  check((await panes()).every((p) => p.sym === 'SSVUSDT'), 'симулятор: «Открыть график» показывает монету оповещения')
  await page.locator('[data-test="sim-stop"]').click()
  await sleep(3000)
  ps = await panes()
  check(ps.every((p) => p.last > DAY + 86400), 'симулятор: после выхода графики возвращаются к настоящим свечам', JSON.stringify(ps.map((p) => iso(p.last))))

  // ---------- вставка списка и позиция с графика ----------
  await app(async () => {
    const { tests } = await import('/src/stores/tests.ts')
    tests.entries.splice(0)
  })
  await page.evaluate((text) => {
    const dt = new DataTransfer()
    dt.setData('text/plain', text)
    document.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true }))
  }, SAMPLE)
  await sleep(600)
  const after = await app(async () => {
    const { tests } = await import('/src/stores/tests.ts')
    const { jd } = await import('/src/stores/journalDay.ts')
    return { n: tests.entries.length, day: jd.day }
  })
  check(after.n === 24 && after.day === '2026-11-29', 'терминал: Ctrl+V при открытом журнале добавляет список в журнал тестов', JSON.stringify(after))
  const twoBooks = await app(async () => {
    const { createBook, tests, copyEntry, siblingsOf } = await import('/src/stores/tests.ts')
    const b = createBook('Стоп 2%')
    b.stopPct = 2
    const e = tests.entries.find((x) => x.sym === 'SSVUSDT' && x.day === '2026-11-29')
    copyEntry(e.id, [b.id], false)
    return { books: tests.books.length, twins: siblingsOf(e).length, n: tests.entries.length }
  })
  check(twoBooks.books === 2 && twoBooks.twins === 1 && twoBooks.n === 25, 'терминал: одна ситуация ведётся в двух журналах тестов', JSON.stringify(twoBooks))
  await sleep(800)
  await shot(page, '6-terminal-two-books')
} catch (e) {
  console.log('✗ проверка прервана:', e.message)
  failed++
} finally {
  await browser?.close()
  vite.kill()
  server.close()
}
console.log(failed ? `\nне прошло проверок: ${failed}` : '\nвсё в порядке')
process.exit(failed ? 1 : 0)
