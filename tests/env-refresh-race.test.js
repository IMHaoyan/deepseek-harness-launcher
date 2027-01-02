// tests/env-refresh-race.test.js — 冷启动环境探测竞态与延迟补启动护栏（直接执行 main.js 切片）
'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')

const root = path.resolve(__dirname, '..')
const mainSrc = fs.readFileSync(path.join(root, 'main.js'), 'utf8').replace(/\r\n?/gu, '\n')

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

function makeReport(ready, version = '0.4.0-rc.2') {
  return {
    ready,
    plan: ready ? { kind: 'global', nodeCmd: 'node', dshVersion: version } : null,
    node: { status: ready ? 'ok' : 'missing', version: ready ? '26.13.1' : '', path: 'node', source: 'system' },
    pnpm: { status: ready ? 'ok' : 'missing', version: ready ? '11.8.0' : '' },
    dsh: { status: ready ? 'ok' : 'missing', kind: ready ? 'global' : 'none', version: ready ? version : '', dir: '', root: '' },
    plugin: { status: 'ok', path: '' },
    issues: ready ? [] : ['missing'],
  }
}

function loadEnvHarness(opts = {}) {
  const varsStart = mainSrc.indexOf('let envReport = null')
  const varsEnd = mainSrc.indexOf('// 显式「升级 Node.js」', varsStart)
  const fnStart = mainSrc.indexOf('async function refreshEnv(force = false) {')
  const fnEnd = mainSrc.indexOf('// 后台静默迁移：', fnStart)
  assert.ok(varsStart > 0 && varsEnd > varsStart, '找不到 envRefresh 状态声明')
  assert.ok(fnStart > 0 && fnEnd > fnStart, '找不到 refreshEnv / maybeStartDeferred 实现')

  const logs = []
  let broadcasts = 0
  let startCalls = 0
  let retiredCalls = 0
  let detectCalls = []
  const state = {
    running: false,
    startPromise: null,
    stopping: false,
    gateNeeded: false,
    busyProfile: false,
    installStatus: 'idle',
    dshUpdateStatus: 'idle',
    pendingDshUpdateAfterNode: false,
    pluginSetupChoice: 'install',
    ...opts.state,
  }

  const ctx = {
    log: (m) => logs.push(String(m)),
    broadcastState: () => { broadcasts++ },
    Config: {
      desktopShell: false,
      npmGlobalRoot: '',
      get pluginSetupChoice() { return state.pluginSetupChoice },
      set pluginSetupChoice(v) { state.pluginSetupChoice = v },
    },
    ensureDesktopShellPrepared: async () => ({ ok: false }),
    markDesktopShellReady: () => {},
    envDetect: {
      detectEnv: (force) => {
        detectCalls.push(force)
        return opts.detectEnv(force, detectCalls.length)
      },
      envSummary: (r) => ({
        ready: !!(r && r.plan),
        node: (r && r.node) || { status: 'missing', version: '', path: '' },
        pnpm: (r && r.pnpm) || { status: 'missing', version: '' },
        dsh: (r && r.dsh) || { status: 'missing', kind: 'none', version: '', dir: '', root: '' },
        plugin: (r && r.plugin) || { status: 'missing' },
        issues: (r && r.issues) || [],
        npmPrefix: null,
        legacyNode: null,
        nodeUpgrade: null,
      }),
    },
    server: {
      running: () => state.running,
      get startPromise() { return state.startPromise },
    },
    serviceStopping: () => state.stopping,
    nodeGateState: () => ({ needed: state.gateNeeded }),
    profileOpBusy: () => state.busyProfile,
    envInstall: {
      getJob: () => ({ job: state.installStatus === 'idle' ? null : { status: state.installStatus } }),
    },
    dshUpdater: {
      getState: () => ({ status: state.dshUpdateStatus }),
    },
    get pendingDshUpdateAfterNode() { return state.pendingDshUpdateAfterNode },
    handleStart: async () => { startCalls++; return true },
    maybeAutoInstallRecommendedPlugins: async () => {},
    maybeRemoveRetiredPlugins: () => { retiredCalls++ },
  }

  const code = [
    mainSrc.slice(varsStart, varsEnd),
    mainSrc.slice(fnStart, fnEnd),
    'globalThis.__api = {',
    '  refreshEnv, envReady, maybeStartDeferred,',
    '  getReport: () => envReport,',
    '  setReport: (r) => { envReport = r },',
    '  getSeq: () => envRefreshSeq,',
    '  getForceCount: () => envForceRefreshCount,',
    '  getLatest: () => envRefreshLatest,',
    '  getStartWhenReady: () => startWhenReady,',
    '  setStartWhenReady: (v) => { startWhenReady = v },',
    '  setStartupBootstrapInFlight: (v) => { startupBootstrapInFlight = v },',
    '}',
  ].join('\n')

  vm.runInNewContext(code, ctx)
  return {
    api: ctx.__api,
    state,
    logs,
    detectCalls,
    getBroadcasts: () => broadcasts,
    getStartCalls: () => startCalls,
    getRetiredCalls: () => retiredCalls,
  }
}

test('冷启动竞态：首次 refreshEnv(true) 在途时，onTick 的 refreshEnv(false) 绝不递增 seq 或丢弃强探结果', async () => {
  const first = deferred()
  const h = loadEnvHarness({
    detectEnv: () => first.promise,
  })

  const pForce = h.api.refreshEnv(true)
  assert.equal(h.api.getForceCount(), 1)
  assert.equal(h.api.getSeq(), 1)

  // 模拟 2s 后 onTick 触发 refreshEnv(false)
  const pTick = h.api.refreshEnv(false)
  assert.equal(h.api.getSeq(), 1, '非强制调用不得递增 envRefreshSeq')
  assert.deepEqual(h.detectCalls, [true], '非强制调用不得发起二次 detectEnv')

  const okReport = makeReport(true)
  first.resolve(okReport)

  const [r1, r2] = await Promise.all([pForce, pTick])
  assert.equal(r1, okReport)
  assert.equal(r2, okReport, '搭便车的非强制调用也应拿到强探落定结果')
  assert.equal(h.api.envReady(), true)
  assert.equal(h.api.getForceCount(), 0)
  assert.equal(h.api.getLatest(), null)
  assert.equal(h.logs.some((l) => l.includes('dropped')), false, '不应误报 result dropped')
})

test('并发双 refreshEnv(true)：seq=1 先返回时等待 seq=2 落定，避免调用方拿到旧 null 落入未就绪页', async () => {
  const d1 = deferred()
  const d2 = deferred()
  const h = loadEnvHarness({
    detectEnv: (_force, idx) => (idx === 1 ? d1.promise : d2.promise),
  })

  const p1 = h.api.refreshEnv(true) // 启动入口
  const p2 = h.api.refreshEnv(true) // 启动期间用户打开环境页 / 点刷新
  assert.equal(h.api.getSeq(), 2)
  assert.equal(h.api.getForceCount(), 2)

  // seq=1 先完成，但 seq=2 仍在途；用 setImmediate 排空跨 vm realm 的微任务队列
  let p1Settled = false
  p1.then(() => { p1Settled = true })
  d1.resolve(makeReport(true, '0.4.0-rc.1'))
  await new Promise((r) => setImmediate(r))
  assert.equal(p1Settled, false, 'seq=1 被覆盖后应等待 seq=2 完成，而不是提前返回旧 null')
  assert.equal(h.api.getForceCount(), 1, 'seq=1 探测已结束，强探计数应已释放为 1')

  // seq=2 随后返回
  const report2 = makeReport(true, '0.4.0-rc.2')
  d2.resolve(report2)
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1, report2, 'seq=1 调用方必须拿到最新的 report2')
  assert.equal(r2, report2)
  assert.equal(h.api.envReady(), true, 'await refreshEnv(true) 返回时 envReady() 必须已为 true')
  assert.equal(h.api.getForceCount(), 0)
  assert.equal(h.api.getLatest(), null)
})

test('三路乱序并发（1→3→2）与链式覆盖：全部调用方收敛到最新 report3 且状态清零', async () => {
  const d1 = deferred()
  const d2 = deferred()
  const d3 = deferred()
  const h = loadEnvHarness({
    detectEnv: (_force, idx) => [d1, d2, d3][idx - 1].promise,
  })

  const p1 = h.api.refreshEnv(true)
  const p2 = h.api.refreshEnv(true)
  const p3 = h.api.refreshEnv(true)

  const report3 = makeReport(true, '0.4.0-rc.3')
  d1.resolve(makeReport(false))
  d3.resolve(report3)
  d2.resolve(makeReport(false))

  const [r1, r2, r3] = await Promise.all([p1, p2, p3])
  assert.equal(r1, report3)
  assert.equal(r2, report3)
  assert.equal(r3, report3)
  assert.equal(h.api.getReport(), report3)
  assert.equal(h.api.getForceCount(), 0)
  assert.equal(h.api.getLatest(), null)
})

test('前次探测抛错（含同步 throw）且已有更新探测在途：不触发 TDZ、不泄漏 envRefreshLatest', async () => {
  // 1) 同步抛错：不污染 envRefreshLatest、不挂死 envForceRefreshCount
  const hSync = loadEnvHarness({
    detectEnv: () => { throw new Error('sync boom') },
  })
  const rSync = await hSync.api.refreshEnv(true)
  assert.equal(rSync, null)
  assert.equal(hSync.api.getForceCount(), 0)
  assert.equal(hSync.api.getLatest(), null)

  // 2) seq=1 异步失败但 seq=2 随后成功：seq=1 调用方等到 seq=2 的成功结果
  const d1 = deferred()
  const d2 = deferred()
  const hAsync = loadEnvHarness({
    detectEnv: (_force, idx) => (idx === 1 ? d1.promise : d2.promise),
  })
  const p1 = hAsync.api.refreshEnv(true)
  const p2 = hAsync.api.refreshEnv(true)
  const okReport = makeReport(true)
  d1.reject(new Error('transient io error'))
  d2.resolve(okReport)

  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1, okReport)
  assert.equal(r2, okReport)
  assert.equal(hAsync.api.getForceCount(), 0)
  assert.equal(hAsync.api.getLatest(), null)
})

test('maybeStartDeferred 护栏：安装中 / 更新中 / 启动首探期 / 向导未选完 / 启停中绝不抢跑，全部清空后自动拉起', () => {
  const h = loadEnvHarness({ detectEnv: async () => makeReport(true) })
  h.api.setReport(makeReport(true))
  h.api.setStartWhenReady(true)

  const blockers = [
    ['installStatus', 'running', 'idle'],
    ['dshUpdateStatus', 'updating', 'idle'],
    ['pendingDshUpdateAfterNode', true, false],
    ['pluginSetupChoice', 'pending', 'install'],
    ['busyProfile', true, false],
    ['gateNeeded', true, false],
    ['stopping', true, false],
    ['startPromise', Promise.resolve(true), null],
  ]

  for (const [key, blockedVal, clearVal] of blockers) {
    h.state[key] = blockedVal
    h.api.maybeStartDeferred()
    assert.equal(h.getStartCalls(), 0, `${key}=${String(blockedVal)} 时不得抢跑补启动`)
    assert.equal(h.api.getStartWhenReady(), true, `${key} 拦截时应保留 startWhenReady 意图`)
    h.state[key] = clearVal
  }

  // startupBootstrapInFlight 同样不得抢跑
  h.api.setStartupBootstrapInFlight(true)
  h.api.maybeStartDeferred()
  assert.equal(h.getStartCalls(), 0, '启动首探期不得抢跑补启动')
  h.api.setStartupBootstrapInFlight(false)

  // 所有条件满足 → 自动补启动并消费 startWhenReady
  h.api.maybeStartDeferred()
  assert.equal(h.getStartCalls(), 1, '全部阻塞解除后应自动补启动')
  assert.equal(h.api.getStartWhenReady(), false, '触发补启动后应消费 startWhenReady')
})

test('接线检查：init 首探期护栏 + 未就绪补启动意图 + onTick 避让 + afterEnvInstallDone 同步接管', () => {
  assert.match(mainSrc, /startupBootstrapInFlight = true\s*\n\s*void \(async \(\) => \{\s*\n\s*try \{[\s\S]{0,600}?await refreshEnv\(true\)\s*\n\s*\} finally \{\s*\n\s*startupBootstrapInFlight = false\s*\n\s*\}/,
    'init 必须用 try/finally 包裹启动首探期并清理 startupBootstrapInFlight')
  assert.match(mainSrc, /if \(!envReady\(\) && !startupBootstrapInFlight && envForceRefreshCount === 0\) void refreshEnv\(false\)/,
    'onTick 在启动首探期与强探在途期间不得发起非强制探测')
  assert.match(mainSrc, /if \(!envReady\(\)\) \{\s*\n\s*if \(!SELF_TEST\) startWhenReady = true/,
    'init 未就绪早退分支需为非自检启动挂上延迟补启动意图')
  assert.match(mainSrc, /async function afterEnvInstallDone\(snap\) \{\s*\n\s*\/\/[^\n]*\n\s*startWhenReady = false/,
    'afterEnvInstallDone 入口必须同步解除 startWhenReady，避免异步收尾期间被 onTick 抢跑')
})

test('openDshOrConsole：启动首探尚未落定时只唤起主窗口加载页，不误弹环境未就绪控制台', () => {
  const start = mainSrc.indexOf('function openDshOrConsole() {')
  const end = mainSrc.indexOf('// ---------- 托盘 ----------', start)
  assert.ok(start > 0 && end > start, '找不到 openDshOrConsole')

  const calls = []
  const ctx = {
    nodeGateState: () => ({ needed: false }),
    startupBootstrapInFlight: true,
    envReport: null,
    envReady: () => !!(ctx.envReport && ctx.envReport.plan),
    pluginSetup: { running: false },
    pluginSetupMeta: { preparing: false },
    server: { blockedReason: '' },
    firstRun: false,
    openWebUi: (opts) => calls.push(['openWebUi', { ...opts }]),
    showConsolePage: (page) => calls.push(['showConsolePage', page]),
  }
  vm.runInNewContext(mainSrc.slice(start, end) + '\n;globalThis.openDshOrConsole = openDshOrConsole', ctx)

  // 首探进行中且尚无报告 → 只唤起加载页，不误弹 env 控制台
  ctx.openDshOrConsole()
  assert.deepEqual(calls, [['openWebUi', { loading: true, loadingReason: 'start' }]])

  // 首探结束后确实未就绪 → 正常弹出 env 控制台
  calls.length = 0
  ctx.startupBootstrapInFlight = false
  ctx.openDshOrConsole()
  assert.deepEqual(calls, [['showConsolePage', 'env']])
})
