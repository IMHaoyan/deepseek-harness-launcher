// market.js — npm 分发插件的通用安装器（dshmarket / dsh-better-sidebar / dsh-chat-import / …）
// 定位：不做目录浏览，只负责「把某个 npm 分发的 DSH 插件装进 DSH 的 web profile」。
//   - dshmarket 仍是默认插件：install()/uninstall()/getState() 保持旧签名；
//   - 其余插件走 installByName(name)/uninstallByName(name)/stateOf(name)，按包名各自记账。
// 机制（与 DSH 官方 CLI 完全一致，不自造安装器）：
//   - 安装：`<dshBin> plugin --profile web add <包名>@<精确版本>` —— 该命令是 pnpm 的薄封装，
//     会在 profile 目录执行 pnpm add，并自动把插件写进 `dsh.profile.bundles`（reconcilePlugins）。
//     dsh CLI 需要 PATH 上有 pnpm；DSHL 负责把固定版本的 pnpm 安装/对齐到用户全局路径。
//   - 卸载：`<dshBin> plugin --profile web remove dshmarket`（对称）。
//   - 状态：永远以 profile 的 package.json 为准（dependencies + dsh.profile.bundles），不维护安装回执。
// 安全/稳健：
//   - 安装前用 npm registry 官方源校验包身份（包名一致 + 精确稳定版本 + 声明合法 dsh.bundle.patch）；
//   - 安装后二次校验 profile（必须同时出现在 dependencies 与 bundles），否则视为失败；
//   - 任何一步失败都不破坏现有 profile（pnpm add 失败时依赖树保持原样）。
'use strict'

const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')
const { ensureProfileBundle } = require('./profile-bundle')

const PLUGIN_NAME = 'dshmarket'
const PROFILE_NAME = 'web'
const NPM_REGISTRY_ORIGIN = 'https://registry.npmjs.org'
const NPMMIRROR_REGISTRY_ORIGIN = 'https://registry.npmmirror.com'
const NPM_PACKAGE_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u
/** 精确版本（只接受完整 semver，含预发布/构建后缀）——版本号会被原样拼进 `pkg@版本`。 */
const EXACT_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u
const PROFILE_MANIFEST_MAX_BYTES = 1 * 1024 * 1024
const CLI_TIMEOUT_MS = 15 * 60 * 1000 // 首次安装要拉完整依赖树，给足时间
// 批准构建脚本之后的那次补装：包已经落盘，剩下的只是重建链接与补记 bundle。
// 真机首启实测过 pnpm 打完 "Done" 却一直不退出（见 installByName 的兜底），
// 所以这里给一个**短**上限 —— 卡住的代价不能是让首启向导等 15 分钟。
const POST_APPROVAL_RETRY_TIMEOUT_MS = 2 * 60 * 1000
const MAX_CLI_OUTPUT_BYTES = 64 * 1024

let HOME = ''
let envDetect = null
let logFn = () => {}
let getConfigFn = null

// 按包名分别记账：一个插件在装/卸时不影响另一个插件的状态展示。
// 每个进程内只保留瞬时状态；「是否已安装」永远以 profile 的 package.json 为准。
const states = new Map()
function stateOf(name = PLUGIN_NAME) {
  let s = states.get(name)
  if (!s) {
    s = { installed: false, version: '', bundle: false, busy: '', error: '', lastChange: '', lastChangeAt: 0 }
    states.set(name, s)
  }
  return s
}

/**
 * 记一条「动作回执」（卡片上那行 ✓）：只有成功才写，并且**必须带上时刻**。
 * 为什么带时刻：回执是"刚刚发生了什么"，不是状态 —— 生效之后、或超过保质期之后它就该退场
 * （清理见 clearLastChanges / expireLastChanges；保质期策略在 main.js 的 LAST_CHANGE_TTL_MS）。
 */
function noteLastChange(name, text) {
  const s = stateOf(name)
  s.lastChange = String(text || '')
  s.lastChangeAt = Date.now()
}

/**
 * 清掉所有插件的动作回执（**生效即过期**）：变更真正生效（服务重启成功）后调用 ——
 * 那一刻起版本号与状态胶囊已经表达了真实状态，回执再留着就是僵尸文案。
 * @returns {number} 清掉的条数
 */
function clearLastChanges() {
  let n = 0
  for (const s of states.values()) {
    if (!s.lastChange) continue
    s.lastChange = ''
    s.lastChangeAt = 0
    n++
  }
  return n
}

/**
 * 清掉超过 maxAgeMs 的动作回执（**超时兜底**）：给"改完一直没重启"的机器收尾。
 * 没写时刻的老回执不动它：宁可多显示一会儿，也不误删一条来源不明的文案。
 * @returns {number} 清掉的条数
 */
function expireLastChanges(maxAgeMs) {
  const ttl = Number(maxAgeMs)
  if (!Number.isFinite(ttl) || ttl <= 0) return 0
  const now = Date.now()
  let n = 0
  for (const s of states.values()) {
    if (!s.lastChange) continue
    const at = Number(s.lastChangeAt)
    if (Number.isFinite(at) && at > 0 && now - at >= ttl) {
      s.lastChange = ''
      s.lastChangeAt = 0
      n++
    }
  }
  return n
}

function initMarket(opts = {}) {
  HOME = opts.home || ''
  envDetect = opts.envDetect || null
  logFn = opts.log || (() => {})
  getConfigFn = typeof opts.getConfig === 'function' ? opts.getConfig : null
}

function log(message) {
  try { logFn('[market] ' + message) } catch { /* noop */ }
}

// ---------- profile 读取（状态唯一来源） ----------

function profileDir() {
  return path.join(HOME, 'profiles', PROFILE_NAME)
}

function readProfileManifest() {
  const manifestPath = path.join(profileDir(), 'package.json')
  let st
  try { st = fs.lstatSync(manifestPath) } catch { return undefined }
  if (st.isSymbolicLink() || !st.isFile() || st.size > PROFILE_MANIFEST_MAX_BYTES) return undefined
  try {
    const value = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    return (value && typeof value === 'object' && !Array.isArray(value)) ? value : undefined
  } catch { return undefined }
}

function bundlesOf(manifest) {
  const dsh = (manifest && manifest.dsh && typeof manifest.dsh === 'object') ? manifest.dsh : {}
  const profile = (dsh.profile && typeof dsh.profile === 'object') ? dsh.profile : {}
  return Array.isArray(profile.bundles) && profile.bundles.every((b) => typeof b === 'string') ? profile.bundles : []
}

/**
 * 从 pnpm 的 `Ignored build scripts:` 行里抠出精确的 包@版本 列表。
 *
 * pnpm 11 的这行可能一次列多个（逗号分隔），末尾还会带句号；DSHL 不能用
 * output.slice(-N) 去猜，因为真正的错误码经常排在进度条前面。
 * 只接受 npm 包名形状，避免把说明文字当包名传给 pnpm approve-builds。
 */
function parseIgnoredBuilds(output) {
  const text = String(output == null ? '' : output)
  const out = []
  const PACKAGE = String.raw`(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[^\s,，]+)?`
  const re = new RegExp(String.raw`Ignored build scripts:\s*([^\n]+)`, 'gu')
  let match = re.exec(text)
  while (match !== null) {
    for (const raw of match[1].split(/[,，]/u)) {
      const spec = raw.trim().replace(/[.。;；]+$/u, '')
      if (!spec || !new RegExp('^' + PACKAGE + '$', 'u').test(spec)) continue
      if (!out.includes(spec)) out.push(spec)
    }
    match = re.exec(text)
  }
  return out
}

/** 包名（去掉 @version，保留 scope 的 @）。 */
function packageNameOf(spec) {
  const value = String(spec || '')
  const at = value.lastIndexOf('@')
  return at > 0 ? value.slice(0, at) : value
}

/**
 * 一个被 pnpm 拦截的构建项是否在受管白名单里 —— **只认精确的 包@版本**。
 *
 * 白名单是 DSHL 替用户预授权的边界：写成包名就等于放行这个包以后发布的每一个版本，
 * 所以这里按精确匹配（fail-closed），不带版本的条目一律不算命中。
 * 注意 pnpm approve-builds 落盘时按包名记录，那一步的粒度我们改不了（见 approveBuilds）。
 */
function isBuildAllowed(spec, allowlist) {
  const value = String(spec == null ? '' : spec).trim()
  if (!value) return false
  return (Array.isArray(allowlist) ? allowlist : []).some((entry) => String(entry == null ? '' : entry).trim() === value)
}

/** 纯函数：从 profile manifest 判定插件是否已安装并启用。 */
function pluginStateOf(manifest, name = PLUGIN_NAME) {
  if (!manifest || typeof manifest !== 'object') return { installed: false, version: '', bundle: false }
  const deps = (manifest.dependencies && typeof manifest.dependencies === 'object') ? manifest.dependencies : {}
  const version = typeof deps[name] === 'string' ? deps[name] : ''
  const bundle = bundlesOf(manifest).includes(name)
  return { installed: !!version, version, bundle }
}

/** 已安装 = 依赖里有 + bundles 里启用（缺任一条都算没装好）。 */
function installed() {
  return pluginStateOf(readProfileManifest())
}

/**
 * 读 profile 里实际物化安装的版本（node_modules 里的 package.json）。
 * manifest 里的 dependencies 记的是「依赖范围」（如 ^1.2.6 / file:…），不是真实版本，
 * 卡片上要展示真实版本，所以以 node_modules 为准；读不到返回空串由调用方兜底。
 */
function installedPackageVersion(name) {
  try {
    const pkgPath = path.join(profileDir(), 'node_modules', ...String(name || '').split('/'), 'package.json')
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
    return (pkg && typeof pkg.version === 'string') ? pkg.version : ''
  } catch { return '' }
}

/** 单个插件的状态。name 省略时等于 dshmarket（兼容旧调用）。 */
function getState(name = PLUGIN_NAME) {
  const cur = pluginStateOf(readProfileManifest(), name)
  const s = stateOf(name)
  s.installed = cur.installed && cur.bundle
  s.version = cur.version
  s.bundle = cur.bundle
  return {
    installed: s.installed,
    version: s.version,
    installedPackageVersion: s.installed ? installedPackageVersion(name) : '',
    bundle: s.bundle,
    busy: s.busy,
    error: s.error,
    lastChange: s.lastChange,
    lastChangeAt: s.lastChangeAt,
    plugin: name,
  }
}

// ---------- npm 身份校验（官方源优先 + 限流/网络异常时回退 npmmirror，校验包名 + 精确版本 + 合法 bundle 声明） ----------

/** Electron 主进程优先用 net.fetch（自动走 Windows 系统代理/PAC），脱离 Electron（单测/脚本）回退全局 fetch。 */
function resolveFetch() {
  try {
    const netMod = require('electron').net
    if (netMod && typeof netMod.fetch === 'function') return netMod.fetch.bind(netMod)
  } catch { /* 非 Electron 环境回退 Node fetch */ }
  return globalThis.fetch
}

function httpJsonFetch(url, { allowedOrigin, maxBytes = 1 * 1024 * 1024, timeoutMs = 15000, signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      const err = new Error('安装已取消')
      err.cancelled = true
      err.transient = false
      return reject(err)
    }
    let parsed
    try {
      parsed = new URL(url)
      if (parsed.protocol !== 'https:') throw new Error('only https is allowed')
      if (allowedOrigin && parsed.origin !== allowedOrigin) throw new Error('unexpected origin')
    } catch (e) { return reject(e) }
    const controller = new AbortController()
    let cancelled = false
    const onExternalAbort = () => { cancelled = true; controller.abort() }
    if (signal) signal.addEventListener('abort', onExternalAbort, { once: true })
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    const finish = (fn, value) => {
      clearTimeout(timer)
      if (signal) { try { signal.removeEventListener('abort', onExternalAbort) } catch { /* noop */ } }
      fn(value)
    }
    const doFetch = resolveFetch()
    doFetch(parsed.href, { signal: controller.signal, redirect: 'error', cache: 'no-store' })
      .then((res) => {
        if (res.status !== 200) {
          const err = new Error('HTTP ' + res.status)
          err.status = res.status
          err.transient = res.status === 429 || res.status >= 500
          throw err
        }
        // Electron net.fetch 成功响应可能没有 url（Chromium 实现）；请求已校验 origin 且 redirect:'error' 禁止跳转，url 为空时回落到请求地址。
        const finalOrigin = (() => {
          if (res.url) { try { return new URL(res.url).origin } catch { return '' } }
          return res.redirected ? '' : parsed.origin
        })()
        if (allowedOrigin && finalOrigin !== allowedOrigin) throw new Error('redirect escaped allowed origin')
        return res.arrayBuffer().then((buf) => {
          if (buf.byteLength > maxBytes) throw new Error('response too large')
          const text = new TextDecoder('utf-8', { fatal: true }).decode(buf)
          try { return JSON.parse(text) } catch { throw new Error('response is not valid JSON') }
        })
      })
      .then((value) => finish(resolve, value))
      .catch((e) => {
        if (cancelled) {
          const err = new Error('安装已取消')
          err.cancelled = true
          err.transient = false
          return finish(reject, err)
        }
        if (e && e.status === undefined && e.transient === undefined) e.transient = true
        finish(reject, e)
      })
  })
}

/**
 * npm manifest 校验：name 一致 + **精确**版本 + 合法 dsh.bundle.patch 形状。
 *
 * 「精确」= 只接受 `X.Y.Z` 或带预发布/构建后缀的完整 semver，拒绝 `^1.0.0` / `~1.0.0` / `1.0`
 * 这类范围和缺段写法，也拒绝 `latest` 这种 dist-tag 名 —— 安装时我们把版本号原样拼进 `pkg@版本`，
 * 范围写进来会让「装的是哪一版」变得不可预测。
 *
 * 为什么不再要求「稳定版」：上游只发预发布版的插件（如 dsh-mcp-lens 至今只有 0.1.0-rc.9，
 * npm 的 latest 也指向它）会因此连版本查询都失败，既装不了也判不了可更新，还每次刷新刷一条日志。
 * 精确性才是这里要守的契约；是否适合默认代装由注册表（autoInstall）决定，不由版本号后缀决定。
 */
function verifyNpmManifestShape(manifest, expectedName) {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('npm manifest is invalid')
  }
  if (manifest.name !== expectedName) throw new Error('npm 包身份不一致')
  const version = manifest.version
  if (typeof version !== 'string' || !EXACT_VERSION_PATTERN.test(version)) {
    throw new Error('npm 未提供精确的版本号')
  }
  // 顺手把这份 manifest 的 peer 与 engines.dsh 声明带出去：DSH 的安装门禁按它们判（engines.dsh 优先，
  // 否则看 peerDependencies），卡片上的「会不会被门禁拒绝」预判要用同一份数据。
  const rawPeers = manifest.peerDependencies
  const peerDependencies = (rawPeers && typeof rawPeers === 'object' && !Array.isArray(rawPeers))
    ? Object.fromEntries(Object.entries(rawPeers).filter(([, range]) => typeof range === 'string'))
    : {}
  const rawEngines = manifest.engines
  const hasDshEngine = !!(rawEngines && typeof rawEngines === 'object' && !Array.isArray(rawEngines)
    && Object.prototype.hasOwnProperty.call(rawEngines, 'dsh') && typeof rawEngines.dsh === 'string')
  const dsh = manifest.dsh && typeof manifest.dsh === 'object' ? manifest.dsh : {}
  const bundle = dsh.bundle && typeof dsh.bundle === 'object' ? dsh.bundle : {}
  const patch = bundle.patch
  if (typeof patch !== 'string' || patch.length === 0 || patch.length > 512 || patch.includes('\0')) {
    throw new Error('npm 包未声明合法的 DSH bundle')
  }
  const p = patch.startsWith('./') ? patch.slice(2) : patch
  if (p.length === 0 || p.startsWith('/') || p.includes('\\')
    || p.split('/').some((s) => s.length === 0 || s === '.' || s === '..' || s.includes(':'))) {
    throw new Error('npm 包未声明合法的 DSH bundle')
  }
  const out = { name: expectedName, version, peerDependencies }
  if (hasDshEngine) out.engines = { dsh: rawEngines.dsh }
  return out
}

// 受控短期复用池：只由 verifyNpmPackage 校验通过后写入，外部不可伪造。
// 默认 reuseRecentMs=0（每次实时联网校验，守住既有调用与单测语义）；
// 首装/批量安装刚做完门禁预检（resolveNpmVersion）的几秒后进入 installBatch/installByName 时显式 opt-in，
// 消除 5 个插件再次重复串行访问官方源造成的 10~75 秒空等。
const RECENT_VERIFY_TTL_MS = 5 * 60 * 1000
const recentVerified = new Map()

function clearRecentVerified() {
  recentVerified.clear()
}

function cloneVerified(entry) {
  const out = { name: entry.name, version: entry.version, peerDependencies: Object.assign({}, entry.peerDependencies || {}) }
  if (entry.engines && typeof entry.engines === 'object') out.engines = Object.assign({}, entry.engines)
  return out
}

async function verifyNpmPackage(name, version, opts = {}) {
  if (!NPM_PACKAGE_PATTERN.test(name)) throw new Error('npm 包名格式不合法')
  const hasVersion = version !== undefined && version !== null && version !== ''
  const exact = hasVersion ? String(version) : ''
  if (hasVersion && !EXACT_VERSION_PATTERN.test(exact)) throw new Error('npm 未提供精确的版本号')
  const reuseMs = Number(opts.reuseRecentMs) > 0 ? Number(opts.reuseRecentMs) : 0
  const cacheKey = hasVersion ? `${name}@${exact}` : name
  const allowMirror = opts.fallbackMirror !== false
  if (reuseMs > 0) {
    const hit = recentVerified.get(cacheKey)
    if (hit && Date.now() - hit.at < reuseMs && (!exact || hit.version === exact) && (allowMirror || !hit.fromMirror)) {
      return cloneVerified(hit)
    }
  }
  const suffix = `/${encodeURIComponent(name)}/${exact ? encodeURIComponent(exact) : 'latest'}`
  let raw
  let fromMirror = false
  try {
    raw = await httpJsonFetch(`${NPM_REGISTRY_ORIGIN}${suffix}`, {
      allowedOrigin: NPM_REGISTRY_ORIGIN,
      maxBytes: 1 * 1024 * 1024,
      signal: opts.signal,
    })
  } catch (e) {
    if (e && e.cancelled) throw e
    // 只有官方源遇到限流（429）/ 5xx / 网络异常超时时才回退 npmmirror；
    // 404 或非瞬时错直接报错，不掩盖包不存在的事实。
    if (!allowMirror || !e || !e.transient) {
      throw new Error('无法从 npm 官方源验证包' + (exact ? '@' + exact : '') + '（' + ((e && e.message) || String(e)) + '）')
    }
    try {
      raw = await httpJsonFetch(`${NPMMIRROR_REGISTRY_ORIGIN}${suffix}`, {
        allowedOrigin: NPMMIRROR_REGISTRY_ORIGIN,
        maxBytes: 1 * 1024 * 1024,
        signal: opts.signal,
      })
      fromMirror = true
    } catch (e2) {
      if (e2 && e2.cancelled) throw e2
      throw new Error('无法从 npm 官方源验证包' + (exact ? '@' + exact : '') + '（' + ((e && e.message) || String(e))
        + '；镜像回退亦失败：' + ((e2 && e2.message) || String(e2)) + '）')
    }
  }
  const out = verifyNpmManifestShape(raw, name)
  if (exact && out.version !== exact) throw new Error('npm 返回的版本 ' + out.version + ' 与请求 ' + exact + ' 不一致')
  const record = Object.assign(cloneVerified(out), { at: Date.now(), fromMirror })
  recentVerified.set(`${name}@${out.version}`, record)
  if (!hasVersion) recentVerified.set(name, record)
  return out
}

// pnpm 11 起默认带 24h「新版本观察期」（minimumReleaseAge 默认 1440 分钟），而且它在每次
// add/remove/install 前校验**整份** lockfile：只要里面有一个「发布不足 24h 且未被
// minimumReleaseAgeExclude 放行」的条目，任何操作都会被整体拒绝。
// 这条失败与「装哪个插件」无关，所以它的表现是「所有插件一起装失败」。处理方式对齐 dshmarket（它的 #39）：
//   - 默认**不关策略**：pnpm 自己会把点名安装的新鲜版本写进 minimumReleaseAgeExclude
//     （"Added 1 entry to minimumReleaseAgeExclude in pnpm-workspace.yaml"），lockfile 保持合规，
//     别的工具（DSH 内置市场、终端里的 pnpm、IDE）不会被这次安装连坐；
//   - 只有真的被整体拒绝时，才用一次性放行重试一次 —— 那次重试**不写**放行记录，所以它只能
//     当兜底，不能当默认路径（否则 lockfile 会长期处于「绕过了策略」的状态）。
//
// ★ 判定/抠条目/恢复时刻三件事统一在 release-age.js 里定义一次。
//   历史上这里的标记表与 bridge.js 各有一份副本，2026-10-12 两份同时漏掉了 pnpm 11.8 的
//   第三种表现（精确版本无匹配），兜底因此从未触发 —— 不再复制，改成 require。
const releaseAge = require('./release-age')
const RELEASE_AGE_OVERRIDE = releaseAge.RELEASE_AGE_OVERRIDE

// ---------- 执行 dsh plugin（DSHL 保证 PATH 上的 pnpm 可用） ----------

function pnpmReady(env) {
  return !!(env && env.pnpm && env.pnpm.status === 'ok')
}

function withToolchainPath(baseEnv, dirs) {
  const env = Object.assign({}, baseEnv)
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') || 'PATH'
  const prefix = dirs.filter(Boolean).join(path.delimiter)
  env[pathKey] = prefix ? prefix + path.delimiter + (env[pathKey] || '') : (env[pathKey] || '')
  return env
}

/** 只在 add/remove 时注入一次放行参数；其它子命令原样透传。只用于命中判定后的那一次重试。 */
function withReleaseAgeOverride(args) {
  return releaseAge.withOverride(args)
}

/** 这次失败是不是「24h 观察期拒绝」。**必须传完整输出**（不是给用户看的那段截断文案）。 */
function releaseAgeViolation(output) {
  return releaseAge.isViolation(output)
}

/**
 * 从 pnpm 的判定里抠出被拒条目（名字 + 发布时间）。
 * pnpm 打印的是 `<name>@<version> was published at <ISO>, within the minimumReleaseAge cutoff (<ISO>)`；
 * 面板据此按本地时间告诉用户「什么时候自动恢复」，而不是笼统说一句「稍后再试」。
 */
function parseReleaseAgeEntries(output) {
  return releaseAge.parseEntries(output)
}

/** 全部条目满 24h 后策略自动放行：取最晚的发布时间 + 24h（本地时间由界面负责展示）。 */
function releaseAgeRecoversAt(entries) {
  return releaseAge.recoversAt(entries)
}

/**
 * DSH 的「版本门禁」拒绝：`Plugin <包>@<版本> is incompatible with dsh <版本>: peerDependencies {…}`。
 *
 * 安装前（`dsh plugin add`）与启动时（bundle 被跳过）都会打印这句，措辞一致；区别只在前面那截
 * （`dsh: installation rejected: …` / `dsh: skipping profile bundle "…": …`）。所以这里只认中间那句，
 * 两种来源都能抠出同一对「包@版本 + dsh 版本」——授权按钮要用它拼出 dsh 自己的 allow-version 命令。
 *
 * 抠不出包名/版本时返回 packageName:''：提示条仍能说出"被门禁拒绝"，但不会给出假的授权动作。
 * 完全不是门禁（例如 pnpm 的 24h 观察期、EPERM）一律返回 null，交给别的分类。
 * @returns {{packageName:string, version:string, dshVersion:string, exemptionActive:boolean}|null}
 */
function parseVersionGate(output) {
  const text = String(output == null ? '' : output)
  const m = /Plugin\s+(\S+)\s+is incompatible with dsh\s+([^\s:]+)/u.exec(text)
  const exemption = /Exact-version exemption:\s*(not active|active)/u.exec(text)
  if (!m && !exemption) return null
  let packageName = ''
  let version = ''
  if (m) {
    // 包名可能带 scope（@scope/name@1.2.3）：按**最后一个** @ 切，不要把 scope 的 @ 当成版本分隔符
    const at = m[1].lastIndexOf('@')
    if (at > 0 && at < m[1].length - 1) {
      packageName = m[1].slice(0, at)
      version = m[1].slice(at + 1)
    }
  }
  return {
    packageName,
    version,
    dshVersion: m ? m[2] : '',
    exemptionActive: exemption ? exemption[1] === 'active' : false,
  }
}

/**
 * 版本门禁失败的归类：**结构化事实 → 一类解释**。
 *
 * 为什么要单独一个函数：这条失败有两个来源 —— ① 安装真的被 DSH 拒了（classifyEnvFailure 解析 stderr）；
 * ② 装之前就预判出会被拒（默认代装/批量安装的预判，拿的是 npm manifest 的 peer）。
 * 两条路必须给出**同一份文案**（否则同一个原因在提示条上会有两种说法），所以文案只在这里定义一处。
 * recoverable:false 是刻意的：普通重试不会变好，必须先授权 —— 界面据此给「授权并重试」而不是「重试」。
 * @param {{packageName?:string, version?:string, dshVersion?:string, exemptionActive?:boolean}} gate
 */
function versionGateFailure(gate) {
  const g = gate || {}
  const packageName = String(g.packageName || '')
  const version = String(g.version || '')
  const pair = packageName && version ? packageName + '@' + version : ''
  const runtime = g.dshVersion || '当前版本'
  return {
    kind: 'version-gate',
    title: '插件声明的 dsh 版本范围不含当前 dsh',
    reason: pair
      ? 'DSH 在安装前按插件声明的 peer 做精确版本门禁：' + pair + ' 声明支持的 dsh 版本里没有 ' + runtime
        + '，所以整条拒绝（没装任何东西）。这是作者声明的兼容边界，不是安装坏了；'
        + '要装就得为「这一对精确版本」授权（接受崩溃/数据损坏风险），只有你能拍板。'
      : 'DSH 拒绝了这次安装：插件声明的 dsh peer 不含当前 dsh（' + runtime + '）。',
    entries: [],
    recoversAt: '',
    recoverable: false,
    gate: {
      packageName,
      version,
      dshVersion: String(g.dshVersion || ''),
      exemptionActive: !!g.exemptionActive,
    },
  }
}

/**
 * 环境级失败分类：这些原因与「装哪个插件」无关，同一批安装会一起中。
 * 面板据此把 N 条一模一样的「操作失败」收敛成一条解释 —— 文案只在这里定义一处。
 */
function classifyEnvFailure(output) {
  const text = String(output == null ? '' : output)
  const empty = { kind: '', title: '', reason: '', entries: [], recoversAt: '', recoverable: false }
  // 版本门禁放在最前：它的输出最长、最容易被后面的宽松标记误判，而且它是唯一一类
  // 「重试不会变好、必须先授权」的失败 —— recoverable:false 是刻意的，不能让提示条给出
  // 一个点了还会同样失败的「重试」按钮。
  const gate = parseVersionGate(text)
  if (gate) return versionGateFailure(gate)
  if (/ERR_PNPM_IGNORED_BUILDS|Ignored build scripts:/u.test(text)) {
    const builds = parseIgnoredBuilds(text)
    const named = builds.length ? '（' + builds.join('、') + '）' : ''
    return {
      kind: 'build-approval',
      title: '插件依赖的安装脚本等待批准',
      reason: 'pnpm 已阻止尚未批准的依赖构建脚本' + named + '。这些脚本会以你的用户权限运行，'
        + '需要你确认：在「插件管理」页点「允许构建并重试」（会先停服务，批准后补装并重启）。'
        + '也可以自己在 ' + profileDir() + ' 目录运行 pnpm approve-builds。'
        + '普通重试不会自动批准脚本，详情见日志中的 Ignored build scripts 列表。',
      builds,
      entries: [], recoversAt: '', recoverable: false,
    }
  }
  if (releaseAgeViolation(text)) {
    const entries = parseReleaseAgeEntries(text)
    return {
      kind: 'release-age',
      title: 'pnpm 的 24h「新版本观察期」拒绝了 profile 的锁文件',
      reason: 'profile 里有 ' + (entries.length ? entries.length + ' 个' : '若干') + '依赖是发布不足 24 小时的新版本，'
        + 'pnpm 在每次安装前都会校验整份锁文件，所以这一批插件会一起失败（与插件本身无关）。',
      entries,
      recoversAt: releaseAgeRecoversAt(entries),
      recoverable: true, // 可以原样重试：条目过期后自然通过
    }
  }
  if (/ERR_PNPM_EPERM|EPERM: operation not permitted|EBUSY|resource busy/iu.test(text)) {
    return {
      kind: 'locked',
      title: 'profile 里的文件被别的进程占用',
      reason: '有进程正握着 profile 的 node_modules（常见于 DSH 还没完全退出、或杀软正在扫描），pnpm 改不了依赖树。等 DSH 完全退出后重试即可。',
      entries: [], recoversAt: '', recoverable: true,
    }
  }
  if (/HTTP 429/u.test(text)) {
    return {
      kind: 'rate-limit',
      title: 'npm 源限流（HTTP 429）',
      reason: '安装前的包身份校验被 npm 官方源限流了，与插件无关；稍后重试即可。',
      entries: [], recoversAt: '', recoverable: true,
    }
  }
  if (/ERR_PNPM_NO_MATCHING_VERSION/u.test(text)) {
    return {
      kind: 'registry-missing',
      title: '当前 npm 源里找不到要装的精确版本',
      reason: 'pnpm 在配置的源上找不到该版本（镜像同步滞后时常见）。可在运行环境页换源，或稍后重试。',
      entries: [], recoversAt: '', recoverable: true,
    }
  }
  if (/pnpm 未就绪|未检测到 pnpm|运行环境未就绪/u.test(text)) {
    return {
      kind: 'env',
      title: 'pnpm 运行环境未就绪',
      reason: '启动器没检测到可用的 pnpm，插件安装无法进行；先到「运行环境」页安装/修复 pnpm。',
      entries: [], recoversAt: '', recoverable: false,
    }
  }
  return empty
}

const PUBLIC_REGISTRIES = new Set([
  NPM_REGISTRY_ORIGIN + '/',
  NPMMIRROR_REGISTRY_ORIGIN + '/',
])

function normalizeRegistryUrl(url) {
  const s = String(url || '').trim()
  if (!s) return ''
  try {
    const parsed = new URL(s)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    if (!parsed.pathname.endsWith('/')) parsed.pathname += '/'
    return parsed.href
  } catch { return '' }
}

/** 读 .npmrc 里的默认 registry=（不匹配 @scope:registry），读不到返回空串。 */
function readNpmrcRegistry(filePath) {
  try {
    const text = fs.readFileSync(filePath, 'utf8')
    let found = ''
    for (const raw of text.split(/\r?\n/u)) {
      const line = raw.trim()
      if (!line || line.startsWith('#') || line.startsWith(';')) continue
      const m = /^registry\s*=\s*(.+)$/iu.exec(line)
      if (m) found = m[1].trim().replace(/^['"]|['"]$/gu, '')
    }
    return found
  } catch { return '' }
}

/**
 * 决定 `dsh plugin add` 要尝试的 registry 顺序（与 dsh-plugin-manager/registry.ts 同原则）：
 *   - 用户在 DSHL 配置了 npmRegistry → 只用它；
 *   - 环境变量 / profile `.npmrc` / `~/.npmrc` 配了非公共私有源 → 返回 [null]（沿用 pnpm 自身配置，绝不把私有源回退到公共镜像）；
 *   - 默认公共源场景 → npmmirror 优先，失败自动回退 pnpm 默认官方源（null）。
 */
function resolveInstallRegistries(opts = {}) {
  const cfg = opts.config || (getConfigFn ? getConfigFn() : null)
  const configured = normalizeRegistryUrl(cfg && cfg.npmRegistry)
  if (configured) return [configured]
  const envReg = normalizeRegistryUrl((opts.env || process.env).npm_config_registry)
  const profileReg = opts.profileNpmrc !== undefined
    ? normalizeRegistryUrl(opts.profileNpmrc)
    : (HOME ? normalizeRegistryUrl(readNpmrcRegistry(path.join(profileDir(), '.npmrc'))) : '')
  const userReg = opts.userNpmrc !== undefined
    ? normalizeRegistryUrl(opts.userNpmrc)
    : normalizeRegistryUrl(readNpmrcRegistry(path.join(os.homedir(), '.npmrc')))
  const own = envReg || profileReg || userReg
  if (own && !PUBLIC_REGISTRIES.has(own)) return [null]
  if (own === NPMMIRROR_REGISTRY_ORIGIN + '/') return [null, NPM_REGISTRY_ORIGIN + '/']
  return [NPMMIRROR_REGISTRY_ORIGIN + '/', null]
}

/** 给 add 命令注入 `--registry=<url>`（null = 沿用 pnpm 自身配置）。dsh plugin 会同时透传给预检 pnpm view 与 pnpm add。 */
function withRegistryArg(args, registry) {
  const list = Array.isArray(args) ? args.slice() : []
  if (!registry || list[0] !== 'add') return list
  if (list.some((a) => typeof a === 'string' && a.startsWith('--registry'))) return list
  return [...list, '--registry=' + registry]
}

/**
 * 这次失败是不是「换一个 npm 源可能就好」的源级故障（网络/超时/限流/镜像滞后找不到版本）。
 * 版本门禁、构建脚本待批、文件被占用、用户取消都与源无关 —— 绝不换源重跑一遍。
 */
function shouldFallbackRegistry(error) {
  if (!error || error.cancelled) return false
  const text = String(error.output || error.message || '')
  if (parseVersionGate(text)) return false
  if (/ERR_PNPM_IGNORED_BUILDS|Ignored build scripts:/u.test(text)) return false
  if (/ERR_PNPM_EPERM|EPERM: operation not permitted|EBUSY|resource busy/iu.test(text)) return false
  if (releaseAgeViolation(text)) return false
  if (error.timedOut) return true
  return /ERR_PNPM_NO_MATCHING_VERSION|ERR_PNPM_FETCH_|ERR_PNPM_META_FETCH_FAIL|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_|HTTP 404|HTTP 429|HTTP 5\d\d|socket hang up|network/iu.test(text)
}

/** 跑一次 `dsh plugin`（不注入任何放行参数），失败时把完整输出挂在 error 上供上层分类。 */
async function runCliOnce(args, timeoutMs = CLI_TIMEOUT_MS) {
  const extra = (arguments[2] && typeof arguments[2] === 'object') ? arguments[2] : null
  const signal = extra && extra.signal
  const onOutput = extra && typeof extra.onOutput === 'function' ? extra.onOutput : null
  if (signal && signal.aborted) {
    const err = new Error('安装已取消')
    err.cancelled = true
    throw err
  }
  if (!envDetect) throw new Error('market: envDetect 未初始化')
  const env = await envDetect.detectEnv(false)
  if (!env || !env.plan) throw new Error('运行环境未就绪，无法安装插件')
  if (!pnpmReady(env)) {
    const detail = env.pnpm ? (env.pnpm.detail || '未就绪') : '未检测到 pnpm'
    throw new Error('pnpm 未就绪：' + detail + '。请先在运行环境页安装/修复 pnpm。')
  }
  const { nodeCmd, dshBin } = env.plan
  if (!fs.existsSync(dshBin)) throw new Error('DSH 入口不存在：' + dshBin)
  // 首次安装时先装插件、再启动 DSH：`profiles/web` 此时可能还不存在，先建目录避免 spawn cwd ENOENT，
  // profile 清单由 `dsh plugin` 的 initProfile 自己初始化。
  try { fs.mkdirSync(profileDir(), { recursive: true }) } catch { /* 让 spawn 报真实路径错误 */ }
  const nodeDir = nodeCmd.includes(path.sep) || nodeCmd.includes('/') ? path.dirname(nodeCmd) : ''
  const pnpmDir = env.pnpm && env.pnpm.path ? path.dirname(env.pnpm.path) : ''
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(nodeCmd, [dshBin, 'plugin', '--profile', PROFILE_NAME, ...args], {
        cwd: profileDir(),
        env: withToolchainPath(Object.assign({}, process.env, { DSH_HOME: HOME }), [nodeDir, pnpmDir]),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (e) { return reject(e) }
    const chunks = []
    let bytes = 0
    const cap = (d) => {
      chunks.push(d)
      bytes += Buffer.byteLength(d)
      while (bytes > MAX_CLI_OUTPUT_BYTES && chunks.length > 0) {
        bytes -= Buffer.byteLength(chunks[0])
        chunks.shift()
      }
      if (onOutput) { try { onOutput(String(d)) } catch { /* noop */ } }
    }
    child.stdout.on('data', cap)
    child.stderr.on('data', cap)
    // 到点必须按**进程树**收尾：dsh 会把 pnpm 挂在 cmd.exe 下面，
    // 只 kill 直接子进程会留下 pnpm 孤儿，继续占着 profile 与 store。
    let timedOut = false
    let cancelled = false
    const onAbort = () => { cancelled = true; killSpawnTree(child) }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
    const cleanup = () => {
      clearTimeout(timer)
      if (signal) { try { signal.removeEventListener('abort', onAbort) } catch { /* noop */ } }
    }
    const timer = setTimeout(() => { timedOut = true; killSpawnTree(child) }, timeoutMs)
    child.on('error', (e) => { cleanup(); reject(e) })
    child.on('exit', (code) => {
      cleanup()
      const output = chunks.join('').trimEnd()
      if (cancelled) {
        const err = new Error('安装已取消')
        err.cancelled = true
        err.output = output
        return reject(err)
      }
      if (code === 0) resolve({ code, output })
      else {
        log('dsh plugin 失败输出（最多保留 64 KiB）：\n' + output)
        // ★ 头部必须留着：错误码在最前面，只留尾部会切出 `TCHING_VERSION]` 这种残骸
        //   （2026-10-12 真实截图）。省略策略见 release-age.js 的 quoteForError。
        const seconds = Math.max(1, Math.round(timeoutMs / 1000))
        const err = new Error(timedOut
          ? 'dsh plugin 在 ' + seconds + ' 秒内没有结束（已终止它和它拉起的 pnpm）' + (output ? '：' + releaseAge.quoteForError(output) : '')
          : 'dsh plugin 退出码 ' + code + (output ? '：' + releaseAge.quoteForError(output) : ''))
        err.exitCode = code
        err.output = output // 完整输出：分类 / 抠条目都靠它（错误文案里只留头+尾）
        err.timedOut = timedOut // 调用方据此区分「被我们掐掉的」和「自己失败的」
        reject(err)
      }
    })
  })
}

/**
 * add/remove 的统一入口：**先按策略默认跑**，只有被 24h 观察期整体拒绝时才用一次性放行重试一次。
 * 成功后回传 releaseAge（被拒条目 + 是否走了重试），界面据此解释「为什么别的工具这几天用不了」。
 */
async function runCli(args, opts = {}) {
  const list = Array.isArray(args) ? args : []
  const timeoutMs = Number(opts && opts.timeoutMs) > 0 ? opts.timeoutMs : CLI_TIMEOUT_MS
  const extra = opts && (opts.signal || opts.onOutput) ? { signal: opts.signal, onOutput: opts.onOutput } : null
  const invoke = (cmdArgs) => (extra ? runCliOnce(cmdArgs, timeoutMs, extra) : runCliOnce(cmdArgs, timeoutMs))
  try {
    return await invoke(list)
  } catch (e) {
    if (e && e.cancelled) throw e
    if (!releaseAgeViolation(e && e.output)) throw e
    const entries = parseReleaseAgeEntries(e && e.output)
    log('pnpm 的 24h 新版本观察期拒绝了整份 lockfile（' + entries.length + ' 个条目）：'
      + (list[0] || '') + ' —— 一次性放行后重试')
    try {
      const r = await invoke(withReleaseAgeOverride(list))
      return Object.assign({}, r, { releaseAge: { entries, retried: true } })
    } catch (e2) {
      if (e2 && e2.cancelled) throw e2
      const err = new Error(((e2 && e2.message) || String(e2)) + '（已用一次性放行重试过一次）')
      err.exitCode = e2 && e2.exitCode
      err.output = (e2 && e2.output) || ''
      err.timedOut = !!(e2 && e2.timedOut)
      throw err
    }
  }
}

/**
 * 带镜像优先 + 官方回退的 add 入口：国内网络下避免 pnpm 直连 registry.npmjs.org 龟速/超时，
 * 遇到镜像同步滞后或网络错自动回退下一个源；非源级故障（门禁/构建审批/文件占用/取消）不换源。
 */
async function runCliWithRegistry(args, opts = {}) {
  const list = Array.isArray(args) ? args : []
  if (list[0] !== 'add') return runCli(list, opts)
  const registries = Array.isArray(opts.registries) && opts.registries.length ? opts.registries : resolveInstallRegistries()
  let lastErr = null
  for (let i = 0; i < registries.length; i++) {
    const reg = registries[i]
    const nextExists = i < registries.length - 1
    try {
      return await runCli(withRegistryArg(list, reg), opts)
    } catch (e) {
      lastErr = e
      if (!nextExists || !shouldFallbackRegistry(e)) throw e
      log('dsh plugin add 在源 ' + (reg || '默认') + ' 失败（' + ((e && e.message) || String(e)).slice(0, 120) + '），回退下一个源重试')
    }
  }
  throw lastErr
}

/**
 * 构建脚本条目必须是「包名」或「包名@精确版本」，形状不对就整批拒绝（fail-closed）。
 *
 * 这些字符串最终会进 pnpm 的命令行：包名形状是白名单能守住的那道闸 ——
 * 校验不过就不发命令，而不是发出去再指望 pnpm 自己报错。
 */
function normalizeBuildSpecs(specs) {
  const list = []
  for (const raw of (Array.isArray(specs) ? specs : [])) {
    const spec = String(raw == null ? '' : raw).trim()
    if (!spec) continue
    const at = spec.lastIndexOf('@')
    const name = at > 0 ? spec.slice(0, at) : spec
    const version = at > 0 ? spec.slice(at + 1) : ''
    if (!NPM_PACKAGE_PATTERN.test(name)) return { ok: false, error: '构建脚本的包名不合法：' + spec }
    if (version && !EXACT_VERSION_PATTERN.test(version)) return { ok: false, error: '构建脚本的版本必须是精确版本：' + spec }
    const key = version ? name + '@' + version : name
    if (!list.includes(key)) list.push(key)
  }
  return { ok: true, list }
}

/**
 * 从 npm 全局安装的 .cmd shim 里找出 pnpm 的 JS 入口。
 *
 * 为什么值得这么绕：直接跑 node <pnpm.mjs> 能同时绕开 Windows 上 .cmd 的两处坑 ——
 * ① spawn 一个 .cmd 必须走 cmd.exe，而路径里的空格会被 cmd 的引号剥离规则切碎；
 * ② shell:true 起出来的 cmd.exe 在超时时杀不掉底下的 node 子进程（会留孤儿）。
 * shim 的布局是 npm 的固定产物（"%dp0%\node_modules\pnpm\bin\pnpm.mjs"），解析不到就返回空串走兜底。
 */
function resolvePnpmScript(pnpmPath) {
  if (!/\.(cmd|bat)$/iu.test(pnpmPath)) return ''
  let text = ''
  try { text = fs.readFileSync(pnpmPath, 'utf8') } catch { return '' }
  const match = /%dp0%[\\/]([^"\r\n]+?\.(?:mjs|cjs|js))/iu.exec(text)
  if (!match) return ''
  const script = path.resolve(path.dirname(pnpmPath), match[1])
  return fs.existsSync(script) ? script : ''
}

/**
 * 拼一条能真正跑起来的 pnpm 命令。
 *
 * 优先级：JS 入口（最稳） → Windows 上用 PATH 上的 pnpm（命令串里不出现绝对路径，
 * 自然没有空格/引号问题；cwd 与 PATH 由调用方保证） → POSIX 直接执行。
 * 参数只可能是 'approve-builds' 与已校验过的包名，因此拼进命令串是安全的。
 */
function pnpmLaunchCommand(env, args) {
  const pnpmPath = String((env && env.pnpm && env.pnpm.path) || '')
  const nodeCmd = (env && env.plan && env.plan.nodeCmd) || process.execPath
  if (process.platform !== 'win32') return { cmd: pnpmPath, args }
  const script = resolvePnpmScript(pnpmPath)
  if (script) return { cmd: nodeCmd, args: [script, ...args] }
  return { cmd: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'pnpm ' + args.join(' ')] }
}

/** 超时收尾：Windows 上 cmd.exe 包装层会留下 node 子进程，必须按进程树杀。 */
function killSpawnTree(child) {
  if (!child || !child.pid) return
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }) } catch { /* noop */ }
  }
  try { child.kill() } catch { /* noop */ }
}

/**
 * 用 pnpm 自己的 approve-builds 批准并执行一批依赖构建脚本。
 *
 * 为什么不让调用方直接写 pnpm-workspace.yaml：pnpm 11 的 allowBuilds 还参与
 * modulesFile 的持久化与后续安装的校验，交给 pnpm 写能保证格式、版本键和“批准即执行”
 * 的语义一致；DSHL 只负责把白名单给出的 包@版本 递过去。
 *
 * 粒度提醒：approve-builds 只按**包名**接收参数、也只按包名记账。我们在这里按 包@版本
 * 校验，守的是「这次自动放行的是不是白名单里那一版」；同一个包以后发新版，pnpm 侧仍是
 * 已批准状态（要收回得由用户删掉 profile 里那条 allowBuilds）。这条限制不是 DSHL 能改的。
 *
 * 调用前提：DSH 服务已停 —— approve-builds 会真的执行安装脚本、写 node_modules，
 * 运行中的 dsh 正占着这些文件；包也已经在 node_modules 里（第一次 add 失败后 pnpm
 * 已经把包放进去，此时 approve-builds 才看得到 pending 项）。
 */
async function approveBuilds(specs, opts = {}) {
  const signal = opts && opts.signal
  if (signal && signal.aborted) return { ok: false, cancelled: true, error: '安装已取消' }
  const normalized = normalizeBuildSpecs(specs)
  if (!normalized.ok) return normalized
  const list = normalized.list
  if (list.length === 0) return { ok: false, error: '没有被 pnpm 拦截的构建脚本' }
  if (!envDetect) throw new Error('market: envDetect 未初始化')
  const env = await envDetect.detectEnv(false)
  if (!env || !env.plan) throw new Error('运行环境未就绪，无法批准构建脚本')
  if (!pnpmReady(env)) {
    const detail = env.pnpm ? (env.pnpm.detail || '未就绪') : '未检测到 pnpm'
    throw new Error('pnpm 未就绪：' + detail + '。请先在运行环境页安装/修复 pnpm。')
  }
  const { nodeCmd } = env.plan
  const nodeDir = nodeCmd.includes(path.sep) || nodeCmd.includes('/') ? path.dirname(nodeCmd) : ''
  const pnpmDir = env.pnpm && env.pnpm.path ? path.dirname(env.pnpm.path) : ''
  // approve-builds 按包名接收参数（传 name@version 会报 UNKNOWN_PACKAGES）；
  // 版本是否允许由调用方先用 isBuildAllowed 按精确 包@版本 校验，这里只负责执行。
  const names = [...new Set(list.map(packageNameOf))]
  const launch = pnpmLaunchCommand(env, ['approve-builds', ...names])
  let child
  try {
    child = spawn(launch.cmd, launch.args, {
      cwd: profileDir(),
      env: withToolchainPath(Object.assign({}, process.env, { DSH_HOME: HOME }), [nodeDir, pnpmDir]),
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (error) {
    return { ok: false, error: '启动 pnpm 失败：' + ((error && error.message) || String(error)) }
  }
  return new Promise((resolve) => {
    const chunks = []
    let bytes = 0
    const cap = (d) => {
      chunks.push(d)
      bytes += Buffer.byteLength(d)
      while (bytes > MAX_CLI_OUTPUT_BYTES && chunks.length > 0) {
        bytes -= Buffer.byteLength(chunks[0])
        chunks.shift()
      }
    }
    child.stdout.on('data', cap)
    child.stderr.on('data', cap)
    const timer = setTimeout(() => { killSpawnTree(child) }, CLI_TIMEOUT_MS)
    let cancelled = false
    const onAbort = () => { cancelled = true; killSpawnTree(child) }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })
    const cleanup = () => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    child.on('error', (error) => { cleanup(); resolve({ ok: false, cancelled, error: cancelled ? '安装已取消' : (error.message || String(error)) }) })
    child.on('exit', (code) => {
      cleanup()
      if (cancelled) return resolve({ ok: false, cancelled: true, error: '安装已取消' })
      const output = chunks.join('').trimEnd()
      if (code === 0) resolve({ ok: true, output })
      else resolve({ ok: false, error: 'pnpm approve-builds 退出码 ' + code + (output ? '：' + output : ''), output })
    })
  })
}

// ---------- 精确版本豁免（把门禁放行交给 dsh 自己做） ----------

/**
 * 为「一个精确的 包@版本 + 一个精确的 dsh 版本」授予门禁豁免。
 *
 * 为什么由 dsh 自己写：放行记录是 profile 目录下的 `compatibility.json`，那是 DSH 的授权账本 ——
 * `dsh plugin allow-version` 会自己校验参数形状、自己校验 `--dsh-version` 必须等于**运行中**的 dsh、
 * 自己加文件锁做原子写。DSHL 自己改那个文件就等于绕过了这套校验，所以这里只做"把这个动作交给它"。
 *
 * 参数一律先做形状收敛（fail-closed）：包名/版本不合法就不发命令 —— 版本号是要被原样拼进
 * `包@版本` 的，范围或 dist-tag 混进来会让"授权了哪一版"变得不可预测。
 * 授权只覆盖这一对精确版本：dsh 升级、或插件再发新版，都要重新授权（DSH 的模型如此，不是这里的选择）。
 * @returns {Promise<{ok:true, output:string}|{ok:false, error:string, output?:string}>}
 */
async function allowVersionExemption(packageName, version, dshVersion) {
  const pkg = String(packageName == null ? '' : packageName)
  const ver = String(version == null ? '' : version)
  const runtime = String(dshVersion == null ? '' : dshVersion)
  if (!NPM_PACKAGE_PATTERN.test(pkg)) return { ok: false, error: 'npm 包名格式不合法：' + pkg }
  if (!EXACT_VERSION_PATTERN.test(ver)) return { ok: false, error: '插件版本必须是精确版本：' + ver }
  if (!EXACT_VERSION_PATTERN.test(runtime)) return { ok: false, error: 'dsh 版本必须是精确版本：' + runtime }
  try {
    const r = await runCliOnce(['allow-version', pkg + '@' + ver, '--dsh-version', runtime, '--accept-risk'])
    return { ok: true, output: (r && r.output) || '' }
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e), output: (e && e.output) || '' }
  }
}

// ---------- 安装 / 卸载 ----------

/**
 * 安装（或更新）任意 npm 分发的 DSH 插件：
 * npm 身份校验 → dsh plugin add <包名>@<精确版本> → 二次校验 profile。
 * force=true 时即使已装也重新解析版本并覆盖安装（用于「更新到最新」）。
 */
async function installByName(name, opts = {}) {
  const pkg = String(name || '')
  if (!pkg) return { ok: false, error: '插件名不能为空' }
  const s = stateOf(pkg)
  if (s.busy) return { ok: false, error: '该插件已有操作正在进行' }
  s.busy = 'installing'
  s.error = ''
  let installSpec = ''
  try {
    // opts.targetVersion：官方同版本包（版本与 DSH 严格锁死）指定安装精确版本，不退化为 npm latest。
    const hasTargetVersion = opts.targetVersion !== undefined && opts.targetVersion !== null
    const targetVersion = hasTargetVersion ? String(opts.targetVersion).trim() : ''
    if (hasTargetVersion && !EXACT_VERSION_PATTERN.test(targetVersion)) {
      throw new Error('安装目标版本必须是精确版本号（收到 ' + (targetVersion || '空') + '）')
    }
    const before = pluginStateOf(readProfileManifest(), pkg)
    if (before.installed && before.bundle && !opts.force) {
      s.busy = ''
      return { ok: true, already: true, version: before.version }
    }
    const verifyOpts = { reuseRecentMs: opts.force ? 0 : RECENT_VERIFY_TTL_MS, signal: opts.signal }
    const verified = hasTargetVersion ? await verifyNpmPackage(pkg, targetVersion, verifyOpts) : await verifyNpmPackage(pkg, undefined, verifyOpts)
    installSpec = pkg + '@' + verified.version
    log('installing ' + pkg + '@' + verified.version + '（npm 官方源校验通过）…')
    // -w：profile 目录本身是一个 pnpm workspace 根（pnpm-workspace.yaml），
    // 新版本 pnpm 拒绝在 workspace 根加依赖，除非显式 -w/--workspace-root。
    // 24h 观察期由 runCli 统一处理：先按策略默认跑，被整体拒绝时才一次性放行重试。
    const cliOpts = { signal: opts.signal, onOutput: opts.onOutput }
    const cli = await runCliWithRegistry(['add', installSpec, '-w'], cliOpts)
    ensureProfileBundle(profileDir(), pkg)
    const after = pluginStateOf(readProfileManifest(), pkg)
    if (!after.installed || !after.bundle) {
      throw new Error('安装后 profile 未正确记录该插件（dependencies/bundles 缺一）')
    }
    noteLastChange(pkg, '已安装 ' + pkg + '@' + after.version)
    log('installed ' + pkg + '@' + after.version)
    s.busy = ''
    return { ok: true, version: after.version, releaseAge: (cli && cli.releaseAge) || null }
  } catch (e) {
    if (e && e.cancelled) {
      s.busy = ''
      return { ok: false, cancelled: true, error: '安装已取消' }
    }
    let error = e
    let env = classifyEnvFailure((e && e.output) || (e && e.message) || String(e))
    // 受管插件可以带 buildAllowlist：第一次 add 被 pnpm 的构建脚本门禁拦住时，
    // 只自动批准白名单里、且确实被 pnpm 点名的那些 包@版本，然后重试一次。
    // 不在白名单里的构建脚本一律不自动放行——构建脚本以用户权限执行，不能扩大授权范围。
    if (env.kind === 'build-approval' && installSpec && Array.isArray(opts.buildAllowlist)) {
      const builds = Array.isArray(env.builds) ? env.builds : []
      if (builds.length > 0 && builds.every((spec) => isBuildAllowed(spec, opts.buildAllowlist))) {
        let approval
        try { approval = await approveBuilds(builds, { signal: opts.signal }) }
        catch (approvalError) { approval = { ok: false, error: (approvalError && approvalError.message) || String(approvalError) } }
        if (approval && approval.cancelled) { clearBusy(); return { ok: false, cancelled: true, error: '安装已取消' } }
        if (approval.ok) {
          const retryTimeoutMs = Number(opts.retryTimeoutMs) > 0 ? opts.retryTimeoutMs : POST_APPROVAL_RETRY_TIMEOUT_MS
          try {
            const retry = await runCliWithRegistry(['add', installSpec, '-w'], { timeoutMs: retryTimeoutMs, signal: opts.signal, onOutput: opts.onOutput })
            ensureProfileBundle(profileDir(), pkg)
            const afterRetry = pluginStateOf(readProfileManifest(), pkg)
            if (!afterRetry.installed || !afterRetry.bundle) {
              throw new Error('安装后 profile 未正确记录该插件（dependencies/bundles 缺一）')
            }
            noteLastChange(pkg, '已安装 ' + pkg + '@' + afterRetry.version)
            log('installed ' + pkg + '@' + afterRetry.version + '（已允许构建脚本：' + builds.join('、') + '）')
            s.busy = ''
            return { ok: true, version: afterRetry.version, releaseAge: (retry && retry.releaseAge) || null, approvedBuilds: builds }
          } catch (retryError) {
            // 真机首启实测：批准之后 pnpm 打完 "Done" 就再也不退出，dsh 的命令行一直挂着。
            // 到点被我们掐掉时，依赖树其实已经就位 —— 直接按 pnpm 的结果把 bundle 补记上，
            // 别让用户为了一个「进程没退」再等一整轮、最后还停在半装状态。
            let recovered = false
            if (retryError && retryError.timedOut) {
              try {
                const stuck = pluginStateOf(readProfileManifest(), pkg)
                if (stuck.installed) {
                  ensureProfileBundle(profileDir(), pkg)
                  const afterStuck = pluginStateOf(readProfileManifest(), pkg)
                  if (afterStuck.installed && afterStuck.bundle) {
                    noteLastChange(pkg, '已安装 ' + pkg + '@' + afterStuck.version)
                    log('installed ' + pkg + '@' + afterStuck.version + '（已允许构建脚本：' + builds.join('、')
                      + '；dsh 命令行没有退出，已按 pnpm 的结果补记 bundle）')
                    s.busy = ''
                    recovered = true
                    return { ok: true, version: afterStuck.version, releaseAge: null, approvedBuilds: builds, recoveredAfterTimeout: true }
                  }
                }
              } catch { /* 补记失败就落回失败路径：让用户看到真实原因，不编造成功 */ }
            }
            if (!recovered) {
              error = retryError
              env = classifyEnvFailure((retryError && retryError.output) || (retryError && retryError.message) || String(retryError))
            }
          }
        } else {
          s.error = ((e && e.message) || String(e)) + '；自动允许构建脚本失败：' + (approval.error || '未知原因')
        }
      }
    }
    if (!s.error) s.error = (error && error.message) || String(error)
    s.busy = ''
    // 失败也要回读 profile：DSH 存在"依赖已写入、bundle 被门禁拒绝（exit 1）"的路径，
    // 不回读的话卡片只会说「操作失败」，用户看不出这是半装状态、下一步该干什么。
    let partial = false
    try {
      const after = pluginStateOf(readProfileManifest(), pkg)
      partial = after.installed && !after.bundle
      if (partial) s.error += '（依赖已写入 profile 但 bundle 未激活：请卸载后重试，或检查该插件的 bundle 声明）'
    } catch { /* 回读失败不改变原错误 */ }
    log('install failed: ' + pkg + '：' + s.error)
    return { ok: false, error: s.error, env: env.kind ? env : null, partial, builds: (env.builds || []) }
  }
}

/**
 * 单命令批量安装多个 npm 分发的 DSH 插件（首装预装批次快路径）：
 *   - 一次性向 `dsh plugin --profile web add pkg1@v1 pkg2@v2 ... -w` 递交所有精确版本，
 *     pnpm 只启动、解析、校验锁文件一次，并自动复用共享传递依赖、把 24h 观察期重试压成最多 1 次；
 *   - 若批内遇到单包异常，调用方可优雅回退到逐个 installByName 隔离失败项。
 * @param {Array<{name:string, targetVersion?:string, buildAllowlist?:string[]}>} items
 * @param {{signal?:AbortSignal, onOutput?:(text:string)=>void, force?:boolean, retryTimeoutMs?:number}} [opts]
 */
async function installBatch(items, opts = {}) {
  const list = Array.isArray(items) ? items.filter((x) => x && x.name) : []
  if (!list.length) return { ok: true, versions: {}, installed: [] }
  const busyOne = list.find((x) => stateOf(x.name).busy)
  if (busyOne) return { ok: false, error: '插件 ' + busyOne.name + ' 已有操作正在进行' }
  const manifestBefore = readProfileManifest()
  const todo = opts.force ? list : list.filter((x) => {
    const cur = pluginStateOf(manifestBefore, x.name)
    return !(cur.installed && cur.bundle)
  })
  if (!todo.length) {
    const versions = {}
    for (const x of list) versions[x.name] = pluginStateOf(manifestBefore, x.name).version
    return { ok: true, already: true, versions, installed: [] }
  }
  for (const x of todo) {
    const s = stateOf(x.name)
    s.busy = 'installing'
    s.error = ''
  }
  const clearBusy = () => { for (const x of todo) stateOf(x.name).busy = '' }
  const allowlist = [...new Set(todo.flatMap((x) => Array.isArray(x.buildAllowlist) ? x.buildAllowlist : []))]
  let specs = []
  try {
    // 有界并发（最多 4 路）校验并优先复用刚刚通过 verifyNpmPackage 校验过的精确版本：
    // 任一包失败立即通过子 AbortController 中止其他在途请求，避免白等超时。
    const verifiedList = new Array(todo.length)
    const batchAbort = new AbortController()
    const onOuterAbort = () => batchAbort.abort()
    if (opts.signal) {
      if (opts.signal.aborted) batchAbort.abort()
      else opts.signal.addEventListener('abort', onOuterAbort, { once: true })
    }
    const verifyOpts = { reuseRecentMs: opts.force ? 0 : RECENT_VERIFY_TTL_MS, signal: batchAbort.signal }
    let cursor = 0
    let firstError = null
    const worker = async () => {
      while (!firstError) {
        const idx = cursor++
        if (idx >= todo.length) return
        if (opts.signal && opts.signal.aborted) {
          const err = new Error('安装已取消')
          err.cancelled = true
          firstError = err
          batchAbort.abort()
          return
        }
        const x = todo[idx]
        const hasVer = x.targetVersion !== undefined && x.targetVersion !== null && String(x.targetVersion).trim() !== ''
        try {
          const v = hasVer
            ? await verifyNpmPackage(x.name, String(x.targetVersion).trim(), verifyOpts)
            : await verifyNpmPackage(x.name, undefined, verifyOpts)
          verifiedList[idx] = { name: x.name, version: v.version, spec: x.name + '@' + v.version }
        } catch (err) {
          if (!firstError) {
            firstError = err
            batchAbort.abort()
          }
          return
        }
      }
    }
    const limit = Math.min(4, todo.length)
    const workers = []
    for (let i = 0; i < limit; i++) workers.push(worker())
    try {
      await Promise.all(workers)
    } finally {
      if (opts.signal) opts.signal.removeEventListener('abort', onOuterAbort)
    }
    if (firstError) throw firstError
    specs = verifiedList.map((x) => x.spec)
    log('batch installing ' + specs.join(', ') + '（单次 pnpm 批量安装）…')
    const cliOpts = { signal: opts.signal, onOutput: opts.onOutput }
    const cli = await runCliWithRegistry(['add', ...specs, '-w'], cliOpts)
    const versions = {}
    const installedNames = []
    for (const x of verifiedList) {
      ensureProfileBundle(profileDir(), x.name)
      const after = pluginStateOf(readProfileManifest(), x.name)
      if (!after.installed || !after.bundle) {
        throw new Error('批量安装后 profile 未正确记录 ' + x.name + '（dependencies/bundles 缺一）')
      }
      versions[x.name] = after.version
      installedNames.push(x.name)
      noteLastChange(x.name, '已安装 ' + x.name + '@' + after.version)
    }
    log('batch installed ' + installedNames.map((n) => n + '@' + versions[n]).join(', '))
    clearBusy()
    return { ok: true, versions, installed: installedNames, releaseAge: (cli && cli.releaseAge) || null }
  } catch (e) {
    if (e && e.cancelled) {
      clearBusy()
      return { ok: false, cancelled: true, error: '安装已取消' }
    }
    let error = e
    let env = classifyEnvFailure((e && e.output) || (e && e.message) || String(e))
    if (env.kind === 'build-approval' && specs.length && allowlist.length) {
      const builds = Array.isArray(env.builds) ? env.builds : []
      if (builds.length > 0 && builds.every((spec) => isBuildAllowed(spec, allowlist))) {
        let approval
        try { approval = await approveBuilds(builds, { signal: opts.signal }) }
        catch (approvalError) { approval = { ok: false, error: (approvalError && approvalError.message) || String(approvalError) } }
        if (approval && approval.cancelled) { clearBusy(); return { ok: false, cancelled: true, error: '安装已取消' } }
        if (approval.ok) {
          const retryTimeoutMs = Number(opts.retryTimeoutMs) > 0 ? opts.retryTimeoutMs : POST_APPROVAL_RETRY_TIMEOUT_MS
          try {
            const retry = await runCliWithRegistry(['add', ...specs, '-w'], { timeoutMs: retryTimeoutMs, signal: opts.signal, onOutput: opts.onOutput })
            const versions = {}
            const installedNames = []
            for (const x of todo) {
              ensureProfileBundle(profileDir(), x.name)
              const after = pluginStateOf(readProfileManifest(), x.name)
              if (!after.installed || !after.bundle) throw new Error('批量安装后 profile 未正确记录 ' + x.name)
              versions[x.name] = after.version
              installedNames.push(x.name)
              noteLastChange(x.name, '已安装 ' + x.name + '@' + after.version)
            }
            log('batch installed ' + installedNames.join(', ') + '（已允许构建脚本：' + builds.join('、') + '）')
            clearBusy()
            return { ok: true, versions, installed: installedNames, releaseAge: (retry && retry.releaseAge) || null, approvedBuilds: builds }
          } catch (retryError) {
            if (retryError && retryError.cancelled) { clearBusy(); return { ok: false, cancelled: true, error: '安装已取消' } }
            if (retryError && retryError.timedOut) {
              try {
                const versions = {}
                const installedNames = []
                let allGood = true
                for (const x of todo) {
                  const stuck = pluginStateOf(readProfileManifest(), x.name)
                  if (!stuck.installed) { allGood = false; break }
                  ensureProfileBundle(profileDir(), x.name)
                  const afterStuck = pluginStateOf(readProfileManifest(), x.name)
                  if (!afterStuck.installed || !afterStuck.bundle) { allGood = false; break }
                  versions[x.name] = afterStuck.version
                  installedNames.push(x.name)
                  noteLastChange(x.name, '已安装 ' + x.name + '@' + afterStuck.version)
                }
                if (allGood) {
                  clearBusy()
                  return { ok: true, versions, installed: installedNames, releaseAge: null, approvedBuilds: builds, recoveredAfterTimeout: true }
                }
              } catch { /* 落回失败路径 */ }
            }
            error = retryError
            env = classifyEnvFailure((retryError && retryError.output) || (retryError && retryError.message) || String(retryError))
          }
        } else if (approval && approval.error) {
          error = new Error(((error && error.message) || String(error)) + '（自动允许构建脚本失败：' + approval.error + '）')
        }
      }
    }
    const msg = (error && error.message) || String(error)
    clearBusy()
    log('batch install failed：' + msg)
    return { ok: false, error: msg, env: env.kind ? env : null, builds: (env.builds || []) }
  }
}

/** 卸载任意 npm 分发的 DSH 插件：dsh plugin remove → 校验 profile 已移除。 */
async function uninstallByName(name) {
  const pkg = String(name || '')
  if (!pkg) return { ok: false, error: '插件名不能为空' }
  const s = stateOf(pkg)
  if (s.busy) return { ok: false, error: '该插件已有操作正在进行' }
  s.busy = 'uninstalling'
  s.error = ''
  try {
    const before = pluginStateOf(readProfileManifest(), pkg)
    if (!before.installed && !before.bundle) {
      s.busy = ''
      return { ok: true, already: true }
    }
    await runCli(['remove', pkg, '-w'])
    const after = pluginStateOf(readProfileManifest(), pkg)
    if (after.installed || after.bundle) {
      throw new Error('卸载后 profile 仍记录该插件')
    }
    noteLastChange(pkg, '已卸载 ' + pkg)
    log('uninstalled ' + pkg)
    s.busy = ''
    return { ok: true }
  } catch (e) {
    s.error = (e && e.message) || String(e)
    s.busy = ''
    log('uninstall failed: ' + pkg + '：' + s.error)
    const env = classifyEnvFailure((e && e.output) || s.error)
    return { ok: false, error: s.error, env: env.kind ? env : null }
  }
}

/**
 * 安装/卸载 dshmarket（默认插件）——保留旧签名给既有调用点。
 * opts.force=true：即使已安装也重新解析版本并覆盖安装（卡片上的「重新安装」）。
 */
function install(opts) { return installByName(PLUGIN_NAME, opts) }
function uninstall() { return uninstallByName(PLUGIN_NAME) }

module.exports = {
  initMarket,
  getState,
  installed,
  install,
  uninstall,
  // 任意 npm 插件（控制台「插件」页的推荐插件用）
  installByName,
  installBatch,
  uninstallByName,
  allowVersionExemption,
  // 动作回执的生命周期（生效即清 / 超时兜底，策略在 main.js）
  noteLastChange,
  clearLastChanges,
  expireLastChanges,
  stateOf, // 测试用：进程内瞬时状态（含 lastChange/lastChangeAt）
  installedPackageVersion,
  verifyNpmPackage,
  clearRecentVerified,
  RECENT_VERIFY_TTL_MS,
  // 纯函数（测试用）
  pluginStateOf,
  verifyNpmManifestShape,
  parseIgnoredBuilds,
  isBuildAllowed,
  approveBuilds,
  parseVersionGate,
  versionGateFailure,
  pnpmReady,
  withReleaseAgeOverride,
  releaseAgeViolation,
  parseReleaseAgeEntries,
  releaseAgeRecoversAt,
  classifyEnvFailure,
  resolveInstallRegistries,
  withRegistryArg,
  shouldFallbackRegistry,
  RELEASE_AGE_OVERRIDE,
  PLUGIN_NAME,
  PROFILE_NAME,
  NPM_REGISTRY_ORIGIN,
  NPMMIRROR_REGISTRY_ORIGIN,
}
