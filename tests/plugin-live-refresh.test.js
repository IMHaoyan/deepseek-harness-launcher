// tests/plugin-live-refresh.test.js — 插件页「每次被看见都重新校准」的回归护栏。
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n?/gu, '\n')
const app = read('ui-src/app.js')
const main = read('main.js')
const preload = read('preload.js')

const flush = () => new Promise((resolve) => setImmediate(resolve))

test('看见即校准：窗口焦点 / 可见性变化 / 主进程可见通知都会重读插件页', () => {
  assert.match(app, /window\._consolePage = name/, 'showPage 要记下当前页，才能只给插件页做校准')
  assert.match(app, /window\.addEventListener\('focus', revalidateVisibleConsole\)/, '窗口重新获得焦点要重读当前页')
  assert.match(app, /document\.addEventListener\('visibilitychange'/, '页面变为可见也要重读')
  assert.match(preload, /onConsoleVisibility: \(cb\) => ipcRenderer\.on\('console:visibility'/, 'preload 要暴露可见性通知通道')
  assert.match(main, /consoleSurfaceHandle\.send\('console:visibility'/, '主进程要发 console:visibility')
  assert.match(main, /webWin\.on\('focus', \(\) => \{ if \(consoleIsOpen\(\)\) notifyConsoleVisible\(\) \}\)/, 'alt-tab 回到窗口也要通知校准')
  assert.match(main, /wc\.on\('focus', \(\) => \{ if \(consoleIsOpen\(\)\) notifyConsoleVisible\(\) \}\)/, '控制台 webContents 获得焦点也要通知校准')
  assert.match(main, /if \(!page\) notifyConsoleVisible\(\)/, '不带页面的 showConsole（切回控制台）也要通知校准')
  assert.match(app, /setInterval\(\(\) => \{[\s\S]{0,240}?refreshPluginsView\(false\)/, '停在插件页不动时也要定期校准')
})

// 用真源码片段跑「看见 → 重读」的流程：不再只看代码里写没写。
function rendererHarness(page) {
  const start = app.indexOf('let pluginsViewRefreshPromise = null;')
  const end = app.indexOf('function render(state) {', start)
  assert.ok(start > 0 && end > start, '找不到插件页可见性刷新代码块')
  const source = app.slice(start, end)
  const calls = []
  const renders = []
  const listeners = {}
  let intervalCb = null
  const windowStub = {
    _consolePage: page,
    _consoleVisible: true,
    addEventListener(name, cb) { listeners[name] = cb },
    dshBridge: { onConsoleVisibility(cb) { listeners.visibility = cb } },
  }
  const documentStub = { hidden: false, addEventListener(name, cb) { listeners['doc:' + name] = cb } }
  const cmd = async (name) => {
    calls.push(name)
    return name === 'pluginsGetState'
      ? [{ id: 'p', installed: true, version: '2.0.0', outdated: false }]
      : [{ id: 'p', installed: true, version: '2.0.0', outdated: false }]
  }
  const renderPlugins = (list, force) => { renders.push({ list, force }) }
  const setIntervalStub = (cb) => { intervalCb = cb; return 0 }
  new Function('window', 'document', 'cmd', 'renderPlugins', 'setInterval', source)(
    windowStub, documentStub, cmd, renderPlugins, setIntervalStub)
  return { windowStub, listeners, calls, renders, intervalCb }
}

test('重读流程：先读磁盘状态，再补查 npm 最新版（注入桩执行真实现）', async () => {
  const h = rendererHarness('plugins')
  assert.deepEqual(h.calls, [], '加载本身不发起重读')
  h.listeners.focus()
  await flush()
  assert.deepEqual(h.calls, ['pluginsGetState', 'pluginCheckUpdates'], '焦点回来先读真实磁盘状态，再补查 npm 最新版')
  assert.equal(h.renders.length, 2, '两次结果都要渲染')
  assert.equal(h.renders[0].force, false, '可见性重读不需要强制重建 DOM：数据没变就不该闪一下')
})

test('重读流程：其他页面不发起插件重读；隐藏期间不轮询；重新可见时再重读', async () => {
  const other = rendererHarness('general')
  other.listeners.focus()
  await flush()
  assert.deepEqual(other.calls, [], '当前不是插件页时不重读插件')

  const h = rendererHarness('plugins')
  h.listeners.visibility(JSON.stringify({ visible: false }))
  assert.equal(h.windowStub._consoleVisible, false)
  h.intervalCb()
  await flush()
  assert.deepEqual(h.calls, [], '控制台隐藏时轮询不空转')
  h.listeners.visibility(JSON.stringify({ visible: true }))
  await flush()
  assert.deepEqual(h.calls, ['pluginsGetState', 'pluginCheckUpdates'], '重新可见要立即校准')
})

test('重读流程：轮询只在插件页 + 可见时跑；并发时合并重入', async () => {
  const h = rendererHarness('plugins')
  h.intervalCb()
  await flush()
  assert.deepEqual(h.calls, ['pluginsGetState', 'pluginCheckUpdates'], '停在插件页时轮询会重读')

  const pending = rendererHarness('plugins')
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const start = app.indexOf('let pluginsViewRefreshPromise = null;')
  const end = app.indexOf('function render(state) {', start)
  const source = app.slice(start, end)
  const calls = []
  const listeners = {}
  const windowStub = { _consolePage: 'plugins', _consoleVisible: true, addEventListener(n, cb) { listeners[n] = cb }, dshBridge: { onConsoleVisibility(cb) { listeners.visibility = cb } } }
  const documentStub = { hidden: false, addEventListener() {} }
  let cmdCount = 0
  const cmd = async (name) => { cmdCount++; if (cmdCount === 1) await gate; calls.push(name); return [] }
  new Function('window', 'document', 'cmd', 'renderPlugins', 'setInterval', source)(windowStub, documentStub, cmd, () => {}, () => 0)
  listeners.focus()
  listeners.focus()
  release()
  await flush(); await flush()
  assert.deepEqual(calls, ['pluginsGetState', 'pluginCheckUpdates', 'pluginsGetState', 'pluginCheckUpdates'],
    '在途时再次被看见：合并成一次在完后重跑，而不是叠多条并发请求')
})

test('主进程 checkManagedPluginUpdates({force}) 清掉 10 分钟 TTL 缓存后重新查 npm', async () => {
  const start = main.indexOf('async function checkManagedPluginUpdates(options) {')
  const end = main.indexOf('\n}\n', start) + 3
  const source = main.slice(start, end)
  const cache = new Map([['a', { version: '1.0.0', at: 1 }], ['b', { version: '1.0.0', at: 1 }]])
  const seen = []
  let broadcasts = 0
  const ctx = {
    npmVersionCache: cache,
    npmVersionAttemptAt: new Map(),
    pluginUpdateCheckPromise: null,
    MANAGED_NPM_PLUGINS: [{ npm: 'a' }, { npm: 'b' }],
    resolveNpmVersion: async (npm) => { seen.push(cache.size); cache.set(npm, { version: '2.0.0', at: Date.now() }); return '2.0.0' },
    broadcastState: () => { broadcasts++ },
    buildPluginCatalog: () => [{ id: 'a', outdated: false }],
    market: { getState: () => ({}) },
    Config: { pluginNotes: {} },
  }
  const names = Object.keys(ctx)
  const fn = new Function(...names, source + '\nreturn checkManagedPluginUpdates')(...names.map((k) => ctx[k]))
  const cached = await fn()
  assert.deepEqual(seen.slice(0, 2), [2, 2], '不 force 时走 TTL 缓存')
  assert.equal(cached.length, 1)
  seen.length = 0
  await fn({ force: true })
  assert.equal(seen[0], 0, 'force 必须真的清掉缓存再查（TTL 内也能拿到现在的答案）')
  assert.equal(broadcasts, 2, '每次查完都要推一次状态')
  assert.match(main, /case 'pluginCheckUpdates': return JSON\.stringify\(await checkManagedPluginUpdates\(value && typeof value === 'object' \? value : \{\}\)\)/, '刷新命令要透传 force 参数')
  assert.match(app, /const fresh = await cmd\('pluginCheckUpdates', \{ force: true \}\)/, '手点「刷新」要强制重查')
})

test('主进程可见性通知：console:visibility 带上 visible=true；focus 的连续事件去抖', () => {
  const start = main.indexOf('let consoleVisibleNotifiedAt = 0')
  const end = main.indexOf('// 打开控制台；', start)
  const source = main.slice(start, end)
  const sent = []
  const ctx = {
    consoleIsOpen: () => true,
    consoleSurfaceHandle: { send: (ch, json) => { sent.push([ch, JSON.parse(json)]) } },
  }
  const names = Object.keys(ctx)
  new Function(...names, source + '\nnotifyConsoleVisible(); notifyConsoleVisible()')(...names.map((k) => ctx[k]))
  assert.equal(sent.length, 1, '同一时刻的多次 focus 只通知一次')
  assert.equal(sent[0][0], 'console:visibility')
  assert.equal(sent[0][1].visible, true)
})

test('fs.watch 漏事件兜底：每轮 onTick 比对插件状态文件指纹（含 node_modules 里的真实版本）', () => {
  assert.match(main, /pollManagedPluginDiskChanges\(\)/, 'onTick 要调用指纹比对')
  assert.match(main, /function managedPluginDiskStamp\(\)/, '要有指纹函数')
  assert.match(main, /DSH_PROFILE_PACKAGE[\s\S]{0,400}?node_modules[\s\S]{0,200}?package\.json/, '指纹要包含 profile 与 node_modules 的 package.json')
  assert.match(main, /function scheduleManagedPluginStateSync\(\)[\s\S]{0,600}?pluginDiskStamp = managedPluginDiskStamp\(\)/, '同步后要刷新指纹基线')
  assert.match(main, /const installedStamp = profileTargetNamesCached\(\)[\s\S]{0,400}?package\.json/, '清单缓存也要看装出来的版本文件 mtime')
})


test('checkManagedPluginUpdates 单飞：可见性/轮询/进页面同时触发只打一轮 npm', async () => {
  const start = main.indexOf('async function checkManagedPluginUpdates(options) {')
  const end = main.indexOf('\n}\n', start) + 3
  const source = main.slice(start, end)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let attempts = 0
  const ctx = {
    npmVersionCache: new Map(),
    npmVersionAttemptAt: new Map(),
    pluginUpdateCheckPromise: null,
    MANAGED_NPM_PLUGINS: [{ npm: 'a' }],
    resolveNpmVersion: async () => { attempts++; await gate; return '1.0.0' },
    broadcastState: () => {},
    buildPluginCatalog: () => [],
    market: { getState: () => ({}) },
    Config: { pluginNotes: {} },
  }
  const names = Object.keys(ctx)
  const fn = new Function(...names, source + '\nreturn checkManagedPluginUpdates')(...names.map((k) => ctx[k]))
  const all = Promise.all([fn(), fn(), fn()])
  assert.equal(attempts, 1, '同一时刻只跑一轮查询（不会叠 3 倍请求）')
  release()
  await all
  assert.equal(ctx.pluginUpdateCheckPromise, null, '跑完要把在途标记清掉，之后还能再查')
})
