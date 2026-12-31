// tests/first-install-speedup.test.js — 方案 A 首次安装提速护栏测试：
//   1) 内置离线 pnpm tarball 版本漂移护栏 + SHA256 校验 + 离线参数构造
//   2) npm install 参数调优（maxsockets/notice/禁 --prefer-offline）+ 成功源复用 + 批量日志 flush
//   3) Node MSI 提权脚本合并 Defender 排除项（防注入/不阻断/不覆盖）+ /l* 精简日志 + main.js UAC 合并接线
//   4) market 并发校验与受控短期复用（守住 verifyNpmPackage 默认直连官方源契约 + force 绕过 + 取消即时中止）
'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const envInstall = require('../env-install')
const envDetect = require('../env-detect')
const market = require('../market')

const root = path.resolve(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n?/gu, '\n')
const mainSrc = read('main.js')
const fetchDistSrc = read('tools/fetch-node-dist.mjs')

// ---------- 1. 内置离线 pnpm 护栏 ----------

test('版本漂移护栏：fetch-node-dist.mjs 内置 pnpm 版本与 DEFAULT_PNPM_VERSION 同源一致', () => {
  const m = /const\s+pnpmVersion\s*=\s*'([^']+)'/.exec(fetchDistSrc)
  assert.ok(m, 'tools/fetch-node-dist.mjs 找不到默认 pnpmVersion 常量')
  assert.equal(m[1], envDetect.DEFAULT_PNPM_VERSION, 'fetch-node-dist 与 env-detect 的默认 pnpm 版本必须一致')
  assert.equal(m[1], envInstall.DEFAULT_PNPM_VERSION, 'fetch-node-dist 与 env-install 的默认 pnpm 版本必须一致')
})

test('pickBundledPnpmFile：仅精确匹配目标版本 tarball，拒绝错版与非 tgz', () => {
  const names = ['node-v26.13.1-x64.msi', 'pnpm-11.7.0.tgz', 'pnpm-11.8.0.tgz', 'pnpm-11.8.0.tgz.sha256']
  assert.deepEqual(envInstall.pickBundledPnpmFile(names, '11.8.0'), { file: 'pnpm-11.8.0.tgz', ver: '11.8.0' })
  assert.equal(envInstall.pickBundledPnpmFile(names, '11.9.0'), null, '版本不匹配不能误选其他版本')
  assert.equal(envInstall.pickBundledPnpmFile(names, ''), null)
  assert.equal(envInstall.pickBundledPnpmFile([], '11.8.0'), null)
})

test('bundledPnpmTgz：本地预置包存在时可找到并通过 .sha256 侧车校验', (t) => {
  const hit = envInstall.bundledPnpmTgz(envInstall.DEFAULT_PNPM_VERSION)
  if (!hit) {
    t.skip('尚未执行 node tools/fetch-node-dist.mjs 下载离线 pnpm 包')
    return
  }
  assert.equal(hit.ver, envInstall.DEFAULT_PNPM_VERSION)
  assert.ok(fs.existsSync(hit.tgzPath), '内置 pnpm tgz 应存在')
  assert.match(hit.expected, /^[0-9a-f]{64}$/i, '必须存在合法的 .sha256 侧车文件')
  const actual = crypto.createHash('sha256').update(fs.readFileSync(hit.tgzPath)).digest('hex')
  assert.equal(actual.toLowerCase(), hit.expected.toLowerCase(), '内置 pnpm tgz SHA256 必须与侧车一致')
})

// ---------- 2. npm 安装参数调优 + 成功源复用 + 批量日志 ----------

test('buildNpmInstallArgs：在线安装提高并发、禁 verbose/prefer-offline；离线安装只带 --offline', () => {
  const online = envInstall.buildNpmInstallArgs({
    global: true,
    prefix: 'C:\\Users\\test\\AppData\\Roaming\\npm',
    registry: 'https://registry.npmmirror.com',
    spec: '@deepseek-ai/dsh',
  })
  assert.ok(online.includes('-g'))
  assert.ok(online.includes('--no-audit'))
  assert.ok(online.includes('--no-fund'))
  assert.ok(online.includes('--no-update-notifier'))
  assert.ok(online.includes('--progress=false'))
  assert.ok(online.includes('--loglevel=notice'))
  assert.ok(online.includes(`--maxsockets=${envInstall.NPM_MAX_SOCKETS}`))
  assert.ok(online.includes('--registry') && online.includes('https://registry.npmmirror.com'))
  assert.equal(online.includes('--loglevel=info'), false, '不再使用 --loglevel=info 刷数千行 http fetch 日志')
  assert.equal(online.includes('--prefer-offline'), false, '严禁传 --prefer-offline（会触发新版本 ETARGET）')
  assert.equal(online[online.length - 1], '@deepseek-ai/dsh')

  const offline = envInstall.buildNpmInstallArgs({
    global: true,
    prefix: 'C:\\Users\\test\\AppData\\Roaming\\npm',
    offline: true,
    registry: 'https://registry.npmmirror.com',
    spec: 'C:\\tmp\\pnpm-11.8.0.tgz',
  })
  assert.ok(offline.includes('--offline'))
  assert.equal(offline.includes('--registry'), false, '离线安装不传 --registry')
  assert.equal(offline.some((a) => a.startsWith('--maxsockets=')), false, '离线安装不传 --maxsockets')
  assert.equal(offline[offline.length - 1], 'C:\\tmp\\pnpm-11.8.0.tgz')
})

test('npmInstallRegistries：尊重显式源，默认镜像优先，记住上次成功源优先', () => {
  assert.deepEqual(envInstall.npmInstallRegistries({ npmRegistry: 'https://corp.npm.local' }), ['https://corp.npm.local'])
  assert.deepEqual(envInstall.npmInstallRegistries({ npmRegistry: '', dshRegistryOk: '' }), ['https://registry.npmmirror.com', null])
  assert.deepEqual(envInstall.npmInstallRegistries({ npmRegistry: '', dshRegistryOk: 'default' }), [null, 'https://registry.npmmirror.com'])
  assert.deepEqual(envInstall.npmInstallRegistries({ npmRegistry: '', dshRegistryOk: 'https://registry.npmmirror.com' }), ['https://registry.npmmirror.com', null])
  assert.deepEqual(envInstall.npmInstallRegistries({ npmRegistry: '', dshRegistryOk: 'https://unknown.example' }), ['https://registry.npmmirror.com', null])
})

// ---------- 3. MSI 提权合并 Defender 排除项 + 精简日志 ----------

test('buildElevatedMsiScript：使用 /l* 精简日志，合并合法 Defender 排除项并过滤注入路径', () => {
  const withDefender = envInstall.buildElevatedMsiScript({
    msiPath: 'C:\\dshl\\node-v26.13.1-x64.msi',
    logPath: 'C:\\Users\\u\\.dsh\\dshl-logs\\msi-node.log',
    resultFile: 'C:\\Temp\\res.txt',
    defenderExclusions: [
      'C:\\Users\\u\\AppData\\Roaming\\npm',
      'C:\\Users\\u\\AppData\\Local\\pnpm\\store',
      'C:\\Users\\u\\AppData\\Roaming\\npm', // 重复项应去重
      'relative\\path', // 非绝对路径应丢弃
      'C:\\bad;calc.exe', // 含分号注入字符应丢弃
    ],
  })
  assert.ok(withDefender.includes("'/l*'"), 'MSI 日志应使用 /l* 去掉 verbose 刷盘')
  assert.equal(withDefender.includes('/l*v'), false, '不再使用 /l*v 逐行 verbose 刷盘')
  assert.ok(withDefender.includes('Add-MpPreference -ExclusionPath'), '应在同一提权脚本中合并 Defender 排除项')
  assert.ok(withDefender.indexOf('Add-MpPreference') < withDefender.indexOf('msiexec.exe'), 'Defender 排除项应在 msiexec 之前执行，便于后续写盘即刻受益')
  assert.ok(withDefender.includes("'C:\\Users\\u\\AppData\\Roaming\\npm'"))
  assert.ok(withDefender.includes("'C:\\Users\\u\\AppData\\Local\\pnpm\\store'"))
  assert.equal(withDefender.includes('relative\\path'), false, '非绝对路径必须被过滤')
  assert.equal(withDefender.includes('calc.exe'), false, '含 shell 元字符的路径必须被过滤')
  assert.ok(withDefender.includes("DEFENDER=OK' | Out-File -FilePath $r -Encoding utf8 -Append"), 'DEFENDER 写入必须带 -Append')
  assert.ok(withDefender.includes("CLEANUP=' + ($removed -join ',')) | Out-File -FilePath $r -Encoding utf8 -Append"), 'CLEANUP 写入必须带 -Append，避免覆盖 DEFENDER')

  const withoutDefender = envInstall.buildElevatedMsiScript({
    msiPath: 'C:\\dshl\\node-v26.13.1-x64.msi',
    logPath: 'C:\\Users\\u\\.dsh\\dshl-logs\\msi-node.log',
    resultFile: 'C:\\Temp\\res.txt',
    defenderExclusions: [],
  })
  assert.equal(withoutDefender.includes('Add-MpPreference'), false, '无待补排除项时不生成 Add-MpPreference')
})

test('main.js Defender 排除项清单补齐 pnpm store 与用户级 Node 目录，并按需合并到 MSI 首次 UAC', () => {
  assert.match(mainSrc, /path\.join\(process\.env\.LOCALAPPDATA,\s*'pnpm',\s*'store'\)/, 'Defender 排除项需覆盖 pnpm store')
  assert.match(mainSrc, /path\.join\(process\.env\.LOCALAPPDATA,\s*'Programs',\s*'nodejs'\)/, 'Defender 排除项需覆盖用户级 Node 目录')
  assert.match(mainSrc, /function shouldDeferDefenderExclusionForMsi\(/, '应有清晰的 MSI UAC 合并判定函数')
  assert.match(mainSrc, /getDefenderExclusions:\s*\(\)\s*=>\s*missingDefenderExclusions\(\)/, 'initInstaller 应注入 getDefenderExclusions')
  assert.match(mainSrc, /onDefenderApplied:\s*\(result\)\s*=>/, 'initInstaller 应注入 onDefenderApplied 完成记账')
  assert.match(mainSrc, /onDshInstallStart:\s*\(\)\s*=>/, 'initInstaller 应注入 onDshInstallStart 后台预热插件元数据')
  assert.match(mainSrc, /if \(shouldDeferDefenderExclusionForMsi\(envReport, Config\)\)/, '启动期应按需暂缓独立 Defender UAC 避免连弹两次')
  assert.match(mainSrc, /market\.clearRecentVerified\(\)/, '手动强制刷新插件版本检查时应清掉短期校验复用池')
})

// ---------- 4. market 并发校验与受控短期复用 ----------

test('market.verifyNpmPackage：默认直连不复用；显式 reuseRecentMs 命中短期池 0 请求；clearRecentVerified 生效', async () => {
  const prevFetch = globalThis.fetch
  let hits = 0
  const mkResponse = (name, version) => {
    const body = Buffer.from(JSON.stringify({ name, version, dsh: { bundle: { patch: './p.yml' } } }))
    return {
      ok: true,
      status: 200,
      url: `https://registry.npmjs.org/${name}/latest`,
      headers: { get: () => String(body.length) },
      arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
    }
  }
  market.clearRecentVerified()
  try {
    globalThis.fetch = async (url) => {
      hits++
      const m = /\/([^/]+)\/latest$/.exec(String(url))
      return mkResponse(decodeURIComponent(m ? m[1] : 'dshmarket'), '1.88.0')
    }

    // 1) 第一次校验：发 1 次网络请求并写入内部复用池
    const first = await market.verifyNpmPackage('dshmarket')
    assert.equal(first.version, '1.88.0')
    assert.equal(hits, 1)

    // 2) 不传 reuseRecentMs（默认）：仍必须真实发请求（守住既有调用与单测契约）
    await market.verifyNpmPackage('dshmarket')
    assert.equal(hits, 2)

    // 3) 显式 reuseRecentMs：直接复用，0 网络请求，且返回独立对象（修改不影响缓存）
    const cached = await market.verifyNpmPackage('dshmarket', undefined, { reuseRecentMs: 60000 })
    assert.equal(cached.version, '1.88.0')
    assert.equal(hits, 2, '短期复用窗口内不应重复发网络请求')
    cached.version = '9.9.9'
    const cached2 = await market.verifyNpmPackage('dshmarket', '1.88.0', { reuseRecentMs: 60000 })
    assert.equal(cached2.version, '1.88.0', '外部修改返回值不得污染内部复用池')
    assert.equal(hits, 2, '按精确版本复用也应命中刚校验过的条目')

    // 4) clearRecentVerified 后重新直连
    market.clearRecentVerified()
    await market.verifyNpmPackage('dshmarket', undefined, { reuseRecentMs: 60000 })
    assert.equal(hits, 3, '清空复用池后必须重新联网校验')
  } finally {
    globalThis.fetch = prevFetch
    market.clearRecentVerified()
  }
})

test('market.verifyNpmPackage：外部 AbortSignal 取消时立即中止且不回退镜像', async () => {
  const prevFetch = globalThis.fetch
  const requested = []
  market.clearRecentVerified()
  try {
    const ctrl = new AbortController()
    globalThis.fetch = async (url, init) => {
      requested.push(String(url))
      return new Promise((_, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        setTimeout(() => ctrl.abort(), 15)
      })
    }
    await assert.rejects(
      () => market.verifyNpmPackage('dshmarket', undefined, { signal: ctrl.signal }),
      (e) => e && e.cancelled === true,
    )
    assert.equal(requested.length, 1, '取消后绝不能再回退到 npmmirror 重试')
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('market.installBatch：批量校验为有界并发（非串行），且默认复用刚通过校验的版本', async () => {
  const prevFetch = globalThis.fetch
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dshl-batch-verify-'))
  market.clearRecentVerified()
  let inFlight = 0
  let maxInFlight = 0
  let fetchCount = 0
  try {
    market.initMarket({
      home: tmp,
      envDetect: { detectEnv: async () => null }, // 让流程在校验完成、进入 runCliOnce 时立即返回错误，避免拉起真实 pnpm
      log: () => {},
      getConfig: () => ({}),
    })
    globalThis.fetch = async (url) => {
      fetchCount++
      inFlight++
      if (inFlight > maxInFlight) maxInFlight = inFlight
      await new Promise((r) => setTimeout(r, 30))
      inFlight--
      const name = decodeURIComponent(String(url).split('/').slice(-2, -1)[0])
      const body = Buffer.from(JSON.stringify({ name, version: '1.2.3', dsh: { bundle: { patch: './p.yml' } } }))
      return {
        ok: true,
        status: 200,
        url,
        headers: { get: () => String(body.length) },
        arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength),
      }
    }
    const items = [
      { name: 'dshmarket' },
      { name: 'pkg-alpha' },
      { name: 'pkg-beta' },
      { name: 'pkg-gamma' },
      { name: 'pkg-delta' },
    ]
    const r1 = await market.installBatch(items)
    assert.equal(r1.ok, false)
    assert.match(r1.error, /运行环境未就绪/)
    assert.equal(fetchCount, 5)
    assert.ok(maxInFlight >= 2 && maxInFlight <= 4, `批量校验应为有界并发（2~4），实际 maxInFlight=${maxInFlight}`)

    // 第二次立即调用（等价于 resolveNpmVersion 刚跑完紧接着进 installBatch）：0 次额外请求
    const r2 = await market.installBatch(items)
    assert.equal(r2.ok, false)
    assert.match(r2.error, /运行环境未就绪/)
    assert.equal(fetchCount, 5, '短期内复用刚校验结果，不应再发 5 次官方源请求')

    // force=true：强制绕过复用重新联网校验
    const r3 = await market.installBatch(items, { force: true })
    assert.equal(r3.ok, false)
    assert.equal(fetchCount, 10, 'force=true 必须绕过短期复用池实时校验')
  } finally {
    globalThis.fetch = prevFetch
    market.clearRecentVerified()
    fs.rmSync(tmp, { recursive: true, force: true })
  }
})
