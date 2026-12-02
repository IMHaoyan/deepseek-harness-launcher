// tests/market.test.js — npm 分发插件安装器纯函数测试：
//   profile 状态判定（任意包名）+ npm manifest 校验 + 按包名记账的瞬时状态
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const market = require('../market')

const NAME = market.PLUGIN_NAME

function manifestWith(deps, bundles) {
  return {
    name: 'dsh-profile-web',
    dependencies: deps,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', ...(bundles || [])] } },
  }
}

test('pluginStateOf：dependencies + bundles 都在 → 已安装且启用', () => {
  const s = market.pluginStateOf(manifestWith({ [NAME]: '^1.45.0' }, [NAME]))
  assert.deepEqual(s, { installed: true, version: '^1.45.0', bundle: true })
})

test('pluginStateOf：只在 dependencies、不在 bundles → 不算装好', () => {
  const s = market.pluginStateOf(manifestWith({ [NAME]: '1.45.0' }, []))
  assert.equal(s.installed, true)
  assert.equal(s.bundle, false)
})

test('pluginStateOf：只在 bundles、没有依赖 → 未安装', () => {
  const s = market.pluginStateOf(manifestWith({}, [NAME]))
  assert.equal(s.installed, false)
  assert.equal(s.bundle, true)
})

test('pluginStateOf：空/畸形 manifest 不抛错', () => {
  assert.deepEqual(market.pluginStateOf(undefined), { installed: false, version: '', bundle: false })
  assert.deepEqual(market.pluginStateOf({}), { installed: false, version: '', bundle: false })
  assert.deepEqual(market.pluginStateOf({ dependencies: null, dsh: { profile: { bundles: 'x' } } }), { installed: false, version: '', bundle: false })
})

test('verifyNpmManifestShape：合法 manifest 返回精确版本 + 它的 peer 声明（门禁预判要用同一份）', () => {
  const r = market.verifyNpmManifestShape({ name: NAME, version: '1.45.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }, NAME)
  assert.deepEqual(r, { name: NAME, version: '1.45.0', peerDependencies: {} })
  const withPeers = market.verifyNpmManifestShape({
    name: NAME, version: '1.45.0', dsh: { bundle: { patch: './cordis.patch.yml' } },
    peerDependencies: { '@deepseek-ai/dsh-tools': '^0.2.0', react: '^18.2.0' },
  }, NAME)
  assert.deepEqual(withPeers.peerDependencies, { '@deepseek-ai/dsh-tools': '^0.2.0', react: '^18.2.0' })
})

test('verifyNpmManifestShape：精确的预发布版本也接受（上游只发预览版的插件要能用）', () => {
  const bundle = { dsh: { bundle: { patch: './cordis.patch.yml' } } }
  // 真实案例：dsh-mcp-lens 在 npm 上只有 0.1.0-rc.9，latest 也指向它
  assert.deepEqual(
    market.verifyNpmManifestShape({ name: NAME, version: '0.1.0-rc.9', ...bundle }, NAME),
    { name: NAME, version: '0.1.0-rc.9', peerDependencies: {} },
  )
  for (const v of ['1.4.5-alpha.1', '2.0.0-beta', '1.0.0-0', '1.0.0+build.5', '1.0.0-rc.1+build.5']) {
    assert.equal(market.verifyNpmManifestShape({ name: NAME, version: v, ...bundle }, NAME).version, v, v + ' 是精确版本，应接受')
  }
})

test('verifyNpmManifestShape：包名不符/非精确版本/无 bundle 声明 → 拒绝', () => {
  const base = { name: NAME, version: '1.45.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }
  assert.throws(() => market.verifyNpmManifestShape({ ...base, name: 'other-pkg' }, NAME), /包身份/)
  // 范围 / dist-tag / 缺段：装的是哪一版会变得不可预测，一律拒绝
  for (const v of ['^1.45.0', '~1.45.0', '1.45', '1', 'latest', 'next', '1.45.0 - 2.0.0', 'v1.45.0', '1.45.0-']) {
    assert.throws(() => market.verifyNpmManifestShape({ ...base, version: v }, NAME), /精确/, '应拒绝 ' + v)
  }
  assert.throws(() => market.verifyNpmManifestShape({ ...base, dsh: {} }, NAME), /DSH bundle/)
  assert.throws(() => market.verifyNpmManifestShape({ ...base, dsh: { bundle: { patch: '../evil.js' } } }, NAME), /DSH bundle/)
  assert.throws(() => market.verifyNpmManifestShape(null, NAME), /invalid/)
})

test('parseIgnoredBuilds：从 pnpm 输出抠出精确的 包@版本，忽略说明文字', () => {
  const out = '[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: @dataiku/uv@0.12.0, esbuild@0.21.5.\n'
    + 'Run "pnpm approve-builds" to pick which dependencies should be allowed to run scripts.'
  assert.deepEqual(market.parseIgnoredBuilds(out), ['@dataiku/uv@0.12.0', 'esbuild@0.21.5'])
  assert.deepEqual(market.parseIgnoredBuilds('nothing here'), [])
  assert.deepEqual(market.parseIgnoredBuilds(undefined), [])
})

test('isBuildAllowed：只认精确 包@版本（写成包名等于放行以后所有版本）', () => {
  assert.equal(market.isBuildAllowed('@dataiku/uv@0.12.0', ['@dataiku/uv@0.12.0']), true)
  assert.equal(market.isBuildAllowed('@dataiku/uv@0.12.0', ['@dataiku/uv']), false, '不带版本的条目不该命中')
  assert.equal(market.isBuildAllowed('@dataiku/uv@0.13.0', ['@dataiku/uv@0.12.0']), false)
  assert.equal(market.isBuildAllowed('esbuild@0.21.5', ['@dataiku/uv@0.12.0']), false)
  assert.equal(market.isBuildAllowed('', ['']), false)
})

test('approveBuilds：包名/版本形状不对就整批拒绝，不发任何命令', async () => {
  assert.deepEqual(await market.approveBuilds([]), { ok: false, error: '没有被 pnpm 拦截的构建脚本' })
  const named = await market.approveBuilds(['pkg name'])
  assert.equal(named.ok, false)
  assert.match(named.error, /包名不合法/)
  const injected = await market.approveBuilds(['@dataiku/uv;calc@0.12.0'])
  assert.equal(injected.ok, false, '带 shell 元字符的包名必须在入口被拦掉')
  assert.match(injected.error, /包名不合法/)
  const range = await market.approveBuilds(['@dataiku/uv@^0.12.0'])
  assert.equal(range.ok, false)
  assert.match(range.error, /精确版本/)
})

test('classifyEnvFailure：build-approval 带上待批准清单，并保留人工批准提示', () => {
  const info = market.classifyEnvFailure('[ERR_PNPM_IGNORED_BUILDS] Ignored build scripts: @dataiku/uv@0.12.0')
  assert.equal(info.kind, 'build-approval')
  assert.deepEqual(info.builds, ['@dataiku/uv@0.12.0'])
  assert.match(info.reason, /@dataiku\/uv@0\.12\.0/)
  assert.match(info.reason, /pnpm approve-builds/)
  assert.match(info.reason, /「允许构建并重试」/, '文案要指向界面上真实存在的动作，而不是只教用户敲命令')
  assert.equal(info.recoverable, false, '构建脚本必须经批准，不能给盲目的普通重试')
})

test('installed()：HOME 未初始化时不抛错，返回未安装', () => {
  const s = market.installed()
  assert.equal(typeof s, 'object')
  assert.equal(s.installed, false)
})

test('getState()：字段形状稳定（面板依赖这些字段）', () => {
  const s = market.getState()
  for (const k of ['installed', 'version', 'bundle', 'busy', 'error', 'lastChange', 'plugin']) {
    assert.ok(k in s, '缺少字段 ' + k)
  }
  assert.equal(s.plugin, NAME)
})

test('pluginStateOf：能判定任意包名（推荐插件复用同一套 profile 判定）', () => {
  const other = 'dsh-better-sidebar'
  const s = market.pluginStateOf(manifestWith({ [other]: '^0.19.1' }, [other]), other)
  assert.deepEqual(s, { installed: true, version: '^0.19.1', bundle: true })
  assert.equal(market.pluginStateOf(manifestWith({}, []), other).installed, false)
})

test('安装器暴露按包名操作的入口（控制台插件页依赖）', () => {
  for (const fn of ['installByName', 'uninstallByName', 'getState', 'verifyNpmPackage']) {
    assert.equal(typeof market[fn], 'function', '缺少入口 ' + fn)
  }
})

test('installByName：空包名直接拒绝；按包名各自记账', async () => {
  const r = await market.installByName('')
  assert.equal(r.ok, false)
  assert.match(r.error, /不能为空/)
  const other = market.getState('dsh-chat-import')
  assert.equal(other.plugin, 'dsh-chat-import')
  assert.equal(other.installed, false)
  assert.equal(other.busy, '')
})

test('pnpm 视图：默认不关策略，只有被 24h 观察期整体拒绝时才一次性放行重试', () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const src = fs.readFileSync(path.join(__dirname, '..', 'market.js'), 'utf8')
  // 放行参数与判定现在集中声明在 release-age.js（2026-10-12 之前 market.js 与 bridge.js
  // 各有一份复制粘贴的副本，两份同时漏掉了 pnpm 11.8 的第三种表现 → 兜底从未触发）
  assert.match(src, /const RELEASE_AGE_OVERRIDE = releaseAge\.RELEASE_AGE_OVERRIDE/, '放行参数从唯一来源取')
  assert.match(src, /require\('\.\/release-age'\)/, '判定要走共享模块，不许再复制一份')
  assert.match(src, /withReleaseAgeOverride\(withReleaseAgeOverride\(list\)\)|withReleaseAgeOverride\(list\)/, '放行参数只用在重试路径上')
  assert.match(src, /async function runCliOnce\(args, timeoutMs = CLI_TIMEOUT_MS\)/, '必须有一个「不注入放行参数」的基础执行器，并允许按调用点收紧超时')
  assert.match(src, /if \(!releaseAgeViolation\(e && e\.output\)\) throw e/, '只有命中 24h 观察期判定才重试，其它错误原样抛出')
  assert.deepEqual(market.withReleaseAgeOverride(['add', 'pkg@1.0.0', '-w']), ['add', '--config.minimumReleaseAge=0', 'pkg@1.0.0', '-w'])
  assert.deepEqual(market.withReleaseAgeOverride(['remove', 'pkg', '-w']), ['remove', '--config.minimumReleaseAge=0', 'pkg', '-w'])
  assert.deepEqual(market.withReleaseAgeOverride(['list']), ['list'])
})

test('releaseAgeViolation：认得 pnpm 的全部稳定标记（三种表现）', () => {
  assert.equal(market.releaseAgeViolation('[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:'), true)
  assert.equal(market.releaseAgeViolation('✗ Lockfile failed supply-chain policy check (275 entries in 3.4s)'), true)
  assert.equal(market.releaseAgeViolation('the lockfile is stale, or that someone committed a lockfile that bypassed the policy locally'), true)
  // pnpm 11.8 的 remove 路径缺观察期处理器时的硬失败（同一棵树 add 会自愈、remove 报这个码）：
  // 它同样属于「被 24h 观察期拒绝」，必须命中重试，否则卸载路径永远拿不到那一次放行
  assert.equal(market.releaseAgeViolation('[ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED] 1 resolution-policy violation was produced but no handleResolutionPolicyViolations callback was wired to react to them.'), true)
  assert.equal(market.releaseAgeViolation('ERR_PNPM_EPERM: operation not permitted'), false)
  assert.equal(market.releaseAgeViolation(''), false)
  assert.equal(market.releaseAgeViolation(undefined), false)
})

test('parseReleaseAgeEntries：抠出被拒条目并按最晚发布时间给自愈时刻', () => {
  const out = [
    '✗ Lockfile failed supply-chain policy check (275 entries in 3.4s)',
    '[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 3 lockfile entries failed verification:',
    '  @michengai/dsh-codex-ui@1.1.8 was published at 2026-09-15T09:53:00.584Z, within the minimumReleaseAge cutoff (2026-09-15T03:21:47.012Z)',
    '  dsh-chat-import@0.17.0 was published at 2026-09-15T15:39:20.245Z, within the minimumReleaseAge cutoff (2026-09-15T03:21:47.012Z)',
    '  dsh-chat-import@0.17.0 was published at 2026-09-15T15:39:20.245Z, within the minimumReleaseAge cutoff (2026-09-15T03:21:47.012Z)',
    'The lockfile contains entries that the active policies reject.',
  ].join('\n')
  const entries = market.parseReleaseAgeEntries(out)
  assert.deepEqual(entries.map((e) => e.name), ['@michengai/dsh-codex-ui@1.1.8', 'dsh-chat-import@0.17.0'], '重复行只记一次')
  assert.equal(entries[0].publishedAt, '2026-09-15T09:53:00.584Z')
  // 全部条目满 24h 后自动放行：取最晚的发布时间 + 24h（本地时间由界面展示）
  assert.equal(market.releaseAgeRecoversAt(entries), '2026-09-16T15:39:20.245Z')
  assert.deepEqual(market.parseReleaseAgeEntries('nothing here'), [])
  assert.equal(market.releaseAgeRecoversAt([]), '')
})

test('classifyEnvFailure：与「装哪个插件」无关的失败各归一类，未知原因不硬套', () => {
  const age = market.classifyEnvFailure('[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:\n'
    + '  dshmarket@1.47.0 was published at 2026-09-15T04:59:30.465Z, within the minimumReleaseAge cutoff (2026-09-15T03:00:00.000Z)')
  assert.equal(age.kind, 'release-age')
  assert.equal(age.recoverable, true)
  assert.equal(age.entries.length, 1)
  assert.equal(age.recoversAt, '2026-09-16T04:59:30.465Z')
  assert.match(age.reason, /不足 24 小时/)
  assert.match(market.classifyEnvFailure('ERR_PNPM_EPERM: [importPackage ~\\.dsh\\profiles\\web\\node_modules] EPERM: operation not permitted, rename').kind, /^locked$/)
  assert.equal(market.classifyEnvFailure('无法从 npm 官方源验证包（HTTP 429）').kind, 'rate-limit')
  assert.equal(market.classifyEnvFailure('ERR_PNPM_NO_MATCHING_VERSION: No matching version found for dsh-chat-import@0.11.3 while fetching it from http://mirror/').kind, 'registry-missing')
  assert.equal(market.classifyEnvFailure('pnpm 未就绪：Corepack 未对齐。请先在运行环境页安装/修复 pnpm。').kind, 'env')
  assert.equal(market.classifyEnvFailure('pnpm 未就绪：x').recoverable, false, '环境没修好之前「重试」不是真实可用的动作')
  assert.equal(market.classifyEnvFailure('安装后 profile 未正确记录该插件').kind, '')
})

test('runCli：默认跑一次；命中判定才放行重试一次；其它错误不重试（注入桩执行真实流程）', async () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const src = fs.readFileSync(path.join(__dirname, '..', 'market.js'), 'utf8').replace(/\r\n?/gu, '\n')
  const start = src.indexOf('async function runCli(args, opts = {}) {')
  const end = src.indexOf('\n}\n', src.indexOf('async function runCli(args, opts = {}) {')) + 3
  assert.ok(start > 0 && end > start, '找不到 runCli')
  const fnSrc = src.slice(start, end)

  const mk = (behaviour) => {
    const calls = []
    const ctx = {
      log: () => {},
      CLI_TIMEOUT_MS: 15 * 60 * 1000,
      withReleaseAgeOverride: market.withReleaseAgeOverride,
      releaseAgeViolation: market.releaseAgeViolation,
      parseReleaseAgeEntries: market.parseReleaseAgeEntries,
      runCliOnce: async (args, timeoutMs) => {
        calls.push(args.slice())
        assert.ok(Number.isFinite(timeoutMs) && timeoutMs > 0, '每次执行都要带一个真实的上限（默认 15 分钟）')
        const r = behaviour(args, calls.length)
        if (r instanceof Error) throw r
        return r
      },
    }
    const names = Object.keys(ctx)
    const run = new Function(...names, fnSrc + '\nreturn runCli')(...names.map((k) => ctx[k]))
    return { run, calls }
  }
  const violation = () => {
    const e = new Error('dsh plugin 退出码 1：…bypassed the policy locally')
    e.output = '[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION] 1 lockfile entries failed verification:\n'
      + '  dshmarket@1.47.0 was published at 2026-09-15T04:59:30.465Z, within the minimumReleaseAge cutoff (2026-09-15T03:00:00.000Z)'
    return e
  }
  // ★ 2026-10-12 真机上失败的那一种表现（不是"整份 lockfile 被拒"，而是"精确版本无匹配"）。
  //   报错串是从 ~/.dsh/dshl-logs/dshl.log 原样抄的 —— 旧标记表不认它，兜底因此从未触发。
  const preciseViolation = () => {
    const e = new Error('dsh plugin 退出码 1：TCHING_VERSION] 1 version does not meet the minimumReleaseAge constraint')
    e.output = '[ERR_PNPM_NO_MATCHING_VERSION] 1 version does not meet the minimumReleaseAge constraint: '
      + '@michengai/dsh-skills-manager@1.1.16 was published at 2026-10-12T05:30:14.858Z, '
      + 'within the minimumReleaseAge cutoff (2026-10-11T06:26:52.060Z)'
    return e
  }

  // 1) 干净 lockfile：一次成功，且**不带**放行参数（pnpm 自己会写 exclude，lockfile 保持合规）
  const ok = mk(() => ({ code: 0, output: 'Done' }))
  const r1 = await ok.run(['add', 'pkg@1.0.0', '-w'])
  assert.equal(r1.code, 0)
  assert.deepEqual(ok.calls, [['add', 'pkg@1.0.0', '-w']], '默认路径不得注入放行参数')

  // 2) 被 24h 观察期整体拒绝：第二次带放行参数重试，并回传被拒条目
  const retried = mk((args, n) => (n === 1 ? violation() : { code: 0, output: 'Done' }))
  const r2 = await retried.run(['add', 'pkg@1.0.0', '-w'])
  assert.deepEqual(retried.calls, [['add', 'pkg@1.0.0', '-w'], ['add', '--config.minimumReleaseAge=0', 'pkg@1.0.0', '-w']])
  assert.equal(r2.releaseAge.retried, true)
  assert.equal(r2.releaseAge.entries.length, 1)

  // 2b) ★ 真机 2026-10-12 那一次：精确版本被观察期挡掉。这条必须和上面一样走通 ——
  //     不走通就是"用户点了更新、拿到一行看不懂的报错、没有任何出路"，正是这次要修的。
  const precise = mk((args, n) => (n === 1 ? preciseViolation() : { code: 0, output: 'Done' }))
  const r2b = await precise.run(['add', '@michengai/dsh-skills-manager@1.1.16', '-w'])
  assert.deepEqual(precise.calls, [
    ['add', '@michengai/dsh-skills-manager@1.1.16', '-w'],
    ['add', '--config.minimumReleaseAge=0', '@michengai/dsh-skills-manager@1.1.16', '-w'],
  ], '真机那种表现也必须触发一次性放行并重试')
  assert.equal(r2b.releaseAge.retried, true)
  assert.equal(r2b.code, 0, '放行后应当装成功 —— 插件/技能要真的生效')
  assert.equal(r2b.releaseAge.entries.length, 1)
  assert.equal(r2b.releaseAge.entries[0].name, '@michengai/dsh-skills-manager@1.1.16')

  // 3) 其它错误（占用/网络）：不重试，原样抛出
  const other = mk(() => { const e = new Error('ERR_PNPM_EPERM: operation not permitted'); e.output = 'ERR_PNPM_EPERM: operation not permitted'; return e })
  await assert.rejects(() => other.run(['add', 'pkg@1.0.0', '-w']), /EPERM/)
  assert.equal(other.calls.length, 1, '非 24h 观察期的失败不得重试')

  // 4) 重试也失败：错误里说明「已经放行过一次」，并保留完整输出供上层分类
  const both = mk(() => violation())
  await assert.rejects(() => both.run(['add', 'pkg@1.0.0', '-w']), (e) => {
    assert.match(e.message, /已用一次性放行重试过一次/)
    assert.match(e.output, /MINIMUM_RELEASE_AGE_VIOLATION/)
    return true
  })
  assert.equal(both.calls.length, 2)
})
