// tests/plugin-version-check-and-compat.test.js — 插件版本检测修复、dshmarket 更新、镜像回退与 engines.dsh 兼容校验
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const semver = require('semver')

const root = path.resolve(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n?/gu, '\n')
const main = read('main.js')
const app = read('ui-src/app.js')
const compat = require('../dsh-plugin-compat')
const market = require('../market')
const pluginRepo = require('../plugin-repo')
const pluginActivation = require('../plugin-activation')

function sliceFn(src, sig) {
  const s = src.indexOf(sig)
  assert.ok(s >= 0, '找不到 ' + sig)
  return src.slice(s, src.indexOf('\n}\n', s) + 3)
}

test('dsh-plugin-compat：engines.dsh 优先级与 DSH 一致，存在时单独裁决且拒绝 workspace:*', () => {
  // engines.dsh 存在且满足 → 即使 peerDependencies 不满足也放行（与 upstream plugin-compatibility.ts 一致）
  const allowByEngine = compat.evaluateManifestPeers({
    engines: { dsh: '>=0.3.0-rc.1 <0.4.0' },
    peerDependencies: { '@deepseek-ai/dsh-tools': '0.1.0' },
  }, '0.3.0-rc.5')
  assert.equal(allowByEngine.compatible, true)
  assert.deepEqual(allowByEngine.peers, [])

  // engines.dsh 存在但不满足 → 即使 peerDependencies 满足也拒绝，并上报 engines.dsh
  const rejectByEngine = compat.evaluateManifestPeers({
    engines: { dsh: '>=0.4.0' },
    peerDependencies: { '@deepseek-ai/dsh-tools': '>=0.1.0' },
  }, '0.3.0-rc.5')
  assert.equal(rejectByEngine.compatible, false)
  assert.deepEqual(rejectByEngine.peers, [{ name: 'engines.dsh', range: '>=0.4.0' }])

  // engines.dsh 为 workspace:* 或空串 → 拒绝（不允许通配）
  for (const bad of ['workspace:*', '', '   ', 123]) {
    const r = compat.evaluateManifestPeers({ engines: { dsh: bad } }, '0.3.0-rc.5')
    assert.equal(r.compatible, false, '非法 engines.dsh 应 fail-closed：' + String(bad))
  }

  // 无 engines.dsh 时回退检查 @deepseek-ai/dsh* peerDependencies
  const fallbackPeer = compat.evaluateManifestPeers({
    peerDependencies: { '@deepseek-ai/dsh-tools': '0.2.0' },
  }, '0.3.0-rc.5')
  assert.equal(fallbackPeer.compatible, false)
  assert.deepEqual(fallbackPeer.peers, [{ name: '@deepseek-ai/dsh-tools', range: '0.2.0' }])
})

test('market.verifyNpmManifestShape：按需提取 engines.dsh，无该字段时保持原返回形态', () => {
  const withoutEngines = market.verifyNpmManifestShape({
    name: 'dshmarket',
    version: '1.70.0',
    dsh: { bundle: { patch: './p.yml' } },
  }, 'dshmarket')
  assert.deepEqual(withoutEngines, { name: 'dshmarket', version: '1.70.0', peerDependencies: {} })

  const withEngines = market.verifyNpmManifestShape({
    name: 'dshmarket',
    version: '1.70.0',
    engines: { dsh: '>=0.3.0-rc.1' },
    dsh: { bundle: { patch: './p.yml' } },
  }, 'dshmarket')
  assert.deepEqual(withEngines.engines, { dsh: '>=0.3.0-rc.1' })
})

test('market.verifyNpmPackage：官方源 429/5xx 自动回退 npmmirror，404 绝不盲目回退', async () => {
  const prevFetch = globalThis.fetch
  const requested = []
  try {
    // 1) 官方源 429 → 回退 npmmirror 成功
    globalThis.fetch = async (url) => {
      requested.push(String(url))
      if (String(url).startsWith('https://registry.npmjs.org/')) {
        return { ok: false, status: 429, url, json: async () => ({}) }
      }
      if (String(url).startsWith('https://registry.npmmirror.com/')) {
        const body = Buffer.from(JSON.stringify({ name: 'dshmarket', version: '1.99.0', engines: { dsh: '>=0.3.0' }, dsh: { bundle: { patch: './p.yml' } } }))
        return {
          ok: true, status: 200, url,
          headers: { get: () => String(body.length) },
          arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
        }
      }
      throw new Error('unexpected url: ' + url)
    }
    const ok = await market.verifyNpmPackage('dshmarket')
    assert.equal(ok.version, '1.99.0')
    assert.deepEqual(ok.engines, { dsh: '>=0.3.0' })
    assert.equal(requested.length, 2)
    assert.match(requested[0], /^https:\/\/registry\.npmjs\.org\//)
    assert.match(requested[1], /^https:\/\/registry\.npmmirror\.com\//)

    // 2) 官方源 404 → 不回退镜像，直接失败
    requested.length = 0
    globalThis.fetch = async (url) => {
      requested.push(String(url))
      return { ok: false, status: 404, url, json: async () => ({}) }
    }
    await assert.rejects(() => market.verifyNpmPackage('dsh-nonexistent-pkg-xyz'), /HTTP 404/)
    assert.equal(requested.length, 1, 'HTTP 404 不应回退到镜像源')
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('market.verifyNpmPackage：Electron net.fetch 空 url 不应误判为跨源跳转', async () => {
  const prevFetch = globalThis.fetch
  try {
    const body = Buffer.from(JSON.stringify({ name: 'dshmarket', version: '1.99.0', dsh: { bundle: { patch: './p.yml' } } }))
    globalThis.fetch = async () => ({
      status: 200, url: '', redirected: false,
      headers: { get: () => String(body.length) },
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    })
    const ok = await market.verifyNpmPackage('dshmarket')
    assert.equal(ok.version, '1.99.0')

    globalThis.fetch = async () => ({
      status: 200, url: 'https://evil.example/dshmarket', redirected: true,
      arrayBuffer: async () => new ArrayBuffer(0),
    })
    await assert.rejects(() => market.verifyNpmPackage('dshmarket'), /redirect escaped allowed origin/)
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('market.resolveInstallRegistries：默认走 npmmirror→官方回退，私有源绝不回退公网镜像', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dshl-reg-'))
  try {
    const prevEnv = process.env.npm_config_registry
    delete process.env.npm_config_registry
    try {
      // 默认公网：npmmirror 优先 + 官方源兜底
      market.initMarket({ home: tmp, envDetect: null, log: () => {}, getConfig: () => ({}) })
      assert.deepEqual(market.resolveInstallRegistries(), ['https://registry.npmmirror.com/', null])

      // 显式配置了企业私有源：只用该私有源，绝不把私有包请求发往公网镜像
      market.initMarket({ home: tmp, envDetect: null, log: () => {}, getConfig: () => ({ npmRegistry: 'https://npm.internal.example/' }) })
      assert.deepEqual(market.resolveInstallRegistries(), ['https://npm.internal.example/'])

      // profile 目录 .npmrc 配置了私有源：原样尊重（传 null 让 pnpm 使用本地配置）
      const pDir = path.join(tmp, 'profiles', 'web')
      fs.mkdirSync(pDir, { recursive: true })
      fs.writeFileSync(path.join(pDir, '.npmrc'), 'registry=https://private.corp.local/\n')
      market.initMarket({ home: tmp, envDetect: null, log: () => {}, getConfig: () => ({}) })
      assert.deepEqual(market.resolveInstallRegistries(), [null])
    } finally {
      if (prevEnv !== undefined) process.env.npm_config_registry = prevEnv
      else delete process.env.npm_config_registry
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('checkManagedPluginUpdates：包含 dshmarket、有界并发、强制刷新清旧错并保留失败记录', async () => {
  const src = sliceFn(main, 'async function checkManagedPluginUpdates(options) {')
  const cache = new Map([['dshmarket', { version: '1.50.0', peerDependencies: {}, at: 1 }]])
  const errors = new Map([['stale-pkg', 'old error']])
  let inFlight = 0
  let maxInFlight = 0
  const queried = []
  const ctx = {
    npmVersionCache: cache,
    npmVersionAttemptAt: new Map(),
    npmVersionErrors: errors,
    pluginUpdateCheckPromise: null,
    MANAGED_NPM_PLUGINS: Array.from({ length: 8 }, (_, i) => ({ npm: 'pkg-' + i })),
    resolveNpmVersion: async (npm) => {
      queried.push(npm)
      inFlight++
      if (inFlight > maxInFlight) maxInFlight = inFlight
      await new Promise((r) => setTimeout(r, 8))
      inFlight--
      if (npm === 'pkg-2') { errors.set(npm, 'HTTP 429'); return '' }
      cache.set(npm, { version: '2.0.0', peerDependencies: {}, at: Date.now() })
      return '2.0.0'
    },
    broadcastState: () => {},
    buildPluginCatalog: () => [],
    market: { PLUGIN_NAME: 'dshmarket', getState: () => ({}) },
    Config: { pluginNotes: {} },
  }
  const names = Object.keys(ctx)
  const fn = new Function(...names, src + '\nreturn checkManagedPluginUpdates')(...names.map((k) => ctx[k]))
  await fn({ force: true })
  assert.ok(queried.includes('dshmarket'), '必须包含插件市场 dshmarket')
  assert.equal(queried.length, 9, 'dshmarket + 8 个 npm 插件都要检查')
  assert.ok(maxInFlight <= 4, '并发数必须受控（≤4），实际 ' + maxInFlight)
  assert.equal(errors.has('stale-pkg'), false, 'force 刷新应清掉旧错误记录')
  assert.equal(errors.get('pkg-2'), 'HTTP 429', '本轮失败的包应保留在 npmVersionErrors 中')
})

test('resolveNpmVersion：失败退避使用短窗口（60s）而非长 TTL，并缓存 engines 字段', async () => {
  assert.match(main, /const NPM_VERSION_FAIL_TTL_MS = 60 \* 1000/)
  const src = sliceFn(main, 'async function resolveNpmVersion(name) {')
  const cache = new Map()
  const errors = new Map()
  const attemptAt = new Map()
  let calls = 0
  const ctx = {
    npmVersionCache: cache,
    MANAGED_NPM_PLUGINS: [],
    NPM_VERSION_TTL_MS: 5 * 60 * 1000,
    NPM_VERSION_FAIL_TTL_MS: 60 * 1000,
    npmVersionErrors: errors,
    npmVersionAttemptAt: attemptAt,
    log: () => {},
    market: {
      verifyNpmPackage: async (name) => {
        calls++
        if (calls === 1) throw new Error('HTTP 429')
        return { name, version: '1.80.0', peerDependencies: {}, engines: { dsh: '>=0.3.0' } }
      },
    },
  }
  const names = Object.keys(ctx)
  const fn = new Function(...names, src + '\nreturn resolveNpmVersion')(...names.map((k) => ctx[k]))
  assert.equal(await fn('dshmarket'), '')
  // 模拟 61 秒后（短于 5 分钟成功 TTL，但超过 60s 失败退避）：自动恢复重试
  attemptAt.set('dshmarket', Date.now() - 61 * 1000)
  assert.equal(await fn('dshmarket'), '1.80.0')
  assert.deepEqual(cache.get('dshmarket').engines, { dsh: '>=0.3.0' })
})

test('buildPluginCatalog：dshmarket 完整支持更新检测、可更新按钮、门禁预判与版本检查失败字段', () => {
  const src = [
    'function cleanInstalledVersion(spec) {',
    'function pluginBusyLabel(action) {',
    'function pluginCardActions(opts) {',
    'function pluginGateReason(name, targetVersion, gate) {',
    'function pluginGateConfirmBody(name, targetVersion, gate) {',
    'function pluginReceiptText(raw) {',
    'function pluginRepoOf(id) {',
    'function pluginTagsOf(opts) {',
    'function pluginSetupSelected(id) {',
    'function buildPluginCatalog(marketState, notes) {',
  ].map((sig) => sliceFn(main, sig)).join('\n')

  const cache = new Map([
    ['dshmarket', { version: '1.80.0', peerDependencies: {}, at: Date.now() }],
    ['pkg-err', { version: '1.0.0', peerDependencies: {}, at: Date.now() }],
  ])
  const errors = new Map([['pkg-err', 'HTTP 429']])
  let gateState = 'ok'
  const ctx = {
    MANAGED_NPM_PLUGINS: [
      { id: 'err-p', order: 20, npm: 'pkg-err', name: '故障插件', subtitle: 'pkg-err', description: 'd', icon: '⚡', category: 'c' },
    ],
    PLUGIN_MARKET_REPO: 'https://github.com/dsh-market/dsh-market',
    pluginRepo,
    LAST_CHANGE_TTL_MS: 60000,
    Config: { pluginSetupChoice: 'install', pluginSetupSelectedIds: null, pluginMarketDeclined: false, pluginNotes: {} },
    pluginActionBusy: new Map(),
    pluginGateVerdict: (name) => name === 'dshmarket'
      ? { state: gateState, dshVersion: '0.3.0', peers: gateState === 'gated' ? [{ name: 'engines.dsh', range: '>=0.4.0' }] : [], reason: gateState }
      : { state: 'ok', dshVersion: '0.3.0', peers: [], reason: 'ok' },
    market: {
      PLUGIN_NAME: 'dshmarket',
      getState: () => ({ installed: true, installedPackageVersion: '1.0.0', version: '1.0.0', busy: '', error: '', lastChange: '' }),
    },
    pluginSwitch: { isDisabled: () => false, canToggle: () => true },
    pluginInventoryCards: () => [],
    npmVersionCache: cache,
    npmVersionErrors: errors,
    officialDshBundleInfo: () => null,
    runningDshVersion: () => '0.3.0',
    semver,
    pluginAutoDeclined: () => false,
    pluginActivation,
    activationIssueOf: () => undefined,
  }
  const names = Object.keys(ctx)
  const build = new Function(...names, src + '\nreturn buildPluginCatalog')(...names.map((k) => ctx[k]))

  // 1) dshmarket 有新版且兼容 → outdated=true + 「可更新」+「更新到 v1.80.0」按钮
  const cards = build({ installed: true, installedPackageVersion: '1.66.3', version: '^1.66.3', busy: '', error: '', lastChange: '' }, {})
  const mCard = cards.find((c) => c.id === 'dshmarket')
  assert.equal(mCard.version, '1.66.3')
  assert.equal(mCard.latestVersion, '1.80.0')
  assert.equal(mCard.outdated, true)
  assert.equal(mCard.status.label, '可更新')
  assert.equal(mCard.actions[0].action, 'update')
  assert.equal(mCard.actions[0].label, '更新到 v1.80.0')

  // 2) dshmarket 新版触发门禁 → 按钮自动换为「授权并更新到 v1.80.0」
  gateState = 'gated'
  const gatedCard = build({ installed: true, installedPackageVersion: '1.66.3', version: '^1.66.3', busy: '', error: '', lastChange: '' }, {})
    .find((c) => c.id === 'dshmarket')
  assert.equal(gatedCard.gate.state, 'gated')
  assert.equal(gatedCard.actions[0].action, 'grant-update')
  assert.match(gatedCard.actions[0].label, /授权并更新到 v1\.80\.0/)

  // 3) 查询失败的插件卡片必须携带 versionCheckError，供前端区分「版本检查失败」与「已是最新」
  const errCard = cards.find((c) => c.id === 'err-p')
  assert.equal(errCard.versionCheckError, 'HTTP 429')
})

test('一键更新与单卡动作支持 dshmarket，且一键更新强制刷新缓存', () => {
  assert.match(main, /if \(card\.id === 'dshmarket'\) \{\s*\n\s*targets\.push\(\{ key: 'dshmarket', label: '插件市场', gated, run: \(\) => installManagedMarket\(\{ force: true, defer: true, action: 'update' \}\) \}\)/)
  assert.match(main, /await checkManagedPluginUpdates\(\{ force: true \}\)/)
  assert.match(main, /if \(act === 'grant-update'\) return installManagedMarket\(\{ force: true, defer, grantExemption: true, action: 'update' \}\)/)
  assert.match(main, /const fetchFn = \(typeof electronNet !== 'undefined' && electronNet && typeof electronNet\.fetch === 'function'\)/, '飞书反馈请求应优先走 electron.net.fetch 以遵循系统代理')
})

test('插件卡片渲染：versionCheckError 时显示「版本检查失败」而非「已是最新」，刷新提示无竞态', () => {
  const start = app.indexOf('function pluginCardEl(')
  const end = app.indexOf('function isProfileInventoryCard(', start)
  assert.ok(start > 0 && end > start)
  const makeEl = (tag) => {
    const node = {
      tag, className: '', title: '', textContent: '', children: [], dataset: {},
      classList: { _s: new Set(), toggle(k, on) { if (on) this._s.add(k); else this._s.delete(k) } },
      appendChild(c) { this.children.push(c); return c },
      setAttribute() {},
    }
    Object.defineProperty(node, 'childNodes', { get: () => node.children })
    return node
  }
  const collectTexts = (n) => [n.textContent, ...(n.children || []).flatMap(collectTexts)].filter(Boolean)
  const fn = new Function('document', 'isProfileInventoryCard', 'pluginOpBusyNow', 'pluginGateHint',
    app.slice(start, end) + '\nreturn pluginCardEl')(
    { createElement: makeEl }, () => false, () => false, () => '',
  )
  // 查询失败时：即使 latestVersion 恰好等于 version（旧缓存回退），也必须报「版本检查失败」而非「已是最新」
  const errEl = fn({
    id: 'p1', name: '测试插件', installed: true, enabled: true,
    version: '1.0.0', latestVersion: '1.0.0', outdated: false,
    versionCheckError: 'HTTP 429', actions: [], tags: [],
  })
  const texts = collectTexts(errEl)
  assert.ok(texts.includes('版本检查失败'), '应明确提示版本检查失败，实际：' + JSON.stringify(texts))
  assert.ok(!texts.includes('已是最新'), '查询失败时绝不能显示「已是最新」')

  // 刷新按钮优先按本次返回的 fresh 卡片错误计数（不依赖异步广播顺序）
  assert.match(app, /const cardErrCount = \(fresh \|\| \[\]\)\.filter\(\(p\) => p && p\.versionCheckError\)\.length;/)
})
