<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import Icon from './Icon.vue'
import Modal from './Modal.vue'
import { toast } from '../stores/app'
import { defaultServerUrl, disconnect, errorText, prepareLink, sendTest, serverUrl, setServerUrl, stopLinkPolling, telegram, telegramOn } from '../stores/telegram'
import { REPO_URL } from '../lib/github'
import { locale, t } from '../lib/i18n'

// Уведомления в Telegram: подключение устройства к боту сервера уведомлений, проверка, отключение, свой сервер.
const emit = defineEmits<{ close: [] }>()

const clicked = ref(false)
const showServer = ref(!defaultServerUrl)
const urlText = ref(telegram.url)
const busy = ref(false)
const helpUrl = REPO_URL + '/tree/HEAD/server/alerts'

onMounted(() => {
  if (serverUrl.value && !telegram.token) prepareLink()
})
onBeforeUnmount(stopLinkPolling)

const synced = computed(() => (telegram.syncedAt ? new Date(telegram.syncedAt).toLocaleTimeString(locale()) : ''))
const rejectedCount = computed(() => Object.keys(telegram.rejected).length)

async function test() {
  busy.value = true
  if (await sendTest()) toast(t('Тестовое сообщение отправлено в Telegram'))
  busy.value = false
}
async function off() {
  if (!confirm(t('Отключить уведомления в Telegram на этом устройстве?'))) return
  await disconnect()
  clicked.value = false
  prepareLink()
}
function saveUrl() {
  if (!setServerUrl(urlText.value)) return toast(t('Нужен адрес вида https://…'), 'error')
  urlText.value = telegram.url
  toast(t('Адрес сервера сохранён'))
  if (serverUrl.value && !telegram.token) prepareLink()
}
</script>

<template>
  <Modal :title="t('Уведомления в Telegram')" :width="460" @close="emit('close')">
    <div class="tg">
      <p class="muted">{{ t('Оповещения придут в Telegram, даже когда терминал закрыт: за ценой следит сервер уведомлений.') }}</p>

      <template v-if="!serverUrl">
        <p class="warn">{{ t('Сервер уведомлений не задан. Укажите адрес своего сервера ниже.') }}</p>
      </template>

      <template v-else-if="telegramOn">
        <p class="ok"><Icon name="check" :size="16" />{{ t('Подключено') }}</p>
        <p v-if="telegram.error" class="down">{{ errorText(telegram.error) }}</p>
        <p v-else-if="synced" class="muted small">{{ t('Оповещения переданы серверу в {time}', { time: synced }) }}</p>
        <p v-if="rejectedCount" class="down small">{{ t('Сервер не принял оповещений: {n} — они отмечены в списке', { n: rejectedCount }) }}</p>
        <div class="row">
          <button class="btn" :disabled="busy" @click="test">{{ t('Тестовое сообщение') }}</button>
          <button class="btn" @click="off">{{ t('Отключить') }}</button>
        </div>
      </template>

      <template v-else>
        <a v-if="telegram.link" class="btn primary big" :href="telegram.link" target="_blank" rel="noopener" @click="clicked = true">
          <Icon name="external" :size="16" />{{ t('Подключить Telegram') }}
        </a>
        <button v-else class="btn primary big" disabled>{{ telegram.linking ? t('Готовлю ссылку…') : t('Подключить Telegram') }}</button>
        <p v-if="telegram.error" class="down">
          {{ errorText(telegram.error) }}
          <button class="link" @click="prepareLink">{{ t('Повторить') }}</button>
        </p>
        <p v-else-if="clicked" class="muted">{{ t('Нажмите «Start» в боте — подключение появится здесь само.') }}</p>
        <p v-else class="muted small">{{ t('Откроется бот в Telegram: нажмите в нём «Start». Регистрация не нужна.') }}</p>
      </template>

      <p class="muted small">{{ t('На сервер уходят только оповещения: биржа, монета, цена и направление.') }}</p>

      <details :open="showServer">
        <summary class="muted small">{{ t('Свой сервер') }}</summary>
        <form class="row" @submit.prevent="saveUrl">
          <input v-model="urlText" class="field grow" :placeholder="defaultServerUrl || 'https://…'" autocomplete="off" spellcheck="false" />
          <button class="btn" type="submit">{{ t('Сохранить') }}</button>
        </form>
        <p class="muted small">
          {{ t('Сервер можно поднять самому: небольшая программа и бот Telegram.') }}
          <a :href="helpUrl" target="_blank" rel="noopener">{{ t('Инструкция') }}</a>
        </p>
      </details>
    </div>
  </Modal>
</template>

<style scoped>
.tg {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 16px 16px;
}
.tg p {
  margin: 0;
}
.small {
  font-size: 12px;
}
.row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}
.grow {
  flex: 1;
  min-width: 0;
}
.big {
  justify-content: center;
  gap: 8px;
  padding: 10px 14px;
  text-decoration: none;
}
.ok {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--up);
  font-weight: 600;
}
.warn {
  color: var(--warn);
}
.link {
  color: var(--accent);
  text-decoration: underline;
}
details form {
  margin: 8px 0 6px;
}
summary {
  cursor: pointer;
}
</style>
