// Проверка в Chromium (режим телефона): нижняя навигация tvx остаётся на экране, даже когда браузер
// оставил странице устаревшую высоту — так бывает на Android после возврата кнопкой «Назад»
// (например, из журнала сделок) или выхода из полноэкранного режима. См. src/lib/viewport.ts.
//
// Настоящий сбой браузера здесь не воспроизвести, поэтому он изображается: видимой области
// «сообщают» высоту на 60 пикселей меньше той, под которую свёрстана страница.
//
// Запуск: npm run build && node scripts/check-viewport.mjs
import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const { chromium, devices } = createRequire(import.meta.url)('playwright')
const dist = join(fileURLToPath(new URL('.', import.meta.url)), '..', 'dist')
if (!existsSync(join(dist, 'index.html'))) throw new Error('нет сборки: сначала npm run build')

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json' }
const server = createServer((req, res) => {
  let file = join(dist, normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)))
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html')
  if (!file.startsWith(dist) || !existsSync(file)) return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file))
})
await new Promise((r) => server.listen(8092, '127.0.0.1', r))

let failed = 0
const check = (name, ok, detail = '') => {
  if (!ok) failed++
  console.log(`${ok ? '  ok ' : 'FAIL '} ${name}${detail ? ' — ' + detail : ''}`)
}

const browser = await chromium.launch()
const ctx = await browser.newContext({ ...devices['Pixel 7'], locale: 'ru-RU' })
const page = await ctx.newPage()
await page.goto('http://127.0.0.1:8092/')
await page.click('text=Начать', { timeout: 8000 }).catch(() => {})
await page.waitForSelector('.bnav')
await page.waitForTimeout(1500)

const state = () =>
  page.evaluate(() => {
    const nav = document.querySelector('.bnav').getBoundingClientRect()
    return { navBottom: Math.round(nav.bottom), app: Math.round(document.querySelector('.app').getBoundingClientRect().height), inner: innerHeight, forced: document.documentElement.style.getPropertyValue('--app-h') }
  })

let s = await state()
check('обычное состояние: навигация на экране, высота не подменяется', s.navBottom <= s.inner && s.forced === '', JSON.stringify(s))

// браузер «забыл» пересчитать размеры: видно на 60 пикселей меньше, чем свёрстано
await page.evaluate(() => {
  window.__real = Object.getOwnPropertyDescriptor(VisualViewport.prototype, 'height')
  Object.defineProperty(window.visualViewport, 'height', { configurable: true, get: () => innerHeight - 60 })
  document.dispatchEvent(new Event('visibilitychange'))
})
await page.waitForTimeout(600)
s = await state()
check('страница выше видимой области — высота подгоняется, навигация снова на экране', s.navBottom <= s.inner - 60 && s.forced === s.inner - 60 + 'px', JSON.stringify(s))

// набирают текст: видимую область уменьшила клавиатура — приложение не сжимается
await page.evaluate(() => {
  document.documentElement.style.removeProperty('--app-h')
  const input = Object.assign(document.createElement('input'), { id: 'probe' })
  document.body.append(input)
  input.focus()
  window.dispatchEvent(new Event('resize'))
})
await page.waitForTimeout(400)
s = await state()
check('при наборе текста (клавиатура) высота не трогается', s.forced === '', JSON.stringify(s))

// размеры снова сходятся — подмена снимается
await page.evaluate(() => {
  document.getElementById('probe').remove()
  delete window.visualViewport.height
  document.documentElement.style.setProperty('--app-h', '500px')
  window.dispatchEvent(new Event('resize'))
})
await page.waitForTimeout(400)
s = await state()
check('размеры сошлись — высотой снова управляет страница', s.forced === '' && s.app === s.inner, JSON.stringify(s))

// возврат страницы из памяти браузера на телефоне — перезагрузка
await page.evaluate(() => {
  window.__mark = 1
  window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
})
await page.waitForFunction(() => !window.__mark, null, { timeout: 8000 }).catch(() => {})
check('страница, возвращённая из памяти, загружается заново', await page.evaluate(() => !window.__mark))
await page.waitForSelector('.bnav')
s = await state()
check('после перезагрузки навигация на экране', s.navBottom <= s.inner, JSON.stringify(s))

await browser.close()
server.close()
console.log(failed ? `\nне прошло проверок: ${failed}` : '\nвсе проверки пройдены')
process.exit(failed ? 1 : 0)
