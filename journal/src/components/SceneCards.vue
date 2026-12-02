<script setup lang="ts">
import { computed, ref } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import { rrOf, type TestEntry, type TestPos } from '../../../src/lib/scene'
import { isFilled } from '../../../src/lib/tests'
import { defaultBook, entryOfPos, tests as books } from '../../../src/stores/tests'
import JModal from './JModal.vue'
import TagEditor from './TagEditor.vue'
import { fmtDate, fmtPrice } from '../lib/format'
import { t } from '../lib/i18n'
import { entryResult, patchTest, removeTest, shots, tests } from '../store/tests'
import { openTestChart } from '../store/view'

/**
 * Сохранённые графики журнала тестов: записи из терминала tvx (кнопка с колбой «В журнал тестов») —
 * графики с уровнями, позициями и текстами. Карточка открывает запись на графике в окне поверх
 * журнала — так же, как она была сохранена. Позиции записи ведутся в журнале тестов: их исход
 * и ход цены — в списке записей выше.
 */
const props = defineProps<{ book: string }>()

const query = ref('')
const tag = ref('')
const editId = ref('')
const confirmDel = ref(false)

/** записи этого журнала; запись без журнала (или с удалённым) относится к журналу по умолчанию */
const all = computed(() =>
  Object.values(tests)
    .filter((e) => (e.book && books.books.some((b) => b.id === e.book) ? e.book : defaultBook.value?.id) === props.book)
    .sort((a, b) => b.at - a.at),
)
const tags = computed(() => {
  const count = new Map<string, number>()
  for (const e of all.value) for (const x of e.tags) count.set(x, (count.get(x) ?? 0) + 1)
  return [...count].sort((a, b) => b[1] - a[1]).map(([x]) => x)
})
const kind = (e: TestEntry): 'win' | 'loss' | 'open' => {
  const res = entryResult(e)
  return !res.done ? 'open' : res.r > 0 ? 'win' : 'loss'
}
const list = computed(() => {
  const q = query.value.trim().toLowerCase()
  return all.value.filter(
    (e) => (!tag.value || e.tags.includes(tag.value)) && (!q || e.title.toLowerCase().includes(q) || e.text.toLowerCase().includes(q) || e.ref.symbol.toLowerCase().includes(q)),
  )
})
const editing = computed(() => tests[editId.value])

/** исход позиции — из записи журнала тестов, которая по ней ведётся */
const entryOf = (e: TestEntry, p: TestPos) => entryOfPos(e.id, p.id)
const resOf = (e: TestEntry, p: TestPos) => {
  const r = entryOf(e, p)?.res
  return isFilled(r) ? r : null
}
const STATUS: Record<string, () => string> = {
  tp: () => t('тейк'),
  sl: () => t('стоп'),
  closed: () => t('по сроку'),
  open: () => t('ещё идёт'),
  pending: () => t('ждёт входа'),
  missed: () => t('не дошла до входа'),
  nodata: () => t('нет свечей'),
}
const statusOf = (e: TestEntry, p: TestPos) => {
  const st = entryOf(e, p)?.res?.st
  return st ? STATUS[st]() : ''
}
const fmtR = (r: number) => `${r > 0 ? '+' : r < 0 ? '−' : ''}${Math.abs(r).toFixed(2)}R`

function open(e: TestEntry) {
  openTestChart(e.id, e.title || e.ref.symbol)
}
function edit(e: TestEntry) {
  editId.value = e.id
  confirmDel.value = false
}
function remove() {
  removeTest(editId.value)
  editId.value = ''
}
</script>

<template>
  <section v-if="all.length" class="tj" data-test="scenes">
    <div class="tj-head-bar">
      <h3>{{ t('Сохранённые графики') }} <span class="muted">{{ all.length }}</span></h3>
      <input v-if="all.length > 4" v-model="query" class="field tj-search" :placeholder="t('найти: монета, название, описание')" :aria-label="t('Поиск по тестам')" />
    </div>
    <div v-if="tags.length" class="tj-tags">
      <button class="tagchip" :class="{ on: !tag }" @click="tag = ''">{{ t('Все') }}</button>
      <button v-for="x in tags" :key="x" class="tagchip" :class="{ on: tag === x }" @click="tag = tag === x ? '' : x">#{{ x }}</button>
    </div>
    <div class="tj-grid">
      <article v-for="e in list" :key="e.id" class="card tj-card">
        <button class="tj-shot" :title="t('Открыть на графике — так же, как сохранено')" @click="open(e)">
          <img v-if="shots[e.id]" :src="shots[e.id]" alt="" loading="lazy" />
          <span v-else class="tj-noshot"><Icon name="chart" :size="30" /></span>
          <span class="tj-open"><Icon name="expand" :size="16" /> {{ t('Открыть график') }}</span>
        </button>
        <div class="tj-body">
          <div class="tj-head">
            <b class="tj-title">{{ e.title || e.ref.symbol }}</b>
            <button class="btn sm" :title="t('Название, метки, описание')" :aria-label="t('Название, метки, описание')" @click="edit(e)"><Icon name="pencil" :size="15" /></button>
          </div>
          <div class="tj-line">
            <span>{{ [...new Set(e.list.map((p) => p.ref.symbol))].join(', ') || e.ref.symbol }}</span>
            <span v-if="e.list.length > 1" class="muted">{{ t('позиций: {n}', { n: e.list.length }) }}</span>
            <span v-if="entryResult(e).done" class="tj-res" :class="kind(e)">{{ fmtR(entryResult(e).r) }}</span>
          </div>
          <div v-if="e.list.length" class="tj-rows">
            <div v-for="p in e.list.slice(0, 4)" :key="p.id" class="tj-row">
              <span class="pill" :class="p.side">{{ p.side === 'long' ? 'Long' : 'Short' }}</span>
              <span>{{ fmtPrice(p.entry) }}</span>
              <span class="muted">R/R {{ rrOf(p).toFixed(2) }}</span>
              <span class="tj-st" :class="resOf(e, p) ? (resOf(e, p)!.r > 0 ? 'win' : resOf(e, p)!.r < 0 ? 'loss' : '') : ''">
                {{ statusOf(e, p) }}<template v-if="resOf(e, p)"> · {{ fmtR(resOf(e, p)!.r) }}</template>
              </span>
            </div>
            <span v-if="e.list.length > 4" class="muted tj-more">{{ t('…и ещё {n}', { n: e.list.length - 4 }) }}</span>
          </div>
          <p v-else class="muted tj-nopos">{{ t('Без позиции: только графики и разметка') }}</p>
          <p v-if="e.text" class="tj-text">{{ e.text }}</p>
          <div class="muted tj-meta">
            {{ fmtDate(e.list[0] ? e.list[0].t * 1000 : e.at, true) }}<template v-for="x in e.tags" :key="x"> · #{{ x }}</template>
          </div>
        </div>
      </article>
    </div>
    <p v-if="!list.length" class="muted">{{ t('Ничего не нашлось') }}</p>

    <JModal v-if="editing" :title="t('Запись журнала тестов')" :width="480" @close="editId = ''">
      <input class="field" maxlength="120" :value="editing.title" :placeholder="t('Название')" :aria-label="t('Название')" @change="patchTest(editing.id, { title: ($event.target as HTMLInputElement).value })" />
      <TagEditor :model-value="editing.tags" :suggestions="tags" @update:model-value="patchTest(editing.id, { tags: $event })" />
      <textarea class="field" rows="6" maxlength="8000" :value="editing.text" :placeholder="t('Что проверяли и что получилось')" :aria-label="t('Описание')" @change="patchTest(editing.id, { text: ($event.target as HTMLTextAreaElement).value })" />
      <div class="bar">
        <button class="btn primary" @click="(open(editing), (editId = ''))"><Icon name="chart" :size="16" /> {{ t('Открыть график') }}</button>
        <span class="grow" />
        <template v-if="confirmDel">
          <button class="btn sm danger" @click="remove">{{ t('Удалить') }}</button>
          <button class="btn sm" @click="confirmDel = false">{{ t('Отмена') }}</button>
        </template>
        <button v-else class="btn sm" :title="t('Удалить запись')" :aria-label="t('Удалить запись')" @click="confirmDel = true"><Icon name="trash" :size="16" /></button>
      </div>
    </JModal>
  </section>
</template>

<style>
.tj-head-bar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-wrap: wrap;
}
.tj-head-bar h3 {
  margin: 0;
  font-size: 15px;
}

.tj {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.tj-bar {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.tj-search {
  flex: 1;
  min-width: 160px;
  width: auto;
}
.tj-new {
  text-decoration: none;
}
.tj-seg {
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: 9px;
  background: var(--panel-2);
}
.tj-seg button {
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  color: var(--muted);
  font-size: 13px;
}
.tj-seg button.on {
  background: var(--panel);
  color: var(--text);
  box-shadow: 0 0 0 1px var(--border);
}
.tj-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.tj-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(290px, 1fr));
  gap: 12px;
}
.tj-card {
  padding: 0;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}
.tj-shot {
  position: relative;
  display: block;
  aspect-ratio: 16 / 9;
  background: var(--panel-2);
  overflow: hidden;
}
.tj-shot img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  object-position: center;
  display: block;
}
.tj-noshot {
  position: absolute;
  inset: 0;
  display: grid;
  place-items: center;
  color: var(--muted);
}
.tj-open {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: #fff;
  font-weight: 600;
  background: rgba(0, 0, 0, 0.45);
  opacity: 0;
  transition: opacity 0.12s;
}
.tj-shot:hover .tj-open,
.tj-shot:focus-visible .tj-open {
  opacity: 1;
}
.tj-body {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px 12px;
}
.tj-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.tj-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tj-line {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 13px;
}
.tj-res {
  margin-left: auto;
  font-weight: 600;
  color: var(--muted);
}
.tj-res.win {
  color: var(--up);
}
.tj-res.loss {
  color: var(--down);
}
.tj-rows {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.tj-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
}
.tj-st {
  margin-left: auto;
  color: var(--muted);
}
.tj-st.win {
  color: var(--up);
}
.tj-st.loss {
  color: var(--down);
}
.tj-more {
  font-size: 11.5px;
}
.tj-nopos,
.tj-text {
  margin: 0;
  font-size: 12.5px;
}
.tj-text {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
  white-space: pre-line;
  line-height: 1.4;
}
.tj-meta {
  font-size: 11.5px;
}
.tj-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  padding: 40px 24px;
  text-align: center;
}
.tj-empty h3 {
  margin: 0;
}
.tj-empty p {
  margin: 0;
  max-width: 560px;
  line-height: 1.5;
}
.tj-empty .btn {
  text-decoration: none;
}
</style>
