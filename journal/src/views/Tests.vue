<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import { bestTarget, BOOK_COLORS, fmtR, isFilled, levelsOf, parseDayKey, statsOf, whatIf, type TestBook, type TestEntry, type TestStatus } from '../../../src/lib/tests'
import { bookOf, copyEntry, createBook, deleteBook, ensureBook, evalState, evaluateTests, dropEntry, patchEntry, siblingsOf, tests } from '../../../src/stores/tests'
import JModal from '../components/JModal.vue'
import SceneCards from '../components/SceneCards.vue'
import { fmtPct, fmtPrice } from '../lib/format'
import { locale, plural, t } from '../lib/i18n'
import { prefs } from '../store/journal'
import { addFromText, previewText, testAcct } from '../store/testbooks'
import { removeTest, tests as scenes } from '../store/tests'
import { openEntryChart, tvxHome, ui } from '../store/view'

/**
 * Журналы тестов: сделки «на бумаге». Здесь их заводят и вставляют списком, смотрят итог каждой
 * записи и — главное — как далеко цена прошла в сторону сделки, пока не выбила стоп. Сохранённые
 * в терминале графики (кнопка с колбой) лежат тут же: их позиции — записи выбранного журнала.
 */
const bookId = ref(tests.def)
const book = computed<TestBook | undefined>(() => bookOf(bookId.value) ?? tests.books[0])
const entries = computed(() => (book.value ? tests.entries.filter((e) => e.book === book.value!.id) : []))

function pick(id: string) {
  bookId.value = id
}
function newBook() {
  const b = createBook(t('Тесты {n}', { n: tests.books.length + 1 }))
  bookId.value = b.id
  settings.value = true
}

// ---------- вставка списком ----------

const draft = ref('')
const pasteOpen = ref(false)
const preview = computed(() => (draft.value.trim() && book.value ? previewText(draft.value, book.value.id) : null))
const added = ref('')

function openPaste(text = '') {
  // первого журнала ещё нет — заводим, чтобы было куда вставлять
  if (!book.value) bookId.value = ensureBook(t('Тесты')).id
  draft.value = text
  pasteOpen.value = true
  added.value = ''
}
function applyPaste() {
  if (!book.value || !preview.value?.entries.length) return
  const r = addFromText(draft.value, book.value.id)
  added.value = t('Добавлено: {n}', { n: r.entries.length }) + (r.dups ? ' · ' + t('повторов пропущено: {n}', { n: r.dups }) : '')
  draft.value = r.lines.join('\n')
  if (!r.lines.length) pasteOpen.value = false
}
/** Ctrl+V прямо на странице: список сетапов попадает в окно вставки */
function onPaste(e: ClipboardEvent) {
  const el = e.target as HTMLElement | null
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT')) return
  const text = e.clipboardData?.getData('text') ?? ''
  if (!text.trim()) return
  e.preventDefault()
  openPaste(text.trim().slice(0, 20_000))
}
onMounted(() => {
  window.addEventListener('paste', onPaste)
  evaluateTests()
})
onBeforeUnmount(() => window.removeEventListener('paste', onPaste))

// ---------- итоги ----------

const stats = computed(() => statsOf(entries.value))
const rows = computed(() => whatIf(entries.value))
const best = computed(() => bestTarget(rows.value))
const tone = (v: number) => (v > 0.0001 ? 'up' : v < -0.0001 ? 'down' : '')

/** Сравнение журналов: те же показатели по каждому */
const compare = computed(() =>
  tests.books.map((b) => {
    const list = tests.entries.filter((e) => e.book === b.id)
    return { b, s: statsOf(list), best: bestTarget(whatIf(list)) }
  }),
)

// ---------- записи по дням ----------

const STATUS: Record<TestStatus, () => string> = {
  pending: () => t('ждёт входа'),
  open: () => t('идёт'),
  tp: () => t('тейк'),
  sl: () => t('стоп'),
  closed: () => t('вышла по сроку'),
  missed: () => t('не дошла до входа'),
  nodata: () => t('нет свечей'),
}
const days = computed(() => {
  const map = new Map<string, TestEntry[]>()
  for (const e of entries.value) {
    const g = map.get(e.day)
    if (g) g.push(e)
    else map.set(e.day, [e])
  }
  return [...map]
    .sort((a, b) => (a[0] < b[0] ? 1 : -1))
    .map(([day, list]) => {
      const { y, m, d } = parseDayKey(day)
      const s = statsOf(list)
      return { day, list, s, title: new Date(y, m - 1, d).toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'long', year: 'numeric' }) }
    })
})
const lv = (e: TestEntry) => levelsOf(e, book.value!)

/** Карточка сделки журнала (заметки, причины входа) — если запись вошла */
function openTrade(e: TestEntry) {
  if (isFilled(e.res)) ui.open = `${testAcct(e.book)}:${e.sym}:${e.side > 0 ? 'L' : 'S'}:${e.id}`
}

// ---------- правка записи ----------

const edit = reactive({ id: '', entry: '', stop: '', target: '', note: '', books: [] as string[], keep: true })
const editing = computed(() => tests.entries.find((e) => e.id === edit.id))
function openEdit(e: TestEntry) {
  Object.assign(edit, { id: e.id, entry: String(e.entry), stop: e.stop ? String(e.stop) : '', target: e.target ? String(e.target) : '', note: e.note ?? '', books: [], keep: true })
}
const parseNum = (s: string) => parseFloat(s.replace(',', '.'))
const editError = computed(() => {
  const e = editing.value
  if (!e || e.sc) return ''
  const entry = parseNum(edit.entry)
  if (!(entry > 0)) return t('Укажите цену входа')
  const stop = parseNum(edit.stop)
  const target = parseNum(edit.target)
  if (edit.stop.trim() && !(stop > 0 && (e.side > 0 ? stop < entry : stop > entry))) return e.side > 0 ? t('Стоп лонга должен быть ниже входа') : t('Стоп шорта должен быть выше входа')
  if (edit.target.trim() && !(target > 0 && (e.side > 0 ? target > entry : target < entry))) return e.side > 0 ? t('Цель лонга должна быть выше входа') : t('Цель шорта должна быть ниже входа')
  return ''
})
function saveEdit() {
  const e = editing.value
  if (!e || editError.value) return
  // уровни записи с сохранённых графиков задаёт позиция на графике — здесь у неё только заметка
  if (e.sc) patchEntry(e.id, { note: edit.note.trim() || undefined })
  else patchEntry(e.id, { entry: parseNum(edit.entry), stop: parseNum(edit.stop) || undefined, target: parseNum(edit.target) || undefined, note: edit.note.trim() || undefined })
  if (edit.books.length) copyEntry(e.id, edit.books, edit.keep)
  edit.id = ''
  evaluateTests()
}
function toggleCopy(id: string) {
  const i = edit.books.indexOf(id)
  if (i >= 0) edit.books.splice(i, 1)
  else edit.books.push(id)
}
function removeEditing() {
  void dropEntry(edit.id)
  edit.id = ''
}
const siblings = computed(() => (editing.value ? siblingsOf(editing.value) : []))

// ---------- настройки журнала ----------

const settings = ref(false)
const confirmDelete = ref(false)
function setNum(key: 'stopPct' | 'rr' | 'horizon', ev: Event, min: number, max: number) {
  const v = parseNum((ev.target as HTMLInputElement).value)
  if (book.value && isFinite(v)) book.value[key] = Math.min(max, Math.max(min, v))
  evaluateTests()
}
function dropBook() {
  if (!book.value) return
  const id = book.value.id
  // сохранённые графики журнала уходят вместе с ним
  for (const e of bookScenes.value) removeTest(e.id)
  deleteBook(id)
  prefs.testBooks = prefs.testBooks.filter((x) => x !== id)
  bookId.value = tests.def
  confirmDelete.value = false
  settings.value = false
}
/** сохранённые графики выбранного журнала; без журнала (или с удалённым) — в журнале по умолчанию */
const bookScenes = computed(() => {
  const def = bookOf(tests.def)?.id ?? tests.books[0]?.id
  return Object.values(scenes).filter((e) => (e.book && bookOf(e.book) ? e.book : def) === book.value?.id)
})
/** Разобрать этот журнал досками, списком сделок и календарём — режим «Тесты · R» */
function workWith() {
  if (!book.value) return
  prefs.tests = true
  prefs.testBooks = [book.value.id]
  settings.value = false
  ui.tab = 'board'
}
</script>

<template>
  <div class="ts">
    <div class="bar">
      <div class="acct-chips" role="group" :aria-label="t('Журналы тестов')">
        <button v-for="b in tests.books" :key="b.id" class="achip test" :class="{ on: book?.id === b.id }" :aria-pressed="book?.id === b.id" @click="pick(b.id)">
          <i class="bk" :style="{ background: b.color }" />{{ b.name }}
          <Icon v-if="b.id === tests.def" name="star" :size="12" :title="t('Журнал по умолчанию: сюда попадают записи с графика')" />
        </button>
      </div>
      <button class="btn bordered" @click="newBook"><Icon name="plus" :size="16" /> {{ t('Журнал') }}</button>
      <span class="grow" />
      <a class="btn bordered" :href="tvxHome()" target="_blank" rel="noopener" :title="t('Сохранить график в журнал тестов — в терминале: кнопка с колбой')"><Icon name="chart" :size="16" /> <span class="hide-s">{{ t('Новый тест — в терминале') }}</span></a>
      <button v-if="book && entries.length" class="btn bordered" data-test="analyze" :title="t('Доски, список сделок и календарь по этому журналу: результат в R')" @click="workWith"><Icon name="board" :size="16" /> <span class="hide-s">{{ t('Разобрать как журнал') }}</span></button>
      <span v-if="evalState.busy" class="muted ts-busy"><span class="spinner sm" /> {{ t('считаю по свечам: {n}', { n: evalState.busy }) }}</span>
      <button v-if="book" class="btn bordered" :title="t('Правила журнала: стоп и цель по умолчанию, срок наблюдения')" @click="settings = true"><Icon name="sliders" :size="16" /> {{ t('Правила') }}</button>
      <button class="btn primary" @click="openPaste()"><Icon name="paste" :size="16" /> {{ t('Вставить список') }}</button>
    </div>

    <section v-if="!tests.books.length || (!entries.length && !bookScenes.length)" class="card ts-empty">
      <Icon name="flask" :size="34" />
      <h2>{{ t('Журнал тестов — сделки «на бумаге»') }}</h2>
      <p class="muted">
        {{ t('Вставьте список сетапов — по одному в строке: дата, монета, сторона и уровень входа. Журнал сам проверит по свечам, вошла ли сделка, чем закончилась и как далеко цена прошла в её сторону, пока не выбила стоп.') }}
      </p>
      <pre class="ts-sample">29.11.2026  #SSVUSDT Short 2,493
29.11.2026  #SUIUSDT Short 0,6492
28.11.2026  #AAVEUSDT Long 97,53</pre>
      <button class="btn primary big" @click="openPaste()"><Icon name="paste" :size="18" /> {{ t('Вставить список') }}</button>
      <p class="muted ts-hint">{{ t('Можно просто нажать Ctrl+V на этой странице. В терминале кнопка с колбой сохраняет в журнал весь график с позициями.') }}</p>
    </section>

    <template v-else-if="book">
      <section class="tiles">
        <div class="card tile">
          <div class="cap">{{ t('Записей') }}</div>
          <div class="tile-num">{{ stats.n }}</div>
          <div class="tile-sub">{{ t('вошло {n}', { n: stats.filled }) }}<template v-if="stats.missed"> · {{ t('не дошло {n}', { n: stats.missed }) }}</template></div>
        </div>
        <div class="card tile">
          <div class="cap">{{ t('Итог') }}</div>
          <div class="tile-num" :class="tone(stats.sumR)">{{ fmtR(stats.sumR) }}</div>
          <div class="tile-sub">{{ t('в среднем {r} на сделку', { r: fmtR(stats.avgR, 2) }) }}</div>
        </div>
        <div class="card tile">
          <div class="cap">{{ t('В плюс') }}</div>
          <div class="tile-num">{{ fmtPct(stats.winRate, 0) }}</div>
          <div class="tile-sub">{{ stats.wins }} / {{ stats.losses }}<template v-if="stats.open"> · {{ t('идёт {n}', { n: stats.open }) }}</template></div>
        </div>
        <div class="card tile" :title="t('Как далеко цена проходила в сторону сделки, пока не выбила стоп, — даже если тейк уже был взят')">
          <div class="cap">{{ t('Макс. ход, в среднем') }}</div>
          <div class="tile-num">{{ stats.filled ? stats.avgPeak.toFixed(1) + 'R' : '—' }}</div>
          <div class="tile-sub">{{ t('медиана {r}', { r: stats.filled ? stats.medPeak.toFixed(1) + 'R' : '—' }) }}</div>
        </div>
      </section>

      <section v-if="stats.filled" class="card">
        <h3>{{ t('Что, если бы цель была другой') }}</h3>
        <p class="muted ts-note">
          {{ t('Те же входы и стопы, меняется только тейк. Сделка в плюс, если цена прошла столько рисков раньше, чем выбила стоп.') }}
          <template v-if="best"> {{ t('Больше всего дала бы цель {k}R: {sum}.', { k: best.k, sum: fmtR(best.sumR) }) }}</template>
        </p>
        <div class="ts-scroll">
          <table class="ts-table">
            <thead>
              <tr>
                <th class="l">{{ t('Цель') }}</th>
                <th>{{ t('В плюс') }}</th>
                <th>{{ t('В минус') }}</th>
                <th :title="t('Срок наблюдения вышел: ни цели, ни стопа')">{{ t('По сроку') }}</th>
                <th :title="t('Ещё идут: цель не достигнута, стоп не выбит')">{{ t('Не решено') }}</th>
                <th>{{ t('Доля в плюс') }}</th>
                <th>{{ t('Итог') }}</th>
                <th>{{ t('На сделку') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="r in rows" :key="r.k" :class="{ best: best?.k === r.k, cur: Math.abs(r.k - book.rr) < 0.01 }">
                <td class="l"><b>{{ r.k }}R</b><span v-if="Math.abs(r.k - book.rr) < 0.01" class="muted"> · {{ t('как в журнале') }}</span></td>
                <td>{{ r.wins }}</td>
                <td>{{ r.losses }}</td>
                <td>{{ r.timed }}</td>
                <td>{{ r.undecided }}</td>
                <td>{{ fmtPct(r.winRate, 0) }}</td>
                <td :class="tone(r.sumR)"><b>{{ fmtR(r.sumR) }}</b></td>
                <td :class="tone(r.exp)">{{ fmtR(r.exp, 2) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section v-if="tests.books.length > 1" class="card">
        <h3>{{ t('Сравнение журналов') }}</h3>
        <div class="ts-scroll">
          <table class="ts-table">
            <thead>
              <tr>
                <th class="l">{{ t('Журнал') }}</th>
                <th>{{ t('Записей') }}</th>
                <th>{{ t('Вошло') }}</th>
                <th>{{ t('Доля в плюс') }}</th>
                <th>{{ t('Итог') }}</th>
                <th>{{ t('На сделку') }}</th>
                <th>{{ t('Макс. ход') }}</th>
                <th>{{ t('Лучшая цель') }}</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="c in compare" :key="c.b.id" :class="{ cur: c.b.id === book.id }" class="click" @click="pick(c.b.id)">
                <td class="l"><i class="bk" :style="{ background: c.b.color }" /> <b>{{ c.b.name }}</b> <span class="muted">{{ t('стоп {p}%, цель {k}R', { p: c.b.stopPct, k: c.b.rr }) }}</span></td>
                <td>{{ c.s.n }}</td>
                <td>{{ c.s.filled }}</td>
                <td>{{ fmtPct(c.s.winRate, 0) }}</td>
                <td :class="tone(c.s.sumR)"><b>{{ fmtR(c.s.sumR) }}</b></td>
                <td :class="tone(c.s.avgR)">{{ fmtR(c.s.avgR, 2) }}</td>
                <td>{{ c.s.filled ? c.s.avgPeak.toFixed(1) + 'R' : '—' }}</td>
                <td>{{ c.best ? c.best.k + 'R · ' + fmtR(c.best.sumR) : '—' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section v-for="d in days" :key="d.day" class="card ts-day" :data-day="d.day">
        <h3>
          {{ d.title }}
          <span class="muted">{{ plural(d.list.length, ['запись', 'записи', 'записей'], ['entry', 'entries']) }}</span>
          <b v-if="d.s.filled - d.s.open" :class="tone(d.s.sumR)">{{ fmtR(d.s.sumR) }}</b>
        </h3>
        <div v-for="e in d.list" :key="e.id" class="ts-row" :data-sym="e.sym">
          <button class="ts-main" :title="isFilled(e.res) ? t('Открыть карточку сделки: заметка, причины входа и выхода') : ''" @click="openTrade(e)">
            <b class="ts-sym">{{ e.sym }}</b>
            <span class="pill" :class="e.side > 0 ? 'long' : 'short'">{{ e.side > 0 ? 'Long' : 'Short' }}</span>
            <span class="ts-px">{{ fmtPrice(e.entry) }}</span>
            <span class="muted ts-lv hide-s" :title="e.stop ? '' : t('Стоп по правилу журнала')">{{ t('стоп') }} {{ fmtPrice(lv(e).stop) }}<template v-if="!e.stop">*</template></span>
            <span class="muted ts-lv hide-s" :title="e.target ? '' : t('Цель по правилу журнала')">{{ t('цель') }} {{ fmtPrice(lv(e).target) }}<template v-if="!e.target">*</template></span>
            <Icon v-if="e.sit" name="copy" :size="13" class="muted" :title="t('Эта же ситуация есть в других журналах')" />
            <span class="grow" />
            <span v-if="!e.res" class="muted">…</span>
            <template v-else>
              <span class="ts-st" :class="e.res.st">{{ STATUS[e.res.st]() }}</span>
              <span v-if="isFilled(e.res)" class="ts-peak" :class="{ far: e.res.peak >= lv(e).rr + 1 }" :title="t('Наибольший ход в сторону сделки до стопа') + (e.res.done ? '' : ' — ' + t('ещё идёт'))">
                {{ t('ход') }} {{ e.res.peak.toFixed(1) }}R<template v-if="!e.res.done">…</template>
              </span>
              <b v-if="isFilled(e.res)" class="ts-r" :class="tone(e.res.r)">{{ fmtR(e.res.r) }}</b>
            </template>
          </button>
          <button class="btn sm" data-test="entry-chart" :title="e.sc ? t('Открыть сохранённый график') : t('Открыть на графике')" :aria-label="e.sc ? t('Открыть сохранённый график') : t('Открыть на графике')" @click="openEntryChart(e)"><Icon :name="e.sc ? 'flask' : 'chart'" :size="16" /></button>
          <button class="btn sm" :title="t('Изменить запись, скопировать в другой журнал')" :aria-label="t('Изменить запись, скопировать в другой журнал')" @click="openEdit(e)"><Icon name="pencil" :size="16" /></button>
        </div>
      </section>
      <SceneCards :book="book.id" />
      <p class="muted ts-foot">{{ t('* стоп и цель по правилу журнала: стоп {p}% от входа, цель {k}R. У записи могут быть свои — их задают карандашом или позицией на графике.', { p: book.stopPct, k: book.rr }) }}</p>
    </template>

    <JModal v-if="pasteOpen" :title="t('Вставить список в «{name}»', { name: book?.name ?? '' })" :width="520" @close="pasteOpen = false">
      <textarea v-model="draft" class="field ts-text" rows="9" :placeholder="'29.11.2026  #SSVUSDT Short 2,493\n28.11.2026  #AAVEUSDT Long 97,53'" autofocus />
      <p v-if="added" class="up">{{ added }}</p>
      <p v-if="preview" class="ts-found">
        <b>{{ plural(preview.entries.length, ['запись', 'записи', 'записей'], ['entry', 'entries']) }}</b>
        <span v-if="preview.dups" class="muted">{{ t('повторов: {n}', { n: preview.dups }) }}</span>
        <span v-if="preview.lines.length" class="down">{{ t('не разобрано строк: {n} — {lines}', { n: preview.lines.length, lines: preview.lines.slice(0, 2).join(' · ') }) }}</span>
      </p>
      <p v-else class="muted">{{ t('В каждой строке — дата, монета, сторона (Long или Short) и уровень входа. Строка без даты относится к сегодняшнему дню.') }}</p>
      <div class="ts-actions">
        <select v-if="tests.books.length > 1" class="field" :value="book?.id" :aria-label="t('Журнал')" @change="pick(($event.target as HTMLSelectElement).value)">
          <option v-for="b in tests.books" :key="b.id" :value="b.id">{{ b.name }}</option>
        </select>
        <span class="grow" />
        <button class="btn primary" :disabled="!preview?.entries.length" @click="applyPaste">{{ t('Добавить') }}</button>
      </div>
    </JModal>

    <JModal v-if="editing" :title="`${editing.sym} · ${editing.side > 0 ? 'Long' : 'Short'}`" :width="440" @close="edit.id = ''">
      <p v-if="editing.sc" class="muted ts-note">{{ t('Запись с сохранённого графика: вход, стоп и цель задаёт позиция на нём — откройте график и сохраните его заново, чтобы их поменять.') }}</p>
      <div v-else class="ts-form">
        <label>{{ t('Вход') }}<input v-model="edit.entry" class="field" inputmode="decimal" /></label>
        <label>{{ t('Стоп') }}<input v-model="edit.stop" class="field" inputmode="decimal" :placeholder="t('по правилу: {v}', { v: book ? fmtPrice(levelsOf({ ...editing, stop: undefined }, book).stop) : '' })" /></label>
        <label>{{ t('Цель') }}<input v-model="edit.target" class="field" inputmode="decimal" :placeholder="t('по правилу: {v}', { v: book ? book.rr + 'R' : '' })" /></label>
      </div>
      <p v-if="editError" class="err">{{ editError }}</p>
      <textarea v-model="edit.note" class="field" rows="2" maxlength="2000" :placeholder="t('Заметка к записи')" />
      <template v-if="tests.books.length > 1">
        <div class="cap">{{ t('Вести эту же ситуацию ещё в журналах') }}</div>
        <div class="acct-chips">
          <button
            v-for="b in tests.books.filter((x) => x.id !== editing!.book)"
            :key="b.id"
            class="achip test"
            :class="{ on: edit.books.includes(b.id) || siblings.some((s) => s.book === b.id) }"
            :disabled="siblings.some((s) => s.book === b.id)"
            @click="toggleCopy(b.id)"
          >
            <i class="bk" :style="{ background: b.color }" />{{ b.name }}
            <template v-if="siblings.find((s) => s.book === b.id)?.res"> · {{ fmtR(siblings.find((s) => s.book === b.id)!.res!.r) }}</template>
          </button>
        </div>
        <label v-if="edit.books.length" class="ts-check"><input v-model="edit.keep" type="checkbox" /> {{ t('со своими стопом и целью (иначе — по правилам того журнала)') }}</label>
      </template>
      <div class="ts-actions">
        <button class="btn danger" @click="removeEditing"><Icon name="trash" :size="16" /> {{ t('Удалить') }}</button>
        <span class="grow" />
        <button class="btn primary" :disabled="!!editError" @click="saveEdit">{{ t('Сохранить') }}</button>
      </div>
    </JModal>

    <JModal v-if="settings && book" :title="t('Правила журнала')" :width="440" @close="settings = false">
      <div class="ts-form one">
        <label>{{ t('Название') }}<input v-model="book.name" class="field" maxlength="40" /></label>
      </div>
      <div class="ts-colors">
        <button v-for="c in BOOK_COLORS" :key="c" class="ts-color" :class="{ on: book.color === c }" :style="{ background: c }" :aria-label="c" @click="book.color = c" />
      </div>
      <div class="ts-form">
        <label :title="t('Для записей без своего стопа: на сколько процентов от цены входа стоит стоп')">{{ t('Стоп, % от входа') }}<input class="field" inputmode="decimal" :value="book.stopPct" @change="setNum('stopPct', $event, 0.01, 50)" /></label>
        <label :title="t('Для записей без своей цели: во сколько рисков цель')">{{ t('Цель, R') }}<input class="field" inputmode="decimal" :value="book.rr" @change="setNum('rr', $event, 0.1, 100)" /></label>
        <label :title="t('Сколько дней после входа следить за ценой: ход после тейка и сделки без исхода')">{{ t('Следить, дней') }}<input class="field" inputmode="numeric" :value="book.horizon" @change="setNum('horizon', $event, 1, 365)" /></label>
      </div>
      <label class="ts-check"><input type="radio" :checked="tests.def === book.id" @change="tests.def = book.id" /> {{ t('Журнал по умолчанию: сюда попадают записи с графика') }}</label>
      <p v-if="confirmDelete && bookScenes.length" class="muted ts-note">{{ t('Сохранённые графики этого журнала удалятся вместе с ним: {n}', { n: bookScenes.length }) }}</p>
      <div class="ts-actions">
        <template v-if="confirmDelete">
          <button class="btn danger" @click="dropBook">{{ t('Удалить журнал и {n}', { n: plural(entries.length, ['запись', 'записи', 'записей'], ['entry', 'entries']) }) }}</button>
          <button class="btn" @click="confirmDelete = false">{{ t('Отмена') }}</button>
        </template>
        <button v-else class="btn" @click="confirmDelete = true"><Icon name="trash" :size="16" /> {{ t('Удалить журнал') }}</button>
        <span class="grow" />
        <button class="btn bordered" :title="t('Доски, список сделок и календарь по этому журналу: результат в R')" @click="workWith">{{ t('Разобрать как журнал') }}</button>
      </div>
    </JModal>
  </div>
</template>

<style>
.ts {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ts-busy {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}
.ts-empty {
  max-width: 640px;
  margin: 4vh auto 0;
  padding: 28px 24px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 12px;
  text-align: center;
}
.ts-empty h2 {
  margin: 0;
  font-size: 19px;
}
.ts-empty p {
  margin: 0;
  line-height: 1.5;
}
.ts-sample {
  margin: 0;
  padding: 10px 14px;
  border-radius: 8px;
  background: var(--hover);
  text-align: left;
  font: 12.5px/1.6 ui-monospace, monospace;
}
.ts-hint {
  font-size: 12px;
}
.ts-note {
  margin: 0 0 10px;
  font-size: 12.5px;
  line-height: 1.5;
}
.ts-scroll {
  overflow-x: auto;
}
.ts-table {
  width: 100%;
  border-collapse: collapse;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.ts-table th,
.ts-table td {
  padding: 7px 10px;
  text-align: right;
  border-top: 1px solid color-mix(in srgb, var(--border) 50%, transparent);
}
.ts-table th {
  border-top: 0;
  color: var(--muted);
  font-weight: 500;
  font-size: 12px;
}
.ts-table .l {
  text-align: left;
}
.ts-table tr.best td {
  background: color-mix(in srgb, var(--up) 10%, transparent);
}
.ts-table tr.cur td:first-child {
  box-shadow: inset 2px 0 0 var(--sel);
}
.ts-table tr.click {
  cursor: pointer;
}
.ts-table tr.click:hover td {
  background: var(--hover);
}
.bk {
  display: inline-block;
  width: 9px;
  height: 9px;
  border-radius: 3px;
  flex: none;
}
.achip.test .bk {
  margin-right: 6px;
}
.achip.test .icon {
  margin-left: 5px;
  color: var(--warn);
}
.achip-sep {
  width: 1px;
  height: 18px;
  background: var(--border);
  margin: 0 2px;
}
.ts-day h3 {
  display: flex;
  align-items: baseline;
  gap: 10px;
}
.ts-day h3 .muted {
  font-weight: 400;
  font-size: 12px;
}
.ts-row {
  display: flex;
  align-items: center;
  gap: 4px;
  border-top: 1px solid color-mix(in srgb, var(--border) 50%, transparent);
}
.ts-day h3 + .ts-row {
  border-top: 0;
}
.ts-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 38px;
  padding: 0 8px;
  margin-left: -8px;
  border-radius: 8px;
  text-align: left;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
.ts-main:hover {
  background: var(--hover);
}
.ts-sym {
  min-width: 118px;
}
.ts-px {
  min-width: 76px;
}
.ts-lv {
  font-size: 12px;
}
.ts-st {
  font-size: 12px;
  color: var(--muted);
}
.ts-st.tp {
  color: var(--up);
}
.ts-st.sl {
  color: var(--down);
}
.ts-st.open {
  color: var(--sel);
}
.ts-peak {
  font-size: 12px;
  padding: 2px 7px;
  border-radius: 6px;
  background: var(--hover);
}
.ts-peak.far {
  background: color-mix(in srgb, var(--up) 18%, transparent);
  color: var(--up);
}
.ts-r {
  min-width: 50px;
  text-align: right;
}
.ts-foot {
  font-size: 12px;
  margin: 0 4px;
}
.ts-text {
  width: 100%;
  font: 12.5px/1.5 ui-monospace, monospace;
}
.ts-found {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  margin: 0;
}
.ts-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
.ts-form {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}
.ts-form.one {
  grid-template-columns: minmax(0, 1fr);
}
.ts-form label {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--muted);
}
.ts-check {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
}
.ts-colors {
  display: flex;
  gap: 8px;
}
.ts-color {
  width: 24px;
  height: 24px;
  border-radius: 7px;
}
.ts-color.on {
  outline: 2px solid var(--text);
  outline-offset: 2px;
}
.spinner.sm {
  width: 13px;
  height: 13px;
  border-width: 2px;
}
@media (max-width: 899px) {
  .ts-sym {
    min-width: 0;
  }
  .ts-px {
    min-width: 0;
  }
}
</style>
