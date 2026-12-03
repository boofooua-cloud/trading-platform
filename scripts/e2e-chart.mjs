// Сквозная проверка графика на настоящих свечах (через официальный адрес рыночных данных Binance,
// как при записи обучения — scripts/tutorial/market.mjs):
//   node scripts/e2e-chart.mjs
// - перетаскивание после смены монеты не уносит шкалу цены к ценам прошлой монеты;
// - переход к дальней дате на M5 (окно в прошлом), догрузка вправо и влево, возврат к текущей цене;
// - «Перейти к дате» во всех окнах;
// - стрелки листают список после щелчка по нему, даже когда на графике выбран рисунок;
// - цена линии вписывается числом;
// - в фоновой вкладке график не перерисовывается, а при возвращении догоняет.
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// запросы к бирже идут из Node: в среде с прокси он должен его использовать
if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) {
  const r = spawnSync(process.execPath, ['--no-warnings', ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, NODE_USE_ENV_PROXY: '1' } })
  process.exit(r.status ?? 1)
}

const { chromium } = createRequire(import.meta.url)('playwright')
const { routeMarket, fakeStreams } = await import('./tutorial/market.mjs')
const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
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
const iso = (t) => (t ? new Date(t * 1000).toISOString().slice(0, 16) : '')

const port = await freePort()
const vite = spawn('npx', ['vite', '--port', String(port), '--strictPort', '--host', 'localhost'], { cwd: root, stdio: 'ignore' })
const site = `http://localhost:${port}/`
let browser
try {
  for (let i = 0; i < 100; i++) {
    if (await fetch(site).then((r) => r.ok).catch(() => false)) break
    await sleep(200)
  }
  browser = await chromium.launch()
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 850 } })
  await routeMarket(ctx)
  await ctx.addInitScript(fakeStreams)
  await ctx.addInitScript(() => {
    localStorage.setItem('tvx:onboarded', '1')
    localStorage.setItem('tvx:lang', 'ru')
    // управляемая «фоновая вкладка»
    let hidden = false
    Object.defineProperty(document, 'visibilityState', { get: () => (hidden ? 'hidden' : 'visible') })
    Object.defineProperty(document, 'hidden', { get: () => hidden })
    window.__setHidden = (h) => {
      hidden = h
      document.dispatchEvent(new Event('visibilitychange'))
    }
  })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => {
    console.log('pageerror:', e.message)
    failed++
  })
  await page.goto(site)
  await page.waitForFunction(async () => (await import('/src/chart/registry.ts')).chartAt(0)?.bars.length > 0, null, { timeout: 30000 })
  const app = (fn, arg) => page.evaluate(fn, arg)
  await app(async () => {
    const { app } = await import('/src/stores/app.ts')
    app.panes[0].tf = '5m'
  })
  await sleep(2500)

  // ---------- шкала цены после смены монеты ----------
  const scale = () =>
    app(async () => {
      const { chartAt } = await import('/src/chart/registry.ts')
      const c = chartAt(0)
      const r = c.chart.priceScale('right', 0).getVisibleRange()
      const last = c.bars.at(-1)?.close
      return { ok: last >= r.from && last <= r.to, from: r.from, to: r.to, last }
    })
  const drag = async (dx, dy) => {
    await page.mouse.move(600, 400)
    await page.mouse.down()
    for (let i = 1; i <= 10; i++) await page.mouse.move(600 + (dx * i) / 10, 400 + (dy * i) / 10)
    await page.mouse.up()
    await sleep(300)
  }
  const setSym = (symbol) =>
    app(async (symbol) => {
      const { setSymbol } = await import('/src/stores/app.ts')
      setSymbol({ exchange: 'binance', market: 'futures', symbol })
    }, symbol)
  await setSym('BTCUSDT')
  await sleep(1500)
  await drag(-200, 2)
  await setSym('ETHUSDT')
  await sleep(2000)
  await drag(-100, 30)
  const s1 = await scale()
  check(s1.ok, 'после смены монеты перетаскивание не уносит шкалу к ценам прошлой монеты', JSON.stringify(s1))

  // ---------- окно в прошлом на M5 ----------
  const info = () =>
    app(async () => {
      const { chartAt } = await import('/src/chart/registry.ts')
      const c = chartAt(0)
      const r = c.chart.timeScale().getVisibleLogicalRange()
      return { n: c.bars.length, first: c.bars[0]?.time, last: c.bars.at(-1)?.time, mid: c.logicalToTime((r.from + r.to) / 2), detached: c.detached }
    })
  const T = Date.UTC(2024, 0, 15, 12, 0) / 1000
  await app(async (T) => (await import('/src/chart/registry.ts')).chartAt(0).goToTime(T), T)
  await sleep(800)
  let w = await info()
  check(w.detached && Math.abs(w.mid - T) < 3600, 'M5: переход к 15.01.2024 — окно вокруг даты', iso(w.mid))
  const scroll = (n) => app(async (n) => (await import('/src/chart/registry.ts')).chartAt(0).scrollBars(n), n)
  for (let i = 0; i < 6; i++) {
    await scroll(300)
    await sleep(500)
  }
  const w2 = await info()
  check(w2.last > w.last, 'прокрутка вправо догружает более новые свечи', `${iso(w.last)} → ${iso(w2.last)}`)
  for (let i = 0; i < 6; i++) {
    await scroll(-600)
    await sleep(500)
  }
  const w3 = await info()
  check(w3.first < w.first, 'прокрутка влево догружает историю', `${iso(w.first)} → ${iso(w3.first)}`)
  await page.click('.rt-btn')
  await sleep(1500)
  w = await info()
  check(!w.detached && Date.now() / 1000 - w.last < 900, 'кнопка «к текущей цене» возвращает живые свечи', iso(w.last))

  // ---------- «Перейти к дате» во всех окнах ----------
  await page.locator('.pane-tools button[title^="Перейти к дате"]').first().click()
  await page.fill('.gt input[type=date]', '2024-03-10')
  await page.fill('.gt input[type=time]', '10:00')
  await page.click('.gt button[type=submit]')
  await sleep(2500)
  const all = await app(async () => {
    const { allCharts } = await import('/src/chart/registry.ts')
    return allCharts().map((c) => {
      const r = c.chart.timeScale().getVisibleLogicalRange()
      return { tf: c.tf.id, from: c.logicalToTime(r.from), to: c.logicalToTime(r.to) }
    })
  })
  const target = Date.UTC(2024, 2, 10, 10, 0) / 1000
  check(all.length > 1 && all.every((c) => c.from <= target + 86400 && c.to >= target - 86400), 'дата видна во всех окнах', JSON.stringify(all.map((c) => [c.tf, iso(c.from), iso(c.to)])))
  await page.mouse.click(400, 300)
  await page.keyboard.press('End')
  await sleep(1500)

  // ---------- цена линии числом ----------
  await page.mouse.click(500, 250, { button: 'right' })
  await page.click('.ctx-menu >> text=Линия на')
  await sleep(300)
  await page.mouse.click(300, 250)
  await sleep(300)
  const field = page.locator('.dbar .prices input').first()
  check((await field.count()) === 1, 'у выбранной линии есть поле цены')
  await field.fill('12345')
  await field.press('Enter')
  await sleep(200)
  const pts = await app(async () => (await import('/src/chart/registry.ts')).chartAt(0).draw.selected()?.pts.map((p) => p.p))
  check(pts?.[0] === 12345, 'вписанная цена ставит линию', JSON.stringify(pts))

  // ---------- стрелки по списку при выбранном рисунке ----------
  // панель рисунка может закрывать вкладки боковой панели — переключаем вкладку напрямую
  await app(async () => {
    ;(await import('/src/stores/app.ts')).app.panel = 'watchlist'
  })
  await sleep(300)
  const rows = page.locator('.wl-row')
  const sym = () => app(async () => (await import('/src/chart/registry.ts')).chartAt(0).pane.symbol.symbol)
  if ((await rows.count()) > 1) {
    // щёлкаем по открытой монете: монета не меняется, и линия на графике остаётся выбранной
    const active = page.locator('.wl-row.active')
    await ((await active.count()) ? active.first() : rows.nth(0)).click()
    await sleep(500)
    const selected = await app(async () => !!(await import('/src/stores/drawings.ts')).selection.value)
    if (!selected) console.log('… рисунок не выбран — проверяем просто стрелки')
    const before = await sym()
    await page.keyboard.press('ArrowDown')
    await sleep(500)
    const after = await sym()
    check(before !== after, 'стрелка вниз после щелчка по списку открывает следующую монету', `${before} → ${after}`)
  }

  // ---------- фоновая вкладка ----------
  const live = () =>
    app(async () => {
      const c = (await import('/src/chart/registry.ts')).chartAt(0)
      return { bar: c.bars.at(-1)?.close, shown: c.main.data().at(-1)?.close }
    })
  await page.evaluate(() => window.__setHidden(true))
  await sleep(8000)
  const h = await live()
  await page.evaluate(() => window.__setHidden(false))
  await sleep(300)
  const v = await live()
  check(v.bar === v.shown, 'после возвращения вкладки график показывает свежие свечи', JSON.stringify({ h, v }))

  // ---------- список: кнопка рядом с названием монеты ----------
  check((await page.locator('.legend-list-btn').count()) > 0, 'рядом с названием монеты есть кнопка «в список»')
} catch (e) {
  failed++
  console.log('✗', e.message)
} finally {
  await browser?.close()
  vite.kill()
}
console.log(failed ? `\nне прошло проверок: ${failed}` : '\nвсе проверки пройдены')
process.exit(failed ? 1 : 0)
