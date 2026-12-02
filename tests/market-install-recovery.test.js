'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const market = require('../market')

for (const failFirst of [false, true]) {
  test(failFirst ? 'failed install then retry repairs the retained dependency' : 'clean install completes bundle registration', async (t) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshl-install-retry-'))
    t.after(() => fs.rmSync(home, { recursive: true, force: true }))
    const dir = path.join(home, 'profiles', 'web')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'package.json')
    fs.writeFileSync(file, JSON.stringify({ dependencies: { disabled: '1.0.0' }, dsh: { profile: { bundles: ['base'] } } }))
    const bin = path.join(home, 'fake-dsh.cjs')
    // Model pnpm persisting its dependency before a blocked postinstall. On a
    // retry, DSH leaves retained dependencies out of its new-bundle reconcile.
    fs.writeFileSync(bin, `
      const fs = require('node:fs'); const path = require('node:path');
      const file = path.join(process.cwd(), 'package.json');
      const m = JSON.parse(fs.readFileSync(file, 'utf8'));
      const first = !m.dependencies['recovery-pkg'];
      m.dependencies['recovery-pkg'] = '1.0.0';
      fs.writeFileSync(file, JSON.stringify(m));
      const pkgDir = path.join(process.cwd(), 'node_modules', 'recovery-pkg');
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({name:'recovery-pkg', version:'1.0.0', dsh:{bundle:{patch:'./cordis.patch.yml'}}}));
      fs.writeFileSync(path.join(pkgDir, 'cordis.patch.yml'), '- insert: []');
      if (${failFirst} && first) {
        console.error('[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: @dataiku/uv@0.12.0');
        console.error('x'.repeat(1200));
        console.error('UND_ERR_DESTROYED'); process.exitCode = 1;
      } else console.log('Done');
    `)
    t.mock.method(globalThis, 'fetch', async () => ({ status: 200,
      url: 'https://registry.npmjs.org/recovery-pkg/latest',
      arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ name: 'recovery-pkg', version: '1.0.0',
        dsh: { bundle: { patch: './cordis.patch.yml' } } })).buffer }))
    const logs = []
    market.initMarket({ home, log: (line) => logs.push(line), envDetect: { detectEnv: async () => ({
      plan: { nodeCmd: process.execPath, dshBin: bin }, pnpm: { status: 'ok', path: process.execPath },
    }) } })
    if (failFirst) {
      const failed = await market.installByName('recovery-pkg', { force: true })
      assert.equal(failed.ok, false)
      assert.equal(failed.env.kind, 'build-approval')
      assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).dsh.profile.bundles, ['base'])
      assert.ok(logs.some((line) => line.includes('IGNORED_BUILDS') && line.includes('UND_ERR_DESTROYED') && line.includes('x'.repeat(1200))))
    }
    const installed = await market.installByName('recovery-pkg', { force: true })
    assert.equal(installed.ok, true, installed.error)
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual(manifest.dsh.profile.bundles, ['base', 'recovery-pkg'])
    assert.equal(manifest.dependencies.disabled, '1.0.0')
    assert.equal(market.getState('recovery-pkg').error, '')
  })
}

// ---------- 受管白名单：构建脚本被 pnpm 拦下时自动批准一次 ----------

const isWin = process.platform === 'win32'

/**
 * 造一个「npm 全局安装」形态的 pnpm shim：
 * pnpm.cmd 里写着 %dp0%\node_modules\pnpm\bin\pnpm.mjs，真实实现由一个 node 脚本充当，
 * 这样测的就是生产路径（解析 JS 入口 → node 直跑），不依赖机器上装没装 pnpm。
 */
function fakePnpm(home) {
  const root = path.join(home, 'fake-pnpm')
  const log = path.join(home, 'pnpm-calls.log')
  const binDir = path.join(root, 'node_modules', 'pnpm', 'bin')
  fs.mkdirSync(binDir, { recursive: true })
  fs.writeFileSync(path.join(root, 'pnpm.cmd'), [
    '@ECHO off',
    'SETLOCAL',
    'SET dp0=%~dp0',
    '"%_prog%"  "%dp0%\\node_modules\\pnpm\\bin\\pnpm.mjs" %*',
  ].join('\r\n') + '\r\n')
  fs.writeFileSync(path.join(binDir, 'pnpm.mjs'), [
    'import { appendFileSync } from "node:fs"',
    'appendFileSync(' + JSON.stringify(log) + ', process.argv.slice(2).join(" ") + "\\n")',
  ].join('\n') + '\n')
  return { path: path.join(root, 'pnpm.cmd'), log }
}

function fakeDsh(home) {
  const bin = path.join(home, 'fake-dsh.cjs')
  // 第一次：依赖写进 profile，但 postinstall 被 pnpm 拦下（exit 1）；批准后第二次：成功。
  fs.writeFileSync(bin, [
    "const fs = require('node:fs'); const path = require('node:path');",
    "const file = path.join(process.cwd(), 'package.json');",
    "const m = JSON.parse(fs.readFileSync(file, 'utf8'));",
    "const first = !m.dependencies['recovery-pkg'];",
    "m.dependencies['recovery-pkg'] = '1.0.0';",
    "fs.writeFileSync(file, JSON.stringify(m));",
    "const pkgDir = path.join(process.cwd(), 'node_modules', 'recovery-pkg');",
    "fs.mkdirSync(pkgDir, { recursive: true });",
    "fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'recovery-pkg', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }));",
    "fs.writeFileSync(path.join(pkgDir, 'cordis.patch.yml'), '- insert: []');",
    "if (first) { console.error('[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: @dataiku/uv@0.12.0'); process.exitCode = 1 } else console.log('Done');",
  ].join('\n'))
  return bin
}

function buildApprovalFixture(t, opts = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dshl-build-approve-'))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const dir = path.join(home, 'profiles', 'web')
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'package.json')
  fs.writeFileSync(file, JSON.stringify({ dependencies: {}, dsh: { profile: { bundles: ['base'] } } }))
  t.mock.method(globalThis, 'fetch', async () => ({ status: 200,
    url: 'https://registry.npmjs.org/recovery-pkg/latest',
    arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ name: 'recovery-pkg', version: '1.0.0',
      dsh: { bundle: { patch: './cordis.patch.yml' } } })).buffer }))
  const pnpm = fakePnpm(home)
  market.initMarket({ home, log: () => {}, envDetect: { detectEnv: async () => ({
    plan: { nodeCmd: process.execPath, dshBin: (opts.fakeDsh || fakeDsh)(home) }, pnpm: { status: 'ok', path: pnpm.path },
  }) } })
  return { file, pnpm }
}

/** 真机首启实测的那种 dsh：依赖与 node_modules 都写好了，但进程打完 pnpm 的 "Done" 后不再退出。 */
function fakeDshHangsAfterInstall(home) {
  const bin = path.join(home, 'fake-dsh-hang.cjs')
  fs.writeFileSync(bin, [
    "const fs = require('node:fs'); const path = require('node:path');",
    "const file = path.join(process.cwd(), 'package.json');",
    "const m = JSON.parse(fs.readFileSync(file, 'utf8'));",
    "const first = !m.dependencies['recovery-pkg'];",
    "m.dependencies['recovery-pkg'] = '1.0.0';",
    "fs.writeFileSync(file, JSON.stringify(m));",
    "const pkgDir = path.join(process.cwd(), 'node_modules', 'recovery-pkg');",
    "fs.mkdirSync(pkgDir, { recursive: true });",
    "fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'recovery-pkg', version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }));",
    "fs.writeFileSync(path.join(pkgDir, 'cordis.patch.yml'), '- insert: []');",
    "if (first) { console.error('[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: @dataiku/uv@0.12.0'); process.exitCode = 1 }",
    "else { setInterval(() => {}, 1000) }",
  ].join('\n'))
  return bin
}

;(isWin ? test : test.skip)('批准构建脚本后 dsh 不退出：到点结束进程树，并按 pnpm 的结果补记 bundle', async (t) => {
  const { file } = buildApprovalFixture(t, { fakeDsh: fakeDshHangsAfterInstall })
  const started = Date.now()
  const r = await market.installByName('recovery-pkg', {
    force: true, buildAllowlist: ['@dataiku/uv@0.12.0'], retryTimeoutMs: 2000,
  })
  assert.equal(r.ok, true, r.error)
  assert.equal(r.recoveredAfterTimeout, true, '超时后要按 pnpm 已经落盘的结果补记，而不是判失败')
  assert.ok(Date.now() - started < 30000, '不能被 15 分钟的默认上限挂在首启流程里')
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(manifest.dsh.profile.bundles, ['base', 'recovery-pkg'], 'bundle 必须补上，否则插件算半装')
})

;(isWin ? test : test.skip)('受管白名单：构建脚本被拦 → 自动批准一次 → 重装成功', async (t) => {
  const { file, pnpm } = buildApprovalFixture(t)
  const r = await market.installByName('recovery-pkg', { force: true, buildAllowlist: ['@dataiku/uv@0.12.0'] })
  assert.equal(r.ok, true, r.error)
  assert.deepEqual(r.approvedBuilds, ['@dataiku/uv@0.12.0'])
  assert.match(fs.readFileSync(pnpm.log, 'utf8'), /approve-builds @dataiku\/uv/, '必须真的把包名交给 pnpm approve-builds')
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(manifest.dsh.profile.bundles, ['base', 'recovery-pkg'])
})

;(isWin ? test : test.skip)('白名单外的构建脚本不自动放行：保持待批准，交回用户确认', async (t) => {
  const { pnpm } = buildApprovalFixture(t)
  const r = await market.installByName('recovery-pkg', { force: true, buildAllowlist: ['@dataiku/uv@0.99.0'] })
  assert.equal(r.ok, false)
  assert.equal(r.env.kind, 'build-approval')
  assert.deepEqual(r.builds, ['@dataiku/uv@0.12.0'])
  assert.equal(fs.existsSync(pnpm.log), false, '版本不匹配时一个构建脚本都不许批准')
})
