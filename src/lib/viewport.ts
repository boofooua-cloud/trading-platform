/**
 * Высота приложения по тому, что на самом деле видно.
 *
 * Обычно она равна 100dvh и ничего делать не нужно. Но на телефоне браузер иногда оставляет
 * странице устаревшие размеры: её вернули кнопкой «Назад» из памяти (например, после журнала сделок)
 * или вышли из полноэкранного режима — а высота посчитана для прежнего, более высокого окна.
 * Тогда приложение оказывается выше экрана, и нижняя навигация уходит за край.
 *
 * Поэтому после событий, меняющих окно, сверяем высоту приложения с видимой областью и, если оно
 * в неё не помещается, задаём высоту явно (переменная --app-h). Как только размеры снова сходятся,
 * переменная снимается и высотой опять управляет 100dvh.
 */
const VAR = '--app-h'

/** Набирают текст: экранная клавиатура сама уменьшает видимую область — это не ошибка размеров */
function typing(): boolean {
  const el = document.activeElement
  return el instanceof HTMLElement && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)
}

/** На сколько пикселей приложение выходит за нижний край видимой области */
export function overflowBelow(app: Element, vv: Pick<VisualViewport, 'height' | 'offsetTop'>): number {
  return app.getBoundingClientRect().bottom - (vv.offsetTop + vv.height)
}

export function fitViewport(root: HTMLElement = document.documentElement) {
  const vv = window.visualViewport
  const app = document.querySelector('.app')
  if (!vv || !app || vv.scale !== 1 || typing()) return
  // сначала даём высоте посчитаться обычным образом — вдруг размеры уже в порядке
  root.style.removeProperty(VAR)
  if (overflowBelow(app, vv) > 1) root.style.setProperty(VAR, Math.round(vv.height) + 'px')
}

export function watchViewport() {
  let frame = 0
  const check = () => {
    cancelAnimationFrame(frame)
    frame = requestAnimationFrame(() => fitViewport())
  }
  /** браузер на телефоне доводит размеры окна не сразу — перепроверяем ещё пару раз */
  const settle = () => {
    check()
    setTimeout(check, 300)
    setTimeout(check, 1200)
  }
  window.addEventListener('resize', check)
  window.visualViewport?.addEventListener('resize', check)
  window.addEventListener('orientationchange', settle)
  document.addEventListener('fullscreenchange', settle)
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && settle())
  // клавиатуру убрали — видимая область вернулась
  document.addEventListener('focusout', () => setTimeout(check, 300))
  window.addEventListener('pageshow', (e) => {
    // Страницу вернули из памяти браузера. На телефоне после этого бывают устаревшими не только
    // размеры, но и то, что о них сообщает сам браузер, — надёжнее загрузить страницу заново:
    // её состояние сохранено, а данные биржи всё равно нужно получать снова.
    if (e.persisted && matchMedia('(pointer: coarse)').matches) return location.reload()
    settle()
  })
  settle()
}
