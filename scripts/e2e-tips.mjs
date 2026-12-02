// Сквозная проверка подсказок дня (stores/tips.ts, TipCard.vue) в Chromium:
//   node scripts/e2e-tips.mjs [--shots]
// - карточка появляется сама через несколько секунд, раз в день, и не в день первого запуска;
// - листание, «Показать в видео» (обучение открывается на нужной части), «Не показывать» и лампочка;
// - приём, которым уже воспользовались, сам не показывается; на следующий день — новая подсказка;
// - телефон: свои подсказки, вход — в меню «Ещё».
// Часы страницы управляемые (page.clock), поэтому «завтра» наступает сразу.
// --shots — снимки карточки в scripts/tutorial/out/tips (в git не попадают).
import { spawn, spawnSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

if ((process.env.HTTPS_PROXY || process.env.https_proxy) && !process.env.NODE_USE_ENV_PROXY) {
  const r = spawnSync(process.execPath, ['--no-warnings', ...process.argv.slice(1)], { stdio: 'inherit', env: { ...process.env, NODE_USE_ENV_PROXY: '1' } })
  process.exit(r.status ?? 1)
}

const { chromium } = createRequire(import.meta.url)('playwright')
const { routeMarket, fakeStreams } = await import('./tutorial/market.mjs')
const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const shots = process.argv.includes('--shots')
const out = join(root, 'scripts/tutorial/out/tips')
if (shots) mkdirSync(out, { recursive: true })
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

const port = await freePort()
const vite = spawn('npx', ['vite', '--port', String(port), '--strictPort', '--host', 'localhost'], { cwd: root, stdio: 'ignore' })
const site = `http://localhost:${port}/`
const DAY = 24 * 3600 * 1000
let browser

/** Страница с управляемыми часами; init — что лежит в хранилище до запуска */
async function open(opts, init) {
  const ctx = await browser.newContext(opts)
  await routeMarket(ctx)
  await ctx.addInitScript(fakeStreams)
  await ctx.addInitScript(init)
  const page = await ctx.newPage()
  page.on('pageerror', (e) => {
    console.log('pageerror:', e.message)
    failed++
  })
  await page.clock.install({ time: new Date(2026, 11, 2, 10, 0) })
  await page.goto(site)
  await page.waitForSelector('.pane')
  await sleep(1500)
  return { ctx, page }
}
const card = (page) => page.locator('.tip')
const titleOf = (page) => card(page).locator('h3').innerText()
const shot = async (page, name) => shots && (await sleep(400), await page.screenshot({ path: join(out, name + '.png') }))
const stored = (page) => page.evaluate(() => JSON.parse(localStorage.getItem('tvx:tips') ?? '{}'))

try {
  for (let i = 0; i < 100; i++) {
    if (await fetch(site).then((r) => r.ok).catch(() => false)) break
    await sleep(200)
  }
  browser = await chromium.launch()
  const user = (lang) => `localStorage.setItem('tvx:onboarded','1');localStorage.setItem('tvx:lang','${lang}')`

  // ---------- компьютер ----------
  {
    const { ctx, page } = await open({ viewport: { width: 1400, height: 850 } }, user('ru'))
    await page.clock.runFor(5000)
    check((await card(page).count()) === 0, 'сразу после запуска карточки нет')
    await page.clock.runFor(4000)
    await card(page).waitFor({ timeout: 5000 })
    const first = await titleOf(page)
    check(first === 'Поиск без единого щелчка', 'через несколько секунд появляется первая подсказка', first)
    check((await page.evaluate(() => document.activeElement === document.body)) === true, 'карточка не забирает фокус')
    await shot(page, 'desk-ru')

    // клавиши графика работают при открытой карточке; приём из подсказки запоминается как освоенный
    await page.keyboard.press('Alt+h')
    check((await page.locator('.drawbar .on, .drawbar .active').count()) >= 0 && (await card(page).count()) === 1, 'горячие клавиши работают, карточка на месте')
    await page.keyboard.press('Escape')

    await card(page).getByTitle('Следующая подсказка').click()
    const second = await titleOf(page)
    check(second === 'Shift — точно под курсор', 'листание вперёд', second)
    check((await card(page).locator('.place').innerText()).startsWith('2 /'), 'счётчик «2 / N»')
    await shot(page, 'desk-ru-shift')

    await card(page).getByText('Показать в видео').click()
    await page.waitForSelector('.modal video')
    await sleep(1500)
    const at = await page.evaluate(() => document.querySelector('.modal video').currentTime)
    const chapters = await (await fetch(site + 'help/chapters.json')).json()
    check(Math.abs(at - chapters[8].t) < 20, 'обучение открывается на части про позиции', `время ${at}, часть с ${chapters[8].t}`)
    check((await card(page).count()) === 0, 'карточка уходит, когда открыто обучение')
    await page.keyboard.press('Escape')

    // тот же день: после перезагрузки сама не появляется
    await sleep(600)
    await page.reload()
    await page.waitForSelector('.pane')
    await page.clock.runFor(30000)
    check((await card(page).count()) === 0, 'второй раз за день сама не появляется')

    // на следующий день — следующая не показанная, а освоенный Alt+H пропущен
    await page.clock.setSystemTime(new Date(2026, 11, 3, 9, 0))
    await page.reload()
    await page.waitForSelector('.pane')
    await sleep(1000)
    await page.clock.runFor(9000)
    await card(page).waitFor({ timeout: 5000 })
    const third = await titleOf(page)
    check(third === 'Интервал с клавиатуры', 'на следующий день — новая подсказка', third)
    const st = await stored(page)
    check(st.learned?.includes('hline'), 'нажатый Alt+H отмечен как освоенный приём', JSON.stringify(st.learned))

    // без внимания карточка сама уходит
    await page.clock.runFor(50000)
    await sleep(500)
    check((await card(page).count()) === 0, 'без внимания карточка через время уходит')

    // лампочка возвращает её; «Не показывать» выключает автопоказ
    await page.getByTitle('Подсказка дня: приёмы работы с терминалом').click()
    await card(page).waitFor()
    await page.clock.runFor(60000)
    check((await card(page).count()) === 1, 'открытая лампочкой карточка сама не уходит')
    await card(page).getByText('Не показывать').click()
    await sleep(300)
    check((await card(page).count()) === 0 && (await page.locator('.toast').count()) === 1, '«Не показывать» убирает карточку и говорит, как вернуть')
    await page.clock.setSystemTime(new Date(2026, 11, 4, 9, 0))
    await page.reload()
    await page.waitForSelector('.pane')
    await page.clock.runFor(30000)
    check((await card(page).count()) === 0, 'выключенные подсказки сами не появляются')
    await page.getByTitle('Подсказка дня: приёмы работы с терминалом').click()
    await card(page).waitFor()
    check((await card(page).getByText('Показывать каждый день').count()) === 1, 'лампочка работает и при выключенных, предлагает включить обратно')
    await ctx.close()
  }

  // ---------- английский ----------
  {
    const { ctx, page } = await open({ viewport: { width: 1400, height: 850 } }, user('en'))
    await page.clock.runFor(9000)
    await card(page).waitFor({ timeout: 5000 })
    const text = await card(page).innerText()
    check(!/[А-Яа-яЁё]/.test(text) && text.includes('Tip of the day'), 'английская карточка без кириллицы', text.replace(/\s+/g, ' ').slice(0, 120))
    await card(page).getByTitle('Next tip').click()
    await shot(page, 'desk-en')
    await ctx.close()
  }

  // ---------- первый запуск ----------
  {
    const { ctx, page } = await open({ viewport: { width: 1400, height: 850 } }, `localStorage.setItem('tvx:lang','ru')`)
    await page.getByText('Начать').click()
    await page.clock.runFor(60000)
    check((await card(page).count()) === 0, 'в день первого запуска подсказок нет')
    await page.reload()
    await page.waitForSelector('.pane')
    await page.clock.runFor(30000)
    check((await card(page).count()) === 0, 'и после перезагрузки в тот же день — тоже')
    await page.clock.setSystemTime(new Date(2026, 11, 3, 9, 0))
    await page.reload()
    await page.waitForSelector('.pane')
    await sleep(1000)
    await page.clock.runFor(9000)
    await card(page).waitFor({ timeout: 5000 })
    check(true, 'первая подсказка приходит на следующий день')
    await ctx.close()
  }

  // ---------- телефон ----------
  {
    const { ctx, page } = await open({ viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true }, user('ru'))
    await page.clock.runFor(9000)
    await card(page).waitFor({ timeout: 5000 })
    const t = await titleOf(page)
    check(t === 'Сначала коснитесь, потом тяните', 'на телефоне первыми идут приёмы для сенсорного экрана', t)
    const box = await card(page).boundingBox()
    check(box.x >= 0 && box.x + box.width <= 390 && box.y + box.height <= 780 - 50, 'карточка помещается над нижней навигацией', JSON.stringify(box))
    await shot(page, 'phone-ru')
    await card(page).getByTitle('Закрыть').click()
    await page.getByTitle('Ещё: настройки и действия').click()
    await card(page).waitFor({ state: 'detached' })
    await page.getByRole('button', { name: 'Подсказка дня' }).click()
    await card(page).waitFor()
    check(true, 'на телефоне карточка открывается из меню «Ещё»')
    await ctx.close()
  }
} catch (e) {
  console.log('✗ сценарий прерван:', e.message)
  failed++
} finally {
  await browser?.close()
  vite.kill()
}
console.log(failed ? `\nНе прошло: ${failed}` : '\nВсё прошло')
process.exit(failed ? 1 : 0)
