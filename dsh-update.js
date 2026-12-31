// dsh-update.js — DSH 更新：检测全自动、更新全手动
// 策略（用户选定）：
//  - 静默检查最新版（节奏 = 启动后 15 秒一次 + 按渠道周期，由 main.js 按 checkTickMs() 武装的定时器执行：
//    alpha 1 小时 / latest 6 小时）；
//    模块内只剩一个 30 分钟"最小间隔地板"，防的是启动器被反复重启时每次启动都联网；发现新版 → 主页卡片 +
//    托盘气泡一次，绝不自动更新；
//  - 用户点击卡片"立即更新"后才执行更新（全局 npm：npm update -g --prefix 全局根，npmmirror 优先）；
//  - 托管形态走统一引擎（内部优先全局 npm，失败回退托管原子安装，失败旧版不动）；
//  - npx 形态先迁移到全局 npm 再更新（失败回退 npx 预热）；源码版仅提示；
//  - 全局形态发现新版即后台"预装"一整套可切换的安装树（见"预装与改名切换"节）：
//    点击更新时只做同卷目录改名（秒级），把 40s 的解包落盘挪到用户无感的检查阶段。
'use strict'
const { spawn, execFile } = require('child_process')
const path = require('path')
const fs = require('fs')
const os = require('os')
const semver = require('semver')
const { redact } = require('./redact')

// 检查的最小间隔地板 —— **不是**检查节奏（节奏是 main.js 按 checkTickMs() 武装的周期定时器）。
// 它只防一种情况：启动器被反复重启（dev 热重启 / 崩溃后重启 / 用户来回重启托盘）时，每次启动都联网查一遍；
// 离线时一次检查最坏要等两个源各 90 秒（见 fetchLatest 的 registry 回退），所以这道地板不能省。
// 必须显著小于**最短的那个** tick（alpha 的 1 小时）：tick 从进程启动开始计时、首次检查在 +15s，
// 地板一旦接近或等于 tick，就会把每个 tick 都挡在门外，节奏会悄悄翻倍
// —— tests/dsh-update-cadence.test.js 钉住了这条不变式。
const CHECK_MIN_GAP_MS = 30 * 60 * 1000

// 检查节奏：每个渠道一个 tick。alpha 发版快，1 小时；latest 维持 6 小时。
// 数字放在本模块而不是 main.js：节奏随渠道走，而渠道语义由本模块拥有（channelOf）——
// 两处各写一份「alpha 是几小时」迟早会分叉。main.js 只按本函数武装/重新武装定时器（含用户切渠道时）。
const CHECK_TICK_MS = { latest: 6 * 60 * 60 * 1000, alpha: 60 * 60 * 1000 }
const JOB_WAIT_TIMEOUT_MS = 20 * 60 * 1000 // 安装任务最长等待：20 分钟

// 单次检查（环境探测 + 版本查询）的总时限。正常 2~3 秒；离线/挂死时最坏是两个 npm 源各 90 秒
// 再加环境探测，取 5 分钟兜底。没有这道上限时，一个卡住的检查会让 checking 永久为 true，
// 之后每一次手动点击都被 checkOnce 开头的 if (checking) 静默吞掉 —— "点了没反应"的根源之一。
const CHECK_TIMEOUT_MS = 5 * 60 * 1000

let Config = null
let saveConfig = null
let log = () => {}
let notify = () => {}
let claimAvailableNotice = null // (version) => boolean：跨重启的"新版本可用"去重（缺省回退内存去重）
let refreshEnv = null
let envInstall = null
let envDetect = null
let getServerState = null // () => ({ running, owned })
let pageCredentialOf = null // () => ({ hasToken })，可选：当前服务是否拿到了本轮页面访问凭据（launch token）
let stopService = null
let startService = null
let loadWebTabs = null // (reason) => 把 WebUI 窗口所有标签切到状态说明页（避免更新期间白屏）
let markProgress = null // (key) => 推进说明页步骤（'install' 等；主进程未接就当没有）
let reloadWebTabs = null // () => 强制重载 WebUI 所有标签（新版页面替换旧会话）
let onState = null // 状态变化回调（main 里接 broadcastState）
let lifecycleEmit = null // (event, detail) => void（可选：生命周期事件）
let statePath = '' // 更新事务状态文件（~/.dsh/dshl/dsh-update-state.json）；空 = 不记录

const state = {
  status: 'idle', // idle | checking | available | updating | updated | error
  current: '',
  latest: '',
  latestChannel: '', // latest 这个版本号是从哪个渠道取来的（缓存与渠道同源；换渠道必须作废）
  latestTag: '', // latest 这个版本号来自哪个 npm tag（alpha | next | latest）：只驱动界面上的 (next) 标记，每次检查重算
  kind: '', // 当前安装形态（source | managed | global | npx）：source 不支持自动更新，UI 按此区分
  error: '',
  prewarmed: false, // 新版依赖树是否已就绪（npm/npx 缓存预热，或整树预装完成）
  staged: false, // 是否已预装出"可整目录顶上"的安装树（true 时点击更新只剩改名 + 重启服务）
  stageVersion: '', // 预装树对应的版本号（与 latest 不一致即视为无效）
}

let checking = false
let checkingSince = 0 // 当前这轮检查的开始时间（撞上在途检查时写进日志，能看出等了多久）
let checkTimer = null // 单轮检查的超时看门狗
let manualQueued = false // 在途检查期间点过"检查更新"：结束后若没有可见结果就补查一次
let checkTimeoutMs = CHECK_TIMEOUT_MS // initDshUpdater 可覆盖（测试用短时限）
let updating = false
let warming = null // 当前预热任务（防重入）
let staging = null // 已就绪的预装树：{ version, installDir, stagePkg, stagePrefix, stageRoot, binPath }
// 预装探测已证明"这个版本的安装树自身跑不起来"时记在这里：{ version, detail }。
// 有了它，点击更新时不再退回完整安装 —— 完整安装装出来的是同一棵树，只会把服务切坏再回滚。
// 只对**确定性**证据生效（模块解析/导出缺失）；偶发超时仍按原逻辑退回完整安装。
let stageBlock = null
let lastNotifiedVersion = '' // 同一新版本只提示一次
let rollbackUsed = false // 每次更新周期最多一次回滚
let lastFetchError = '' // 最近一次取版本失败的原因（用于给用户可读的检查失败提示）
// 用户本次会话显式选过的渠道（控制台上的渠道 chip）。显式选择本身就可能是一次版本号下降
// （latest→alpha：预发布版按 semver 优先级小于同版本正式版），那是意图内的，不该被降级闸拦掉。
// 只在用户切换渠道时写入，不随"一次安装尝试"消费 —— 否则安装失败后重试会被自己的闸拦死。
let userSwitchedChannel = ''

// 更新渠道：latest（默认，跟随 npm latest）/ alpha（跟随 npm alpha，提前拿预览版）
function channelOf() {
  return Config && Config.dshChannel === 'alpha' ? 'alpha' : 'latest'
}

// 渠道 → 实际查询的 npm dist-tag。alpha 是"预览线"：上游可能只把 rc 推到 next（0.1.7-rc.1 就是这样），
// 只读 alpha 会让预览线用户看不到 rc —— 所以在同一个源里取两个 tag 的最高版本。
// next 不是渠道名（配置里写 next 仍回落到 latest，见 tests/dsh-update-channel.test.js），
// 它只是 alpha 渠道的第二个 tag。
const CHANNEL_TAGS = { latest: ['latest'], alpha: ['alpha', 'next'] }
function channelTags(channel) {
  return CHANNEL_TAGS[channel] || CHANNEL_TAGS.latest
}

/**
 * 在一个 registry 的一次回答里挑出该关注的版本（纯函数，供测试直接验证）。
 * 同版本同时挂在多个 tag 时优先取本渠道的主 tag —— 这一条决定了"该版本是不是 next-only"，
 * 也就是界面上要不要标 (next)：上游把它推到 alpha/latest 之后，标记在下次检查就消失。
 * @param {Array<{version:string, tag:string}>} entries 本次查到的候选（可能为空或含非法值）
 * @param {string} preferredTag 本渠道主 tag，平票时优先
 * @returns {{version:string, tag:string}|null} 最高的那个，或没有可用候选时的 null
 */
function pickHighestTagged(entries, preferredTag) {
  let best = null
  for (const entry of entries || []) {
    if (!entry || !semver.valid(entry.version)) continue
    if (!best || semver.gt(entry.version, best.version)) { best = { version: entry.version, tag: entry.tag }; continue }
    if (semver.eq(entry.version, best.version) && entry.tag === preferredTag) best = { version: entry.version, tag: entry.tag }
  }
  return best
}

// 当前渠道的检查周期。查不到就回落到 latest：宁可少查，也不能让脏配置把周期变成 undefined
// （setInterval(fn, undefined) 等价于 0 延迟，会把检查变成疯转）。
function checkTickMs() {
  return CHECK_TICK_MS[channelOf()] || CHECK_TICK_MS.latest
}

function emitLifecycle(event, detail) {
  try { if (lifecycleEmit) lifecycleEmit(event, detail) } catch { /* noop */ }
}

// 更新事务状态：写入/清空（best-effort，仅用于诊断与回滚依据）
// 返回值表示"是否真的落盘"：改名切换前的那次写入必须成功，否则崩溃在两次改名之间就没有修复凭据。
// 原子写：断电/被杀时不能留下半截 JSON —— 那会被 readUpdateState 当成"没有事务"。
function writeFileAtomicSync(file, text) {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  let fd
  try {
    fd = fs.openSync(temp, 'w', 0o600)
    fs.writeFileSync(fd, text)
    try { fs.fsyncSync(fd) } catch { /* 文件系统不支持也不影响 rename 的原子性 */ }
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(temp, file)
  } catch (err) {
    try { if (fd !== undefined) fs.closeSync(fd) } catch { /* noop */ }
    try { fs.unlinkSync(temp) } catch { /* noop */ }
    throw err
  }
}

function writeUpdateState(value) {
  if (!statePath) return false
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true })
    writeFileAtomicSync(statePath, JSON.stringify(Object.assign({ updatedAt: new Date().toISOString() }, value), null, 2))
    return true
  } catch (e) { log('dsh-update: state write failed: ' + (e && e.message ? e.message : String(e))); return false }
}

function clearUpdateState() {
  if (!statePath) return
  try { fs.unlinkSync(statePath) } catch { /* noop */ }
}

function readUpdateState() {
  if (!statePath) return null
  if (!fs.existsSync(statePath)) return null
  try {
    const v = JSON.parse(fs.readFileSync(statePath, 'utf8'))
    if (v && typeof v === 'object') return v
    log('dsh-update: 事务状态不是对象，按无事务处理（文件保留供取证）')
    return null
  } catch (e) {
    // 文件存在但读不出来 ≠ 没有事务：这是"修复凭据损坏"，必须留下可检索的证据。
    log('dsh-update: 事务状态文件损坏，无法自动恢复（文件保留供取证）：' + (e && e.message ? e.message : String(e)))
    return null
  }
}

/**
 * 改名切换事务的恢复：按文件系统事实决定收场方式（补完 / 退回 / 无需修复）。
 * 崩在两次改名之间时安装目录会短暂不存在 —— 但旧树与预装树至少有一个还在，改名就能救回来。
 * 返回 null 表示"改名救不了"，交给原来的重装路径。
 */
async function recoverSwapTransaction(st, nodeBin, ctx) {
  const installDir = String(st.installDir || '')
  const backupDir = String(st.backupDir || '')
  const stagePkg = String(st.stagePkg || '')
  const target = String(ctx.to || '')
  if (!installDir || !backupDir) return null
  const installed = readPkgAt(installDir)
  const staged = stagePkg ? readPkgAt(stagePkg) : null
  const probe = staged ? await probeDshVersion(nodeBin, path.join(stagePkg, 'lib', 'bin.js')) : { version: '', output: '' }
  const decided = decideSwapRecovery({
    target,
    installVersion: installed ? installed.version : '',
    backupExists: fs.existsSync(backupDir),
    stagedPkgExists: !!staged,
    stagedVersion: staged ? staged.version : '',
    probeVersion: probe.version,
  })
  const stageRoot = stageRootOf(installDir)
  const finish = async (payload, keepExtra = []) => {
    try { clearUpdateState() } catch { /* noop */ }
    if (!warming) await cleanupStage(stageRoot, '', keepExtra)
    return payload
  }
  if (decided.action === 'done') {
    log(`dsh-update: 上次的改名切换其实已完成，只清理事务与暂存残留；旧树备份保留在 ${backupDir}`)
    emitLifecycle('update.dsh', { step: 'interrupted-swap-done', from: ctx.from, to: target })
    // 「切换完成」只代表目录换好了：本次启动还没验证新版本能跑，旧树备份必须留着当退路。
    return finish({ recovered: true, to: target, mode: 'swap-done' }, [path.basename(backupDir)])
  }
  if (decided.action === 'intact') {
    // 切换还没开始，安装目录完好（旧版可用）：不动它，也不谎称"已修复"
    log(`dsh-update: 上次的切换尚未开始（安装目录为 v${installed.version}），无需修复`)
    emitLifecycle('update.dsh', { step: 'interrupted-swap-idle', from: ctx.from, to: target })
    return finish({ recovered: false, reason: 'swap-not-started' })
  }
  if (decided.action === 'complete') {
    try {
      fs.mkdirSync(path.dirname(installDir), { recursive: true }) // 作用域目录可能已随旧树一起被移走
      if (installed) fs.renameSync(installDir, path.join(path.dirname(backupDir), 'rejected-' + Date.now()))
      fs.renameSync(stagePkg, installDir)
    } catch (err) {
      log('dsh-update: 补完切换失败，改用重装：' + ((err && err.message) || String(err)))
      return null
    }
    log(`dsh-update: 上次未完成的切换已补完 → v${target}`)
    emitLifecycle('update.dsh', { step: 'interrupted-swap-completed', from: ctx.from, to: target })
    notify('DeepSeek Harness', `上次未完成的 DSH 更新已补完（v${target}）`)
    return finish({ recovered: true, to: target, mode: 'swap-completed' })
  }
  if (decided.action === 'restore') {
    const r = await restoreSwap({ installDir, backupDir }, nodeBin)
    if (!r.ok) {
      log('dsh-update: 退回旧树失败，改用重装：' + (r.error || ''))
      return null
    }
    log(`dsh-update: 预装树不可用，已退回原来的 v${r.version || '?'}`)
    emitLifecycle('update.dsh', { step: 'interrupted-swap-restored', from: ctx.from, to: target })
    notify('DeepSeek Harness', `上次 DSH 更新未完成，已退回原来的 v${r.version || ctx.from || '旧版本'}`)
    return finish({ recovered: false, reason: 'rolled-back', to: r.version })
  }
  return null // fallback：安装目录丢了又没有备份，只能重装
}

// ---------- 中断的更新自愈 ----------
// 事务状态在更新开始时写入、成功收尾时清除。启动时若读到残留的 phase='start'，
// 说明上次更新没走完（典型：装到一半退出启动器）——npm 全局安装会残留半套文件，
// DSH 能启动但几秒后加载到缺失模块就崩，看起来就是"就绪后 code 1 反复重启"。
async function recoverInterruptedUpdate() {
  const st = readUpdateState()
  if (!st || st.phase !== 'start') return { recovered: false, reason: 'no-pending' }
  const from = String(st.from || '')
  const to = String(st.to || '')
  const kind = String(st.kind || '')
  log(`dsh-update: 检测到未完成的更新事务（${from || '?'} → ${to || '?'}, kind=${kind}）`)
  emitLifecycle('update.dsh', { step: 'interrupted', from, to, kind })
  if (!to) { clearUpdateState(); return { recovered: false, reason: 'no-target' } }
  let nodeBin = 'node'
  try {
    const r = await envDetect.detectEnv(false)
    if (r && r.plan) nodeBin = r.plan.nodeCmd || 'node'
  } catch { /* 用默认 node */ }
  // 改名切换事务：改名是 O(1) 的，先按文件系统事实收场，能不重装就不重装
  if (st.swap && st.installDir) {
    const handled = await recoverSwapTransaction(st, nodeBin, { from, to })
    if (handled) {
      try { if (typeof refreshEnv === 'function') await refreshEnv(true) } catch { /* noop */ }
      return handled
    }
    log('dsh-update: 改名切换事务无法就地修复，改用重装路径')
  }
  notify('DeepSeek Harness', `上次 DSH 更新未完成（${from || '?'} → ${to}），正在自动修复…`)
  let ok = false
  try {
    if (kind === 'global') {
      const globalRoot = await envInstall.resolveGlobalRoot(nodeBin)
      ok = (await runGlobalUpdate(nodeBin, globalRoot, to)).ok
    } else if (kind === 'managed') {
      envInstall.startInstall(['dsh'], { dshVersion: to, autoUpdate: true, silent: true })
      ok = (await waitForJob()) === 'done'
    } else {
      log('dsh-update: 该安装形态不支持自动修复（kind=' + kind + '）')
    }
  } catch (err) {
    log('dsh-update: 中断修复异常：' + (err && err.message ? err.message : String(err)))
  }
  if (!ok) {
    // 标记为已处理，避免每次启动都重试一遍失败的安装
    try { writeUpdateState({ kind, from, to, phase: 'repair-failed' }) } catch { /* noop */ }
    notify('DeepSeek Harness', `自动修复失败：请手动执行 npm i -g @deepseek-ai/dsh@${to}，或在控制台「运行环境」页重装`)
    log('dsh-update: 中断修复失败，已标记 repair-failed')
    emitLifecycle('update.dsh', { step: 'interrupted-repair-failed', from, to, kind })
    return { recovered: false, reason: 'failed' }
  }
  try { await refreshEnv(true) } catch { /* noop */ }
  clearUpdateState()
  log(`dsh-update: 未完成的更新已修复到 v${to}`)
  emitLifecycle('update.dsh', { step: 'interrupted-repaired', from, to, kind })
  notify('DeepSeek Harness', `上次未完成的 DSH 更新已修复（v${to}）`)
  return { recovered: true, to }
}

/**
 * 更新后校验决策（纯函数，便于测试；错误文本不参与决策）。
 * @param {{startOk: boolean, runningVersion: string, latest: string, fromVersion: string, kind: string, rollbackUsed: boolean}} input
 * @returns {{action: 'none'} | {action: 'rollback', reason: string} | {action: 'report', startOk: boolean, runningVersion: string}}
 */
function decideRollback(input) {
  const { startOk, runningVersion, latest, fromVersion, kind, rollbackUsed } = input
  const versionMismatch = !!latest && runningVersion !== latest
  if (!startOk || versionMismatch) {
    if (kind === 'global' && !!fromVersion && fromVersion !== latest && !rollbackUsed) {
      return { action: 'rollback', reason: startOk ? 'version-mismatch' : 'start-failed' }
    }
    return { action: 'report', startOk, runningVersion }
  }
  return { action: 'none' }
}

/**
 * 更新目标准入判定（纯函数，便于测试；错误文本不参与决策）。
 *
 * 为什么需要：`state.latest` 只是"上一次成功检查"的缓存，而 updateNow 允许从 status='error' 进入
 * ——控制台上那个「重试」按钮走的就是这条路。缓存一旦与实际安装的版本脱节（例如用户在终端里自己
 * 升过 dsh、或切过渠道），点「重试」就会照着缓存装，把用户从更高版本"更新"回更低版本；而更新后
 * 校验拦不住它（decideRollback 只比"跑起来的 == 目标"）。
 *
 * @param {{target:string, installed:string, targetChannel:string, currentChannel:string,
 *          userChoseChannel:boolean}} input
 *   target           缓存里的待安装版本号
 *   installed        当前实际安装的版本号（环境探测所得）
 *   targetChannel    缓存里的版本号来自哪个渠道
 *   currentChannel   当前配置的渠道
 *   userChoseChannel 用户本次会话是否显式选过"当前这个"渠道
 * @returns {{action:'install', nonUpgrade:boolean} | {action:'block', code:string, reason:string}}
 */
function decideUpdateTarget(input) {
  const src = input || {}
  const target = String(src.target || '')
  const installed = String(src.installed || '')
  const targetChannel = String(src.targetChannel || '')
  const currentChannel = String(src.currentChannel || '')
  if (!semver.valid(target)) {
    return { action: 'block', code: 'no-target', reason: '没有待更新的版本（缓存已作废）：请先检查更新' }
  }
  // 缓存与渠道同源：切了渠道之后，旧缓存里的版本号不再代表"现在该装什么"
  if (targetChannel !== currentChannel) {
    return {
      action: 'block',
      code: 'channel-mismatch',
      reason: `待安装的 v${target} 来自 ${targetChannel || '未知'} 渠道，当前渠道为 ${currentChannel}：请先检查更新`,
    }
  }
  if (installed && semver.valid(installed)) {
    if (semver.eq(target, installed)) {
      return { action: 'block', code: 'same-version', reason: `当前已是 v${installed}，无需更新` }
    }
    if (semver.lt(target, installed)) {
      // 目标比当前低：只有"用户显式选过这个渠道"才算意图内（latest→alpha 而 alpha 指向同版本的
      // 预发布版就是这种情况）。其余一律判为缓存过期，拒绝静默降级。
      if (!src.userChoseChannel) {
        return {
          action: 'block',
          code: 'downgrade',
          reason: `待安装的 v${target} 低于当前安装的 v${installed}（缓存可能已过期）：请先检查更新`,
        }
      }
      return { action: 'install', nonUpgrade: true }
    }
  }
  return { action: 'install', nonUpgrade: false }
}

/**
 * 更新收尾判定（纯函数，便于测试）：只有"服务起来了"且"跑起来的版本就是目标版本"才算更新成功。
 *
 * 为什么需要：此前只有 startOk 参与结论，而 decideRollback 检出的版本不符只写日志、照样弹"已更新"；
 * managed / npx 两个分支更是在校验块之前就 return 了，装不上、起不来、版本没换都报成功。
 *
 * @param {{startOk:boolean, runningVersion:string, latest:string, from:string,
 *          nonUpgrade:boolean, hasToken:boolean}} input
 * @returns {{ok:true, message:string} | {ok:false, reason:'start-failed'|'version-mismatch', message:string}}
 */
function decideUpdateOutcome(input) {
  const src = input || {}
  const latest = String(src.latest || '')
  const runningVersion = String(src.runningVersion || '')
  const verb = src.nonUpgrade === true ? '已切换到' : '已更新到'
  if (src.startOk !== true) {
    return { ok: false, reason: 'start-failed', message: `${verb} v${latest}，但服务未能启动，请打开DSHL 控制台查看日志` }
  }
  // 版本不符只在"确实探测到了版本"时才判：探测失败（空）说明不了问题，不能据此报失败
  if (latest && runningVersion && runningVersion !== latest) {
    return { ok: false, reason: 'version-mismatch', message: `${verb} v${latest}，但更新后实际运行的是 v${runningVersion}（请查看控制台日志）` }
  }
  const base = src.nonUpgrade === true ? `已切换到 v${latest}（原 v${src.from || '?'}）` : `已更新到 v${latest}`
  // 拿不到本轮 launch token（接管的外部实例）时，用户自己开的浏览器页面在服务重启后是死链，
  // 必须给出可执行的指引——点通知本身就会打开 DSH 窗口/DSHL 控制台（见 main.js 的 notify）。
  const credNote = src.hasToken === false
    ? '；页面访问凭据已变化，若页面打不开请点本通知或从DSHL 控制台重新打开'
    : ''
  return { ok: true, message: base + credNote }
}

function initDshUpdater(o) {
  Config = o.Config
  saveConfig = o.saveConfig
  log = o.log || log
  notify = o.notify || notify
  claimAvailableNotice = typeof o.claimAvailableNotice === 'function' ? o.claimAvailableNotice : null
  refreshEnv = o.refreshEnv
  envInstall = o.envInstall
  envDetect = o.envDetect
  getServerState = o.getServerState
  pageCredentialOf = o.getPageCredential || null
  stopService = o.stopService
  startService = o.startService
  loadWebTabs = o.loadWebTabs || null
  markProgress = o.markProgress || null
  reloadWebTabs = o.reloadWebTabs || null
  onState = o.onState || null
  lifecycleEmit = o.lifecycleEmit || null
  statePath = o.statePath || ''
  checkTimeoutMs = Number(o.checkTimeoutMs) > 0 ? Number(o.checkTimeoutMs) : CHECK_TIMEOUT_MS
}

function getState() {
  // targetBroken：预装探测已确定这个目标版本的安装树自身跑不起来。界面据此**不再提供更新按钮**，
  // 否则就是"界面承诺了一个必然失败的动作"（2026-11-22 用户实际踩到）。
  const broken = !!(stageBlock && state.latest && stageBlock.version === state.latest)
  return Object.assign({}, state, {
    channel: channelOf(),
    targetBroken: broken,
    targetBrokenDetail: broken ? stageBlock.detail : '',
  })
}

// 控制台切换更新渠道时调用（必须在 Config.dshChannel 已更新之后）：作废缓存里的版本号。
// 缓存与渠道同源，切了渠道它就不再可信；若不作废，"重试"会照着旧渠道的缓存装
// （由 decideUpdateTarget 的 channel-mismatch / no-target 兜底拦下，但这里直接从源头清掉）。
// 同时记下"用户显式选过这个渠道"，供降级闸区分"意图内的下降"与"缓存过期"。
let channelEpoch = 0
function noteChannelChange() {
  channelEpoch++
  userSwitchedChannel = channelOf()
  staging = null // 旧渠道的预装树作废（暂存目录名是版本号，下次检查会自己清场）
  stageBlock = null // "目标版本不可用"的结论同样绑定版本号，换渠道后不再成立
  clearTargetRequirement() // 目标要求也绑定渠道/版本，换渠道后不再成立
  setState({ status: 'idle', error: '', latest: '', latestChannel: '', latestTag: '', nodeBlocked: false, prewarmed: false, staged: false, stageVersion: '' })
}

// ---------- 目标版本的 Node 要求（停服前预检） ----------
// 为什么必须预检：更新流程是"停服 → 装目标版本 → 重新探测环境 → 起不来 → 回滚"。
// 如果目标 DSH 要求更晚的 Node，而环境页只看**已安装的旧 DSH**，用户会陷入
// "点更新 → 装上 → 起不来 → 回滚" 的死循环，且永远看不到 Node 升级入口
// （2026-11-22 家里机器：Node 24.14.1、目标 alpha.2 要 ^24.22.3，实测）。
// 这里在停服前拿到目标版本的 engines，逐条比对当前 Node；不满足就直接拒绝更新。

/** 读预装树里的 engines（本地、零网络）；预装未就绪时返回空串 */
function readStagedEngines(version) {
  if (!staging || !version || staging.version !== version) return ''
  const pkg = readPkgAt(staging.stagePkg)
  return (pkg && pkg.engines) || ''
}

/** 联网取目标版本的 engines.node（预装未就绪时的兜底；失败返回空串 = 不据此拦截） */
async function fetchTargetEngines(version, nodeBin) {
  if (!version || !semver.valid(version)) return ''
  for (const registry of registries()) {
    const args = ['view', `@deepseek-ai/dsh@${version}`, 'engines.node', '--json']
    if (registry) args.push('--registry', registry)
    const r = await runNpm(args, { nodeBin, timeoutMs: 30000 })
    if (!r.ok) continue
    const text = String(r.stdout || '').trim()
    if (!text) continue
    try {
      const v = JSON.parse(text)
      if (typeof v === 'string' && v.trim()) return v.trim()
      if (v && typeof v.node === 'string' && v.node.trim()) return v.node.trim()
    } catch {
      if (semver.validRange(text)) return text // 非 JSON 但本身就是合法 range
    }
  }
  return ''
}

/**
 * 当前 Node 是否满足"目标版本 + 目标大版本"（纯函数，供测试）。
 * 两道判据：
 *   1) 大版本 >= Config.nodeMajor（产品策略：目标跟最新 LTS 走，旧大版本一律先升级）；
 *   2) 满足目标 DSH 的 engines（大版本达标但补丁不够也要拦，如 26.10 < 26.13.1）。
 * @returns {{reason:string, nodeVersion:string, targetMajor?:number, engines?:string}|null}
 */
function targetNodeBlockOf(input) {
  const o = input || {}
  const nodeVersion = String(o.nodeVersion || '').trim().replace(/^v/i, '')
  if (!nodeVersion || !semver.valid(nodeVersion)) return { reason: 'node-version-unknown', nodeVersion }
  const targetMajor = Number(o.targetMajor) || 0
  const major = Number(nodeVersion.split('.')[0])
  if (targetMajor > 0 && major < targetMajor) return { reason: 'major-below-target', nodeVersion, targetMajor }
  const engines = String(o.engines || '')
  if (engines) {
    try {
      if (!semver.satisfies(nodeVersion, engines, { includePrerelease: true })) {
        return { reason: 'engines-unsatisfied', nodeVersion, engines }
      }
    } catch { /* 非法 range：交给上一道大版本判定，不误拦 */ }
  }
  return null
}

/** 把目标要求记进 Config（环境页据此出现 Node 升级入口）；失败不影响本次拦截 */
function rememberTargetRequirement(version, range) {
  if (!Config || !version || !range) return
  const prev = Config.dshTargetEngines
  if (prev && prev.version === version && prev.range === range) return
  Config.dshTargetEngines = { version, range }
  try { saveConfig() } catch { /* noop */ }
  try { if (typeof refreshEnv === 'function') void refreshEnv(true) } catch { /* noop */ }
}

function clearTargetRequirement() {
  if (!Config || !Config.dshTargetEngines) return
  Config.dshTargetEngines = null
  try { saveConfig() } catch { /* noop */ }
}

/** 检查阶段的最佳努力：拿到就记下，拿不到等点击更新时再判 */
async function recordTargetRequirementFrom(version, nodeBin) {
  if (Config && Config.dshTargetEngines && Config.dshTargetEngines.version === version) return
  try {
    const engines = readStagedEngines(version) || await fetchTargetEngines(version, nodeBin)
    if (!engines) return
    if (!state.latest || state.latest === version) rememberTargetRequirement(version, engines)
  } catch { /* 预取失败不影响检查 */ }
}

/**
 * 更新前的只读预检：告诉渲染层"这次更新需不需要先升 Node、能不能由 dshl 升"。
 * 只读、无副作用；真正的拦截仍在 updateNow 里（fail-closed），这里只用于把
 * 「立即更新」合并成一次确认 + 一次串行执行，而不是让用户被拦下后再找第二个按钮。
 */
async function preflightNodeForTarget() {
  if (!Config || !envDetect) return { ok: false, error: '更新器尚未初始化' }
  try {
    const report = await envDetect.detectEnv(false)
    if (!report || !report.plan) return { ok: false, error: '运行环境未就绪，无法更新' }
    const latest = state.latest || ''
    if (!latest) return { ok: false, error: '尚未确认目标版本，请先检查更新' }
    // 目标安装树已被证明跑不起来：不要为了一个注定失败的更新去升 Node。
    if (stageBlock && stageBlock.version === latest) {
      return { ok: false, error: `新版本 v${latest} 的安装包在本机无法运行，已取消升级` }
    }
    const fromVersion = report.plan.dshVersion || ''
    const gate = decideUpdateTarget({
      target: latest,
      installed: fromVersion,
      targetChannel: state.latestChannel || '',
      currentChannel: channelOf(),
      userChoseChannel: userSwitchedChannel !== '' && userSwitchedChannel === channelOf(),
    })
    const nonUpgrade = gate.nonUpgrade === true
    const targetEngines = readStagedEngines(latest) || await fetchTargetEngines(latest, report.plan.nodeCmd)
    const nodeVersion = (report.node && report.node.version) || ''
    const block = gate.action === 'block'
      ? null
      : targetNodeBlockOf({ nodeVersion, targetMajor: nonUpgrade ? 0 : (Config && Config.nodeMajor), engines: targetEngines })
    const up = report.nodeUpgrade || null
    return {
      ok: true,
      latest,
      fromVersion,
      nodeVersion,
      engines: targetEngines,
      needsNode: !!block,
      reason: block ? block.reason : '',
      targetMajor: Number(Config.nodeMajor) || 0,
      // 只有 dshl 真能执行升级（MSI/用户级）时才允许"一键串行"；nvm/自定义路径仍交给用户自己升级。
      canUpgrade: !!(block && up && !nonUpgrade),
      upgradeMode: up ? up.mode : '',
      from: up ? up.from : nodeVersion,
      gateBlocked: gate.action === 'block' ? (gate.reason || '') : '',
    }
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) }
  }
}

function pushState() {
  try { if (onState) onState() } catch { /* noop */ }
}

// 页面访问凭据状态（由主进程注入）。hasToken=false 表示当前服务不是我们拉起的（接管的外部实例），
// 拿不到本轮 launch token：DSHL 自己的窗口没有凭据可续，用户自己开的浏览器页面在服务重启后也是死链。
// 未注入或取值异常时按"凭据正常"处理，避免产生无依据的提示。
function readPageCredential() {
  if (!pageCredentialOf) return { hasToken: true }
  try {
    const v = pageCredentialOf() || {}
    return { hasToken: v.hasToken !== false }
  } catch { return { hasToken: true } }
}

function setState(patch) {
  Object.assign(state, patch)
  pushState()
}

// 更新阶段：进度反馈的唯一事实源。UI 只画"第几步 / 共几步 + 已用时间"，
// 不在安装阶段伪造百分比（npm 没有可靠进度；假的百分比比没有更糟）。
const UPDATE_PHASES = ['准备更新', '停止服务', '安装新版本', '启动服务', '校验版本']
function setUpdatePhase(index, detail) {
  const i = Math.max(0, Math.min(UPDATE_PHASES.length - 1, Number(index) || 0))
  setState({
    phase: UPDATE_PHASES[i],
    phaseIndex: i,
    phaseCount: UPDATE_PHASES.length,
    phaseDetail: String(detail || ''),
  })
}

// 解析 npm CLI：托管/发行版 Node 自带 <dir>/node_modules/npm/bin/npm-cli.js（与 env-install 同策略）
function npmCliFor(nodeBin) {
  if (!nodeBin || nodeBin === 'node') return null
  const cli = path.join(path.dirname(nodeBin), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  return fs.existsSync(cli) ? cli : null
}

function execPathOf(bin) {
  return new Promise((resolve) => {
    let c
    try {
      c = spawn(bin, ['-p', 'process.execPath'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch { return resolve('') }
    let out = ''
    c.stdout.on('data', (d) => { out += String(d) })
    c.on('error', () => resolve(''))
    c.on('exit', () => resolve(String(out).trim().split(/\r?\n/)[0]))
  })
}

// cmd.exe 兜底用：首 token（程序名）不加引号，仅对含空格/& 的参数加引号（全部加引号会导致程序名解析失败）
function quoteArg(a) {
  const s = String(a)
  return /\s|&/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s
}

// 正在跑的"会写盘"的 npm 调用数（全局安装 / 预装 / 缓存预热）。只读的 npm view 撞上它就直接跳过本轮：
// 同一份 npm 共享缓存上并发跑多个 npm，是"装到一半即刻失败、隔一会儿重试就好"的常见来源。
let npmMutations = 0
// 最近一次取版本是否因为"npm 忙"而没查成：这不算失败，不该给用户弹错误态（main 只在真失败时进 error）
let lastFetchBusy = false

/** 取文本末尾若干字符（失败诊断用；空白折叠成一行。纯函数，供测试）。 */
function tail(text, max = 400) {
  const value = String(text == null ? '' : text).replace(/\s+/g, ' ').trim()
  return value.length <= max ? value : '…' + value.slice(-max)
}

/** 失败时把 npm 自己的报错尾部记进日志：npm 的 _logs 有时根本没落盘（早期退出/被杀），只留退出码无法自证。 */
function logNpmFailure(args, error, stderr) {
  log(`dsh-update: npm ${args.slice(0, 4).join(' ')} 失败（${error}）：${redact(tail(stderr)) || '(stderr 为空)'}`)
}

// ---------- 安装目录占用（Windows 文件锁） ----------
// 停服务只停「我们启动的那一代」。被孤儿化的常驻 helper（典型：dsh-cua-windows 的 --shared-server，
// 父进程已挂到 explorer）仍会映射旧树里的 exe/dll；Windows 不允许改名被映射文件所在的目录，
// 于是暂存切换与 npm 重装都会报 EBUSY/EPERM。停服之后必须按「可执行文件路径」再清一遍。

/** 进程清单里挑出可执行文件落在安装目录内的条目（纯函数，供测试）。 */
function pickInstallDirProcesses(list, installDir) {
  const raw = String(installDir || '').trim()
  // 空串必须先挡掉：path.resolve('') 会变成当前目录，等于把整片工作目录当成安装树
  if (!raw) return []
  const root = path.resolve(raw).toLowerCase().replace(/[\\/]+$/, '')
  const out = []
  for (const item of Array.isArray(list) ? list : []) {
    const exe = String((item && item.exe) || '').trim()
    if (!exe) continue
    const full = path.resolve(exe).toLowerCase()
    if (full !== root && !full.startsWith(root + path.sep)) continue
    const pid = Number(item && item.pid)
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) continue
    out.push({ pid, name: String(item.name || '') || path.basename(exe), exe })
  }
  return out
}

/** 枚举本机进程的 pid/name/exe（Windows，PowerShell）。null = 取不到清单（未知，不等于没有占用）。 */
function listProcesses() {
  if (process.platform !== 'win32') return Promise.resolve([])
  const script = '[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);'
    + ' Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath }'
    + ' | Select-Object ProcessId,Name,ExecutablePath | ConvertTo-Json -Compress'
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) { log(`dsh-update: 枚举进程失败（${(err && err.message) || err}）`); return resolve(null) }
        try {
          const raw = JSON.parse(String(stdout || '').trim() || '[]')
          const rows = Array.isArray(raw) ? raw : [raw]
          resolve(rows.map((p) => ({
            pid: Number(p && p.ProcessId),
            name: String((p && p.Name) || ''),
            exe: String((p && p.ExecutablePath) || ''),
          })))
        } catch {
          log('dsh-update: 进程清单不是合法 JSON，跳过占用检查')
          resolve(null)
        }
      })
  })
}

function killTree(pid) {
  return new Promise((resolve) => {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15000 },
      (err) => resolve(!err))
  })
}

/**
 * 结束安装目录内的进程并复核。ok=false 表示清完仍被占用（调用方必须 fail-closed，不能继续改名）。
 * @returns {Promise<{ok:boolean, killed:Array, remaining:Array, unknown?:boolean}>}
 */
async function clearInstallDirHolders(installDir) {
  const listed = await listProcesses()
  if (listed === null) return { ok: true, unknown: true, killed: [], remaining: [] }
  const holders = pickInstallDirProcesses(listed, installDir)
  if (!holders.length) return { ok: true, killed: [], remaining: [] }
  log(`dsh-update: 安装目录内仍有 ${holders.length} 个进程占着旧树：`
    + holders.map((h) => `${h.name}(PID ${h.pid})`).join('、'))
  for (const h of holders) {
    log(`dsh-update: 结束占用进程 ${h.name}(PID ${h.pid})：${h.exe}`)
    await killTree(h.pid)
  }
  const deadline = Date.now() + 3000
  for (;;) {
    const again = await listProcesses()
    if (again === null) return { ok: true, unknown: true, killed: holders, remaining: [] }
    const remaining = pickInstallDirProcesses(again, installDir)
    if (!remaining.length) {
      // 进程退出到句柄真正释放之间还有一小段窗口：给 200ms 再交给改名，减少一次无谓失败
      await new Promise((resolve) => setTimeout(resolve, 200))
      return { ok: true, killed: holders, remaining: [] }
    }
    if (Date.now() >= deadline) return { ok: false, killed: holders, remaining }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}

/** 失败是否属于「文件被占用」（EBUSY/EPERM）：这类失败换源没有意义（纯函数，供测试）。 */
function isBusyFailure(result) {
  if (!result || result.ok !== false) return false
  const text = String(result.stderr || '') + '\n' + String(result.error || '')
  return /EBUSY|resource busy or locked|EPERM: operation not permitted|(?:文件|目录).{0,16}(?:正由另一进程使用|被另一进程使用)/i.test(text)
}

/** 占用失败的说明：带上占用者，界面/日志都能看懂是谁锁着。 */
function busyHoldersText(holders) {
  const list = Array.isArray(holders) ? holders : []
  if (!list.length) return '旧版本安装目录仍被进程占用（无法定位具体进程）'
  return '旧版本安装目录仍被占用：'
    + list.slice(0, 4).map((h) => `${(h && h.name) || '进程'}(PID ${h && h.pid})`).join('、')
}

/** 安装失败是否属于"缺版本号"（npm ETARGET / notarget）。纯函数，供测试。 */
function isMissingVersionFailure(result) {
  if (!result || result.ok !== false) return false
  const text = String(result.stderr || '') + '\n' + String(result.error || '')
  return /(?:ETARGET|No matching version found)/i.test(text)
}

/** 从失败输出里抠出缺的是哪个"包@版本"（诊断/日志用）；抠不到给空串。纯函数，供测试。 */
function missingVersionSpec(result) {
  const text = String((result && result.stderr) || '') + '\n' + String((result && result.error) || '')
  const m = /No matching version found for (\S+)/i.exec(text)
  return m ? m[1].replace(/[.,;:)\]]+$/, '') : ''
}

/**
 * 跑一次 npm。会写盘的调用（安装 / 预装 / 预热）必须带 `mutation: true`：
 * 它运行期间所有只读调用（npm view）立刻返回 busy，不与安装争抢同一份共享缓存。
 *
 * 安装还多一条：命中"缺版本号"（ETARGET/notarget）时强制重新校验元数据再试一次。
 * 原因有二：① registry 的 packument 带 max-age 缓存，刚发布的依赖版本可能还没进客户端
 * 手里那份"新鲜但落后"的缓存；默认缓存模式只重新校验过期条目。② 半发布期间依赖确实可能
 * 还没上齐。前者能被 --prefer-online（无条件校验）救回来，后者重试一次也很快失败并如实上报
 * —— 解析阶段就失败，不会写盘。只重试一次，避免把每次检查拖长。
 *
 * @param {string[]} args npm 参数（自动前置 --no-update-notifier）
 * @param {{nodeBin?:string, timeoutMs?:number, mutation?:boolean}} opts 调用选项
 * @returns {Promise<{ok:boolean, error:string, stdout:string, stderr:string, busy?:boolean}>} 结果；busy=true 表示被让路，不是失败
 */
async function runNpm(args, opts = {}) {
  const mutation = opts.mutation === true
  if (!mutation && npmMutations > 0) {
    return { ok: false, busy: true, error: 'npm 忙（正在安装），本轮跳过', stdout: '', stderr: '' }
  }
  if (mutation) npmMutations += 1
  try {
    const first = await spawnNpm(args, opts)
    if (!mutation || first.ok || args.includes('--prefer-online') || !isMissingVersionFailure(first)) return first
    log(`dsh-update: 安装报缺版本（${missingVersionSpec(first) || '未知包'}），强制重新校验元数据后重试一次`)
    const retried = await spawnNpm([...args, '--prefer-online'], opts)
    if (retried.ok) log('dsh-update: 强制重新校验后安装成功（首次失败是本地元数据缓存落后）')
    return retried
  } finally {
    if (mutation) npmMutations -= 1
  }
}

async function spawnNpm(args, opts = {}) {
  const { nodeBin, timeoutMs = 90000 } = opts
  const fullArgs = ['--no-update-notifier', ...args]
  // 优先用 node 同目录自带的 npm-cli.js（PATH 上的裸 'node' 先解析真实路径，MSI/nvm 发行版都自带）
  let npmCli = npmCliFor(nodeBin)
  if (!npmCli && nodeBin) {
    const real = await execPathOf(nodeBin)
    if (real) npmCli = npmCliFor(real)
  }
  // 关键：把 Node 可执行文件所在目录注入子进程 PATH（与 env-install.js 的 runNpmInstall 同源）。
  // 无系统 Node 的干净机器上，koffi/node-pty 等原生包的生命周期脚本以 `cmd /c node xxx.js` 执行，
  // npm 不会把"当前运行的 node 目录"加进生命周期 PATH，找不到 node 就报 "'node' 不是内部或外部命令"
  // → npm 退出码 1：更新失败，回滚走同一个 runNpm 也会一起失败。
  // 只在 nodeBin 是绝对路径时注入：裸 'node' 靠 PATH 自己解析，dirname 会得到 '.'（不该把当前目录塞进 PATH）。
  const nodeDir = nodeBin && path.isAbsolute(String(nodeBin)) ? path.dirname(String(nodeBin)) : ''
  const env = nodeDir
    ? Object.assign({}, process.env, { PATH: nodeDir + path.delimiter + (process.env.PATH || '') })
    : process.env
  return new Promise((resolve) => {
    let child = null
    try {
      if (npmCli) {
        child = spawn(nodeBin, [npmCli, ...fullArgs], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env })
      } else if (process.platform === 'win32') {
        const cmdLine = ['npm', ...fullArgs].map(quoteArg).join(' ')
        child = spawn('cmd.exe', ['/d', '/s', '/c', cmdLine], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env })
      } else {
        child = spawn('npm', fullArgs, { stdio: ['ignore', 'pipe', 'pipe'], env })
      }
    } catch (err) {
      logNpmFailure(args, err.message, '')
      return resolve({ ok: false, error: err.message, stdout: '', stderr: '' })
    }
    let stdout = ''
    let stderr = ''
    const t = setTimeout(() => { try { killProcessTree(child) } catch { /* noop */ } }, timeoutMs)
    child.stdout.on('data', (d) => { stdout += String(d) })
    child.stderr.on('data', (d) => { stderr += String(d) })
    child.on('error', (err) => {
      clearTimeout(t)
      logNpmFailure(args, err.message, stderr)
      resolve({ ok: false, error: err.message, stdout, stderr })
    })
    child.on('exit', (code) => {
      clearTimeout(t)
      const error = code === 0 ? '' : `npm 退出码 ${code}`
      if (error) logNpmFailure(args, error, stderr)
      resolve({ ok: code === 0, error, stdout, stderr })
    })
  })
}

/** 结束 npm 及其子树：只 kill 本体时 cmd.exe / node 生命周期脚本会变成孤儿继续写磁盘。 */
function killProcessTree(child) {
  if (!child || child.killed) return
  try {
    if (process.platform === 'win32' && child.pid) {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      return
    }
  } catch { /* 退回 child.kill */ }
  try { child.kill() } catch { /* noop */ }
}

function registries() {
  if (Config.npmRegistry) return [Config.npmRegistry] // 用户显式指定：只认它（保持原行为）
  const order = ['https://registry.npmmirror.com', null]
  const ok = String(Config.dshRegistryOk || '')
  // 'default' 是"不带 --registry、用 npm 自身配置的源"的记号（null 与 '' 在数组里不好比较）
  const preferred = ok === 'default' ? null : ok
  if (preferred === '' || !order.some((r) => r === preferred)) return order
  return [preferred, ...order.filter((r) => r !== preferred)]
}

// 记住"上次真正成功的源"，下次把它提到最前：省掉每次先试一个不通用源的固定损耗。
// 只在成功时写（失败不写）——绝不把坏源记成首选。
function noteRegistryOk(registry) {
  const val = registry || 'default'
  if (!Config || Config.dshRegistryOk === val) return
  Config.dshRegistryOk = val
  try { saveConfig() } catch { /* 记不上不影响本次安装 */ }
}

async function fetchLatest(nodeBin) {
  const channel = channelOf()
  const tags = channelTags(channel)
  lastFetchError = ''
  lastFetchBusy = false // 每次重新判定：本轮是不是因为"有安装在跑"而让路
  const order = registries()
  for (let i = 0; i < order.length; i++) {
    const registry = order[i]
    const next = order[i + 1]
    const nextHint = next !== undefined ? `，改用 ${next || '默认源'} 重试` : ''
    const args = ['view', '@deepseek-ai/dsh', 'dist-tags', '--json']
    if (registry) args.push('--registry', registry)
    const r = await runNpm(args, { nodeBin })
    // npm 忙（有安装/预装在跑）：让路，本轮跳过 —— 这不是检查失败，别给用户弹错误态
    if (r.busy) { lastFetchBusy = true; log('dsh-update: npm 忙（正在安装），本轮检查跳过'); continue }
    if (!r.ok) {
      // 404 = 该源上没有这个包，不是网络问题
      lastFetchError = /404/.test(r.error || '') ? `渠道 ${channel} 暂无可用版本` : (r.error || '网络错误')
      log(`dsh-update: npm view dist-tags 失败（registry=${registry || '默认'}）：${r.error}${nextHint}`)
      continue
    }
    // 一次调用拿全部 tag（alpha / next / latest），目标版本与"是否已转正"都来自同一份响应：
    // 检查耗时 = 1 次 npm（约 1.6 秒），而不是每个 tag 一次串行（3 次约 4.5 秒）。
    const distTags = parseDistTags(r.stdout)
    if (!distTags) {
      lastFetchError = 'npm view 输出异常'
      log(`dsh-update: npm view dist-tags 输出异常：${tail(r.stdout, 200) || '(空)'}`)
      continue
    }
    const found = tags
      .map((tag) => ({ version: distTags[tag], tag }))
      .filter((entry) => semver.valid(entry.version))
    // 同一份响应内部比较：天然同一个快照，不存在跨源/跨时刻混搭
    const best = pickHighestTagged(found, tags[0])
    if (best) {
      noteRegistryOk(registry)
      return { version: best.version, tag: tagForDisplay(best, distTags.latest || ''), registry, channel }
    }
    lastFetchError = `渠道 ${channel} 暂无可用版本`
    log(`dsh-update: 渠道 ${channel} 无可用版本（registry=${registry || '默认'}）${nextHint}`)
  }
  return null
}

/**
 * 版本来源的最终定性（纯函数，供测试直接验证）：只挂 next 的版本，一旦 latest 也指向它，
 * 就不再算 next —— 界面上的 (next) 标记随之消失（下一次检查就会重算到这一步）。
 * latest 读不到时保守地仍按 next 标：宁可多标一次，也不谎报"已转正"。
 * @param {{version:string, tag:string}|null} best 本次选中的版本与来源 tag
 * @param {string} latestVersion npm latest 当前指向的版本（读不到给空串）
 * @returns {string} 'alpha' | 'next' | 'latest'；best 为空时给空串
 */
function tagForDisplay(best, latestVersion) {
  if (!best) return ''
  if (best.tag !== 'next') return best.tag
  return latestVersion && semver.eq(latestVersion, best.version) ? 'latest' : 'next'
}

/**
 * 解析 `npm view @deepseek-ai/dsh dist-tags --json` 的输出（纯函数，供测试）。
 * 容忍输出前后混入的提示行；只保留 semver 合法的 tag；不是 JSON 对象就返回 null（调用方按"输出异常"处理）。
 * @param {string} stdout npm 的 stdout
 * @returns {Record<string,string>|null} tag → version，或 null
 */
function parseDistTags(stdout) {
  const text = String(stdout == null ? '' : stdout)
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let value
  try { value = JSON.parse(text.slice(start, end + 1)) } catch { return null }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const tags = {}
  for (const [tag, version] of Object.entries(value)) {
    if (typeof version === 'string' && semver.valid(version)) tags[tag] = version
  }
  return tags
}

// 全局 npm 更新：npm i -g --prefix <全局根> @deepseek-ai/dsh@<版本>（npmmirror 优先、官方回退）
// 用 install + 显式版本（而非 npm update）：幂等且指定精确目标版本，失败重试不会留下"半套"文件；
// 超时给足 25 分钟（慢速网络全量依赖树约 13 分钟，90s 默认超时会永远杀不掉大下载）。
// 安装**不能**加 --prefer-offline：npm 把它映射成 cache:force-cache，过期 packument 也直接复用。
// 目标版本虽钉死，但它的依赖元数据必须是新的 —— 新版本刚发布时缓存里还是上一版的依赖列表，
// npm 会在解析阶段报 ETARGET/notarget（2026-10 的 rc.4 / alpha.2 就是这样"显示有更新但装不上"）。
// 这类缺版本号失败由 runNpm 强制重新校验元数据后重试一次；仍失败则如实上报，交给下一轮检查。
async function runGlobalUpdate(nodeBin, globalRoot, version) {
  const order = registries()
  for (let i = 0; i < order.length; i++) {
    const registry = order[i]
    const next = order[i + 1]
    const args = ['install', '-g', '--prefix', globalRoot, `@deepseek-ai/dsh@${version}`, '--no-audit', '--no-fund']
    if (registry) args.push('--registry', registry)
    // 用当前环境 npm（用户级/系统均可）并显式指定全局根，确保落在与 npm i -g 相同的目录
    const r = await runNpm(args, { nodeBin, timeoutMs: 25 * 60 * 1000, mutation: true })
    if (r.ok) { noteRegistryOk(registry); return r }
    // 文件占用跟 registry 无关：换源只会再撞同一把锁，直接把真实原因交出去
    if (isBusyFailure(r)) {
      log(`dsh-update: npm install -g 失败（registry=${registry || '默认'}）：文件被占用，停止换源`)
      return { ok: false, busy: true, error: '安装目录被占用，无法替换文件（有进程仍在运行旧版本）' }
    }
    // 文案按真实顺序生成：order 是「记住的成功源 → 其余源」，没有下一个源时不许说“回退官方源”
    log(`dsh-update: npm install -g 失败（registry=${registry || '默认'}）：${r.error}${next !== undefined ? `，改用 ${next || '默认源'} 重试` : ''}`)
  }
  return { ok: false, error: '全局更新失败' }
}

async function runNpxWarm(latest, nodeBin) {
  // 预热 npx 缓存：npm exec 会把新版本装进 _npx 缓存并执行 --version（DSH 自带 --version 验证）
  return runNpm(['exec', '--yes', '--package', `@deepseek-ai/dsh@${latest}`, '--', 'dsh', '--version'], { nodeBin })
}

// ---------- 预装（staging）与改名切换 ----------
// 为什么需要：只把 tarball 灌进 npm 缓存（旧的 warmLatest）省掉的是"下载"，省不掉"解包落盘"——
// npm install -g 每次都要把整棵树重新写一遍（实测 213MB / 2.5 万个文件 ≈ 40s），这才是更新慢的主因
// （对照：缓存已热时重铺仍是 40s；同 prefix 重装同版本 1.5s）。
// 做法：发现新版本时用**与线上完全相同的命令**（npm install -g --prefix <暂存 prefix>）在后台装好一整套
// 包目录，点击更新时只做同卷目录改名（实测 0.04s），把那 40s 挪到用户无感的检查阶段。
// 三条硬约束（任一条错了都会"切完起不来"）：
//   1) 暂存 prefix 必须与全局根同卷（由 installDir 反推），跨卷改名会退化成整树拷贝；
//   2) 暂存的包目录布局必须与线上同构 —— 所以用同一条 -g 命令，而不是 --install-strategy=nested
//      （后者不做去重，实测树会从 213MB 膨胀到 592MB，等于给用户永久加 2.8 倍磁盘占用）；
//   3) 顶上之前必须探测（--version）确认新树真能跑；bin 入口布局变了就不切，退回完整安装。
const STAGE_DIR_NAME = '.dshl-stage'
const STAGE_TIMEOUT_MS = 25 * 60 * 1000

/** 从已安装包目录反推 npm 前缀：<prefix>/node_modules/@deepseek-ai/dsh → <prefix>；形态不符返回 ''。 */
function npmPrefixOf(installDir) {
  const dir = String(installDir || '')
  if (!dir) return ''
  const scopeDir = path.dirname(dir) // <prefix>/node_modules/@deepseek-ai（注意作用域目录还要再上一层）
  const nmDir = path.dirname(scopeDir) // <prefix>/node_modules
  return path.basename(nmDir) === 'node_modules' ? path.dirname(nmDir) : ''
}

/** 暂存根目录：与安装目录同卷（都由 installDir 反推）。 */
function stageRootOf(installDir) {
  const prefix = npmPrefixOf(installDir)
  return prefix ? path.join(prefix, STAGE_DIR_NAME) : ''
}

/**
 * 暂存/切换路径规划（纯函数）。备份目录按版本号确定性命名 —— 同一版本在任何一次调用里都必须算出
 * 同一条路径，否则"事务里记的备份路径"和"实际改名的路径"会对不上，崩溃恢复就找不到旧树了。
 * （同名的旧备份在切换前会被删掉，不会互相顶替。）
 */
function planSwapPaths(input) {
  const src = input || {}
  const installDir = String(src.installDir || '')
  const version = String(src.version || '')
  const stageRoot = stageRootOf(installDir)
  if (!stageRoot || !semver.valid(version)) return null
  const stagePrefix = path.join(stageRoot, version)
  return {
    prefix: npmPrefixOf(installDir),
    stageRoot,
    stagePrefix,
    stagePkg: path.join(stagePrefix, 'node_modules', '@deepseek-ai', 'dsh'),
    backupDir: path.join(stageRoot, 'old-' + version),
  }
}

/**
 * 预装树可用性判定（纯函数）：只有"版本对得上 + 探测跑得起来 + bin 布局没变"才允许顶上。
 * @returns {{action:'use'} | {action:'discard', reason:string}}
 */
function decideStagedInstall(input) {
  const src = input || {}
  const target = String(src.targetVersion || '')
  if (!target) return { action: 'discard', reason: 'no-target' }
  if (src.installDirExists !== true) return { action: 'discard', reason: 'no-install-dir' }
  if (src.stagedPkgExists !== true) return { action: 'discard', reason: 'staging-incomplete' }
  if (String(src.stagedVersion || '') !== target) return { action: 'discard', reason: 'staged-version-mismatch' }
  if (String(src.probeVersion || '') !== target) {
    // 探测失败分两种证据等级：确定性（树自身依赖坏了）vs 偶发（超时/spawn 失败）。
    // 前者换完整安装也一样坏，调用方必须直接拦住；后者仍可退回完整安装重试。
    return { action: 'discard', reason: src.probeBroken === true ? 'staged-tree-broken' : 'probe-failed' }
  }
  // 线上 .bin 的 shim 指向包内相对路径；bin 入口布局变了，换目录就会让 shim 失效
  if (src.installedBinLayout && String(src.stagedBinLayout || '') !== String(src.installedBinLayout)) {
    return { action: 'discard', reason: 'bin-layout-changed' }
  }
  return { action: 'use', reason: '' }
}

/**
 * 中断事务的切换恢复判定（纯函数）：按文件系统事实决定怎么收场，不猜。
 * @returns {{action:'done'|'complete'|'restore'|'intact'|'fallback', reason:string}}
 */
function decideSwapRecovery(input) {
  const src = input || {}
  const target = String(src.target || '')
  const installed = String(src.installVersion || '')
  if (target && installed === target) return { action: 'done', reason: 'swap-completed' }
  if (src.backupExists === true) {
    const usable = src.stagedPkgExists === true
      && String(src.stagedVersion || '') === target
      && String(src.probeVersion || '') === target
    return usable ? { action: 'complete', reason: 'staged-usable' } : { action: 'restore', reason: 'staged-unusable' }
  }
  // 安装目录还在（只是还没换到目标版本）→ 切换根本没开始，旧版完好，什么都别动
  if (installed) return { action: 'intact', reason: 'swap-not-started' }
  return { action: 'fallback', reason: 'install-missing' }
}

/** 过期暂存目录选择（纯函数）：只认版本号目录与 old-/rejected- 备份，其余名字一律不碰（不误删）。 */
function staleStageEntries(names, keep) {
  const k = String(keep || '')
  return (names || []).filter((n) => typeof n === 'string' && n && n !== k
    && (!!semver.valid(n) || /^(old|rejected)-/.test(n)))
}

/** 读取某个目录下的 @deepseek-ai/dsh 包信息；非本包/不可读返回 null。 */
function readPkgAt(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
    if (!pkg || pkg.name !== '@deepseek-ai/dsh') return null
    const bin = pkg.bin
    const binLayout = typeof bin === 'string'
      ? 'string:' + bin
      : (bin && typeof bin === 'object' ? Object.keys(bin).sort().map((k) => k + '=' + String(bin[k])).join(',') : '')
    const engines = pkg.engines && typeof pkg.engines.node === 'string' ? pkg.engines.node : ''
    return { version: String(pkg.version || ''), binLayout, engines }
  } catch { return null }
}

/**
 * 探测：用指定 node 跑一次 dsh --version（实测 0.14s，足够做"新树能不能跑"的门禁）。
 * 返回结构化结果：version 供门禁比较，output 是**失败证据** —— 只留空版本号无法区分
 *   a) 这棵树自身依赖坏了（换完整安装也一样坏 → 必须直接拦住），
 *   b) 这次探测偶发失败：超时 / spawn 失败（值得退回完整安装再试）。
 * 2026-11-22：0.2.3-alpha.1 就是 (a)，旧实现把证据丢掉，退回完整安装后把坏树顶上，
 * 服务起不来又被启动失败分类误判成「插件不兼容」。
 */
function probeDshVersion(nodeBin, binPath) {
  return new Promise((resolve) => {
    // 输出只留尾部 16 KiB：坏树可能刷出很长的堆栈，没必要整段进日志/内存
    const MAX_OUT = 16 * 1024
    const cap = (text) => (text.length > MAX_OUT ? text.slice(-MAX_OUT) : text)
    const done = (version, output) => resolve({ version: String(version || '').trim(), output: cap(String(output || '')) })
    if (!binPath || !fs.existsSync(binPath)) return done('', 'probe: bin not found (' + String(binPath || '') + ')')
    let child = null
    try {
      child = spawn(nodeBin || 'node', [binPath, '--version'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (err) { return done('', (err && err.message) || String(err)) }
    let out = ''
    let errOut = ''
    let timedOut = false
    let settled = false
    const t = setTimeout(() => {
      timedOut = true
      try { child.kill() } catch { /* noop */ }
      // 兜底：kill 在 Windows 上不保证立刻收尾；超时后最多再等 3 秒，绝不让探测永远悬着。
      setTimeout(() => finish(null, 'SIGKILL'), 3000)
    }, 30000)
    const finish = (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(t)
      // 只有"正常退出 + 无信号 + 未超时 + stdout 首行是合法版本号"才算探测成功。
      // 非零退出/超时即使 stdout 里碰巧有版本字样也不能放行 —— 那说明进程后来还是死了。
      const firstLine = String(out).trim().split(/\r?\n/u)[0].trim()
      const ok = code === 0 && !signal && !timedOut && semver.valid(firstLine) !== null
      const output = [
        out,
        errOut,
        timedOut ? 'probe timed out after 30s' : '',
        code !== 0 ? 'probe exited with code ' + String(code) + (signal ? ' (signal ' + signal + ')' : '') : '',
      ].filter(Boolean).join('\n')
      done(ok ? firstLine : '', output)
    }
    child.stdout.on('data', (d) => { out = cap(out + String(d)) })
    child.stderr.on('data', (d) => { errOut = cap(errOut + String(d)) })
    child.on('error', (err) => { clearTimeout(t); if (!settled) { settled = true; done('', (err && err.message) || String(err)) } })
    // 等 close 才能保证 stdout/stderr 已收齐（exit 只表示进程结束，管道里的数据可能还在路上）。
    // exit 之后再挂一个很短的兜底：极端情况下 close 迟迟不来，也不能让探测永远悬着。
    child.on('close', (code, signal) => finish(code, signal))
    child.on('exit', (code, signal) => setTimeout(() => finish(code, signal), 250))
  })
}

/**
 * 探测输出是否证明安装树**自身**跑不起来（纯函数，便于单测）。
 * 只认"模块解析 / 导出缺失"这类确定性错误：超时、spawn 失败不在此列 ——
 * 它们可能只是这次环境抖动，完整安装值得再试一次。
 */
function probeIndicatesBrokenTree(output) {
  const text = String(output || '')
  return /does not provide an export named|ERR_MODULE_NOT_FOUND|Cannot find package|ERR_PACKAGE_PATH_NOT_EXPORTED|ERR_UNSUPPORTED_DIR_IMPORT/iu.test(text)
}

/** 把探测输出压成一条可放进通知/日志/错误框的证据（优先挑出模块解析那一行）。 */
function probeFailureDetail(output) {
  const lines = String(output || '').split(/\r?\n/u).map((line) => line.trim()).filter(Boolean)
  const hit = lines.find((line) => /does not provide an export named|ERR_[A-Z_]+|Cannot find package/iu.test(line))
  return String(hit || lines[0] || '').slice(0, 200)
}

/**
 * 删除整棵安装树（10 万+ 文件 / 1.4 GB）只能异步：fs.rmSync 在 Electron 主线程上同步跑完，
 * 期间窗口不响应任何点击（Windows 直接标"未响应"）。证据：2026-11-22 12:47:05 拒绝一棵预装树，
 * 12:47:59 才打出下一条日志 —— 中间 54 秒全耗在同步删除上。
 * fs.promises.rm 把逐个文件的删除交给线程池与事件循环：一样慢，但界面不卡死。
 * @returns {Promise<void>} 失败只记日志（清理是尽力而为，删不掉下次再删）
 */
function removeTree(target, note) {
  if (!target) return Promise.resolve()
  return fs.promises.rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
    .catch((err) => log(`dsh-update: 清理失败（${note || target}）：${(err && err.message) || String(err)}`))
}

// 清理串行化："已是最新"的顺手清场与后台预装的清场可能同时发生，并发删除会让后一轮把前一轮
// 刚建好的暂存目录一起删掉 —— 排队执行，顺序确定（预装建目录前也会先等这条链收场）。
let cleanupChain = Promise.resolve()

/** 清理暂存目录：删掉 keep 之外的版本目录与 old-/rejected- 备份，返回删掉的名字（异步）。 */
function cleanupStage(stageRoot, keep, keepExtra = []) {
  const task = cleanupChain.then(() => cleanupStageNow(stageRoot, keep, keepExtra))
  cleanupChain = task.then(() => {}, () => {})
  return task
}

async function cleanupStageNow(stageRoot, keep, keepExtra) {
  if (!stageRoot) return []
  let names = []
  try { names = await fs.promises.readdir(stageRoot) } catch { return [] }
  const removed = []
  const keepSet = new Set([String(keep || ''), ...(Array.isArray(keepExtra) ? keepExtra : []).map(String)].filter(Boolean))
  for (const name of staleStageEntries(names, '')) {
    if (keepSet.has(name)) continue // 事务/回退凭据不能当过期物删掉
    try {
      await fs.promises.rm(path.join(stageRoot, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
      removed.push(name)
    } catch { /* 删不掉下次再删 */ }
  }
  return removed
}

/** 未完成事务里记着的暂存/备份目录名：清理时必须保留（否则人工退路被自己删掉）。 */
function transactionKeepNames() {
  try {
    const st = readUpdateState()
    if (!st) return []
    const names = []
    const backupDir = String(st.backupDir || '')
    if (backupDir) names.push(path.basename(backupDir))
    const installDir = String(st.installDir || '')
    const stagePkg = String(st.stagePkg || '')
    const stageRoot = installDir ? stageRootOf(installDir) : ''
    if (stageRoot && stagePkg) {
      const first = path.relative(stageRoot, stagePkg).split(path.sep)[0]
      if (first && first !== '..' && !first.startsWith('..' + path.sep)) names.push(first)
    }
    return names
  } catch { return [] }
}

/** 后台预装：把目标版本完整装进暂存 prefix 并探测确认可用。只为全局形态服务。 */
async function stageLatest(version, nodeBin, kind, installDir) {
  const epoch = channelEpoch
  // 托管形态有 env-install 自己的原子安装，npx 形态没有可切换的目录：都不走这里
  if (kind !== 'global') return { ok: false, reason: 'kind-' + (kind || 'unknown') }
  const paths = planSwapPaths({ installDir, version })
  if (!paths) return { ok: false, reason: 'no-install-dir' }
  const installed = readPkgAt(installDir)
  if (!installed) return { ok: false, reason: 'installed-pkg-unreadable' }
  try {
    await cleanupChain // 上一轮清场还在跑：先等它收场，别让它把这次要用的目录删掉
    // 清掉上次的半成品（整棵树，异步删；同步版会把窗口钉住几十秒，见 removeTree）
    await fs.promises.rm(paths.stagePrefix, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 })
    fs.mkdirSync(paths.stagePrefix, { recursive: true })
  } catch (err) {
    return { ok: false, reason: 'stage-not-writable: ' + ((err && err.message) || String(err)) }
  }
  await cleanupStage(paths.stageRoot, version) // 其他版本的暂存已过期
  let last = { ok: false, error: '未执行' }
  for (const registry of registries()) {
    // 同样不加 --prefer-offline（理由见 runGlobalUpdate 上方注释）：预装的就是"刚发布的新版本"，
    // 依赖元数据必须重新校验，否则会拿上一版的依赖列表在解析阶段报 notarget。
    const args = ['install', '-g', '--prefix', paths.stagePrefix, `@deepseek-ai/dsh@${version}`, '--no-audit', '--no-fund']
    if (registry) args.push('--registry', registry)
    last = await runNpm(args, { nodeBin, timeoutMs: STAGE_TIMEOUT_MS, mutation: true })
    if (last.ok) { noteRegistryOk(registry); break }
    log(`dsh-update: stage install failed (registry=${registry || '默认'}): ${last.error}`)
  }
  if (!last.ok) {
    await removeTree(paths.stagePrefix, '预装失败留下的半成品')
    return { ok: false, reason: last.error || 'npm 预装失败' }
  }
  const staged = readPkgAt(paths.stagePkg)
  const probe = staged ? await probeDshVersion(nodeBin, path.join(paths.stagePkg, 'lib', 'bin.js')) : { version: '', output: '' }
  const probeBroken = probeIndicatesBrokenTree(probe.output)
  const decided = decideStagedInstall({
    targetVersion: version,
    installDirExists: fs.existsSync(installDir),
    stagedPkgExists: !!staged,
    stagedVersion: staged ? staged.version : '',
    probeVersion: probe.version,
    probeBroken,
    stagedBinLayout: staged ? staged.binLayout : '',
    installedBinLayout: installed.binLayout,
  })
  if (decided.action !== 'use') {
    if (epoch !== channelEpoch) {
      await removeTree(paths.stagePrefix, '渠道已切换，清理过期预装树')
      return { ok: false, reason: 'channel-changed' }
    }
    if (decided.reason === 'staged-tree-broken') {
      stageBlock = { version, detail: probeFailureDetail(probe.output) }
      log(`dsh-update: target v${version} 的安装树自身无法运行，已阻止升级：${stageBlock.detail}`)
      setState({}) // 立刻推送：界面要马上收起"更新到 vX"，而不是等下一次状态变化
    } else if (stageBlock && stageBlock.version === version) {
      stageBlock = null // 这轮不再是确定性证据：别拿旧结论拦住重试
    }
    log(decided.reason === 'staged-tree-broken'
      ? `dsh-update: staged tree rejected (${decided.reason})：该版本安装树自身无法运行，点击更新将被拦截`
      : `dsh-update: staged tree rejected (${decided.reason})：退回完整安装路径`)
    await removeTree(paths.stagePrefix, '被拒绝的预装树')
    return { ok: false, reason: decided.reason }
  }
  if (epoch !== channelEpoch) {
    await removeTree(paths.stagePrefix, '渠道已切换，丢弃旧渠道预装树')
    return { ok: false, reason: 'channel-changed' }
  }
  stageBlock = null
  staging = {
    version,
    installDir,
    stagePkg: paths.stagePkg,
    stagePrefix: paths.stagePrefix,
    stageRoot: paths.stageRoot,
    binPath: path.join(paths.stagePkg, 'lib', 'bin.js'),
  }
  log(`dsh-update: staged v${version} ready（点击更新只需改名切换）：${paths.stagePkg}`)
  setState({ prewarmed: true, staged: true, stageVersion: version })
  return { ok: true, version }
}

/**
 * 改名切换：旧树让位 → 预装树顶上 → 探测。任一步失败都把旧树改回来（旧版完好是最低要求）。
 * 调用方必须已经停掉服务：Windows 上跑着的进程会锁住文件，改名会失败。
 */
async function swapStagedInto(input) {
  const src = input || {}
  const installDir = String(src.installDir || '')
  const version = String(src.version || '')
  const nodeBin = src.nodeBin || 'node'
  const info = src.info || staging // info 可注入：测试用真实目录演练切换，不依赖后台预装
  if (!info || !version || info.version !== version || info.installDir !== installDir) return { ok: false, reason: 'no-staged-tree' }
  const paths = planSwapPaths({ installDir, version })
  if (!paths) return { ok: false, reason: 'no-install-dir' }
  // 顶上之前再判一次（预装到现在之间磁盘上可能被别的东西改过）
  const installed = readPkgAt(installDir)
  const staged = readPkgAt(paths.stagePkg)
  const probe = staged ? await probeDshVersion(nodeBin, path.join(paths.stagePkg, 'lib', 'bin.js')) : { version: '', output: '' }
  const probeBroken = probeIndicatesBrokenTree(probe.output)
  const decided = decideStagedInstall({
    targetVersion: version,
    installDirExists: fs.existsSync(installDir),
    stagedPkgExists: !!staged,
    stagedVersion: staged ? staged.version : '',
    probeVersion: probe.version,
    probeBroken,
    stagedBinLayout: staged ? staged.binLayout : '',
    installedBinLayout: installed ? installed.binLayout : '',
  })
  if (decided.action !== 'use') {
    staging = null
    if (decided.reason === 'staged-tree-broken') {
      stageBlock = { version, detail: probeFailureDetail(probe.output) }
      setState({ staged: false, stageVersion: '' }) // 与 stageBlock 同一次推送
      return { ok: false, reason: decided.reason, detail: stageBlock.detail }
    }
    setState({ staged: false, stageVersion: '' })
    return { ok: false, reason: decided.reason }
  }
  // 记事务（含切换路径）必须在第一次改名之前落盘：崩在两次改名之间时安装目录会短暂不存在，
  // recoverInterruptedUpdate 全靠这份凭据把旧树改名回来。
  const txOk = writeUpdateState({
    kind: 'global',
    from: String(src.from || ''),
    to: version,
    phase: 'start',
    swap: true,
    installDir,
    stagePkg: paths.stagePkg,
    stagePrefix: paths.stagePrefix,
    backupDir: paths.backupDir,
  })
  if (!txOk) return { ok: false, reason: 'tx-state-unwritable' }
  const t0 = Date.now()
  try {
    await removeTree(paths.backupDir, '上一次切换留下的备份') // 旧备份也是整棵树：异步删
    fs.renameSync(installDir, paths.backupDir) // 旧树让位（同卷改名，O(1)）
  } catch (err) {
    const message = (err && err.message) || String(err)
    // 占用类失败要单独成类：调用方据此 fail-closed，不再退 npm（同一把锁，白跑一遍）
    const busy = isBusyFailure({ ok: false, error: message })
    return { ok: false, reason: (busy ? 'install-dir-busy: ' : 'rename-out-failed: ') + message }
  }
  try {
    fs.renameSync(paths.stagePkg, installDir) // 预装树顶上（同卷改名，O(1)）
  } catch (err) {
    try { fs.renameSync(paths.backupDir, installDir) } catch { /* 连回退改名也失败：留给 recoverInterruptedUpdate 按事务状态修 */ }
    return { ok: false, reason: 'rename-in-failed: ' + ((err && err.message) || String(err)) }
  }
  // 改名成功 ≠ 新树能跑：立刻探测，不过就把旧树改回来
  const after = await probeDshVersion(nodeBin, path.join(installDir, 'lib', 'bin.js'))
  if (after.version !== version) {
    const back = await restoreSwap({ installDir, backupDir: paths.backupDir }, nodeBin)
    log(`dsh-update: post-swap probe failed (${after.version || '空'})，改名回退 ${back.ok ? 'ok' : 'failed'}`)
    return { ok: false, reason: 'post-swap-probe-failed' }
  }
  staging = null
  setState({ staged: false, stageVersion: '' })
  return { ok: true, ms: Date.now() - t0, installDir, backupDir: paths.backupDir, stageRoot: paths.stageRoot, installVersion: version }
}

/** 切换回退：新树退回暂存目录（保留现场供诊断），旧树改名回原位。 */
async function restoreSwap(state, nodeBin) {
  const installDir = state && state.installDir
  const backupDir = state && state.backupDir
  if (!installDir || !backupDir) return { ok: false, error: '缺少切换路径' }
  const rejected = path.join(path.dirname(backupDir), 'rejected-' + Date.now())
  try {
    // 恢复路径要自己保证落点存在：崩在两次改名之间时，作用域目录也可能一起没了
    fs.mkdirSync(path.dirname(installDir), { recursive: true })
    if (fs.existsSync(installDir)) fs.renameSync(installDir, rejected)
  } catch (err) { return { ok: false, error: (err && err.message) || String(err) } }
  try {
    fs.renameSync(backupDir, installDir)
  } catch (err) { return { ok: false, error: (err && err.message) || String(err) } }
  const probed = await probeDshVersion(nodeBin || 'node', path.join(installDir, 'lib', 'bin.js'))
  // 改名成功 ≠ 恢复出来的树能跑：探测不出来就如实失败，让调用方保留事务、下次启动再处理，
  // 绝不把"空版本"当成回滚成功去发通知。
  if (!probed.version) return { ok: false, error: '恢复出来的旧树不可用（版本探测失败）', version: '', rejected }
  return { ok: true, version: probed.version, rejected }
}

/** 切换成功后的收尾：删掉旧树备份与暂存残留（正在预装的那份不能碰）。 */
async function finalizeSwap(state) {
  if (!state || !state.installDir) return
  await removeTree(state.backupDir, '旧树备份') // 旧树也是整棵安装（10 万+ 文件）：异步删
  // 删备份可能花几分钟，期间新一轮预装可能已经开工：按「当前预装版本」保留，别把它当过期物删掉
  if (!warming) await cleanupStage(state.stageRoot, staging ? staging.version : '')
}

// ---------- 后台就绪（发现新版本后执行，纯尽力而为，失败静默） ----------
// 全局形态：预装一整套可切换的安装树（见上节）——点击更新只剩改名 + 重启服务；
// 预装失败退回旧的"灌 npm 缓存"路径，行为与从前一致。
// 托管/npx 形态：仍只预热缓存（托管有 env-install 自己的原子安装，npx 没有可切换的目录）。
async function warmLatest(latest, nodeBin, kind, installDir) {
  if (warming) return warming
  const epoch = channelEpoch
  warming = (async () => {
    try {
      if (kind === 'global' && installDir) {
        const r = await stageLatest(latest, nodeBin, kind, installDir)
        if (r.ok || epoch !== channelEpoch) return
        // 缓存已经热过就别重复灌一遍（每次检查都会重试预装，失败原因通常不在缓存上）
        if (state.prewarmed) return
        log('dsh-update: staging unavailable (' + r.reason + ')，退回缓存预热')
      }
      if (kind === 'npx') {
        await runNpxWarm(latest, nodeBin)
      } else {
        // managed / global 兜底：临时目录完整安装（--ignore-scripts 只拉包不跑构建），npm 共享缓存被灌满全依赖树
        const tmp = path.join(os.tmpdir(), 'dshl-dsh-warm')
        fs.mkdirSync(tmp, { recursive: true })
        let ok = false
        for (const registry of registries()) {
          if (epoch !== channelEpoch) return
          const args = ['install', '--prefix', tmp, `@deepseek-ai/dsh@${latest}`, '--ignore-scripts', '--no-audit', '--no-fund']
          if (registry) args.push('--registry', registry)
          const r = await runNpm(args, { nodeBin, timeoutMs: 15 * 60 * 1000, mutation: true })
          if (r.ok) { ok = true; break }
          log(`dsh-update: warm failed (registry=${registry || '默认'}): ${r.error}`)
        }
        if (!ok) throw new Error('npm 预热失败')
      }
      if (epoch !== channelEpoch) return
      log(`dsh-update: warm cached v${latest} (kind=${kind})`)
      setState({ prewarmed: true })
    } catch (err) {
      log('dsh-update: warm error: ' + (err && err.message ? err.message : String(err)))
      if (epoch === channelEpoch) setState({ prewarmed: false })
    } finally {
      warming = null
    }
  })()
  return warming
}

function waitForJob() {
  return new Promise((resolve) => {
    const t0 = Date.now()
    const iv = setInterval(() => {
      const snap = envInstall.getJob()
      const status = snap && snap.job && snap.job.status
      if (status && status !== 'running') { clearInterval(iv); resolve(status) }
      if (Date.now() - t0 > JOB_WAIT_TIMEOUT_MS) { clearInterval(iv); resolve('timeout') }
    }, 2000)
  })
}

// ---------- 检测（静默，只提示不更新） ----------

// 手动点击的"接单回执"：所有不真正开始检查的分支都要留痕 ——
// 否则日志里"没点"和"点了被吞"长得一模一样，用户反馈"点了没反应"时只能靠猜。
function isManualCheck(reason, force) {
  return reason === 'manual' && force === true
}

function secondsSince(t0) {
  const started = Number(t0) || 0
  return started > 0 ? Math.max(0, Math.round((Date.now() - started) / 1000)) : 0
}

// 检查收尾：复位在途标记，并把"在途期间被吞掉的手动点击"补上。
// 只有本轮静默收场（idle）时才补查：此时界面上没有任何结果，不补就等于这次点击永远没发生。
function finishCheck(staleChannel = false) {
  checking = false
  checkingSince = 0
  if (checkTimer) { clearTimeout(checkTimer); checkTimer = null }
  if (!manualQueued && !staleChannel) return
  manualQueued = false
  if (!staleChannel && state.status !== 'idle') {
    log(`dsh-update: 在途检查已给出结果（status=${state.status}），并入的手动点击不再补查`)
    return
  }
  log(staleChannel ? 'dsh-update: 渠道在检查期间切换，按新渠道补跑一次检查' : 'dsh-update: 在途检查静默收场（idle），补跑一次手动检查')
  setImmediate(() => { void checkOnce('manual', true) })
}

// reason: 触发原因（'startup' / 'timer' / 'manual'）；force=true 跳过最小间隔地板（主页面手动"检查更新"）
// 返回值给测试/诊断用（{ ok, joined?, skipped? }）：所有"没有真正开始检查"的分支都必须留日志，
// 尤其手动点击撞上在途检查时 —— 老写法直接 return，界面上可能等不到任何反馈。
async function checkOnce(reason, force) {
  const manual = isManualCheck(reason, force)
  if (checking) {
    // 手动点击撞上在途检查：不静默丢弃。记排队标记，等这轮结束再决定：
    //   · 它给出可见终态（已是最新/发现新版/失败）→ 这次点击算有结果，不重复查；
    //   · 它静默收场（idle，例如环境未就绪/让路）→ 补跑一次 forced 检查，保证点击一定有结果。
    if (manual) {
      manualQueued = true
      log(`dsh-update: 手动检查时已有检查在途（已进行 ${secondsSince(checkingSince)} 秒）：本次点击并入，结束后按结果决定是否补查`)
    }
    return { ok: false, joined: true }
  }
  if (updating) {
    if (manual) log('dsh-update: 手动检查未执行：DSH 正在更新中')
    return { ok: false, skipped: 'updating' }
  }
  if (!Config || !envDetect || !envInstall) {
    if (manual) log('dsh-update: 手动检查未执行：更新器尚未初始化')
    return { ok: false, skipped: 'uninitialized' }
  }
  // 用户手动安装任务进行中时不打扰（手动检查除外）
  const snap = envInstall.getJob()
  if (!force && snap && snap.job && snap.job.status === 'running') {
    log('dsh-update: install job in progress, check skipped')
    return { ok: false, skipped: 'install-job' }
  }
  const now = Date.now()
  const sinceLastCheck = now - (Number(Config.dshUpdateCheckedAt) || 0)
  if (!force && sinceLastCheck < CHECK_MIN_GAP_MS) {
    // 被地板挡掉的那次要留痕：否则日志里"没查"和"查了说没事"长得一模一样，检查频率只能靠猜
    log(`dsh-update: 距上次检查 ${Math.round(sinceLastCheck / 60000)} 分钟（地板 ${CHECK_MIN_GAP_MS / 60000} 分钟），本次 ${reason || 'startup'} 检查跳过`)
    return { ok: false, skipped: 'floor' }
  }
  const epoch = channelEpoch
  if (manual) log(`dsh-update: 手动检查开始（渠道 ${channelOf()}）`)
  checking = true
  checkingSince = now
  setState({ status: 'checking' })
  // 看门狗：npm/网络挂死时不能让 checking 永久占着（否则之后所有点击都被开头的 if (checking) 吞掉）。
  // 超时后主动收尾给可读错误；body 还挂在 await 上，用 timedOut 标记拦住它后续的 setState。
  let timedOut = false
  checkTimer = setTimeout(() => {
    if (timedOut) return
    timedOut = true
    const seconds = Math.round(checkTimeoutMs / 1000)
    log(`dsh-update: 检查超时（${seconds} 秒），本轮结束并复位检查状态`)
    setState(force
      ? { status: 'error', error: `检查超时：${seconds} 秒内没有取回结果（npm 或网络无响应）` }
      : { status: 'idle' })
    finishCheck(epoch !== channelEpoch)
  }, checkTimeoutMs)
  try {
    const report = await envDetect.detectEnv(false)
    if (timedOut || epoch !== channelEpoch) return
    if (!report || !report.plan) {
      log('dsh-update: environment not ready, check skipped')
      setState(force ? { status: 'error', error: '运行环境未就绪，无法检查 DSH 更新', nodeBlocked: false } : { status: 'idle' })
      return
    }
    const plan = report.plan
    const current = plan.dshVersion || ''
    if (!current) {
      log('dsh-update: installed version unknown, check skipped')
      setState(force ? { status: 'error', error: '已安装的 DSH 版本未知，无法检查', nodeBlocked: false } : { status: 'idle' })
      return
    }
    const latest = await fetchLatest(plan.nodeCmd)
    if (timedOut || epoch !== channelEpoch) return
    // 记的是"上次尝试"而不是"上次成功"：写在判空之前，取版本失败也落盘。
    // 这样离线时反复重启启动器不会每次都去等两个源各 90 秒；失败的重试机会落在地板到期后的下一次
    // 启动检查或下一个周期 tick 上（alpha 1 小时 / latest 6 小时；把这次写入挪到判空之后会拆掉地板的这层保护）。
    Config.dshUpdateCheckedAt = now
    try { saveConfig() } catch { /* noop */ }
    if (!latest) {
      // 有安装在跑 → 本轮让路：保持 idle，不报错（下一个周期，或安装结束后自然会有结果）
      if (lastFetchBusy) {
        log('dsh-update: 有 npm 安装在跑，本轮检查跳过（不算失败）')
        setState({ status: 'idle' })
        return
      }
      log('dsh-update: fetch latest failed, check aborted')
      setState(force ? { status: 'error', error: '检查失败：' + (lastFetchError || '无法获取最新版本（网络错误）'), nodeBlocked: false } : { status: 'idle' })
      return
    }
    // prevLatest 必须在 setState 之前取：setState 之后 state.latest 已经是新版本，
    // 再比就成了死比较（恒为 false），prewarmed 永远停在 true，新版本再也不会被预热。
    const prevLatest = state.latest
    setState({ current, latest: latest.version, kind: plan.kind, latestChannel: latest.channel || channelOf(), latestTag: latest.tag || '' })
    const installDir = (report.dsh && report.dsh.dir) || ''
    if (semver.gt(latest.version, current, { includePrerelease: true })) {
      log(`dsh-update: new version v${latest.version} available (current v${current}, kind=${plan.kind}, channel=${latest.channel || channelOf()}, tag=${latest.tag || '?'}, reason=${reason || 'timer'})`)
      const newVersionSeen = prevLatest !== latest.version
      // 换了目标版本：上一版的预装树作废（暂存目录名就是版本号，stageLatest 会自己清场），
      // "目标版本自身不可用"的结论也只对旧版本成立，必须一起清掉。
      if (newVersionSeen) { staging = null; stageBlock = null; clearTargetRequirement() }
      setState(Object.assign({ status: 'available', nodeBlocked: false }, newVersionSeen ? { prewarmed: false, staged: false, stageVersion: '' } : {}))
      // 目标版本的 Node 要求：后台取一次（预装就绪后优先读本地包），供环境页提前显示 Node 升级入口。
      // 不阻塞检查本身；失败就等用户点更新时再判（预检仍会兜底）。
      void recordTargetRequirementFrom(latest.version, plan.nodeCmd)
      // 后台就绪（不阻塞检测）：全局形态预装一整套可切换的安装树，点击"立即更新"时只剩改名 + 重启服务。
      // 仅缓存预热过（prewarmed 但没 staged）时也再试一次预装——预装失败过不该永久放弃。
      if (!state.prewarmed || (plan.kind === 'global' && installDir && !state.staged)) {
        void warmLatest(latest.version, plan.nodeCmd, plan.kind, installDir)
      }
      // 手动检查不弹通知（控制台行内已有提示）；自动检查按版本跨重启去重：同一版本只提醒一次。
      // 通知里不给耗时承诺：点击那一刻的耗时取决于预装是否已完成，具体秒数在按钮 tooltip 上按状态给。
      if (reason !== 'manual') {
        const claimed = claimAvailableNotice ? claimAvailableNotice(latest.version) : lastNotifiedVersion !== latest.version
        if (claimed) {
          lastNotifiedVersion = latest.version
          notify('DeepSeek Harness', plan.kind === 'source'
            ? `新版本 v${latest.version} 可用：当前为源码安装，请打开DSHL 控制台点"手动更新"（git pull && pnpm run build）`
            : `新版本 v${latest.version} 可用：点右上角「有更新」或控制台「立即更新」即可升级（会重启服务，进行中的对话会中断）`)
        }
      }
    } else {
      log(`dsh-update: v${current} 已是最新（latest v${latest.version}）`)
      clearTargetRequirement()
      setState({ status: 'up-to-date', nodeBlocked: false })
      // 已是最新：暂存目录里剩下的都是过期物（含切换失败留下的 rejected-*），顺手清掉。
      // 正在预装时不动（那份还在写盘，删了只会让本次预装白跑）；未完成事务记着的树必须保留。
      if (!warming) void cleanupStage(stageRootOf(installDir), '', transactionKeepNames())
    }
  } catch (err) {
    if (timedOut || epoch !== channelEpoch) return
    log('dsh-update: check failed: ' + (err && err.message ? err.message : String(err)))
    // nodeBlocked 必须显式复位：上一轮"目标要求更高 Node"的拦截结论不适用于一次网络失败，
    // 否则按钮会继续显示「打开运行环境」，而错误原因其实是"检查失败"。
    setState(force ? { status: 'error', error: err && err.message ? err.message : String(err), nodeBlocked: false } : { status: 'idle' })
  } finally {
    if (!timedOut) finishCheck(epoch !== channelEpoch)
  }
}

// ---------- 更新（仅用户点击触发；失败旧版不动、服务拉回） ----------

// opts.assumeWasRunning：串行流程（升级 Node → 更新 DSH）里服务已被 Node 安装停掉了，
// 但用户起点是"服务在运行"；更新完成后必须按"原本在运行"处理（拉起服务、重载页面），
// 不能在中间先起一次服务再停第二次。
async function updateNow(opts = {}) {
  if (updating) return
  if (state.status !== 'available' && state.status !== 'error') {
    log(`dsh-update: updateNow ignored (status=${state.status})`)
    return
  }
  updating = true
  rollbackUsed = false // 每个更新周期最多一次回滚
  let txInfo = null // 事务信息（catch 里写终态用：区分"失败"与"被中断"）
  let swapState = null // catch 同样需要判断是否已经切换目录
  let brokenDetail = '' // 完整安装后探测到"这棵树自身跑不起来"的证据（有值时跳过启动，直接走回滚）
  setState({ status: 'updating', error: '', nodeBlocked: false, startedAt: Date.now() })
  setUpdatePhase(0, '正在检查目标版本与运行环境…')
  try {
    const report = await envDetect.detectEnv(false)
    if (!report || !report.plan) throw new Error('运行环境未就绪，无法更新')
    const plan = report.plan
    const latest = state.latest || ''
    const fromVersion = plan.dshVersion || ''
    // 准入判定必须在写更新事务状态之前：被拦下就不能留下 phase:'start'，
    // 否则下次启动会被 recoverInterruptedUpdate 当成"未完成的更新"重装一遍。
    const gate = decideUpdateTarget({
      target: latest,
      installed: fromVersion,
      targetChannel: state.latestChannel || '',
      currentChannel: channelOf(),
      userChoseChannel: userSwitchedChannel !== '' && userSwitchedChannel === channelOf(),
    })
    if (gate.action === 'block') {
      log(`dsh-update: update blocked (${gate.code}): ${gate.reason}`)
      emitLifecycle('update.dsh', { step: 'blocked', reason: gate.code, from: fromVersion, to: latest })
      setState({ status: 'error', error: gate.reason, nodeBlocked: false })
      return
    }
    // 非升级（用户显式切渠道导致的版本号下降）也要在通知里说清楚，绝不静默
    const nonUpgrade = gate.nonUpgrade === true
    if (nonUpgrade) log(`dsh-update: non-upgrade install allowed by explicit channel choice (v${fromVersion} → v${latest})`)
    // 后台预装可能还在写盘：先等它收场，再决定更新路径。用户点得快时 staging 还是 null，
    // 直接走完整安装会白装一遍（预装马上会给出同一棵坏树的结论），还会先把服务停掉。
    if (warming) {
      log('dsh-update: 等待在途预装完成后再决定更新路径')
      setUpdatePhase(0, '正在等待后台预装完成…')
      try { await warming } catch { /* warmLatest 自己吞错，这里只等它收场 */ }
    }
    // 预装探测已证明目标版本的安装树自身跑不起来（确定性证据）：完整安装装出来的还是同一棵树。
    // 必须在这里拦住 —— 一旦停服并换上坏树，用户会先看到"插件不兼容"的误导页，再经历一次回滚。
    // 放在停服之前：失败时服务保持原样，连中断都没有。
    if (stageBlock && stageBlock.version === latest) {
      const reason = `新版本 v${latest} 的安装包在本机无法运行（${stageBlock.detail || '依赖导出缺失'}）。`
        + '可能是该版本发布包有问题，也可能是本次预装不完整；禁用或卸载插件都无效。'
        + `已取消升级，${fromVersion ? `当前 v${fromVersion} 未改动` : '当前版本未改动'}；可稍后重试检查更新。`
      log('dsh-update: update blocked (target-broken): ' + reason)
      emitLifecycle('update.dsh', { step: 'blocked', reason: 'target-broken', from: fromVersion, to: latest })
      setState({ status: 'error', error: reason, nodeBlocked: false })
      return
    }
    // 在任何更新事务/包文件写入前完成停服；失败保持旧版，不留下待修复事务。
    if (!['managed', 'global', 'npx'].includes(plan.kind)) {
      throw new Error(plan.kind === 'source'
        ? '源码安装请手动更新：git pull && pnpm run build（启动器不自动修改源码仓库）'
        : `当前安装形态（${plan.kind}）不支持更新`)
    }
    // 目标版本对 Node 的要求：必须在停服/安装前判。
    // 不满足就不制造一次"停服 → 装上 → 起不来 → 回滚"的循环；同时把要求记下来，
    // 让环境页出现对应的 Node 升级入口（回滚后只看旧 DSH 的话，这个入口永远不会出现）。
    const targetEngines = readStagedEngines(latest) || await fetchTargetEngines(latest, plan.nodeCmd)
    const nodeVersion = (report.node && report.node.version) || ''
    const nodeBlock = targetNodeBlockOf({
      nodeVersion,
      // 目标大版本策略只约束"升级"；用户显式切渠道降级/重装时，不应被 Node 26 策略挡住。
      targetMajor: nonUpgrade ? 0 : (Config && Config.nodeMajor),
      engines: targetEngines,
    })
    if (nodeBlock) {
      if (targetEngines) rememberTargetRequirement(latest, targetEngines)
      const need = nodeBlock.reason === 'major-below-target'
        ? `Node.js ${Config.nodeMajor} LTS`
        : (targetEngines ? `Node.js ${targetEngines}` : '更新版本的 Node.js')
      const reason = `新版本 v${latest} 要求 ${need}，本机是 v${nodeBlock.nodeVersion || '未知'}。`
        + `已取消升级，${fromVersion ? `当前 v${fromVersion} 未改动` : '当前版本未改动'}；`
        // 有 dshl 能执行的升级入口才让用户去环境页；nvm/Scoop/自定义 nodePath 等由用户自己管理，
        // 不能把用户导向一个"没有入口"的页面（界面承诺必须与真实存在的动作一致）。
        + (report.nodeUpgrade
          ? '请先在控制台「运行环境」页升级 Node.js 后重试。'
          : '本机 Node.js 由其他方式管理（版本管理器或自定义路径），请先升级到 Node.js ' + Config.nodeMajor + ' LTS 后重试。')
      log('dsh-update: update blocked (target-node): ' + reason)
      emitLifecycle('update.dsh', { step: 'blocked', reason: 'target-node', from: fromVersion, to: latest })
      setState({ status: 'error', error: reason, nodeBlocked: true })
      return
    }
    const svc = getServerState ? getServerState() : { running: false }
    const serviceUp = !!(svc.running || svc.starting || svc.settling) // 被取消的启动请求在更新后也应恢复
    // 串行流程里服务已在 Node 安装前停掉：用 assumeWasRunning 保留"更新后要拉起"的语义，
    // 但停服动作只看真实状态，不对已停的服务重复调用 stopService。
    const wasRunning = serviceUp || opts.assumeWasRunning === true
    setUpdatePhase(1, wasRunning ? '正在停止 DSH 服务…' : '服务未运行，跳过停止')
    if (serviceUp || svc.stopping || svc.settling || svc.starting) {
      log('dsh-update: stopping service before update')
      if (typeof stopService !== 'function' || await stopService() !== true) {
        throw new Error('更新已暂停：服务尚未确认停止，请稍候重试')
      }
    }
    // 更新事务状态：写入"从哪来"（回滚依据）
    try { writeUpdateState({ kind: plan.kind, from: fromVersion, to: latest, phase: 'start' }) } catch { /* noop */ }
    txInfo = { kind: plan.kind, from: fromVersion, to: latest }
    emitLifecycle('update.dsh', { step: 'start', from: fromVersion, to: latest, kind: plan.kind })
    setUpdatePhase(2, plan.kind === 'global' ? '正在写入新版本文件…' : '正在安装新版本…')
    let globalRootForRollback = ''

    if (plan.kind === 'managed') {
      // 托管形态：更新走统一引擎（内部优先全局 npm，失败回退托管），失败旧版不动
      if (loadWebTabs) loadWebTabs('update') // 页面切"正在更新…"说明页，避免更新期间白屏
      try {
        if (markProgress) markProgress('install')
        setUpdatePhase(2, '正在安装新版本（统一安装引擎）…')
        envInstall.startInstall(['dsh'], { dshVersion: latest, autoUpdate: true, silent: true })
        const status = await waitForJob()
        if (status !== 'done') throw new Error(`更新任务未完成（${status}）`)
      } catch (err) {
        log(`dsh-update: managed update failed: ${err.message}`)
        if (wasRunning) {
          try { await startService() } catch { /* noop */ } // 旧版完好，直接拉回
          if (reloadWebTabs) reloadWebTabs() // 强制重载，把白屏/说明页拉回旧版页面
        }
        setState({ status: 'error', error: err.message })
        return
      }
      // 成功：安装引擎 onDone 已接好"重新探测 + 启动服务"。这里不再直接宣告成功——统一落到下面的
      // 共享校验块（服务是否真的起来、跑起来的版本是否等于目标），否则"装上了但起不来/版本没换"
      // 也会报"已更新"。
    }

    if (plan.kind === 'global') {
      // 全局 npm：必须先停服务再更新（npm update -g 会在服务运行中替换包文件，
      // 旧进程+新文件会触发 DSH HMR 导致页面白屏且无自愈路径）；
      // 更新期间窗口显示"正在更新…"说明页（带进度条），完成后强制重载为新版页面
      if (loadWebTabs) loadWebTabs('update')
      const globalRoot = await envInstall.resolveGlobalRoot(plan.nodeCmd)
      globalRootForRollback = globalRoot
      if (markProgress) markProgress('install')
      // 首选：把后台预装好的整棵树改名顶上（实测 0.04s，替掉 40s 的解包落盘）
      const installDir = (report.dsh && report.dsh.dir) || ''
      // 停服务只管住我们启动的那一代；被孤儿化的常驻 helper 仍锁着整棵旧树（dsh-cua-windows --shared-server 就是）。
      // 按可执行文件路径清一遍，清不掉就 fail-closed —— 带着占用去改名/重装只会得到一句 EBUSY。
      const clearHolders = typeof clearInstallDirHolders === 'function' ? clearInstallDirHolders : async () => ({ ok: true, remaining: [] })
      const held = await clearHolders(installDir)
      if (!held.ok) {
        // 失败前把旧版服务拉回来：文件一个都没动过，没理由让用户面对一个停着的服务
        if (wasRunning) {
          try { await startService() } catch { /* noop */ }
          if (reloadWebTabs) reloadWebTabs()
        }
        const describe = typeof busyHoldersText === 'function' ? busyHoldersText : () => '旧版本安装目录仍被进程占用'
        const current = fromVersion ? '当前 v' + fromVersion + ' 未改动' : '当前版本未改动'
        throw new Error(describe(held.remaining) + '；已取消升级，' + current + '；关闭这些进程后重试')
      }
      const stagedReady = !!(staging && staging.version === latest)
      setUpdatePhase(2, stagedReady
        ? '正在切换到已预装的安装包（秒级）…'
        : '预装不可用，正在通过 npm 安装新版本（约 1–2 分钟）…')
      const sw = await swapStagedInto({ nodeBin: plan.nodeCmd, installDir, version: latest, from: fromVersion })
      if (sw.ok) {
        swapState = sw
        log(`dsh-update: staged swap ok in ${sw.ms}ms（备份保留至校验/回滚结束）：${sw.backupDir}`)
      } else if (sw.reason === 'staged-tree-broken') {
        // 与上面的预装期拦截同一判据的兜底（预装树在点击前一刻被改坏 / 结论被并发清掉）。
        // 完整安装只会装出同一棵坏树，所以直接收场，并把刚才为更新停掉的服务拉回旧版。
        if (wasRunning) {
          try { await startService() } catch { /* noop */ }
          if (reloadWebTabs) reloadWebTabs()
        }
        throw new Error(`新版本 v${latest} 的安装包在本机无法运行（${sw.detail || '依赖导出缺失'}）：`
          + '可能是该版本发布包有问题，也可能是本次预装不完整；禁用或卸载插件都无效。'
          + '已取消升级，当前版本未改动；可稍后重试检查更新')
      } else if (String(sw.reason || '').startsWith('install-dir-busy')) {
        // 已清过一轮仍被占用：多半是拒绝结束的进程（权限不足）或非 exe 持有者。fail-closed，不再白跑 npm。
        if (wasRunning) {
          try { await startService() } catch { /* noop */ }
          if (reloadWebTabs) reloadWebTabs()
        }
        throw new Error('旧版本安装目录仍被占用（已完成一轮清理，可能权限不足或存在非可执行文件句柄）；'
          + '已取消升级，当前版本未改动；关闭占用进程后重试')
      } else {
        // 没有预装树（用户点得太快 / 预装失败 / 被渠道切换作废）→ 退回完整安装，行为与从前一致
        if (sw.reason !== 'no-staged-tree') log('dsh-update: staged swap unavailable (' + sw.reason + ')，改用 npm install -g')
        setUpdatePhase(2, '正在通过 npm 安装新版本（约 1–2 分钟，请勿关闭启动器）…')
        const r = await runGlobalUpdate(plan.nodeCmd, globalRoot, latest)
        if (!r.ok) {
          if (wasRunning) {
            try { await startService() } catch { /* noop */ } // 旧版完好，直接拉回
            if (reloadWebTabs) reloadWebTabs()
          }
          throw new Error(r.error)
        }
        // 完整安装同样可能装出一棵自身跑不起来的树（官方包坏了 / 下载不完整）。先探测再启动：
        // 明知起不来还去拉服务，用户只会先看到一次"启动失败"的说明页，再等一次回滚。
        const installedProbe = await probeDshVersion(plan.nodeCmd, path.join(installDir, 'lib', 'bin.js'))
        if (probeIndicatesBrokenTree(installedProbe.output)) {
          brokenDetail = probeFailureDetail(installedProbe.output)
          stageBlock = { version: latest, detail: brokenDetail }
          log('dsh-update: 完整安装后的树自身无法运行，跳过启动并回滚：' + brokenDetail)
        }
      }
    } else if (plan.kind === 'npx') {
      // npx 缓存：先迁移到全局 npm（统一渠道），失败回退 npx 预热
      if (loadWebTabs) loadWebTabs('update')
      let migrated = false
      try {
        if (markProgress) markProgress('install')
        setUpdatePhase(2, '正在安装新版本（统一安装引擎）…')
        envInstall.startInstall(['dsh'], { dshVersion: latest, autoUpdate: true, silent: true })
        const status = await waitForJob()
        if (status !== 'done') throw new Error(`迁移任务未完成（${status}）`)
        migrated = true
      } catch (err) {
        log(`dsh-update: migrate-to-global failed, fallback npx warm: ${err.message}`)
        const r = await runNpxWarm(latest, plan.nodeCmd)
        if (!r.ok) {
          if (wasRunning) {
            try { await startService() } catch { /* noop */ }
            if (reloadWebTabs) reloadWebTabs()
          }
          throw new Error(r.error)
        }
      }
      // 迁移成功、或迁移失败但 npx 预热成功，都落到下面的共享校验块：
      // "npx 预热成功"不等于页面/命令真的用上了新版本，必须靠校验确认（migrated 仅用于日志措辞）。
      log(`dsh-update: npx path done (migratedToGlobal=${migrated})`)
    } else if (plan.kind === 'source') {
      // 源码安装：不动开发者仓库（UI 已把按钮换成"打开源码目录"，这里只兜底）
      throw new Error('源码安装请手动更新：git pull && pnpm run build（启动器不自动修改源码仓库）')
    } else if (plan.kind !== 'managed') {
      // managed 的成功路径不再提前 return，会落到这里继续走更新后校验
      throw new Error(`当前安装形态（${plan.kind}）不支持更新`)
    }

    // 重新探测 + 恢复服务（旧版已停止，拉起的是新版；含"已接管"服务——更新前已统一停掉）
    try { await refreshEnv(true) } catch (err) { log('dsh-update: refresh failed: ' + err.message) }
    setUpdatePhase(3, brokenDetail ? '新版本文件已就位，跳过启动' : '正在启动服务并等待就绪…')
    // startService（main.handleStart）不抛错，靠返回值判定：false = 服务没起来（含环境未就绪/端口占用）
    let startOk = true
    // 坏树的判定与"服务此前是否在跑"无关：即便更新前服务是停着的，也不能把一棵探测失败的树
    // 当成更新成功。startOk=false 会无条件进入下面的统一回滚/报错路径。
    if (brokenDetail) {
      startOk = false
      log('dsh-update: skip starting broken install tree')
    }
    if (wasRunning) {
      if (!brokenDetail) {
        try { startOk = (await startService()) !== false } catch (err) { startOk = false; log('dsh-update: restart threw: ' + err.message) }
        if (!startOk) log('dsh-update: restart failed (handleStart returned false)')
      }
      if (reloadWebTabs) reloadWebTabs() // 强制重载：新版页面替换旧会话，杜绝残留白屏
    } else if (loadWebTabs) {
      // 更新前服务没在运行：只有"现在也确实没起来"才切"未启动"说明页。
      // 托管形态走安装引擎，它的 onDone 会无条件拉起服务（更新前停着的也会被拉起来）；
      // 此时再切"服务未启动"就是在说谎（页面随后由 onDone 的 refreshWebUiOnReady 拉回真实页面）。
      const runningNow = !!(getServerState && getServerState().running)
      if (!runningNow) loadWebTabs('offline')
      else log('dsh-update: service is running after update (was stopped before), keeping page as-is')
    }
    // —— 更新事务校验：服务必须真的跑起来且版本对上，否则自动回滚（仅全局 npm 形态可回滚） ——
    setUpdatePhase(4, '正在校验实际运行的版本…')
    let runningVersion = ''
    try {
      const re2 = await envDetect.detectEnv(false)
      runningVersion = re2 && re2.plan ? (re2.plan.dshVersion || '') : ''
    } catch { /* noop */ }
    const decision = decideRollback({ startOk, runningVersion, latest, fromVersion, kind: plan.kind, rollbackUsed })
    // 探测到"新树自身跑不起来"时，把具体证据带进用户可见文案：否则"启动失败"看起来像玄学。
    const brokenNote = brokenDetail ? '（原因：' + brokenDetail + '）' : ''
    if (decision.action !== 'none') {
      if (decision.action === 'rollback') {
        rollbackUsed = true
        const why = decision.reason
        setUpdatePhase(2, `升级未成功，正在回滚到 v${fromVersion}…`)
        log(`dsh-update: v${latest} 启动失败/版本不符，回滚到 v${fromVersion} …（${why}）`)
        emitLifecycle('update.dsh', { step: 'rollback-start', from: fromVersion, to: latest, reason: why })
        // 校验可能已启动新版；回滚换文件也必须重新确认停服。
        if (typeof stopService !== 'function' || await stopService() !== true) {
          throw new Error('回滚已暂停：新版服务尚未确认停止，已保留更新事务与备份')
        }
        // 改名切换过的：旧树还在暂存目录里，改名回来就是回滚（省掉一次重装旧版的 40s）
        const rb = swapState
          ? await restoreSwap(swapState, plan.nodeCmd)
          : await runGlobalUpdate(plan.nodeCmd, globalRootForRollback, fromVersion)
        if (rb.ok) {
          try { await refreshEnv(true) } catch { /* noop */ }
          let restarted = true
          if (wasRunning) {
            restarted = (await startService()) !== false
            if (reloadWebTabs) reloadWebTabs()
            log(`dsh-update: rollback restart ${restarted ? 'ok' : 'failed'}`)
          }
          // 回滚后保持 Config.dshVersion 为 'latest'，不要永久钉死在旧版本（否则后续重装/迁移永远装旧版）
          Config.dshUpdateCheckedAt = Date.now()
          try { saveConfig() } catch { /* noop */ }
          if (restarted) {
            notify('DeepSeek Harness', `新版本 v${latest} 无法启动，已自动回滚到 v${fromVersion}${brokenNote}（原配置不受影响；如仍异常请查看控制台日志）`)
            setState({ status: 'error', error: `v${latest} 无法启动，已回滚到 v${fromVersion}${brokenNote}` })
          } else {
            notify('DeepSeek Harness', `已回滚到 v${fromVersion}，但服务未能重新启动：请打开控制台「恢复」页处理`, undefined, 'recovery')
            setState({ status: 'error', error: `v${latest} 无法启动，已回滚到 v${fromVersion}，但服务未恢复${brokenNote}` })
          }
          log(`dsh-update: rolled back to v${fromVersion}${restarted ? '' : '（服务未恢复）'}`)
          emitLifecycle('update.dsh', { step: 'rollback-ok', from: fromVersion, to: latest, restarted })
          try { clearUpdateState() } catch { /* noop */ }
          return
        }
        log('dsh-update: rollback failed: ' + (rb.error || ''))
        emitLifecycle('update.dsh', { step: 'rollback-failed', from: fromVersion, to: latest })
        notify('DeepSeek Harness', `DSH v${latest} 启动失败，回滚到 v${fromVersion} 也未成功；请手动执行：npm i -g --prefix "${globalRootForRollback}" @deepseek-ai/dsh@${fromVersion}，然后重新启动服务`)
        setState({ status: 'error', error: `v${latest} 无法启动，回滚也未成功${brokenNote}（请查看控制台日志）` })
        // 改名回退也可能只做了一半：此时安装目录可能不存在，事务状态就是唯一的修复凭据，不能清
        if (!swapState) { try { clearUpdateState() } catch { /* noop */ } }
        return
      }
      log(`dsh-update: post-update verification failed (start=${startOk}, runningVersion=${runningVersion || '?'})`)
      emitLifecycle('update.dsh', { step: 'verify-failed', start: startOk, runningVersion })
    }
    Config.dshVersion = 'latest'
    Config.dshUpdateCheckedAt = Date.now()
    try { saveConfig() } catch { /* noop */ }
    const outcome = decideUpdateOutcome({
      startOk,
      runningVersion,
      latest,
      from: fromVersion,
      nonUpgrade,
      hasToken: readPageCredential().hasToken,
    })
    if (!outcome.ok) {
      // 还没回滚过、且手上就有旧树（改名切换留下的备份）→ 直接恢复：
      // 让用户面对一个"起不来的新版"没有意义。decideRollback 只在"知道旧版本号"时才给回滚动作，
      // 拿不到旧版本号（fromVersion 为空）的场景在这里补上。
      if (swapState && !rollbackUsed) {
        rollbackUsed = true
        log(`dsh-update: ${outcome.reason}，用改名把旧树恢复回来 …`)
        emitLifecycle('update.dsh', { step: 'rollback-start', from: fromVersion, to: latest, reason: outcome.reason })
        if (typeof stopService !== 'function' || await stopService() !== true) {
          throw new Error('恢复旧版已暂停：新版服务尚未确认停止，已保留更新事务与备份')
        }
        const rb = await restoreSwap(swapState, plan.nodeCmd)
        if (rb.ok) {
          try { await refreshEnv(true) } catch { /* noop */ }
          let restarted = true
          if (wasRunning) {
            restarted = (await startService()) !== false
            if (reloadWebTabs) reloadWebTabs()
          }
          const backVersion = rb.version || fromVersion || '旧版本'
          log(`dsh-update: restored previous tree (v${backVersion})${restarted ? '' : '（服务未恢复）'}`)
          emitLifecycle('update.dsh', { step: 'rollback-ok', from: fromVersion, to: latest, mode: 'swap', restarted })
          if (restarted) {
            notify('DeepSeek Harness', `DSH v${latest} 未能确认更新成功（${outcome.reason}），已恢复原来的 v${backVersion}`)
            setState({ status: 'error', error: `v${latest} 未生效，已恢复 v${backVersion}` })
          } else {
            notify('DeepSeek Harness', `已恢复原来的 v${backVersion}，但服务未能重新启动：请打开控制台「恢复」页处理`, undefined, 'recovery')
            setState({ status: 'error', error: `v${latest} 未生效，已恢复 v${backVersion}，但服务未恢复` })
          }
          try { clearUpdateState() } catch { /* noop */ }
          return
        }
        // 恢复本身也可能只做了一半：把事务留在盘上，交给下次启动的 recoverInterruptedUpdate
        log('dsh-update: restore by rename failed（保留更新事务，交给下次启动修复）: ' + (rb.error || ''))
        notify('DeepSeek Harness', outcome.message + brokenNote + '；已保留更新事务，重启启动器会自动修复')
        setState({ status: 'error', error: outcome.message + brokenNote })
        return
      }
      notify('DeepSeek Harness', outcome.message + brokenNote)
      log(`dsh-update: reported failure after install (${outcome.reason}, startOk=${startOk}, runningVersion=${runningVersion || '?'}, latest=${latest})`)
      emitLifecycle('update.dsh', { step: 'updated-start-failed', from: fromVersion, to: latest, kind: plan.kind, startOk, runningVersion })
      // 新版已经顶上但没确认成功：备份留着（路径已记日志），不在这里删，给人工退路
      if (!swapState) { try { clearUpdateState() } catch { /* noop */ } }
      setState({ status: 'error', error: outcome.message + brokenNote })
      return
    }
    notify('DeepSeek Harness', outcome.message)
    log(`dsh-update: updated to v${latest}${/凭据已变化/.test(outcome.message) ? ' (page credential changed)' : ''}`)
    clearTargetRequirement() // 目标已装上：保留旧要求只会让环境页继续按目标范围判 Node
    emitLifecycle('update.dsh', { step: 'updated', from: fromVersion, to: latest, kind: plan.kind })
    void finalizeSwap(swapState) // 更新确认成功：删掉旧树备份与暂存残留（异步，不卡收尾）
    try { clearUpdateState() } catch { /* noop */ }
    setState({ status: 'updated', current: latest, nodeBlocked: false, phase: '完成', phaseIndex: UPDATE_PHASES.length, phaseDetail: '' })
  } catch (err) {
    log('dsh-update: update failed: ' + (err && err.message ? err.message : String(err)))
    emitLifecycle('update.dsh', { step: 'failed', error: ((err && err.message) || String(err)).slice(0, 128) })
    const message = err && err.message ? err.message : String(err)
    setState({ status: 'error', error: message, nodeBlocked: false, phaseDetail: message })
    // 已明确失败（非被中断）：写终态，避免下次启动被自愈逻辑当成"未完成的更新"重装一遍。
    // 但改名切换事务不能标 failed —— 下次启动要靠它判断"补完 / 退回"（即使 swapStagedInto 内部已落盘 swap:true 失败）。
    const diskTx = typeof readUpdateState === 'function' ? readUpdateState() : null
    if (txInfo && !swapState && !(diskTx && diskTx.swap)) {
      try { writeUpdateState(Object.assign({}, txInfo, { phase: 'failed' })) } catch { /* noop */ }
    }
  } finally {
    updating = false
  }
}

module.exports = {
  initDshUpdater,
  checkOnce,
  checkTickMs,
  updateNow,
  getState,
  warmLatest,
  decideRollback,
  decideUpdateTarget,
  decideUpdateOutcome,
  // 渠道 → npm tag 映射，以及"一个源内取最高版本 / 该版本算不算 next"的纯判定（供测试验证 (next) 标记）
  channelTags,
  pickHighestTagged,
  tagForDisplay,
  parseDistTags,
  tail,
  // 安装失败的"缺版本号"识别与重试依据（纯函数，供测试验证）
  isMissingVersionFailure,
  missingVersionSpec,
  // 安装目录占用（Windows 文件锁）的识别与清扫：纯判定供测试，清扫供更新流程使用
  pickInstallDirProcesses,
  isBusyFailure,
  busyHoldersText,
  clearInstallDirHolders,
  // 预装/改名切换（纯函数，供测试直接验证判定逻辑）
  npmPrefixOf,
  stageRootOf,
  planSwapPaths,
  decideStagedInstall,
  decideSwapRecovery,
  staleStageEntries,
  // 探测证据的判定（纯函数，供测试钉住"确定性坏树"与"偶发失败"的分界）
  probeIndicatesBrokenTree,
  probeFailureDetail,
  probeDshVersion,
  // 目标版本的 Node 预检（纯函数 + 本地/联网取数）
  targetNodeBlockOf,
  readStagedEngines,
  fetchTargetEngines,
  preflightNodeForTarget,
  // 切换动作本身也导出：测试用真实目录演练"顶上 / 退回"，而不是只测判定
  swapStagedInto,
  restoreSwap,
  cleanupStage,
  transactionKeepNames,
  writeUpdateState,
  readUpdateState,
  noteChannelChange,
  recoverInterruptedUpdate,
}
