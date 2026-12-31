// tests/audit-fixes-regression.test.js — 全仓深度审计修复回归测试（覆盖 7 项 P0、安全边界与 Wave 1–4 关键修复）
'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const root = path.resolve(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n?/gu, '\n')

// ---------- P0-6: plugin-switch 导出 pruneCarrierForces + 原子单次备份写盘 + carrier 禁用态 ----------
test('P0-6: plugin-switch 导出 pruneCarrierForces 且 setEnabled 单次原子写盘保留操作前备份', () => {
  const ps = require('../plugin-switch')
  assert.equal(typeof ps.pruneCarrierForces, 'function', 'pruneCarrierForces 必须被导出')

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dshl-ps-reg-'))
  try {
    ps.initPluginSwitch({ home: tmp })
    const profileDir = path.join(tmp, 'profiles', 'web')
    const pkgDir = path.join(profileDir, 'node_modules', 'demo-plugin')
    fs.mkdirSync(pkgDir, { recursive: true })
    fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({ name: 'web', dependencies: { 'demo-plugin': '1.0.0' } }), 'utf8')
    fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({
      name: 'demo-plugin',
      exports: { '.': './index.js' },
      dsh: { bundle: { id: 'demo-plugin', patch: './cordis.patch.yml' } },
    }), 'utf8')
    fs.writeFileSync(path.join(pkgDir, 'cordis.patch.yml'), [
      '- insert:',
      '    id: demo-row-1 # inline comment',
      '    name: demo-plugin',
      '- insert:',
      '    id: demo-row-2',
      '    name: demo-plugin/sub',
      '',
    ].join('\n'), 'utf8')
    const patchFile = path.join(profileDir, 'cordis.patch.yml')
    const initial = [
      '- id: other-plugin',
      '  disabled: false',
      '',
    ].join('\n')
    fs.writeFileSync(patchFile, initial, 'utf8')

    assert.equal(ps.isDisabled('demo-plugin', profileDir), false)
    const r1 = ps.setEnabled('demo-plugin', false)
    assert.equal(r1.ok, true)
    assert.equal(ps.isDisabled('demo-plugin', profileDir), true)

    // 操作前备份必须只落盘一份且保留最初状态（不会被同一次 setEnabled 内的二次写盘覆盖/多出副本）
    const baks = fs.readdirSync(profileDir).filter((n) => n.startsWith('cordis.patch.yml.bak-dshl-'))
    assert.equal(baks.length, 1, '一次多行 setEnabled 只应落盘并生成 1 份备份')
    assert.equal(fs.readFileSync(path.join(profileDir, baks[0]), 'utf8'), initial, '备份必须是本次操作前的原始内容')

    // 重新启用（单次写盘清除所有行）
    const r2 = ps.setEnabled('demo-plugin', true)
    assert.equal(r2.ok, true)
    assert.equal(ps.isDisabled('demo-plugin', profileDir), false)
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ---------- P0-1 / P0-3 / P0-4 / P0-5 / P0-7 接线回归 ----------
test('P0-1/3/4/5/7: 主进程关键修复接线在位', () => {
  const main = read('main.js')
  // P0-1: deterministicFailure 传入 eligible 与 count
  assert.match(main, /isDeterministic\(\{[^}]*eligible:\s*lastBootFailureInfo\.eligible === true[^}]*count:\s*lastBootFailure\.count/, 'P0-1: deterministicFailure 必须传入 { eligible, count }')
  // P0-3: MSI 迁移成功后清理 nodeGatePath
  assert.match(main, /installedMode === 'msi'[\s\S]{0,200}?Config\.nodeGatePath = ''/, 'P0-3: MSI 安装完成后必须清理 nodeGatePath')
  // P0-4: readProcessIdentity 用 ToFileTimeUtc 而非 Ticks
  assert.match(main, /ToFileTimeUtc\(\)/, 'P0-4: 进程启动时间必须使用 ToFileTimeUtc()')
  assert.doesNotMatch(main, /StartTime\.ToUniversalTime\(\)\.Ticks/, 'P0-4: 不应再使用 .Ticks 导致纪元偏移')
  // P0-5: withOwnedProfileStart 防重入死锁 + markReady 刷新桌面壳闸门
  assert.match(main, /profileOpStartDepth/, 'P0-5: 应通过 profileOpStartDepth 消除持锁重入自锁')
  const markReadyStart = main.indexOf('function markReady(')
  const markReadyEnd = main.indexOf('\nfunction ', markReadyStart + 1)
  assert.ok(markReadyStart > 0 && markReadyEnd > markReadyStart)
  assert.match(main.slice(markReadyStart, markReadyEnd), /refreshDesktopShellGate\('ready'\)/, 'P0-5: markReady 必须刷新 desktopShell 闸门')
  // P0-7: 配置恢复先重置默认值 + 反序列化 pluginGateNotice
  assert.match(main, /function resetConfigToDefaults\(\)/, 'P0-7: 必须具备 resetConfigToDefaults()')
  assert.match(main, /configRestoreInProgress/, 'P0-7: 必须有配置恢复重入保护')
  assert.match(main, /pluginGateNotice/, 'A6.1: applyConfigJson 应还原 pluginGateNotice')
})

// ---------- P0-2: 环境页 pnpm 按钮不再误触发 plugin ----------
test('P0-2: 环境页单项按钮映射显式覆盖 dsh/node/pnpm/plugin', () => {
  const appJs = read('ui-src/app.js')
  const builtAppJs = read('wwwroot/app.js')
  for (const [name, src] of [['ui-src/app.js', appJs], ['wwwroot/app.js', builtAppJs]]) {
    assert.match(src, /const itemMap = \{ dsh: \['dsh'\], node: \['node'\], pnpm: \['pnpm'\], plugin: \['plugin'\] \}/,
      `${name} 必须用显式映射表派发 envInstall`)
  }
})

// ---------- 安全边界: workspace-map symlink/junction 逃逸 + file-open 主机名与解码后控制字符 ----------
test('安全边界: workspace-map 拦截符号链接/目录联接逃逸到工作区外', (t) => {
  const wm = require('../workspace-map')
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dshl-wm-reg-'))
  try {
    const ws = path.join(tmp, 'workspace')
    const outside = path.join(tmp, 'outside')
    fs.mkdirSync(ws, { recursive: true })
    fs.mkdirSync(outside, { recursive: true })
    const secretFile = path.join(outside, 'secret.txt')
    fs.writeFileSync(secretFile, 'top-secret', 'utf8')
    const normalFile = path.join(ws, 'ok.txt')
    fs.writeFileSync(normalFile, 'ok', 'utf8')

    // 正常文件放行
    assert.equal(wm.filePathInWorkspace(ws, 'ok.txt'), path.resolve(normalFile))

    // 目录联接 / 符号链接指向工作区外
    const linkDir = path.join(ws, 'escape-link')
    try {
      fs.symlinkSync(outside, linkDir, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (e) {
      t.skip('当前环境不允许创建符号链接/目录联接：' + e.message)
      return
    }
    assert.equal(wm.filePathInWorkspace(ws, 'escape-link/secret.txt'), '', '指向工作区外的链接必须被拦截')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

test('安全边界: file-open 拒绝非本机 file:// 主机名与解码后的控制字符', () => {
  const fo = require('../file-open')
  const unc = fo.classifyOpenRequest({ href: 'file://evil.example/share/a.txt', mode: 'open' })
  assert.equal(unc.ok, false, '远程 UNC file:// 主机必须被拒绝')

  const nulEncoded = fo.classifyOpenRequest({ href: 'file:///C:/Users/test/a%00b.txt', mode: 'open' })
  assert.equal(nulEncoded.ok, false, 'percent-encoded NUL 控制字符必须被拒绝')

  const crlfEncoded = fo.classifyOpenRequest({ href: 'file:///C:/Users/test/a%0Ab.txt', mode: 'open' })
  assert.equal(crlfEncoded.ok, false, 'percent-encoded 换行控制字符必须被拒绝')
})

// ---------- lifecycle.js 白名单、对象 detail 序列化与截断后保持合法 JSONL ----------
test('lifecycle: 支持 recovery.repair 等事件且截断超长 detail 后仍为合法 JSONL', () => {
  const lc = require('../lifecycle')
  assert.equal(lc.EVENTS.has('recovery.repair'), true)
  assert.equal(lc.EVENTS.has('app.exit.versionChanged'), true)
  assert.equal(lc.EVENTS.has('app.exit.systemEnded'), true)

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dshl-lc-reg-'))
  try {
    const file = path.join(tmp, 'lifecycle.jsonl')
    lc.initLifecycle({ dir: tmp })
    lc.emit('recovery.repair', { nested: { action: 'disable-plugin' }, big: 'x'.repeat(12000) })
    const raw = fs.readFileSync(file, 'utf8').trim()
    const lines = raw.split(/\r?\n/)
    assert.equal(lines.length, 1)
    const parsed = JSON.parse(lines[0])
    assert.equal(parsed.event, 'recovery.repair')
    assert.ok(!raw.includes('[object Object]'), '嵌套对象不应序列化为 [object Object]')
    assert.ok(Buffer.byteLength(lines[0], 'utf8') <= 8192, '单行长度应受 8KB 上限约束')
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})

// ---------- desktop-shell: prepare 失败后可重试 + resetRecording ----------
test('desktop-shell: prepare 失败后清除 prepared 状态允许下次重试，且导出 resetRecording', async () => {
  const ds = require('../desktop-shell')
  assert.equal(typeof ds.resetRecording, 'function')
  assert.equal(typeof ds.resetPrepared, 'function')
  ds.resetPrepared()
  const bad = await ds.prepare({ dshRoot: '' })
  assert.equal(bad.ok, false)
  const src = read('desktop-shell.js')
  assert.match(src, /catch \(error\) \{\s*\n\s*prepared = null/, 'prepare 异常分支必须清空 prepared 以允许重试')
  ds.resetRecording()
  assert.equal(ds.recordingActive(), false)
  ds.resetPrepared()
})

// ---------- page-keys: IME 组合态放行 ----------
test('page-keys: IME 组合态 (isComposing=true) 下 Enter/Esc 必须放行给输入法', () => {
  const pk = require('../page-keys')
  const state = { scope: pk.SCOPE_PAGE, findOpen: true, findInputFocused: true }
  assert.equal(pk.routeKey({ type: 'keyDown', key: 'Enter', isComposing: true }, state), null)
  assert.equal(pk.routeKey({ type: 'keyDown', key: 'Escape', isComposing: true }, state), null)
  assert.deepEqual(pk.routeKey({ type: 'keyDown', key: 'Enter', isComposing: false }, state), { action: 'find-submit', forward: true })
})

// ---------- redact: JSON 鉴权头与飞书 Webhook 脱敏 ----------
test('redact: 脱敏 JSON 引号鉴权头与飞书机器人 Webhook', () => {
  const { redact } = require('../redact')
  const jsonLine = '{"headers":{"x-api-key":"my-secret-value-999","authorization":"Bearer secret-token-abc"}}'
  const out = redact(jsonLine)
  assert.ok(!out.includes('my-secret-value-999'), 'JSON x-api-key 必须脱敏')
  assert.ok(!out.includes('secret-token-abc'), 'JSON authorization 必须脱敏')
  assert.match(out, /"x-api-key":"\*\*\*"/)
  assert.match(out, /"authorization":"\*\*\*"/)

  const hook = 'webhook=https://open.feishu.cn/open-apis/bot/v2/hook/12345678-aaaa-bbbb-cccc-1234567890ab ok'
  const hookOut = redact(hook)
  assert.ok(!hookOut.includes('12345678-aaaa-bbbb'), '飞书 webhook token 必须脱敏')
  assert.ok(hookOut.includes('https://open.feishu.cn/open-apis/bot/v2/hook/***'))
})

// ---------- diagnostics: 多字节中文按 UTF-8 字节上限截断 ----------
test('diagnostics: 多字节中文超限时按 UTF-8 字节数截断在 4MB 内且不产乱码', () => {
  const diag = require('../diagnostics')
  const hugeCjk = '中'.repeat(200000) // ~600KB/份
  const tails = Array.from({ length: 10 }, (_, i) => ({ label: `t${i}`, text: hugeCjk }))
  const report = diag.collectReport({ appVersion: '1.4.23', tails })
  assert.ok(Buffer.byteLength(report, 'utf8') <= 4 * 1024 * 1024, '输出必须严格不超过 4MB UTF-8 字节')
  assert.ok(!report.includes('\uFFFD'), '截断边界不得留下 U+FFFD 替换符')
  assert.match(report, /诊断报告超出长度上限，已截断/)
})

// ---------- desktop-signin: isLoopback 识别 [::1] ----------
test('desktop-signin: isLoopback 正确放行方括号 IPv6 [::1]', async () => {
  const modPath = path.join(root, 'assets', 'dshl-desktop-signin', 'lib', 'index.js')
  const src = fs.readFileSync(modPath, 'utf8')
  assert.match(src, /hostname === '\[::1\]'/, 'isLoopback 必须接受 URL.hostname 在 Node 下返回的 [::1]')
})

// ---------- packaging: build.files 排除重复的 dshl-desktop-signin ----------
test('packaging: dshl-desktop-signin 只走 extraResources，不重复打进 app.asar', () => {
  const pkg = JSON.parse(read('package.json'))
  assert.ok(pkg.build.files.includes('!assets/dshl-desktop-signin/**'), 'build.files 应排除 assets/dshl-desktop-signin/**')
  const assertPkg = require('../tools/assert-package.cjs')
  const rels = assertPkg.packagedSources()
  assert.ok(!rels.some((r) => r.startsWith('assets/dshl-desktop-signin/')), 'packagedSources 不应包含走 extraResources 的 dshl-desktop-signin')
})

// ---------- 升级回归护栏: envInstall IPC 白名单必须放行 app.js 实际发送的所有参数（含 nodeGate） ----------
test('升级兼容: main.js allowedInstallOpts 完整覆盖 app.js 中所有 envInstall 选项', () => {
  const main = read('main.js')
  const m = /const allowedInstallOpts = new Set\(\[([^\]]+)\]\)/.exec(main)
  assert.ok(m, 'main.js 应声明 allowedInstallOpts 白名单')
  const allowed = new Set([...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]))
  assert.ok(allowed.has('nodeGate'), '必须放行 nodeGate，避免老用户触发 Node 26 升级闸门时丢失免 UAC 标记')
  const appJs = read('ui-src/app.js')
  for (const call of appJs.matchAll(/cmd\('envInstall',\s*\{([^}]+)\}\)/g)) {
    for (const keyMatch of call[1].matchAll(/([A-Za-z0-9_]+)\s*:/g)) {
      const k = keyMatch[1]
      if (k === 'items') continue
      assert.ok(allowed.has(k), `app.js 传给 envInstall 的参数 ${k} 未在 allowedInstallOpts 白名单中`)
    }
  }
})
