<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import Modal from './Modal.vue'
import Icon from './Icon.vue'
import { activePane, app, toast } from '../stores/app'
import { captureScene, scenePositions, sceneShot } from '../chart/scene'
import { loadTest, newTestId, saveTest } from '../lib/testJournal'
import { posDone, posFilled, rrOf, type TestEntry, type TestPos } from '../lib/scene'
import { fmtPrice, precisionOf } from '../lib/format'
import { symbolKey } from '../types'
import { learn } from '../stores/tips'
import { locale, t } from '../lib/i18n'
import { dayInTz } from '../lib/tzoffset'
import { defaultBook, ensureBook, evaluateTests, syncSceneEntries, tests } from '../stores/tests'

/**
 * «В журнал тестов»: графики как они стоят сейчас — раскладка, место и масштаб каждого окна, уровни,
 * позиции и тексты — сохраняются записью в журнале сделок (раздел «Тесты») и открываются оттуда так же.
 */
const list = scenePositions()
const ref0 = { ...activePane.value.symbol }
const price = (p: TestPos, v: number) => fmtPrice(v, precisionOf(symbolKey(p.ref), p.entry))
const first = list[0]
const day = new Date((first?.t ?? Date.now() / 1000) * 1000).toLocaleDateString(locale(), { day: '2-digit', month: '2-digit', year: 'numeric' })
/** итог видимых позиций в рисках */
const total = computed(() => list.filter(posDone).reduce((sum, p) => sum + (p.r ?? 0), 0))
const fmtR = (r: number) => `${r > 0 ? '+' : r < 0 ? '−' : ''}${Math.abs(r).toFixed(2)}R`

const current = app.testEntry
const title = ref(current?.title ?? [first?.ref.symbol ?? ref0.symbol, list.length === 1 ? (first.side === 'long' ? 'Long' : 'Short') : '', day].filter(Boolean).join(' '))
const tags = ref('')
const text = ref('')
/** открыта запись журнала: обновить её или сохранить новой */
const update = ref(!!current)
const saved = ref(false)
/** журнал тестов, в котором ведутся позиции записи */
const bookId = ref(defaultBook.value?.id ?? '')
const busy = ref(false)
const input = ref<HTMLInputElement>()

const STATUS: Record<string, () => string> = {
  tp: () => t('тейк'),
  sl: () => t('стоп'),
  open: () => t('ещё идёт'),
  pending: () => t('вход не исполнен'),
  closed: () => t('закрыта по времени'),
  missed: () => t('цена не дошла до входа'),
}
const result = (p: TestPos) => (p.status ? STATUS[p.status]() + (posFilled(p) ? ` · ${fmtR(p.r ?? 0)}` : '') : '')
const journalUrl = new URL('./journal/', location.href).href + '#/tests'

onMounted(async () => {
  // у открытой записи подставляем её метки и описание
  if (current) {
    const old = await loadTest(current.id)
    if (old) {
      tags.value = old.tags.join(', ')
      text.value = old.text
      if (old.book && tests.books.some((b) => b.id === old.book)) bookId.value = old.book
    } else update.value = false
  }
  nextTick(() => input.value?.select())
})

function close() {
  app.testSaveOpen = false
}
async function save() {
  if (busy.value) return
  busy.value = true
  const entry: TestEntry = {
    id: update.value && current ? current.id : newTestId(),
    at: Date.now(),
    title: title.value.trim().slice(0, 120) || ref0.symbol,
    text: text.value.slice(0, 8000),
    tags: [...new Set(tags.value.split(/[,;#\n]+/).map((x) => x.trim().slice(0, 32)).filter(Boolean))].slice(0, 12),
    ref: ref0,
    book: (tests.books.find((b) => b.id === bookId.value) ?? ensureBook(t('Тесты'))).id,
    list,
    scene: captureScene(),
  }
  try {
    await saveTest(entry, sceneShot())
    // запись могла не лечь в базу (приватный режим, запрет) — проверяем чтением
    if (!(await loadTest(entry.id))) throw new Error('not saved')
    app.testEntry = { id: entry.id, title: entry.title }
    // позиции записи — записи журнала тестов: исход и ход цены считаются по свечам
    if (syncSceneEntries(entry, (sec) => dayInTz(sec, app.view.tz), t('Тесты'))) evaluateTests()
    saved.value = true
    learn('test-journal')
  } catch {
    toast(t('Не удалось сохранить запись: браузер не дал доступа к базе журнала'), 'error', 7000)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Modal :title="t('В журнал тестов')" :width="440" @close="close">
    <div v-if="saved" class="ts">
      <p class="ts-ok"><Icon name="check" :size="18" /> {{ t('Запись сохранена. В журнале она откроется на графике так же, как сейчас.') }}</p>
      <div class="ts-btns">
        <a class="btn primary" :href="journalUrl" target="_blank" rel="noopener"><Icon name="flask" :size="16" />{{ t('Открыть журнал тестов') }}</a>
        <button class="btn" @click="close">{{ t('Готово') }}</button>
      </div>
    </div>
    <form v-else class="ts" @submit.prevent="save">
      <p class="hint">{{ t('Сохранится то, что на экране: раскладка окон, место и масштаб графиков, индикаторы и видимые уровни, позиции и тексты. Что осталось за краем экрана — в запись не попадёт.') }}</p>
      <div v-if="list.length" class="ts-list">
        <div v-for="p in list" :key="p.id" class="ts-pos">
          <b :class="p.side === 'long' ? 'up' : 'down'">{{ p.ref.symbol }} {{ p.side === 'long' ? 'Long' : 'Short' }}</b>
          <span>{{ t('Вход') }} {{ price(p, p.entry) }}</span>
          <span>{{ t('Стоп') }} {{ price(p, p.stop) }}</span>
          <span>{{ t('Тейк') }} {{ price(p, p.target) }}</span>
          <span>R/R {{ rrOf(p).toFixed(2) }}</span>
          <span v-if="result(p)" class="muted">{{ result(p) }}</span>
        </div>
        <p v-if="list.length > 1" class="hint">{{ t('Позиций на экране: {n}, итог {r}. В журнал идут только те, что видны хотя бы частью.', { n: list.length, r: fmtR(total) }) }}</p>
      </div>
      <p v-else class="hint warn">{{ t('На экране нет позиций: запись сохранится без них. Чтобы в журнале были сделки с итогом в R, нарисуйте позицию инструментом «Лонг» или «Шорт» — в запись попадут все, что видны на экране.') }}</p>

      <div v-if="current" class="ts-seg" role="radiogroup">
        <button type="button" role="radio" :aria-checked="update" :class="{ on: update }" @click="update = true">{{ t('Обновить запись') }}</button>
        <button type="button" role="radio" :aria-checked="!update" :class="{ on: !update }" @click="update = false">{{ t('Новая запись') }}</button>
      </div>

      <template v-if="tests.books.length > 1">
        <label class="ts-l" for="ts-book">{{ t('Журнал тестов') }}</label>
        <select id="ts-book" v-model="bookId" class="field" data-test="ts-book">
          <option v-for="b in tests.books" :key="b.id" :value="b.id">{{ b.name }}{{ b.id === tests.def ? ' ★' : '' }}</option>
        </select>
      </template>
      <label class="ts-l" for="ts-title">{{ t('Название') }}</label>
      <input id="ts-title" ref="input" v-model="title" class="field" maxlength="120" autocomplete="off" />
      <label class="ts-l" for="ts-tags">{{ t('Метки через запятую') }}</label>
      <input id="ts-tags" v-model="tags" class="field" maxlength="200" autocomplete="off" :placeholder="t('например: пробой, ложный пробой')" />
      <label class="ts-l" for="ts-text">{{ t('Описание') }}</label>
      <textarea id="ts-text" v-model="text" class="field ts-text" rows="3" maxlength="8000" :placeholder="t('Что проверяли и что получилось')" />
      <div class="ts-btns">
        <button class="btn" type="button" @click="close">{{ t('Отмена') }}</button>
        <button class="btn primary" type="submit" :disabled="busy"><Icon name="flask" :size="16" />{{ t('Сохранить в журнал') }}</button>
      </div>
    </form>
  </Modal>
</template>

<style scoped>
.ts {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px 14px;
  overflow-y: auto;
}
.ts-l {
  font-size: 12px;
  color: var(--muted);
  margin-top: 4px;
}
.ts-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 190px;
  overflow-y: auto;
}
.ts-pos {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;
  padding: 8px 10px;
  border-radius: 8px;
  background: var(--panel-2);
  font-size: 13px;
}
.ts-text {
  height: auto;
  padding: 7px 10px;
  resize: vertical;
  font: inherit;
  line-height: 1.4;
}
.ts-seg {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px;
  padding: 2px;
  border-radius: 8px;
  background: var(--panel-2);
  border: 1px solid var(--border);
}
.ts-seg button {
  height: 30px;
  border-radius: 6px;
  color: var(--muted);
}
.ts-seg button.on {
  background: var(--accent);
  color: #fff;
}
.hint {
  margin: 0;
  font-size: 12px;
  color: var(--muted);
}
.hint.warn {
  color: var(--text);
  padding: 8px 10px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--warn) 14%, transparent);
}
.ts-ok {
  display: flex;
  gap: 8px;
  align-items: flex-start;
  margin: 0;
  line-height: 1.4;
}
.ts-btns {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 8px;
}
.ts-btns a {
  text-decoration: none;
}
</style>
