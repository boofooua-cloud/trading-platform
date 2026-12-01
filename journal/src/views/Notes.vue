<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import TagEditor from '../components/TagEditor.vue'
import { fmtDate } from '../lib/format'
import { t } from '../lib/i18n'
import { addFreeNote, freeNotes, removeFreeNote } from '../store/extras'

/** Заметки, не привязанные к сделке: планы, правила, разборы. Слева список, справа — текст */
const query = ref('')
const tag = ref('')
const activeId = ref('')
const confirmDel = ref(false)

const all = computed(() => Object.values(freeNotes).sort((a, b) => b.at - a.at))
const tags = computed(() => {
  const count = new Map<string, number>()
  for (const n of all.value) for (const x of n.tags) count.set(x, (count.get(x) ?? 0) + 1)
  return [...count].sort((a, b) => b[1] - a[1]).map(([x]) => x)
})
const list = computed(() => {
  const q = query.value.trim().toLowerCase()
  return all.value.filter((n) => (!tag.value || n.tags.includes(tag.value)) && (!q || n.title.toLowerCase().includes(q) || n.text.toLowerCase().includes(q)))
})
const active = computed(() => freeNotes[activeId.value])
watch(
  list,
  (l) => {
    if (!active.value && l.length && window.innerWidth >= 900) activeId.value = l[0].id
  },
  { immediate: true },
)

function create() {
  activeId.value = addFreeNote().id
  confirmDel.value = false
}
function remove() {
  removeFreeNote(activeId.value)
  activeId.value = ''
  confirmDel.value = false
}
const iso = (ms: number) => {
  const d = new Date(ms)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
function setDate(v: string) {
  if (!v || !active.value) return
  const [y, m, d] = v.split('-').map(Number)
  active.value.at = new Date(y, m - 1, d, 12).getTime()
}
const preview = (text: string) => text.replace(/\s+/g, ' ').slice(0, 90)
</script>

<template>
  <div class="nt" :class="{ editing: !!active }">
    <aside class="card nt-list">
      <div class="bar">
        <input v-model="query" class="field nt-search" :placeholder="t('найти в заметках')" :aria-label="t('Поиск по заметкам')" />
        <button class="btn primary" @click="create"><Icon name="plus" :size="16" /> {{ t('Заметка') }}</button>
      </div>
      <div v-if="tags.length" class="nt-tags">
        <button class="tagchip" :class="{ on: !tag }" @click="tag = ''">{{ t('Все') }}</button>
        <button v-for="x in tags" :key="x" class="tagchip" :class="{ on: tag === x }" @click="tag = tag === x ? '' : x">#{{ x }}</button>
      </div>
      <div class="nt-items scroll">
        <button v-for="n in list" :key="n.id" class="nt-item" :class="{ on: n.id === activeId }" @click="((activeId = n.id), (confirmDel = false))">
          <b>{{ n.title || t('Без названия') }}</b>
          <span class="muted nt-prev">{{ preview(n.text) || t('пусто') }}</span>
          <span class="muted nt-meta">{{ fmtDate(n.at, true) }}<template v-for="x in n.tags" :key="x"> · #{{ x }}</template></span>
        </button>
        <p v-if="!list.length" class="muted none">{{ all.length ? t('Ничего не нашлось') : t('Заметок пока нет. Запишите план на неделю, правила входа или разбор ошибки.') }}</p>
      </div>
    </aside>

    <section v-if="active" class="card nt-edit">
      <div class="bar">
        <button class="btn sm nt-back" :aria-label="t('К списку')" @click="activeId = ''"><Icon name="prev" :size="16" /></button>
        <input v-model="active.title" class="field nt-title" maxlength="120" :placeholder="t('Название')" />
        <input class="field nt-date" type="date" :value="iso(active.at)" :aria-label="t('Дата заметки')" @change="setDate(($event.target as HTMLInputElement).value)" />
        <template v-if="confirmDel">
          <button class="btn sm danger" @click="remove">{{ t('Удалить') }}</button>
          <button class="btn sm" @click="confirmDel = false">{{ t('Отмена') }}</button>
        </template>
        <button v-else class="btn sm" :title="t('Удалить заметку')" :aria-label="t('Удалить заметку')" @click="confirmDel = true"><Icon name="trash" :size="16" /></button>
      </div>
      <TagEditor v-model="active.tags" :suggestions="tags" />
      <textarea v-model="active.text" class="field nt-text" maxlength="20000" :placeholder="t('Текст заметки')" />
    </section>
    <section v-else class="card nt-edit nt-none">
      <Icon name="note" :size="28" />
      <p class="muted">{{ t('Выберите заметку слева или создайте новую.') }}</p>
    </section>
  </div>
</template>

<style>
.nt {
  display: grid;
  grid-template-columns: minmax(260px, 340px) minmax(0, 1fr);
  gap: 12px;
  height: calc(100vh - 110px);
  min-height: 420px;
}
.nt-list,
.nt-edit {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-height: 0;
}
.nt-search {
  flex: 1;
  min-width: 0;
  width: auto;
}
.nt-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.nt-items {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 0 -6px;
}
.nt-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 10px;
  border-radius: 9px;
  text-align: left;
  flex: none;
}
.nt-item:hover {
  background: var(--hover);
}
.nt-item.on {
  background: var(--sel-bg);
}
.nt-prev {
  font-size: 12.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.nt-meta {
  font-size: 11.5px;
}
.nt-title {
  flex: 1;
  min-width: 0;
  width: auto;
  font-weight: 600;
}
.nt-date {
  width: 150px;
}
.nt-text {
  flex: 1;
  min-height: 160px;
  resize: none;
}
.nt-none {
  align-items: center;
  justify-content: center;
  text-align: center;
}
.nt-back {
  display: none;
}
@media (max-width: 899px) {
  .nt {
    grid-template-columns: minmax(0, 1fr);
    height: auto;
  }
  .nt.editing .nt-list,
  .nt:not(.editing) .nt-edit {
    display: none;
  }
  .nt-back {
    display: inline-flex;
  }
  .nt-text {
    min-height: 50vh;
  }
  .nt-items {
    max-height: none;
  }
}
</style>
