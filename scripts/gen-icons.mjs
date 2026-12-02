// Собирает src/components/icons.ts: значки интерфейса берутся из набора Lucide (ISC),
// а торговые инструменты, которых там нет, нарисованы вручную в том же штриховом стиле.
// Запуск: node scripts/gen-icons.mjs
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')

/** имя в приложении → имя значка Lucide */
const LUCIDE = {
  search: 'search',
  bulb: 'lightbulb',
  plus: 'plus',
  x: 'x',
  check: 'check',
  star: 'star',
  bell: 'bell',
  bellRing: 'bell-ring',
  repeat: 'repeat',
  flask: 'flask-conical',
  external: 'external-link',
  trash: 'trash-2',
  eye: 'eye',
  eyeOff: 'eye-off',
  sliders: 'sliders-horizontal',
  sun: 'sun',
  moon: 'moon',
  monitor: 'monitor',
  maximize: 'maximize',
  minimize: 'minimize',
  expand: 'expand',
  shrink: 'shrink',
  cursor: 'mouse-pointer-2',
  rect: 'rectangle-horizontal',
  measure: 'ruler',
  brush: 'pencil-line',
  magnet: 'magnet',
  pencil: 'pencil',
  list: 'list',
  candles: 'chart-candlestick',
  line: 'chart-line',
  area: 'chart-area',
  chart: 'chart-candlestick',
  chevron: 'chevron-down',
  next: 'chevron-right',
  prev: 'chevron-left',
  sortUp: 'chevron-up',
  sortDown: 'chevron-down',
  skip: 'chevrons-right',
  fx: 'activity',
  panel: 'panel-right',
  share: 'share-2',
  camera: 'camera',
  gear: 'settings',
  note: 'sticky-note',
  checklist: 'list-checks',
  undo: 'undo-2',
  redo: 'redo-2',
  paste: 'clipboard-paste',
  more: 'ellipsis',
  stack: 'rows-3',
  up: 'arrow-up',
  down: 'arrow-down',
  link: 'link-2',
  template: 'layout-template',
  save: 'save',
  keyboard: 'keyboard',
  filter: 'list-filter',
  funnel: 'funnel',
  refresh: 'refresh-cw',
  copy: 'copy',
  pin: 'pin',
  text: 'type',
  qr: 'qr-code',
  dashboard: 'layout-dashboard',
  download: 'download',
  columns: 'columns-3',
  checkAll: 'check-check',
  grip: 'grip-vertical',
  cloud: 'cloud',
  cloudOff: 'cloud-off',
  phone: 'smartphone',
  listPlus: 'list-plus',
  external: 'external-link',
  target: 'crosshair',
  gauge: 'gauge',
  trendUp: 'trending-up',
  trendDown: 'trending-down',
  bookmark: 'bookmark',
  help: 'circle-help',
  close: 'x',
  trigger: 'bell-ring',
  wifi: 'wifi',
  wifiOff: 'wifi-off',
  info: 'info',
  clock: 'clock',
  layers: 'layers',
  play: 'circle-play',
  pause: 'circle-pause',
  stepForward: 'step-forward',
  rewind: 'rotate-ccw',
  flask: 'flask-conical',
  history: 'history',
  learn: 'graduation-cap',
  heart: 'heart',
  lock: 'lock',
  unlock: 'lock-open',
}

/** нарисованные вручную (24×24, штрих) */
const CUSTOM = {
  // календарь с точками дней: был добавлен в icons.ts руками и терялся при пересборке
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4"/><path d="M8 2v4"/><path d="M3 10h18"/><path d="M8 14h.01"/><path d="M12 14h.01"/><path d="M16 14h.01"/><path d="M8 18h.01"/><path d="M12 18h.01"/>',
  // знак GitHub — залитый, а не штриховой
  github:
    '<path fill="currentColor" stroke="none" d="M12 .5C5.65.5.5 5.65.5 12c0 5.08 3.29 9.39 7.86 10.91.58.1.79-.25.79-.56 0-.27-.01-1-.02-1.96-3.2.7-3.87-1.54-3.87-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.04-.71.08-.7.08-.7 1.15.08 1.76 1.18 1.76 1.18 1.03 1.76 2.69 1.25 3.35.96.1-.74.4-1.25.73-1.54-2.55-.29-5.24-1.28-5.24-5.68 0-1.25.45-2.28 1.18-3.08-.12-.29-.51-1.46.11-3.04 0 0 .97-.31 3.17 1.18a11 11 0 0 1 5.77 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.58.23 2.75.11 3.04.74.8 1.18 1.83 1.18 3.08 0 4.41-2.69 5.38-5.25 5.67.41.36.78 1.06.78 2.14 0 1.55-.01 2.8-.01 3.18 0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z"/>',
  'layout-1': '<rect x="4" y="5" width="16" height="14" rx="2"/>',
  'layout-2h': '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M12 5v14"/>',
  'layout-2v': '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M4 12h16"/>',
  'layout-4': '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M12 5v14M4 12h16"/>',
  trend: '<path d="M6.2 17.8L17.8 6.2"/><circle cx="5" cy="19" r="1.8"/><circle cx="19" cy="5" r="1.8"/>',
  ray: '<path d="M6.3 16.9L21 8"/><circle cx="5" cy="17.7" r="1.8"/><circle cx="13" cy="12.8" r="1.8"/>',
  hline: '<path d="M3 12h7M14 12h7"/><circle cx="12" cy="12" r="2"/>',
  hray: '<path d="M8 12h13"/><circle cx="6" cy="12" r="2"/>',
  vline: '<path d="M12 3v7M12 14v7"/><circle cx="12" cy="12" r="2"/>',
  cross: '<path d="M3 12h18M12 3v18"/>',
  fib: '<path d="M3 5h18M3 10h18M3 14h18M3 19h18"/>',
  hollow: '<path d="M8 3v3M8 14v4M6 6h4v8H6zM16 6v4M16 17v4M14 10h4v7h-4z"/>',
  bars: '<path d="M7 4v16M7 8H4M7 15h3M17 4v16M17 6h-3M17 12h3"/>',
  long: '<path d="M4 20h16M4 13h16"/><path d="M12 10V4M9 7l3-3 3 3"/>',
  short: '<path d="M4 4h16M4 11h16"/><path d="M12 14v6M9 17l3 3 3-3"/>',
  // метка списка: вымпел без древка, закрашенный
  flag: '<path d="M5 5h14l-3.5 7 3.5 7H5z" fill="currentColor" stroke-linejoin="round"/>',
  // все окна раскладки сразу
  windows: '<rect x="4" y="4" width="16" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
}

const out = {}
for (const [name, file] of Object.entries(LUCIDE)) {
  const svg = readFileSync(join(root, 'node_modules/lucide-static/icons', file + '.svg'), 'utf8')
  const inner = svg.slice(svg.indexOf('>', svg.indexOf('<svg')) + 1, svg.lastIndexOf('</svg>'))
  out[name] = inner.replace(/\s*\n\s*/g, '').replace(/ \/>/g, '/>').trim()
}
Object.assign(out, CUSTOM)

const body = Object.keys(out)
  .sort()
  .map((k) => `  ${/^[a-zA-Z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${JSON.stringify(out[k]).replace(/'/g, "\\'").replace(/^"|"$/g, "'").replace(/\\"/g, '"')},`)
  .join('\n')
writeFileSync(
  join(root, 'src/components/icons.ts'),
  `// Файл собран скриптом scripts/gen-icons.mjs — не правьте вручную.\n// Значки интерфейса — Lucide (https://lucide.dev, лицензия ISC); инструменты рисования — свои.\nexport const ICONS: Record<string, string> = {\n${body}\n}\n`,
)
console.log('icons:', Object.keys(out).length)
