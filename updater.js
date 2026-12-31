// updater.js — electron-updater 接入：GitHub Releases 自动更新（NSIS 安装版专用）
// 行为：启动后延迟自动检查（已打包时）→ 发现新版后台下载 → 下载完成弹通知；
//       设置页可手动"检查更新"与"重启并安装"；正常退出时如已有下载好的更新则自动安装。
//
// 渠道（设置页可切，默认 latest）：
//   latest —— 稳定版：allowPrerelease=false，GitHub provider 只认 /releases/latest（不含预发布）。
//   alpha  —— 预发布版：allowPrerelease=true + channel=alpha，provider 顺着 releases 从新到旧找第一个
//             语义化 tag，优先取 alpha.yml；该 release 没有 alpha.yml 时**回落到 latest.yml**，
//             所以 alpha 渠道的用户既拿得到 alpha 包，也不会漏掉正式版。
//   发布侧配套：`npm run release` 按版本号里的预发布段决定发到哪个渠道（x.y.z-alpha.N → alpha.yml，
//   x.y.z → latest.yml），见 tools/release.mjs。
//   切回 latest 不会降级：见 applyChannel 里对 electron-updater `allowDowngrade` 副作用的处理。
'use strict'

const { app } = require('electron')
const { autoUpdater } = require('electron-updater')
const semver = require('semver')
const fs = require('fs')
const path = require('path')

let log = () => {}
let onNotify = null // (title, message) => void
let onFlash = null // () => void（托盘闪烁提醒）
let sendToPanel = null // (json) => void
let beforeInstall = null // () => Promise<void>（安装前收尾，如停掉自管的 DSH 服务）
let onEvent = null // (event, detail) => void（生命周期事件，可选）
let readChannel = () => 'latest' // () => 'latest' | 'alpha'（值来自配置，主进程说了算）
let selfUpdatePath = '' // 自更新回执文件（userData 下）；空则跳过回执

// 更新渠道只认这两个值；未知/缺失一律回落到 latest（fail-closed：绝不因为配置写坏就去拉预发布包）。
const CHANNELS = ['latest', 'alpha']
function normalizeChannel(value) {
  return value === 'alpha' ? 'alpha' : 'latest'
}

// ---------- 更新源链：GitHub → 国内源 ----------
//
// electron-updater 默认只读 app-update.yml 里的 GitHub provider。国内网络下
// github.com 与 release-assets.githubusercontent.com 经常不可达，自动更新就只剩
// 「手动下载」一条死路（而下载页也在 GitHub）。运行时可以用 setFeedURL 换源：
//   - github   —— 官方 provider（现状，也是更新的事实来源）；
//   - domestic —— generic provider，指向一个提供 latest.yml / alpha.yml 的静态目录。
//
// 零成本方案：不托管任何文件，把 GitHub 的 releases/latest/download/ 别名挂到公共加速代理后面。
// 该别名只指向**正式版**（GitHub 的 latest 语义），所以 alpha 渠道没有公共加速源；
// 自建镜像（launcherUpdateMirror）可以同时放 latest.yml / alpha.yml，覆盖两个渠道。
//
// 安全边界：加速代理搬运的是 GitHub 上的公开文件，latest.yml 里的 sha512 只能校验
// 「下载完整、与清单一致」，防不了代理同时替换清单和安装包（安装包未做代码签名）。
// 因此默认只在 GitHub 失败后回退 —— 能直连 GitHub 的机器永远不经过第三方；设置页可固定为 GitHub。
const GITHUB_REPO = 'IMHaoyan/deepseek-harness-launcher'
const GITHUB_LATEST_DOWNLOAD = `https://github.com/${GITHUB_REPO}/releases/latest/download/`
// 只列实测可代理 Releases 资产、支持 Range 的域名；换代理只改这里。
const PUBLIC_PROXIES = [
  { host: 'ghfast.top', base: 'https://ghfast.top/' },
  { host: 'gh-proxy.com', base: 'https://gh-proxy.com/' },
  { host: 'ghproxy.net', base: 'https://ghproxy.net/' },
]
const UPDATE_SOURCES = ['auto', 'github', 'domestic']

function normalizeUpdateSource(value) {
  return value === 'github' || value === 'domestic' ? value : 'auto'
}

/** 归一化自建镜像 base：只认 http(s)，末尾补 /；非法值返回 ''（不拿坏地址去请求）。 */
function normalizeMirror(value) {
  const raw = String(value == null ? '' : value).trim()
  if (!raw) return ''
  let u
  try { u = new URL(raw) } catch { return '' }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return ''
  if (!u.pathname.endsWith('/')) u.pathname += '/'
  u.hash = ''
  return u.toString()
}

/**
 * 纯函数：按「用户选择 + 渠道 + 自建镜像 + 上次成功源」生成有序源列表。
 * auto：GitHub 优先（官方源是事实来源），失败后依次回退；上次成功的源提到最前，
 *       让国内用户只在第一次检查时付一次 GitHub 的超时。github/domestic 是显式选择，不回退。
 * @returns {Array<{id:string,label:string,feed:object}>}
 */
function buildUpdateSources(opts = {}) {
  const configSource = normalizeUpdateSource(opts.source)
  const channel = normalizeChannel(opts.channel)
  const mirror = normalizeMirror(opts.mirror)
  const lastOk = typeof opts.lastOk === 'string' ? opts.lastOk : ''
  const github = { id: 'github', label: 'GitHub', feed: { provider: 'github', owner: 'IMHaoyan', repo: 'deepseek-harness-launcher' } }
  const domestic = []
  if (mirror) {
    domestic.push({ id: 'mirror', label: '自建镜像', feed: { provider: 'generic', url: mirror, useMultipleRangeRequest: false } })
  } else if (channel === 'latest') {
    for (const proxy of PUBLIC_PROXIES) {
      domestic.push({
        id: 'proxy:' + proxy.host,
        label: '国内加速 ' + proxy.host,
        feed: { provider: 'generic', url: proxy.base + GITHUB_LATEST_DOWNLOAD, useMultipleRangeRequest: false },
      })
    }
  }
  if (configSource === 'github') return [github]
  if (configSource === 'domestic') return domestic
  const ordered = [github, ...domestic]
  if (lastOk) {
    const i = ordered.findIndex((s) => s.id === lastOk)
    if (i > 0) ordered.unshift(ordered.splice(i, 1)[0])
  }
  return ordered
}

const state = {
  status: 'idle', // idle | dev | checking | up-to-date | downloading | downloaded | error
  current: '0.0.0',
  latest: '',
  percent: 0,
  error: '',
  // 失败的分类与行动指引（describeUpdateError 产出）：界面据此说清"是网络不可达还是
  // GitHub 访问受限/校验失败"，并给出「手动下载」这条自动更新之外的出路。
  errorKind: '', // network | blocked | not-found | checksum | install | unknown
  errorHint: '',
  channel: 'latest',
  // 当前实际使用的更新源 id（github / mirror / proxy:<host>）：只用于日志与排障，界面不直接展示
  activeSource: '',
  // 上一次"点更新→退出安装"的结果：{ target, applied, from }。用户报"点更新就闪退"时，
  // 这条就是唯一能事后说清"到底装上了没有"的证据（见 recordSelfUpdate/readSelfUpdateOutcome）。
  lastSelfUpdate: null,
}

let initDone = false
let autoChecked = false
let installOperation = null
let installHandedOff = false
let quitAfterAttempt = false
function isInstalling() { return installOperation !== null || installHandedOff }

function snapshot() {
  return JSON.stringify(Object.assign({}, state))
}

function push() {
  try { if (sendToPanel) sendToPanel(snapshot()) } catch { /* noop */ }
}

function setStatus(status, extra = {}) {
  Object.assign(state, { status }, extra)
  push()
}

function isPackaged() {
  try { return app.isPackaged } catch { return false }
}

// ---------- 自更新回执（"点更新 → 退出安装"到底成了没有） ----------
//
// 为什么要有它：`quitAndInstall` 会**先退出启动器**再静默跑安装包。安装包要是没跑起来
// （被杀软拦下 / 下载物损坏 / 安装失败），用户看到的就是"点一下就闪退、再也不回来"，
// 而日志里只有一行 `updater: quit and install now`，之后什么都没有 —— 事后无从判断。
// 所以退出前落一份回执，下次启动比对版本号：对不上就是没装上，界面/通知直接说出来。

/** 纯函数：回执 ⇄ 当前版本 → 结论。target 缺失或版本已对上分别返回 null / applied。 */
function selfUpdateOutcome(receipt, currentVersion) {
  if (!receipt || typeof receipt !== 'object') return null
  const target = typeof receipt.target === 'string' ? receipt.target : ''
  if (!target) return null
  return {
    target,
    applied: String(currentVersion || '') === target,
    from: typeof receipt.current === 'string' ? receipt.current : '',
  }
}

function recordSelfUpdate(target) {
  if (!selfUpdatePath || !target) return
  try {
    fs.writeFileSync(selfUpdatePath, JSON.stringify({ target, current: app.getVersion(), at: new Date().toISOString() }, null, 2))
  } catch (err) {
    log('updater: 写自更新回执失败（不影响安装）：' + ((err && err.message) || String(err)))
  }
}

function readSelfUpdateOutcome() {
  if (!selfUpdatePath) return null
  let receipt = null
  try { receipt = JSON.parse(fs.readFileSync(selfUpdatePath, 'utf8')) } catch { return null }
  try { fs.unlinkSync(selfUpdatePath) } catch { /* noop */ }
  return selfUpdateOutcome(receipt, app.getVersion())
}

/** 把配置里的渠道落到 electron-updater 上（channel + allowPrerelease 必须成对设置）。 */
function applyChannel() {
  const channel = normalizeChannel(readChannel())
  state.channel = channel
  autoUpdater.channel = channel
  autoUpdater.allowPrerelease = channel === 'alpha'
  // ⚠️ electron-updater 的 channel setter 会把 allowDowngrade 一并置 true，且**永不还原**
  // （AppUpdater.js：「`allowDowngrade` will be automatically set to `true`. If this behavior is
  // not suitable for you, simple set `allowDowngrade` explicitly after.」）。不显式关掉的话：
  // 装了 v1.4.8-alpha.4 的机器切回 latest 后，latest.yml 给的 v1.4.7 更旧，
  // 判定式 `return this.allowDowngrade && isLatestVersionOlder` 会返回 true ——
  // 界面上真的出现「可更新到 v1.4.7」，而且会下载、会在退出时自动安装（= 静默降级）。
  // 2026-09-21 实测于另一台机器（渠道 latest、已装 v1.4.8-alpha.4）。
  autoUpdater.allowDowngrade = false
  return channel
}

// ---------- 源链运行时（仅存在于本次进程；每次重新检查按配置重建） ----------
let sources = []
let sourceIndex = 0
let attemptedSources = new Set()
let fallbackTimer = null
let checkInFlight = false
let activeCancelToken = null
let readSourcePref = () => 'auto'
let readMirror = () => ''
let readLastSource = () => ''
let recordLastSource = () => {}

function currentSource() {
  return sources[sourceIndex] || null
}

/** 当前是否已经试过非 GitHub 的源（失败文案据此承认"国内加速也试过"）。 */
function domesticAttempted() {
  for (const id of attemptedSources) if (id !== 'github') return true
  const cur = currentSource()
  return !!cur && cur.id !== 'github'
}

/**
 * 把当前源落到 electron-updater。reset=true 时按最新配置重建源链并回到第一个。
 * setFeedURL 在旧版 electron / 测试桩里可能不可用：吞掉并留日志，不让更新器初始化失败。
 */
function applySource(reset) {
  if (reset) {
    if (fallbackTimer) { clearTimeout(fallbackTimer); fallbackTimer = null }
    sources = buildUpdateSources({ source: readSourcePref(), channel: state.channel, mirror: readMirror(), lastOk: readLastSource() })
    sourceIndex = 0
    attemptedSources = new Set()
  }
  const source = currentSource()
  if (!source) { state.activeSource = ''; return null }
  state.activeSource = source.id
  try {
    autoUpdater.setFeedURL(source.feed)
    log('updater: source=' + source.id)
  } catch (err) {
    log('updater: 设置更新源失败（' + source.id + '）：' + ((err && err.message) || String(err)))
  }
  return source
}

/** 当前源失败后前进到下一个未尝试的源；没有下一个返回 null。 */
function advanceSource(reason) {
  const failed = currentSource()
  if (failed) attemptedSources.add(failed.id)
  while (sourceIndex + 1 < sources.length) {
    sourceIndex += 1
    const next = sources[sourceIndex]
    if (attemptedSources.has(next.id)) continue
    state.activeSource = next.id
    try {
      autoUpdater.setFeedURL(next.feed)
    } catch (err) {
      log('updater: 设置更新源失败（' + next.id + '）：' + ((err && err.message) || String(err)))
    }
    log(`updater: 更新源 ${failed ? failed.id : '-'} 失败（${reason || 'unknown'}），回退到 ${next.id}`)
    return next
  }
  return null
}

/**
 * 检查/下载失败后切到下一个源重试。返回 true 表示已安排重试（状态由重试接管）。
 * 用 setTimeout 而不是同步重试：electron-updater 的 downloadPromise 要在本次失败的
 * finally 里清掉，立刻 check 会拿到同一个旧 promise。
 */
function fallbackToNextSource(reason) {
  if (installHandedOff || state.status === 'downloaded') return false
  if (fallbackTimer) return true // 同一次失败可能连发多条 error：只回退一次
  const next = advanceSource(reason)
  if (!next) return false
  fallbackTimer = setTimeout(() => {
    fallbackTimer = null
    if (installHandedOff || state.status === 'downloaded') return
    setStatus('checking', { error: '', errorKind: '', errorHint: '' })
    void runCheck()
  }, 100)
  return true
}

/** 源真的返回了更新信息（更新可用或已是最新）才记账：下次自动检查优先用它。 */
function noteSourceSucceeded() {
  const source = currentSource()
  if (!source) return
  if (readLastSource() !== source.id) recordLastSource(source.id)
}

/**
 * 目标版本是否**严格高于**当前版本。
 * 取不到合法版本号时 fail-open（放行）：宁可多给一次更新，也不要拦住真实的升级。
 * @param {string} target 更新源给的版本号
 * @param {string} current 当前安装的版本号
 */
function isNewerVersion(target, current) {
  try {
    if (!semver.valid(target) || !semver.valid(current)) return true
    return semver.gt(target, current, { includePrerelease: true })
  } catch { return true }
}

// 「检查/下载/安装失败」共用的行动指引：自动更新这条路此时走不通，但用户还有手动下载这条出路。
// 不写"请检查网络"这种没信息量的话：打不开发布页就说明当前网络到不了 GitHub，要把这一点说透。
const FAILURE_GUIDE = '可点「手动下载」打开发布页获取安装包；打不开说明当前网络访问不了 GitHub，'
  + '可让能访问的同事下载后传给你，运行安装包覆盖升级（设置不会丢）。'

/**
 * 把 electron-updater / Electron 的原始报错归类成「用户能看懂 + 能行动」的失败说明。
 * 纯函数（无 IO，测试可直接求值）：同一句英文报错在不同网络环境下含义完全不同 ——
 * "连不上"（没 VPN/代理）、"被拒"（代理拦截/限流）、"没有发布信息"（渠道未发）、
 * "校验失败"（下载损坏）处理的姿势不一样，界面不能只丢一句 Error 原文。
 * @param {string|Error} err 原始错误
 * @returns {{kind:string, text:string, hint:string}} kind 供界面选短标签，text 给 tooltip/日志
 */
function describeUpdateError(err) {
  const raw = String((err && err.message) || err || '').trim()
  const probe = raw.toLowerCase()
  const desc = (kind, text) => ({ kind, text, hint: FAILURE_GUIDE })
  if (!raw) return desc('unknown', '检查更新失败（没有拿到具体原因）')
  if (/(econnreset|econnrefused|econnaborted|enotfound|eai_again|etimedout|timed out|timeout|socket hang up|enetunreach|enetdown|err_internet|err_name_not_resolved|err_connection|err_timed_out|err_proxy|getaddrinfo|dns lookup)/.test(probe)) {
    return desc('network', '网络不可达：连不上更新服务器（可能需要代理或 VPN 才能访问 GitHub）')
  }
  if (/(\b403\b|\b429\b|rate.?limit|forbidden|unauthorized|\b401\b|proxy|authentication)/.test(probe)) {
    return desc('blocked', '更新服务器拒绝访问（GitHub 访问受限、代理拦截或触发限流）')
  }
  if (/(err_updater_invalid_update_info|cannot parse update info)/.test(probe)) {
    return desc('not-found', '更新信息无效：发布源返回的内容不是更新文件（可能被代理或登录页拦截）')
  }
  if (/(\b404\b|err_updater_channel_file_not_found|cannot find channel|channel file.*not found)/.test(probe)) {
    return desc('not-found', '发布源上没有当前渠道的更新信息（可能尚未发布该渠道）')
  }
  if (/(sha512|checksum|blockmap|integrity|signature|err_updater_old_file|size mismatch|corrupt)/.test(probe)) {
    return desc('checksum', '更新包校验失败（下载不完整或被篡改），已丢弃下载内容')
  }
  if (/(cannot install|quitandinstall|spawn|installer|nsis|eperm|eacces|err_updater_install)/.test(probe)) {
    return desc('install', '安装程序启动失败（可能被杀毒软件拦截或安装包损坏）')
  }
  return desc('unknown', '检查更新失败：' + raw)
}

/**
 * 所有源都失败后的最终说明（纯函数）。
 * 与单源失败的区别：要让用户知道「国内加速也试过了」，而不是以为只有 GitHub 一条路；
 * alpha 渠道另有边界 —— 公共加速只覆盖正式版，反复重试也不会成功。
 * @param {{kind:string,text:string,hint:string}} desc describeUpdateError 的结果
 * @param {string} channel latest / alpha
 * @param {boolean} domesticTried 本次是否已经试过国内源
 * @param {boolean} [githubTried] 本次是否试过 GitHub（显式 domestic 时不会试，文案不能替用户说"GitHub 也连不上"）
 */
function finalFailure(desc, channel, domesticTried, githubTried) {
  if (channel === 'alpha') {
    if (desc.kind === 'network' || desc.kind === 'blocked') {
      return {
        kind: desc.kind,
        text: desc.text,
        hint: 'alpha 渠道没有国内加速源（公共加速只覆盖正式版）：可切回 latest，或换到能访问 GitHub 的网络后重试。',
      }
    }
    return desc
  }
  if (!domesticTried) return desc
  if (desc.kind === 'network' || desc.kind === 'blocked') {
    const triedGithub = githubTried !== false
    return {
      kind: desc.kind,
      text: triedGithub ? '网络不可达：GitHub 与国内加速源都连不上' : '网络不可达：国内加速源都连不上',
      hint: triedGithub
        ? '可稍后重试；或让能访问 GitHub 的同事下载安装包后传给你（覆盖安装不会丢配置）。'
        : '可稍后重试；或在设置页把「启动器更新源」改为自动/GitHub（需要能访问 GitHub），也可让能访问的同事下载安装包后传给你。',
    }
  }
  if (desc.kind === 'not-found') {
    return {
      kind: desc.kind,
      text: desc.text + '（国内加速源也没有该渠道的更新信息）',
      hint: '可稍后重试；若长期如此，多半是发布产物尚未同步到加速源。',
    }
  }
  return desc
}

function initUpdater(opts = {}) {
  if (initDone) return
  initDone = true
  log = opts.log || log
  onNotify = opts.onNotify || null
  onFlash = opts.onFlash || null
  sendToPanel = opts.sendToPanel || null
  beforeInstall = opts.beforeInstall || null
  onEvent = opts.onEvent || null
  readChannel = typeof opts.getChannel === 'function' ? opts.getChannel : readChannel
  // 更新源由主进程注入：auto/github/domestic + 可选的自建镜像 base + 上次成功的源
  readSourcePref = typeof opts.getSource === 'function' ? opts.getSource : readSourcePref
  readMirror = typeof opts.getMirror === 'function' ? opts.getMirror : readMirror
  readLastSource = typeof opts.getLastSource === 'function' ? opts.getLastSource : readLastSource
  recordLastSource = typeof opts.recordSource === 'function' ? opts.recordSource : recordLastSource
  state.current = opts.currentVersion || app.getVersion()
  selfUpdatePath = opts.selfUpdatePath || ''
  if (!selfUpdatePath) {
    try { selfUpdatePath = path.join(app.getPath('userData'), 'pending-self-update.json') } catch { selfUpdatePath = '' }
  }

  // electron-updater 的内部失败（Cannot install / spawn 安装包失败 / blockmap 不符）默认只写
  // 它自己的 logger = console —— 打包后完全看不见。挂到启动器日志上，这类"闪退"才有据可查。
  autoUpdater.logger = {
    info: (m) => log('[updater] ' + m),
    warn: (m) => log('[updater][warn] ' + m),
    error: (m) => log('[updater][error] ' + m),
    debug: () => {}, // 逐块下载进度太吵：丢弃
  }

  // 上次"为装更新而退出"的回执：对不上就是没装上 —— 说出来，而不是让用户对着闪退发呆。
  const outcome = readSelfUpdateOutcome()
  if (outcome) {
    state.lastSelfUpdate = outcome
    if (outcome.applied) {
      log(`updater: 自更新回执确认 —— v${outcome.target} 已生效`)
    } else {
      log(`updater: 上次自更新未生效 —— 目标是 v${outcome.target}，当前仍是 v${app.getVersion()}（安装包可能被杀软拦下或安装失败）`)
      if (onNotify) {
        onNotify('DeepSeek Harness Launcher',
          `上次安装 v${outcome.target} 没有成功：当前仍是 v${app.getVersion()}。可在设置页重新点「更新到 v${outcome.target}」，或到发布页手动下载安装。`,
          { version: 'selfupdate-failed-' + outcome.target })
      }
    }
  }

  autoUpdater.autoDownload = true
  // 禁止库绕过异步收尾在 quit 事件里直接安装；普通退出由 main 验证后调用 installOnExit。
  autoUpdater.autoInstallOnAppQuit = false
  applyChannel()
  // 渠道定了才能定源链：alpha 没有公共加速源（latest/download 别名只指向正式版）
  applySource(true)

  autoUpdater.on('checking-for-update', () => setStatus('checking', { error: '', errorKind: '', errorHint: '' }))
  autoUpdater.on('update-available', (info) => {
    // 兜底闸（与 applyChannel 那道一起）：更新源给的版本必须**真的比当前新**。
    // 不新就当作"已是最新"——界面文案与真实动作必须一致，降级绝不能披着"可更新到"的外衣。
    if (!isNewerVersion(info.version, state.current)) {
      noteSourceSucceeded()
      log(`updater: 忽略不比当前新的版本 v${info.version}（当前 v${state.current}）`)
      setStatus('up-to-date', { latest: '', error: '', errorKind: '', errorHint: '' })
      return
    }
    log(`updater: new version available v${info.version} (current v${state.current})`)
    setStatus('downloading', { latest: info.version, percent: 0, error: '', errorKind: '', errorHint: '' })
  })
  autoUpdater.on('update-not-available', () => {
    noteSourceSucceeded()
    log('updater: already up to date')
    // 必须清掉 latest：否则上一次"已下载"留下的版本号会一直在，界面就会拿它渲染「可更新到 vX」
    setStatus('up-to-date', { latest: '', error: '', errorKind: '', errorHint: '' })
  })
  autoUpdater.on('download-progress', (p) => {
    setStatus('downloading', { percent: Math.round(p.percent) })
  })
  autoUpdater.on('update-downloaded', (info) => {
    noteSourceSucceeded() // 完整下载成功才把该源记为 lastOk，避免仅 yml 可达但安装包下载失败的坏源被记住
    activeCancelToken = null
    log(`updater: v${info.version} downloaded, will install on quit`)
    setStatus('downloaded', { latest: info.version, percent: 100, error: '', errorKind: '', errorHint: '' })
    if (onEvent) { try { onEvent('update.launcher', { status: 'downloaded', latest: info.version }) } catch { /* noop */ } }
    if (onFlash) { try { onFlash() } catch { /* noop */ } }
    if (onNotify) {
      // 第三参数带上版本号：主进程据此做"同一版本只提醒一次"的跨重启去重
      onNotify('DeepSeek Harness Launcher', `新版本 v${info.version} 已下载完成：点设置页"更新到 v${info.version}"立即安装（退出重启也会自动安装）`, { version: info.version })
    }
  })
  autoUpdater.on('error', (err) => {
    if (installHandedOff) {
      installHandedOff = false
      try { if (selfUpdatePath) fs.unlinkSync(selfUpdatePath) } catch { /* noop */ }
      setStatus('downloaded', { error: '安装程序启动失败：' + (err && err.message || String(err)), errorKind: 'install', errorHint: FAILURE_GUIDE })
    }
    log('updater error: ' + (err && err.message ? err.message : String(err)))
    // 已下载完成后的退出安装类错误不应覆盖"已就绪"状态
    if (state.status !== 'downloaded') {
      // 原始英文报错只进日志；界面拿到的是"分类 + 可执行指引"（否则用户对着
      // net::ERR_INTERNET_DISCONNECTED 既不知道是不是 VPN 问题，也不知道下一步做什么）
      let desc = describeUpdateError(err)
      // 还有下一个源（GitHub → 国内加速）就切过去重试；安装类失败换源无意义，直接报。
      // 同一次失败的多条 error 事件由 fallbackToNextSource 自己合并，只回退一次。
      if (desc.kind === 'install' || !fallbackToNextSource(desc.kind)) {
        desc = finalFailure(desc, state.channel, domesticAttempted(), attemptedSources.has('github'))
        setStatus('error', { error: desc.text, errorKind: desc.kind, errorHint: desc.hint })
      }
    }
    if (onEvent) { try { onEvent('update.launcher', { status: 'error', error: (err && err.message || String(err)).slice(0, 128) }) } catch { /* noop */ } }
  })
}

function getState() {
  state.current = app.getVersion()
  if (!isPackaged() && state.status === 'idle') state.status = 'dev'
  return snapshot()
}

async function check() {
  state.current = app.getVersion()
  if (!isPackaged()) {
    log('updater: dev mode, online update disabled')
    setStatus('dev', { error: '' })
    return
  }
  if (checkInFlight || fallbackTimer) return
  // 每次检查都从源链第一个开始（排序已考虑"上次成功的源"，所以不会反复卡在同一个源）
  if (!applySource(true)) {
    setStatus('error', {
      error: 'alpha 渠道没有可用的国内更新源：公共加速只覆盖正式版',
      errorKind: 'not-found',
      errorHint: '在设置页把「启动器更新源」改为自动/GitHub，或把「启动器更新渠道」切回 latest。',
    })
    return
  }
  await runCheck()
}

function cancelActiveDownload() {
  if (activeCancelToken && typeof activeCancelToken.cancel === 'function') {
    try { activeCancelToken.cancel() } catch { /* noop */ }
  }
  activeCancelToken = null
}

/** 真正发起一次 electron-updater 检查；失败回退重试也走这里（不重建源链）。 */
async function runCheck() {
  checkInFlight = true
  try {
    const res = await autoUpdater.checkForUpdates()
    if (res && res.cancellationToken) activeCancelToken = res.cancellationToken
    // electron-updater 的 downloadPromise 失败会独立 reject，必须接住以免触发 UnhandledPromiseRejection
    if (res && res.downloadPromise && typeof res.downloadPromise.catch === 'function') {
      res.downloadPromise.catch(() => { /* 错误统一走 autoUpdater error 事件 */ })
    }
  } catch (err) {
    log('updater check failed: ' + (err && err.message ? err.message : String(err)))
    // 已经切到下一个源：状态交给重试流程，别在这里提前写最终错误
    if (fallbackTimer) return
    let desc = describeUpdateError(err)
    desc = finalFailure(desc, state.channel, domesticAttempted(), attemptedSources.has('github'))
    setStatus('error', { error: desc.text, errorKind: desc.kind, errorHint: desc.hint })
  } finally {
    checkInFlight = false
  }
}

// 启动后自动检查（只做一次；静默下载，不打断用户）
function autoCheck() {
  if (!isPackaged() || autoChecked) return
  autoChecked = true
  log('updater: auto check for updates')
  void check()
}

/**
 * 渠道改变时调用（必须在配置已更新之后）：
 *   1. 把新渠道落到 electron-updater；
 *   2. 作废已经下载/正在下载的那个包 —— 它属于旧渠道，继续显示「更新到 vX」会让人以为切过来就生效了；
 *      重新检查会按新渠道再下一个（旧文件留在缓存目录，electron-updater 自己管）。
 */
function onChannelChanged() {
  cancelActiveDownload()
  const channel = applyChannel()
  log('updater: channel switched to ' + channel)
  // 无条件作废：latest 虽然只在 downloading/downloaded 时写过，但保留条件判断会让
  // "切渠道那一刻恰好不是这两个状态"的历史值残留下来，并被界面渲染成「可更新到 vX」——
  // 而它属于旧渠道，点下去装的是别的东西（2026-09-21 的 v1.4.7 事件就是这个形态）。
  state.latest = ''
  state.percent = 0
  state.status = 'idle'
  applySource(true) // 渠道变了，公共加速/自建镜像的可用性跟着变（alpha 没有公共加速源）
  push()
  return channel
}

/**
 * 更新源设置改变时调用（配置已更新之后）：
 *   1. 重建源链并落到 electron-updater；
 *   2. 作废已下载的包 —— 它可能来自刚才那个源（例如用户从「自动/国内加速」切回
 *      「GitHub」时，不希望再安装一个经第三方搬运来的包）。重新检查会按新源再下一个。
 */
function onSourceChanged() {
  cancelActiveDownload()
  state.latest = ''
  state.percent = 0
  state.status = 'idle'
  applySource(true)
  log('updater: source switched to ' + (state.activeSource || '(none)'))
  push()
}

function installNow() {
  if (installHandedOff) return Promise.resolve(false)
  if (installOperation) return installOperation
  const pending = installPreparedUpdate()
  installOperation = pending
  const clear = () => { if (installOperation === pending) installOperation = null }
  pending.then(clear, clear)
  return pending
}

async function installPreparedUpdate() {
  if (!isPackaged()) { setStatus('dev'); return false }
  if (state.status !== 'downloaded') { await check(); return false }
  const target = state.latest
  log('updater: preparing quit and install')
  try {
    if (typeof beforeInstall !== 'function' || await beforeInstall() !== true) {
      throw new Error('尚未确认自管服务已停止')
    }
    if (state.status !== 'downloaded' || state.latest !== target) throw new Error('更新目标已变化，请重新检查更新')
  } catch (err) {
    const error = '更新已暂停，未启动安装程序：' + (err && err.message || String(err))
    log('updater beforeInstall failed: ' + error)
    // 保留已下载目标和重试按钮，不重下包、不落安装回执。
    if (state.status === 'downloaded' && state.latest === target) setStatus('downloaded', { error })
    if (onNotify) onNotify('DeepSeek Harness Launcher', error)
    return false
  }
  setStatus('downloaded', { error: '' })
  recordSelfUpdate(state.latest) // 退出前落回执：下次启动据此判断这次安装到底成没成
  installHandedOff = true
  // isSilent=false, isForceRunAfter=true：安装后自动重新拉起启动器
  setImmediate(() => {
    try { autoUpdater.quitAndInstall(false, true) } catch (err) {
      installHandedOff = false
      try { if (selfUpdatePath) fs.unlinkSync(selfUpdatePath) } catch { /* noop */ }
      setStatus('downloaded', { error: '安装程序启动失败：' + (err && err.message || String(err)) })
    } finally {
      // 普通退出不能因安装器失败而留在“托盘已销毁、启动被禁止”的半退出状态。
      if (quitAfterAttempt) app.quit()
    }
  })
  return true
}

// 仅正常退出收尾成功后调用；安装器自身触发的退出不再次安装。
function installOnExit() {
  if (installHandedOff || state.status !== 'downloaded') return Promise.resolve(false)
  quitAfterAttempt = true
  return installNow()
}

module.exports = { initUpdater, getState, check, autoCheck, installNow, installOnExit, isInstalling, onChannelChanged, normalizeChannel, isNewerVersion, CHANNELS, selfUpdateOutcome, describeUpdateError, FAILURE_GUIDE, onSourceChanged, normalizeUpdateSource, normalizeMirror, buildUpdateSources, UPDATE_SOURCES, PUBLIC_PROXIES, finalFailure }
