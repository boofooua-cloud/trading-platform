<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import Icon from './Icon.vue'
import Modal from './Modal.vue'
import { toast } from '../stores/app'
import {
  defaultServerUrl,
  disablePush,
  disconnectTelegram,
  enablePush,
  errorText,
  notify,
  notifyOn,
  prepareLink,
  pushSupport,
  refreshStatus,
  sendTest,
  serverUrl,
  setServerUrl,
  stopLinkPolling,
} from '../stores/notify'
import { REPO_URL } from '../lib/github'
import { locale, t } from '../lib/i18n'

// Уведомления при закрытом терминале: Telegram и пуш-уведомления этого браузера, проверка, свой сервер.
const emit = defineEmits<{ close: [] }>()

const clicked = ref(false)
const showServer = ref(!defaultServerUrl)
const urlText = ref(notify.url)
const busy = ref(false)
const helpUrl = REPO_URL + '/tree/HEAD/server/alerts'

onMounted(async () => {
  await refreshStatus()
  if (serverUrl.value && !notify.telegram) prepareLink()
})
onBeforeUnmount(stopLinkPolling)

const synced = computed(() => (notify.syncedAt ? new Date(notify.syncedAt).toLocaleTimeString(locale()) : ''))
const rejectedCount = computed(() => Object.keys(notify.rejected).length)
const denied = computed(() => pushSupport === 'ok' && typeof Notification !== 'undefined' && Notification.permission === 'denied')

async function test() {
  busy.value = true
  if (await sendTest()) toast(t('Проверочное уведомление отправлено'))
  busy.value = false
}
async function offTelegram() {
  if (!confirm(t('Отключить Telegram на этом устройстве?'))) return
  await disconnectTelegram()
  clicked.value = false
  prepareLink()
}
function saveUrl() {
  if (!setServerUrl(urlText.value)) return toast(t('Нужен адрес вида https://…'), 'error')
  urlText.value = notify.url
  toast(t('Адрес сервера сохранён'))
  if (serverUrl.value && !notify.telegram) prepareLink()
}
</script>

<template>
  <Modal :title="t('Уведомления при закрытом терминале')" :width="480" @close="emit('close')">
    <div class="nd">
      <p class="muted">{{ t('За ценой следит сервер уведомлений: оповещения придут, даже когда терминал закрыт.') }}</p>
      <p v-if="!serverUrl" class="warn">{{ t('Сервер уведомлений не задан. Укажите адрес своего сервера ниже.') }}</p>

      <template v-else>
        <section>
          <h3>Telegram</h3>
          <template v-if="notify.telegram">
            <p class="ok"><Icon name="check" :size="16" />{{ t('Подключено') }}</p>
            <div class="row">
              <button class="btn" @click="offTelegram">{{ t('Отключить') }}</button>
            </div>
          </template>
          <template v-else>
            <a v-if="notify.link" class="btn primary big" :href="notify.link" target="_blank" rel="noopener" @click="clicked = true">
              <Icon name="external" :size="16" />{{ t('Подключить Telegram') }}
            </a>
            <button v-else class="btn primary big" disabled>{{ notify.linking ? t('Готовлю ссылку…') : t('Подключить Telegram') }}</button>
            <p v-if="clicked" class="muted">{{ t('Нажмите «Start» в боте — подключение появится здесь само.') }}</p>
            <p v-else class="muted small">{{ t('Откроется бот в Telegram: нажмите в нём «Start». Регистрация не нужна.') }}</p>
          </template>
        </section>

        <section>
          <h3>{{ t('Пуш-уведомления на этом устройстве') }}</h3>
          <p v-if="pushSupport === 'ios_install'" class="muted small">
            {{ t('На iPhone и iPad пуш-уведомления работают, только если терминал добавлен на экран «Домой»: «Поделиться» → «На экран „Домой“», затем откройте его оттуда.') }}
          </p>
          <p v-else-if="pushSupport === 'none'" class="muted small">{{ t('Этот браузер не поддерживает пуш-уведомления.') }}</p>
          <template v-else-if="notify.push">
            <p class="ok"><Icon name="check" :size="16" />{{ t('Включены') }}</p>
            <div class="row">
              <button class="btn" :disabled="notify.pushBusy" @click="disablePush">{{ t('Выключить') }}</button>
            </div>
          </template>
          <template v-else>
            <button class="btn big" :disabled="notify.pushBusy || denied" @click="enablePush">
              <Icon name="bellRing" :size="16" />{{ notify.pushBusy ? t('Включаю…') : t('Включить пуш-уведомления') }}
            </button>
            <p v-if="denied" class="down small">{{ t('Уведомления для сайта запрещены в настройках браузера — разрешите их там.') }}</p>
            <p v-else class="muted small">{{ t('На компьютере придут, пока запущен браузер; на Android — даже когда он закрыт.') }}</p>
          </template>
        </section>

        <p v-if="notify.error" class="down">
          {{ errorText(notify.error) }}
          <button v-if="!notify.telegram && !notify.link" class="link" @click="prepareLink">{{ t('Повторить') }}</button>
        </p>

        <template v-if="notifyOn">
          <p v-if="synced" class="muted small">{{ t('Оповещения переданы серверу в {time}', { time: synced }) }}</p>
          <p v-if="rejectedCount" class="down small">{{ t('Сервер не принял оповещений: {n} — они отмечены в списке', { n: rejectedCount }) }}</p>
          <div class="row">
            <button class="btn" :disabled="busy" @click="test">{{ t('Проверить: прислать уведомление') }}</button>
          </div>
        </template>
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
.nd {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 16px 16px;
}
.nd p {
  margin: 0;
}
section {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
}
h3 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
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
