<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import { CATEGORIES, PRESETS, fromPreset, newId, widgetTitle, type CatId, type WidgetDef } from '../lib/catalog'
import { t } from '../lib/i18n'
import type { Board } from '../store/boards'
import type { BoardData } from '../store/view'
import JModal from './JModal.vue'
import WidgetCard from './WidgetCard.vue'
import WidgetForm from './WidgetForm.vue'

/**
 * Каталог виджетов: слева разделы и поиск, посередине список, справа — живой просмотр на ваших
 * данных. «Свой виджет» собирается из показателя, разреза и вида.
 */
const props = defineProps<{ board: Board; data: BoardData; symbols: string[] }>()
const emit = defineEmits<{ add: [w: WidgetDef]; close: [] }>()

const cat = ref<CatId | 'all' | 'custom'>('all')
const query = ref('')
const picked = ref(PRESETS[0].id)
const custom = reactive<WidgetDef>({ id: newId(), metric: 'net', dim: 'symbol', view: 'rows', limit: 8, w: 4, h: 5 })

const counts = computed(() => {
  const out: Record<string, number> = { all: PRESETS.length }
  for (const p of PRESETS) out[p.cat] = (out[p.cat] ?? 0) + 1
  return out
})
const list = computed(() => {
  const q = query.value.trim().toLowerCase()
  return PRESETS.filter((p) => (q ? p.title().toLowerCase().includes(q) : cat.value === 'all' || p.cat === cat.value))
})
watch(list, (l) => {
  if (l.length && !l.some((p) => p.id === picked.value)) picked.value = l[0].id
})

const preview = computed<WidgetDef>(() => (cat.value === 'custom' ? custom : fromPreset(picked.value)))
/** высота просмотра — как у виджета на доске, но не выше окна */
const previewH = computed(() => Math.min(330, Math.max(120, preview.value.h * 64)))

function add() {
  emit('add', cat.value === 'custom' ? { ...JSON.parse(JSON.stringify(custom)), id: newId() } : fromPreset(picked.value))
}
</script>

<template>
  <JModal :title="t('Добавить виджет')" :width="980" @close="emit('close')">
    <div class="aw">
      <nav class="aw-cats">
        <button class="menu-item" :class="{ on: cat === 'all' && !query }" @click="((cat = 'all'), (query = ''))">{{ t('Все виджеты') }} <span class="muted aw-n">{{ counts.all }}</span></button>
        <button v-for="c in CATEGORIES" :key="c.id" class="menu-item" :class="{ on: cat === c.id && !query }" @click="((cat = c.id), (query = ''))">
          {{ c.label() }} <span class="muted aw-n">{{ counts[c.id] ?? 0 }}</span>
        </button>
        <div class="menu-sep" />
        <button class="menu-item" :class="{ on: cat === 'custom' }" @click="((cat = 'custom'), (query = ''))"><Icon name="sliders" :size="16" /> {{ t('Свой виджет') }}</button>
      </nav>

      <div v-if="cat !== 'custom'" class="aw-list">
        <div class="aw-search">
          <Icon name="search" :size="16" />
          <input v-model="query" class="field" :placeholder="t('найти виджет')" :aria-label="t('Поиск виджета')" />
        </div>
        <div class="aw-items scroll">
          <button v-for="p in list" :key="p.id" class="menu-item" :class="{ on: picked === p.id }" @click="picked = p.id" @dblclick="add">{{ p.title() }}</button>
          <p v-if="!list.length" class="muted aw-none">{{ t('Ничего не нашлось') }}</p>
        </div>
      </div>
      <div v-else class="aw-list aw-form scroll">
        <WidgetForm :widget="custom" :symbols="symbols" />
      </div>

      <div class="aw-preview">
        <div class="muted aw-cap">{{ t('Так он будет выглядеть на ваших данных') }}</div>
        <div class="aw-frame" :style="{ height: previewH + 'px' }">
          <WidgetCard :key="cat === 'custom' ? 'custom' : picked" :board="board" :data="data" :widget="preview" preview />
        </div>
        <button class="btn primary aw-add" @click="add"><Icon name="plus" :size="18" /> {{ t('Добавить «{name}»', { name: widgetTitle(preview) }) }}</button>
      </div>
    </div>
  </JModal>
</template>

<style>
.aw {
  display: grid;
  grid-template-columns: 210px minmax(0, 1fr) minmax(0, 1.2fr);
  gap: 14px;
  min-height: 440px;
}
.aw-cats {
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.aw-cats .menu-item {
  justify-content: flex-start;
}
.aw-n {
  margin-left: auto;
  font-size: 12px;
}
.aw-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-height: 0;
  max-height: 60vh;
}
.aw-search {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--muted);
}
.aw-items {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.aw-items .menu-item {
  white-space: normal;
  height: auto;
  min-height: 32px;
  padding: 6px 10px;
  line-height: 1.3;
  flex: none;
}
.aw-none {
  margin: 20px 0;
  text-align: center;
}
.aw-preview {
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
}
.aw-cap {
  font-size: 12px;
}
.aw-frame {
  flex: none;
}
.aw-add {
  height: 40px;
  align-self: stretch;
  white-space: normal;
  line-height: 1.2;
}
@media (max-width: 860px) {
  .aw {
    grid-template-columns: 1fr;
    min-height: 0;
  }
  .aw-cats {
    flex-direction: row;
    flex-wrap: wrap;
    gap: 4px;
  }
  .aw-cats .menu-item {
    width: auto;
    border: 1px solid var(--border);
  }
  .aw-cats .menu-sep {
    display: none;
  }
  .aw-n {
    margin-left: 6px;
  }
  .aw-list {
    max-height: 32vh;
  }
}
</style>
