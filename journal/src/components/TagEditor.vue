<script setup lang="ts">
import { computed, ref } from 'vue'
import Icon from '../../../src/components/Icon.vue'
import { t } from '../lib/i18n'

/** Набор меток: выбранные, поле для новой и подсказки из уже использованных */
const props = defineProps<{ modelValue: string[]; suggestions: string[]; placeholder?: string; hash?: boolean }>()
const emit = defineEmits<{ 'update:modelValue': [v: string[]] }>()
const input = ref('')

function add(raw = input.value) {
  const tag = raw.replace(/^#/, '').trim().slice(0, 32)
  input.value = ''
  if (!tag || props.modelValue.includes(tag)) return
  emit('update:modelValue', [...props.modelValue, tag])
}
const remove = (tag: string) => emit('update:modelValue', props.modelValue.filter((x) => x !== tag))
const hints = computed(() => props.suggestions.filter((x) => !props.modelValue.includes(x)).slice(0, 10))
const mark = computed(() => (props.hash === false ? '' : '#'))
</script>

<template>
  <div class="te">
    <div class="te-row">
      <button v-for="tag in modelValue" :key="tag" class="tagchip on" :title="t('Убрать метку')" @click="remove(tag)">{{ mark }}{{ tag }} <Icon name="x" :size="12" /></button>
      <input v-model="input" class="field te-in" maxlength="32" :placeholder="placeholder ?? t('новая метка')" :aria-label="placeholder ?? t('Новая метка')" @keydown.enter.prevent="add()" @blur="add()" />
    </div>
    <div v-if="hints.length" class="te-row">
      <button v-for="tag in hints" :key="tag" class="tagchip" @click="add(tag)">{{ mark }}{{ tag }}</button>
    </div>
  </div>
</template>

<style>
.te {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.te-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  align-items: center;
}
.te-in {
  width: 140px;
  height: 26px;
  font-size: 12px;
  border-radius: 13px;
}
</style>
