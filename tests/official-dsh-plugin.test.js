// tests/official-dsh-plugin.test.js — 侧边对话（officialDsh）收录与「未来转官方内置」契约。
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const market = require('../market')
const pluginSwitch = require('../plugin-switch')
const pluginCompat = require('../dsh-plugin-compat')
const pluginActivation = require('../plugin-activation')
const pluginRepo = require('../plugin-repo')

const root = path.resolve(__dirname, '..')
const main = fs.readFileSync(path.join(root, 'main.js'), 'utf8').replace(/\r\n?/gu, '\n')
const SIDECHAT = '@deepseek-ai/dsh-client-ui-sidechat'

function sliceFn(startMarker, endMarker = '\n}\n') {
  const s = main.indexOf(startMarker)
  assert.ok(s >= 0, '找不到源码片段：' + startMarker)
  const e = main.indexOf(endMarker, s)
  assert.ok(e > s, '找不到结束标记：' + startMarker)
  return main.slice(s, e + endMarker.length)
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(data, null, 2))
}

// 造一棵假的 DSH 安装树：top/node_modules/@deepseek-ai/dsh/package.json + 嵌套 node_modules。
function makeInstallTree(anchorDeps = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dshl-shipped-'))
  const topModules = path.join(rootDir, 'node_modules')
  const dshDir = path.join(topModules, '@deepseek-ai', 'dsh')
  writeJson(path.join(dshDir, 'package.json'), { name: '@deepseek-ai/dsh', version: '0.3.0-rc.4', dependencies: anchorDeps })
  return { rootDir, topModules, appModules: path.join(dshDir, 'node_modules'), dshDir, installModulesDirs: [topModules, path.join(dshDir, 'node_modules')] }
}

function writePkg(dir, name, version, patchText) {
  writeJson(path.join(dir, 'package.json'), { name, version, dsh: { bundle: { patch: './cordis.patch.yml' } } })
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), patchText || ('- insert:\n    - id: ui-sidechat\n      name: \'' + name + '\'\n'))
}

test('readShippedBundle：只认 @deepseek-ai/dsh 安装清单 dependencies（与 DSH 插件管理器 shipped 同判据）', (t) => {
  const tree = makeInstallTree({ '@deepseek-ai/dsh-base': '0.3.0-rc.4' })
  t.after(() => fs.rmSync(tree.rootDir, { recursive: true, force: true }))
  // 即使在安装树 node_modules 里能读到包、甚至在 profile bundles 里，只要不在 installation.dependencies 就不算内置
  writePkg(path.join(tree.appModules, ...SIDECHAT.split('/')), SIDECHAT, '0.3.0-rc.4')
  assert.equal(pluginCompat.readShippedBundle(tree.installModulesDirs, SIDECHAT), null, '不在安装 dependencies 里就不是内置')
  assert.equal(pluginCompat.readShippedBundle([], SIDECHAT), null, '读不到安装清单时 fail-closed 返回 null')
  assert.equal(pluginCompat.readShippedBundle(tree.installModulesDirs, 'bad name; rm'), null, '非法包名拒绝')

  // 转成内置：写入 @deepseek-ai/dsh 的 dependencies，嵌套 node_modules 里的真实副本优先于顶层残留旧副本
  writeJson(path.join(tree.dshDir, 'package.json'), { name: '@deepseek-ai/dsh', version: '0.3.0-rc.4', dependencies: { '@deepseek-ai/dsh-base': '0.3.0-rc.4', [SIDECHAT]: '0.3.0-rc.4' } })
  writePkg(path.join(tree.topModules, ...SIDECHAT.split('/')), SIDECHAT, '0.3.0-rc.1')
  const info = pluginCompat.readShippedBundle(tree.installModulesDirs, SIDECHAT)
  assert.ok(info, '进安装清单 dependencies 后必须判为内置')
  assert.equal(info.version, '0.3.0-rc.4', '版本取 DSH 实际解析的那份（dsh/node_modules 优先于顶层旧副本）')
  assert.ok(info.dir.startsWith(tree.appModules), '目录指向 dsh/node_modules 下的包')
})

test('升级兼容预判安装树优先：内置化后 profile 残留旧副本不再误报 incompatible', (t) => {
  const tree = makeInstallTree({ [SIDECHAT]: '0.3.0-rc.5' })
  t.after(() => fs.rmSync(tree.rootDir, { recursive: true, force: true }))
  writePkg(path.join(tree.appModules, ...SIDECHAT.split('/')), SIDECHAT, '0.3.0-rc.5')
  writeJson(path.join(tree.appModules, ...SIDECHAT.split('/'), 'package.json'), {
    name: SIDECHAT, version: '0.3.0-rc.5', dsh: { bundle: { patch: './cordis.patch.yml' } }, peerDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.5' },
  })
  const profileDir = path.join(tree.rootDir, 'profile')
  writeJson(path.join(profileDir, 'package.json'), { dependencies: { [SIDECHAT]: '0.3.0-rc.4' }, dsh: { profile: { bundles: [SIDECHAT] } } })
  writeJson(path.join(profileDir, 'node_modules', ...SIDECHAT.split('/'), 'package.json'), {
    name: SIDECHAT, version: '0.3.0-rc.4', dsh: { bundle: { patch: './cordis.patch.yml' } }, peerDependencies: { '@deepseek-ai/dsh-agent': '0.3.0-rc.4' },
  })
  const r = pluginCompat.checkProfileCompat({ profileDir, installModulesDirs: tree.installModulesDirs, targetVersion: '0.3.0-rc.5' })
  assert.equal(r.ok, true)
  assert.deepEqual(r.incompatible, [], 'DSH 实际加载安装树的 0.3.0-rc.5，不能拿 profile 残留旧副本报不兼容')
  assert.deepEqual(r.skippedInBox, [SIDECHAT], '内置包归入 skippedInBox（随 DSH 一起换版本）')
})

test('market：targetVersion 走精确版本查询与安装，拒绝非精确版本；不传 targetVersion 仍走 latest', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshl-sidechat-market-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const profile = path.join(home, 'profiles', 'web')
  writeJson(path.join(profile, 'package.json'), { dependencies: {}, dsh: { profile: { bundles: [] } } })
  const argvFile = path.join(home, 'argv.json')
  const bin = path.join(home, 'fake-dsh.cjs')
  fs.writeFileSync(bin, [
    "const fs=require('node:fs'),path=require('node:path');",
    "const args=process.argv.slice(2);fs.writeFileSync(" + JSON.stringify(argvFile) + ",JSON.stringify(args));",
    "const spec=args.find(a=>a.startsWith('" + '@deepseek-ai/dsh-client-ui-sidechat@' + "'));",
    "const v=spec.slice(spec.lastIndexOf('@')+1);const pkg=" + JSON.stringify(SIDECHAT) + ";",
    "const m=JSON.parse(fs.readFileSync('package.json','utf8'));m.dependencies[pkg]=v;m.dsh.profile.bundles.push(pkg);fs.writeFileSync('package.json',JSON.stringify(m));",
    "const pd=path.join('node_modules','@deepseek-ai','dsh-client-ui-sidechat');fs.mkdirSync(pd,{recursive:true});fs.writeFileSync(path.join(pd,'package.json'),JSON.stringify({name:pkg,version:v,dsh:{bundle:{patch:'./cordis.patch.yml'}}}));",
    "console.log('Done');",
  ].join('\n'))
  const urls = []
  let latestVersion = '0.2.3-alpha.3'
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = String(url)
    urls.push(u)
    const v = u.endsWith('/latest') ? latestVersion : decodeURIComponent(u.slice(u.lastIndexOf('/') + 1))
    return { status: 200, url: u, arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({
      name: SIDECHAT, version: v, peerDependencies: { '@deepseek-ai/dsh-agent': v }, dsh: { bundle: { patch: './cordis.patch.yml' } },
    })).buffer }
  })
  market.initMarket({ home, log: () => {}, envDetect: { detectEnv: async () => ({ plan: { nodeCmd: process.execPath, dshBin: bin }, pnpm: { status: 'ok', path: process.execPath } }) } })

  const r = await market.installByName(SIDECHAT, { force: true, targetVersion: '0.3.0-rc.4' })
  assert.equal(r.ok, true, r.error)
  assert.equal(urls[0], 'https://registry.npmjs.org/' + encodeURIComponent(SIDECHAT) + '/0.3.0-rc.4', '必须查精确版本 manifest，不查 /latest')
  const args = JSON.parse(fs.readFileSync(argvFile, 'utf8'))
  assert.ok(args.includes(SIDECHAT + '@0.3.0-rc.4'), 'dsh plugin add 收到的必须是精确到当前 DSH 版本的包@版本：' + args.join(' '))

  // fail-closed：非精确 targetVersion（如 latest / ^range）不发请求、不跑 CLI
  for (const bad of ['latest', 'next', '^0.3.0-rc.4', '']) {
    const beforeUrls = urls.length
    const badRes = await market.installByName(SIDECHAT, { force: true, targetVersion: bad })
    assert.equal(badRes.ok, false, '非法 targetVersion 必须拒绝：' + bad)
    assert.match(badRes.error, /精确版本/)
    assert.equal(urls.length, beforeUrls, '非法版本在联网前就拒绝')
  }
  assert.equal(await market.verifyNpmPackage(SIDECHAT, 'next').then(() => 'ok', (e) => e.message), 'npm 未提供精确的版本号', 'verifyNpmPackage 同样拒绝 dist-tag 名')

  // registry 返回的版本与请求不一致：视为校验失败，不装
  latestVersion = '0.3.0-rc.9'
  urls.length = 0
  const badUrl = 'https://registry.npmjs.org/' + encodeURIComponent(SIDECHAT) + '/latest'
  t.mock.method(globalThis, 'fetch', async (url) => {
    const u = String(url)
    urls.push(u)
    return { status: 200, url: u, arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({
      name: SIDECHAT, version: '0.3.0-rc.9', dsh: { bundle: { patch: './cordis.patch.yml' } },
    })).buffer }
  })
  const mismatch = await market.installByName(SIDECHAT, { force: true, targetVersion: '0.3.0-rc.4' })
  assert.equal(mismatch.ok, false)
  assert.match(mismatch.error, /不一致/)

  // 不带版本参数的 verifyNpmPackage 仍走 /latest
  const v = await market.verifyNpmPackage(SIDECHAT)
  assert.equal(v.version, '0.3.0-rc.9')
  assert.equal(urls[urls.length - 1], badUrl, '不传版本时保持原 latest 行为')
  assert.equal(latestVersion, '0.3.0-rc.9')
})

test('plugin-switch：内置 bundle 无 profile 依赖也能按真实启停，普通包仍 fail-closed', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshl-sidechat-switch-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const profile = path.join(home, 'profiles', 'web')
  writeJson(path.join(profile, 'package.json'), { dependencies: {}, dsh: { profile: { bundles: [] } } })
  const installPkgDir = path.join(home, 'install', 'node_modules', '@deepseek-ai', 'dsh-client-ui-sidechat')
  writePkg(installPkgDir, SIDECHAT, '0.3.0-rc.5')
  const resolveInstallPackageDir = (name) => (name === SIDECHAT ? installPkgDir : '')
  pluginSwitch.initPluginSwitch({ home, resolveInstallPackageDir })
  t.after(() => pluginSwitch.initPluginSwitch({ home: '' }))

  assert.equal(pluginSwitch.canToggle(SIDECHAT), true, '从安装树 patch 找到 ui-sidechat 行')
  assert.equal(pluginSwitch.isDisabled(SIDECHAT), true, '不在 bundles 里即视为关闭')
  const on = pluginSwitch.setEnabled(SIDECHAT, true)
  assert.equal(on.ok, true, on.error)
  const manifestOn = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'))
  assert.deepEqual(manifestOn.dsh.profile.bundles, [SIDECHAT], '开启把内置 bundle 写回 bundles')
  assert.deepEqual(manifestOn.dependencies, {}, '不伪造 profile dependencies（包由安装树提供）')
  assert.equal(pluginSwitch.isDisabled(SIDECHAT), false)

  const off = pluginSwitch.setEnabled(SIDECHAT, false)
  assert.equal(off.ok, true, off.error)
  assert.equal(pluginSwitch.isDisabled(SIDECHAT), true)
  assert.match(fs.readFileSync(path.join(profile, 'cordis.patch.yml'), 'utf8'), /ui-sidechat[\s\S]{0,80}disabled: true/, '关闭写入行级 disabled: true')

  // 非内置包（resolver 给空串）绝不能绕过 dependencies 检查
  assert.equal(pluginSwitch.setEnabled('dsh-some-external', true).ok, false)
  const manifestEnd = JSON.parse(fs.readFileSync(path.join(profile, 'package.json'), 'utf8'))
  assert.ok(!manifestEnd.dsh.profile.bundles.includes('dsh-some-external'), '普通包不在 dependencies 时拒绝登记 bundles')
})

function buildCatalogHarness() {
  const names = [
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
  ].map((sig) => sliceFn(sig)).join('\n')
  return (overrides) => {
    const registry = [{
      id: 'sidechat', order: 32, npm: SIDECHAT, name: '侧边对话', subtitle: SIDECHAT,
      description: 'desc', icon: '🔀', category: '会话管理', repo: 'https://github.com/deepseek-ai/deepseek-harness',
      official: true, officialDsh: true,
    }]
    const state = {
      raw: { installed: false, bundle: false, version: '', installedPackageVersion: '', busy: '', error: '', lastChange: '' },
      shipped: null,
      dshVersion: '0.3.0-rc.4',
      disabled: false,
      canToggle: true,
      cache: new Map(),
      ...overrides,
    }
    const ctx = {
      MANAGED_NPM_PLUGINS: registry,
      PLUGIN_MARKET_REPO: 'https://github.com/dsh-market/dsh-market',
      pluginRepo,
      LAST_CHANGE_TTL_MS: 60000,
      Config: { pluginSetupChoice: 'install', pluginSetupSelectedIds: null, pluginMarketDeclined: false, pluginNotes: {} },
      pluginActionBusy: new Map(),
      pluginGateVerdict: () => ({ state: 'ok', dshVersion: state.dshVersion, peers: [], reason: 'ok' }),
      market: { PLUGIN_NAME: 'dshmarket', getState: () => state.raw },
      pluginSwitch: { isDisabled: () => state.disabled, canToggle: () => state.canToggle },
      pluginInventoryCards: () => [],
      npmVersionCache: state.cache,
      officialDshBundleInfo: () => state.shipped,
      runningDshVersion: () => state.dshVersion,
      semver: require('semver'),
      pluginAutoDeclined: () => false,
      pluginActivation,
      activationIssueOf: () => undefined,
    }
    const keys = Object.keys(ctx)
    const build = new Function(...keys, names + '\nreturn buildPluginCatalog')(...keys.map((k) => ctx[k]))
    const cards = build({ installed: false }, {})
    return cards
  }
}

test('卡片目录：外置态只按当前 DSH 版本给目标与更新，内置后整张卡片不再出现', () => {
  const run = buildCatalogHarness()
  const sidechatOf = (cards) => cards.find((c) => c.id === 'sidechat')
  // 未安装：给「安装」；官方实验包不挂「官方推荐」（fixture 故意保留 official: true 验证防御）
  let card = sidechatOf(run())
  assert.equal(card.installed, false)
  assert.equal(card.actions[0].action, 'install')
  assert.deepEqual(card.tags, [], '官方实验包不挂官方推荐标签')

  // DSH 升到 0.3.0-rc.5，缓存还是旧目标 0.3.0-rc.4：绝不拿旧版本当目标
  card = sidechatOf(run({ raw: { installed: true, bundle: true, installedPackageVersion: '0.3.0-rc.4', version: '0.3.0-rc.4' }, dshVersion: '0.3.0-rc.5', cache: new Map([[SIDECHAT, { version: '0.3.0-rc.4' }]]) }))
  assert.equal(card.latestVersion, '', '缓存目标版本与当前 DSH 不一致时不展示旧目标')
  assert.equal(card.outdated, false)

  // 缓存补齐 pkg@0.3.0-rc.5 后：提示更新到精确配套版本
  card = sidechatOf(run({ raw: { installed: true, bundle: true, installedPackageVersion: '0.3.0-rc.4', version: '0.3.0-rc.4' }, dshVersion: '0.3.0-rc.5', cache: new Map([[SIDECHAT, { version: '0.3.0-rc.5' }]]) }))
  assert.equal(card.outdated, true)
  assert.deepEqual(card.actions.map((a) => a.label), ['更新到 v0.3.0-rc.5', '卸载'])

  // 转为官方内置：整张卡片不再出现（无论 profile 是否还残留旧依赖副本、是否仍在 bundles 里启用）
  for (const raw of [
    { installed: true, bundle: true, installedPackageVersion: '0.3.0-rc.4', version: '0.3.0-rc.4' },
    { installed: false, bundle: false },
  ]) {
    const cards = run({ raw, shipped: { version: '0.3.0-rc.5', dir: 'D:/install/pkg' }, dshVersion: '0.3.0-rc.5' })
    assert.equal(sidechatOf(cards), undefined, '内置后 DSHL 插件页不应再显示侧边对话卡片')
    assert.deepEqual(cards.map((c) => c.id), ['dshmarket'], '其余卡片不受影响，计数只按可见卡片算')
  }
  // 也不会落进「Profile 中的其他插件」：注册表 known 仍含该包名（profileInventoryCards 按 known 排除）
  const inventory = require('../plugin-inventory')
  const mainRegistryNpm = new Function(main.slice(main.indexOf('const MANAGED_NPM_PLUGINS = ['), main.indexOf('\n]\n', main.indexOf('const MANAGED_NPM_PLUGINS = [')) + 3) + '; return MANAGED_NPM_PLUGINS')().map((d) => d.npm)
  const known = new Set(mainRegistryNpm.concat(['dshmarket']))
  assert.deepEqual(inventory.inventoryCards({ targets: [{ name: SIDECHAT, sources: ['dep', 'bundle'] }], known }), [],
    '内置后在「Profile 中的其他插件」分组里也不补卡片')
})

test('resolveNpmVersion：officialDsh 只查 pkg@DSH版本，DSH 版本未知时 fail-closed 不查 latest', async () => {
  const fnSrc = sliceFn('async function resolveNpmVersion(name) {')
  const calls = []
  let dshVersion = '0.3.0-rc.4'
  let shipped = null
  const ctx = {
    MANAGED_NPM_PLUGINS: [{ id: 'sidechat', npm: SIDECHAT, officialDsh: true }],
    npmVersionCache: new Map(),
    NPM_VERSION_TTL_MS: 600000,
    npmVersionErrors: new Map(),
    npmVersionAttemptAt: new Map(),
    runningDshVersion: () => dshVersion,
    officialDshBundleInfo: () => shipped,
    log: () => {},
    market: { verifyNpmPackage: async (name, v) => { calls.push([name, v]); return { version: v, peerDependencies: { '@deepseek-ai/dsh-agent': v } } } },
  }
  const keys = Object.keys(ctx)
  const resolve = new Function(...keys, fnSrc + '\nreturn resolveNpmVersion')(...keys.map((k) => ctx[k]))
  assert.equal(await resolve(SIDECHAT), '0.3.0-rc.4')
  assert.deepEqual(calls, [[SIDECHAT, '0.3.0-rc.4']])
  dshVersion = '0.3.0-rc.5'
  assert.equal(await resolve(SIDECHAT), '0.3.0-rc.5', 'DSH 换版本后即使 10 分钟 TTL 未到也重查新版本')
  dshVersion = ''
  calls.length = 0
  assert.equal(await resolve(SIDECHAT), '', 'DSH 版本未知时不给版本号')
  assert.equal(calls.length, 0, 'DSH 版本未知时绝不发起 /latest 查询')
  shipped = { version: '0.3.0-rc.6', dir: 'D:/install/pkg' }
  assert.equal(await resolve(SIDECHAT), '', '内置后不再给 npm 目标版本')
  assert.equal(calls.length, 0, '内置后不再轮询 npm 版本')
})

test('runNpmPluginAction：内置后拒绝安装/卸载但允许启停；未内置安装必须带 DSH 精确版本且版本未知时拒绝', async () => {
  const fnSrc = sliceFn('async function runNpmPluginAction(descriptor, action, opts = {}) {')
  const desc = { id: 'sidechat', npm: SIDECHAT, name: '侧边对话', officialDsh: true }
  async function run(action, opts = {}) {
    const calls = { install: [], uninstall: 0, setEnabled: [], defer: [] }
    const overrides = { shipped: null, dshVersion: '0.3.0-rc.4', profileInstalled: true, ...(opts.overrides || {}) }
    const shipped = overrides.shipped
    const dshVersion = overrides.dshVersion
    const profileInstalled = overrides.profileInstalled
    const ctx = {
      pluginSwitch: {
        rowIdsForPackage: () => ['ui-sidechat'], carrierDisableIds: () => [], isDisabled: () => false,
        pruneRows: () => ({ ok: true }), pruneCarrierForces: () => ({ ok: true }), removeRows: () => ({ ok: true }),
        setEnabled: (npm, on) => { calls.setEnabled.push([npm, on]); return { ok: true } },
      },
      market: {
        PROFILE_NAME: 'web',
        getState: () => ({ installed: profileInstalled }),
        installByName: async (npm, o) => { calls.install.push([npm, o]); return { ok: true, version: (o && o.targetVersion) || '' } },
        uninstallByName: async () => { calls.uninstall++; return { ok: true } },
      },
      officialDshBundleInfo: () => shipped,
      runningDshVersion: () => dshVersion,
      resolveNpmVersion: async () => dshVersion,
      grantVersionExemptionFor: async () => ({ ok: true }),
      notePluginAutoDeclined: () => {},
      bridgePatch: { apply: () => {} },
      DSH_PROFILE_DIR: 'D:/profile',
      log: () => {},
      deferPluginChange: (...a) => calls.defer.push(a),
      applyPluginChange: async () => ({ ok: true }),
      broadcastState: () => {},
    }
    const keys = Object.keys(ctx)
    const fn = new Function(...keys, fnSrc + '\nreturn runNpmPluginAction')(...keys.map((k) => ctx[k]))
    const r = await fn(desc, action, { defer: true })
    return { r, calls }
  }

  let out = await run('uninstall', { overrides: { shipped: { version: '0.3.0-rc.5', dir: 'D:/pkg' } } })
  assert.equal(out.r.ok, false)
  assert.match(out.r.error, /已内置/)
  assert.equal(out.calls.uninstall, 0, '内置后卸载在主进程被拒绝，绝不调用卸载器')

  for (const act of ['install', 'update', 'reinstall']) {
    out = await run(act, { overrides: { shipped: { version: '0.3.0-rc.5', dir: 'D:/pkg' }, profileInstalled: false } })
    assert.equal(out.r.ok, false)
    assert.equal(out.calls.install.length, 0, act + '：内置后不再单独安装')
  }

  out = await run('enable', { overrides: { shipped: { version: '0.3.0-rc.5', dir: 'D:/pkg' }, profileInstalled: false } })
  assert.equal(out.r.ok, true, '内置包不在 profile dependencies 时也能开启（开关写 bundles/patch）')
  assert.deepEqual(out.calls.setEnabled, [[SIDECHAT, true]])

  out = await run('install', { overrides: { shipped: null, profileInstalled: false, dshVersion: '' } })
  assert.equal(out.r.ok, false)
  assert.match(out.r.error, /未探测到当前 DSH 版本/)
  assert.equal(out.calls.install.length, 0, 'DSH 版本未知时拒绝安装，绝不退回 latest')

  out = await run('install', { overrides: { shipped: null, profileInstalled: false, dshVersion: '0.3.0-rc.4' } })
  assert.equal(out.r.ok, true)
  assert.equal(out.calls.install[0][1].targetVersion, '0.3.0-rc.4', '传给 installByName 的 targetVersion 就是当前 DSH 版本')
})
