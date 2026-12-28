// tests/first-install-plugin-ux.test.js — 首次安装提速、预装插件进度/取消/跨页状态一致性与锁绕过修复
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const root = path.resolve(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n?/gu, '\n')
const main = read('main.js')
const html = read('ui-src/index.html')
const app = read('ui-src/app.js')
const css = read('ui-src/console.css')
const browserJs = read('ui-src/browser.js')
const loadingJs = read('ui-src/loading.js')

test('afterEnvInstallDone：有待装预装插件且服务未启动时，先装插件再拉起 DSH（省掉无谓冷启动）', async () => {
  const fnStart = main.indexOf('async function afterEnvInstallDone')
  const fnEnd = main.indexOf('function initEnvRuntime()')
  assert.ok(fnStart > 0 && fnEnd > fnStart)
  const events = []
  let running = false
  const ctx = {
    log: () => {},
    refreshEnv: async () => { events.push('refresh') },
    settleNodeGateAfterInstall: async () => {},
    envReady: () => true,
    envReport: { pnpm: { status: 'ok' } },
    hasPendingAutoInstallPlugins: () => true,
    markPluginSetupPreparing: (d) => { events.push('preparing:' + d) },
    webLoadTabs: (r) => { events.push('tabs:' + r) },
    handleStart: async () => { events.push('start'); running = true; return true },
    maybeAutoInstallRecommendedPlugins: async () => { events.push('plugins'); running = true },
    maybeRemoveRetiredPlugins: () => {},
    server: { running: () => running },
    Config: { pluginSetupChoice: 'install' },
    pluginSetup: { error: '' },
    sleep: async () => {},
    openWebUi: () => { events.push('openWebUi') },
    startWhenReady: false,
    pendingDshUpdateAfterNode: false,
    pendingDshUpdateResume: false,
    consoleIsOpen: () => true,
    showConsolePage: () => {},
    dshUpdater: { getState: () => ({ status: 'idle' }), checkOnce: async () => {}, updateNow: async () => {} },
  }
  vm.runInNewContext(main.slice(fnStart, fnEnd) + '\n;globalThis.afterEnvInstallDone = afterEnvInstallDone', ctx)
  await ctx.afterEnvInstallDone({ job: { items: ['node', 'dsh'], silent: false } })
  assert.ok(events.includes('plugins'), '应执行预装插件安装')
  assert.ok(events.includes('tabs:plugin'), '应将加载页切到 plugin 态')
  assert.ok(events.some((e) => e.startsWith('preparing:')), '应在插件开始前立即进入 preparing 态')
  assert.equal(events.includes('start'), false, '插件安装流程收尾已经拉起 DSH，不应提前冷启动一次')
})

test('runAutoInstallPlugins：多包走 installBatch 单次合并安装，支持取消跳过并直接启动 DSH', async () => {
  const start = main.indexOf('let recommendedAutoInstalling = false')
  const end = main.indexOf('// ---------- 退役插件：', start)
  const driver = main.slice(start, end)

  // 1) 批量快路径：3 个插件只调一次 installBatch，不逐个调 installByName
  const makeHarness = (batchImpl) => {
    const calls = { batch: [], single: [], applied: [], starts: 0, stops: 0 }
    const ctrl = new AbortController()
    const ctx = {
      Config: { pluginSetupChoice: 'install', pluginSetupSelectedIds: null, pluginMarketAutoTryVersion: '', pluginMarketDeclined: false, pluginAutoInstallTriedVersion: '', pluginAutoDeclined: {} },
      SELF_TEST: false,
      app: { getVersion: () => '1.4.22' },
      pluginInstallAllRunning: false,
      PROFILE_BUSY_ERROR: 'profile busy',
      MANAGED_NPM_PLUGINS: [
        { id: 'a', name: '插件A', npm: 'pkg-a', autoInstall: true },
        { id: 'b', name: '插件B', npm: 'pkg-b', autoInstall: true },
      ],
      market: {
        PLUGIN_NAME: 'dshmarket', PROFILE_NAME: 'web',
        getState: () => ({ installed: false }),
        installBatch: async (items, opts) => { calls.batch.push(items.map((x) => x.name)); return batchImpl(items, opts, ctrl) },
        installByName: async (npm) => { calls.single.push(npm); return { ok: true, version: '1.0.0' } },
        classifyEnvFailure: () => ({}),
        versionGateFailure: (info) => ({ kind: 'version-gate', gate: info }),
      },
      npmVersionCache: new Map(),
      resolveNpmVersion: async () => '1.0.0',
      pluginGateVerdict: () => ({ state: 'ok' }),
      envReady: () => true,
      envReport: { pnpm: { status: 'ok' } },
      server: { running: () => false },
      profileOpBusy: () => false,
      profileBusyError: () => ({ ok: false, reason: 'profile-busy', busy: true, error: 'profile busy' }),
      tryBeginBackgroundProfileOp: () => (() => {}),
      stopServiceForPluginChange: async () => { calls.stops++; return { ok: true } },
      applyPluginChange: async () => { calls.applied.push(1); return true },
      handleStart: async () => { calls.starts++; return true },
      saveConfig: () => true,
      broadcastState: () => {}, noteLauncherPhase: () => {}, markLoadingProgress: () => {}, log: () => {}, notify: () => {},
      consoleIsOpen: () => true,
      clearPluginEnvFailure: () => {}, notePluginEnvFailure: () => {}, notePluginReleaseAgeRetry: () => {}, invalidatePluginInventory: () => {},
      beginPluginSetupLive: () => ({ ctrl, signal: ctrl.signal, onOutput: () => {} }),
      setPluginSetupDetail: () => {},
      endPluginSetupLive: () => {},
    }
    const names = Object.keys(ctx)
    const api = new Function(...names, driver + '\nreturn { maybeAutoInstallRecommendedPlugins, pluginSetup }')(...names.map((k) => ctx[k]))
    return { api, calls, ctrl }
  }

  // 快路径成功
  const fast = makeHarness(async () => ({ ok: true, versions: { dshmarket: '1.70.0', 'pkg-a': '1.0.0', 'pkg-b': '2.0.0' } }))
  await fast.api.maybeAutoInstallRecommendedPlugins()
  assert.deepEqual(fast.calls.batch, [['dshmarket', 'pkg-a', 'pkg-b']])
  assert.deepEqual(fast.calls.single, [], '批量成功后不应再逐个安装')
  assert.equal(fast.calls.applied.length, 1)
  assert.equal(fast.api.pluginSetup.done, 3)
  assert.equal(fast.api.pluginSetup.error, '')

  // 批量普通失败 → 自动回退逐个安装
  const fallback = makeHarness(async () => ({ ok: false, error: 'single pkg mismatch' }))
  await fallback.api.maybeAutoInstallRecommendedPlugins()
  assert.equal(fallback.calls.batch.length, 1)
  assert.deepEqual(fallback.calls.single, ['dshmarket', 'pkg-a', 'pkg-b'], '批量失败应自动回退逐个安装')
  assert.equal(fallback.calls.applied.length, 1)

  // 用户点「跳过插件，直接启动 DSH」→ 中止安装、无错误、直接拉起 DSH
  const cancelled = makeHarness(async (_items, _opts, ctrl) => { ctrl.abort(); return { ok: false, cancelled: true, error: 'cancelled' } })
  await cancelled.api.maybeAutoInstallRecommendedPlugins()
  assert.deepEqual(cancelled.calls.single, [], '取消后不得继续逐个安装')
  assert.equal(cancelled.calls.starts, 1, '取消后必须直接启动基础 DSH 服务')
  assert.equal(cancelled.api.pluginSetup.error, '', '主动跳过不应视为错误')
  assert.equal(cancelled.api.pluginSetup.completed, true)
})

test('profile 写锁一致性：profileBusyError 带 reason，webReloadPane / maybeStartDeferred / reasonForPhase 不绕锁', () => {
  assert.match(main, /reason: 'profile-busy'/, 'profileBusyError 必须带稳定 reason 字段')
  assert.match(main, /function maybeStartDeferred\(\) \{[\s\S]{0,400}!busyProfile/, '延迟补启动不得与插件写锁并发')
  assert.match(main, /async function webReloadPane\(id\) \{[\s\S]{0,600}if \(!server\.running\(\) && profileOpBusy\(\)\) \{/, 'webReloadPane 在插件安装期间不得强行 handleStart')
  assert.match(main, /function reasonForPhase\(phase\) \{[\s\S]{0,600}if \(phase === 'stopped' && typeof profileOpBusy === 'function' && profileOpBusy\(\)\) return 'plugin'/, '插件安装期间说明页应保持 plugin 态，不报服务未启动')
  assert.match(main, /case 'pluginsCancelSetup': return JSON\.stringify\(cancelPluginSetup\(\)\)/, '应提供取消预装插件 IPC')
  assert.match(main, /if \(profileOpBusy\(\)\) return '服务：正在安装插件（暂缓启动）…'/, '托盘状态行应如实说明正在安装插件')
})

test('UI 接线：向导插件进度/耗时/日志/取消 + 跨页提示条 + 启动按钮与标题栏/说明页一致', () => {
  // 向导与跨页横幅 DOM
  for (const id of ['pluginSetupBar', 'btnPluginSetupView', 'btnPluginSetupCancel', 'wizardPluginMeta', 'wizardPluginElapsed', 'wizardPluginDetail', 'btnWizardPluginLog', 'btnWizardPluginsCancel', 'wizardPluginLog']) {
    assert.match(html, new RegExp(`id="${id}"`), 'index.html 缺少元素 #' + id)
  }
  // pnpm 阶段文案不再裸漏
  assert.match(app, /'pnpm': '安装插件管理工具（pnpm）'/)
  assert.match(app, /'pnpm': '正在安装插件管理工具（pnpm）…'/)
  // 启动按钮、恢复页按钮、标题栏按钮均显式处理 profile-busy / 插件安装态
  assert.match(app, /else if \(reason === 'profile-busy'\)/)
  assert.match(app, /togglePluginLocked \? '插件安装中…'/)
  assert.match(app, /正在安装预装插件（暂缓启动）/)
  assert.match(app, /\$\('btnRecoveryStart'\)\.addEventListener\('click', async \(\) => \{[\s\S]{0,200}showConsoleToast/)
  assert.match(app, /\$\('btnRecoveryRestart'\)\.addEventListener\('click', async \(\) => \{[\s\S]{0,200}showConsoleToast/)
  // 标题栏 browser.js
  assert.match(browserJs, /'profile-busy': '正在安装插件，完成后会自动启动服务'/)
  assert.match(browserJs, /const pluginBusy = !!\(state\.pluginBusy \|\| state\.pluginSetupRunning\)/)
  assert.match(browserJs, /'装插件中…'/)
  // loading.js 避免 15 秒误报未就绪
  assert.match(loadingJs, /plugin: 120000/)
  assert.match(loadingJs, /function armRevealTimer\(\)/)
  // CSS indeterminate 进度动画与跨页栏样式
  assert.match(css, /\.progress-bar\.indeterminate/)
  assert.match(css, /\.pending-bar\.plugin-setup-bar/)
  // wwwroot 构建同步
  assert.match(read('wwwroot/index.html'), /id="pluginSetupBar"/)
  assert.match(read('wwwroot/browser.js'), /profile-busy/)
  assert.match(read('wwwroot/loading.js'), /plugin: 120000/)
})
