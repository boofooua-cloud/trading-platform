<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import Icon from '../../src/components/Icon.vue'
import { load, save } from '../../src/lib/storage'
import { onWake } from '../../src/lib/wake'
import SyncDialog from './components/SyncDialog.vue'
import TipCard from './components/TipCard.vue'
import AccountChips from './components/AccountChips.vue'
import Popover from './components/Popover.vue'
import TradeDrawer from './components/TradeDrawer.vue'
import { i18n, plural, t } from './lib/i18n'
import { boards, initBoards } from './store/boards'
import { startBridgeConfig } from './store/bridgeConfig'
import { initExtras } from './store/extras'
import { pollCollector, refreshServer, startCollector } from './store/collector'
import { init, pollNow, prefs, setDemo, refresh, state } from './store/journal'
import { cloud, startSync } from './store/sync'
import { startTests } from './store/testbooks'
import { startTips, tips, toggleTips } from './store/tips'
import { accountOf, shownAccounts, tvxHome, ui, type Tab } from './store/view'
import Accounts from './views/Accounts.vue'
import Board from './views/Board.vue'
import Journal from './views/Journal.vue'
import Notes from './views/Notes.vue'
import Risk from './views/Risk.vue'
import Tests from './views/Tests.vue'
import Trades from './views/Trades.vue'

const TABS: { id: Tab; label: () => string; icon: string }[] = [
  { id: 'board', label: () => t('Сводка'), icon: 'dashboard' },
  { id: 'trades', label: () => t('Сделки'), icon: 'list' },
  { id: 'journal', label: () => t('Журнал'), icon: 'columns' },
  { id: 'risk', label: () => t('Риск'), icon: 'gauge' },
  { id: 'tests', label: () => t('Тесты'), icon: 'flask' },
  { id: 'notes', label: () => t('Заметки'), icon: 'note' },
  { id: 'accounts', label: () => t('Счета'), icon: 'lock' },
]
/** в нижней панели телефона — пять разделов; «Счета» и «Тесты» там открываются значками в шапке */
const PHONE_TABS = TABS.filter((x) => x.id !== 'accounts' && x.id !== 'tests')

// ---------- тема: по умолчанию как в tvx, переключается отдельно ----------

type Theme = 'dark' | 'light'
const systemTheme = (): Theme => (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
const savedTheme = load<string>('j:theme', '') || load<{ themePref?: string }>('app', {}).themePref
const theme = ref<Theme>(savedTheme === 'dark' || savedTheme === 'light' ? savedTheme : systemTheme())
watch(
  theme,
  (v) => {
    document.documentElement.dataset.theme = v
    document.querySelector('meta[name=theme-color]')?.setAttribute('content', v === 'dark' ? '#0f1217' : '#ffffff')
  },
  { immediate: true },
)
function toggleTheme() {
  theme.value = theme.value === 'dark' ? 'light' : 'dark'
  save('j:theme', theme.value)
}

// ---------- раздел в адресе ----------

function fromHash() {
  const h = location.hash
  if (h.startsWith('#sync=')) {
    ui.syncCode = h.slice(6)
    ui.syncOpen = true
    history.replaceState(null, '', location.pathname)
    return
  }
  const id = h.replace(/^#\/?/, '')
  if (TABS.some((x) => x.id === id)) ui.tab = id as Tab
}
watch(
  () => ui.tab,
  (tab) => {
    const want = tab === 'board' ? location.pathname : '#/' + tab
    if ((location.hash || location.pathname) !== want) history.replaceState(null, '', want)
    document.querySelector('.main')?.scrollTo({ top: 0 })
  },
)

// ---------- обновление ----------

const busy = computed(() => Object.values(state.jobs).some((j) => j.busy))
const canRefresh = computed(() => (state.bridge === 'ready' && state.accounts.some((a) => a.local)) || state.accounts.some((a) => a.server))
/** Догрузить сейчас у обоих источников: у моста и у сборщика на сервере */
const refreshAll = () => {
  void refresh()
  void refreshServer()
}
const failed = computed(() => state.accounts.some((a) => state.jobs[a.id]?.error))

onMounted(async () => {
  fromHash()
  window.addEventListener('hashchange', fromHash)
  // доски и настройки поднимаются до синхронизации: она сразу сверяет их с другими устройствами
  await Promise.all([init(), initBoards(), initExtras()])
  startTests()
  startSync()
  startBridgeConfig()
  void startCollector()
  startTips()
  // историю догружает мост, по своему расписанию; журнал лишь чаще спрашивает его, когда на него смотрят
  onWake(() => {
    ui.now = Date.now()
    pollNow()
    pollCollector()
  })
  setInterval(() => (ui.now = Date.now()), 60_000)
})

const empty = computed(() => state.ready && !state.accounts.length)
/** разделы, которым нужны сделки: без счетов вместо них — приветствие */
const dataTab = computed(() => ui.tab !== 'accounts' && ui.tab !== 'notes' && ui.tab !== 'tests')

// ---------- с чем работаем: счета и журналы тестов ----------

/** Подпись кнопки выбора: название единственного источника либо их число */
const sourceLabel = computed(() => {
  const ids = shownAccounts.value
  if (ids.length === 1) return accountOf(ids[0])?.label ?? ''
  const tests = ids.filter((id) => accountOf(id)?.test).length
  const real = ids.length - tests
  return [real ? plural(real, ['счёт', 'счёта', 'счетов'], ['account', 'accounts']) : '', tests ? plural(tests, ['тест', 'теста', 'тестов'], ['test', 'tests']) : ''].filter(Boolean).join(' + ')
})
const onlyTests = computed(() => shownAccounts.value.length > 0 && shownAccounts.value.every((id) => accountOf(id)?.test))
const loaded = computed(() => state.ready && boards.loaded)
</script>

<template>
  <div class="app">
    <header class="top">
      <a class="brand" :href="tvxHome()" :title="t('Открыть терминал tvx')">
        <img src="/icon.svg" width="26" height="26" alt="" />
        <span class="brand-name">tvx <span class="muted">{{ t('журнал') }}</span></span>
      </a>
      <nav class="tabs" :aria-label="t('Разделы')">
        <button v-for="x in TABS" :key="x.id" class="tab" :class="{ on: ui.tab === x.id }" @click="ui.tab = x.id">
          <Icon :name="x.icon" :size="18" /><span>{{ x.label() }}</span>
          <i v-if="x.id === 'accounts' && failed" class="dot-warn" />
        </button>
      </nav>
      <span class="grow" />
      <Popover v-if="state.accounts.length > 1 && dataTab" align="right">
        <template #button="{ toggle }">
          <button class="btn src-btn" :class="{ test: onlyTests }" data-test="sources" :title="t('С чем работаем: счета и журналы тестов')" @click="toggle">
            <Icon :name="onlyTests ? 'flask' : 'layers'" :size="16" /><span>{{ sourceLabel }}</span><Icon name="chevron" :size="14" />
          </button>
        </template>
        <div class="src-pop">
          <div class="cap">{{ t('С чем работаем') }}</div>
          <AccountChips />
          <p class="muted">{{ t('Выбор действует на сводку, сделки, журнал и риск. Тесты в общий итог сами не подмешиваются — отметьте их здесь.') }}</p>
        </div>
      </Popover>
      <button v-if="canRefresh" class="btn" :disabled="busy" :title="t('Обновить с бирж')" :aria-label="t('Обновить с бирж')" @click="refreshAll()">
        <Icon name="refresh" :size="18" :class="{ spin: busy }" />
      </button>
      <button class="btn only-phone" :class="{ on: ui.tab === 'tests' }" :title="t('Тесты')" :aria-label="t('Тесты')" @click="ui.tab = 'tests'"><Icon name="flask" :size="18" /></button>
      <button class="btn only-phone" :class="{ on: ui.tab === 'accounts' }" :title="t('Счета')" :aria-label="t('Счета')" @click="ui.tab = 'accounts'">
        <Icon name="lock" :size="18" /><i v-if="failed" class="dot-warn" />
      </button>
      <button class="btn" :title="t('Синхронизация устройств')" :aria-label="t('Синхронизация устройств')" @click="ui.syncOpen = true">
        <Icon :name="cloud.code && cloud.online ? 'cloud' : 'cloudOff'" :size="18" :class="{ faint: !cloud.code }" />
      </button>
      <button class="btn" :class="{ on: tips.current }" :title="t('Подсказка дня: приёмы работы с журналом')" :aria-label="t('Подсказка дня: приёмы работы с журналом')" @click="toggleTips"><Icon name="bulb" :size="18" /></button>
      <button class="btn" :title="t('Тёмная или светлая тема')" :aria-label="t('Тёмная или светлая тема')" @click="toggleTheme"><Icon :name="theme === 'dark' ? 'sun' : 'moon'" :size="18" /></button>
      <button class="btn lang" :aria-label="t('Язык')" @click="i18n.lang = i18n.lang === 'ru' ? 'en' : 'ru'">{{ i18n.lang === 'ru' ? 'EN' : 'RU' }}</button>
      <a class="btn to-tvx" :href="tvxHome()"><Icon name="chart" :size="18" /><span>{{ t('Графики') }}</span></a>
    </header>

    <div v-if="prefs.demo && dataTab" class="demo-bar">
      <Icon name="info" :size="16" />
      <span>{{ t('Это демо-данные, а не ваши сделки.') }}</span>
      <button class="linkish" @click="ui.tab = 'accounts'">{{ t('Подключить свою биржу') }}</button>
      <button class="linkish" @click="setDemo(false)">{{ t('Убрать демо') }}</button>
    </div>

    <main class="main scroll">
      <div class="wrap">
        <div v-if="!loaded" class="loading"><span class="spinner" /></div>
        <section v-else-if="empty && dataTab" class="welcome card">
          <img src="/icon.svg" width="56" height="56" alt="" />
          <h1>{{ t('Журнал сделок без сервера и регистрации') }}</h1>
          <p class="muted">
            {{ t('Подключите Binance или Bybit ключом «только чтение» — журнал сам соберёт сделки и покажет результат, просадку, комиссии, лучшие монеты и часы. Ключи остаются на вашем компьютере.') }}
          </p>
          <div class="welcome-btns">
            <button class="btn primary big" @click="ui.tab = 'accounts'"><Icon name="lock" :size="18" /> {{ t('Подключить биржу') }}</button>
            <button class="btn bordered big" @click="setDemo(true)"><Icon name="play" :size="18" /> {{ t('Посмотреть на демо-данных') }}</button>
          </div>
          <button class="linkish muted" @click="ui.syncOpen = true">{{ t('Уже пользуетесь на другом устройстве? Подключите синхронизацию') }}</button>
        </section>
        <template v-else>
          <Board v-if="ui.tab === 'board'" />
          <Trades v-else-if="ui.tab === 'trades'" />
          <Journal v-else-if="ui.tab === 'journal'" />
          <Risk v-else-if="ui.tab === 'risk'" />
          <Tests v-else-if="ui.tab === 'tests'" />
          <Notes v-else-if="ui.tab === 'notes'" />
          <Accounts v-else />
        </template>
      </div>
    </main>

    <nav class="bottom" :aria-label="t('Разделы')">
      <button v-for="x in PHONE_TABS" :key="x.id" class="btab" :class="{ on: ui.tab === x.id }" @click="ui.tab = x.id">
        <Icon :name="x.icon" :size="22" /><span>{{ x.label() }}</span>
      </button>
    </nav>

    <Transition name="tip">
      <TipCard v-if="tips.current" />
    </Transition>
    <TradeDrawer />
    <SyncDialog v-if="ui.syncOpen" />
  </div>
</template>

<style>
.app {
  height: 100%;
  display: flex;
  flex-direction: column;
}
.top {
  flex: none;
  display: flex;
  align-items: center;
  gap: 4px;
  height: 50px;
  padding: 0 10px;
  padding-top: env(safe-area-inset-top);
  box-sizing: content-box;
  border-bottom: 1px solid var(--border);
  background: var(--panel);
}
.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-right: 14px;
  color: var(--text);
  text-decoration: none;
  font-weight: 650;
  font-size: 15px;
}
.brand img {
  border-radius: 6px;
}
.brand .muted {
  font-weight: 500;
}
.tabs {
  display: flex;
  gap: 2px;
}
.tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 34px;
  padding: 0 11px;
  border-radius: 7px;
  color: var(--muted);
  white-space: nowrap;
}
.tab:hover {
  color: var(--text);
  background: var(--hover);
}
.tab.on {
  color: var(--sel);
  background: var(--sel-bg);
}
.dot-warn {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--warn);
}
.only-phone {
  display: none;
  position: relative;
}
.src-btn {
  gap: 6px;
  padding: 0 9px;
  border: 1px solid var(--border);
  max-width: 220px;
}
.src-btn span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12.5px;
}
.src-btn.test {
  border-color: color-mix(in srgb, var(--warn) 60%, transparent);
  color: var(--warn);
}
.src-pop {
  width: min(360px, 86vw);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.src-pop .acct-chips {
  flex-wrap: wrap;
}
.src-pop p {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
}
.lang {
  font-size: 12px;
  font-weight: 600;
  color: var(--muted);
}
.to-tvx {
  margin-left: 4px;
  padding: 0 11px;
  border: 1px solid var(--border);
  text-decoration: none;
}
.faint {
  opacity: 0.5;
}
.demo-bar {
  flex: none;
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 12px;
  font-size: 12.5px;
  background: color-mix(in srgb, var(--warn) 13%, transparent);
  border-bottom: 1px solid color-mix(in srgb, var(--warn) 35%, transparent);
  flex-wrap: wrap;
}
.demo-bar .icon {
  color: var(--warn);
}
.demo-bar .linkish {
  text-decoration: underline;
}
.main {
  flex: 1;
  min-height: 0;
}
.wrap {
  max-width: 1320px;
  margin: 0 auto;
  padding: 12px;
}
.loading {
  display: grid;
  place-items: center;
  padding: 80px 0;
}
.welcome {
  max-width: 620px;
  margin: 6vh auto 0;
  padding: 32px 28px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  text-align: center;
}
.welcome img {
  border-radius: 13px;
}
.welcome h1 {
  margin: 0;
  font-size: 22px;
  letter-spacing: -0.01em;
  text-wrap: balance;
}
.welcome p {
  margin: 0;
  line-height: 1.5;
  font-size: 14px;
}
.welcome-btns {
  display: flex;
  gap: 10px;
  flex-wrap: wrap;
  justify-content: center;
  margin-top: 6px;
}
.big {
  height: 42px;
  padding: 0 16px;
}
.bottom {
  display: none;
}
@media (max-width: 899px) {
  .tabs,
  .to-tvx span {
    display: none;
  }
  .only-phone {
    display: inline-flex;
  }
  .to-tvx {
    border: 0;
    padding: 0 8px;
    margin: 0;
  }
  .brand {
    margin-right: 4px;
  }
  .wrap {
    padding: 8px;
  }
  .bottom {
    flex: none;
    display: grid;
    grid-template-columns: repeat(5, 1fr);
    border-top: 1px solid var(--border);
    background: var(--panel);
    padding-bottom: env(safe-area-inset-bottom);
  }
  .btab {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 2px;
    padding: 7px 0 6px;
    color: var(--muted);
    font-size: 11px;
  }
  .btab.on {
    color: var(--sel);
  }
  .btab .dot-warn {
    right: calc(50% - 16px);
  }
  .welcome {
    margin-top: 2vh;
    padding: 24px 18px;
  }
}
</style>
