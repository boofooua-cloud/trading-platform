// Снимки журнала для README: доска и её режим настройки, тёмная тема, на двух языках (демо-данные).
// Запуск: npm run build && node scripts/journal-shots.mjs  (нужен Playwright с Chromium)
import { createServer } from 'node:http'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const { chromium } = createRequire(import.meta.url)('playwright')
const root = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const dist = join(root, 'dist')
if (!existsSync(join(dist, 'journal/index.html'))) throw new Error('нет сборки журнала: сначала npm run build')

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' }
const server = createServer((req, res) => {
  let file = join(dist, normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)))
  if (existsSync(file) && statSync(file).isDirectory()) file = join(file, 'index.html')
  if (!file.startsWith(dist) || !existsSync(file)) return res.writeHead(404).end()
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file))
})
await new Promise((r) => server.listen(8091, '127.0.0.1', r))

const browser = await chromium.launch()
for (const [lang, out, demo, period, customize, done] of [
  ['en', 'docs/screenshots/journal.png', 'Try it with demo data', '90 days', 'Customize', 'Done'],
  ['ru', 'docs/screenshots/ru/journal.png', 'Посмотреть на демо-данных', '90 дней', 'Настроить', 'Готово'],
]) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 1010 }, deviceScaleFactor: 2, colorScheme: 'dark', locale: lang === 'ru' ? 'ru-RU' : 'en-US', timezoneId: 'UTC' })
  await ctx.addInitScript((l) => localStorage.setItem('tvx:lang', l), lang)
  const page = await ctx.newPage()
  await page.goto('http://127.0.0.1:8091/journal/')
  await page.click(`text=${demo}`)
  await page.waitForSelector('.bd-grid .wc')
  await page.click('.bd-bar .pp-btn')
  await page.click(`.pop-panel .menu-item:has-text("${period}")`)
  await page.addStyleTag({ content: '.demo-bar{display:none!important}' })
  await page.waitForTimeout(500)
  await page.screenshot({ path: join(root, out) })
  // второй снимок — доска в режиме настройки
  await page.click(`.bd-bar >> text=${customize}`)
  await page.waitForTimeout(300)
  await page.screenshot({ path: join(root, out.replace('journal.png', 'journal-edit.png')), clip: { x: 0, y: 0, width: 1280, height: 640 } })
  await page.click(`.bd-bar >> text=${done}`)
  await ctx.close()
  console.log('снимки:', out)
}
await browser.close()
server.close()
