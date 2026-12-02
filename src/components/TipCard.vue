<script setup lang="ts">
import { computed } from 'vue'
import Icon from './Icon.vue'
import { app, isPhone, toast } from '../stores/app'
import { closeTip, currentTip, holdTip, setTipsEnabled, stepTip, tipPlace, tips } from '../stores/tips'
import { parseKeys } from '../lib/hotkeys'
import { t } from '../lib/i18n'

// Подсказка дня: небольшая карточка в углу, а не окно — графику и клавишам она не мешает,
// фокус не забирает. Правила показа — в stores/tips.ts, сами подсказки — в lib/tips.ts.
const tip = currentTip
// слова в {скобках} — действие мышью, а не клавиша: переводятся при показе, как в справке по клавишам
const keys = computed(() => (tip.value?.keys ? parseKeys(tip.value.keys).map((alt) => alt.map((p) => (p.key ? p : { ...p, text: t(p.text) }))) : []))

function watchVideo() {
  app.tutorialChapter = tip.value?.chapter ?? null
  app.tutorialOpen = true
  closeTip()
}

function turnOff() {
  setTipsEnabled(false)
  closeTip()
  toast(isPhone.value ? t('Подсказки дня выключены. Вернуть их можно в меню «Ещё» — «Подсказка дня»') : t('Подсказки дня выключены. Вернуть их можно лампочкой на верхней панели'), 'info', 6000)
}
</script>

<template>
  <aside v-if="tip" class="tip" :class="{ phone: isPhone }" role="complementary" :aria-label="t('Подсказка дня')" @pointerenter="holdTip(true)" @pointerleave="holdTip(false)" @focusin="holdTip(true)" @focusout="holdTip(false)">
    <header>
      <span class="ico"><Icon :name="tip.icon" :size="16" /></span>
      <span class="label">{{ t('Подсказка дня') }}</span>
      <span class="place">{{ tipPlace.n }} / {{ tipPlace.of }}</span>
      <button class="btn sm" :title="t('Предыдущая подсказка')" :aria-label="t('Предыдущая подсказка')" @click="stepTip(-1)"><Icon name="prev" :size="16" /></button>
      <button class="btn sm" :title="t('Следующая подсказка')" :aria-label="t('Следующая подсказка')" @click="stepTip(1)"><Icon name="next" :size="16" /></button>
      <button class="btn sm" :title="t('Закрыть')" :aria-label="t('Закрыть')" @click="closeTip"><Icon name="x" :size="16" /></button>
    </header>
    <!-- текст меняется при листании: объявляем его для экранного диктора -->
    <div :key="tip.id" class="tip-body" aria-live="polite">
      <h3>{{ t(tip.title) }}</h3>
      <p>{{ t(tip.text) }}</p>
      <div v-if="keys.length" class="keys">
        <template v-for="(alt, ai) in keys" :key="ai">
          <i v-if="ai" class="or">{{ t('или') }}</i>
          <span class="combo">
            <template v-for="(p, pi) in alt" :key="pi">
              <i v-if="pi && p.key && alt[pi - 1].key" class="plus">+</i>
              <kbd v-if="p.key">{{ p.text }}</kbd>
              <span v-else class="act">{{ p.text }}</span>
            </template>
          </span>
        </template>
      </div>
    </div>
    <footer>
      <button class="link" @click="watchVideo"><Icon name="play" :size="15" />{{ tip.chapter != null ? t('Показать в видео') : t('Открыть обучение') }}</button>
      <button v-if="tips.enabled" class="link quiet" :title="t('Карточка перестанет появляться сама. Подсказки останутся под лампочкой')" @click="turnOff">{{ t('Не показывать') }}</button>
      <button v-else class="link quiet" :title="t('Раз в день карточка будет появляться сама')" @click="setTipsEnabled(true)">{{ t('Показывать каждый день') }}</button>
    </footer>
  </aside>
</template>

<style scoped>
.tip {
  position: fixed;
  /* левее — панель инструментов рисования, ниже — шкала времени */
  left: calc(var(--ctl) + 24px);
  bottom: 44px;
  z-index: 40;
  width: min(360px, calc(100vw - 24px));
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 8px 8px 10px 12px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--panel);
  box-shadow: var(--shadow);
}
/* телефон: над нижней навигацией и полосой монет */
.tip.phone {
  left: calc(8px + env(safe-area-inset-left));
  right: calc(8px + env(safe-area-inset-right));
  bottom: calc(96px + env(safe-area-inset-bottom));
  width: auto;
}
@media (max-height: 499px) {
  .tip.phone {
    left: auto;
    bottom: 8px;
    width: min(360px, calc(100vw - 80px));
  }
}
header {
  display: flex;
  align-items: center;
  gap: 2px;
}
.ico {
  display: grid;
  place-items: center;
  width: 26px;
  height: 26px;
  margin-right: 6px;
  border-radius: 8px;
  background: var(--accent-soft);
  color: var(--accent);
  flex: none;
}
.label {
  flex: 1;
  min-width: 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.place {
  margin-right: 4px;
  font-size: 11px;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.tip-body {
  padding-right: 4px;
}
h3 {
  margin: 0 0 4px;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.3;
}
p {
  margin: 0;
  font-size: 13px;
  line-height: 1.45;
  color: var(--text);
  user-select: text;
}
.keys {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  margin-top: 8px;
}
.combo {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-wrap: wrap;
}
kbd {
  display: inline-block;
  min-width: 24px;
  padding: 2px 7px;
  font: 600 12px/1.4 var(--font);
  text-align: center;
  color: var(--text);
  background: var(--bg);
  border: 1px solid var(--border);
  border-bottom-width: 2.5px;
  border-radius: 6px;
  white-space: nowrap;
}
.act {
  padding: 2px 8px;
  font-size: 12px;
  border-radius: 999px;
  background: var(--accent-soft);
  color: var(--accent);
  white-space: nowrap;
}
.plus,
.or {
  font-style: normal;
  font-size: 11px;
  color: var(--muted);
}
.or {
  margin: 0 2px;
}
footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-right: 4px;
}
.link {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 0;
  font-size: 12px;
  font-weight: 600;
  color: var(--accent);
}
.link:hover {
  text-decoration: underline;
}
.link.quiet {
  font-weight: 400;
  color: var(--muted);
}
</style>

<style>
/* появление и уход карточки (Transition в App.vue) */
.tip-enter-active,
.tip-leave-active {
  transition:
    opacity 0.22s,
    transform 0.22s;
}
.tip-enter-from,
.tip-leave-to {
  opacity: 0;
  transform: translateY(8px);
}
@media (prefers-reduced-motion: reduce) {
  .tip-enter-active,
  .tip-leave-active {
    transition: none;
  }
}
</style>
