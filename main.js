// main.js — DeepSeek Harness Launcher（DSHL）主进程（Electron 托盘启动器/看护工具）
// 主平台 Windows；macOS / Linux 代码保留但未正式测试。
// 逻辑移植自早期 C# 原型：Program.cs（托盘/闪烁/配置/自启/自检）
//                          DshServer.cs（服务生命周期） TcpPid.cs（端口→PID） Bridge.cs（命令桥）
'use strict'

const { app, BrowserWindow, WebContentsView, Tray, Menu, Notification, shell, ipcMain, nativeImage, clipboard, screen, dialog, session, net: electronNet } = require('electron')
const path = require('path')
const fs = require('fs')
const os = require('os')
const net = require('net')
const { spawn, execFile, execFileSync } = require('child_process')
const { pathToFileURL } = require('url')
const semver = require('semver')
const envDetect = require('./env-detect')
const envInstall = require('./env-install')
const nodeGate = require('./node-gate')
const updater = require('./updater')
const dshUpdater = require('./dsh-update')
const { redact } = require('./redact')
const { createStampWriter } = require('./log-stamp')
const { compactLog, sendChunked, clampChunkChars } = require('./feedback-pack')
const runGuard = require('./run-guard')
const lifecycle = require('./lifecycle')
const health = require('./health')
const diagnostics = require('./diagnostics')
const recoveryPlan = require('./recovery-plan')
const market = require('./market')
const dshCli = require('./dsh-cli')
const pluginSwitch = require('./plugin-switch')
const pluginInventory = require('./plugin-inventory')
const pluginRepo = require('./plugin-repo')
const pluginCompat = require('./dsh-plugin-compat')
const shortcutConflicts = require('./shortcut-conflicts')
const stopGuard = require('./service-stop-guard')
const { probePid, terminateProcess, waitPortClosed, waitForCompletion } = require('./service-termination')
const handover = require('./service-handover')
const listenerProbe = require('./service-listener')
const trust = require('./trust')
const fileOpen = require('./file-open')
const workspaceMapModule = require('./workspace-map')
const { createConsoleSurface } = require('./console-surface')
const { createUpdateWindow } = require('./update-window')
const changelog = require('./changelog')
const notifyPolicy = require('./notify-policy')
const usageStats = require('./usage-stats')
const crashNote = require('./crash-note')
const startProgress = require('./start-progress')
const bridgePatch = require('./bridge-patch')
const desktopShell = require('./desktop-shell')
const desktopSignin = require('./desktop-signin')
const pluginActivation = require('./plugin-activation')
const bootFailure = require('./boot-failure')
const pageKeys = require('./page-keys')

const IS_WIN = process.platform === 'win32'
const IS_MAC = process.platform === 'darwin'

// ---------- 命令行参数 ----------
function parseArgs(argv) {
  const out = {}
  // dev: [electron.exe, '.', --flags...]；打包后: [app.exe, --flags...]
  let list = argv.slice(1)
  if (list.length && !list[0].startsWith('-')) list = list.slice(1)
  for (let i = 0; i < list.length; i++) {
    const a = list[i]
    if (a === '--selftest') out.selftest = true
    else if (a === '--console' || a === '--panel') out.console = true
    else if (a === '--port' && i + 1 < list.length) {
      const p = parseInt(list[++i], 10)
      if (Number.isInteger(p)) out.port = p
    } else if (a === '--host' && i + 1 < list.length) out.host = list[++i]
    else if (a === '--harness-root' && i + 1 < list.length) out.harnessRoot = list[++i]
  }
  return out
}
const args = parseArgs(process.argv)

const SELF_TEST = !!args.selftest
const HOST = args.host || '127.0.0.1'
// 运行端口：命令行 --port 优先；其次配置项（默认 3080）；自检默认 3999（若被 Windows 保留则自动选空闲端口）。
// 运行时可变（设置页"服务端口"），启动时按配置重算，切换后由 setPort 重启服务。
let selfTestPort = args.port || 3999
let PORT = args.port || (SELF_TEST ? selfTestPort : 3080)
let WEB_URL = `http://${HOST}:${PORT}`
const READY_TIMEOUT_SEC = 60
// 启动器安装包的发布页：自动更新失败（尤其 GitHub 不可达）时，界面用「手动下载」打开它。
// 主进程/更新窗口共用一处，避免两个渠道各写一个 URL 后悄悄分叉。
const LAUNCHER_RELEASES_URL = 'https://github.com/IMHaoyan/deepseek-harness-launcher/releases'
// 使用量统计接收端（Cloudflare Worker，部署步骤见 stats/README.md）。
// 留空 = 不发起任何网络请求：功能开关照常展示，但不会拿未部署的地址反复失败。
// 部署完成后把 Worker 的自定义域名填在这里（必须 https），随下一次发版生效。
const USAGE_STATS_URL = 'https://dshl-stats.dshl-stats-8ba81e.workers.dev/v1/report'

// 按当前配置重算运行端口（配置缺失/非法一律回退默认 3080）。
// seed=true（仅启动时）：命令行 --port 优先，作为本次会话的种子；运行时（设置页/一键换端口）一律以 Config.port 为准，
// 否则 CLI 端口会永久压住切换后的新端口（bug：换端口"一直卡住"）。
function applyRuntimePort(seed = false) {
  const p = (seed && args.port) || (SELF_TEST ? selfTestPort : (Number.isInteger(Config.port) && Config.port >= 1024 && Config.port <= 65535 && Config.port !== 0 ? Config.port : 3080))
  if (p !== PORT) {
    PORT = p
    WEB_URL = `http://${HOST}:${PORT}`
    log('runtime port applied: ' + PORT)
  }
}

// ---------- 路径（DSH_HOME 缺省回退 ~/.dsh，与 DSH 自身一致） ----------
const realHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const HOME = SELF_TEST ? path.join(os.tmpdir(), 'dshl-selftest-home') : realHome
const AGENTS_HOME = SELF_TEST
  ? path.join(os.tmpdir(), 'dshl-selftest-agents')
  : (process.env.DSH_AGENTS_HOME || '')
const LOG_DIR = path.join(HOME, 'dshl-logs')
const TRAY_LOG = path.join(LOG_DIR, 'dshl.log')
const NOTIFY_DIR = path.join(LOG_DIR, 'notify')
const OUT_LOG = path.join(LOG_DIR, 'server.out.log')
const ERR_LOG = path.join(LOG_DIR, 'server.err.log')
const DIAG_DIR = path.join(LOG_DIR, 'diagnostics')
const ACTIVE_RUN = path.join(LOG_DIR, 'active-run.json')
const HEALTH_SNAPSHOT_DIR = path.join(HOME, 'dshl', 'health-snapshots')
const CONFIG_PATH = SELF_TEST
  ? path.join(os.tmpdir(), 'dshl-selftest-config.json')
  : path.join(HOME, 'dshl', 'config.json')
// DSH 自己维护的「工作区 → 会话」映射：Ctrl+点击相对路径链接时用它把相对路径还原成绝对路径。
const workspaceMap = workspaceMapModule.createWorkspaceMap(path.join(HOME, 'storages', 'workspace.json'))
// 桌面壳就绪标记：Host 侧登录辅助 bundle（assets/dshl-desktop-signin）只认这个文件。
// 桥就绪时写、关闭/退出时删 —— DSH 退回 web runtime 时登录辅助插件必须严格 no-op。
const DESKTOP_SHELL_MARKER = path.join(HOME, 'dshl', 'desktop-shell.active')
const SELFTEST_RESULT = path.join(os.tmpdir(), 'dshl-selftest-result.txt')
// DSH 侧的声明式状态文件：服务起不来时，坏掉的往往就是这几个，
// 而启动器自己的 config.json 一点没变 —— 所以健康快照必须把它们一起纳入（见 health.js 顶部说明）。
const DSH_SETTINGS_YAML = path.join(HOME, 'settings.yaml')
const DSH_PROFILE_DIR = path.join(HOME, 'profiles', 'web')
const DSH_PROFILE_PATCH = path.join(DSH_PROFILE_DIR, 'cordis.patch.yml')
const DSH_PROFILE_PACKAGE = path.join(DSH_PROFILE_DIR, 'package.json')
const ASSETS_DIR = path.join(__dirname, 'assets')
const WWWROOT = path.join(__dirname, 'wwwroot')
const OFFLINE_HTML = path.join(WWWROOT, 'offline.html')

// ---------- 配置 ----------
let consoleSurfaceHandle = null
let updateWindowHandle = null
const Config = { consoleZoom: 100, webZoom: 100, titlebarColor: 'dsh', lastDshTheme: '', notify: true, autoRestart: true, tabsEnabled: false, desktopShell: !SELF_TEST, desktopShellAutoEnabledFor: '', port: 0, feedbackWebhook: '', feedbackChunkChars: 0, webWindowWidth: 0, webWindowHeight: 0, webWindowMaximized: false, webWindowX: null, webWindowY: null, harnessRoot: '', nodePath: '', nodeGatePath: '', dshVersion: 'latest', pnpmVersion: '11.8.0', dshChannel: 'latest', launcherChannel: 'latest', launcherUpdateSource: 'auto', launcherUpdateMirror: '', launcherUpdateSourceOk: '', nodeMajor: envDetect.DEFAULT_NODE_MAJOR, nodeMajorMigratedTo: '', dshTargetEngines: null, nodeMirror: '', npmRegistry: '', npmGlobalRoot: '', nodeInstallMode: 'msi', dshRegistryOk: '', dshUpdateCheckedAt: 0, dshMigrateRetryAt: 0, defExcludeTryVersion: '', panelHideNotified: false, crashNoticeSeen: '', crashNoticeDismissed: '', crashStreak: 0, lastCrashReportedAt: '', pluginMarketAutoTryVersion: '', pluginMarketDeclined: false, pluginSetupChoice: 'pending', pluginSetupSelectedIds: null, pluginAutoInstallTriedVersion: '', pluginRetiredCleanupVersion: '', pluginAutoDeclined: {}, pluginNotes: {}, pluginSafeModeBackup: null, pluginQuarantine: null, pluginPendingRestart: { count: 0, names: [], mode: 'restart' }, pluginGateNotice: null, notifyCategories: { service: true, recovery: true, update: true }, notifiedLauncherVersion: '', notifiedDshVersion: '', bridgePayloadMigrated: '', nodeGateDone: '', usageStats: false, usageStatsUrl: '', usageStatsAt: 0 }
// 默认接收端在配置对象之外赋值：Config 这一行会被测试按源码片段求值，不能引用外部常量。
Config.usageStatsUrl = USAGE_STATS_URL
const DEFAULT_CONFIG_SNAPSHOT = JSON.parse(JSON.stringify(Config))
function resetConfigToDefaults() {
  Object.assign(Config, JSON.parse(JSON.stringify(DEFAULT_CONFIG_SNAPSHOT)))
}
let configRestoreInProgress = false
let firstRun = false
let harnessRoot = ''
let uiZoomLoaded = false // 界面缩放是否来自用户持久化设置（未设置过才跟随系统默认）

// 桌面快捷键模式的「激活闸门」：开关打开 ≠ 本次已启用。只有桥就绪 + 登录辅助已被当前服务加载，
// 才允许 preload 写 data-platform / dshDesktop（否则切 desktop 会让登录退化成"复制链接"）。
// adopted 服务（上次非受控退出遗留）通常没加载过辅助 → 本次保持 web，等服务重启后自动生效。
let desktopGate = { active: false, reason: 'initializing' }
// 用户刚改过开关、但还没重启启动器：界面必须如实标"重启后生效"，不能只按当前运行态显示
let desktopShellTogglePending = false
function desktopShellModeActive() {
  return Config.desktopShell === true && !SELF_TEST && desktopGate.active === true
}

// 桌面壳 preload 的同步配置通道：必须早于任何窗口创建注册（SELF_TEST 会在 init 的早退分支里建窗口，
// 没有 handler 时渲染进程会卡在 sendSync 上，连 did-finish-load 都到不了）。
desktopShell.registerConfigChannel(ipcMain, {
  isEnabled: () => Config.desktopShell === true,
  isLoginReady: () => desktopShellModeActive(),
  getOrigin: () => ({ host: HOST, port: PORT }),
  platform: process.platform,
})

// ---------- 环境探测/安装（env-detect.js / env-install.js） ----------
let envReport = null
let envRefreshSeq = 0
let envForceRefreshCount = 0
let envRefreshLatest = null // { seq: number, promise: Promise }：当前最高序号在途探测，供被覆盖/跳过的调用方等待最新结果
let startupBootstrapInFlight = false // 启动首探期（含中断更新自愈 + 首次强探）：期间禁止 onTick 抢跑探测/补启动
// 显式「升级 Node.js」任务是否停过服务：失败/取消后要负责把服务拉回来（成功路径由 onDone 自动启动）
let nodeUpgradeRestartPending = false
// 闸门通知/日志只在本次运行里各发一次，避免每次启动尝试都弹、都写
let nodeGateNotified = false
let nodeGateLogged = false
// 串行流程：用户点了「升级 Node 并更新 DSH」。Node 安装成功后不先启动服务，直接继续 DSH 更新；
// 失败/取消时清掉，避免下一次普通安装完成后误触发一次 DSH 更新。
let pendingDshUpdateAfterNode = false
// 串行流程开始时服务是否在运行：决定 DSH 更新成功后要不要把服务拉起来（尊重"本来就没开"）。
let pendingDshUpdateResume = false

/**
 * 安装任务成功后的统一收尾：重探环境 →（Node 升级过时）复检被 Node 拦下的 DSH 更新状态 → 就绪则启动服务。
 * 串行流程（pendingDshUpdateAfterNode）例外：Node 装完直接继续 DSH 更新，不先启动一次服务。
 * 抽成顶层函数是为了可测试：用桩执行它就能验证顺序、条件与"不自动更新 DSH"。
 * @param {{job?:{items?:string[],silent?:boolean}}|null} snap envInstall.getJob() 的快照
 */
// ---------- Node.js 强制迁移闸门 ----------
// 升到闸门版本后，Node.js < 26 的机器必须先升级才能启动服务：界面只留「升级」和「退出启动器」两条路。
function nodeGateState() {
  const n = envReport && envReport.node
  return nodeGate.decision({
    selftest: SELF_TEST,
    launcherVersion: app.getVersion(),
    nodeVersion: (n && n.version) || '',
    nodeStatus: (n && n.status) || '',
    nodePath: Config.nodePath,
  })
}

function recordNodeGateDone(reason) {
  if (Config.nodeGateDone === nodeGate.GATE_VERSION) return
  Config.nodeGateDone = nodeGate.GATE_VERSION
  try { saveConfig() } catch { /* 记账失败不改变结论：下次启动再拦一次（宁可多拦，不放行） */ }
  log('node gate: 已通过（' + reason + '）')
}

// 闸门收尾：安装完成后把「我们自己的那份 Node」固定下来，再按真实探测判定闸门是否通过。
// 为什么必须固定：机器 PATH 上的旧 MSI 排在用户 PATH 前面，不固定的话下次启动又会退回旧版本
// （就是「装了等于没装」那个坑）。只有探测确认达标才记账 —— 安装任务成功不等于闸门通过。
async function settleNodeGateAfterInstall(snap) {
  const items = snap && snap.job && Array.isArray(snap.job.items) ? snap.job.items : []
  if (!items.includes('node')) return
  const installedMode = (snap && snap.job && snap.job.nodeMode) || ''
  let gate = nodeGateState()
  if (process.platform === 'win32') {
    if (installedMode === 'msi') {
      // 迁移/安装到官方 MSI 后，必须清掉旧的用户级 zip 固定路径（gate-pin 优先级高于 MSI，不清会继续跑旧 zip Node）
      if (Config.nodeGatePath) {
        Config.nodeGatePath = ''
        try { saveConfig() } catch { /* noop */ }
        await refreshEnv(true)
        gate = nodeGateState()
      }
    } else {
      // pin 只记我们装的那份用户级 Node（与用户手写的 nodePath 分开）：指向的文件没了就重写，避免探测退回旧版本。
      const dir = envDetect.userNodeDir()
      const bin = dir ? path.join(dir, 'node.exe') : ''
      if (bin && fs.existsSync(bin) && Config.nodeGatePath !== bin) {
        let version = ''
        try { version = String(execFileSync(bin, ['-v'], { encoding: 'utf8', windowsHide: true }) || '').trim().replace(/^v/i, '') } catch { /* 读不到就不固定 */ }
        const major = nodeGate.majorOf(version)
        if (major !== null && major >= nodeGate.TARGET_MAJOR) {
          Config.nodeGatePath = bin
          try { saveConfig() } catch { /* 写不进去就保持原样：闸门继续拦，不放行 */ }
          await refreshEnv(true)
          gate = nodeGateState()
        }
      }
    }
  }
  if (!gate.needed) {
    recordNodeGateDone('node ' + ((envReport && envReport.node && envReport.node.version) || ''))
    return
  }
  log('node gate: 安装完成但探测仍未达标（Node.js ' + ((envReport && envReport.node && envReport.node.version) || '未知') + '），闸门保持开启')
}

async function afterEnvInstallDone(snap) {
  // 安装收尾已接管启动决策：立即解除延迟补启动标记，避免异步收尾期间被 onTick 抢跑拉起服务。
  startWhenReady = false
  // 安装完成后：重新探测环境，就绪则自动启动服务并弹出 DSH 独立窗口；
  // 若探测暂未就绪（竞态/文件延迟），由 onTick 补启动。
  await refreshEnv(true)
  await settleNodeGateAfterInstall(snap)
  // 串行流程标记只消费一次：无论后续成功与否，都不能让它影响下一次普通安装。
  const queuedDshUpdate = pendingDshUpdateAfterNode
  const queuedResume = pendingDshUpdateResume
  pendingDshUpdateAfterNode = false
  pendingDshUpdateResume = false
  const jobItems = snap && snap.job && Array.isArray(snap.job.items) ? snap.job.items : []
  const dshNow = dshUpdater.getState()
  // Node 升级完成后，之前"目标 DSH 要求更高 Node"的拦截结论已经过时：
  // 立即复检一次，让版本行从「需先升级 Node.js」回到真实的「可更新 / 已是最新」。
  // 串行流程不走这里：updateNow 自己会重新判定，先跑复检只会把状态改成 checking 而挡住更新。
  // 不 await：复检可能因网络慢而拖很久，绝不能挡住后面的服务启动；rejection 必须接住。
  if (!queuedDshUpdate && jobItems.includes('node') && dshNow.status === 'error' && dshNow.nodeBlocked) {
    log('node upgraded: rechecking DSH update target requirement')
    void dshUpdater.checkOnce('manual', true).catch((err) => {
      log('dsh-update: Node 升级后的复检失败：' + ((err && err.message) || String(err)))
    })
  }
  // 串行流程：Node 已就绪，直接继续 DSH 更新。updateNow 会完成停服（若还需要）、安装、启动与校验；
  // assumeWasRunning 保证成功后把服务拉起来，而不会在 Node 安装与 DSH 更新之间先起一次服务。
  if (queuedDshUpdate) {
    const d = dshUpdater.getState()
    if (d.status === 'available' || d.status === 'error') {
      log('node upgrade done: continuing queued DSH update')
      try { if (consoleIsOpen()) showConsolePage('main') } catch { /* noop */ }
      await dshUpdater.updateNow({ assumeWasRunning: queuedResume })
      if (server.running()) {
        // 与普通 Node 升级收尾保持一致：更新完成后补一次推荐插件/退役插件处理
        await maybeAutoInstallRecommendedPlugins()
        void maybeRemoveRetiredPlugins()
        return // updateNow 已把服务拉起（含回滚后恢复）
      }
      log('queued DSH update finished without a running service, falling back to normal start')
    } else {
      log('queued DSH update skipped (status=' + (d.status || 'idle') + ')')
    }
  }
  // 串行流程开始时服务本来就没运行：Node 装完也不能顺手把它拉起来。
  // 更新后的启动由 updateNow 按 assumeWasRunning=false 决定；跳过/失败时同样保持停止。
  if (queuedDshUpdate && !queuedResume) {
    log('combined flow: service was stopped before upgrade, leaving it stopped')
    return
  }
  // 静默任务（后台迁移）：只切换检测结果，不自动启动/重启服务（避免打断正在运行的会话）。
  const silent = !!(snap && snap.job && snap.job.silent)
  if (silent) {
    log('silent install done, detection switched (service left as-is)')
    if (envReady() && envReport && envReport.pnpm && envReport.pnpm.status === 'ok') { void maybeAutoInstallRecommendedPlugins(); void maybeRemoveRetiredPlugins() }
    return
  }
  if (envReady()) {
    // 首次安装且用户选择了预装插件、服务尚未启动：先直接安装预装插件再拉起 DSH，
    // 省掉一次“刚启动 15~25 秒就立刻杀掉装插件”的无谓冷启动，也让进度页立刻进入插件安装态。
    if (typeof hasPendingAutoInstallPlugins === 'function' && hasPendingAutoInstallPlugins() && !server.running()) {
      log('environment ready after install, installing preset plugins before first start')
      if (typeof markPluginSetupPreparing === 'function') markPluginSetupPreparing('正在准备安装预装插件…')
      if (typeof webLoadTabs === 'function') webLoadTabs('plugin')
      await maybeAutoInstallRecommendedPlugins()
      if (!server.running()) await handleStart()
    } else {
      log('environment ready after install, starting service')
      await handleStart()
      await maybeAutoInstallRecommendedPlugins() // 插件市场与全部预装插件同批，最后仅重启一次
    }
    void maybeRemoveRetiredPlugins() // 以及自动卸掉已从注册表摘除的退役插件（老用户升级后生效）
    if (server.running() && Config.pluginSetupChoice !== 'pending' && !pluginSetup.error) {
      await sleep(400)
      openWebUi({ hideConsole: true }) // 新手完成感：服务就绪后自动回到 DeepSeek Harness
    }
  } else {
    startWhenReady = true
    log('environment not ready right after install, deferred start armed')
  }
}

function initEnvRuntime() {
  envDetect.initEnv({ realHome: realHome, Config, log })
  envInstall.initInstaller({
    HOME: realHome,
    Config,
    ASSETS_DIR,
    log,
    saveConfig, // 安装侧记账 npm 全局根后立刻落盘（探测/更新都读它）
    getDefenderExclusions: () => missingDefenderExclusions(),
    onDefenderApplied: (result) => {
      if (!app.isPackaged || !IS_WIN) return
      Config.defExcludeTryVersion = app.getVersion()
      try { saveConfig() } catch { /* noop */ }
      log('defender: 已随官方 MSI 提权尝试添加排除项：' + String(result || ''))
    },
    onDshInstallStart: () => {
      if (typeof prewarmPresetPluginVersions === 'function') void prewarmPresetPluginVersions()
    },
    onPush: pushEnv,
    onDone: () => {
      nodeUpgradeRestartPending = false // 成功路径统一由 afterEnvInstallDone 启动服务
      void afterEnvInstallDone(envInstall.getJob()).catch((err) => {
        log('环境安装收尾失败：' + ((err && err.message) || String(err)))
      })
    },
    onFail: () => {
      // 显式升级任务在启动前停了服务：失败/取消后必须把服务拉回来
      // （fail-closed：不能让用户环境停在"服务已停、升级也没成"的半截状态）。
      pendingDshUpdateAfterNode = false // 串行流程在 Node 阶段失败：DSH 一个字节都不动，也不排入更新
      pendingDshUpdateResume = false
      if (!nodeUpgradeRestartPending) return
      nodeUpgradeRestartPending = false
      log('node upgrade job failed/cancelled, restarting service')
      void (async () => {
        try { await refreshEnv(true) } catch { /* 探测失败也照样尝试启动：handleStart 自己会报错 */ }
        if (envReady() && !server.running()) {
          try { await handleStart() } catch (err) { log('restart after failed node upgrade failed: ' + (err && err.message ? err.message : String(err))) }
        }
      })()
    },
  })
}

// 「升级 Node 并更新 DSH」：一次点击的串行流程入口。
// 这里只做 fail-closed 停服 + 启动 Node 升级任务；Node 成功后由 afterEnvInstallDone 继续 DSH 更新。
// Node 阶段失败/取消时 onFail 清标记并恢复服务，DSH 完全不动。
async function startNodeUpgradeThenDshUpdate() {
  const d = dshUpdater.getState()
  if (pendingDshUpdateAfterNode) return { ok: false, error: '已在升级 Node.js 并更新 DSH' }
  if (!(d.status === 'available' || d.status === 'error')) return { ok: false, error: '当前没有待执行的 DSH 更新' }
  // 主进程再判一次（fail-closed）：不能只信渲染层传来的意图。
  const pre = await dshUpdater.preflightNodeForTarget()
  if (!pre || pre.ok !== true) return { ok: false, error: (pre && pre.error) || '更新前预检失败' }
  if (pre.gateBlocked) return { ok: false, error: pre.gateBlocked }
  // 预检与确认之间 Node 可能已经达标（用户刚手动升级过）：不再要求"重新点一次"，
  // 直接走普通 DSH 更新；渲染层收到 direct 后留在「通用」页看进度。
  if (!pre.needsNode) {
    void dshUpdater.updateNow({ assumeWasRunning: server.running() })
    return { ok: true, direct: true }
  }
  if (!pre.canUpgrade) {
    return {
      ok: false,
      error: `Node.js 需要 ${pre.targetMajor || 26} LTS（目标要求 ${pre.engines || '更高版本'}），`
        + '但运行环境页没有可执行的升级入口；请用当前 Node 的版本管理器升级后重试',
    }
  }
  if (!(envReport && envReport.nodeUpgrade)) return { ok: false, error: '运行环境页没有可执行的 Node.js 升级入口' }
  const snap = envInstall.getJob()
  if (snap && snap.job && snap.job.status === 'running') return { ok: false, error: '已有安装任务正在进行，请等它结束后再试' }
  const serviceWasUp = server.running()
  if (serviceWasUp) {
    log('node upgrade (combined): stopping service before MSI major upgrade')
    nodeUpgradeRestartPending = true
    let stopped = false
    try { stopped = (await stopServer()) === true } catch (err) {
      log('node upgrade (combined): stop service failed: ' + ((err && err.message) || String(err)))
    }
    if (!stopped) {
      nodeUpgradeRestartPending = false
      return { ok: false, error: '服务未能确认停止，已暂停升级（请先停止服务后重试）' }
    }
  }
  pendingDshUpdateAfterNode = true
  pendingDshUpdateResume = serviceWasUp
  try {
    const opts = { nodeUpgrade: true, forceNodeInstall: true, nodeInstallMode: 'user' }
    const engineRange = (envReport && (envReport.targetEngineRange || envReport.engineRange)) || pre.engines
    if (engineRange) opts.engineRange = engineRange
    envInstall.startInstall(['node'], opts)
    return { ok: true }
  } catch (err) {
    pendingDshUpdateAfterNode = false
    pendingDshUpdateResume = false
    if (nodeUpgradeRestartPending) {
      nodeUpgradeRestartPending = false
      if (envReady() && !server.running()) void handleStart()
    }
    return { ok: false, error: (err && err.message) || String(err) }
  }
}

async function refreshEnv(force = false) {
  // 强制检测（启动/安装完成后）在途期间，直接跳过非强制调用，避免递增 envRefreshSeq 误丢弃强探新鲜结果；
  // 若已有在途探测则搭便车等待其落定，避免调用方提前拿到旧 envReport。
  if (!force && envForceRefreshCount > 0) {
    return envRefreshLatest ? await envRefreshLatest.promise : envReport
  }
  // 序号守卫：并发检测时只允许"最新一次调用"的结果写入 envReport，
  // 防止安装期间发起的旧检测（读到半成品文件系统）晚于安装完成后的强制检测返回、把就绪状态覆盖回未就绪。
  const seq = ++envRefreshSeq
  if (force) envForceRefreshCount++
  let settled = false
  const task = (async () => {
    try {
      let report
      try {
        report = await envDetect.detectEnv(force)
      } finally {
        if (force) envForceRefreshCount = Math.max(0, envForceRefreshCount - 1)
      }
      // 强制检测在途期间，非强制结果不写入；若已有更高序号在途探测，等待其落定而非返回旧 envReport
      if (!force && envForceRefreshCount > 0) {
        return envRefreshLatest && envRefreshLatest.seq > seq ? await envRefreshLatest.promise : envReport
      }
      if (seq !== envRefreshSeq) {
        log('env refresh result dropped (newer detection in flight)')
        return envRefreshLatest && envRefreshLatest.seq > seq ? await envRefreshLatest.promise : envReport
      }
      const changed = !envReport || JSON.stringify(envReport) !== JSON.stringify(report)
      envReport = report
      // 环境状态每次变化都落一行完整诊断到日志（排查"控制台显示与检测结果不一致"类问题的第一现场）
      if (changed) {
        const s = envDetect.envSummary(report)
        log(`ENV-DIAG ready=${s.ready} node=${s.node.status}/${s.node.version || '-'} pnpm=${s.pnpm ? s.pnpm.status + '/' + (s.pnpm.version || '-') : '?'} dsh=${s.dsh.status}/${s.dsh.kind}/${s.dsh.version || '-'} plugin=${s.plugin.status} plan=${report.plan ? 'yes' : 'no'}`)
        if (!s.ready) {
          log('ENV-DIAG issues: ' + (s.issues.length ? s.issues.join('；') : '(none)'))
          // 未就绪才多记一行"找过哪些根"：安装完却报未检测到 DSH 时，这一行直接给出两边说的目录
          log(`ENV-DIAG roots: node=${s.node.path || '-'} dshDir=${s.dsh.dir || '-'} dshRoot=${s.dsh.root || '-'} npmGlobalRoot=${Config.npmGlobalRoot || '-'} npmPrefix=${s.npmPrefix || '-'}`)
        }
        // 旧布局（用户级 Node 目录里还装着全局 DSH）：官方 MSI 成为默认安装方式后，这类机器可迁移；只记事实，不静默改环境
        if (s.legacyNode) {
          log(`ENV-DIAG legacy-node: ${s.legacyNode.dir}（v${s.legacyNode.version || '?'}${s.legacyNode.otherGlobals.length ? `，另有 ${s.legacyNode.otherGlobals.length} 个全局包` : ''}）→ 可迁移到官方 MSI（只迁移 DSH）`)
        }
        // 旧版 Node 可升级：只记事实（界面据此给升级卡片），绝不静默升级（要 UAC / 要停服务，必须用户点）
        if (s.nodeUpgrade) {
          log(`ENV-DIAG node-upgrade: v${s.nodeUpgrade.from} → Node.js ${s.nodeUpgrade.targetMajor} LTS（方式：${s.nodeUpgrade.mode}${s.nodeUpgrade.dir ? ' · ' + s.nodeUpgrade.dir : ''}）`)
        }
        broadcastState()
      }
      // 桌面壳桥：环境一就绪就尝试连接（失败 fail-closed 回 web runtime，绝不阻塞启动）
      if (Config.desktopShell && report && report.plan) {
        void ensureDesktopShellPrepared().then((result) => { if (result.ok) markDesktopShellReady() })
      }
      return report
    } catch (err) {
      log('env detect failed: ' + err.message)
      if (seq !== envRefreshSeq && envRefreshLatest && envRefreshLatest.seq > seq) {
        return await envRefreshLatest.promise
      }
      return envReport
    } finally {
      settled = true
      if (envRefreshLatest && envRefreshLatest.seq === seq) envRefreshLatest = null
    }
  })()
  if (!settled) envRefreshLatest = { seq, promise: task }
  return await task
}

function envReady() {
  return !!(envReport && envReport.plan)
}

// 环境就绪后的补启动：安装完成时/启动时/用户点启动时环境未就绪 → 记下意图，onTick 检测到就绪后自动拉起
let startWhenReady = false

function maybeStartDeferred() {
  // 闸门、profile 写锁、安装/更新、启动首探或向导未选完时均不抢跑
  const busyProfile = typeof profileOpBusy === 'function' && profileOpBusy()
  const installJob = envInstall.getJob()
  const installRunning = !!(installJob && installJob.job && installJob.job.status === 'running')
  if (startWhenReady && envReady() && !server.running() && !nodeGateState().needed && !busyProfile
    && !installRunning && !server.startPromise && !serviceStopping()
    && dshUpdater.getState().status !== 'updating' && !pendingDshUpdateAfterNode
    && !startupBootstrapInFlight && Config.pluginSetupChoice !== 'pending') {
    startWhenReady = false
    log('environment became ready, starting deferred service')
    void handleStart().then((ok) => { if (ok) return maybeAutoInstallRecommendedPlugins() }) // 基础服务启动完成后，同批补装全部预装插件
    void maybeRemoveRetiredPlugins() // 退役插件（MCP Lens）同样补卸
  }
}

// 后台静默迁移：托管/npx 形态 → 全局 npm（统一 npm 渠道；失败 24h 节流重试，不影响原渠道使用）
function maybeMigrateDsh() {
  if (!envReport || !envReport.dsh || !envReport.dsh.kind) return
  const kind = envReport.dsh.kind
  if (kind !== 'managed' && kind !== 'npx') return
  const snap = envInstall.getJob()
  if (snap && snap.job && snap.job.status === 'running') return
  if (Date.now() < (Number(Config.dshMigrateRetryAt) || 0)) return
  const nodeOk = envReport.node && envReport.node.status === 'ok'
  const items = nodeOk ? ['dsh'] : ['node', 'dsh']
  log(`DSH 当前为 ${kind === 'managed' ? '托管' : 'npx'} 安装，后台迁移到全局 npm（node=${nodeOk ? 'ok' : 'missing'}）…`)
  try {
    envInstall.startInstall(items, {
      migrate: true,
      silent: true,
      dshVersion: envReport.dsh.version || Config.dshVersion,
    })
  } catch (err) {
    log('DSH 迁移启动失败：' + (err && err.message ? err.message : String(err)))
  }
}

// ---------- Defender 排除项（安装/升级后首次运行自动尝试一次：预读排除项 → 缺则 UAC 授权添加） ----------
// 无法静默：加排除项必须管理员（UAC 弹一次）；Win11 默认"篡改保护"开启时即使管理员也拒绝，仅记录日志。
// 每个 dshl 版本只尝试一次（defExcludeTryVersion 记账），避免每次启动都弹 UAC。

function runPwsh(script, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    try {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
        resolve({ ok: !err, code: err ? (err.code || 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') })
      })
    } catch (e) {
      resolve({ ok: false, code: 1, stdout: '', stderr: e.message })
    }
  })
}

async function readDefenderExclusions() {
  const r = await runPwsh('(Get-MpPreference).ExclusionPath', { timeoutMs: 60000 })
  if (!r.ok) throw new Error(r.stderr.trim() || r.stdout.trim() || '无法读取 Defender 排除项')
  return r.stdout.split(/\r?\n/).map((s) => s.trim()).filter((s) => s && s !== '::')
}

// 提权添加排除项：外层普通权限 PowerShell 用 -Verb RunAs 拉起内层（EncodedCommand 免转义），结果写入临时文件
async function addDefenderExclusions(paths) {
  const resultFile = path.join(os.tmpdir(), `dshl-defender-${process.pid}-${Date.now()}.txt`)
  const inner = [
    `$r = '${resultFile.replace(/'/g, "''")}'`,
    `try { Add-MpPreference -ExclusionPath @(${paths.map((p) => `'${p.replace(/'/g, "''")}'`).join(',')}) -ErrorAction Stop; 'OK' | Out-File -FilePath $r -Encoding utf8 } catch { 'ERR: ' + $_.Exception.Message | Out-File -FilePath $r -Encoding utf8 }`,
  ].join('; ')
  const b64 = Buffer.from(inner, 'utf16le').toString('base64')
  const outer = `Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList @('-NoProfile','-EncodedCommand','${b64}')`
  const r = await runPwsh(outer, { timeoutMs: 300000 })
  let text = ''
  try { text = fs.readFileSync(resultFile, 'utf8').trim() } catch { /* 无结果文件 = UAC 被取消/拒绝 */ }
  try { fs.unlinkSync(resultFile) } catch { /* noop */ }
  if (!text) text = 'ERR: UAC 被取消或被拒绝' + (r.stderr.trim() ? '（' + r.stderr.trim().slice(0, 200) + '）' : '')
  return text
}

// Defender 排除路径清单（单一事实源）：涵盖启动器、全局 npm（DSH 落点）、~/.dsh、
// npm 缓存、pnpm store（预装与后续插件解压落盘）以及用户级 Node 目录。
function defenderExclusionPaths() {
  const list = [
    path.dirname(app.getPath('exe')), // dshl 安装目录
    process.env.APPDATA ? path.join(process.env.APPDATA, 'npm') : '', // npm 全局目录（DSH 包）
    path.join(os.homedir(), '.dsh'), // DSH 配置 / profile / 会话
    // npm 共享缓存：安装时所有 tarball 都解在这里，实时扫描会造成 EBUSY/EPERM 类"即刻失败"，
    // 表现就是"更新要重试几次才成功"。LOCALAPPDATA 缺失时不要 join（会得到相对路径 'npm-cache'）。
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'npm-cache') : '',
    path.join(os.homedir(), '.npm'), // npm 在 HOME 下的另一种默认缓存位置
    // pnpm 内容寻址仓库与用户级 Node 目录：首装插件与兜底 Node 解压都在此处产生大量小文件
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'pnpm', 'store') : '',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'nodejs') : '',
  ].filter(Boolean)
  const seen = new Set()
  return list.filter((p) => {
    const key = p.toLowerCase()
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

// 启动时若发现即将通过官方 MSI 首装 Node.js，把 Defender 排除项合并到 MSI 的同一次 UAC 提权里：
// 既把 2 次 UAC 合并为 1 次，又确保排除项在 DSH 4 万+ 文件落盘之前生效。
function shouldDeferDefenderExclusionForMsi(report, cfg = Config) {
  if (!app.isPackaged || !IS_WIN) return false
  if (cfg && cfg.defExcludeTryVersion === app.getVersion()) return false
  const nodeStatus = report && report.node && report.node.status
  if (nodeStatus !== 'missing' && nodeStatus !== 'tooOld') return false
  if (process.env.DSHL_NODE_INSTALL === 'user' || (cfg && cfg.nodeInstallMode === 'user')) return false
  if (envDetect && typeof envDetect.detectVersionManager === 'function' && envDetect.detectVersionManager()) return false
  return true
}

// 只读探测当前缺失的 Defender 排除项（免管理员权限）；已试过本版本或读取失败返回空数组（fail-closed）
async function missingDefenderExclusions() {
  if (!app.isPackaged || !IS_WIN) return []
  if (Config.defExcludeTryVersion === app.getVersion()) return []
  const paths = defenderExclusionPaths()
  try {
    const cur = await readDefenderExclusions()
    const missing = paths.filter((p) => !cur.some((c) => c.toLowerCase() === p.toLowerCase()))
    if (!missing.length) {
      Config.defExcludeTryVersion = app.getVersion()
      try { saveConfig() } catch { /* noop */ }
      log('defender: 排除项已存在，跳过')
    }
    return missing
  } catch (e) {
    log('defender: 读取排除项失败（跳过合并）：' + (e && e.message ? e.message : String(e)))
    return []
  }
}

async function maybeApplyDefenderExclusion() {
  if (!app.isPackaged || !IS_WIN) return
  if (Config.defExcludeTryVersion === app.getVersion()) return
  Config.defExcludeTryVersion = app.getVersion()
  try { saveConfig() } catch { /* noop */ }
  const paths = defenderExclusionPaths()
  log('defender: 检查排除项（' + paths.join('；') + '）…')
  try {
    const cur = await readDefenderExclusions()
    const missing = paths.filter((p) => !cur.some((c) => c.toLowerCase() === p.toLowerCase()))
    if (!missing.length) {
      log('defender: 排除项已存在，跳过')
      return
    }
    log('defender: 缺少排除项 ' + missing.join('、') + '，请求添加（将弹出一次 UAC 授权）…')
    const result = await addDefenderExclusions(missing)
    log('defender: ' + result)
  } catch (e) {
    log('defender: 检查/添加排除项失败：' + (e && e.message ? e.message : String(e)))
  }
}

// 安装任务进度/日志推送（主进程 → 控制台；控制台未打开时由环形缓冲兜底，重开时快照恢复）
function pushEnv(patch) {
  const j = patch && patch.job
  // 静默迁移任务失败：记录重试节流（24h），避免每次启动都重复长时间失败安装
  if (j && j.migrate && j.status === 'failed') {
    Config.dshMigrateRetryAt = Date.now() + 24 * 60 * 60 * 1000
    try { saveConfig() } catch { /* noop */ }
    log(`DSH 迁移到全局 npm 失败，24 小时后自动重试：${j.error || ''}`)
  }
  if (consoleSurfaceHandle) consoleSurfaceHandle.send('dsh:env', JSON.stringify(patch))
}

// 日志轮转：超过 1MB 自动转存 .1/.2/.3，保留最近 3 份
const LOG_MAX_BYTES = 1024 * 1024
const LOG_KEEP = 3
function rotateFileSync(file, maxBytes = LOG_MAX_BYTES, keep = LOG_KEEP) {
  try {
    if (fs.statSync(file).size <= maxBytes) return
    for (let i = keep - 1; i >= 1; i--) {
      try { if (fs.existsSync(`${file}.${i}`)) fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`) } catch { /* noop */ }
    }
    try { fs.renameSync(file, `${file}.1`) } catch { /* noop */ }
  } catch { /* 文件不存在 */ }
}

function log(message) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true })
    rotateFileSync(TRAY_LOG)
    // 本地时间戳（sv-SE 格式即 YYYY-MM-DD HH:mm:ss）；此前用 toISOString 是 UTC，排查时极易与系统时间对不上
    // 统一脱敏：sk- key / token / 鉴权头 / URL 凭据在落盘前替换（反馈与诊断包复用同一文本，因此天然安全）
    fs.appendFileSync(TRAY_LOG, `[${new Date().toLocaleString('sv-SE', { hour12: false })}] ${redact(message)}\n`)
  } catch { /* 日志失败不致命 */ }
}

// 节流日志：监听 PID / 进程表的取证在轮询里每 300~600ms 跑一次，失败信息不能每次都刷屏，
// 但也不能像旧实现那样把 execFile 的 err 直接吞掉 —— 那正是"查不到监听者"被误当"端口空闲"的起点。
const throttledLogAt = new Map()
function logThrottled(key, message, everyMs = 60000) {
  const now = Date.now()
  const last = throttledLogAt.get(key) || 0
  if (now - last < everyMs) return
  throttledLogAt.set(key, now)
  log(message)
}

// 逐字段应用配置（loadConfig 与"健康快照恢复后重载"共用，保证校验规则一致）
// 说明：nodeMajor 的旧默认值（22 / 24）可能已经随 Config 落盘进每个用户的 config.json。
// 目标升到 Node.js 26 LTS 后做一次显式迁移，否则老用户下次重装 Node 仍会装旧大版本；
// 迁移按"当前值 < 目标且迁移标记不是当前目标"判定，每个目标只迁移一次。
let configMigrationPending = false
function applyConfigJson(cfg) {
  // 标题栏颜色：dsh（跟随 DSH，默认）/ light / dark。旧字段 theme 不再读取——它当年是控制台主题，语义已变，
  // 继续沿用会让老配置（旧默认 light）把用户卡在"亮色"上而不是新的默认"跟随 DSH"。
  if (cfg.titlebarColor === 'dsh' || cfg.titlebarColor === 'light' || cfg.titlebarColor === 'dark') Config.titlebarColor = cfg.titlebarColor
  // 最近一次从 DSH 页面采到的明暗：DSH 页面重载/加载说明页时继续沿用它，不退回系统配色。
  if (cfg.lastDshTheme === 'light' || cfg.lastDshTheme === 'dark') Config.lastDshTheme = cfg.lastDshTheme
  if (typeof cfg.notify === 'boolean') Config.notify = cfg.notify
  if (typeof cfg.autoRestart === 'boolean') Config.autoRestart = cfg.autoRestart
  // 界面缩放：控制台 CSS zoom 与 DSH 页 zoomFactor 共用同一个值（50–200）。
  // 旧配置里两个值可能不同：优先 webZoom（Ctrl+滚轮也在改它），否则取 consoleZoom；超上限的旧 webZoom 收敛到 200。
  // 不再叠加系统 DPI（Chromium 已处理一次）。
  {
    const savedWeb = Number.isInteger(cfg.webZoom) && cfg.webZoom >= 50 && cfg.webZoom <= 300
    const savedConsole = Number.isInteger(cfg.consoleZoom) && cfg.consoleZoom >= 50 && cfg.consoleZoom <= 200
    if (savedWeb || savedConsole) {
      const z = Math.min(200, Math.max(50, savedWeb ? cfg.webZoom : cfg.consoleZoom))
      Config.consoleZoom = z
      Config.webZoom = z
      uiZoomLoaded = true
    }
  }
  // tabsEnabled：设置页开关已移除，恒为关闭（精简标题栏）；历史配置里的值不再生效
  // 桌面快捷键模式（默认开启；SELF_TEST 恒关）：旧配置没有这个键 → 本版起一次性自动开启并留痕，
  // 用户显式关闭则永远尊重（与插件默认代装的语义一致）。真正的启用还有"激活闸门"：
  // 桥就绪 + 登录辅助已被当前服务加载，否则本次按 web runtime 跑（见 desktopGate）。
  if (typeof cfg.desktopShell === 'boolean') {
    Config.desktopShell = cfg.desktopShell
  } else if (cfg.desktopShell === undefined) {
    Config.desktopShell = true
    Config.desktopShellAutoEnabledFor = app.getVersion()
  }
  if (typeof cfg.desktopShellAutoEnabledFor === 'string') Config.desktopShellAutoEnabledFor = cfg.desktopShellAutoEnabledFor
  if (Number.isInteger(cfg.port) && cfg.port >= 1024 && cfg.port <= 65535) Config.port = cfg.port
  if (typeof cfg.usageStats === 'boolean') Config.usageStats = cfg.usageStats
  // 接收端地址只认合法 https（回环 http 仅本地联调）；读坏/为空时保留默认，不拿垃圾地址发请求。
  if (typeof cfg.usageStatsUrl === 'string') {
    const endpoint = usageStats.normalizeEndpoint(cfg.usageStatsUrl)
    if (endpoint) Config.usageStatsUrl = endpoint
  }
  if (Number.isFinite(cfg.usageStatsAt) && cfg.usageStatsAt > 0) Config.usageStatsAt = cfg.usageStatsAt
  if (typeof cfg.feedbackWebhook === 'string') Config.feedbackWebhook = cfg.feedbackWebhook
  // 反馈分片上限（字符）：界面无入口，作者按飞书实测截断点调；0/缺失 = 用默认值
  if (Number.isFinite(cfg.feedbackChunkChars) && cfg.feedbackChunkChars > 0) Config.feedbackChunkChars = Math.floor(cfg.feedbackChunkChars)
  // 独立窗口几何：尺寸（≥640×480）+ 最大化 + 位置（多显示器变更时打开侧校验回退居中）
  if (Number.isInteger(cfg.webWindowWidth) && cfg.webWindowWidth >= 640) Config.webWindowWidth = cfg.webWindowWidth
  if (Number.isInteger(cfg.webWindowHeight) && cfg.webWindowHeight >= 480) Config.webWindowHeight = cfg.webWindowHeight
  if (typeof cfg.webWindowMaximized === 'boolean') Config.webWindowMaximized = cfg.webWindowMaximized
  if (Number.isInteger(cfg.webWindowX) && Number.isInteger(cfg.webWindowY)) { Config.webWindowX = cfg.webWindowX; Config.webWindowY = cfg.webWindowY }
  if (typeof cfg.harnessRoot === 'string' && cfg.harnessRoot) Config.harnessRoot = cfg.harnessRoot
  if (typeof cfg.nodePath === 'string' && cfg.nodePath) Config.nodePath = cfg.nodePath
  // 闸门装的那份 Node（与用户手写的 nodePath 分开：pin 不能反过来让闸门失效）
  if (typeof cfg.nodeGatePath === 'string') Config.nodeGatePath = cfg.nodeGatePath
  // 仅作诊断记录：闸门是否拦，只看当前生效的 Node 大版本
  if (typeof cfg.nodeGateDone === 'string') Config.nodeGateDone = cfg.nodeGateDone
  if (typeof cfg.dshVersion === 'string' && cfg.dshVersion) Config.dshVersion = cfg.dshVersion
  if (typeof cfg.pnpmVersion === 'string' && cfg.pnpmVersion) Config.pnpmVersion = cfg.pnpmVersion
  if (cfg.dshChannel === 'alpha' || cfg.dshChannel === 'latest') Config.dshChannel = cfg.dshChannel
  // 启动器自身的更新渠道：只认这两个值，写坏了就保持默认（绝不因为配置脏就去拉预发布包）
  if (cfg.launcherChannel === 'alpha' || cfg.launcherChannel === 'latest') Config.launcherChannel = cfg.launcherChannel
  // 启动器更新源：auto（GitHub 优先，失败回退国内加速）/ github（只用官方）/ domestic（只用国内源）。
  // 只认这三个值，写坏了回 auto（国内网络默认也能拿到更新）；升级前的旧配置没有这个键 → 同样回 auto。
  if (cfg.launcherUpdateSource === 'auto' || cfg.launcherUpdateSource === 'github' || cfg.launcherUpdateSource === 'domestic') {
    Config.launcherUpdateSource = cfg.launcherUpdateSource
  }
  // 自建镜像（可选）：放在国内对象存储/内网静态服务上的 latest.yml + 安装包目录。
  // 非法地址（非 http/https、空串之外的垃圾）直接丢空 —— 不拿坏地址去发更新请求。
  if (typeof cfg.launcherUpdateMirror === 'string') Config.launcherUpdateMirror = updater.normalizeMirror(cfg.launcherUpdateMirror)
  // 上次真正成功的源（github / mirror / proxy:<host>）：auto 模式下下次优先用它，避免反复卡 GitHub。
  if (typeof cfg.launcherUpdateSourceOk === 'string') Config.launcherUpdateSourceOk = cfg.launcherUpdateSourceOk.slice(0, 120)
  if (Number.isInteger(cfg.nodeMajor)) Config.nodeMajor = cfg.nodeMajor
  if (typeof cfg.nodeMajorMigratedTo === 'string' && cfg.nodeMajorMigratedTo) Config.nodeMajorMigratedTo = cfg.nodeMajorMigratedTo
  // 目标 DSH 的 Node 要求（更新预检时记下）：让环境页在"还没升级成功"时也能给出 Node 升级入口。
  Config.dshTargetEngines = null
  if (cfg.dshTargetEngines && typeof cfg.dshTargetEngines === 'object'
    && typeof cfg.dshTargetEngines.range === 'string' && cfg.dshTargetEngines.range) {
    Config.dshTargetEngines = {
      version: String(cfg.dshTargetEngines.version || ''),
      range: cfg.dshTargetEngines.range,
    }
  }
  // 旧默认值（22 → 24 → 26）：目标大版本提升后做一次性迁移并落标记；
  // 标记已经是当前目标时不再改，避免每次启动都覆盖（用户显式选定的同目标值保持不变）。
  const targetNodeMajor = envDetect.DEFAULT_NODE_MAJOR
  if (Number.isInteger(Number(cfg.nodeMajor)) && Number(cfg.nodeMajor) < targetNodeMajor
    && String(Config.nodeMajorMigratedTo || '') !== String(targetNodeMajor)) {
    Config.nodeMajor = targetNodeMajor
    Config.nodeMajorMigratedTo = String(targetNodeMajor)
    configMigrationPending = true
  }
  if (typeof cfg.nodeMirror === 'string') Config.nodeMirror = cfg.nodeMirror
  if (typeof cfg.npmRegistry === 'string') Config.npmRegistry = cfg.npmRegistry
  // 上次安装/更新实际使用的 npm 全局根（探测侧据此找回"装到哪儿"的 DSH）：
  // 只认绝对路径——配置写坏了就当作没记账，绝不拿相对路径去拼扫描目录
  if (typeof cfg.npmGlobalRoot === 'string' && path.isAbsolute(cfg.npmGlobalRoot)) Config.npmGlobalRoot = cfg.npmGlobalRoot
  // Node 安装方式：msi（默认，官方安装包，与官网 .msi 一致，需一次管理员授权）/ user（用户级 zip 兜底）
  if (cfg.nodeInstallMode === 'msi' || cfg.nodeInstallMode === 'user') Config.nodeInstallMode = cfg.nodeInstallMode
  // 上次真正成功的 npm 源（'default' = 不带 --registry、用 npm 自身配置）：下次优先试它
  if (typeof cfg.dshRegistryOk === 'string') Config.dshRegistryOk = cfg.dshRegistryOk
  if (Number.isFinite(cfg.dshUpdateCheckedAt) && cfg.dshUpdateCheckedAt > 0) Config.dshUpdateCheckedAt = cfg.dshUpdateCheckedAt
  if (Number.isFinite(cfg.dshMigrateRetryAt) && cfg.dshMigrateRetryAt > 0) Config.dshMigrateRetryAt = cfg.dshMigrateRetryAt
  if (typeof cfg.defExcludeTryVersion === 'string') Config.defExcludeTryVersion = cfg.defExcludeTryVersion
  if (typeof cfg.panelHideNotified === 'boolean') Config.panelHideNotified = cfg.panelHideNotified

  // 崩溃提示的"已读/已关闭"记账：按上次崩溃的启动时间戳去重，避免同一条提示每次开控制台都出现
  if (typeof cfg.crashNoticeSeen === 'string') Config.crashNoticeSeen = cfg.crashNoticeSeen
  if (typeof cfg.crashNoticeDismissed === 'string') Config.crashNoticeDismissed = cfg.crashNoticeDismissed
  // 连续异常退出记账（只用于提示分级，不做任何自动动作）：类型不符回默认值
  if (Number.isInteger(cfg.crashStreak) && cfg.crashStreak >= 0 && cfg.crashStreak <= 99) Config.crashStreak = cfg.crashStreak
  if (typeof cfg.lastCrashReportedAt === 'string') Config.lastCrashReportedAt = cfg.lastCrashReportedAt
  // 插件市场（dshmarket）自动安装记账：每个启动器版本只自动尝试一次
  if (typeof cfg.pluginMarketAutoTryVersion === 'string') Config.pluginMarketAutoTryVersion = cfg.pluginMarketAutoTryVersion
  if (typeof cfg.pluginMarketDeclined === 'boolean') Config.pluginMarketDeclined = cfg.pluginMarketDeclined
  // 老用户没有首装选择字段：保留既有默认代装；新用户 pending 必须显式选择。
  Config.pluginSetupChoice = ['pending', 'install', 'skip'].includes(cfg.pluginSetupChoice)
    ? cfg.pluginSetupChoice : (cfg.pluginSetupChoice === undefined ? 'install' : 'pending')
  // 缺字段/null 是旧版默认全装；显式清单按首装时所选保存，升级不扩大选择（剔除已退出预装的 id / 继承继任槽位 id）。
  Config.pluginSetupSelectedIds = migratePersistedPluginSetupSelection(cfg.pluginSetupSelectedIds, Config.pluginSetupChoice)
  // 推荐插件（npm 分发）默认自动安装记账：每个启动器版本只自动尝试一次；
  // pluginAutoDeclined 记「用户手动卸载过」的插件 id，卸载过的以后不再自动装回来（手动装回来会清除）。
  if (typeof cfg.pluginAutoInstallTriedVersion === 'string') Config.pluginAutoInstallTriedVersion = cfg.pluginAutoInstallTriedVersion
  // 退役插件（已从注册表摘掉的 MCP Lens）自动卸载记账：清理成功才写，失败下次启动再补
  if (typeof cfg.pluginRetiredCleanupVersion === 'string') Config.pluginRetiredCleanupVersion = cfg.pluginRetiredCleanupVersion
  if (cfg.pluginAutoDeclined && typeof cfg.pluginAutoDeclined === 'object' && !Array.isArray(cfg.pluginAutoDeclined)) {
    for (const [id, val] of Object.entries(cfg.pluginAutoDeclined)) {
      if (typeof id === 'string' && id && val === true) Config.pluginAutoDeclined[id] = true
    }
  }
  // 已改插件但还没重启生效（批量安装/卸载时攒着，避免装一个重启一次）
  if (cfg.pluginPendingRestart && typeof cfg.pluginPendingRestart === 'object' && !Array.isArray(cfg.pluginPendingRestart)) {
    const c = Number(cfg.pluginPendingRestart.count)
    if (Number.isFinite(c) && c > 0) Config.pluginPendingRestart.count = Math.min(99, Math.floor(c))
    if (Array.isArray(cfg.pluginPendingRestart.names)) {
      Config.pluginPendingRestart.names = cfg.pluginPendingRestart.names.filter((n) => typeof n === 'string' && n).slice(0, 20)
    }
  }
  // 插件备注（按插件 id 存，纯本地标注；控制台卡片上看得到，不参与安装逻辑）
  if (cfg.pluginNotes && typeof cfg.pluginNotes === 'object' && !Array.isArray(cfg.pluginNotes)) {
    for (const [key, val] of Object.entries(cfg.pluginNotes)) {
      if (typeof key === 'string' && key && typeof val === 'string' && val) Config.pluginNotes[key] = val.slice(0, 500)
    }
  }
  // 安全模式备份的落点（只认结构合理的记录；路径在恢复时还会再校验存在性）
  Config.pluginSafeModeBackup = null
  const safe = cfg.pluginSafeModeBackup
  if (safe && typeof safe === 'object'
    && typeof safe.manifest === 'string' && safe.manifest
    && typeof safe.patch === 'string') {
    Config.pluginSafeModeBackup = {
      at: typeof safe.at === 'string' ? safe.at : '',
      manifest: safe.manifest,
      patch: safe.patch,
      patchExisted: typeof safe.patchExisted === 'boolean' ? safe.patchExisted : undefined,
      removed: Array.isArray(safe.removed) ? safe.removed.filter((x) => typeof x === 'string').slice(0, 64) : [],
    }
  }
  // 按插件隔离（只禁用冲突元凶）的备份落点；与安全模式互不覆盖，各自可整体恢复
  Config.pluginQuarantine = null
  const quarantine = cfg.pluginQuarantine
  if (quarantine && typeof quarantine === 'object'
    && typeof quarantine.manifest === 'string' && quarantine.manifest
    && typeof quarantine.patch === 'string') {
    Config.pluginQuarantine = {
      at: typeof quarantine.at === 'string' ? quarantine.at : '',
      manifest: quarantine.manifest,
      patch: quarantine.patch,
      patchExisted: typeof quarantine.patchExisted === 'boolean' ? quarantine.patchExisted : undefined,
      disabled: Array.isArray(quarantine.disabled) ? quarantine.disabled.filter((x) => typeof x === 'string').slice(0, 64) : [],
      removedFromBundles: Array.isArray(quarantine.removedFromBundles)
        ? quarantine.removedFromBundles.filter((x) => typeof x === 'string').slice(0, 64) : [],
    }
  }
  // 默认代装被版本门禁挡住时的「未装上清单」提醒：跨重启保留，直到用户点过确认后清除
  Config.pluginGateNotice = null
  if (cfg.pluginGateNotice && typeof cfg.pluginGateNotice === 'object' && Array.isArray(cfg.pluginGateNotice.items)) {
    const items = cfg.pluginGateNotice.items
      .filter((x) => x && typeof x === 'object' && typeof x.npm === 'string' && x.npm)
      .slice(0, 32)
      .map((x) => ({
        id: String(x.id || ''),
        name: String(x.name || x.npm),
        npm: String(x.npm),
        version: String(x.version || ''),
        dshVersion: String(x.dshVersion || ''),
      }))
    if (items.length) {
      Config.pluginGateNotice = {
        at: Number.isFinite(cfg.pluginGateNotice.at) && cfg.pluginGateNotice.at > 0 ? cfg.pluginGateNotice.at : 0,
        items,
      }
    }
  }
  // 旧版「随包 payload」→ npm 版本的一次性迁移：只做一次，避免每次启动都读 profile
  if (typeof cfg.bridgePayloadMigrated === 'string') Config.bridgePayloadMigrated = cfg.bridgePayloadMigrated
  // 通知分类开关与「每版本只提醒一次」记账：类型不符一律回默认值（缺省即默认）
  if (cfg.notifyCategories !== undefined) Config.notifyCategories = notifyPolicy.normalizeNotifyCategories(cfg.notifyCategories)
  if (typeof cfg.notifiedLauncherVersion === 'string') Config.notifiedLauncherVersion = cfg.notifiedLauncherVersion
  if (typeof cfg.notifiedDshVersion === 'string') Config.notifiedDshVersion = cfg.notifiedDshVersion
}

/** 原子落盘：同目录临时文件 → fsync → rename。失败抛错，由调用方决定语义。 */
function writeFileAtomicSync(file, text, mode) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`
  let fd
  try {
    fd = fs.openSync(temp, 'w', mode === undefined ? 0o600 : mode)
    fs.writeFileSync(fd, text)
    try { fs.fsyncSync(fd) } catch { /* 某些文件系统不支持 fsync：rename 仍是原子的 */ }
    fs.closeSync(fd)
    fd = undefined
    fs.renameSync(temp, file)
  } catch (err) {
    try { if (fd !== undefined) fs.closeSync(fd) } catch { /* noop */ }
    try { fs.unlinkSync(temp) } catch { /* noop */ }
    throw err
  }
}

function loadConfig() {
  firstRun = !fs.existsSync(CONFIG_PATH)
  if (firstRun) return
  let text = ''
  try {
    text = fs.readFileSync(CONFIG_PATH, 'utf8')
  } catch (err) {
    // 读失败不是"配置坏了"：可能是权限/占用，别动文件，也别把默认值写回去。
    log('config read failed, using defaults: ' + ((err && err.message) || String(err)))
    return
  }
  try {
    applyConfigJson(JSON.parse(text))
    if (configMigrationPending) {
      configMigrationPending = false
      saveConfig() // 立刻落盘迁移标记：避免下次启动又按旧默认值判断一遍
      log(`config migrated: nodeMajor → ${Config.nodeMajor}（Node.js LTS）`)
    }
  } catch (err) {
    // JSON 语法错误才是真的损坏：留一份备份、用默认值重建一份可用配置，并让用户知道。
    // 其他异常（applyConfigJson 内部）只记日志，不覆盖原文件。
    const corrupt = err instanceof SyntaxError
    let backup = ''
    if (corrupt) {
      backup = `${CONFIG_PATH}.corrupt-${new Date().toISOString().replace(/[:.]/gu, '-')}`
      try { fs.copyFileSync(CONFIG_PATH, backup) } catch { backup = '' }
      try { writeFileAtomicSync(CONFIG_PATH, JSON.stringify(Config, null, 2)) } catch { /* noop */ }
    }
    log('config parse failed, using defaults' + (backup ? '（已备份为 ' + path.basename(backup) + '）' : '') + '：' + ((err && err.message) || String(err)))
    if (corrupt && !SELF_TEST) {
      notify('DeepSeek Harness Launcher',
        backup
          ? `配置文件损坏，已备份为 ${path.basename(backup)}，本次以默认设置运行`
          : '配置文件损坏，本次以默认设置运行',
        undefined, 'recovery')
    }
  }
}

// 健康快照恢复后：先将内存 Config 复位到默认值，再从磁盘重新加载快照（防止快照中缺省/空值字段被旧内存脏值残留并反写覆盖）
function mergeConfigFromDisk() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
    resetConfigToDefaults()
    applyConfigJson(parsed)
    if (configMigrationPending) {
      configMigrationPending = false
      saveConfig()
    }
    log('config re-merged from disk after recovery')
  } catch (err) { log('config reload failed: ' + err.message) }
}

let configSaveWarned = false
function warnConfigSaveFailure(message) {
  if (configSaveWarned || SELF_TEST) return
  configSaveWarned = true
  notify('DeepSeek Harness Launcher',
    `设置未能保存到磁盘（${String(message).slice(0, 80)}）：本次修改只在当前运行有效`, undefined, 'recovery')
}

function saveConfig() {
  if (configRestoreInProgress) {
    log('config save skipped while checkpoint restore is in progress')
    return false
  }
  try {
    writeFileAtomicSync(CONFIG_PATH, JSON.stringify(Config, null, 2))
    return true
  } catch (err) {
    const message = (err && err.message) || String(err)
    log('failed to save config: ' + message)
    warnConfigSaveFailure(message)
    return false
  }
}

function defaultHarnessRoot() {
  if (IS_WIN) {
    const legacy = 'E:\\deepseek-harness'
    if (fs.existsSync(legacy)) return legacy
  }
  return path.join(os.homedir(), 'deepseek-harness')
}

function resolveHarnessRoot() {
  const candidates = [Config.harnessRoot, args.harnessRoot].filter(Boolean)
  for (const c of candidates) {
    if (fs.existsSync(c)) return c
    log('configured harness root not found: ' + c)
  }
  return defaultHarnessRoot()
}

// ---------- 图标（彩色 DeepSeek 鲸鱼，托盘/任务栏/打包图标统一，不再做深浅色切换） ----------
let IconNormal = null
let IconBlank = null

function loadIcons() {
  if (IS_WIN) {
    IconNormal = nativeImage.createFromPath(path.join(ASSETS_DIR, 'ds.ico'))
    IconBlank = nativeImage.createFromPath(path.join(ASSETS_DIR, 'blank.ico'))
  } else {
    // macOS / Linux：彩色鲸鱼 PNG（不再用模板图，颜色以图为准）
    IconNormal = nativeImage.createFromPath(path.join(ASSETS_DIR, 'dsTemplate.png'))
    IconBlank = nativeImage.createFromPath(path.join(ASSETS_DIR, 'blankTemplate.png'))
  }
  if (!IconNormal || IconNormal.isEmpty()) log('tray icon missing: run `npm run build:assets` first')
}

function setTrayImage(img) {
  if (tray && img && !img.isEmpty()) { try { tray.setImage(img) } catch { /* noop */ } }
}

// ---------- 工具 ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function debounce(fn, ms) {
  let t = null
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms) }
}

// ---------- 服务器（DshServer.cs + TcpPid.cs 移植） ----------
// 服务启停互斥标志：停止过程中重复点击/重复调用只允许一次真正执行；看门狗兜底复位
// （底层 taskkill 卡住时标志会永久停在 true → 表现为"点停止没反应、按钮变灰、服务不停"）。
// 逻辑在 service-stop-guard.js（纯函数、可单测）。
const STOP_WATCHDOG_MS = stopGuard.DEFAULT_TIMEOUT_MS

function beginServiceStop() {
  return stopGuard.beginStop({
    timeoutMs: STOP_WATCHDOG_MS,
    onTimeout: () => {
      log(`stop watchdog fired after ${STOP_WATCHDOG_MS}ms：停止流程未在预期时间内结束，看门狗标志已复位；在途停止任务仍受保护（服务可能仍在运行，请查看日志/手动结束进程）`)
      try { lifecycle.emit('service.stopTimeout', { ms: STOP_WATCHDOG_MS }) } catch { /* noop */ }
      broadcastState()
    },
  })
}

function endServiceStop() {
  stopGuard.endStop()
}

function serviceStopping() {
  return stopGuard.isStopping() || serviceStopPromise !== null
}

// DSH 自重启识别（详见 service-handover.js）：我们的 child 退出后，端口可能正被它克隆出的后继持有。
// 认领窗口分两档：端口空档且没有匹配候选时短等（真崩溃不必拖久），有匹配候选时等够它 bind。
const HANDOVER_POLL_MS = 300
const HANDOVER_SETTLE_MS = 3000
// 后继已被命令行签名认出来、但还没绑上端口的等待上限。
// 空载冷启动实测 3.5~4.5s；自检在机器有负载时实测到 11~12s（AV/多实例/磁盘冷读），
// 8s 会在这种时候误判"服务消失"→ 去抢端口（双实例事故的第二种成因）。
// 2026-11 实测：本机 64 次成功交接 p95 18.4s、max 19.8s，另有 2 次 20.6s/20.4s 的 crash 误判
// （后继其实活着、只是还没 bind）；dshmarket 的 restart helper 对同一冷启动等 45s+8s。故上限提到 45s。
// 注意：只有"本世代创建、仍存活的签名候选"存在时才等满上限；候选退出/属于上一代则回到短窗口（见 runHandover）。
const HANDOVER_MAX_MS = 45000
const HANDOVER_SCAN_MS = 600 // 进程表取证节流（PowerShell 单次约 0.7~1s，不能进每轮的轮询）
const CMDLINE_TIMEOUT_MS = 6000 // PowerShell 冷启动 + AV 扫描实测可到 3~4s，超时会让识别退化成"外部实例"
const TOKEN_TAIL_MS = 15000 // child 退出后继续读它的 stdout 多久：克隆体可能继承同一根管道
const TOKEN_GRACE_MS = 1200 // stdout 已到 EOF 时的收尾宽限（确认没有半行 token 卡在缓冲里）
const ADOPT_DOWN_CONFIRM_MS = 6000 // 端口连续多久没人应答才判定服务消失
const TRACK_WATCHDOG_MS = 2000 // onTick 周期：非自有世代的存活性采样间隔
const OWNER_VERIFY_EVERY_TICKS = 10 // 认领/接管世代约每 20s 复核一次端口持有者
const RESTART_COOLDOWN_MS = 10000

const server = {
  child: null,
  adoptedPid: 0,
  adoptedAlive: false,
  claimedPid: 0, // DSH 自重启后继：命令行与本轮启动签名一致，已认领
  claimedAlive: false,
  launchSig: null, // { script, args }，与实际 spawn argv 同源（认领的唯一判据）
  genStartedAt: 0, // 本世代 spawn 时刻（ms）：用于把"上一代遗留的同签名进程"从后继候选中剔掉
  authPending: false, // 服务在跑但没拿到本轮访问凭据（token），页面需要一次由启动器发起的重启
  tokenPending: false, // 认领后的 stdout 尾读窗口内，token 有无尚未定案
  tailGen: -1, // 尾读窗口所属世代
  tailOpen: false, // 该世代的 stdout 是否仍在读（克隆体可能继承了管道）
  settling: false, // 交接裁决中
  settlingServing: false, // 裁决期间端口是否有人应答（控制台据此在"运行中/正在自动重启"之间取舍）
  handover: null, // 最近一次交接裁决（{ at, fromPid, toPid, verdict, source, elapsedMs }），诊断用
  handoverPromise: null, // 进行中的裁决：停止/退出路径先等它收敛，避免"停了旧的、活着新的"
  gen: 0, // 世代号：spawn/接管/停止自增，让过期的尾读与裁决自我作废（认领不换世代）
  stopping: false,
  blockedReason: '',
  suggestedPort: 0,
  launchUrl: null, // 本轮服务 stdout 打印的访问地址（新 DSH 带一次性 token，形如 ?token=xxx）；null=未知/无鉴权
  phaseLine: '', // 启动期"当前环节"：服务进程最近一条插件日志（说明页在"等待端口就绪"后面显示它）
  phaseAt: 0, // 上面那行到达的时间（页面据此显示"（N 秒前）"，避免把已过去的事说成"正在"）
  phaseFrom: '', // 这行是谁写的：service=服务进程输出；launcher=启动器自己的真实动作（装插件）
  errTail: [], // 子进程 stderr 尾部若干行：**失败原因的唯一来源**（server.err.log 是同一份证据的落盘）
  // 插件没生效的证据：DSH 对「bundle 被跳过 / 行没激活」只写 stderr、不影响启动，
  // 于是服务一切正常、插件页却显示"已安装"，重启永远不生效（2026-09-29 事故）。
  // 逐行增量解析：errTail 是 60 行环形缓冲，几秒后就可能把启动期那几行挤掉。
  activationWindow: [], // 最近几行 stderr 的滑动窗口（warning 头 + 紧随的条目行要一起看）
  activationIssues: [], // 本轮启动里解析出的问题条目（去重，随世代清空）
  activationAutoOpened: false, // required 插件失败时是否已自动打开恢复页（每世代只自动一次）
  uiPageHealthy: false, // 页面实际已加载真实 DSH 界面（有可见聊天输入框）→ 覆盖过期的激活证据
  failureSnippetLogged: '', // 失败页缺冲突原文时已记录过的片段（同内容只记一次，避免刷屏）
  consoleTrail: [], // 本轮启动的浏览器控制台尾部（只收启动诊断相关消息，用于失败页无冲突原文时定位）
  startPromise: null, // 进行中的启动：并发调用共用同一次启动，不再 spawn 第二个 dsh web 抢同一个端口
  expectCrash: false, // 测试/主动 kill 用：这次退出是我们造成的，跳过交接裁决直接走崩溃路径
  owned() { return !!this.child && this.child.exitCode === null && this.child.signalCode === null },
  claimed() { return this.claimedPid !== 0 && this.claimedAlive },
  // 我们负责的服务 = 自己拉起的 + 认领的后继（两者都会被停止/换端口/健康记账；外部接管实例不算）
  managed() { return this.owned() || this.claimed() },
  running() { return this.managed() || (this.adoptedPid !== 0 && this.adoptedAlive) },
  origin() {
    if (this.owned()) return 'owned'
    if (this.claimed()) return 'claimed'
    return this.adoptedPid ? 'external' : 'none'
  },
  displayPid() {
    if (this.owned()) return this.child.pid
    return this.claimed() ? this.claimedPid : this.adoptedPid
  },
}

// WebUI 应加载的地址：新 DSH（v0.1.2-rc.1 起）每次启动生成一次性 launch token，
// 首次访问带 token 的地址才能换取浏览器 cookie（默认 30 天），之后裸地址凭 cookie 也可用。
// 有 token 就带 token 加载（顺带续期），没有（旧版 DSH / 外部接管服务看不到其 stdout）退回裸地址。
function uiUrl() {
  return server.launchUrl || WEB_URL
}

// 服务阶段（供 WebUI 壳/说明页展示）：starting=正在启动 / stopping=正在停止 / restarting=看护重启中 / ready=就绪 / stopped=未运行
let serverRestarting = false
function servicePhase() {
  if (server.child && server.child.__starting) return 'starting'
  if (serviceStopping()) return 'stopping'
  // 交接裁决中不能塌成"已停止"：端口还有人应答就是运行中，否则算自动重启中
  if (server.settling) return server.running() || server.settlingServing ? 'ready' : 'restarting'
  if (serverRestarting) return 'restarting'
  if (server.running()) return 'ready'
  return 'stopped'
}

// ---------- 状态说明页的步骤进度（loading:progress 推送） ----------
// 说明页是静态页，只能靠推送知道"现在第几步"；步骤表与里程碑键在 start-progress.js。
let runningProgress = null // { reason, steps:[{key,label}], index, startedAt }

function beginLoadingProgress(reason) {
  const steps = startProgress.stepsFor(reason)
  runningProgress = steps.length ? { reason, steps, index: 0, startedAt: Date.now() } : null
  server.phaseLine = '' // 新一轮流程：上一轮的"当前环节"作废
  server.phaseAt = 0
  server.phaseFrom = ''
  pushLoadingProgress()
}

// 里程碑打点：命中当前流程的步骤就前进（不在表里的键忽略 —— 各流程共用 handleStart/startServer）
function markLoadingProgress(key) {
  if (!runningProgress) return
  if ((runningProgress.steps[runningProgress.index] || {}).key === key) return
  const idx = runningProgress.steps.findIndex((s) => s.key === key)
  if (idx < 0) return
  runningProgress.index = idx
  pushLoadingProgress()
}

function loadingProgressPayload() {
  if (!runningProgress) return null
  const step = runningProgress.steps[runningProgress.index]
  return {
    reason: runningProgress.reason,
    step: runningProgress.index + 1,
    total: runningProgress.steps.length,
    label: step ? step.label : '',
    startedAt: runningProgress.startedAt,
    // 当前环节：服务进程最近一条插件日志（'' = 没有可展示的，页面显示 phaseFallback）
    phase: server.phaseLine || '',
    phaseAt: server.phaseAt || 0,
    // 这一行是服务进程日志还是启动器自己的动作 —— 页面前缀据此变化，不把启动器的动作冒充成服务日志
    phaseFrom: server.phaseFrom || '',
    // 兜底文案由主进程给：文案只有一处定义（start-progress.js），页面不自己编一套
    phaseFallback: startProgress.PHASE_FALLBACK,
  }
}

// 启动期"当前环节"采集：只认服务进程自己打印的插件日志（`[名字] …`），存最后一条供说明页展示。
// 按行缓冲交给 start-progress.createPhaseReader（chunk 会把一行劈成两半，残行不能当环节展示）。
function noteChildPhase(child, chunk) {
  if (!child || !child.__starting || !child.__phase) return
  const picked = child.__phase.push(String(chunk))
  if (!picked) return
  server.phaseLine = picked
  server.phaseAt = Date.now()
  server.phaseFrom = 'service'
}

/**
 * 说明页的「当前环节」—— 插件批次期间由启动器自己写。
 * 那个时候服务已经停了，没有任何服务进程输出可转述；不写这一行，页面就会停在
 * 「第 N 步 · 停止旧服务 + 服务进程暂无输出」，用户看到的就是"卡在启动"。
 * 这里只写**真实在做的事**（正在装哪个插件、在等什么），不猜、不美化。
 */
function noteLauncherPhase(text) {
  server.phaseLine = String(text || '')
  server.phaseAt = text ? Date.now() : 0
  server.phaseFrom = text ? 'launcher' : ''
  pushLoadingProgress()
}

// 只推给"正显示说明页"的标签视图；页面再按 reason 过滤（失败页 reason 不同 → 不显示步骤行）
function pushLoadingProgress(only) {
  if (SELF_TEST) return
  const payload = loadingProgressPayload()
  const targets = only ? [only] : webTabs.map((t) => t.view && t.view.webContents)
  for (const wc of targets) {
    if (!wc || wc.isDestroyed()) continue
    if (!(wc.getURL() || '').includes('loading.html')) continue
    try { wc.send('loading:progress', payload) } catch { /* noop */ }
  }
}

function portOpenAt(port) {
  return new Promise((resolve) => {
    let done = false
    const finish = (ok) => { if (done) return; done = true; try { sock.destroy() } catch { /* noop */ } resolve(ok) }
    const sock = net.connect({ host: HOST, port })
    sock.setTimeout(400, () => finish(false))
    sock.once('connect', () => finish(true))
    sock.once('error', () => finish(false))
  })
}

function portOpen() {
  return portOpenAt(PORT)
}

// 从 start 起向上找第一个空闲端口（最多试 30 个，越界返回 0）：给"端口被占用"场景提供可直接切换的建议
async function findFreePort(start) {
  for (let i = 0; i < 30; i++) {
    const p = start + i
    if (p < 1024 || p > 65535) break
    if (!(await portOpenAt(p))) return p
  }
  return 0
}

// 真正「能不能 bind」的判定：Windows 上端口可能被系统保留、或被出站连接的临时端口占用，
// 此时 listen 会报 EACCES，而 connect 探测却显示"空闲"——只有实际 bind 才看得出来。
function canBindPort(port) {
  return new Promise((resolve) => {
    const srv = net.createServer()
    let done = false
    const finish = (ok) => {
      if (done) return
      done = true
      try { srv.close() } catch { /* noop */ }
      resolve(ok)
    }
    srv.once('error', () => finish(false))
    srv.listen(port, HOST, () => finish(true))
    setTimeout(() => finish(false), 1200)
  })
}

/** 从 preferred 起找一个真的能 bind 的空闲端口（找不到返回 0）。 */
async function findBindablePort(preferred) {
  const start = preferred >= 1024 && preferred <= 65535 ? preferred : 15081
  for (let i = 0; i < 30; i++) {
    const p = start + i
    if (p > 65535) break
    if (await canBindPort(p)) return p
  }
  return 0
}

// 监听 PID 的取证在 service-listener.js（纯解析 + 可注入 IO）：netstat 为主；
// 端口确实有人应答、netstat 却没给出 PID 时，用 Get-NetTCPConnection 兜底（带缓存，单次 1.6~2.3s）。
// 失败/查不到一律回 0 供旧调用点维持原语义，但 unknown/兜底证据会写进日志 —— 不再像旧实现那样静默。
const listenerResolver = listenerProbe.createListenerResolver({
  isWin: IS_WIN,
  host: HOST,
  execFileImpl: execFile,
  runPwshImpl: runPwsh,
})

// 监听取证的三态结果（found / absent / unknown）。unknown 的判决语义是"不可判定"，
// 绝不能当成"没有监听者" —— 交接/占位裁决用它来避开"取证失败→误判崩溃/误换端口"。
// 旧调用点继续用 findListenPid()（只取 PID，0 兼容旧语义）。
async function findListener() {
  try {
    const r = await listenerResolver.resolve(PORT, { probePortOpen: portOpen })
    const d = r.diag || {}
    if (r.status === 'unknown') {
      const primary = d.primary || d
      const fallback = d.primary ? `；Get-NetTCPConnection 兜底 code=${d.code || 'n/a'}${d.stderr ? ' ' + d.stderr : ''}` : ''
      logThrottled('listener-unknown-' + (primary.code || 'n/a'),
        `端口 ${PORT} 监听者无法核实：netstat code=${primary.code || 'n/a'} killed=${!!primary.killed}${primary.signal ? ' signal=' + primary.signal : ''} 耗时=${primary.ms || '?'}ms 字节=${primary.bytes || 0}${fallback}（总耗时 ${r.totalMs}ms）`)
    } else if (r.via === 'net-tcp') {
      logThrottled('listener-fallback-hit', `端口 ${PORT} 监听者经 Get-NetTCPConnection 兜底识别（PID ${r.pid}${r.ambiguous ? '，多候选歧义' : ''}）`)
    }
    return r
  } catch (err) {
    logThrottled('listener-resolve-error', '监听者取证异常：' + ((err && err.message) || String(err)))
    return { status: 'unknown', pid: 0, via: 'none', ambiguous: false, diag: {}, cached: false, totalMs: 0 }
  }
}

async function findListenPid() {
  const r = await findListener()
  return r.status === 'found' ? r.pid : 0
}

// 读某 PID 的完整命令行。拿不到一律返回 ''：调用方按"不可判定"处理，绝不凭猜测认领别人的进程。
async function readCmdline(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return ''
  if (IS_WIN) {
    const r = await runPwsh(`(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue).CommandLine`, { timeoutMs: CMDLINE_TIMEOUT_MS })
    return r.ok ? r.stdout.trim() : ''
  }
  try {
    // /proc 以 NUL 分隔 argv，本身没有引号语义：含空格的参数补上引号，交给 splitCmdline 原样还原
    return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean)
      .map((t) => (/\s/.test(t) ? `"${t}"` : t)).join(' ')
  } catch { return '' }
}

// 可能是"我们这一轮 DSH 的后继"的进程：命令行里出现启动脚本的 node 进程。
// needle 只用来缩小 POSIX 侧的扫描范围；真正的判定在 matchLaunchSig（逐参数比对）。
// Windows 分支额外带回进程创建时间（.NET ticks）：用来剔除上一代遗留的同签名进程，
// 避免历史孤儿被当成"本次自重启的后继"而把真崩溃拖进长等待窗口。
async function dshSuccessorCandidates(needle) {
  const out = []
  if (IS_WIN) {
    const r = await runPwsh('Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" -ErrorAction SilentlyContinue | ForEach-Object { "$($_.ProcessId);$($_.CreationDate.ToUniversalTime().Ticks);$($_.CommandLine)" }', { timeoutMs: CMDLINE_TIMEOUT_MS })
    if (!r.ok) {
      logThrottled('successor-scan-failed', `后继进程扫描失败（PowerShell code=${r.code || 'n/a'}）：${(r.stderr || '').trim().slice(0, 200) || '无 stderr'}`)
      return out
    }
    for (const line of r.stdout.split(/\r?\n/)) {
      const sep = line.indexOf(';')
      if (sep < 0) continue
      const sep2 = line.indexOf(';', sep + 1)
      if (sep2 < 0) continue
      const pid = parseInt(line.slice(0, sep), 10)
      if (!Number.isInteger(pid)) continue
      const createdAt = handover.dotNetTicksToEpochMs(line.slice(sep + 1, sep2))
      out.push({ pid, createdAt, cmdline: line.slice(sep2 + 1) })
    }
    return out
  }
  const text = await new Promise((resolve) => {
    execFile('ps', ['-eo', 'pid=,args='], { timeout: CMDLINE_TIMEOUT_MS }, (err, stdout) => resolve(err ? '' : String(stdout || '')))
  })
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s+([\s\S]*)$/)
    if (!m) continue
    if (needle && !m[2].includes(needle)) continue
    out.push({ pid: parseInt(m[1], 10), createdAt: 0, cmdline: m[2] })
  }
  return out
}

// 定位 node 运行时：macOS 图形进程 PATH 里通常没有 homebrew/nvm，逐个候选探测
function nodeCandidates() {
  const list = Config.nodePath ? [Config.nodePath] : []
  list.push('node')
  if (!IS_WIN) {
    const home = os.homedir()
    list.push(
      '/opt/homebrew/bin/node',
      '/usr/local/bin/node',
      '/usr/bin/node',
      '/opt/homebrew/opt/node/bin/node',
      '/usr/local/opt/node/bin/node',
      path.join(home, '.volta', 'bin', 'node'),
      path.join(home, '.n', 'bin', 'node'),
      path.join(home, '.nvm', 'current', 'bin', 'node'),
    )
    try {
      const nvmDir = path.join(home, '.nvm', 'versions', 'node')
      for (const v of fs.readdirSync(nvmDir).sort().reverse()) list.push(path.join(nvmDir, v, 'bin', 'node'))
    } catch { /* no nvm */ }
  }
  return list
}

async function findNode() {
  for (const c of nodeCandidates()) {
    const ok = await new Promise((resolve) => {
      try {
        execFile(c, ['-v'], { windowsHide: true, timeout: 5000 }, (err, stdout) => {
          resolve(!err && /^v\d+\./.test(String(stdout).trim()))
        })
      } catch { resolve(false) }
    })
    if (ok) { log('node runtime: ' + c); return c }
  }
  return 'node'
}

// HTTP 指纹探测：确认端口后面确实是 DeepSeek Harness Web 服务，而不是其他恰好占用该端口的程序。
// 根页面 HTML 含 "DeepSeek Harness" 标题字样（自检同款判定）；非 DSH → { ok: false }，绝不接管/误杀。
function probeDsh() {
  return new Promise((resolve) => {
    const sock = net.connect({ host: HOST, port: PORT })
    const buf = []
    let settled = false
    const done = (ok, reason) => {
      if (settled) return
      settled = true
      try { sock.destroy() } catch { /* noop */ }
      resolve({ ok, reason })
    }
    sock.setTimeout(1500, () => done(false, 'timeout')) // 本地服务毫秒级响应；仅"占端口但不回 HTTP"的程序会等到超时
    sock.once('connect', () => {
      sock.write(`GET / HTTP/1.1\r\nHost: ${HOST}:${PORT}\r\nUser-Agent: dshl-probe\r\nAccept: text/html\r\nConnection: close\r\n\r\n`)
    })
    sock.once('error', () => done(false, 'connect'))
    sock.on('data', (d) => buf.push(d))
    sock.once('close', () => {
      if (settled) return
      const text = Buffer.concat(buf).toString('utf8')
      // 命中任一 DSH 特征即算自己人：应用页标题里的 DeepSeek Harness、旧版裸 401 的英文字样、
      // 以及 0.2.x 匿名登录页（「连接到此 Host / 配对此设备」）里的设计令牌前缀 --dsw-。
      // 2026-11-26 实测：这份登录页既没有 'DeepSeek Harness' 也没有旧版 401 文案，只认前两条
      // 会把我们自己的 DSH 当成陌生程序（误报端口被占、拒绝接管/停服）。
      done(/DeepSeek Harness|dsh web authentication required|--dsw-|id="auth-pair-/i.test(text), 'fingerprint')
    })
  })
}

// 端口被占时的"占有者确认"预算：DSH 冷启动实测 3.5~4.5s，自重启后继还要先 bind 再开始应答。
// 注意它和交接窗口 HANDOVER_MAX_MS(45s) 是两档：这里发生在"已经决定重来/启动"之后，
// 只用于确认占有者身份；窗口内不下"换端口/拒绝接管"的结论 —— 那正是双实例事故的来源。
const PORT_OCCUPANT_BUDGET_MS = 8000
const PORT_OCCUPANT_POLL_MS = 500

// 端口上已经有服务在跑：先确认占有者身份，是"我们的后继"或"DSH"才接管（外部实例拿不到它的 stdout，
// 只能靠既有 cookie 访问），确认不是才拒绝并建议空闲端口。
// 判定规则在 service-handover.classifyOccupant（纯函数、可单测）：命令行签名 → HTTP 指纹 → 等待 → 冲突。
async function handlePortOccupied(source, retryDepth = 0) {
  const started = Date.now()
  const gen = server.gen
  let pid = 0
  let probe = { ok: false, reason: 'connect' }
  let lastOpen = false
  while (true) {
    // 被停止/新启动/退出打断：别在 while(true) 里空转（旧实现没有这层兜底）。
    if (serviceStopping() || reallyExit || server.gen !== gen) return false
    pid = await findListenPid()
    const matched = pid ? await matchSuccessorPid(pid) : 0
    // pid=0 时也要探指纹：端口有人应答时它能区分"没应答/别人/DSH"。
    // 旧实现把 probeDsh 和 pid 绑在一起，等于在取证失败时把唯一的旁证也丢了。
    lastOpen = pid > 0 ? true : await portOpen()
    probe = (pid > 0 || lastOpen) ? await probeDsh() : { ok: false, reason: 'connect' }
    const waitedMs = Date.now() - started
    const verdict = handover.classifyOccupant({
      hasListener: pid > 0,
      portOpen: lastOpen,
      sigMatched: matched > 0 && matched === pid,
      // 指纹命中但 PID 未知时不能据此"接管"：没有可管理/可终止的 PID，接管只会写出假状态。
      probeOk: probe.ok && pid > 0,
      probeReason: probe.reason,
      waitedMs,
      budgetMs: PORT_OCCUPANT_BUDGET_MS,
    })
    if (verdict === 'adopt') {
      if (!(pid > 0)) break // 双保险：没有 PID 不接管（classifyOccupant 已不会走到这里）
      if (matched > 0 && matched === pid) {
        // 自家后继（DSH 内部重启）：按认领处理 —— 不算崩溃、不发通知、保留页面 cookie 会话
        log(`端口 ${PORT} 的新进程（PID ${pid}）与本轮启动签名一致：按 DSH 自重启后继认领（确认耗时 ${waitedMs}ms）`)
        claimSuccessor(pid, pid, { fromPid: 0, source: source || 'port-occupied', elapsedMs: waitedMs })
        return true
      }
      server.gen++ // 旧世代的尾读/裁决就此作废
      clearClaimed()
      // 接管的是**另一个进程**（不是本轮 spawn 的 child）：上一轮解析出的「插件没生效」证据
      // 描述的不是它。dshl 读不到外部实例的 stderr，所以这里只清、不再补 —— 留着旧证据才是假信息。
      resetActivationEvidence()
      server.adoptedPid = pid
      server.adoptedAlive = pid !== 0
      server.launchUrl = null
      server.launchSig = null
      log(`detected existing DSH on port ${PORT} (PID ${server.adoptedPid}), adopting`)
      lifecycle.emit('service.adopt', { pid: server.adoptedPid, port: PORT, source: source || 'start' })
      // 接管的外部服务可能早于登录辅助安装 → 本次保持 web runtime（登录行为不变），
      // 闸门会用进程启动时刻 vs 安装时刻给出证据；下次服务重启后自动切换。
      void refreshDesktopShellGate('adopt')
      return true
    }
    if (verdict === 'retry-start') {
      log(`端口 ${PORT} 在占有者确认窗口内变为空闲：由启动器直接拉起服务`)
      if (retryDepth >= 1) break // 极端抖动：不再递归，按冲突处理，交给用户在控制台决定
      if (source && source !== 'start') return startServer(retryDepth + 1)
      return startServerInner(retryDepth + 1) // 递归走内部实现，否则会等回自己这次的 startPromise
    }
    if (verdict === 'conflict') {
      log(`端口 ${PORT} 占有者确认失败（PID ${pid || '未知'}，sig=${matched > 0 ? 'match' : 'none'}，probe=${probe.reason || 'n/a'}）`)
      break
    }
    await sleep(PORT_OCCUPANT_POLL_MS)
  }
  pid = await findListenPid()
  server.adoptedPid = 0
  server.adoptedAlive = false
  // 指纹确认是 DSH、但监听 PID 取证失败：不能"接管"一个没有 PID 的服务，也不能建议换端口了事。
  const dshUnverified = pid === 0 && probe.ok === true
  const occupant = dshUnverified
    ? '上的服务确认是 DSH，但进程 PID 无法核实（监听取证失败）'
    : `被其他程序占用（PID ${pid || '未知'}）`
  const suggested = dshUnverified ? 0 : await findBindablePort(PORT < 15000 ? 15081 : PORT + 1)
  server.suggestedPort = suggested
  server.blockedReason = dshUnverified
    ? `端口 ${PORT} ${occupant}，已拒绝接管；请重启启动器或手动关闭旧 DSH 进程后重试`
    : (suggested
      ? `端口 ${PORT} ${occupant}，已拒绝接管；建议切换到空闲端口 ${suggested}（DSHL 控制台可一键切换），或重启启动器后重试`
      : `端口 ${PORT} ${occupant}，已拒绝接管；附近端口均被占用，请关闭占用程序后重试`)
  log(server.blockedReason)
  lifecycle.emit('service.blocked', { port: PORT, reason: 'port-conflict' })
  return false
}

/**
 * 子进程启动阶段因端口无法监听而退出（listen EACCES / EADDRINUSE）：
 * 按「端口冲突」上报，控制台与说明页立刻给出「换到端口 XXXX 并启动」的一键入口，
 * 不再让加载页一直停在"等待服务就绪"。
 * 建议端口优先取 15081 以上：部分 Windows 机器的动态端口范围被改成 1024–15000，
 * 低端口会被出站连接的临时端口随机占用，监听同一个端口就会随机失败。
 */
async function reportBindBlocked(code) {
  server.adoptedPid = 0
  server.adoptedAlive = false
  const isEacces = String(code).toUpperCase() === 'EACCES'
  const preferred = PORT < 15000 ? 15081 : PORT + 1
  const suggested = await findBindablePort(preferred)
  server.suggestedPort = suggested
  const why = isEacces
    ? '端口被系统保留或已被占用（listen EACCES，常见于动态端口范围覆盖了该端口：出站连接会临时占用它）'
    : '端口已被占用（listen EADDRINUSE）'
  server.blockedReason = suggested
    ? `端口 ${PORT} 无法监听：${why}；建议切换到空闲端口 ${suggested}（DSHL 控制台可一键切换）`
    : `端口 ${PORT} 无法监听：${why}；附近端口均不可用，请先释放端口或重启系统后重试`
  log(server.blockedReason)
  lifecycle.emit('service.blocked', { port: PORT, reason: 'bind-' + String(code).toLowerCase() })
}

/**
 * 启动互斥：并发调用共用同一次启动，绝不 spawn 第二个 dsh web 去抢同一个端口。
 * 原来唯一的守卫是 startServerInner 里的 `if (server.owned() || server.claimed()) return true` ——
 * 两条流程在"还没有 child"时都能通过它，于是两个进程同时 bind 同一个端口（server.err.log 里的
 * EADDRINUSE 就是这么来的）。这里把"启动中"显式化，后来者直接等前一次的结果。
 */
function startServer(occupantRetry = 0, allowDuringUpdate = false) {
  if (reallyExit || exitCleanupComplete || updater.isInstalling() || (!allowDuringUpdate && dshUpdater.getState().status === 'updating')) return Promise.resolve(false)
  if (server.startPromise) return server.startPromise
  const p = startServerInner(occupantRetry)
  server.startPromise = p
  const clear = () => { if (server.startPromise === p) server.startPromise = null }
  // 启动失败：撤销"预激活"的桌面快捷键模式（闸门在 spawn 前就置 true，失败后必须落回 web）。
  // 只在确实没有服务在跑时撤销——端口冲突走到 "adopt" 分支时 server.running() 为真，不能误伤。
  const settle = (ok) => {
    clear()
    if (ok !== true && !SELF_TEST && !server.running()) setDesktopShellGate(false, 'start-failed', 'start')
  }
  p.then(settle, () => settle(false))
  return p
}

// 「手机连接」已改成和其它预装插件一样的 npm 托管：启动器不再随包分发 payload。
// 旧版本装的是 link:<...>/bridge-payloads/.../bridge-next.tgz，启动服务前一次性换成 npm 版本。
const BRIDGE_PLUGIN = '@agents-anywhere/dsh-bridge-next'
const BRIDGE_PAYLOAD_MIGRATION = 'bridge-payload-to-npm-1'

/** 纯函数：是不是旧版随包 payload 的安装规格（link:/file: 指向 bridge-payloads 或 bridge-next.tgz）。 */
function isBridgePayloadSpec(spec) {
  const text = String(spec || '')
  if (!/^(?:link:|file:)/iu.test(text)) return false
  return /bridge-payloads/iu.test(text) || /bridge-next\.tgz$/iu.test(text.replace(/\\/gu, '/'))
}

/**
 * 一次性迁移：把旧版随包 payload 安装换成 npm 版本。
 *
 * 放在启动服务前（pnpm 改写 profile 时不能有 dsh 进程占用）。失败不标记、下次启动重试：
 * 旧 payload 还在 profile 里，服务照样能起来，不会因为迁移失败把人挡在门外。
 * 成功后清掉旧 payload 缓存；补丁由 startServerInner 里统一的 bridgePatch.apply 打。
 */
async function maybeMigrateBridgePayloadInstall() {
  if (SELF_TEST) return false
  if (Config.bridgePayloadMigrated === BRIDGE_PAYLOAD_MIGRATION) return false
  // 旧桥已退役（被 Agent 接入替换）：不再迁到 npm 旧桥，交给退役清理卸载，避免先迁再卸。
  if (!MANAGED_NPM_PLUGINS.some((d) => d.npm === BRIDGE_PLUGIN)) {
    Config.bridgePayloadMigrated = BRIDGE_PAYLOAD_MIGRATION
    saveConfig()
    return false
  }
  const cur = market.getState(BRIDGE_PLUGIN)
  if (!cur.installed || !isBridgePayloadSpec(cur.spec)) {
    Config.bridgePayloadMigrated = BRIDGE_PAYLOAD_MIGRATION
    saveConfig()
    return false
  }
  log('bridge: 检测到旧版随包 payload 安装（' + cur.spec + '），迁移到 npm 版本 …')
  try {
    // 构建脚本白名单只在 MANAGED_NPM_PLUGINS 里维护一份：迁移路径与卡片安装共用，
    // 免得「手机连接」依赖升级后两处各写死一个版本、改一处漏一处。
    const bridgeDef = MANAGED_NPM_PLUGINS.find((d) => d.npm === BRIDGE_PLUGIN)
    const upgraded = await market.installByName(BRIDGE_PLUGIN, { force: true, buildAllowlist: bridgeDef && bridgeDef.buildAllowlist })
    if (!upgraded.ok) {
      log('bridge: 迁移到 npm 版本失败（下次启动重试）：' + (upgraded.error || '未知原因'))
      return false
    }
    Config.bridgePayloadMigrated = BRIDGE_PAYLOAD_MIGRATION
    saveConfig()
    log('bridge: 已迁移到 npm 版本 ' + (upgraded.version || '') + '；手机连接此后随 npm 更新')
    // 旧 payload 缓存（~/.dsh/dshl/bridge-payloads）不再需要；删不掉也不影响功能
    try { fs.rmSync(path.join(HOME, 'dshl', 'bridge-payloads'), { recursive: true, force: true }) } catch { /* noop */ }
    return true
  } catch (err) {
    log('bridge: 迁移到 npm 版本异常（下次启动重试）：' + ((err && err.message) || String(err)))
    return false
  }
}

async function startServerInner(occupantRetry = 0) {
  const startGeneration = server.gen
  if (server.owned() || server.claimed()) return true // 已有我们负责的服务在跑（含认领的自重启后继）
  server.blockedReason = ''
  server.suggestedPort = 0
  markLoadingProgress('port') // 说明页步骤：检查端口占用
  if (await portOpen()) return handlePortOccupied('start', occupantRetry)
  server.adoptedPid = 0
  server.adoptedAlive = false

  // 环境前置检查：按探测结果取 Node 与 DSH 入口；缺失/版本不符时不再盲 spawn
  let report = envReport
  if (!report) {
    try { report = await envDetect.detectEnv(false); envReport = report } catch (err) { log('env detect failed: ' + err.message) }
  }
  if (!report || !report.plan) {
    const why = report && report.issues && report.issues.length ? report.issues.join('；') : '环境未就绪'
    log('environment not ready: ' + why)
    return false
  }
  const plan = report.plan
  if (!fs.existsSync(plan.dshBin)) {
    log('DSH bin not found: ' + plan.dshBin)
    if (plan.kind === 'source') log('（源码版需要先构建：在仓库运行 pnpm install && pnpm run build）')
    return false
  }
  // 「手机连接」旧版随包 payload → 一次性迁移到 npm 版本；再给已装的 npm 版打运行时补丁
  // （设置左栏入口 / 直接铺开面板 / 嵌套弹层关闭 / 进程查询修复）。任何一步失败都不阻断启动。
  //
  // 这些写入必须在 profile 写锁内：控制台可能正好在装/卸插件（pnpm 正在改写同一棵树），
  // 两路并发写 profile 正是"装完插件 DSH 就起不来"的来源。拿不到锁就跳过本次辅助写入，
  // 绝不并发；下次启动会再补。
  const ownProfileLock = profileOpStartDepth > 0 && profileOpBusy()
  const releaseProfileWrite = ownProfileLock
    ? (() => {})
    : tryBeginProfileOp('启动前 profile 写入', { skipSnapshot: true })
  if (!releaseProfileWrite) {
    log('启动前 profile 写入跳过：另一个插件操作正在改写 profile（下次启动再补）')
    if (!SELF_TEST) setDesktopShellGate(false, Config.desktopShell ? 'profile-busy' : 'disabled', 'start')
  } else {
    try {
      try {
        await maybeMigrateBridgePayloadInstall()
      } catch (err) {
        log('bridge: 迁移检查异常（不阻断启动）：' + ((err && err.message) || String(err)))
      }
      try {
        bridgePatch.apply({ profileDir: DSH_PROFILE_DIR, log })
      } catch (err) {
        log('bridge: 运行时补丁异常（不阻断启动）：' + ((err && err.message) || String(err)))
      }
      // 桌面快捷键模式（Config.desktopShell）：连接快捷键持久化桥 + 安装 Host 侧登录辅助 bundle。
      // 必须在 spawn 之前完成：preload 的同步配置只认"桥就绪 + 登录辅助已被本代服务加载"，
      // 且 profile 改写不能有 dsh 进程占用。任何一步失败都 fail-closed → 本次按 web runtime 运行
      // （登录行为不变，绝不出现"桌面快捷键可用但登录退化"的半套状态）。
      if (Config.desktopShell && !SELF_TEST) {
        const prepared = await ensureDesktopShellPrepared()
        if (!prepared.ok) {
          setDesktopShellGate(false, 'bridge-not-ready', 'start')
          log('desktop-shell: 桥未就绪，本次按 web runtime 运行：' + (prepared.error || '未知原因'))
        } else {
          const signin = await ensureDesktopSigninInstalled()
          if (signin.ok) {
            setDesktopShellGate(true, 'managed-service', 'start')
            log('desktop-shell: 已启用（自管服务 + 登录辅助 v' + (signin.version || '?') + '）')
          } else {
            setDesktopShellGate(false, 'signin-install-failed', 'start')
            log('desktop-shell: 登录辅助未安装，本次按 web runtime 运行（登录保持网页模式）')
          }
        }
      } else if (!SELF_TEST) {
        setDesktopShellGate(false, 'disabled', 'start')
      }
    } finally {
      try { releaseProfileWrite() } catch { /* noop */ }
    }
  }
  // 环境/插件准备期间也可能收到退出或停止，不能晚到再启动一个无人收尾的孩子。
  if (reallyExit || serviceStopping() || server.gen !== startGeneration) return false
  const nodeCmd = plan.nodeCmd
  const env = { ...process.env, DSH_HOME: HOME }
  if (AGENTS_HOME) env.DSH_AGENTS_HOME = AGENTS_HOME
  const spawnArgs = buildDshArgv(plan)
  server.gen++ // 新世代：上一轮的尾读与交接裁决一律作废
  server.handoverPromise = null
  clearClaimed()
  const gen = server.gen
  server.launchUrl = null // 新进程的 launch token 只在本轮 stdout 中出现
  server.phaseLine = '' // 新进程的"当前环节"从零开始（上一轮的最后一条日志不能说成这一轮的动静）
  server.phaseAt = 0
  server.errTail = [] // 上一代的 stderr 不能当成本代的失败原因
  resetActivationEvidence() // 插件"没生效"的证据同样随世代清空（含滑动窗口；见 resetActivationEvidence 注释）
  server.launchSig = { script: spawnArgs[0], args: spawnArgs.slice(1) } // 与实际 argv 同源，认领判据不会漂
  server.genStartedAt = Date.now() // 本世代起点：后继候选的创建时间必须不早于它（见 matchSuccessorCandidate）
  let child
  try {
    child = spawn(nodeCmd, spawnArgs, {
      cwd: plan.cwd || harnessRoot,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (err) {
    log('spawn failed: ' + err.message)
    return false
  }
  markLoadingProgress('spawn') // 说明页步骤：服务进程已拉起（子进程已 spawn，接下来写日志/等就绪）
  rotateFileSync(OUT_LOG)
  rotateFileSync(ERR_LOG)
  const outS = fs.createWriteStream(OUT_LOG, { flags: 'a' })
  const errS = fs.createWriteStream(ERR_LOG, { flags: 'a' })
  // 落盘 + "退出后仍短暂读尾巴"：DSH 自重启的克隆体可能继承同一根 stdout 管道，
  // 它打印的 dsh web: …?token= 是我们唯一能拿到的新凭据来源（token 每进程随机，别处读不到）。
  const tail = { closed: false, timer: null }
  server.tailGen = gen
  server.tailOpen = true
  const closeTail = () => {
    if (tail.closed) return
    tail.closed = true
    if (tail.timer) { clearTimeout(tail.timer); tail.timer = null }
    // 半行也要落盘（子进程可能没打最后一个换行就退了）
    try { stampers.out.flush() } catch { /* noop */ }
    try { stampers.err.flush() } catch { /* noop */ }
    try { outS.end() } catch { /* noop */ }
    try { errS.end() } catch { /* noop */ }
    try { child.stdout.destroy() } catch { /* noop */ }
    try { child.stderr.destroy() } catch { /* noop */ }
    // 尾读窗口关闭仍没等到 token：先探测窗口 cookie 是否仍然有效，只有确认 401 才交给说明页引导
    if (server.tailGen === gen) server.tailOpen = false
    if (server.gen === gen && server.tokenPending) void probeClaimedAuth(gen)
  }
  // 到点必关：只有关闭方（新认领/停止）之外的路径才需要自己排定时器，否则管道句柄会一直挂着
  const armTail = () => { if (!tail.closed && !tail.timer) tail.timer = setTimeout(closeTail, TOKEN_TAIL_MS) }
  // stdout 到 EOF = 克隆体没有继承这根管道，再等也不会有新 token：短宽限后收尾（15s 上限仍兜住继承管道的情况）
  child.stdout.once('end', () => {
    if (tail.closed) return
    if (tail.timer) clearTimeout(tail.timer)
    tail.timer = setTimeout(closeTail, TOKEN_GRACE_MS)
  })
  const writeSafe = (s, d) => { if (!tail.closed) { try { s.write(d) } catch { /* 已 end 的写入异常不该变成 uncaught 噪声 */ } } }
  // 落盘逐行打时间戳：2026-09-20 排查"设备昨晚几点掉线"时，这两份日志没有时间戳，
  // 错误无法定位到时刻（只能靠推断）。只影响**文件**：内存 errTail 与"当前环节"解析仍用原始行，
  // 所以 boot-failure 的规则匹配、start-progress 的 [name] 前缀都不受影响（见 log-stamp.js）。
  const stampers = {
    out: createStampWriter((text) => writeSafe(outS, text)),
    err: createStampWriter((text) => writeSafe(errS, text)),
  }
  // 解析 dsh web 启动时打印的访问地址：新 DSH（v0.1.2-rc.1 起）每次启动生成一次性
  // launch token，页面须带 token 首次访问换取浏览器 cookie（默认 30 天）。
  // 捕获后立即刷新 WebUI：首次加载可能早于本行到达而停在鉴权页/空白，由 refreshWebUiOnReady 与鉴权兜底补上。
  child.__launchBuf = ''
  child.__phase = startProgress.createPhaseReader() // "当前环节"的行缓冲（chunk 可能把一行劈成两半）
  const onData = (d) => {
    stampers.out.write(d)
    noteChildPhase(child, d)
    if (server.gen !== gen) return // 过期世代的输出：不再解读
    child.__launchBuf = (child.__launchBuf + String(d)).slice(-8192)
    let nl
    while ((nl = child.__launchBuf.indexOf('\n')) >= 0) {
      const line = child.__launchBuf.slice(0, nl).trim()
      child.__launchBuf = child.__launchBuf.slice(nl + 1)
      const href = handover.parseDshWebLine(line, { host: HOST, port: PORT }) // 只认本机当前端口的带 token 地址
      if (!href) continue
      server.launchUrl = href
      if (server.tokenPending) {
        server.tokenPending = false
        server.authPending = false
        lifecycle.emit('service.tokenCaptured', { pid: server.displayPid(), port: PORT })
        log('captured DSH 自重启后的新 launch token，页面凭据已续上')
      } else {
        log('captured dsh web launch URL (token auth page)')
      }
      if (server.running()) {
        // 启动后第一次拿到 launch token：窗口可能早于服务创建、先恢复了旧地址（停在 Host 配对/鉴权页）。
        // 那一页不是空白，常规 refreshWebUiOnReady(false) 会跳过它 —— 首次就绪强制重载一次；
        // 之后的服务自重启仍走"只修空白/加载页"的保守策略，避免打断用户正在看的页面。
        const firstReady = !webInitialReadyReloaded
        webInitialReadyReloaded = true
        if (firstReady) log('web ui: first ready after startup, force-reloading tabs to the authenticated URL')
        void refreshWebUiOnReady(firstReady)
      }
    }
  }
  child.stdout.on('data', onData)
  // 启动阶段记录「端口无法监听」：子进程退出后据此给出换端口建议（见 reportBindBlocked）
  let bindErr = ''
  child.stderr.on('data', (d) => {
    stampers.err.write(d)
    noteChildPhase(child, d) // 插件日志（[usage-billing] …）走 stderr：它就是"当前环节"的来源
    // 留一份内存环形缓冲：失败原因（plugin tree / settings.yaml / bundle）只在这里，
    // 落盘那份用户看不到，诊断报告又要手动导出。
    for (const line of String(d).split(/\r?\n/)) {
      if (!line.trim()) continue
      server.errTail.push(line)
      noteActivationEvidence(line) // 启动期就记下"哪个插件没起来"，别等 60 行缓冲把它挤掉
    }
    if (server.errTail.length > ERR_TAIL_LINES) server.errTail.splice(0, server.errTail.length - ERR_TAIL_LINES)
    if (bindErr) return
    const m = /listen (EACCES|EADDRINUSE)/i.exec(String(d))
    if (m) bindErr = m[1].toUpperCase()
  })
  child.__starting = true
  child.on('exit', (code, signal) => {
    if (server.child !== child) {
      // 过期世代（换端口/停止/孩子被后继取代）：还在等 token 就留到尾读窗口，否则立即收尾
      if (server.tokenPending) armTail(); else closeTail()
      return
    }
    server.child = null
    const expected = !!server.stopping || !!child.__starting
    lifecycle.emit('service.exit', { code, signal, expected })
    if (server.stopping) { server.launchUrl = null; closeTail(); return }
    if (child.__starting) { server.launchUrl = null; return } // 启动阶段退出由 startServer 的等待循环报告失败
    server.launchUrl = null // 旧 token 作废；新进程若继承管道，token 会晚于本行到达并重新填上
    armTail()
    if (server.expectCrash) { // 测试/自伤：没有交接可判，直接走崩溃路径
      server.expectCrash = false
      handleUnexpectedExit(child.pid, code, signal, 0, 'expected')
      return
    }
    server.handoverPromise = runHandover(child.pid, code, signal).catch((err) => {
      log('handover 裁决异常（按崩溃处理）：' + (err && err.message ? err.message : String(err)))
      server.settling = false
      server.settlingServing = false
      handleUnexpectedExit(child.pid, code, signal, 0, 'error')
    })
  })
  server.child = child
  log('starting DSH web (hidden window)')
  lifecycle.emit('service.start', { port: PORT, pid: child.pid })
  broadcastState() // 立刻把 phase=starting 推给控制台（否则启动期间控制台一直显示上一次的"已停止"）
  markLoadingProgress('ready') // 子进程已起，进入最耗时的一步：等待端口就绪
  const deadline = Date.now() + READY_TIMEOUT_SEC * 1000
  let pushedPhase = null // 上一次推给说明页的"当前环节"
  let pushedAt = 0
  while (Date.now() < deadline) {
    if (server.stopping || reallyExit || server.gen !== gen) { child.__starting = false; return false } // 用户主动停止/退出/换代
    if (server.child !== child || child.exitCode !== null) {
      child.__starting = false
      // 启动阶段就退出：若是端口无法监听，按冲突上报（控制台给一键换端口入口）
      if (bindErr) await reportBindBlocked(bindErr)
      // 否则也要留下证据：这条路径原来既不计数也不解释，用户只看到"启动失败"四个字
      else noteServiceFailure('startup')
      return false
    }
    // 把"当前环节"（服务进程最近一条插件日志）推给说明页：环节变化就推，否则每秒补推一次
    // （补推是为了晚加载/刚刷新的说明页也能立刻拿到当前环节）
    if (server.phaseLine !== pushedPhase || Date.now() - pushedAt >= 1000) {
      pushedPhase = server.phaseLine
      pushedAt = Date.now()
      pushLoadingProgress()
    }
    if (await portOpen()) {
      if (server.stopping || reallyExit || server.gen !== gen || server.child !== child || child.exitCode !== null) {
        child.__starting = false
        return false
      }
      // 端口有人应答 ≠ 我们的服务起来了。事故里就是这一步把别人的应答当成了就绪，
      // 于是我们的孩子与后继抢同一端口 → EADDRINUSE 循环。必须核对监听者是谁。
      const listener = await findListenPid()
      if (server.stopping || reallyExit || server.gen !== gen || server.child !== child || child.exitCode !== null) {
        child.__starting = false
        return false
      }
      const verdict = handover.classifyReadiness({ listenerPid: listener, childPid: child.pid, sigMatched: false })
      if (verdict === 'ready' || verdict === 'ready-unverified') return markReady(child, verdict)
      const matched = await matchSuccessorPid(listener)
      try { await abandonChild(child) } catch (err) {
        lastServiceError = redact(err && err.message || String(err))
        log('未就绪子进程清理失败：' + lastServiceError)
        return false // 保留句柄，不把终止失败藏成已接管/已就绪
      }
      claimSuccessor(matched, listener, { fromPid: child.pid, source: 'startup', elapsedMs: 0 })
      if (server.claimed()) return true
      return handlePortOccupied('ready-refused')
    }
    await sleep(500)
  }
  // 就绪超时：必须收拾干净再返回 false。
  // 否则子进程与 __starting 都留着 → servicePhase() 永远返回 'starting'（WebUI 永久卡在
  // "正在启动服务…"）、scheduleHealthyCapture 也没安排，而控制台还显示"运行中"。
  if (bindErr) await reportBindBlocked(bindErr)
  else noteServiceFailure('ready-timeout')
  log(`DSH did not become ready in ${READY_TIMEOUT_SEC}s, killing PID ${child.pid}`)
  lifecycle.emit('service.readyTimeout', { pid: child.pid, port: PORT, timeoutSec: READY_TIMEOUT_SEC })
  child.__starting = false
  if (healthTimer) { clearTimeout(healthTimer); healthTimer = null }
  server.stopping = true
  try {
    await stopPidVerified(child.pid, child, true)
    if (server.child === child) server.child = null
    server.launchUrl = null
  } catch (err) {
    lastServiceError = redact(err && err.message || String(err))
    log('启动超时后的进程清理未确认：' + lastServiceError)
  } finally { server.stopping = false }
  return false
}

function killPid(pid, force) {
  return new Promise((resolve) => {
    const done = (err) => {
      const error = err ? redact(String(err.message || err)).slice(-600) : ''
      if (error) log(`终止命令失败（PID ${pid}，force=${!!force}）：${error}`)
      resolve({ ok: !err, error })
    }
    try {
      if (IS_WIN) {
        const a = force ? ['/F', '/T', '/PID', String(pid)] : ['/PID', String(pid)]
        execFile('taskkill', a, { windowsHide: true, timeout: 8000 }, done)
      } else {
        process.kill(pid, force ? 'SIGKILL' : 'SIGTERM')
        done(null)
      }
    } catch (err) { done(err) }
  })
}

async function readProcessIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null
  if (IS_WIN) {
    const r = await runPwsh(`$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction Stop; if ($p) { [pscustomobject]@{ startedAt = [string]$p.CreationDate.ToUniversalTime().ToFileTimeUtc(); cmdline = $p.CommandLine } | ConvertTo-Json -Compress }`, { timeoutMs: CMDLINE_TIMEOUT_MS })
    if (!r.ok || r.stderr.trim()) return null
    try {
      const value = JSON.parse(r.stdout)
      return value && /^\d+$/.test(value.startedAt) && typeof value.cmdline === 'string' ? value : null
    } catch { return null }
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const startedAt = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19]
    const cmdline = await readCmdline(pid)
    return /^\d+$/.test(startedAt) && cmdline ? { startedAt, cmdline } : null
  } catch { return null }
}

async function stopPidVerified(pid, child, force = false) {
  const exited = () => !!child && (child.exitCode != null || child.signalCode != null)
  if (exited() || probePid(pid) === false) return { stopped: true, alreadyGone: true }
  const identity = child ? null : await readProcessIdentity(pid)
  if (!child && !identity) {
    if (probePid(pid) === false) return { stopped: true, alreadyGone: true }
    throw new Error(`无法核验服务进程身份（PID ${pid}），已拒绝终止`)
  }
  if (!child && server.claimedPid === pid && !handover.matchLaunchSig(identity.cmdline, server.launchSig).ok) {
    throw new Error(`自管后继身份已变化（PID ${pid}），已拒绝终止`)
  }
  if (!child && server.adoptedPid === pid && (await findListenPid() !== pid || !(await probeDsh()).ok)) {
    throw new Error(`外部服务归属无法确认（PID ${pid}），已拒绝终止`)
  }
  const probe = async () => {
    if (exited()) return false
    const alive = probePid(pid)
    if (alive !== true || child) return alive
    const current = await readProcessIdentity(pid)
    if (!current) return probePid(pid) === false ? false : null
    // 创建时刻变化：原目标已退出，新的同号进程不是我们的终止对象。
    return current.startedAt === identity.startedAt
  }
  return terminateProcess(pid, {
    force, probe,
    send: async (forced) => {
      if (await probe() !== true) return { ok: false, error: '目标已退出或身份无法确认，未发送终止命令' }
      return killPid(pid, forced)
    },
  })
}

// ---------- DSH 自重启的识别与交接 ----------
// 判定逻辑在 service-handover.js（纯函数、可单测），这里只管时序与副作用。

// 我们启动 DSH 的实际 argv —— 唯一来源：spawn 与"后继认领判据"共用，改一处不会漂。
// DSH web 应用自 v0.1.0-rc.8 起默认自动打开系统默认浏览器（--no-open 关闭）；
// 更早版本不认识该参数（传了会报 unknown option 直接退出），按版本号判断是否传。
function buildDshArgv(plan) {
  const dshVer = String(plan.dshVersion || '').replace(/^v/, '')
  let noOpen = false
  try { noOpen = semver.gte(dshVer, '0.1.0-rc.8', { includePrerelease: true }) } catch { noOpen = false }
  const argv = [plan.dshBin, 'web', '--host', HOST, '--port', String(PORT)]
  if (noOpen) argv.push('--no-open')
  return argv
}

function clearClaimed() {
  server.claimedPid = 0
  server.claimedAlive = false
  server.tokenPending = false
  server.authPending = false
}

// 裁决窗口必须显式结束：settling 挂着会让 servicePhase() 永远停在"重启中"，
// 还会让 onTick 的非自有世代看护一直跳过。
function endSettling() {
  server.settling = false
  server.settlingServing = false
}

// 确认窗口里没有有效登录凭据（cookie 401）后，切本地说明页引导恢复。
// 拿不到新 token 本身不等于凭据失效——先经 probeClaimedAuth 探测，只有真 401 才走到这里。
function markAuthPending() {
  server.tokenPending = false
  server.authPending = true
  log('DSH 自重启后确认窗口没有有效登录凭据（cookie 401），页面需要重新连接')
  lifecycle.emit('service.selfRestartNoToken', { pid: server.claimedPid, port: PORT })
  if (!SELF_TEST) {
    for (const t of webTabs) {
      const wc = t.view && t.view.webContents
      if (wc && !wc.isDestroyed()) { t.blank = true; try { wc.loadURL(loadingUrl('auth', t.id, loadingParams())) } catch { /* noop */ } }
    }
    webPushState()
    notify('DeepSeek Harness', '服务已自行重启并正常运行；页面需要重新连接：先在窗口点「刷新页面」，仍不行再点「重启服务以恢复访问」', undefined, 'recovery')
  }
  broadcastState()
}

// 自重启后继的登录凭据探测：DSH 的浏览器 cookie 用持久化密钥签名（~/.dsh/.credentials.yaml，
// 进程重启直接复用），拿不到新 token 不代表页面打不开。用窗口会话自带的 cookie 请求首页：
// 200 = 凭据仍有效（静默，不打扰用户）；401 = 确实没有有效凭据，才切说明页引导恢复。
function authProbeSession() {
  for (const t of webTabs) {
    const wc = t.view && t.view.webContents
    if (wc && !wc.isDestroyed()) return wc.session
  }
  try {
    if (webWin && !webWin.isDestroyed()) return webWin.webContents.session
  } catch { /* noop */ }
  return null
}

// 窗口会话此刻能不能自己打开首页：true=401（没有有效凭据，看到的就是 Host 的匿名登录页），
// false=200/3xx（凭据可用），null=取不到会话或请求失败——null 不改任何状态，避免把网络抖动当成凭据失效。
// 为什么不再读页面正文：DSH 0.2.x 的登录页是「连接到此 Host / 配对此设备」的完整中英双语文档，
// 正文远超早先那 300 字的阈值，也不含 'authentication required'/'unauthorized'，按内文识别 100% 漏判。
async function sessionNeedsAuth(ses) {
  if (!ses || typeof ses.fetch !== 'function') return null
  try {
    const res = await ses.fetch(WEB_URL, { method: 'GET', cache: 'no-store' })
    try { await res.arrayBuffer() } catch { /* 读干响应，释放连接 */ }
    if (res.status === 401) return true
    return res.ok ? false : null
  } catch { return null }
}

async function probeClaimedAuth(gen) {
  if (SELF_TEST) { markAuthPending(); return } // 自检保持确定性路径，不依赖会话 cookie
  if (server.gen !== gen || server.authPending || !server.claimed()) return
  const ses = authProbeSession()
  if (!ses || typeof ses.fetch !== 'function') { markAuthPending(); return } // 窗口已关：沿用旧行为
  for (let attempt = 0; attempt < 2; attempt++) {
    if (server.gen !== gen || server.authPending || !server.claimed()) return
    try {
      const res = await ses.fetch(WEB_URL, { method: 'GET', cache: 'no-store' })
      try { await res.arrayBuffer() } catch { /* 读干响应，释放连接 */ }
      if (server.gen !== gen || server.authPending) return
      if (res.status === 401) { markAuthPending(); return }
      if (res.ok) {
        server.tokenPending = false
        log('DSH 自重启后未拿到新 token，但窗口登录凭据（cookie）仍然有效：页面保持原样，刷新即可恢复')
        void refreshWebUiOnReady(false) // 只把停在说明页/空白的标签拉回应用，不动正常页面
        return
      }
    } catch { /* 服务可能刚起：短等后重试 */ }
    await sleep(900)
  }
  if (server.gen === gen && !server.authPending) markAuthPending()
}

// 端口持有者能否被本轮启动签名解释（= 我们的后继）。
// 已知持有者时只查那一个 PID 的命令行（PowerShell 冷启动慢，全表扫描留给"还没人绑端口"的情况）。
// 取不到候选或读不到命令行一律返回 0：宁可判成外部实例，绝不误认领。
async function matchSuccessorPid(listenerPid, sig = server.launchSig) {
  if (!sig || !sig.script) return 0
  if (listenerPid) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const cmd = await readCmdline(listenerPid)
      if (cmd) return handover.matchLaunchSig(cmd, sig).ok ? listenerPid : 0
      if (attempt === 0) await sleep(300) // 多半是 PowerShell 超时，再给一次机会
    }
    return 0
  }
  const cands = await dshSuccessorCandidates(path.basename(sig.script))
  const hit = cands.find((c) => handover.matchLaunchSig(c.cmdline, sig).ok)
  return hit ? hit.pid : 0
}

// runHandover 专用：全表扫描后继候选，并带回"创建时间是否属于本世代"。
// 不要求候选当前存活（存活由调用方每轮 probePid 判定）；total/currentGen 只用于取证日志。
// 拿不到创建时间时（POSIX/旧 PowerShell）不据此剔人，保持既有行为。
async function matchSuccessorCandidate(sig = server.launchSig) {
  const empty = { pid: 0, createdAt: 0, total: 0, currentGen: 0 }
  if (!sig || !sig.script) return empty
  const cands = await dshSuccessorCandidates(path.basename(sig.script))
  const hits = cands.filter((c) => handover.matchLaunchSig(c.cmdline, sig).ok)
  if (!hits.length) return empty
  const genStart = Number(server.genStartedAt) || 0
  const fresh = genStart > 0 ? hits.filter((c) => !c.createdAt || c.createdAt >= genStart - 2000) : hits
  const pool = fresh.length ? fresh : hits
  pool.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)) // 多候选取最新；歧义数仍由 total 记录
  return { pid: pool[0].pid, createdAt: pool[0].createdAt || 0, total: hits.length, currentGen: fresh.length }
}

function markReady(child, ownerVerdict) {
  child.__starting = false
  markLoadingProgress('load') // 说明页步骤：载入界面（随后 refreshWebUiOnReady 换页）
  log(`DSH ready on ${WEB_URL} (PID ${child.pid}${ownerVerdict === 'ready-unverified' ? '，端口持有者未核验' : ''})`)
  lifecycle.emit('service.ready', { pid: child.pid, port: PORT, owner: ownerVerdict })
  scheduleHealthyCapture(child.pid) // 存活 120s 兜底；页面加载成功是快路径
  // 任何一次成功就绪都重新武装看护（手动启动/自动重启同理；清掉"已停止"历史）。
  // 计数窗口不在这里清空：服务"起来就崩"的循环必须继续累计，否则回退/halt 永远到不了阈值。
  readySince = Date.now()
  autoRestartStopped = false
  clearServiceFailureTracking() // 起来了 = 上一轮的失败证据作废，连续计数归零
  // 启动耗时进日志：此前只能靠 lifecycle 的 start/ready 两条事件事后对时间，日志本身看不出这一轮多慢
  if (server.genStartedAt) log(`本轮服务启动耗时 ${((Date.now() - server.genStartedAt) / 1000).toFixed(1)}s`)
  // 服务起来了 ≠ 插件起来了：DSH 对「bundle 被跳过 / 行没激活」只写 stderr，不崩、退出码也是 0。
  // 这里补一条日志把整句话说完；界面由插件卡片的「未生效」态呈现（重启不会改变它）。
  const activationIssues = server.activationIssues || []
  if (activationIssues.length) {
    log('插件未生效（重启不会改变）：' + activationIssues
      .map((it) => it.packageName + ' → ' + pluginActivation.describeActivationIssue(it)).join('；'))
  }
  // 若启动前曾因临时条件未激活桌面壳闸门，自管服务就绪后再核对一次，防止闸门卡死在旧降级态
  if (!SELF_TEST && Config.desktopShell && !desktopGate.active) {
    void refreshDesktopShellGate('ready')
  }
  return true
}

// 从没绑上端口的孩子会反复抢端口：确认终止后才摘句柄，失败仍保留责任 PID。
// stopping 将退出归为受控清理，不触发崩溃恢复。
async function abandonChild(child) {
  child.__starting = false
  server.stopping = true
  try {
    await stopPidVerified(child.pid, child, true)
    if (server.child === child) server.child = null
  } finally { server.stopping = false }
}

// 认领 DSH 自重启的后继：同一个端口、同一份数据，只是换了 PID。
// 不发通知、不闪烁、不累加崩溃计数（自重启不是故障）；也不清计数窗口（清空需要健康证明）。
function claimSuccessor(matchedPid, listenerPid, meta) {
  if (!matchedPid || matchedPid !== listenerPid) return false
  // 自重启也换了一代服务：上一轮解析出的「插件没生效」证据不再描述这个新进程。
  // 这是"在 DSH 内更新插件 → 在 DSH 内点重启服务"的实际路径；不清的话，插件已经好了，
  // 插件页的 ⚠ 还会挂着（并且自称"重启不会改变它"），直到 dshl 自己再重启一次。
  resetActivationEvidence()
  server.claimedPid = matchedPid
  server.claimedAlive = true
  server.tokenPending = true // 尾读窗口内；到点仍无 token → authPending，页面切"需要新凭据"说明页
  server.authPending = false
  server.settling = false
  server.settlingServing = false
  server.handover = { at: new Date().toISOString(), fromPid: meta.fromPid || 0, toPid: matchedPid, verdict: 'self-restart', source: meta.source || 'handover', elapsedMs: meta.elapsedMs || 0 }
  cancelRestartRetry()
  healthFault = false // 新世代：交接空档期里的页面加载失败不该毒化健康门
  scheduleHealthyCapture(matchedPid) // 认领世代同样要能证明健康（120s 兜底，否则计数窗口永远清不掉）
  // 尾读窗口已经关过（stdout 早到 EOF）：这一代不可能再拿到 token，立即定案，别把 tokenPending 挂死。
  // 但"拿不到新 token"≠"页面打不开"：先探测窗口 cookie 是否仍然有效，只有 401 才切说明页。
  if (!server.launchUrl && !server.tailOpen) void probeClaimedAuth(server.gen)
  log(`DSH 自重启已确认：新进程 PID ${matchedPid}（命令行与本轮启动签名一致），不计为崩溃${meta.elapsedMs ? `，交接耗时 ${meta.elapsedMs}ms` : ''}`)
  lifecycle.emit('service.handover', { fromPid: meta.fromPid || 0, toPid: matchedPid, verdict: 'self-restart', source: meta.source || 'handover', port: PORT, elapsedMs: meta.elapsedMs || 0 })
  void refreshDesktopShellGate('claim-successor')
  broadcastState()
  return true
}

// child 退出后的裁决窗口：端口可能已被后继持有、可能还在 bind、也可能真是崩溃。
async function runHandover(fromPid, code, signal) {
  const gen = server.gen
  const started = Date.now()
  let listener = 0
  let listenerStatus = 'absent'
  let matched = 0
  let matchedCreatedAt = 0
  let candidateCount = 0
  let currentGenCandidates = 0
  let lastScan = 0
  let prevListener = 0
  let verdict = 'pending'
  let diag = null
  server.settling = true
  server.settlingServing = await portOpen()
  while (true) {
    const lr = await findListener()
    listenerStatus = lr.status
    listener = lr.status === 'found' ? lr.pid : 0
    // 监听者刚出现或变化时立即复核身份，不等 600ms 扫描节流，避免把新后继误判为 external
    if (Date.now() - lastScan >= HANDOVER_SCAN_MS || (listener > 0 && listener !== prevListener)) {
      lastScan = Date.now()
      prevListener = listener
      if (listener > 0) {
        matched = await matchSuccessorPid(listener)
        matchedCreatedAt = 0
        candidateCount = 0
        currentGenCandidates = 0
      } else {
        const cand = await matchSuccessorCandidate()
        matched = cand.pid
        matchedCreatedAt = cand.createdAt
        candidateCount = cand.total
        currentGenCandidates = cand.currentGen
      }
    }
    const matchedAlive = matched > 0 ? probePid(matched) !== false : false
    // 创建时间未知（POSIX/旧 PowerShell）时按"本世代"处理，保持既有行为；
    // Windows 上只有本世代创建的候选才允许把窗口拖满 HANDOVER_MAX_MS（见 service-handover.classifyHandover）。
    const matchedCurrentGen = matched > 0 && (!matchedCreatedAt || !server.genStartedAt || matchedCreatedAt >= server.genStartedAt - 2000)
    const serving = listener > 0 ? true : await portOpen()
    diag = {
      listenerStatus,
      listenerPid: listener,
      listenerVia: lr.via || '',
      listenerAmbiguous: lr.ambiguous === true,
      matchedPid: matched,
      matchedAlive: matched > 0 ? matchedAlive : null,
      matchedCurrentGen: matched > 0 ? matchedCurrentGen : null,
      matchedCreatedAt: matchedCreatedAt || 0,
      candidateCount,
      currentGenCandidates,
      portOpen: serving,
      elapsedMs: Date.now() - started,
    }
    verdict = handover.classifyHandover({
      listenerPid: listener,
      listenerStatus,
      portOpen: serving,
      matchedPid: matched,
      matchedAlive,
      matchedCurrentGen,
      elapsedMs: diag.elapsedMs,
      settleMs: HANDOVER_SETTLE_MS,
      maxMs: HANDOVER_MAX_MS,
    })
    server.settlingServing = serving
    // 被停止/新启动/退出打断：裁决作废，交由打断方收尾
    if (server.gen !== gen || reallyExit || serviceStopping()) { endSettling(); return }
    broadcastState() // 控制台在裁决期也要看到真实状态（不能停在"已停止"）
    if (verdict !== 'pending') break
    await sleep(HANDOVER_POLL_MS)
  }
  const elapsedMs = Date.now() - started
  endSettling()
  if (verdict === 'self-restart') {
    claimSuccessor(matched, listener, { fromPid, source: 'handover', elapsedMs })
    return
  }
  if (verdict === 'external') {
    log(`端口 ${PORT} 被另一个进程持有（PID ${listener}），按"已在运行的服务"处理`)
    await handlePortOccupied('handover')
    broadcastState()
    return
  }
  if (verdict === 'occupied-unverified') {
    // 端口有人应答、但两条监听取证都失败：不 crash（会误报并自动重启）、不认领（没有可管理 PID）、
    // 也不建议换端口（那会与真正的占有者并存）。交给用户在控制台处理。
    const reason = `端口 ${PORT} 上的服务无法核实进程归属（netstat/Get-NetTCPConnection 取证失败，但端口仍有人应答），已暂停自动重启与换端口；请检查占用程序，或重启启动器后重试`
    server.blockedReason = reason
    server.suggestedPort = 0
    server.adoptedPid = 0
    server.adoptedAlive = false
    if (diag) diag.elapsedMs = elapsedMs
    log(`交接取证：${JSON.stringify(diag)}`)
    log(reason)
    lifecycle.emit('service.blocked', { port: PORT, reason: 'listener-unverified' })
    broadcastState()
    if (!SELF_TEST) showConsolePage('main')
    return
  }
  if (diag) diag.elapsedMs = elapsedMs
  handleUnexpectedExit(fromPid, code, signal, elapsedMs, 'handover', diag)
}

// 真崩溃路径：语义与改动前保持一致（标故障、切说明页、通知+闪烁、交给看护）
function handleUnexpectedExit(fromPid, code, signal, elapsedMs, source, evidence) {
  const verdictSource = source || 'handover'
  const detail = evidence && typeof evidence === 'object' ? { ...evidence } : null
  markHealthFault()
  noteServiceFailure(verdictSource) // 崩因进内存证据：通知与控制台都据此写清原因
  // 就绪后很快又崩 = 崩溃循环特征：计入硬止损计数（与计数窗口独立）
  if (readySince && Date.now() - readySince < RESTART_STABLE_MS) fastCrashStreak += 1
  else fastCrashStreak = 0
  // 交接取证：下次再遇到"误判崩溃"的报告，日志里能直接看到当时 listener/matched/portOpen 是什么。
  if (detail) log('交接取证：' + JSON.stringify(detail))
  log(`DSH exited unexpectedly (code ${code === null || code === undefined ? '未知' : code}${signal ? ', signal ' + signal : ''})`)
  server.handover = { at: new Date().toISOString(), fromPid: fromPid || 0, toPid: 0, verdict: 'crash', source: verdictSource, elapsedMs: elapsedMs || 0, ...(detail ? { evidence: detail } : {}) }
  lifecycle.emit('service.handover', { fromPid: fromPid || 0, toPid: 0, verdict: 'crash', source: verdictSource, port: PORT, elapsedMs: elapsedMs || 0, ...(detail ? { evidence: detail } : {}) })
  // 页面立即切到"服务正在自动重启…"说明页（文字说明 + 刷新按钮；就绪后由 refreshWebUiOnReady 自动切回）
  if (!SELF_TEST) {
    const reason = autoRestartStopped ? 'offline' : (Config.autoRestart ? 'restart' : 'offline')
    for (const t of webTabs) {
      const wc = t.view && t.view.webContents
      if (wc && !wc.isDestroyed()) { t.blank = true; try { wc.loadURL(loadingUrl(reason, t.id, loadingParams())) } catch { /* noop */ } }
    }
    webPushState()
  }
  // 已显式停止自动恢复时不再重复打扰（通知+闪烁只发一次，halt 时已交代）
  if (!autoRestartStopped) {
    startFlash()
    const why = lastBootFailureInfo && lastBootFailureInfo.reason ? lastBootFailureInfo.reason : ''
    notify('DeepSeek Harness', why
      ? `服务意外退出：${why}`
      : '服务意外退出', WEB_URL, 'service')
  }
  broadcastState()
  void refreshDesktopShellGate('service-exited')
  void maybeAutoRestart()
}

let serviceStopPromise = null

// true = 已确认目标退出；false = 停止流程忙；失败抛错且保留未确认退出的 PID。
function stopServer(options = {}) {
  if (serviceStopPromise) return Promise.resolve(false)
  const pending = stopServerInner(options)
  serviceStopPromise = pending
  const clear = () => { if (serviceStopPromise === pending) serviceStopPromise = null }
  pending.then(clear, clear)
  return pending
}

async function stopServerInner({ managedOnly = false, force = false } = {}) {
  // 诊断：每次进入都记（含调用栈），确认调用次数与来源
  if (process.env.DSHL_DEBUG_STOP === '1') log('stopServer enter\n' + new Error('enter').stack)
  // 幂等/防重入：停止过程中再次调用直接返回（由 beginServiceStop 判定并置位，含看门狗）
  if (!beginServiceStop()) {
    if (process.env.DSHL_DEBUG_STOP === '1') log('stopServer ignored (already stopping)\n' + new Error('stack').stack)
    else log('stopServer ignored (already stopping)')
    return false
  }
  broadcastState() // 立刻让控制台显示"正在停止服务…"并禁用按钮
  try {
    const pendingStart = server.startPromise
    const wasSettling = server.settling
    const launchSig = server.launchSig
    server.gen++ // 立即取消还在 await 准备的启动世代，晚到的准备不得 spawn。
    server.stopping = true
    // 停止标志会取消常规交接裁决，因此这里独立复核同签名后继，不把未知进程当成自己的。
    if (wasSettling && server.handoverPromise) {
      await Promise.race([server.handoverPromise.catch(() => {}), sleep(3000)])
    }
    if (wasSettling && !server.managed()) {
      const listener = await findListenPid()
      const matched = await matchSuccessorPid(listener)
      if (matched) {
        server.claimedPid = matched
        server.claimedAlive = true
      } else if (!listener) {
        throw new Error('服务仍在自重启交接中，尚未确认后继进程已退出，请稍候重试')
      }
      // 不匹配的监听者属于外部进程；退出时不触碰，更新 DSH 则拒绝替换文件。
      else if (!managedOnly) throw new Error('端口持有者不是已确认的自管后继，已暂停停止/更新')
    }
    server.settling = false
    server.settlingServing = false
    if (process.env.DSHL_DEBUG_STOP === '1') log(`stopServer branch owned=${server.owned()} claimed=${server.claimed()} adopted=${server.adoptedPid} child=${server.child ? server.child.pid : 'null'} exitCode=${server.child ? server.child.exitCode : 'n/a'}`)
    if (server.owned()) {
      server.stopping = true
      const child = server.child
      const pid = child.pid
      await stopPidVerified(pid, child, force)
      if (server.child === child) server.child = null
      log(`DSH stopped (PID ${pid})`)
    }
    if (server.claimed()) {
      // 认领的自重启后继是我们这一代服务的一部分：按我们的服务停止它（它没有句柄，只能按 PID + 端口收敛判断）
      const pid = server.claimedPid
      cancelRestartRetry()
      await stopPidVerified(pid, null, force)
      // 进程没了 ≠ 端口已经释放：若端口仍有应答，说明中途又出现了同端口实例，
      // 此时报告"已停止"会让更新/重启在残留实例上继续跑。fail-closed，保留责任进程状态等重试。
      // 但监听句柄可能被子进程短暂继承：给一个有界宽限期，别把"已经停了"误报成"没停干净"。
      if (!(await waitPortClosed(portOpen))) {
        throw new Error(`停止后端口 ${PORT} 仍有应答（原 PID ${pid}），无法确认已停止；已保留责任进程状态，请重试`)
      }
      clearClaimed()
      server.launchUrl = null
      server.launchSig = null
      log(`DSH 自重启进程已停止 (PID ${pid})`)
    } else if (!managedOnly && server.adoptedPid !== 0) {
      const pid = server.adoptedPid
      await stopPidVerified(pid, null, force)
      log(`adopted DSH stopped (PID ${pid})`)
      server.adoptedPid = 0
      server.adoptedAlive = false
    }
    if (pendingStart && !await waitForCompletion(pendingStart, 5000)) {
      throw new Error('启动准备尚未结束，已取消本次启动；请稍候再停止/更新')
    }
    // 旧 child 在停止中退出也可能留下自重启后继；不能因 exit handler 取消交接而漏查。
    if (launchSig) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const listener = await findListenPid()
        const matched = await matchSuccessorPid(listener, launchSig)
        if (!matched) {
          if (listener && !managedOnly) throw new Error('停止后端口仍有未确认归属的进程，已暂停更新/重启')
          break
        }
        server.claimedPid = matched
        server.claimedAlive = true // 失败时仍保留责任 PID，允许下一次重试。
        server.launchSig = launchSig
        if (attempt === 2) throw new Error('服务连续产生自重启后继，尚未确认全部停止，请稍候重试')
        await stopPidVerified(matched, null, true)
        clearClaimed()
        log(`停止期间出现的 DSH 后继已停止 (PID ${matched})`)
      }
    }
    // 停止后端口仍有应答、监听者却无法核实：不能静默放行（更新/重启可能在残留实例上继续跑）。
    // managedOnly（只停自管服务、不动外部实例）保持旧语义，不在此拦截。
    if (!managedOnly && launchSig && !(await waitPortClosed(portOpen))) {
      const lr = await findListener()
      throw new Error(lr.status === 'found'
        ? `停止后端口 ${PORT} 仍被 PID ${lr.pid} 持有，已暂停更新/重启`
        : `停止后端口 ${PORT} 仍有人应答，但监听者无法核实（${lr.status}），已暂停更新/重启`)
    }
    server.launchSig = null
    return true
  } catch (err) {
    lastServiceError = redact(err && err.message || String(err))
    log('停止服务失败：' + lastServiceError)
    throw err
  } finally {
    server.stopping = false
    endServiceStop()
    cancelRestartRetry() // 用户主动停止 = 取消待触的延后重启，看护不得把服务复活
    // 服务停了就撤销桌面快捷键模式的就绪标记：下一次激活必须由新的自管启动重新证明（不应跨世代残活）
    if (!SELF_TEST && !server.running()) setDesktopShellGate(false, 'service-not-running', 'stop')
    broadcastState()
  }
}

// 认领的自重启后继拿不到新凭据时的恢复入口：由启动器重启一次服务，新进程的 stdout 归我们，
// token 就能重新捕获。这会切断正在跑的会话，所以只响应用户点击，绝不自动触发。
async function restartForAuth() {
  if (!server.authPending && !server.claimed()) { log('restartForAuth ignored（当前无需恢复页面凭据）'); return }
  log('restartForAuth：由启动器重启服务以恢复页面访问凭据')
  webLoadTabs('restartManual')
  const stopped = await stopServer()
  if (!stopped) { void refreshWebUiPhase(); return }
  const ok = await handleStart()
  if (ok) void refreshWebUiOnReady(true)
  else void refreshWebUiPhase()
  broadcastState()
}

// 端口切换：重启我们负责的服务（自己拉起的或认领的自重启后继）到新端口，并把所有打开的标签页重载到新地址
async function restartServerOnNewPort() {
  if (!server.managed()) return false
  if (await stopServer() !== true) return false
  const ok = await startServer()
  if (ok) {
    for (const t of webTabs) {
      const wc = t.view && t.view.webContents
      if (wc && !wc.isDestroyed()) { try { wc.loadURL(uiUrl()) } catch { /* noop */ } }
    }
  }
  return ok
}

// 自动重启看护：服务意外退出后自动拉起（设置页开关，默认开；10s 冷却 + 10 分钟内最多 5 次，防崩溃死循环）
// 计数口径：按"最近 10 分钟内的重启次数"（时间窗），而不是"连续失败次数"——因为服务只要绑上端口就
// 算就绪，把计数清零会让"能绑端口但几秒后崩溃"的循环永远停在 1 次，回退/halt 永远不可达。
// 只有服务稳定存活 RESTART_STABLE_MS（120s，与健康快照同口径）后才清空时间窗。
// 终态原则（借鉴 dsh-desktop "失败代际不自动复活"）：回退健康配置后仅允许一次重试，仍失败 → 显式停止
// 自动恢复（autoRestartStopped），不再发起新一轮循环；人工启动成功后自动重新武装。
const RESTART_WINDOW_MS = 10 * 60 * 1000 // 计数窗口
const RESTART_MAX = 5 // 窗口内允许的自动重启次数
const RESTART_STABLE_MS = 120 * 1000 // 服务存活多久才算"稳定"（清空计数窗口）
let restartWindow = [] // 最近窗口内的自动重启时间戳
let lastRestartAt = 0
let autoRestartStopped = false
let readySince = 0 // 本轮服务就绪时刻（0 = 未就绪）
// 失败原因证据：子进程 stderr 的尾部若干行。落盘那份（server.err.log）用户看不到，
// 这里留一份内存副本，用于「通知里写清原因」与「确定性失败判定」。
const ERR_TAIL_LINES = 60
// 激活证据的滑动窗口：warning 头 + 紧随的条目行要一起看（条目数与插件数同阶，8 行足够）
const ACTIVATION_WINDOW_LINES = 64
// 同一签名的失败连续出现几次（{ signature, count }）；见 boot-failure.js
let lastBootFailure = null
let lastBootFailureInfo = null // 最近一次失败的分类结果（给界面/通知展示）
let lastServiceError = '' // 一句话真因：进 state，控制台据此显示（成功就绪后清空）

function restartAttemptsInWindow() {
  const cutoff = Date.now() - RESTART_WINDOW_MS
  restartWindow = restartWindow.filter((t) => t > cutoff)
  return restartWindow.length
}

// 测试/自检用：把计数窗口直接填成 N 次（避免真跑 10 分钟）
function seedRestartAttempts(n) {
  const now = Date.now()
  restartWindow = Array.from({ length: Math.max(0, n) }, () => now)
}

// 冷却/停止中把一次重启请求"吃掉"是看护静默停摆的根因：必须排补偿定时器，不能直接 return
let restartRetryTimer = null

function cancelRestartRetry() {
  if (restartRetryTimer) { clearTimeout(restartRetryTimer); restartRetryTimer = null }
}

function restartRetryPending() {
  return !!restartRetryTimer
}

function scheduleRestartRetry(waitMs, reason) {
  if (restartRetryTimer) return // 已排定：一次待触重启足够，别叠成多个定时器
  const ms = Math.max(200, Math.round(waitMs))
  log(`自动重启延后 ${ms}ms（${reason}），已排定补偿定时器`)
  lifecycle.emit('service.autoRestartDeferred', { waitMs: ms, reason })
  restartRetryTimer = setTimeout(() => {
    restartRetryTimer = null
    void maybeAutoRestart()
  }, ms)
}

function clearRestartTracking() {
  restartWindow = []
  lastRestartAt = 0
  readySince = 0
  cancelRestartRetry() // 计数与冷却一起复位：留着待触定时器会凭空发起一轮重启
}

function haltAutoRestart(failure) {
  if (autoRestartStopped) return
  autoRestartStopped = true
  const info = failure || lastBootFailureInfo
  const why = info && info.reason ? info.reason : ''
  log('auto-restart stopped (recovery exhausted), waiting for user' + (why ? '：' + why : ''))
  lifecycle.emit('service.autoRestartHalted', { attempts: restartAttemptsInWindow(), restoredAt: lastRecoveryAt || '', reason: (info && info.kind) || '' })
  // 有原因就把原因写进通知正文：用户不必先学会"打开控制台看日志"才知道出了什么事
  notify('DeepSeek Harness', why
    ? `自动恢复已停止：${why}。完整日志在 DSHL 控制台「日志与反馈」页（可切换查看服务日志）`
    : '自动恢复已停止：服务仍无法稳定运行，请打开 DSHL 控制台查看日志并手动处理', undefined, 'service')
  broadcastState()
}

// ---------- 插件没生效的证据（DSH 只在 stderr 里说，解析见 plugin-activation.js） ----------

/** 把解析出的条目并入本轮证据；返回是否有新增。 */
function addActivationIssues(found, opts) {
  if (!Array.isArray(found) || !found.length) return false
  let changed = false
  for (const issue of found) {
    const key = issue.kind + '\u0000' + issue.packageName + '\u0000' + issue.detail
    if (server.activationIssues.some((it) => it.key === key)) continue
    server.activationIssues.push(Object.assign({ key }, issue))
    changed = true
  }
  if (!changed) return false
  log('插件未生效（服务照常运行，重启不会改变）：'
    + server.activationIssues.map((it) => (it.packageName || '(页面)') + ' → ' + it.detail).join('；'))
  broadcastState() // 插件卡片要立刻显示"未生效"，不能等下一次状态推送
  // UI 关键条目失败时 DSH 的界面就是一张 Failed to load plugins 页；只留主页面提示
  // 用户可能根本不知道要点「控制台」。每世代自动打开一次恢复页，把按插件禁用/安全模式摆到眼前。
  // 浏览器控制台里的证据（可选插件失败只是 console.warn）默认不据此自动开页：
  // 界面可能完全正常，真正的失败页证据到了再开（那条路径维持默认值）。
  if (opts && opts.autoOpen === false) return true
  const criticalFailure = server.activationIssues.some((it) => pluginActivation.isUiCriticalIssue(it)
    && !IGNORED_NPM_PLUGINS.has(String((it && it.packageName) || '')))
  if (criticalFailure && !server.activationAutoOpened && !consoleIsOpen()) {
    try {
      showConsolePage('recovery')
      server.activationAutoOpened = true
      log('插件冲突：自动打开恢复页')
    } catch { /* 打不开控制台也不影响证据记录，主页面警示卡仍可进入 */ }
  }
  return true
}

/**
 * 从任意文本里抠出快捷键冲突原文（页面、stderr、浏览器控制台共用）。
 * 冲突行可能被换行/截断，按空白归一化后再取，确保归因拿得到 usage-billing 这类元凶。
 */
function conflictEvidenceOf(text, kind) {
  const body = String(text || '')
  const at = body.indexOf('Conflicting shortcut defaults:')
  if (at < 0) return null
  const snippet = body.slice(at, at + 300).replace(/\s+/gu, ' ').trim()
  if (!snippet) return null
  return {
    kind: kind || 'ui-page',
    packageName: '',
    entryId: '',
    detail: 'failed: Error: ' + snippet,
    services: [],
    required: false,
  }
}

/**
 * 浏览器控制台证据（DSH 页面的 console.warn/error/info）：
 * 不与 stderr 共用滑动窗口 —— 控制台消息本身是自包含的整段文本（含 warning 头与条目行），
 * 直接解析比混进 stderr 窗口更不易串源。
 *
 * ★ 必须收 info：第三方插件常把异常「吞掉」后用 console.info 打印（例如用量与计费：
 *   `[usage-billing] swallowed: shortcut-register-failed Conflicting shortcut defaults: …`）。
 *   只收 warning/error 会漏掉这条唯一能把冲突归因到具体插件的证据。
 */
function noteConsoleEvidence(text) {
  const body = String(text || '').slice(0, 4000)
  let found = []
  try { found = pluginActivation.parseActivationIssues(body) } catch { found = [] }
  const conflict = conflictEvidenceOf(body, 'console')
  if (conflict && !found.some((it) => String((it && it.detail) || '').includes(conflict.detail.slice(0, 80)))) {
    found.push(conflict)
  }
  if (found.length) addActivationIssues(found, { autoOpen: false })
}

/**
 * 控制台来源只信“本机的 DSH 页面”：同源，或 localhost/127.0.0.1 的任意端口
 * （实测 DSH 的页面与它加载的 bundle 可能分别用 localhost / 127.0.0.1）。
 * 其它来源（第三方嵌入页、devtools）不采信。
 */
function consoleSourceTrusted(src) {
  const s = String(src || '')
  if (!s || s === 'about:blank') return true
  try {
    const u = new URL(s)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false
    const host = u.hostname.toLowerCase()
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') return true
    return u.origin === new URL(WEB_URL).origin
  } catch { return false }
}

/**
 * 浏览器控制台尾部：失败页只有 pending、没有任何冲突原文时，这里是唯一还能说明
 * “谁把界面搞挂了”的地方。只留启动诊断相关消息，落盘时每条截断，避免把用户正文写进日志。
 */
function recordConsoleTrail(level, text) {
  if (level !== 'info' && level !== 'warning' && level !== 'error') return
  const hay = String(text || '')
  const interesting = level === 'warning' || level === 'error'
    || /usage-billing|shortcut|Conflicting|did not activate|Failed to load|boot|plugin|fiber/iu.test(hay)
  if (!interesting) return
  pushConsoleTrail({ level, text: hay })
}

function pushConsoleTrail(entry) {
  const trail = server.consoleTrail
  trail.push({
    level: String((entry && entry.level) || ''),
    text: String((entry && entry.text) || '').replace(/\s+/gu, ' ').trim().slice(0, 240),
  })
  if (trail.length > 60) trail.splice(0, trail.length - 60)
}

/**
 * 逐行喂 stderr：命中「bundle 被跳过 / 行没激活」就记一条证据。
 *
 * 为什么逐行增量而不是就绪时扫 errTail：DSH 那两行出现在启动早期，
 * 而 errTail 只有 60 行的环形缓冲，服务跑几秒就被插件日志挤掉了。
 * 解析用滑动窗口（错误只在这里被吞：`failed to import` 后面没有任何栈）。
 */
function noteActivationEvidence(line) {
  const win = server.activationWindow
  win.push(String(line))
  if (win.length > ACTIVATION_WINDOW_LINES) win.splice(0, win.length - ACTIVATION_WINDOW_LINES)
  let found = []
  try { found = pluginActivation.parseActivationIssues(win.join('\n')) } catch { return }
  addActivationIssues(found)
}

/**
 * 页面兜底：DSH 0.2.x 的 required 失败页（`web boot: … did not activate`）不一定进 stderr。
 * 页面已经渲染出完整证据时，把它当第二来源补进 activationIssues；解析不出条目也要留一条
 * 合成证据，让恢复卡至少能提供安全模式，而不是让用户对着失败页无路可走。
 * 只读 document.body.innerText，不改 DSH 的页面。
 */
/**
 * 页面已加载真实 DSH 界面（可见聊天输入框，且没有失败页签名）：
 * 以页面为准解除“界面未就绪”。启动日志里的 required 失败可能是上一次页面/热重载留下的，
 * 不能在页面已经正常时继续挂着恢复卡。
 */
function markUiPageHealthy() {
  if (server.uiPageHealthy) return false
  server.uiPageHealthy = true
  if (server.activationIssues.some((it) => pluginActivation.isUiCriticalIssue(it))) {
    log('DSH 页面已加载真实界面：解除“界面未就绪”判定（保留日志证据）')
  }
  broadcastState()
  return true
}

/**
 * 读取页面当前文本（含同源/跨源/嵌套 iframe 与开放 shadow root）。
 * 失败页的 required 列表与冲突行可能不在主 frame 的 innerText 里，必须按 frame 树逐层取证。
 *
 * 两段式：先只取每层可见文本（便宜，正常页面到此为止）；只有可见文本里出现失败签名，
 * 才做第二次深取证（整页 textContent + shadow root，能捞到隐藏容器里的冲突行）。
 * 这样正常界面的每次加载不会被全 DOM 序列化拖慢。
 */
const FRAME_TEXT_SCRIPT = `(function(){
  var boot=document.querySelector('[data-dsh-boot]');
  var root=boot||document.body;
  var c=document.querySelector('textarea,[contenteditable=true],input[type=text]');
  return JSON.stringify({text:(root&&root.innerText)||'',boot:!!boot,composer:!!(c&&c.getClientRects().length)});
})()`
const FRAME_DEEP_SCRIPT = `(function(){
  var out=[],total=0,limit=20000;
  function push(s){if(!s||total>=limit)return;s=String(s);if(s.length>limit-total)s=s.slice(0,limit-total);out.push(s);total+=s.length;}
  var boot=document.querySelector('[data-dsh-boot]');
  var scope=boot||document.documentElement;
  if(scope)push(scope.textContent);
  // DSH 的启动失败页在 [data-dsh-boot] 容器里；容器存在时不再扫全页，
  // 避免把聊天正文/第三方嵌入内容误当启动证据。
  var els=boot?boot.querySelectorAll('*'):document.querySelectorAll('*');
  for(var i=0;i<els.length&&total<limit;i++){var s=els[i].shadowRoot;if(s&&s.textContent)push(s.textContent);}
  return out.join('\\n');
})()`

function pageFrames(wc) {
  const frames = []
  let expectedOrigin = ''
  try { expectedOrigin = new URL(WEB_URL).origin } catch { expectedOrigin = '' }
  // 只信 DSH 自己这一源的页面：第三方嵌入的 iframe 内容不能当作启动失败证据。
  // about:blank 是 DSH 自己创建的空 frame（后续 document.write 继承来源），保留。
  const trusted = (f) => {
    let url = ''
    try { url = String(f.url || '') } catch { return false }
    if (!url || url === 'about:blank') return true
    try { return !expectedOrigin || new URL(url).origin === expectedOrigin } catch { return false }
  }
  const walk = (f) => {
    if (!f) return
    frames.push(f)
    let kids = null
    try { kids = f.frames } catch { kids = null }
    if (kids && typeof kids[Symbol.iterator] === 'function') for (const c of kids) walk(c)
  }
  try { walk(wc.mainFrame) } catch { /* noop */ }
  return frames.filter((f, i) => i === 0 || trusted(f))
}

async function collectPageSnapshot(wc) {
  const frames = pageFrames(wc)
  let text = ''
  let composer = false
  for (const f of frames) {
    try {
      const snap = JSON.parse(String(await f.executeJavaScript(FRAME_TEXT_SCRIPT, false) || '{}'))
      if (snap.text) text += snap.text + '\n'
      if (snap.composer) composer = true
      if (text.length > 60000) break
    } catch { /* frame 已销毁 / 执行失败：跳过这一层 */ }
  }
  // 失败签名在可见文本里 → 深取证补齐隐藏容器/影子树里的原文（冲突行常被藏在折叠块里）；
  // 可见文本几乎没有内容时也深取一次：失败页整个落在 shadow root 里的情况不能漏。
  if (text.trim().length < 50 || /Failed to load plugins|did not activate|Conflicting shortcut defaults/iu.test(text)) {
    for (const f of frames) {
      try {
        const deep = String(await f.executeJavaScript(FRAME_DEEP_SCRIPT, false) || '')
        if (deep) text += deep + '\n'
        if (text.length > 60000) break
      } catch { /* noop */ }
    }
  }
  return { text, composer }
}

// 页面取证的世代：每次 did-finish-load 自增，延迟读取若已跨过一次导航就作废，
// 否则重启/刷新后旧页面的文本会污染新世代的状态。
let pageInspectSeq = 0

/**
 * 页面取证快照 → 结论（纯函数，便于回归测试三种界面的判定边界）：
 *   failed  = 有失败签名且没有可见聊天输入框
 *   healthy = 有可见聊天输入框（真实界面已加载；哪怕正文正在讨论这些报错）
 *   pending = 页面还在加载/没有可判定证据（调用方继续有界轮询）
 */
function classifyUiPageSnapshot(snap) {
  const text = String((snap && snap.text) || '')
  const composer = !!(snap && snap.composer)
  if (!text) return 'pending'
  const hit = text.indexOf('Failed to load plugins') >= 0
    || (text.indexOf('web boot:') >= 0 && text.indexOf('did not activate') >= 0)
    || text.indexOf('Conflicting shortcut defaults') >= 0
  // 唯一的判定闸门是「有没有可见聊天输入框」：失败页没有输入框；真实界面有。
  // 这样用户在聊天里粘贴同样的报错时，绝不会被当成启动失败。
  if (composer) return 'healthy'
  if (hit) return 'failed'
  return 'pending'
}

/**
 * @returns {'failed'|'healthy'|'pending'|'stale'} 供调用方决定是否继续轮询
 */
async function inspectWebUiPage(wc, seq) {
  if (!wc || wc.isDestroyed()) return 'stale'
  if (seq !== undefined && seq !== pageInspectSeq) return 'stale'
  const issuesRef = server.activationIssues
  let snap = { text: '', composer: false }
  try { snap = await collectPageSnapshot(wc) } catch { return 'pending' }
  if (seq !== undefined && seq !== pageInspectSeq) return 'stale'
  if (server.activationIssues !== issuesRef) return 'stale' // 期间换了服务世代：证据已作废
  if (wc.isDestroyed()) return 'stale'
  const verdict = classifyUiPageSnapshot(snap)
  if (verdict === 'failed') inspectWebBootFailure(snap.text)
  else if (verdict === 'healthy') markUiPageHealthy()
  return verdict
}

function inspectWebBootFailure(text) {
  const body = String(text || '')
  if (!body || !/Failed to load plugins|did not activate|Conflicting shortcut defaults/iu.test(body)) return false
  const wasHealthy = server.uiPageHealthy === true
  server.uiPageHealthy = false
  let found = []
  try { found = pluginActivation.parseActivationIssues(body) } catch { found = [] }
  // 页面可能把 required 列表与冲突行拆在不同块里，或在中间夹了非条目行；
  // 单独扫一遍冲突原文，确保归因仍能拿到 usage-billing 这类元凶。
  const conflict = conflictEvidenceOf(body, 'ui-page')
  if (conflict) {
    const covered = found.some((it) => String(it.detail || '').includes(conflict.detail.slice(0, 80)))
    if (!covered) found.push(conflict)
  } else if (/Failed to load plugins/iu.test(body)) {
    // 诊断用：失败页在场却没有冲突原文，说明冲突信息不在可达的 frame/shadow DOM 里。
    // 记录一段归一化片段，便于对照用户设备上的真实页面结构。
    const snip = body.replace(/\s+/gu, ' ').trim().slice(0, 300)
    if (snip && snip !== server.failureSnippetLogged) {
      server.failureSnippetLogged = snip
      log('插件失败页：未找到冲突原文，页面片段=' + snip)
      const tail = (server.consoleTrail || []).slice(-10)
      if (tail.length) {
        log('插件失败页：控制台尾部=' + tail.map((x) => `[${x.level}] ${x.text}`).join(' | ').slice(0, 2000))
      }
    }
  }
  if (!found.length) {
    found = [{
      kind: 'ui-page',
      packageName: '',
      entryId: '',
      detail: 'Failed to load plugins',
      services: [],
      required: true,
    }]
  }
  const added = addActivationIssues(found)
  if (added) log('插件失败页：从页面原文补录 ' + found.length + ' 条证据')
  if (wasHealthy && !added) {
    log('插件失败页重新出现：恢复“界面未就绪”判定')
    broadcastState()
    if (!server.activationAutoOpened && !consoleIsOpen()) {
      try {
        showConsolePage('recovery')
        server.activationAutoOpened = true
        log('插件冲突：自动打开恢复页')
      } catch { /* noop */ }
    }
  }
  return added || wasHealthy
}

/**
 * 某个包本轮启动的未生效证据（没有则 undefined）。
 * 忽略清单里的包默认不参与“未生效”判定（不升级预判、不拉高主页面警示）；
 * 但插件页的 Profile 清单仍可以取到它的证据 —— 用户自己装了它，就该看到它真实的状态，
 * 不能因为“不由 DSHL 管理”就把失败说成已启用。
 */
function activationIssueOf(packageName, opts) {
  const name = String(packageName || '')
  if (!name) return undefined
  if (!(opts && opts.includeIgnored) && IGNORED_NPM_PLUGINS.has(name)) return undefined
  return pluginActivation.findActivationIssue(server.activationIssues, name)
}

/**
 * 新的一代服务开始：上一轮 stderr 解析出的「插件没生效」证据一律作废。
 *
 * 每条证据只描述**打这些日志的那个进程**。换进程不只有 dshl 自己 spawn 这一条路：
 *   - DSH 自重启（用户在 DSH 内更新插件后点「重启服务」走的就是它）→ claimSuccessor 认领后继；
 *   - 端口被外部 DSH 接管 → handlePortOccupied 的 adopt 分支。
 * 这两条都不经过 startServerInner，不在这里清的话，插件在自重启后已经正常加载了，
 * 卡片还会一直挂着上一轮的 ⚠（重启也不会改变它——因为压根没重算），直到 dshl 自己再重启一次。
 *
 * 滑动窗口必须一起清：后继若继承了同一根 stderr 管道，旧窗口里的行会被再解析一次，
 * 清完证据却留着窗口等于把旧结论重新记回来。清完后继启动时的新跳过行会正常落进新证据。
 *
 * 这里连启动器的 import 自检条目一起清：那是「起服务之前」对磁盘条目的历史结论，跨进程留着
 * 既没有归属者，条目被换掉后还会变成假警报。
 */
function resetActivationEvidence() {
  server.activationWindow = []
  server.activationIssues = []
  server.activationAutoOpened = false
  server.uiPageHealthy = false
  server.failureSnippetLogged = ''
  server.consoleTrail = []
}

// 记录一次服务侧失败：抽取原因 → 按签名累计连续次数 → 供通知/界面/确定性判定使用。
// 不抛错：证据采集失败绝不能影响启动/重启流程本身。
function noteServiceFailure(context) {
  let info
  try {
    info = bootFailure.classifyBootFailure(server.errTail.join('\n'))
  } catch {
    info = { kind: 'unknown', target: '', signature: '', eligible: false, line: '', reason: '服务启动失败' }
  }
  lastBootFailureInfo = info
  lastBootFailure = bootFailure.nextFailureStreak(lastBootFailure, info.signature)
  if (info.line) lastServiceError = info.line
  log(`service failure [${context}] kind=${info.kind} streak=${lastBootFailure.count}${info.target ? ' target=' + info.target : ''}${info.line ? ' :: ' + info.line : ''}`)
  lifecycle.emit('service.bootFailure', { kind: info.kind, streak: lastBootFailure.count, target: info.target })
  return info
}

/** 一次成功就绪 = 这份证据已经过期，清掉连续计数与界面上的原因行（日志里仍逐条留证）。 */
function clearServiceFailureTracking() {
  lastBootFailure = null
  lastBootFailureInfo = null
  lastServiceError = ''
}

function deterministicFailure() {
  if (!lastBootFailure || !lastBootFailureInfo) return null
  if (!bootFailure.isDeterministic({ eligible: lastBootFailureInfo.eligible === true, count: lastBootFailure.count })) return null
  return Object.assign({}, lastBootFailureInfo, { count: lastBootFailure.count })
}

// ---------- 恢复界面：失败分类 → 一个状态一个动作（借鉴 dsh-desktop 的 recovery 窗口） ----------
//
// 为什么需要：boot-failure.js 早就在分类失败（kind/target），但那份结果此前只喂了通知里的一句
// reason 和"要不要提前停重试"的判定；用户面对的状态页永远只有一个「启动服务」按钮 —— 对一个
// 插件树挂掉的服务，点下去必然还是同样的失败。这一节把分类接到**可执行的动作**上。
//
// 三条来自 dsh-desktop 的设计约束（详见 recovery-plan.js 顶部注释）：
//   ① 一个状态一个动作；② "能不能修"问权威账本（下面的 recoveryCapabilities），不问错误文本；
//   ③ 证明不了能做就不给按钮（fail-closed），而不是给一个灰按钮。
//
// 分工：**判定**在 recovery-plan.js（纯函数、可单测）；**取证**（哪些能力真的可用）在这里；
// **执行**在 runBootRepair()。三者分开是为了让"给不给按钮"这件事能被机器断言。

/**
 * 本次启动失败的分类结果（下发给界面；target 此前从不进 state，只在日志行里）。
 * @returns {{kind:string,target:string,reason:string,line:string,count:number}|null}
 */
function bootFailureState() {
  const info = lastBootFailureInfo
  if (!info) return null
  return {
    kind: String(info.kind || ''),
    target: String(info.target || ''),
    // 一次失败里所有被点名的包（DSH 多插件失败时逐条打印，见 boot-failure.js 的 pluginTargets）。
    // 界面据此说明"还有别的插件也坏了"，避免用户误以为修完这一个就没事了。
    targets: Array.isArray(info.targets) ? info.targets.slice(0, 8).map(String) : [],
    reason: String(info.reason || ''),
    line: String(info.line || ''),
    count: lastBootFailure ? Math.max(0, Math.floor(Number(lastBootFailure.count) || 0)) : 0,
  }
}

/**
 * 恢复界面的能力面 —— 每一项都从**权威账本**现算，算不出来一律 false（fail-closed）。
 * 为什么不缓存：插件补丁层 / 检查点 / 环境报告都可能在两次绘制之间变化，而这里每一个 true
 * 都直接等于"界面上会出现一个能改用户状态的按钮"。
 * @returns {object}
 */
function recoveryCapabilities() {
  const failure = bootFailureState()
  const target = failure ? failure.target : ''
  const cap = {
    envReady: false,
    autoRestartStopped: !!autoRestartStopped,
    recoveredAt: lastRecoveryAt || '',
    backupFile: lastRestoreBackup || '',
    checkpoint: null,
    plugin: null,
  }
  // 环境：envReady() 依赖可能尚未建立的 envReport，读失败按"未就绪"处理（与启动路径同一口径）
  try { cap.envReady = !!envReady() } catch { cap.envReady = false }
  // 检查点：只认 valid 的最新槽位（与恢复页列表同源，避免两处口径）
  try {
    const slot = recoveryCheckpoints().find((s) => s.valid)
    if (slot) cap.checkpoint = { slotId: slot.slotId, capturedAt: slot.capturedAt || '' }
  } catch (e) { log('recovery: checkpoints unavailable: ' + ((e && e.message) || String(e))) }
  // 插件：每一个被点名的包都单独取证。targets 是 DSH 逐条打印出来的失败清单（多插件失败会被
  //   聚合成一个 AggregateError），分类只给一个 target —— 两处并起来才是"这次到底有几个坏的"。
  //   toggleable —— plugin-switch 能找到它的补丁行（= 禁用是可逆且安全的）
  //   installed  —— profile 清单里确实记着它（= 卸载有对象）
  //   两者都查不到 → 这个包既不进禁用批次也不进卸载批次（界面会点名说明没动它）。
  try {
    const probes = recoveryPlan.pluginTargetsOf(failure, target)
    const plugins = []
    for (const name of probes) {
      const toggleable = pluginSwitch.canToggle(name)
      const installed = !!(market.getState(name) || {}).installed
      if (toggleable || installed) {
        plugins.push({ name, toggleable, disabled: toggleable ? pluginSwitch.isDisabled(name) : false, installed })
      }
    }
    if (plugins.length) {
      cap.plugins = plugins
      cap.plugin = plugins[0] // 旧字段继续给（插件页与既有测试都按单数读）
    }
    // 打到解析上限 = 可能还有没被点名的插件。这个事实决定界面要不要打"可能还有下一批"的预防针。
    cap.pluginListCapped = probes.length >= bootFailure.MAX_TARGETS
  } catch (e) { log('recovery: plugin inventory unavailable: ' + ((e && e.message) || String(e))) }
  return cap
}

/** 恢复界面的当前判定结果。任何一步取证失败都退化成"没有动作"，绝不抛给调用方。 */
function recoveryPlanNow() {
  try {
    return recoveryPlan.planRecovery({ failure: bootFailureState(), capabilities: recoveryCapabilities() })
  } catch (e) {
    log('recovery: plan failed: ' + ((e && e.message) || String(e)))
    return { scenario: 'none', reason: '', title: '', sub: '', detail: '', primary: null, blocked: '' }
  }
}

// ---------- 恢复动作：preview → confirm → execute ----------
// 为什么要两阶段（借鉴 dsh-desktop 的 startup-recovery-controller）：
//   说明页只知道"用户点了哪个动作"，它**不知道目标此刻还在不在**。从点击到执行之间有确认框这一
//   段时间，profile 可能已被控制台改过。所以先签发一张一次性凭据（preview），执行时**先核销再校验**，
//   校验不过就当过期处理。凭据只在主进程里流转，说明页永远拿不到（它没有 Node、没有 IPC 能力）。
//
// 确认框走**原生 dialog** 而不是页内 modal（同 dsh-desktop）：页内 modal 的文案由页面渲染，
//   而"这个按钮到底会改什么"必须由持有账本的一侧来说。默认焦点固定在「取消」——回车不执行任何写操作。
const REPAIR_PREVIEW_TTL_MS = 5 * 60 * 1000
const REPAIR_PREVIEW_MAX = 16
const repairPreviews = new Map()

/** 失败签名：两次失败的原因不同，就不再允许对旧目标动手。 */
function failureBinding() {
  return (lastBootFailure && lastBootFailure.signature) || ''
}

/**
 * 回退类动作的绑定：**槽的 identity**（slotId + snapshotId）。
 * 为什么不用"当前配置的哈希"：那只能发现"用户改了启动器设置"，发现不了真正要紧的事 ——
 * 槽在这段时间被重新捕获过（轮转 / 另一次成功启动），此时用户看到的 capturedAt 与将要写入的
 * 内容已经不是同一份。snapshotId 每次捕获都重新生成（health.js:329），正好是这份 identity。
 *
 * ★ 这里刻意**绕过 recoveryCheckpoints() 的 5 秒缓存**直接读 health.listSlots()：
 *   绑定值必须反映"此刻磁盘上是什么"，而缓存值只适合用来画列表。用缓存会让
 *   "签发 → 核销"两次比较落在同一份陈旧快照上，等于没有校验。
 * 槽消失或损坏 → 返回 ''，与存档值必然不等 → 判 stale。
 */
function restoreBinding(slotId) {
  let slot
  try {
    slot = health.listSlots().find((s) => s.slotId === slotId && s.valid)
  } catch (e) {
    log('recovery: fresh slot read failed: ' + ((e && e.message) || String(e)))
    return ''
  }
  if (!slot) return ''
  return slot.slotId + ':' + ((slot.meta && slot.meta.snapshotId) || '')
}

/**
 * 一张凭据绑定的"世界状态指纹"——签发与核销两侧都调它，所以必须**只依赖权威账本**，
 * 绝不接受调用方传进来的值。
 *
 * 插件动作的绑定里**带上整批包名**：按钮上写着"禁用这 3 个"，如果预览到执行之间失败清单变了
 * （比如又冒出一个坏插件、或某个包被别的路径停用了），指纹就不一样，凭据当场作废、重新走流程。
 * 只绑"失败签名"是不够的 —— 同一种失败换个批次规模，签名可以不变而作用域已经不同。
 * @param {string} actionId
 * @param {string} slotId
 * @param {string[]} targets
 */
function bindingFor(actionId, slotId, targets) {
  if (actionId === 'restore-checkpoint') return 'restore:' + restoreBinding(slotId)
  const batch = Array.isArray(targets) ? targets.slice().sort().join(',') : ''
  return 'failure:' + failureBinding() + (batch ? '|batch:' + batch : '')
}

function pruneRepairPreviews() {
  const now = Date.now()
  for (const [id, p] of repairPreviews) if (p.expiresAt <= now) repairPreviews.delete(id)
  while (repairPreviews.size > REPAIR_PREVIEW_MAX) {
    const oldest = repairPreviews.keys().next().value
    if (oldest === undefined) break
    repairPreviews.delete(oldest)
  }
}

/**
 * 签发一张一次性凭据。调用方**必须**先自行取证，这里只负责登记与绑定。
 * @param {string} action
 * @param {string[]} targets 插件动作的作用域（整批；其它动作为空数组）
 * @param {string} slotId
 */
function mintRepairPreview(action, targets, slotId) {
  pruneRepairPreviews()
  const id = require('crypto').randomBytes(16).toString('hex')
  const batch = Array.isArray(targets) ? targets.filter(Boolean) : []
  const preview = {
    id,
    action,
    // 保留单数字段：restore 之类的老读法与确认框文案都还用它
    target: batch.length === 1 ? batch[0] : (batch[0] || ''),
    targets: batch,
    slotId: slotId || '',
    binding: bindingFor(action, slotId || '', batch),
    expiresAt: Date.now() + REPAIR_PREVIEW_TTL_MS,
  }
  repairPreviews.set(id, preview)
  return preview
}

/**
 * 为说明页上的一个动作签发凭据。**目标此刻必须真的可做**，否则连确认框都不弹。
 * @param {string} actionId
 * @returns {{ok:true, preview:object}|{ok:false, error:string}}
 */
function previewBootRepair(actionId) {
  if (!recoveryPlan.ACTION_IDS.includes(actionId)) return { ok: false, error: '未知的恢复动作' }
  const plan = recoveryPlanNow()
  // 说明页按钮上写的动作，必须仍然是此刻的判定结果 —— 否则就是"说的和做的不是一回事"。
  if (!plan.primary || plan.primary.id !== actionId) {
    return { ok: false, error: '当前状态已变化，请按刷新后的提示重试', stale: true }
  }
  // 下面的复核是**第二次取证**（第一次在 recoveryCapabilities），因为签发凭据到执行之间还有确认框。
  // 插件动作：作用域是"本次失败点名的这一批"。**每个都要在签发凭据的这一刻重新取证** ——
  // 按钮上写着"这 3 个"，执行时就只能是这 3 个，中间任何一个变得不可停用都得当场拒绝。
  let targets = []
  if (actionId === 'disable-plugin' || actionId === 'uninstall-plugin') {
    const cap = recoveryCapabilities()
    // 与 recovery-plan.js 保持同一判定谓词：已禁用仍报错的插件允许卸载，避免「按钮存在但预览报 stale」死循环
    const disableable = (p) => p.toggleable && !p.disabled
    const batch = (cap.plugins || []).filter((p) => (actionId === 'disable-plugin'
      ? disableable(p)
      : p.installed && !disableable(p)))
    if (!batch.length) {
      const why = actionId === 'disable-plugin' ? '已无法识别这些插件的加载项' : '这些插件已不在当前 Profile 中'
      return { ok: false, error: why, stale: true }
    }
    targets = batch.map((p) => p.name)
  }
  let slotId = ''
  if (actionId === 'restore-checkpoint') {
    const slot = recoveryCheckpoints().find((s) => s.valid)
    if (!slot) return { ok: false, error: '没有可用的健康检查点', stale: true }
    slotId = slot.slotId
  }
  return { ok: true, preview: mintRepairPreview(actionId, targets, slotId) }
}

/**
 * 控制台的「回退并重启」：先签发凭据并把**权威记录里的事实**交给页面，
 * 由页面据此渲染确认文案，确认后再用凭据核销执行。
 * 为什么确认框仍在页面里（而说明页走原生 dialog）：控制台是 dshl 自己的可信页面，
 * 全站都用同一套页内确认；这里要补的不是"确认框放哪"，而是**一次性 + 状态绑定**。
 * @param {string} slotId
 */
function previewConsoleRestore(slotId) {
  const want = String(slotId || '')
  const slot = recoveryCheckpoints().find((s) => s.slotId === want)
  if (!slot) return { ok: false, error: '找不到该检查点' }
  if (!slot.valid) return { ok: false, error: '该检查点不可用（为空或已损坏）' }
  const preview = mintRepairPreview('restore-checkpoint', [], want)
  return {
    ok: true,
    previewId: preview.id,
    expiresAt: new Date(preview.expiresAt).toISOString(),
    // 以下三项给页面渲染确认文案：文案里的每个事实都来自这次签发时的权威记录，
    // 而不是页面上那份可能已经过期的列表。
    slotId: slot.slotId,
    capturedAt: slot.capturedAt || '',
    dshVersion: slot.dshVersion || '',
  }
}

/** 确认框的语气跟着动作的可逆性走；默认焦点永远在「取消」。 */
function repairConfirmSpec(preview) {
  const batch = Array.isArray(preview.targets) ? preview.targets.filter(Boolean) : []
  const many = batch.length > 1
  const names = many ? batch.join('、') : (batch[0] || preview.target)
  if (preview.action === 'disable-plugin') {
    return {
      type: 'question',
      title: many ? '禁用这 ' + batch.length + ' 个插件？' : '禁用这个插件？',
      // 确认框必须写清**作用到几个**：批量动作的影响面和单个不一样，不能还写一句含糊的"禁用插件"。
      message: many ? '禁用以下 ' + batch.length + ' 个插件并重启服务？\n\n' + names
        : '禁用 ' + names + ' 并重启服务？',
      detail: '不会删除任何内容：插件本身、版本声明和配置都完整保留在当前 Profile 中，只是下次启动时不再加载'
        + '（可随时在控制台「插件」页重新启用）。',
      confirmLabel: many ? '禁用这 ' + batch.length + ' 个并重启' : '禁用并重启',
    }
  }
  if (preview.action === 'uninstall-plugin') {
    return {
      type: 'warning',
      title: many ? '卸载这 ' + batch.length + ' 个插件？' : '卸载这个插件？',
      message: many ? '从当前 Profile 卸载以下 ' + batch.length + ' 个插件？\n\n' + names
        : '从当前 Profile 卸载 ' + names + '？',
      detail: '这会真的移除这些包（走官方 dsh plugin 命令），之后需要重新安装才能使用，也因此无法一键撤销。',
      confirmLabel: many ? '卸载这 ' + batch.length + ' 个并重启' : '卸载并重启',
    }
  }
  if (preview.action === 'restore-checkpoint') {
    return {
      type: 'question',
      title: '回退到健康检查点？',
      message: '用检查点 ' + preview.slotId + ' 覆盖当前配置并重启服务？',
      detail: '当前配置会先备份到日志目录，回退后可查、可人工还原。',
      confirmLabel: '回退并重启',
    }
  }
  return { type: 'question', title: '重新启动服务？', message: '重新启动 DeepSeek Harness 服务？', detail: '', confirmLabel: '重新启动' }
}

/** 弹原生确认框。browserWin 可能已销毁/未创建 → 退化成无父窗口的对话框（仍然可用）。 */
async function confirmBootRepair(preview) {
  const spec = repairConfirmSpec(preview)
  const opts = {
    type: spec.type,
    buttons: [spec.confirmLabel, '取消'],
    defaultId: 1, // ★ 默认落在「取消」：回车不执行任何写操作
    cancelId: 1,
    noLink: true,
    title: spec.title,
    message: spec.message,
  }
  if (spec.detail) opts.detail = spec.detail
  try {
    const parent = webWin && !webWin.isDestroyed() ? webWin : undefined
    const r = parent ? await dialog.showMessageBox(parent, opts) : await dialog.showMessageBox(opts)
    return r && r.response === 0
  } catch (e) {
    log('recovery: confirm dialog failed: ' + ((e && e.message) || String(e)))
    return false // 弹不出来就不执行（fail-closed）
  }
}

/**
 * 消费一张凭据并执行。**先核销再校验**：凭据天然一次性，重复提交 / 重放都不可能成功。
 * 每一步失败都带 `stale` 或明确原因，界面据此刷新而不是静默。
 * 说明页与控制台共用这一条执行路径 —— 两条入口的差别只在"确认框放哪"，不该有两套执行语义。
 */
async function executeRepair(previewId) {
  const preview = repairPreviews.get(previewId)
  repairPreviews.delete(previewId) // ★ 先删：一次性由这里保证，不靠调用方自觉
  if (!preview) return { ok: false, error: '恢复凭据已失效，请重试', stale: true }
  if (preview.expiresAt <= Date.now()) return { ok: false, error: '恢复凭据已过期，请重试', stale: true }
  // 绑定值必须**现算**再比：签发到核销之间世界可能已经变了（槽被重新捕获 / 失败原因变了 / 批次变了）
  if (preview.binding !== bindingFor(preview.action, preview.slotId, preview.targets)) {
    return { ok: false, error: '状态已变化，请刷新后重试', stale: true }
  }

  try {
    if (preview.action === 'disable-plugin') {
      // ★ 整批一起写，最后**只重启一次**。历史（2026-10）：这里原来只处理一个包，
      //   3 个坏插件就是 3 次确认框 + 3 次重启（每次 10~30s），用户问过"为什么不一次禁用全部"。
      //   逐个回读校验，任何一个没落实就如实报"N 个里成功了 M 个"，绝不报成功。
      const batch = (preview.targets || []).filter(Boolean)
      if (!batch.length) return { ok: false, error: '恢复凭据里没有目标插件，请刷新后重试', stale: true }
      const done = []
      const failed = []
      for (const name of batch) {
        if (!pluginSwitch.canToggle(name)) { failed.push(name); continue }
        const r = pluginSwitch.setEnabled(name, false)
        // 写后回读（借鉴 dsh-desktop 的 "写后必须重读清单确认后置条件"）：命令成功不等于状态变了
        if (!r || !r.ok || !pluginSwitch.isDisabled(name)) { failed.push(name); continue }
        done.push(name)
      }
      if (!done.length) return { ok: false, error: '这些插件都没能禁用成功；请查看日志' }
      lifecycle.emit('recovery.repair', { action: 'disable-plugin', targets: done, failed })
      const restarted = await applyPluginChange('toggle', '', {
        name: done.length === 1 ? done[0] : '', profile: market.PROFILE_NAME, logTag: 'recovery',
        label: done.length === 1 ? done[0] : done.length + ' 个插件',
      })
      const head = '已禁用 ' + (done.length === 1 ? done[0] : done.length + ' 个插件（' + done.join('、') + '）')
      const tailFailed = failed.length
        ? '；另有 ' + failed.length + ' 个（' + failed.join('、') + '）没能禁用，请在控制台「插件」页手动处理'
        : ''
      return {
        ok: true,
        partial: failed.length > 0,
        restarted: !!restarted,
        message: head + (restarted ? '，服务已重启' : '，但服务仍未起来；下面是新的诊断结果。') + tailFailed,
      }
    }
    if (preview.action === 'uninstall-plugin') {
      const batch = (preview.targets || []).filter(Boolean)
      if (!batch.length) return { ok: false, error: '恢复凭据里没有目标插件，请刷新后重试', stale: true }
      const done = []
      const failed = []
      for (const name of batch) {
        if (!((market.getState(name) || {}).installed)) { failed.push(name); continue }
        const beforeRows = pluginSwitch.rowIdsForPackage(name)
        const beforeCarriers = pluginSwitch.carrierDisableIds(name)
        const r = await market.uninstallByName(name)
        if (!r || !r.ok) { failed.push(name); continue }
        const cleaned = pluginSwitch.removeRows(name, beforeRows, beforeCarriers)
        if (cleaned && cleaned.ok === false) log('recovery: 补丁层清理失败（不影响卸载结果）：' + cleaned.error)
        done.push(name)
      }
      if (!done.length) return { ok: false, error: '这些插件都没能卸载成功；请查看日志' }
      lifecycle.emit('recovery.repair', { action: 'uninstall-plugin', targets: done, failed })
      const restarted = await applyPluginChange('uninstall', '', {
        name: done.length === 1 ? done[0] : '', profile: market.PROFILE_NAME, logTag: 'recovery',
        label: done.length === 1 ? done[0] : done.length + ' 个插件',
      })
      const head = '已卸载 ' + (done.length === 1 ? done[0] : done.length + ' 个插件（' + done.join('、') + '）')
      const tailFailed = failed.length
        ? '；另有 ' + failed.length + ' 个（' + failed.join('、') + '）没能卸载，请在控制台「插件」页手动处理'
        : ''
      return {
        ok: true,
        partial: failed.length > 0,
        restarted: !!restarted,
        message: head + (restarted ? '，服务已重启' : '，但服务仍未起来；下面是新的诊断结果。') + tailFailed,
      }
    }
    if (preview.action === 'restore-checkpoint') {
      // 显式再确认一次槽还可用。为什么不能只靠上面的绑定比对：当槽在**签发时就已经没了**，
      // 两次现算的绑定都是 ''，相等 → 绑定这一关反而放行。绑定管的是"变没变"，
      // "在不在"必须单独判 —— 两个问题，两条判据。
      const stillThere = restoreBinding(preview.slotId) !== ''
      if (!stillThere) return { ok: false, error: '该检查点已不可用，请刷新后重试', stale: true }
      const r = await restoreCheckpoint(preview.slotId)
      // 原样透传 restoreCheckpoint 的结果（slotId/backupFile/extras）：控制台的回退回执要用它们，
      // 压成一句 message 会把"备份到哪了"这条唯一可复核的线索丢掉。
      return r && r.ok
        ? Object.assign({}, r, { message: '已回退到检查点 ' + preview.slotId })
        : Object.assign({}, r || {}, { ok: false, error: (r && r.error) || '回退失败' })
    }
    if (preview.action === 'retry') {
      const ok = await startForConsole()
      return ok ? { ok: true, message: '已重新启动服务' } : { ok: false, error: '重新启动失败，请查看日志' }
    }
    return { ok: false, error: '未知的恢复动作' }
  } catch (e) {
    const msg = (e && e.message) || String(e)
    log('recovery: repair failed (' + preview.action + '): ' + msg)
    return { ok: false, error: msg }
  }
}

/**
 * 说明页唯一的写入口。说明页只发 action id —— 目标、槽位、是否可做全部由主进程现算。
 * @param {string} actionId
 * @returns {Promise<object>}
 */
async function runBootRepair(actionId) {
  const p = previewBootRepair(actionId)
  if (!p.ok) return p
  if (!(await confirmBootRepair(p.preview))) return { ok: false, cancelled: true } // 取消：不改状态，也不刷新页面
  const r = await executeRepair(p.preview.id)
  broadcastState()
  return r
}

async function maybeAutoRestart() {
  if (!Config.autoRestart || reallyExit) return
  if (autoRestartStopped) return // 已显式停止：等待用户人工处理（启动成功后重新武装）
  if (server.running()) { cancelRestartRetry(); return } // 已在服务（自己拉起/认领后继/接管外部），不需要重启
  if (serviceStopping()) { scheduleRestartRetry(1000, 'stop in progress'); return }
  // 环境报告可能尚未建立（启动探测未完成/自检路径）：这里兜底探测一次再判断
  if (!envReport) {
    try { envReport = await envDetect.detectEnv(false) } catch { /* 保持 null，按未就绪跳过 */ }
  }
  if (!envReady()) { log('auto-restart skipped: environment not ready'); return }
  const now = Date.now()
  const deferred = handover.planCooldownRetry({ now, lastRestartAt, cooldownMs: RESTART_COOLDOWN_MS })
  if (deferred) { scheduleRestartRetry(deferred.waitMs, 'cooldown'); return }
  // 硬止损：就绪后立即崩溃连续达到阈值 —— 不依赖计数窗口，窗口被任何路径清掉也一定能停
  if (fastCrashStreak >= RESTART_MAX) {
    const target = health.pickRestoreTarget(health.configHash(), lastRestoredSlot)
    if (!recoveryDone && target !== null) {
      log(`fast-crash streak ${fastCrashStreak}：服务就绪后立即崩溃，尝试回退配置`)
      lifecycle.emit('service.autoRestartExhausted', { attempts: fastCrashStreak, reason: 'fast-crash-streak' })
      await attemptConfigRecovery(true)
    } else {
      log(`fast-crash streak ${fastCrashStreak}：服务就绪后立即崩溃，停止自动恢复（硬止损）`)
      haltAutoRestart()
    }
    return
  }
  // 确定性失败：同一种失败连续复现 = 根因在磁盘状态上，重试会逐字复现。
  // 放在硬止损**之后**：那条路径还有一次"回退到上一个健康状态"的机会（现在它真的能修东西了），
  // 比直接放弃更有价值；这里收敛的是"没到就绪阈值、光靠计数窗口一次次重试"的那一类。
  const deterministic = deterministicFailure()
  if (deterministic) {
    log(`同一失败已连续 ${deterministic.count} 次（${deterministic.kind}）：判定为确定性失败，不再重试`)
    lifecycle.emit('service.autoRestartExhausted', { attempts: restartAttemptsInWindow(), reason: 'deterministic-' + deterministic.kind })
    haltAutoRestart(deterministic)
    return
  }
  const attempts = restartAttemptsInWindow()
  if (attempts >= RESTART_MAX) {
    if (recoveryDone) {
      // 已回退过一次仍失败：显式终态，不进入新一轮循环（避免无进展的反复重启/通知/闪烁）
      haltAutoRestart()
      return
    }
    log(`auto-restart attempts exhausted (${attempts} in 10min)`)
    lifecycle.emit('service.autoRestartExhausted', { attempts })
    await attemptConfigRecovery() // 崩溃循环：自动回退上一个健康配置（每次运行最多一次）
    // 没有"不同的快照"可回退时 attemptConfigRecovery 会直接返回：看护会停在既不重启、
    // 也不声明停止的僵尸态 —— 用户看到状态一直是「已停止」，既没有解释也没有下一步。
    // 这里补上显式终态（原来实测就是这样停在 09-10 那次循环之后的）。
    if (!autoRestartStopped && !server.running() && !recoveryDone && !restartRetryPending()) {
      log('config recovery had no target：没有可回退的不同快照，停止自动恢复并交代原因')
      haltAutoRestart()
    }
    return
  }
  lastRestartAt = now
  restartWindow.push(now)
  lifecycle.emit('service.autoRestart', { attempt: restartWindow.length })
  serverRestarting = true
  await sleep(3000) // 等端口彻底释放
  const ok = await startServer()
  serverRestarting = false
  if (ok) {
    log('service auto-restarted')
    void refreshWebUiOnReady()
    broadcastState()
    notify('DeepSeek Harness', '服务已自动重启', WEB_URL, 'recovery')
  } else {
    log('auto-restart failed')
    // 这一次自己也没起来：不能停在"既不重启、也不声明停止"的僵尸态。
    // 还有额度就按冷却重试；额度用尽走显式终态（haltAutoRestart 会通知并让托盘显示"自动恢复已停止"）。
    if (restartAttemptsInWindow() >= RESTART_MAX) haltAutoRestart()
    else scheduleRestartRetry(5000, 'auto-restart failed')
    broadcastState()
    void refreshWebUiPhase() // 重启失败：说明页切到"服务未启动"状态
  }
}

// ---------- 稳定性：活跃运行证据 / 健康门 / 健康快照 / 崩溃回退 / 诊断（借鉴 dsh-desktop） ----------
let runGuardHandle = null // run-guard 会话句柄（markClean 必需，禁止跨会话缓存）
let healthCaptured = false // 本次运行是否已捕获健康快照（single-flight）
let healthTimer = null
let healthFault = false // 就绪后到捕获前出现加载失败/异常退出 → 本次不捕获
let fastCrashStreak = 0 // 就绪后 RESTART_STABLE_MS 内再次崩溃的连续次数：不依赖计数窗口的硬止损
let recoveryDone = false // 本次运行最多一次配置回退
let lastRestoredSlot = ''
let lastRecoveryAt = ''
let lastRestoreBackup = '' // 最近一次回退生成的 .broken-* 备份文件名（自动/手动共用，控制台"恢复页"展示）

// 健康门判据：服务就绪 +（页面加载成功 或 就绪后存活 120s）；两者都满足才允许写健康快照
// 世代来源含认领的自重启后继（它就是我们这一代服务）；纯接管的外部实例不算（我们无从证明它健康）。
function maybeCaptureHealthy(reason) {
  if (SELF_TEST) return
  if (!server.running() || !server.managed()) return
  if (healthCaptured) return
  try {
    const r = health.captureHealthy({
      dshlVersion: app.getVersion(),
      dshKind: envReport && envReport.dsh ? envReport.dsh.kind : '',
      dshVersion: envReport && envReport.plan ? (envReport.plan.dshVersion || '') : '',
      nodeVersion: envReport && envReport.node ? (envReport.node.version || '') : '',
      port: PORT,
      reason,
    })
    healthCaptured = true
    invalidateRecoverySlots()
    if (r.status === 'captured') {
      lifecycle.emit('health.capture', { slotId: r.slotId, reason })
      log(`health: captured slot ${r.slotId} (reason=${reason})`)
    } else if (r.status === 'skipped') {
      lifecycle.emit('health.capture', { skipped: r.restoredSlotId })
      log(`health: skip marker consumed (restored slot ${r.restoredSlotId})`)
    }
  } catch (e) {
    log('health capture failed: ' + (e && e.message ? e.message : String(e)))
  }
}

/**
 * 改 profile **之前**先落一个健康检查点 —— 这就是"装了个坏插件、DSH 再也起不来"时的回退点。
 *
 * 为什么不能只靠 maybeCaptureHealthy（上面那个）：它是「服务健康起来**之后**」才落的，而且有
 * `healthCaptured` 门槛，每次运行只落一次。于是"改之前"这个状态压根不在槽里 —— 一旦强制安装
 * （比如跳过 pnpm 的 24h 观察期）弄坏了 profile，用户手上可能**没有任何可以退回去的点**。
 *
 * 只在"当前真的有一个健康状态可保护"时才落：服务没起来时快照下来的是一份坏状态，
 * 拿它当回退点等于把用户送回坑里。
 *
 * 落点失败**不阻断**写操作（检查点是安全网，不是前置条件），但一定记日志 ——
 * 免得用户以为"有得退"而实际没有。
 * @returns {boolean} 是否真的落了新点
 */
function capturePreWriteSnapshot(label) {
  if (SELF_TEST) return false
  // 跳过也要留痕。为什么：这行日志存在的意义就是"让用户知道有没有得退"——
  // 静默跳过等于白加（实测：自动代装在服务就绪之前跑，落点被守卫挡掉，日志里一片空白，
  // 看起来像这个功能没生效，实际是"那时确实没有健康状态可保护"）。
  if (!server.running() || !server.managed()) {
    log(`health: 改 profile 前未落点（服务未运行或非本工具管辖，${label}）—— 这次没有新增回退点`)
    return false
  }
  try {
    const r = health.captureHealthy({
      dshlVersion: app.getVersion(),
      dshKind: envReport && envReport.dsh ? envReport.dsh.kind : '',
      dshVersion: envReport && envReport.plan ? (envReport.plan.dshVersion || '') : '',
      nodeVersion: envReport && envReport.node ? (envReport.node.version || '') : '',
      port: PORT,
      reason: 'pre-write',
    })
    invalidateRecoverySlots()
    if (r.status === 'captured') {
      lifecycle.emit('health.capture', { slotId: r.slotId, reason: 'pre-write' })
      log(`health: 改 profile 前落点 ${r.slotId}（${label}）—— 这次写入出问题可回退到这里`)
      return true
    }
    // skipped = 刚回退过：槽里那份就是"改之前"的状态，不需要再落一个（也不该覆盖证据）
    log(`health: 改 profile 前未落新点（${r.status}，${label}）`)
    return false
  } catch (e) {
    log('health: 改 profile 前落点失败（不阻断写入）：' + ((e && e.message) || String(e)))
    return false
  }
}

// 服务就绪后安排延迟捕获（页面加载成功是快路径；120s 存活是慢速兜底）
// 这里同时承担"稳定性证明"：只有连续存活满 RESTART_STABLE_MS 才清空崩溃计数窗口——
// 页面加载成功不算证明（起来就崩的服务也能加载出页面，否则崩溃循环永远攒不到回退阈值）。
function scheduleHealthyCapture(pid) {
  if (SELF_TEST) return
  if (healthTimer) clearTimeout(healthTimer)
  healthTimer = setTimeout(() => {
    healthTimer = null
    // 仍是无故障的同一代服务（未被重启/接管/失败覆盖）才算稳定；认领的后继同样适用
    if (!server.managed() || server.displayPid() !== pid || healthFault) return
    clearRestartTracking()
    fastCrashStreak = 0
    log(`service stable for ${Math.round(RESTART_STABLE_MS / 1000)}s：清空自动重启计数窗口`)
    if (!healthCaptured) maybeCaptureHealthy('survived-120s')
  }, RESTART_STABLE_MS)
}

function markHealthFault() {
  healthFault = true
}

// 健康检查点列表（控制台"恢复页"用）：listSlots() 要读并校验最多 3 份快照，而 stateJson 在每次状态变化时都会被调用——
// 这里加 5 秒 TTL 缓存，捕获/回退后显式失效，避免把 sha256 校验塞进状态广播的热路径。
const RECOVERY_SLOTS_TTL_MS = 5000
let recoverySlotsCache = { at: 0, list: [] }

function invalidateRecoverySlots() {
  recoverySlotsCache = { at: 0, list: [] }
}

function recoveryCheckpoints() {
  const now = Date.now()
  if (recoverySlotsCache.list.length && now - recoverySlotsCache.at < RECOVERY_SLOTS_TTL_MS) return recoverySlotsCache.list
  let list = []
  try {
    list = health.listSlots().map((s) => ({
      slotId: s.slotId,
      exists: !!s.exists,
      valid: !!s.valid,
      capturedAt: s.meta ? String(s.meta.capturedAt || '') : '',
      // 每次捕获都会重新生成的 identity（health.js:329）。回退类凭据绑它：
      // 槽中途被重新捕获过（轮转 / 另一次成功启动）→ 用户看到的 capturedAt 与将要写入的内容
      // 已经不是同一份，必须判 stale。
      snapshotId: s.meta ? String(s.meta.snapshotId || '') : '',
      dshVersion: s.meta ? String(s.meta.dshVersion || '') : '',
      port: s.meta && Number.isInteger(s.meta.port) ? s.meta.port : 0,
      reason: s.meta ? String(s.meta.reason || '') : '',
      dir: path.join(HEALTH_SNAPSHOT_DIR, s.slotId),
    }))
    // 「最新检查点」必须按捕获时间判断：槽位轮转后 slot-1 可能是最旧的一份。
    // 恢复计划里的 `.find((s) => s.valid)` 也依赖这个顺序，所以排序放在源头。
    list.sort((a, b) => {
      if (a.valid !== b.valid) return a.valid ? -1 : 1
      return (Date.parse(b.capturedAt) || 0) - (Date.parse(a.capturedAt) || 0)
    })
  } catch (err) {
    log('health: listSlots failed: ' + (err && err.message ? err.message : String(err)))
    list = []
  }
  recoverySlotsCache = { at: now, list }
  return list
}

/**
 * profile package.json 的回退前置校验：快照里声明的 bundle 必须**当前都在 node_modules 里**。
 * 不通过就跳过这个文件 —— 回退一份"声明了但没装"的 package.json，等于亲手造出
 * `cannot resolve profile bundle`（本次排查的根因之一），比不回退更糟。
 * @param {{snapshotBytes: Buffer}} ctx
 */
function profilePackageRestorable(ctx) {
  let pkg
  try {
    const bytes = ctx && ctx.snapshotBytes
    pkg = JSON.parse(Buffer.isBuffer(bytes) ? bytes.toString('utf8') : String(bytes || ''))
  } catch {
    return { ok: false, reason: '快照里的 package.json 不是合法 JSON' }
  }
  const bundles = pkg && pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles)
    ? pkg.dsh.profile.bundles
    : []
  const missing = []
  for (const name of bundles) {
    if (typeof name !== 'string' || !name) continue
    // DSH 自带的层随安装包提供，不在 profile 的 node_modules 里，不能按"缺失"算
    if (name.startsWith('@deepseek-ai/')) continue
    if (!fs.existsSync(path.join(DSH_PROFILE_DIR, 'node_modules', name, 'package.json'))) missing.push(name)
  }
  if (missing.length) {
    return {
      ok: false,
      reason: `快照声明的插件 ${missing.slice(0, 3).join('、')}${missing.length > 3 ? ' 等' : ''} 当前未安装，回退会造出「声明了但没装」的启动失败`,
    }
  }
  return { ok: true }
}

/** 纳入健康快照的 DSH 侧声明式状态文件（顺序 = 展示顺序）。 */
function healthExtraFiles() {
  return [
    { id: 'dsh-settings-yaml', path: DSH_SETTINGS_YAML },
    { id: 'profile-cordis-patch', path: DSH_PROFILE_PATCH },
    { id: 'profile-package', path: DSH_PROFILE_PACKAGE, validate: profilePackageRestorable },
  ]
}

/** 把 health.restore() 的 extras 结果压成一句人话（用于日志与通知）。 */
function describeRestoreExtras(extras) {
  if (!Array.isArray(extras) || !extras.length) return ''
  const restored = extras.filter((e) => e.status === 'restored').length
  const skipped = extras.filter((e) => e.status !== 'restored')
  const parts = []
  if (restored) parts.push(`同时回退 ${restored} 个关联文件`)
  for (const s of skipped.slice(0, 2)) parts.push(`${s.id} 已跳过（${s.reason || s.status}）`)
  return parts.join('；')
}

// 崩溃循环（连续 5 次自动重启失败）→ 自动回退到上一个健康配置（每次运行最多一次）
async function attemptConfigRecovery(force) {
  if (recoveryDone) return
  const target = health.pickRestoreTarget(health.configHash(), lastRestoredSlot)
  if (!force && !health.shouldRecover(restartAttemptsInWindow(), target !== null)) return
  if (target === null) return
  recoveryDone = true
  try {
    configRestoreInProgress = true
    let r
    try {
      r = health.restore(target)
      if (r.status === 'restored') {
        invalidateRecoverySlots()
        mergeConfigFromDisk() // 文件已回退，内存 Config 同步
      }
    } finally {
      configRestoreInProgress = false
    }
    if (r.status !== 'restored') {
      log('config recovery: restore no-op')
      return
    }
    lastRestoredSlot = r.slotId
    lastRecoveryAt = new Date().toISOString()
    lastRestoreBackup = path.basename(r.backupPath)
    applyRuntimePort() // 端口可能随快照回退
    // 配置可能已变化（nodePath/harnessRoot/port）：重新探测环境，重试基于新配置而非旧缓存
    try { await refreshEnv(true) } catch (e) { log('config recovery: env refresh failed: ' + e.message) }
    clearRestartTracking() // 回退后重新计数（只允许这一次重试）
    const extraNote = describeRestoreExtras(r.extras)
    log(`config recovered from slot ${r.slotId} (backup ${path.basename(r.backupPath)})${extraNote ? '；' + extraNote : ''}`)
    lifecycle.emit('recovery.restore', { slotId: r.slotId, backup: path.basename(r.backupPath), at: lastRecoveryAt, extras: (r.extras || []).map((e) => e.id + ':' + e.status).join(',') })
    notify('DeepSeek Harness Launcher', '服务反复启动失败，已自动回退到上一个正常配置'
      + (extraNote ? '（' + extraNote + '）' : '')
      + '；原配置已备份为 ' + path.basename(r.backupPath) + '（日志目录可查）', undefined, 'recovery')
    broadcastState()
    // 回退后仅允许这一次重试；仍失败（且不是端口被占用等已交代的场景）→ 显式停止自动恢复
    if (envReady()) {
      await sleep(2000)
      const ok = await handleStart()
      if (!ok && !server.blockedReason && !server.running()) {
        haltAutoRestart()
      }
    } else {
      haltAutoRestart() // 回退后环境仍不可用：交给控制台引导
    }
  } catch (err) {
    log('config recovery failed: ' + (err && err.message ? err.message : String(err)))
  }
}

// ---------- 手动回退（控制台"恢复页"）：停服 → 写回检查点 → 重载配置 → 重启 ----------
// 与自动回退同构：都走 health.restore()（先把当前配置备份成 .broken-*，再原子写回快照）。
// 返回结构化结果给控制台，失败原因留在卡片里红字提示 + 日志。
async function restoreCheckpoint(slotId) {
  const target = recoveryCheckpoints().find((s) => s.slotId === slotId && s.valid)
  if (!target) return { ok: false, status: 'invalid', error: '该检查点不可用（为空或已损坏）' }
  if (serviceStopping()) return { ok: false, status: 'busy', error: '服务正在停止中，请稍候重试' }
  try {
    if (server.running()) {
      webLoadTabs('recovery') // 页面切"正在应用配置…"说明页，回退期间不展示半死页面
      if (await stopServer() !== true) throw new Error('服务正在停止中，未确认停止，已暂停回退')
    }
    markLoadingProgress('restore') // 说明页步骤：写回健康检查点
    configRestoreInProgress = true
    let r
    try {
      r = health.restore(slotId)
      invalidateRecoverySlots()
      if (r.status === 'restored') {
        markLoadingProgress('reload') // 说明页步骤：重载配置并重新探测环境
        mergeConfigFromDisk()
      }
    } finally {
      configRestoreInProgress = false
    }
    if (r.status !== 'restored') {
      log(`health: manual restore no-op (slot ${slotId})`)
      if (!server.running()) await handleStart()
      broadcastState()
      return { ok: false, status: 'noop', error: '当前配置与该快照一致，无需回退' }
    }
    lastRestoredSlot = r.slotId
    lastRecoveryAt = new Date().toISOString()
    lastRestoreBackup = path.basename(r.backupPath)
    applyRuntimePort()
    try { await refreshEnv(true) } catch (e) { log('manual restore: env refresh failed: ' + (e && e.message ? e.message : String(e))) }
    clearRestartTracking()
    recoveryDone = true // 本次运行已回退过：不让自动回退再叠加一次
    const extraNote = describeRestoreExtras(r.extras)
    log(`health: manual restore from slot ${r.slotId} (backup ${lastRestoreBackup})${extraNote ? '；' + extraNote : ''}`)
    lifecycle.emit('health.restore.manual', { slotId: r.slotId, backup: lastRestoreBackup, at: lastRecoveryAt, extras: (r.extras || []).map((e) => e.id + ':' + e.status).join(',') })
    notify('DeepSeek Harness Launcher', '已回退到健康检查点 ' + r.slotId
      + (extraNote ? '（' + extraNote + '）' : '')
      + '，原配置已备份为 ' + lastRestoreBackup + '（日志目录可查）', undefined, 'recovery')
    const ok = envReady() ? await handleStart() : false
    broadcastState()
    if (!ok) {
      return { ok: false, status: 'restored', slotId: r.slotId, backupFile: lastRestoreBackup, extras: r.extras || [], error: envReady() ? '已回退，但服务启动失败，请查看日志' : '已回退，但运行环境未就绪' }
    }
    if (consoleIsOpen()) hideConsole()
    return { ok: true, status: 'restored', slotId: r.slotId, backupFile: lastRestoreBackup }
  } catch (err) {
    const msg = err && err.message ? err.message : String(err)
    log('manual restore failed: ' + msg)
    try { lifecycle.emit('health.restore.manual', { slotId, error: msg }) } catch { /* noop */ }
    broadcastState()
    return { ok: false, status: 'error', error: msg }
  }
}

// ---------- 诊断报告（脱敏后保存，保留最近 3 份） ----------
function safeParseJson(text) {
  try { return JSON.parse(text) } catch { return null }
}

function buildDiagReport() {
  return diagnostics.collectReport({
    appVersion: app.getVersion(),
    platform: process.platform + '-' + process.arch,
    envSummary: envDetect.envSummary(envReport) || {},
    installState: envInstall.getJob() || {},
    updaterState: safeParseJson(updater.getState()) || {},
    dshUpdateState: dshUpdater.getState() || {},
    serverState: {
      running: server.running(), owned: server.owned(), origin: server.origin(), managed: server.managed(),
      pid: server.displayPid(), port: PORT, blocked: server.blockedReason || '',
      claimed: server.claimed(), authPending: server.authPending, settling: server.settling,
      hasLaunchToken: !!server.launchUrl, handover: server.handover || null,
    },
    configRedacted: JSON.stringify(Config, null, 2),
    lastExit: runGuardHandle && runGuardHandle.previousRun ? 'crashed' : 'clean',
    lastCrashAt: (runGuardHandle && runGuardHandle.previousRun && runGuardHandle.previousRun.startedAt) || '',
    lifecycleTail: lifecycle.tail(60).join('\n'),
    tails: [
      { label: 'dshl.log（尾部 300 行）', text: tailOf(TRAY_LOG, 300) },
      { label: 'server.out.log（尾部 100 行）', text: tailOf(OUT_LOG, 100) },
      { label: 'server.err.log（尾部 100 行）', text: tailOf(ERR_LOG, 100) },
    ],
  })
}

function saveCrashDiagnostics() {
  try {
    const file = diagnostics.saveReport(buildDiagReport())
    if (file) lifecycle.emit('diagnostics.saved', { reason: 'crash', file: path.basename(file) })
  } catch (err) {
    log('diagnostics failed: ' + (err && err.message ? err.message : String(err)))
  }
}

// ---------- 插件市场：变更后重启服务生效 ----------
// 与 DSH 更新同一套「停服务 → 装/卸 → 起服务 → 强制重载页面」，期间页面切"正在应用插件变更…"。

// ---------- profile 写锁：同一时刻只允许一个流程改 profile ----------
// 为什么需要：`dsh plugin add/remove` 会改两处（node_modules 与 package.json 的
// dependencies/dsh.profile.bundles），这两处**不是原子的**。两个操作并发时，或者服务在别人改写
// 依赖树的途中被拉起来，DSH 读到的就是"声明了 X 但 node_modules 里没有 X" → 启动硬失败
// （实测 server.err.log: cannot resolve profile bundle "dsh-sidebar-qa"），而上游给出的修复命令
// 本身会死循环，用户只能人工收拾。
//
// 原有的守卫都太窄，挡不住这件事：
//   - market.js 的 s.busy 是**单包**的（A 包在写时 B 包照样能开始写同一棵树）；
//   - pluginInstallAllRunning 只管 pluginsInstallAll 一个入口；
//   - 前台只是把**被点的那一个按钮**置灰，别的卡片照样能点。
// 所以锁加在所有会改 profile 的入口上，而不是再补一个更细的标志位。
// 语义：**fail fast**（后来者立刻拿到一句可读的拒绝），不排队 —— 排队会让界面看起来卡住，
// 而且把多次改动叠起来只会放大风险。前台已有 .plugin-feedback 红字通道可以显示这句话。
const PROFILE_BUSY_ERROR = '另一个插件操作正在进行，请等它结束后再试'
let profileOp = null // { label, at }；null = 空闲

/** 尝试占用 profile 写锁。成功返回 release()，失败返回 null。
 *  opts.skipSnapshot：启动前那批辅助写入用（此刻服务还没起来，落点本来也不存在）。 */
function tryBeginProfileOp(label, opts = {}) {
  if (profileOp !== null) return null
  // 重新选择后的基础启动/安装排队也是 profile 操作的一部分；其它写入口不能插队。
  // 只有统一预装驱动可把该队列接管为真实写锁（标签由主进程固定，不来自 IPC）。
  if (typeof pluginSetup !== 'undefined' && pluginSetup.running && label !== '自动安装预装插件') return null
  // ★ 拿到写锁之后、动 profile **之前**先落一个回退点。放在这里是因为它是所有改 profile 的
  //   统一入口（一键安装/一键更新/单个装卸启停都从这里进），一处插入覆盖全部 —— 不用在
  //   每个写入口各补一次（那种补法必然会漏掉一个）。落点失败不阻断。
  if (opts.skipSnapshot !== true) capturePreWriteSnapshot(String(label || '插件操作'))
  const token = { label: String(label || '插件操作'), at: Date.now() }
  profileOp = token
  let released = false
  return () => {
    if (released) return
    released = true
    if (profileOp === token) profileOp = null
  }
}

function profileOpBusy() {
  return profileOp !== null
    || (typeof pluginSetup !== 'undefined' && pluginSetup.running)
    || (typeof pluginSetupMeta !== 'undefined' && pluginSetupMeta.preparing)
}

function profileBusyError() {
  return { ok: false, reason: 'profile-busy', error: PROFILE_BUSY_ERROR, busy: true, busyWith: (profileOp && profileOp.label) || '' }
}

/**
 * 跑一段会改 profile 的操作；锁被占用时立刻返回失败（不执行 fn）。
 * @param {string} label 展示给用户/日志的用途名
 * @param {() => Promise<any>} fn
 */
async function withProfileOp(label, fn) {
  const release = tryBeginProfileOp(label)
  if (!release) {
    log(`[profile-lock] 拒绝 ${label}：${PROFILE_BUSY_ERROR}（占用者：${(profileOp && profileOp.label) || '未知'}）`)
    return profileBusyError()
  }
  try {
    return await fn()
  } finally {
    release()
  }
}

/**
 * 后台自动流程用：锁被占用时**不记账**地放弃本次尝试，留给下一次触发点。
 * （记账会让"本版本已尝试过"成真，自动补装就再也不会发生了。）
 * @returns {(() => void)|null} 拿到锁返回 release，否则 null
 */
function tryBeginBackgroundProfileOp(label) {
  const release = tryBeginProfileOp(label)
  if (!release) log(`[profile-lock] ${label} 跳过：${PROFILE_BUSY_ERROR}`)
  return release
}

// 当前操作已持有 profileOp / pluginSetup.running 且完成了自己的 profile 写入，进入启动/重启阶段时
// 允许同一次启动内的启动前辅助写入复用外层锁（同时继续拦截其它并发写入口），消除 profile-busy 自撞。
let profileOpStartDepth = 0
async function withOwnedProfileStart(fn) {
  profileOpStartDepth++
  try { return await fn() } finally { profileOpStartDepth-- }
}
/**
 * 让插件变更真正生效：重启服务 + 强制重载页面 + 通知。
 * 注意：**安装/卸载插件本身不需要重启**（pnpm 只是改 profile 目录），重启是为了让正在跑的 DSH 进程加载新插件。
 * 所以只有一个插件变更时可以立即调它；批量安装时应该攒着（见 deferPluginChange），让用户自己挑时间重启。
 */
async function applyPluginChange(verb, version, spec = {}) {
  spec = Object.assign({ name: market.PLUGIN_NAME, profile: market.PROFILE_NAME, logTag: 'market', label: '插件市场' }, spec)
  const name = spec.name + (version ? '@' + version : '')
  log(`${spec.logTag}: ${verb} ${name} → restarting service`)
  lifecycle.emit('update.dsh', { step: verb + '-plugin', name })
  if (server.running()) {
    webLoadTabs('plugin')
    if (await stopServer() !== true) throw new Error('服务正在停止中，尚未确认停止，已暂停重启')
  }
  const ok = await (typeof withOwnedProfileStart === 'function' ? withOwnedProfileStart(() => handleStart()) : handleStart())
  const verbLabel = verb === 'install' ? '已安装' : verb === 'toggle' ? '开关已更新' : '已卸载'
  if (ok) {
    clearPendingPluginRestart() // 已经重启，挂起的变更随之生效
    clearPluginReceipts() // 生效即过期：✓ 回执退场，真实状态由版本号 + 状态胶囊表达
    invalidatePluginInventory() // profile 刚被改写：插件页的"其余插件"分组要立刻反映出来
    refreshWebUiOnReady(true)
    const suffix = verb === 'install' && name ? `（${name}）` : ''
    notify('DeepSeek Harness', `${spec.label}${verbLabel}${suffix}，服务已重启生效`, undefined, 'recovery')
  } else {
    if (!SELF_TEST) void refreshWebUiPhase()
    notify('DeepSeek Harness', `${spec.label}${verbLabel}，但服务重启失败，请查看控制台日志`, undefined, 'recovery')
  }
  broadcastState()
  return ok
}

/**
 * 动作回执（卡片上那行 ✓）的保质期。
 * 为什么需要：回执是"刚刚发生了什么"，不是状态 —— 它写在进程内存里、没有清零点时长驻到启动器退出
 * （实测：装完 v1.1.13 后卡片一直挂着「✓ 已安装 …」，让人以为还有事没办完）。
 * 两条清理路径：① 变更真正生效（applyPluginChange 成功）→ 立刻清；② 超过这个时限 → tick 兜底清。
 * 一分钟足够看清"刚装了什么"，又短到不会变成僵尸文案；批量挂起期间真正的"待生效"由顶部提示条表达。
 */
const LAST_CHANGE_TTL_MS = 60 * 1000

/** 卡片上那行 ✓ 的文案：过期（或已清）就给空串 —— 界面不该显示一条已经不算"刚刚"的回执。 */
function pluginReceiptText(raw) {
  const text = String((raw && raw.lastChange) || '')
  if (!text) return ''
  const at = Number(raw && raw.lastChangeAt)
  // 没有时刻的老回执照旧显示（宁可多留一会儿，也不误删一条来源不明的文案）
  if (!Number.isFinite(at) || at <= 0) return text
  return Date.now() - at < LAST_CHANGE_TTL_MS ? text : ''
}

/** 清掉所有插件的动作回执（生效即过期）。 */
function clearPluginReceipts() {
  let n = 0
  try { n += market.clearLastChanges() } catch { /* noop */ }
  return n
}

/** 超时兜底：清掉过期的回执并推一次状态，让那行自己消失（不然它只会一直挂到启动器退出）。 */
function expirePluginReceipts() {
  let n = 0
  try { n += market.expireLastChanges(LAST_CHANGE_TTL_MS) } catch { /* noop */ }
  if (n > 0) {
    log('[plugins] ' + n + ' 条动作回执超过 ' + Math.round(LAST_CHANGE_TTL_MS / 1000) + 's 未生效，已退场')
    broadcastState()
  }
  return n
}

/**
 * 记一笔「插件改了但还没生效」。
 * DSH 的 client 模块由服务端组装：整页刷新拿到的仍是启动时那份 client 模块清单
 * （实测：关掉会话导入 / Codex 风格后刷新页面，侧栏入口仍在），所以统一按「重启生效」处理。
 */
function deferPluginChange(verb, name, label) {
  const pending = Config.pluginPendingRestart
  const what = (label || name) + (name && label ? '（' + name + '）' : '')
  pending.count = Math.min(99, (pending.count || 0) + 1)
  if (what && !pending.names.includes(what)) pending.names = pending.names.concat([what]).slice(-20)
  pending.mode = 'restart'
  try { saveConfig() } catch { /* noop */ }
  const action = verb === 'install' ? '已安装'
    : verb === 'update' ? '已更新'
      : verb === 'reinstall' ? '已重新安装'
        : verb === 'uninstall' ? '已卸载' : '已切换'
  log('plugins: ' + action + ' ' + what + '，等待用户重启生效')
  broadcastState()
}

/** 让挂起的插件变更立即生效：复用 applyPluginChange 的停→起→刷页面路径。 */
async function applyPendingPluginChanges(trigger = 'user') {
  const pending = Config.pluginPendingRestart || { count: 0, names: [], mode: 'restart' }
  const count = pending.count || 0
  if (!count) return { ok: true, applied: false }
  log('plugins: 应用挂起的插件变更（触发：' + (trigger === 'batch' ? '批量更新收尾' : '用户点「立即重启」') + '；挂起 ' + count + ' 项：' + (pending.names || []).join('、') + '）')
  clearPendingPluginRestart()
  broadcastState()
  const ok = await applyPluginChange('install', '', { name: '', profile: market.PROFILE_NAME, logTag: 'plugins', label: '插件变更' })
  return { ok, applied: true, count }
}

/** 重启/刷新后清空挂起标记（applyPluginChange 与用户点提醒条都走这里）。 */
function clearPendingPluginRestart() {
  const pending = Config.pluginPendingRestart
  if (!pending || (!pending.count && !(pending.names || []).length)) return
  pending.count = 0
  pending.names = []
  pending.mode = 'restart'
  try { saveConfig() } catch { /* noop */ }
}

// 插件市场默认安装（幂等，可多处调用）：
//   - 触发点：① 启动时（环境已就绪）② 一键安装环境完成后 ③ 延后启动真正拉起服务后
//   - 每个启动器版本最多真正尝试一次（pluginMarketAutoTryVersion 记账）；
//   - 环境一直不就绪（首次安装还没装完）时不记账、不重试安装，等下次触发点再来；
//   - 用户主动卸载过（pluginMarketDeclined）就不再自动装回来。
let pnpmRepairTried = false

// pnpm 缺失/版本不匹配时，后台自动对齐一次（Corepack 优先，失败回退 npm 全局）。
// 只尝试一次；失败后由运行环境页手动重试，避免启动器反复改用户环境。
async function maybeRepairPnpm() {
  if (SELF_TEST || pnpmRepairTried) return
  if (!envReady() || !envReport || !envReport.pnpm || envReport.pnpm.status === 'ok') return
  const snap = envInstall.getJob()
  if (snap && snap.job && snap.job.status === 'running') return
  const detail = envReport.pnpm.detail || envReport.pnpm.status
  log('pnpm: 自动对齐/修复（' + detail + '）')
  try {
    envInstall.startInstall(['pnpm'], { silent: true })
    pnpmRepairTried = true
  } catch (e) {
    log('pnpm: 自动修复启动失败：' + (e && e.message ? e.message : String(e)))
  }
}

// 插件市场不再有独立安装/重启流程：由 maybeAutoInstallRecommendedPlugins 同批处理。

// ---------- 桌面壳登录辅助 bundle ----------
function resolveDesktopSigninPayloadRoot() {
  const resourceDir = path.join(process.resourcesPath || '', 'dshl-desktop-signin')
  const devDir = path.join(ASSETS_DIR, 'dshl-desktop-signin')
  const dir = app.isPackaged ? resourceDir : devDir
  return fs.existsSync(path.join(dir, 'package.json')) ? dir : devDir
}

// ---------- 桌面快捷键模式（Config.desktopShell）与激活闸门 ----------
let desktopShellPreparePromise = null
let desktopShellReloadDone = false

/** 写/删就绪标记。只有"真正激活"时才存在——Host 登录插件只认这个文件，不能让它跨模式残活。 */
function writeDesktopShellMarker(active) {
  try {
    if (active) {
      fs.mkdirSync(path.dirname(DESKTOP_SHELL_MARKER), { recursive: true })
      fs.writeFileSync(DESKTOP_SHELL_MARKER, JSON.stringify({
        pid: process.pid,
        at: new Date().toISOString(),
        version: desktopShell.getState().version || '',
      }))
    } else {
      fs.rmSync(DESKTOP_SHELL_MARKER, { force: true })
    }
  } catch { /* 标记失败不影响桥本身；登录插件会降级为"复制链接" */ }
}

/** 状态变化时同步标记文件（幂等，可在任意时序调用）。 */
function syncDesktopShellMarker() {
  writeDesktopShellMarker(desktopShellModeActive())
}

/**
 * 更新激活闸门并留证据。只在真正变化时写一行日志 + 推送状态，避免每次 tick 刷屏。
 * @param {boolean} active
 * @param {string} reason 机器可读的稳定原因（disabled / bridge-not-ready / signin-not-installed / signin-not-loaded ...）
 * @param {string} [detail] 日志定位用的触发来源（不进入状态机，避免 UI 匹配被污染）
 */
function setDesktopShellGate(active, reason, detail) {
  const next = { active: active === true, reason: String(reason || '') }
  const changed = next.active !== desktopGate.active || next.reason !== desktopGate.reason
  desktopGate = next
  syncDesktopShellMarker()
  if (!changed) return
  log('desktop-shell: ' + (next.active ? 'enabled' : 'disabled') + '（reason=' + next.reason
    + (detail ? '，trigger=' + detail : '') + '）')
  try { broadcastState() } catch { /* 早期时序下控制台可能还没建好 */ }
}

/**
 * 重新计算激活闸门（异步：需要读 adopted/claimed 进程的启动时刻）。
 * fail-closed：任何一步拿不到证据都保持 web runtime。
 * @param {string} trigger 触发来源，仅用于日志定位
 */
async function refreshDesktopShellGate(trigger) {
  if (SELF_TEST) {
    if (desktopGate.active) setDesktopShellGate(false, 'selftest')
    return
  }
  if (!Config.desktopShell) return setDesktopShellGate(false, 'disabled')
  if (!desktopShell.ready()) return setDesktopShellGate(false, 'bridge-not-ready')
  let signin = null
  try { signin = desktopSignin.getState() } catch { /* 读 profile 失败按未安装处理 */ }
  if (!signin || !signin.installed) return setDesktopShellGate(false, 'signin-not-installed', trigger)
  if (server.managed()) return setDesktopShellGate(true, 'managed-service', trigger)
  const pid = server.claimed() ? server.claimedPid : server.adoptedPid
  if (!pid) return setDesktopShellGate(false, 'service-not-running', trigger)
  let identity = null
  try { identity = await readProcessIdentity(pid) } catch { identity = null }
  if (!identity) return setDesktopShellGate(false, 'service-identity-unknown', trigger)
  const loaded = desktopSignin.helperLoadedByService({
    platform: process.platform,
    owned: false,
    serviceStartedAtMs: desktopSignin.windowsTicksToUnixMs(identity.startedAt),
    installedAtMs: signin.installedAtMs,
  })
  setDesktopShellGate(loaded, loaded ? 'service-loaded-signin' : 'signin-not-loaded', trigger)
}

/**
 * 桥/闸门变化后调用：如果当前页面已经按 web runtime 加载完、而闸门现在允许 desktop runtime，
 * 重载一次标签页让客户端插件按 desktop runtime 重新初始化。只做一次。
 */
function markDesktopShellReady() {
  void refreshDesktopShellGate('prepared').then(() => {
    if (!desktopShellModeActive() || desktopShellReloadDone) return
    try {
      const loaded = webTabs.some((tab) => {
        try { return !tab.view.webContents.isDestroyed() && trust.isDshAppUrl(tab.view.webContents.getURL(), WEB_URL) } catch { return false }
      })
      if (!loaded) return
      desktopShellReloadDone = true
      log('desktop-shell: 激活晚于页面加载，重载标签页以切换 desktop runtime')
      void refreshWebUiOnReady(true)
    } catch { /* 重载失败不影响桥能力，用户手动刷新即可 */ }
  })
}

/**
 * 连上 DSH 安装树里的 ShortcutPersistence。失败不抛：页面会按 web runtime 加载（fail-closed）。
 * 只在 Config.desktopShell 打开时才尝试；环境未就绪时直接返回失败、不缓存（下次环境就绪再试）。
 * @returns {Promise<{ok:boolean, error?:string}>}
 */
function ensureDesktopShellPrepared() {
  if (!Config.desktopShell) return Promise.resolve({ ok: false, error: 'disabled' })
  if (SELF_TEST) return Promise.resolve({ ok: false, error: 'selftest' })
  if (desktopShell.ready()) return Promise.resolve({ ok: true })
  if (desktopShellPreparePromise) return desktopShellPreparePromise
  const report = envReport
  if (!report || !report.plan) return Promise.resolve({ ok: false, error: '环境未就绪' })
  const layout = { dshBin: report.plan.dshBin, harnessRoot: report.plan.cwd || harnessRoot }
  desktopShellPreparePromise = desktopShell.prepare(layout).then((result) => {
    if (!result.ok) desktopShellPreparePromise = null // 允许环境变化（重装/升级）后重试
    return result
  }, (error) => {
    desktopShellPreparePromise = null
    return { ok: false, error: (error && error.message) || String(error) }
  })
  return desktopShellPreparePromise
}

/**
 * 安装 Host 侧登录辅助 bundle（仅桌面快捷键模式开启时）。
 * 必须在服务停止期间调用：它会经 `dsh plugin --profile web add` 让 pnpm 改写 profile 依赖树。
 * 失败只记录并返回失败：调用方据此**不激活** desktop runtime（登录保持现有 web 行为，不退化）。
 */
async function ensureDesktopSigninInstalled() {
  if (!Config.desktopShell) return { ok: false, error: 'disabled' }
  try {
    const result = await desktopSignin.ensure()
    if (!result.ok) log('desktop-shell: 登录辅助插件未就绪：' + result.error)
    return result
  } catch (error) {
    const message = (error && error.message) || String(error)
    log('desktop-shell: 登录辅助插件安装异常：' + message)
    return { ok: false, error: message }
  }
}

/**
 * 插件变更前确保服务已停：pnpm 改写 profile 依赖树时不能有 dsh 进程占用。
 * 返回 { ok } —— 调用方**必须**检查：停止没成功就往下走，等于在别人还占着依赖树时改写它。
 * 原来的实现把 stopServer() 的返回值丢掉，而 stopServer() 在"已有停止在进行"时会立刻返回
 * false（service-stop-guard 防重入），于是第二个流程以为已经停妥，接着改 profile 并起服务 ——
 * 实测 13:15–13:16 那批并发操作就是这么交叉起来的。
 */
async function stopServiceForPluginChange() {
  if (serviceStopping()) {
    return { ok: false, error: '服务正在停止中，请稍候重试', busy: true }
  }
  if (!server.running()) return { ok: true }
  const snap = envInstall.getJob()
  if (snap && snap.job && snap.job.status === 'running') {
    try { envInstall.cancelInstall() } catch { /* noop */ }
  }
  webLoadTabs('plugin')
  const stopped = await stopServer()
  if (!stopped) return { ok: false, error: '服务正在停止中，请稍候重试', busy: true }
  return { ok: true }
}

// ---------- 插件注册表（控制台「插件」页的唯一数据源） ----------
// 以后新增插件：在 buildPluginCatalog() 里补一条描述，并在 runManagedPluginAction() 里补动作分支。
// 页面只消费 state.plugins，不需要再为每个插件写专用 DOM / 事件。
/**
 * 安装/重装插件市场。opts.defer=true 时只改 profile，不重启服务（批量安装用）。
 */
async function installManagedMarket(opts = {}) {
  const beforeRows = pluginSwitch.rowIdsForPackage(market.PLUGIN_NAME)
  const beforeCarriers = pluginSwitch.carrierDisableIds(market.PLUGIN_NAME)
  const wasDisabled = pluginSwitch.isDisabled(market.PLUGIN_NAME)
  let targetVersion = ''
  if (opts.grantExemption) {
    const granted = await grantVersionExemptionFor(market.PLUGIN_NAME)
    if (!granted.ok) return granted
    targetVersion = granted.version || ''
  }
  const r = await market.install({ force: !!opts.force, targetVersion: targetVersion || undefined })
  if (r.ok) {
    const afterRows = pluginSwitch.rowIdsForPackage(market.PLUGIN_NAME)
    const afterCarriers = pluginSwitch.carrierDisableIds(market.PLUGIN_NAME)
    const staleRows = beforeRows.filter((rowId) => !afterRows.includes(rowId))
    const staleCarriers = beforeCarriers.filter((rowId) => !afterCarriers.includes(rowId))
    if (staleRows.length) {
      const cleaned = pluginSwitch.pruneRows(staleRows)
      if (cleaned && cleaned.ok === false) log('plugins: 清理市场旧开关行失败：' + cleaned.error)
    }
    if (staleCarriers.length) {
      const cleaned = pluginSwitch.pruneCarrierForces(staleCarriers)
      if (cleaned && cleaned.ok === false) log('plugins: 清理市场载体行失败：' + cleaned.error)
    }
    if (wasDisabled) {
      const restored = pluginSwitch.setEnabled(market.PLUGIN_NAME, false)
      if (restored && restored.ok === false) log('plugins: 恢复插件市场禁用状态失败：' + restored.error)
    }
    Config.pluginMarketDeclined = false
    try { saveConfig() } catch { /* noop */ }
  }
  broadcastState()
  if (r.ok && !r.already) {
    const spec = { name: market.PLUGIN_NAME, profile: market.PROFILE_NAME, logTag: 'market', label: '插件市场' }
    const verb = opts.action || (opts.force ? 'update' : 'install')
    if (opts.defer) deferPluginChange(verb, market.PLUGIN_NAME, '插件市场')
    else await applyPluginChange('install', r.version || market.getState().version, spec)
  }
  return r
}

/** 重新安装插件市场（卡片「重新安装」）：强制重新解析最新版并覆盖安装。 */
async function reinstallManagedMarket(opts = {}) {
  return installManagedMarket({ force: true, defer: !!opts.defer, action: 'reinstall' })
}

async function uninstallManagedMarket(opts = {}) {
  const beforeRows = pluginSwitch.rowIdsForPackage(market.PLUGIN_NAME)
  const beforeCarriers = pluginSwitch.carrierDisableIds(market.PLUGIN_NAME)
  const r = await market.uninstall()
  if (r.ok) {
    const cleaned = pluginSwitch.removeRows(market.PLUGIN_NAME, beforeRows, beforeCarriers)
    if (cleaned && cleaned.ok === false) log('plugins: 插件市场补丁层清理失败：' + cleaned.error)
    Config.pluginMarketDeclined = true
    try { saveConfig() } catch { /* noop */ }
  }
  broadcastState()
  if (r.ok && !r.already) {
    if (opts.defer) deferPluginChange('uninstall', market.PLUGIN_NAME, '插件市场')
    else await applyPluginChange('uninstall', '', { name: market.PLUGIN_NAME, profile: market.PROFILE_NAME, logTag: 'market', label: '插件市场' })
  }
  return r
}

// profile 里可能是精确版本、"^1.2.6" 或 "file:…" 规格；只取纯 semver，取不到就当未知（不显示可更新）。
function cleanInstalledVersion(spec) {
  const s = String(spec || '')
  const m = /(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/u.exec(s)
  return m ? m[1] : ''
}

// ---------- 推荐插件（npm 分发，DSHL 代装） ----------
// 新增一个推荐插件：在这里补一条描述 + 在 runManagedPluginAction() 的 npm 分支加 id 即可，
// 卡片渲染 / 安装 / 卸载 / 更新检查都是通用的（统一走 market.installByName / uninstallByName）。
// autoInstall: true 表示「默认代装」：首次运行或升级到本版本时由启动器自动补装一次
//（见 maybeAutoInstallRecommendedPlugins）；用户手动卸载过就不再自动装回来。
// 当前默认代装集合：Agent 接入 / 用量与计费 / 技能管理 / 对话回退（另含插件市场）。
// 不代装的（卡片不显示预装标签，仍可一键装）：界面类（增强侧边栏、Codex 风格界面）、
// 侧边对话（官方同版本包，见 officialDsh）、会话导入、上下文洞察、图像生成、会话归档、MCP 连接器。
// MCP Lens 已摘出注册表，只留在 RETIRED_NPM_PLUGINS：页面不再有卡片，
// 老用户机器上残留的实例由 maybeRemoveRetiredPlugins 自动卸载。改集合须同步
// tests/plugin-page-wiring.test.js 的默认代装断言与 docs/internals.md 的预装清单。
//
// 明确不归 DSHL 管理的插件：插件页不展示推荐卡片、未生效提示不计入、兼容预判不参与，
// 已装的实例原样留给 DSH 自己（用户自己装了的仍进「Profile 中的其他插件」）。
// 电脑操作：2026-11-23 因与新版 DSH 的 ctx.root inject 不兼容移出；
// 划线提问：2026-12-22 应用户要求移出推荐清单，不再由 DSHL 收录。
const IGNORED_NPM_PLUGINS = new Set(['dsh-computer-use-win', 'dsh-sidebar-qa'])
const MANAGED_NPM_PLUGINS = [
  {
    id: 'agent-bridge',
    order: 20,
    npm: '@agents-anywhere/dsh-agent-bridge',
    name: 'Agent 接入',
    autoInstall: true,
    subtitle: '@agents-anywhere/dsh-agent-bridge',
    description: '内置 Agents Anywhere Connector，支持手机与 Web 端到端加密远程操控 DSH 与本机 Agent；同时支持通过 ACP 与 AAP 将本地应用、脚本和自动化工具接入 DSH，共用会话、模型与工具。',
    icon: '📱',
    category: '远程连接',
    repo: 'https://github.com/anywhere-labs/dsh-agent-bridge',
  },
  {
    id: 'better-sidebar',
    order: 30,
    npm: 'dsh-better-sidebar',
    name: '增强侧边栏',
    subtitle: 'dsh-better-sidebar',
    description: '把 DSH 的右侧栏变成 VSCode 式工作区：资源管理器、编辑器、终端、Git 和内置浏览器，按会话隔离。',
    icon: '🗂️',
    category: '界面增强',
    repo: 'https://github.com/omdsh-dev/DSH-better-sidebar',
    official: true, // DeepSeek 官方推荐（它是手动安装项，所以只挂这一枚标签）
  },
  {
    id: 'sidechat',
    order: 32,
    npm: '@deepseek-ai/dsh-client-ui-sidechat',
    name: '侧边对话',
    subtitle: '@deepseek-ai/dsh-client-ui-sidechat',
    description: '从当前对话分支出子对话并在右侧栏打开（/side、选区「侧边对话」按钮或快捷键），子对话独立进行、结论可引用回主对话。官方实验包，版本跟随 DSH。',
    icon: '🔀',
    category: '会话管理',
    repo: 'https://github.com/deepseek-ai/deepseek-harness',
    // 官方实验包不挂「官方推荐」：推荐只给注册表指定的第三方包。
    // officialDsh：未内置时只装/查 pkg@<当前 DSH 版本>（npm latest 滞后且 peer 锁精确版本）；
    // 进入 @deepseek-ai/dsh dependencies 转为官方内置后不再显示卡片（启停交给 DSH），拒绝装卸，不强卸 profile 残留副本。
    officialDsh: true,
  },
  {
    id: 'codex-ui',
    order: 35,
    npm: '@michengai/dsh-codex-ui',
    name: 'Codex 风格界面',
    subtitle: '@michengai/dsh-codex-ui',
    description: '把 DSH Web 左侧栏换成 Codex 风格：项目 / 会话树、置顶与未读标记、全局搜索，长对话可按轮次跳回之前的提问。',
    icon: '🎨',
    category: '界面增强',
    repo: 'https://github.com/MichengAI/dsh-codex-ui',
  },
  {
    id: 'mcp-connector',
    order: 38,
    npm: 'dsh-mcp-connector',
    name: 'MCP 连接器',
    subtitle: 'dsh-mcp-connector',
    description: '浏览 MCP 连接器市场，管理连接授权、搜索工具与排查连接问题；支持 OAuth、API Key 和 HTTP/stdio。安装插件不会自动授权或连接外部服务。',
    icon: '🔌',
    category: '工具连接',
    repo: 'https://github.com/duhu2000/dsh-mcp-connector',
  },
  {
    id: 'usage-billing',
    order: 40,
    npm: '@kenz1117/dsh-ui-usage-billing',
    name: '用量与计费',
    autoInstall: true,
    subtitle: '@kenz1117/dsh-ui-usage-billing',
    description: '按会话日志聚合真实用量，给出侧边栏成本指标和完整的多供应商计费面板。',
    icon: '📊',
    category: '用量统计',
    repo: 'https://github.com/kenz1117/dsh-ui-usage-billing',
  },
  {
    id: 'image-gen',
    order: 45,
    npm: 'dsh-image-gen',
    name: '图像生成',
    subtitle: 'dsh-image-gen',
    description: '把 ChatGPT 式的图片生成带进 DSH：Gemini、OpenAI、Seedream、DashScope 与本地 ComfyUI，可接自定义渠道。',
    icon: '🖼️',
    category: '图像生成',
    repo: 'https://github.com/shanliuling/dsh-image-gen',
  },
  {
    id: 'chat-import',
    order: 50,
    npm: 'dsh-chat-import',
    name: '会话导入',
    subtitle: 'dsh-chat-import',
    description: '把 Claude Code、Codex、ChatGPT、Cursor、Gemini 等历史对话导入 DSH，变成可继续的会话。',
    icon: '📥',
    category: '数据迁移',
    repo: 'https://github.com/Nwflower/dsh-chat-import',
  },
  {
    id: 'skills-manager',
    order: 55,
    npm: '@michengai/dsh-skills-manager',
    name: '技能管理',
    autoInstall: true,
    subtitle: '@michengai/dsh-skills-manager',
    description: '把散落在本机与项目里的 Agent 技能集中到 DSH：按来源搜索、查看正文、控制启停（不改来源文件），也能创建 / 导入技能，误删可从回收站恢复。',
    icon: '🧠',
    category: '技能管理',
    repo: 'https://github.com/MichengAI/dsh-skills-manager',
  },
  {
    id: 'rewind',
    order: 70,
    npm: 'dsh-rewind-plugin',
    name: '对话回退',
    autoInstall: true,
    subtitle: 'dsh-rewind-plugin',
    description: '一键就地回退到任意更早的用户消息：同窗口完成、不新建分支，可连同工作区文件一起还原（完整 Claude Code /rewind 语义）。',
    icon: '⏪',
    category: '会话管理',
    repo: 'https://github.com/SiriLee/dsh-rewind',
  },
  {
    id: 'archive-manager',
    order: 75,
    npm: '@michengai/dsh-archive-manager',
    name: '会话归档',
    subtitle: '@michengai/dsh-archive-manager',
    description: '归档、恢复、收藏和永久删除会话，并诊断损坏的会话日志。',
    icon: '🗄️',
    category: '会话管理',
    repo: 'https://github.com/MichengAI/dsh-archive-manager',
  },
  {
    id: 'context',
    order: 80,
    npm: 'dsh-context',
    name: '上下文洞察',
    subtitle: 'dsh-context',
    description: '跨会话的上下文仪表盘、上下文浏览器与 /context 命令：看清上下文由什么构成、怎么演变。',
    icon: '🧭',
    category: '上下文管理',
    repo: 'https://github.com/bowenliang123/dsh-context',
    official: true, // DeepSeek 官方推荐（手动安装项）
  },
  {
    id: 'browser-cdp',
    order: 85,
    npm: 'dsh-browser-cdp',
    name: 'Agent 浏览器',
    subtitle: 'dsh-browser-cdp',
    description: 'DSH 的可见 agent 浏览器：经 CDP 驱动内置 ego 兼容 Chromium，可挂接运行中的 Chrome/Edge/Brave，或走 egolite、Tabbit、Lightpanda、obscura、Moli 通道；34 个 bcdp_* 结构化工具，默认只有 bcdp_help 常驻；实时观察面板支持直接输入，非 CDP 通道按 3 秒轮询同步画面。',
    icon: '🌐',
    category: '工具连接',
    repo: 'https://github.com/drscrewdriver/dsh-browser-cdp',
  },
]

// 插件市场不在上面这份注册表里（它有自己的安装/卸载流程），仓库单独声明一处，卡片与跳转共用。
const PLUGIN_MARKET_REPO = 'https://github.com/dsh-market/dsh-market'

/**
 * 卡片标题要跳转的 GitHub 仓库（归一化后的 https 地址；没有就返回空串）。
 * 只在注册表与本文件的声明里找，不做任何猜测 —— 拿不到地址的卡片标题保持不可点的纯文本
 * （空串会被 normalizeRepo 归一为空串，标题渲染为不可点的纯文本）。
 */
function pluginRepoOf(id) {
  const pid = String(id || '')
  if (pid === 'dshmarket') return pluginRepo.normalizeRepo(PLUGIN_MARKET_REPO)
  const def = MANAGED_NPM_PLUGINS.find((d) => d.id === pid)
  return pluginRepo.normalizeRepo(def ? def.repo : '')
}

/**
 * 卡片上的归属标签（一枚或多枚，筛选就按 key 算）：
 *   preinstall —— DSHL 预装集合：注册表声明 autoInstall 的那批 + 插件市场。
 *   official   —— 官方推荐：开发者在注册表里声明 official 的第三方包（官方实验包 officialDsh 不参与）。
 * key 是筛选依据、label 只给人看：用户把某个预装插件的自动安装关掉后，label 换成中性的状态说明
 * （已关闭自动安装 / 不自动安装 / payload 不可用 / 已关闭），但它**仍然算预装集合成员** ——
 * 否则一次关闭就把它从「DSHL 预装」里筛没了，与「按注册表意图分组」这套口径对不上。
 */
function pluginTagsOf(opts) {
  const o = opts || {}
  const out = []
  if (o.preset) {
    out.push({
      key: 'preinstall',
      label: o.autoInstall ? 'DSHL 预装' : String(o.offLabel || '已关闭自动安装'),
      tone: o.autoInstall ? 'preinstall' : 'muted',
    })
  }
  if (o.official) out.push({ key: 'official', label: '官方推荐', tone: 'official' })
  return out
}

// npm 侧最新版本缓存：只影响卡片上「可更新」提示，不阻塞渲染；进插件页/点刷新时补一次。
const npmVersionCache = new Map() // npm 包名 -> { version, peerDependencies, engines?, at }
// 版本查询失败的去重账本：包名 -> 上一次记过的原因（同原因不重复刷日志；查成功即清除）
const npmVersionErrors = new Map()
const NPM_VERSION_TTL_MS = 5 * 60 * 1000
// 失败退避改用短窗口（60s）：既防 15 秒轮询把 429 越打越僵，又避免一次瞬时网络抖动把更新检测锁死 10 分钟。
// 手点「刷新」会连同这份记账一起清掉。
const NPM_VERSION_FAIL_TTL_MS = 60 * 1000
const npmVersionAttemptAt = new Map()

// 「一键安装所有预装插件」进度：主进程持状态、前台只读，窗口重开也能接上进度显示。
let pluginInstallAllRunning = false
// 这一批在做什么：'install'（一键安装 —— 装完把重启留给用户点「立即重启」）
// 或 'update'（一键更新 —— 全部更新完由流程自己重启一次，见 updateAllManagedPlugins）。
// 两个入口共用同一把锁和同一份进度，所以页面上两个按钮不会各跑各的、也不会同时改写同一份 profile。
let pluginBatchKind = ''
let pluginInstallAllTarget = 0
let pluginInstallAllDone = 0
let pluginInstallAllCurrent = ''
let pluginInstallAllError = ''
// 最近一次批量流程的「结果回执」：页面在 running true→false 后播一次 toast。
// 旧实现只把按钮文案恢复，用户不知道这批跑完没有、成功了几个（2026-10-20 反馈） 。
let pluginBatchResult = null

// ---------- 插件安装的环境级故障聚合 ----------
// 一次批量安装里 N 个插件同一原因失败时，逐张卡片各写一条「操作失败」会让人以为插件本身有问题。
// 这里把可归类的原因（pnpm 的 24h 观察期拒绝整份 lockfile / node_modules 被占用 / npm 源限流 /
// pnpm 未就绪）收敛成**一条**解释 + 一次「重试失败的插件」。只存内存：环境恢复后不该继续占版面。
let pluginEnvIssue = null // { kind, title, reason, entries, recoversAt, recoverable, names, retry, at }
let pluginEnvNote = '' // 安装靠「一次性放行」完成时的低噪提示（插件页概览行后缀）

/**
 * Profile 里**实际存在**、但不在 DSHL 注册表里的插件，补成同构的卡片。
 *
 * 为什么需要它：插件页的卡片来自 MANAGED_NPM_PLUGINS 这份**注册表**，而能导致启动失败的是
 * Profile 里真实存在的**任何**包 —— 手动 `dsh plugin add` 装的、在 DSH 自己的市场里装的、
 * 或者从某版起被 DSHL 从注册表移除的。这些包以前在界面上根本不存在：用户在启动失败页看到
 * "插件 X 加载失败"，却在整个控制台里找不到能关掉 X 的地方。
 *
 * 判定（哪些能停用/卸载）全在 plugin-inventory.js 这个纯函数里（可单测）；这里只负责取证：
 * 清单来源用 dsh-plugin-compat.readProfileTargets —— 读 dependencies + dsh.profile.bundles +
 * cordis.patch.yml 的 insert 行三者并集，与升级前兼容预判用的是同一份判据（不是为这个功能新造的）。
 * 读不到 profile 就返回空数组：宁可少一个分组，也不编一份可能不对的清单。
 *
 * ★ 必须缓存：buildPluginCatalog 会被 stateJson 调用，而 stateJson 每次 broadcastState 都跑。
 *   不缓存的话每次状态推送都要读两遍 profile 文件 + 解析 JSON。失效判据用 profile 两个文件的
 *   mtime（与升级预判 main.js 的 stamp() 同一套），比 TTL 准，而且只花两次 stat。
 */
let inventoryCardsCache = { key: '', cards: [] }
function pluginInventoryCards() {
  const stamp = (file) => { try { return fs.statSync(file).mtimeMs } catch { return 0 } }
  // ★ 缓存的失效判据必须**同时也看"未生效"证据到没到**：那两个证据是启动过程中才陆续解析出来的，
  //   而 profile 的 mtime 在服务跑起来之后不会再变。只看 mtime 的话，第一次算出来的卡片会被
  //   一直复用，"未生效"永远显示不出来（实测：withActivation=0 且再也不重算）。
  const issues = (server.activationIssues || []).length
  // 同依赖范围的原位升级只改 node_modules/.../package.json（manifest 的 mtime 可能不动）——
  // 把「装出来的版本」文件也纳入指纹，否则清单外卡片会一直停在旧版本号。
  const installedStamp = profileTargetNamesCached()
    .map((n) => stamp(path.join(DSH_PROFILE_DIR, 'node_modules', ...String(n).split('/'), 'package.json')))
    .join(',')
  const key = stamp(DSH_PROFILE_PACKAGE) + '|' + stamp(DSH_PROFILE_PATCH) + '|v' + installedStamp + '|act' + issues
  if (inventoryCardsCache.key === key) return inventoryCardsCache.cards
  let targets = []
  try {
    targets = pluginCompat.readProfileTargets(DSH_PROFILE_DIR) || []
  } catch (e) {
    log('plugins: profile inventory unavailable: ' + ((e && e.message) || String(e)))
    inventoryCardsCache = { key, cards: [] }
    return []
  }
  // 忽略清单只表示「DSHL 不主动管理它」（不注册成受管插件、不参与升级预判）。
  // 用户如果自己装了它，仍应出现在「Profile 中的其他插件」里，而不是从插件页消失。
  const known = new Set(MANAGED_NPM_PLUGINS.map((d) => d.npm).concat([market.PLUGIN_NAME]))
  let cards = []
  try {
    cards = pluginInventory.inventoryCards({
      targets,
      known,
      // 版本必须是「装的是哪个版本」，不是 profile 里的依赖范围：清单外卡片的依赖常写成 `^0.9.0`，
      // 直接把 spec 当版本渲染出来就是卡片标题上的 `v^0.9.0`（实测截图里那两张卡）。判据与注册表
      // 卡片同一份（installedPackageVersion 优先，回退从 spec 里抠 semver），抠不到就**不显示版本**。
      stateOf: (npm) => {
        const raw = market.getState(npm) || {}
        return Object.assign({}, raw, { version: raw.installedPackageVersion || cleanInstalledVersion(raw.version) })
      },
      isDisabled: (npm) => pluginSwitch.isDisabled(npm),
      canToggle: (npm) => pluginSwitch.canToggle(npm),
      isIgnored: (npm) => IGNORED_NPM_PLUGINS.has(String(npm || '')),
      busyOf: (id) => String(pluginActionBusy.get(id) || ''),
      busyLabel: pluginBusyLabel,
      // 「未生效」的证据：与注册表卡片同源（同一个 activationIssueOf），不另造一份判据。
      // 这里显式包含忽略清单：不受 DSHL 管理 ≠ 可以把它失败的事实藏起来。
      activationOf: (npm) => {
        const issue = activationIssueOf(npm, { includeIgnored: true })
        return issue ? pluginActivation.describeActivationIssue(issue) : ''
      },
    })
  } catch (e) {
    log('plugins: inventory projection failed: ' + ((e && e.message) || String(e)))
    cards = []
  }
  inventoryCardsCache = { key, cards }
  return cards
}

/** profile 变了就让清单缓存立刻失效（安装/卸载/启停后调用；也挂了 5s 兜底 TTL） */
function invalidatePluginInventory() {
  inventoryCardsCache = { key: '', cards: [] }
}

// ---------- 插件冲突「安全模式」：只改 profile 的 bundle 列表，可整体恢复 ----------
// 为什么需要：DSH 的 required 插件没激活时，服务仍然 ready，但界面是一张 Failed to load plugins 页。
// 根因通常是某个第三方 bundle 改了官方 UI 服务链。逐项禁用要在十几个插件里试，代价高；
// 安全模式一次性只保留官方 bundle（+ 桌面登录辅助），先让界面起来，再按需恢复。
// 所有写入前都备份 package.json / cordis.patch.yml，恢复动作就是把备份拷回去。
const SAFE_MODE_KEEP_PREFIX = '@deepseek-ai/'
const SAFE_MODE_KEEP_BUNDLES = new Set(['dshl-desktop-signin'])

function safeModeKeepsBundle(name) {
  const n = String(name || '')
  return n.startsWith(SAFE_MODE_KEEP_PREFIX) || SAFE_MODE_KEEP_BUNDLES.has(n)
}

function readProfileManifestSafe() {
  try {
    const m = JSON.parse(fs.readFileSync(DSH_PROFILE_PACKAGE, 'utf8'))
    return m && typeof m === 'object' ? m : null
  } catch { return null }
}

function profileBundlesOf(manifest) {
  const b = manifest && manifest.dsh && manifest.dsh.profile ? manifest.dsh.profile.bundles : null
  return Array.isArray(b) ? b.filter((n) => typeof n === 'string' && n) : []
}

/**
 * Profile 声明的第三方包（bundle 列表 ∪ dependencies）。
 *
 * 归因候选必须用并集：插件市场停用的插件会从 bundles 里摘掉、但依赖仍在 package.json 里，
 * 而冲突报错仍可能点名它（它就是没被真正卸载）。只看 bundles 会让这类元凶变成
 * 「未能从报错中唯一确定具体插件」——2026-11-23 现场日志里的用量与计费就是这个形态。
 * 安全模式的停用范围仍以 bundles 为准（只有 bundles 能通过改 package.json 停掉）。
 */
function profileDeclaredNpms(manifest) {
  const bundles = profileBundlesOf(manifest)
  let deps = []
  try { deps = Object.keys((manifest && manifest.dependencies) || {}) } catch { deps = [] }
  return Array.from(new Set([...bundles, ...deps].filter((n) => typeof n === 'string' && n)))
}

/**
 * Profile 里所有真实存在的包名（dependencies ∪ bundles ∪ cordis.patch.yml 的 insert 行）。
 * 判据直接复用 dsh-plugin-compat.readProfileTargets —— 与插件页清单、升级预判同一份事实来源。
 * 按两个文件的 mtime 缓存：pluginUiState 每次状态推送都会被调用，不能每次都重读 YAML。
 */
let profileTargetsCache = { key: '', names: [] }
function profileTargetNamesCached() {
  const stamp = (f) => { try { return fs.statSync(f).mtimeMs } catch { return 0 } }
  const key = stamp(DSH_PROFILE_PACKAGE) + '|' + stamp(DSH_PROFILE_PATCH)
  if (profileTargetsCache.key === key) return profileTargetsCache.names
  let names = []
  try {
    const targets = pluginCompat.readProfileTargets(DSH_PROFILE_DIR) || []
    names = targets.map((t) => String((t && t.name) || '')).filter(Boolean)
  } catch { names = [] }
  profileTargetsCache = { key, names }
  return names
}

function writeProfileManifestAtomic(manifest) {
  const tmp = `${DSH_PROFILE_PACKAGE}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n')
  fs.renameSync(tmp, DSH_PROFILE_PACKAGE)
}

/**
 * 静态快捷键冲突候选：失败页与日志都没有点名插件时的最后一条归因路径。
 *
 * 只读插件自己的 client bundle，提取 `defaults:{…}` 默认绑定并两两比对；命中即说明
 * 这两条命令在 DSH 的快捷键服务里必然互撞（DSH 的判据就是逐 runtime:platform 比较绑定）。
 * 不执行任何插件代码，解析不到就返回空（宁可少报，不误报）。
 * 按 profile 的 mtime + DSH 安装树缓存 5 分钟：pluginUiState 会被频繁调用，不能每次扫盘。
 */
const SHORTCUT_SCAN_TTL_MS = 5 * 60 * 1000
let shortcutScanCache = { key: '', at: 0, conflicts: [] }

function pluginClientEntry(pkgDir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'))
    const ex = pkg && pkg.exports && pkg.exports['./client']
    let rel = ''
    if (typeof ex === 'string') rel = ex
    else if (ex && typeof ex === 'object') rel = ex.default || ex.import || ex.require || ''
    if (!rel) rel = './lib/client.js'
    return path.join(pkgDir, String(rel).replace(/^\.\//u, ''))
  } catch { return '' }
}

function readClientCommands(file) {
  try {
    const st = fs.statSync(file)
    if (!st.isFile() || st.size > 8 * 1024 * 1024) return []
    return shortcutConflicts.extractShortcutCommands(fs.readFileSync(file, 'utf8'))
  } catch { return [] }
}

function staticShortcutConflicts(candidateNpms) {
  const wanted = new Set(Array.isArray(candidateNpms) ? candidateNpms : [])
  if (!wanted.size) return []
  let key = ''
  try { key = String(fs.statSync(DSH_PROFILE_PACKAGE).mtimeMs) } catch { key = '0' }
  const dirs = dshInstallModulesDirs()
  key += '|' + dirs.join(';')
  const now = Date.now()
  if (shortcutScanCache.key === key && now - shortcutScanCache.at < SHORTCUT_SCAN_TTL_MS) {
    return shortcutScanCache.conflicts.filter((c) => wanted.has(c.npm))
  }
  const entries = []
  const seenOfficial = new Set()
  for (const mod of dirs) {
    let names = []
    try { names = fs.readdirSync(path.join(mod, '@deepseek-ai')).filter((n) => n.startsWith('dsh-client-')) } catch { continue }
    for (const name of names) {
      if (seenOfficial.has(name)) continue
      seenOfficial.add(name)
      const npm = '@deepseek-ai/' + name
      const commands = readClientCommands(pluginClientEntry(path.join(mod, '@deepseek-ai', name)))
      if (commands.length) entries.push({ npm, official: true, commands })
    }
  }
  for (const npm of wanted) {
    const commands = readClientCommands(pluginClientEntry(path.join(DSH_PROFILE_DIR, 'node_modules', npm)))
    if (commands.length) entries.push({ npm, official: false, commands })
  }
  let conflicts = []
  try { conflicts = shortcutConflicts.findDefaultConflicts(entries) } catch { conflicts = [] }
  shortcutScanCache = { key, at: now, conflicts }
  return conflicts.filter((c) => wanted.has(c.npm))
}

/**
 * 把静态冲突转成与运行时 suspects 同构的条目，界面/批量停用走同一条路。
 */
function staticShortcutSuspects(candidates, candidateNpms) {
  const conflicts = staticShortcutConflicts(candidateNpms)
  if (!conflicts.length) return []
  const byNpm = new Map()
  for (const c of conflicts) {
    if (!byNpm.has(c.npm)) byNpm.set(c.npm, [])
    byNpm.get(c.npm).push(c)
  }
  const out = []
  for (const [npm, list] of byNpm) {
    const info = (candidates || []).find((x) => x && x.npm === npm) || {}
    const first = list[0]
    const reason = `声明了与 ${first.otherId}（${first.otherNpm}）相同的默认快捷键 ${first.combo}`
    out.push({
      npm,
      name: pluginNameForNpm(npm),
      reasons: [reason],
      canToggle: info.canToggle === true,
      inBundles: info.inBundles === true,
      disabled: info.disabled === true,
      actionable: info.disabled !== true && (info.canToggle === true || info.inBundles === true),
      static: true,
    })
  }
  return out
}

/**
 * 本轮启动的插件问题（忽略不再归 DSHL 管理的包）+ 安全模式事实。只读，供控制台渲染。
 * 只要 activationIssues 非空就判"界面未就绪"：DSH 对这些行只写 stderr、HTTP 仍 ready，
 * 不把它升级成状态，用户就会看到一张失败页而启动器显示绿色运行中。
 */
function pluginUiState() {
  const issues = (server.activationIssues || [])
    .filter((it) => !IGNORED_NPM_PLUGINS.has(String((it && it.packageName) || '')))
  const manifest = readProfileManifestSafe()
  const bundles = profileBundlesOf(manifest)
  const thirdParty = bundles.filter((n) => !safeModeKeepsBundle(n))
  // 归因/排查范围用「Profile 声明」而不是只看 bundles：市场停用的插件仍留在 dependencies 里，
  // 冲突报错点名它时必须能说出名字（见 profileDeclaredNpms 的说明）。
  const declaredThirdParty = Array.from(new Set([
    ...profileDeclaredNpms(manifest),
    ...profileTargetNamesCached(),
  ])).filter((n) => !safeModeKeepsBundle(n))
  const isDisabled = (npm) => { try { return pluginSwitch.isDisabled(npm) === true } catch { return false } }
  const canToggle = (npm) => { try { return pluginSwitch.canToggle(npm) === true } catch { return false } }
  const thirdPartyEnabled = declaredThirdParty.filter((n) => !isDisabled(n))
  const q = Config.pluginQuarantine
  const removedFromBundles = new Set((q && Array.isArray(q.removedFromBundles)) ? q.removedFromBundles : [])
  const quarantined = new Set([
    ...(q && Array.isArray(q.disabled) ? q.disabled : []),
    ...removedFromBundles,
  ])
  const disabledOf = (npm) => {
    if (removedFromBundles.has(npm)) return !bundles.includes(npm)
    return isDisabled(npm)
  }
  // 候选不排除“已经被隔离/手动停用”的包：冲突报错仍然点名它时，卡片必须能说出
  // “疑似是它，但已经停用了”，而不是因为停用就从清单里消失、变成“未能确定”。
  const candidateNames = Array.from(new Set([...thirdParty, ...declaredThirdParty, ...quarantined]))
    .filter((npm) => !IGNORED_NPM_PLUGINS.has(npm))
  const candidates = candidateNames.map((npm) => ({
    npm,
    name: pluginNameForNpm(npm),
    disabled: disabledOf(npm),
    inBundles: bundles.includes(npm),
    canToggle: canToggle(npm),
  }))
  const suspects = pluginActivation.attributeCulprits(issues, candidates)
    .map((s) => {
      const info = candidates.find((c) => c.npm === s.npm) || {}
      const disabled = info.disabled === true
      return {
        npm: s.npm,
        name: s.name,
        reasons: s.reasons,
        canToggle: info.canToggle === true,
        inBundles: info.inBundles === true,
        disabled,
        actionable: !disabled && (info.canToggle === true || info.inBundles === true),
        static: false,
      }
    })
  // 没有运行时证据时，退一步看插件自己声明的默认快捷键是否互撞。
  // 这不是猜：DSH 的失败判据就是逐平台比较默认绑定，绑定相同必然冲突。
  const critical = issues.filter((it) => pluginActivation.isUiCriticalIssue(it))
  let suspicionSource = 'runtime'
  if (critical.length > 0 && suspects.length === 0) {
    const fromDefaults = staticShortcutSuspects(candidates, candidateNames)
    if (fromDefaults.length) {
      suspects.push(...fromDefaults)
      suspicionSource = 'shortcut-defaults'
    }
  }
  const requiredCount = issues.filter((it) => it.required === true).length
  return {
    degraded: critical.length > 0 && server.uiPageHealthy !== true,
    count: issues.length,
    criticalCount: critical.length,
    requiredCount,
    issues: issues.slice(0, 8).map((it) => ({
      packageName: it.packageName || '',
      entryId: it.entryId || '',
      detail: it.detail || '',
      services: Array.isArray(it.services) ? it.services : [],
      required: it.required === true,
      critical: pluginActivation.isUiCriticalIssue(it),
    })),
    thirdParty,
    // “Profile 声明了但当前处于停用状态”的不算启用：界面的排查范围只能列真正在跑的插件
    thirdPartyEnabled,
    canSafeMode: thirdParty.length > 0,
    suspects,
    suspicionSource,
    canBatchDisable: suspects.some((s) => s.actionable),
    safeMode: Config.pluginSafeModeBackup || null,
    quarantine: q ? {
      at: q.at || '',
      manifest: q.manifest || '',
      disabled: (q.disabled || []).map((npm) => ({
        npm,
        name: pluginNameForNpm(npm),
        // 从 bundle 列表移除的插件在补丁层里可能没有停用行，判据要按移除事实来
        disabled: removedFromBundles.has(npm) ? !bundles.includes(npm) : isDisabled(npm),
      })),
    } : null,
  }
}

/** 安全模式 / 插件隔离共用的 Profile 快照工具：先备份、失败即停，恢复时也按快照整体拷回。 */
function profileSnapshotPaths(kind) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return {
    manifest: `${DSH_PROFILE_PACKAGE}.bak-dshl-${kind}-${stamp}`,
    patch: `${DSH_PROFILE_PATCH}.bak-dshl-${kind}-${stamp}`,
  }
}

/** 备份当前 package.json（以及存在时的补丁层）。任何复制失败都抛错，由调用方 fail-closed。 */
function snapshotProfileFiles(paths) {
  fs.copyFileSync(DSH_PROFILE_PACKAGE, paths.manifest)
  const patchExisted = fs.existsSync(DSH_PROFILE_PATCH)
  if (patchExisted) fs.copyFileSync(DSH_PROFILE_PATCH, paths.patch)
  return { patchExisted }
}

/**
 * 把快照拷回 Profile。
 * patchExisted=false 表示原状态没有补丁层：恢复时要把当前补丁文件删掉，
 * 否则隔离/安全模式期间新建的停用行会留下来，插件仍然起不来。
 */
function copyFileAtomicSync(src, dest) {
  const text = fs.readFileSync(src)
  const tmp = `${dest}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  try {
    fs.writeFileSync(tmp, text)
    fs.renameSync(tmp, dest)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* noop */ }
    throw err
  }
}

function restoreProfileFiles(snap) {
  if (snap.patchExisted === true) {
    if (!snap.patch || !fs.existsSync(snap.patch)) throw new Error('补丁层备份已不存在：' + (snap.patch || '(空路径)'))
    copyFileAtomicSync(snap.patch, DSH_PROFILE_PATCH)
  } else if (snap.patchExisted === false) {
    if (fs.existsSync(DSH_PROFILE_PATCH)) fs.unlinkSync(DSH_PROFILE_PATCH)
  } else if (snap.patch && fs.existsSync(snap.patch)) {
    // 旧记录没有 patchExisted：有备份就恢复，没有就保持现状
    copyFileAtomicSync(snap.patch, DSH_PROFILE_PATCH)
  }
  copyFileAtomicSync(snap.manifest, DSH_PROFILE_PACKAGE)
}

function dropProfileSnapshot(snap) {
  if (!snap) return
  try { if (snap.manifest) fs.unlinkSync(snap.manifest) } catch { /* noop */ }
  try { if (snap.patch) fs.unlinkSync(snap.patch) } catch { /* noop */ }
}

/** 清掉一批包的 durable「停用」选择；返回未能清除的说明（空数组=全部成功）。 */
function clearPersistedDisabledFor(names) {
  const warnings = []
  for (const npm of (Array.isArray(names) ? names : [])) {
    try {
      const r = pluginSwitch.clearPersistedDisabled(npm)
      if (r && r.ok === false) warnings.push(npm + '（' + (r.error || '状态未清除') + '）')
    } catch (error) {
      warnings.push(npm + '（' + ((error && error.message) || String(error)) + '）')
    }
  }
  return warnings
}

/** 安全模式：保留官方 bundle + 桌面登录辅助，其余第三方 bundle 临时停用；先备份再写。 */
async function enablePluginSafeMode() {
  const warnings = []
  // 重复进入安全模式会拿“已安全模式”的 Profile 再拍一次快照，覆盖最初备份。
  // 已有可恢复记录时拒绝；备份缺失的死记录清掉并留下说明。
  const safeBak = Config.pluginSafeModeBackup
  if (safeBak) {
    const restorable = !!(safeBak.manifest && fs.existsSync(safeBak.manifest)
      && !(safeBak.patchExisted === true && (!safeBak.patch || !fs.existsSync(safeBak.patch))))
    if (restorable) {
      return { ok: false, error: '当前已处于安全模式，请先恢复安全模式前的 Profile' }
    }
    warnings.push('已清除失效的安全模式记录（备份缺失）')
    log('插件安全模式：清除失效的安全模式记录（备份缺失）')
    Config.pluginSafeModeBackup = null
    if (!saveConfig()) {
      Config.pluginSafeModeBackup = safeBak
      return { ok: false, error: '清理失效的安全模式记录失败，未进入安全模式' }
    }
  }
  // 安全模式与按插件隔离各有一份 Profile 快照；同时存在会让两个“恢复”互相覆盖。
  // 有**可恢复的**隔离记录时先要求用户恢复它，回到同一条时间线再进安全模式；
  // 备份已缺失的记录是死元数据，清掉它，避免用户被一个点不动的入口卡住。
  const quarantine = Config.pluginQuarantine
  if (quarantine) {
    const restorable = !!(quarantine.manifest && fs.existsSync(quarantine.manifest)
      && !(quarantine.patchExisted === true && (!quarantine.patch || !fs.existsSync(quarantine.patch))))
    if (restorable) {
      return { ok: false, error: '当前有按插件隔离的记录，请先在恢复页「恢复禁用前的 Profile」，再使用安全模式' }
    }
    warnings.push('已清除失效的插件隔离记录（备份缺失）')
    log('插件安全模式：清除失效的插件隔离记录（备份缺失）')
    Config.pluginQuarantine = null
    if (!saveConfig()) {
      Config.pluginQuarantine = quarantine
      return { ok: false, error: '清理失效的插件隔离记录失败，未进入安全模式' }
    }
  }
  const manifest = readProfileManifestSafe()
  if (!manifest) return { ok: false, error: '读不到当前 Profile 的 package.json' }
  const bundles = profileBundlesOf(manifest)
  const thirdParty = bundles.filter((n) => !safeModeKeepsBundle(n))
  if (!thirdParty.length) return { ok: false, error: '当前 Profile 没有可停用的第三方插件' }
  const backup = profileSnapshotPaths('safe')
  let patchExisted = false
  try {
    patchExisted = snapshotProfileFiles(backup).patchExisted
  } catch (error) {
    dropProfileSnapshot(backup)
    return { ok: false, error: '备份当前 Profile 失败：' + ((error && error.message) || String(error)) }
  }
  const record = {
    at: new Date().toISOString(),
    manifest: backup.manifest,
    patch: backup.patch,
    patchExisted,
    removed: thirdParty,
  }
  // 先持久化恢复凭证，再改 Profile：进程在改到一半退出也能从备份恢复。
  Config.pluginSafeModeBackup = record
  if (!saveConfig()) {
    Config.pluginSafeModeBackup = null
    dropProfileSnapshot(backup)
    return { ok: false, error: '保存安全模式恢复记录失败，未修改 Profile' }
  }
  try {
    const next = JSON.parse(JSON.stringify(manifest))
    next.dsh.profile.bundles = bundles.filter((n) => safeModeKeepsBundle(n))
    writeProfileManifestAtomic(next)
  } catch (error) {
    let rollbackError = ''
    try { restoreProfileFiles({ manifest: backup.manifest, patch: backup.patch, patchExisted }) }
    catch (e) { rollbackError = (e && e.message) || String(e) }
    Config.pluginSafeModeBackup = null
    const cleared = saveConfig()
    if (rollbackError || !cleared) {
      Config.pluginSafeModeBackup = record
      if (!cleared) saveConfig()
      return {
        ok: false,
        error: '写入安全模式 Profile 失败：' + ((error && error.message) || String(error))
          + (rollbackError ? '；回滚失败：' + rollbackError : '')
          + (!cleared ? '；恢复记录未能清除' : '')
          + '；原备份：' + backup.manifest,
        backup: backup.manifest,
      }
    }
    dropProfileSnapshot(backup)
    return { ok: false, error: '写入安全模式 Profile 失败，已恢复：' + ((error && error.message) || String(error)) }
  }
  invalidatePluginInventory()
  log(`插件安全模式：已临时停用 ${thirdParty.length} 个第三方 bundle（${thirdParty.join('、')}）；备份 ${backup.manifest}`)
  const ownedStart = typeof profileOpStartDepth === 'number'
  if (ownedStart) profileOpStartDepth++
  let r
  try { r = await restartDshForConsole() } finally { if (ownedStart) profileOpStartDepth-- }
  if (r && r.ok === false) {
    return { ok: false, error: 'Profile 已切换，但服务重启失败（' + (r.reason || 'unknown') + '）', backup: backup.manifest, removed: thirdParty, warnings }
  }
  return { ok: true, backup: backup.manifest, removed: thirdParty, warnings }
}

/** 恢复安全模式前的 Profile（只认本次记录、且备份仍存在）。 */
async function restorePluginSafeMode() {
  const bak = Config.pluginSafeModeBackup
  if (!bak || !bak.manifest) return { ok: false, error: '没有可恢复的安全模式备份' }
  if (!fs.existsSync(bak.manifest)) return { ok: false, error: '安全模式备份已不存在：' + bak.manifest }
  if (bak.patchExisted === true && (!bak.patch || !fs.existsSync(bak.patch))) {
    return { ok: false, error: '安全模式补丁层备份已不存在：' + (bak.patch || '(空路径)') }
  }
  let rollback = null
  try { rollback = takeProfileRollback('safe-restore') } catch (error) {
    return { ok: false, error: '备份当前 Profile 失败，恢复未执行：' + ((error && error.message) || String(error)) }
  }
  try {
    restoreProfileFiles({ manifest: bak.manifest, patch: bak.patch, patchExisted: bak.patchExisted })
  } catch (error) {
    let rollbackError = ''
    try { restoreProfileFiles(rollback) } catch (e) { rollbackError = (e && e.message) || String(e) }
    if (rollbackError) {
      return {
        ok: false,
        error: '恢复 Profile 失败：' + ((error && error.message) || String(error))
          + '；回滚失败：' + rollbackError
          + '；原备份：' + bak.manifest + '；回滚快照：' + rollback.manifest,
      }
    }
    dropProfileSnapshot(rollback)
    return { ok: false, error: '恢复 Profile 失败：' + ((error && error.message) || String(error)) }
  }
  Config.pluginSafeModeBackup = null
  const saved = saveConfig()
  dropProfileSnapshot(rollback)
  invalidatePluginInventory()
  log('插件安全模式：已恢复安全模式前的 Profile' + (saved ? '' : '（恢复记录未能保存）'))
  const ownedStart = typeof profileOpStartDepth === 'number'
  if (ownedStart) profileOpStartDepth++
  let r
  try { r = await restartDshForConsole() } finally { if (ownedStart) profileOpStartDepth-- }
  if (!saved) {
    Config.pluginSafeModeBackup = bak
    return { ok: false, error: 'Profile 已恢复，但恢复记录未能保存；重启后可能仍显示恢复入口' }
  }
  if (r && r.ok === false) return { ok: false, error: 'Profile 已恢复，但服务重启失败（' + (r.reason || 'unknown') + '）' }
  return { ok: true }
}

/** 为一次写操作拍当前的临时回滚快照（不持久化，操作结束就删）。 */
function takeProfileRollback(kind) {
  const paths = profileSnapshotPaths('rollback-' + kind)
  try {
    const { patchExisted } = snapshotProfileFiles(paths)
    return { manifest: paths.manifest, patch: paths.patch, patchExisted }
  } catch (error) {
    dropProfileSnapshot(paths)
    throw error
  }
}

// ---------- 按插件隔离：只停用报错归因出的冲突元凶 ----------
// 安全模式会一次停掉全部第三方插件，用户还得逐个试；冲突行本身已经点名了快捷键前缀
// （如 `usage-billing.open-dashboard`），能唯一对上某个包时，就应该只停它。
// 一次备份、一次重启，并在状态里保留「本次到底停了哪几个」的清单，恢复时按快照整体拷回。
async function disableSuspectPlugins(npmList) {
  const staleWarnings = []
  const safeBak = Config.pluginSafeModeBackup
  if (safeBak) {
    const restorable = !!(safeBak.manifest && fs.existsSync(safeBak.manifest)
      && !(safeBak.patchExisted === true && (!safeBak.patch || !fs.existsSync(safeBak.patch))))
    if (restorable) {
      return { ok: false, error: '当前处于安全模式，请先恢复安全模式前的 Profile，再按插件禁用' }
    }
    staleWarnings.push('已清除失效的安全模式记录（备份缺失）')
    log('插件隔离：清除失效的安全模式记录（备份缺失）')
    Config.pluginSafeModeBackup = null
    if (!saveConfig()) {
      Config.pluginSafeModeBackup = safeBak
      return { ok: false, error: '清理失效的安全模式记录失败，未做任何修改' }
    }
  }
  const manifest = readProfileManifestSafe()
  if (!manifest) return { ok: false, error: '读不到当前 Profile 的 package.json' }
  const bundles = profileBundlesOf(manifest)
  const thirdParty = bundles.filter((n) => !safeModeKeepsBundle(n))
  const requested = Array.from(new Set((Array.isArray(npmList) ? npmList : [])
    .filter((n) => typeof n === 'string' && n)))
  // fail-closed：只允许停用当前 Profile 里声明为 bundle 的第三方插件，
  // 官方插件、已移除的包、任意字符串都不能借这个入口被写进补丁层。
  const allowed = requested.filter((n) => thirdParty.includes(n))
  if (!allowed.length) {
    return { ok: false, error: '没有可停用的冲突插件（只允许停用当前 Profile 里的第三方 bundle）' }
  }
  const already = []
  const targets = []
  for (const npm of allowed) {
    let off = false
    let toggle = false
    try { off = pluginSwitch.isDisabled(npm) === true } catch { off = false }
    try { toggle = pluginSwitch.canToggle(npm) === true } catch { toggle = false }
    if (off) already.push(npm)
    else targets.push({ npm, toggle })
  }
  if (!targets.length) return { ok: false, error: '这些插件已经处于停用状态' }
  // 已有隔离记录时复用**最初**的 Profile 快照：多次扩大禁用范围后，一次恢复仍能回到
  // 第一次隔离之前，而不是只退回上一轮。记录里的 disabled 取并集，卡片才能列全。
  const prior = Config.pluginQuarantine
  const reuse = !!(prior && prior.manifest && fs.existsSync(prior.manifest))
    && !(prior.patchExisted === true && (!prior.patch || !fs.existsSync(prior.patch)))
  let manifestBak = reuse ? prior.manifest : ''
  let patchBak = reuse ? String(prior.patch || '') : ''
  let patchExisted = reuse ? prior.patchExisted : undefined
  if (!reuse) {
    const backup = profileSnapshotPaths('quarantine')
    manifestBak = backup.manifest
    patchBak = backup.patch
    try {
      patchExisted = snapshotProfileFiles(backup).patchExisted
    } catch (error) {
      dropProfileSnapshot({ manifest: manifestBak, patch: patchBak })
      return { ok: false, error: '备份当前 Profile 失败：' + ((error && error.message) || String(error)) }
    }
  }
  let rollback = null
  try { rollback = takeProfileRollback('quarantine') } catch (error) {
    if (!reuse) dropProfileSnapshot({ manifest: manifestBak, patch: patchBak })
    return { ok: false, error: '备份当前 Profile 失败，未做任何修改：' + ((error && error.message) || String(error)) }
  }
  // 预写恢复凭证：在动 Profile 之前就把「备份在哪、禁用清单是什么」落盘。
  // 即使进程在 setEnabled / 写清单途中退出，恢复页仍有完整入口。
  const preliminaryDisabled = Array.from(new Set([
    ...((reuse && Array.isArray(prior.disabled)) ? prior.disabled : []),
    ...targets.map((t) => t.npm),
  ]))
  const preliminaryRemoved = Array.from(new Set([
    ...((reuse && Array.isArray(prior.removedFromBundles)) ? prior.removedFromBundles : []),
    ...targets.filter((t) => !t.toggle).map((t) => t.npm),
  ]))
  const recordAt = (reuse && prior.at) ? prior.at : new Date().toISOString()
  Config.pluginQuarantine = {
    at: recordAt,
    manifest: manifestBak,
    patch: patchBak,
    patchExisted,
    disabled: preliminaryDisabled,
    removedFromBundles: preliminaryRemoved,
  }
  if (!saveConfig()) {
    Config.pluginQuarantine = prior || null
    if (!reuse) dropProfileSnapshot({ manifest: manifestBak, patch: patchBak })
    dropProfileSnapshot(rollback)
    return { ok: false, error: '保存恢复记录失败，未修改 Profile' }
  }
  const rollbackNow = () => {
    let fileError = ''
    try { restoreProfileFiles(rollback) } catch (error) { fileError = (error && error.message) || String(error) }
    const warnings = clearPersistedDisabledFor(targets.map((t) => t.npm))
    return { fileError, warnings }
  }
  const abort = (error, failed) => {
    const { fileError, warnings } = rollbackNow()
    Config.pluginQuarantine = prior || null
    const restoredConfig = saveConfig()
    // 回滚失败 / durable 没清干净 / 记录没回滚成功时，保留原备份作为人工恢复路径
    const keepOriginal = !reuse && (fileError || warnings.length > 0 || !restoredConfig)
    if (!fileError) dropProfileSnapshot(rollback)
    if (!reuse && !keepOriginal) dropProfileSnapshot({ manifest: manifestBak, patch: patchBak })
    let suffix = ''
    if (fileError) suffix += '；回滚失败：' + fileError + '（原备份：' + manifestBak + '）'
    if (warnings.length) suffix += '；停用状态未清除：' + warnings.join('、')
    if (!restoredConfig) suffix += '；恢复记录未能回滚'
    return {
      ok: false,
      error: error + suffix,
      failed: failed || [],
      backup: (fileError || keepOriginal) ? manifestBak : undefined,
      warnings: staleWarnings,
    }
  }
  const disabled = []
  const failed = []
  const removedFromBundles = []
  for (const target of targets) {
    const npm = target.npm
    // 没有可切换的加载项：从 bundle 列表移除（与安全模式同一手段）。
    // 只有这种“能力不足”才走 fallback；有加载项却写失败属于硬错误，整批回滚。
    if (!target.toggle) {
      disabled.push(npm)
      removedFromBundles.push(npm)
      continue
    }
    let result = null
    try { result = pluginSwitch.setEnabled(npm, false) } catch (error) {
      result = { ok: false, error: (error && error.message) || String(error) }
    }
    if (result && result.ok) { disabled.push(npm); continue }
    failed.push({ npm, error: (result && result.error) || '无法停用' })
  }
  if (failed.length) {
    return abort('未能停用全部冲突插件，已回滚：' + failed.map((f) => `${f.npm}（${f.error}）`).join('；'), failed)
  }
  if (removedFromBundles.length) {
    try {
      const next = JSON.parse(JSON.stringify(manifest))
      next.dsh.profile.bundles = bundles.filter((n) => !removedFromBundles.includes(n))
      writeProfileManifestAtomic(next)
    } catch (error) {
      return abort('写入 Profile 失败，已回滚：' + ((error && error.message) || String(error)),
        removedFromBundles.map((npm) => ({ npm, error: '写入 Profile 失败，未能从 bundle 列表移除' })))
    }
  }
  // 预写记录已经是最终清单：本次所有 target 要么成功停用、要么在上面的分支整批回滚。
  dropProfileSnapshot(rollback)
  invalidatePluginInventory()
  log(`插件隔离：本次停用冲突插件 ${disabled.length} 个（${disabled.join('、')}）；累计 ${preliminaryDisabled.length} 个；备份 ${manifestBak}`)
  const ownedStart = typeof profileOpStartDepth === 'number'
  if (ownedStart) profileOpStartDepth++
  let r
  try { r = await restartDshForConsole() } finally { if (ownedStart) profileOpStartDepth-- }
  const payload = {
    ok: true,
    backup: manifestBak,
    disabled: disabled.map((npm) => ({ npm, name: pluginNameForNpm(npm) })),
    failed,
    already,
    warnings: staleWarnings,
  }
  if (r && r.ok === false) {
    return Object.assign(payload, {
      ok: false,
      error: '冲突插件已停用，但服务重启失败（' + (r.reason || 'unknown') + '）',
    })
  }
  return payload
}

/** 恢复按插件隔离前的 Profile（整体拷回快照，并清掉 durable 的停用选择）。 */
async function restorePluginQuarantine() {
  const q = Config.pluginQuarantine
  if (!q || !q.manifest) return { ok: false, error: '没有可恢复的插件隔离备份' }
  if (!fs.existsSync(q.manifest)) return { ok: false, error: '插件隔离备份已不存在：' + q.manifest }
  if (q.patchExisted === true && (!q.patch || !fs.existsSync(q.patch))) {
    return { ok: false, error: '插件隔离补丁层备份已不存在：' + (q.patch || '(空路径)') }
  }
  // 备份 .dsh-market/state.json 以便后续恢复失败时一起回滚，避免 reconcile 自动复活冲突插件
  const marketStateFile = (typeof path !== 'undefined' && typeof DSH_PROFILE_DIR === 'string')
    ? path.join(DSH_PROFILE_DIR, '.dsh-market', 'state.json')
    : ''
  let marketStateBackup = null
  try { if (marketStateFile && fs.existsSync(marketStateFile)) marketStateBackup = fs.readFileSync(marketStateFile, 'utf8') } catch { marketStateBackup = null }
  const restoreMarketState = () => {
    if (marketStateBackup === null || !marketStateFile) return
    try { fs.writeFileSync(marketStateFile, marketStateBackup, 'utf8') } catch { /* noop */ }
  }
  // setEnabled(false) 会把「停用」写进 dshmarket 的 durable 状态；只拷回补丁层不够。
  // 先清 durable，任何一项失败都不动 Profile，并保留恢复记录供重试。
  const warnings = clearPersistedDisabledFor(q.disabled)
  if (warnings.length) {
    return { ok: false, error: '恢复未执行：以下插件的停用状态未能清除：' + warnings.join('、'), warnings }
  }
  let rollback = null
  try { rollback = takeProfileRollback('quarantine-restore') } catch (error) {
    restoreMarketState()
    return { ok: false, error: '备份当前 Profile 失败，恢复未执行：' + ((error && error.message) || String(error)) }
  }
  try {
    restoreProfileFiles({ manifest: q.manifest, patch: q.patch, patchExisted: q.patchExisted })
  } catch (error) {
    let rollbackError = ''
    try { restoreProfileFiles(rollback) } catch (e) { rollbackError = (e && e.message) || String(e) }
    restoreMarketState()
    if (rollbackError) {
      return {
        ok: false,
        error: '恢复 Profile 失败：' + ((error && error.message) || String(error))
          + '；回滚失败：' + rollbackError
          + '；原备份：' + q.manifest + '；回滚快照：' + rollback.manifest,
      }
    }
    dropProfileSnapshot(rollback)
    return { ok: false, error: '恢复 Profile 失败：' + ((error && error.message) || String(error)) }
  }
  Config.pluginQuarantine = null
  const saved = saveConfig()
  dropProfileSnapshot(rollback)
  invalidatePluginInventory()
  log('插件隔离：已恢复停用前的 Profile' + (saved ? '' : '（恢复记录未能保存）'))
  const ownedStart = typeof profileOpStartDepth === 'number'
  if (ownedStart) profileOpStartDepth++
  let r
  try { r = await restartDshForConsole() } finally { if (ownedStart) profileOpStartDepth-- }
  if (!saved) {
    Config.pluginQuarantine = q
    return { ok: false, error: 'Profile 已恢复，但恢复记录未能保存；重启后可能仍显示恢复入口' }
  }
  if (r && r.ok === false) {
    return { ok: false, error: 'Profile 已恢复，但服务重启失败（' + (r.reason || 'unknown') + '）' }
  }
  return { ok: true }
}


/** 插件卡片 / 提示条用的人类可读名字。 */
function pluginDisplayName(id) {
  if (id === 'dshmarket') return '插件市场'
  if (String(id || '').startsWith(pluginInventory.INVENTORY_ID_PREFIX)) {
    return pluginInventory.shortName(String(id).slice(pluginInventory.INVENTORY_ID_PREFIX.length))
  }
  const def = MANAGED_NPM_PLUGINS.find((d) => d.id === id)
  return def ? def.name : String(id || '')
}

/** 包名 → 冲突恢复卡上的短名字（注册表里有中文名就用它；否则去掉 dsh/ui 装饰词）。 */
function pluginNameForNpm(npm) {
  const name = String(npm || '')
  const def = MANAGED_NPM_PLUGINS.find((d) => d.npm === name)
  if (def) return def.name
  const short = pluginInventory.shortName(name)
  const friendly = short.replace(/^dsh-(?:ui-)?/u, '').replace(/^dsh/u, '')
  return friendly || short || name
}

/** 记一次插件动作失败：能归类就并入聚合（同 kind 累加失败项，换 kind 重新开始）。 */
function notePluginEnvFailure(id, action, info) {
  if (!info || !info.kind) return false
  const label = pluginDisplayName(id)
  const same = !!pluginEnvIssue && pluginEnvIssue.kind === info.kind
  const names = same ? pluginEnvIssue.names.slice() : []
  const retry = same ? pluginEnvIssue.retry.slice() : []
  const grants = same ? (pluginEnvIssue.grants || []).slice() : []
  // 待批准的构建脚本也要累加：同一批里几个插件会报同一份 Ignored build scripts，
  // 直接让后一次覆盖前一次，会让「允许构建」按钮在列表被截断时凭空消失。
  const builds = same ? (pluginEnvIssue.builds || []).slice() : []
  if (label && !names.includes(label)) names.push(label)
  for (const spec of (Array.isArray(info.builds) ? info.builds : [])) {
    if (!builds.includes(spec)) builds.push(spec)
  }
  // 不可重试的原因（如 pnpm 未就绪）不给「重试」按钮：按钮必须对应真实可用的动作。
  // 构建脚本审批虽然不能“盲目重试”，但允许后要能重试这一批，所以保留 retry 记录；
  // 界面按 kind==='build-approval' 隐藏普通重试按钮、只显示「允许构建并重试」。
  if ((info.recoverable !== false || info.kind === 'build-approval') && id && !retry.some((x) => x.id === id)) {
    retry.push({ id: String(id), action: String(action || ''), label })
  }
  // 版本门禁失败给的是「授权并重试」：授权记录按 包@版本 一条一条走（dsh 的账本就是这个粒度），
  // 所以这里也按这个粒度去重 —— 同一个插件失败两次不该长成两个授权项。
  const gate = info.gate
  if (gate && gate.packageName && gate.version) {
    const key = gate.packageName + '@' + gate.version
    if (!grants.some((x) => x.key === key)) {
      grants.push({
        key,
        id: String(id || ''),
        action: String(action || ''),
        label,
        packageName: gate.packageName,
        version: gate.version,
        dshVersion: gate.dshVersion || '',
      })
    }
  }
  pluginEnvIssue = Object.assign({}, info, { names, retry, grants, builds, at: Date.now() })
  pluginEnvNote = ''
  return true
}

/** 某个插件动作成功了：把它从聚合里摘掉；摘空了整条提示就消失。 */
function clearPluginEnvFailure(id) {
  if (!pluginEnvIssue) return false
  const label = pluginDisplayName(id)
  pluginEnvIssue.names = pluginEnvIssue.names.filter((n) => n !== label)
  pluginEnvIssue.retry = pluginEnvIssue.retry.filter((x) => x.id !== id)
  pluginEnvIssue.grants = (pluginEnvIssue.grants || []).filter((x) => x.id !== id)
  if (pluginEnvIssue.names.length) return false
  pluginEnvIssue = null
  return true
}

/**
 * 这次安装是被 24h 观察期拒绝后靠一次性放行完成的：不占版面（操作本身是成功的），
 * 但要让用户知道「profile 还处于别家 pnpm 操作会被拒的状态」，以及它什么时候自己好。
 */
function notePluginReleaseAgeRetry(releaseAge) {
  if (!releaseAge || !releaseAge.retried) return false
  const entries = Array.isArray(releaseAge.entries) ? releaseAge.entries : []
  const recoverAt = market.releaseAgeRecoversAt(entries)
  const when = Number.isFinite(Date.parse(recoverAt)) ? new Date(Date.parse(recoverAt)).toLocaleString('sv-SE', { hour12: false }) : ''
  pluginEnvNote = entries.length
    ? 'profile 里有 ' + entries.length + ' 个不足 24h 的新版本，本次已一次性放行装好'
    : 'profile 里有不足 24h 的新版本，本次已一次性放行装好'
  if (when) pluginEnvNote += '；其他 pnpm 操作要等 ' + when + ' 后才不再被拒'
  return true
}

/** 重试聚合里的失败项（只重试这些，不动已成功的；和批量安装一样攒着等一次重启）。 */
async function retryPluginEnvFailures() {
  const items = (pluginEnvIssue && pluginEnvIssue.retry) || []
  if (!items.length) return { ok: false, error: '没有可重试的失败项' }
  const failed = []
  for (const item of items) {
    let r
    try { r = await runManagedPluginAction(item.id, item.action, { defer: true }) } catch (e) { r = { ok: false, error: (e && e.message) || String(e) } }
    if (!r || !r.ok) failed.push(item.label + '：' + ((r && r.error) || '未知原因'))
  }
  broadcastState()
  if (failed.length) return { ok: false, error: failed.join('；'), failed: failed.length }
  return { ok: true, retried: items.length }
}

/**
 * 「授权并重试」：把提示条里那批被版本门禁拒绝的插件逐个走一遍「授权 → 安装」。
 * 授权粒度是 包@版本（dsh 的账本是这么记的），所以是逐个来，不是一次放行一片；
 * 授权动作本身交给 dsh 的 allow-version（见 grantVersionExemptionFor），DSHL 不碰 compatibility.json。
 * 与「重试失败的插件」同款：全程 defer，装完由用户点顶部「立即重启」。
 */
async function grantAndRetryPluginEnvFailures() {
  const items = (pluginEnvIssue && pluginEnvIssue.grants) || []
  if (!items.length) return { ok: false, error: '没有可授权的失败项' }
  const failed = []
  for (const item of items) {
    let r
    try {
      r = await runManagedPluginAction(item.id, item.action, { defer: true, grantExemption: true })
    } catch (e) { r = { ok: false, error: (e && e.message) || String(e) } }
    if (!r || !r.ok) failed.push(item.label + '：' + ((r && r.error) || '未知原因'))
  }
  broadcastState()
  if (failed.length) return { ok: false, error: failed.join('；'), failed: failed.length }
  return { ok: true, granted: items.length }
}

/**
 * 「允许构建脚本并重试」：只允许 pnpm 点名、且当前聚合项里记录的那几个 包@版本，
 * 然后重试同一批失败的插件。普通「重试」不能代替这一步——没批准之前 pnpm 会再拒一次。
 *
 * 为什么必须停服：approve-builds 会**真的执行**依赖的安装脚本（写 node_modules），
 * 而运行中的 dsh 正握着这些文件；停不下来就一个都别批准（半执行比不执行更难收场）。
 * 停过的服务在这里统一叫回来，绝不让它停在停止状态。
 */
async function approveAndRetryPluginEnvFailures() {
  const issue = pluginEnvIssue
  const builds = (issue && Array.isArray(issue.builds)) ? issue.builds : []
  if (!builds.length) return { ok: false, error: '没有待允许的构建脚本' }
  if (pluginInstallAllRunning || recommendedAutoInstalling) return { ok: false, error: '插件操作正在进行中，请稍候重试', busy: true }
  const stop = await stopServiceForPluginChange()
  if (!stop.ok) return { ok: false, error: stop.error || '服务未完全停止，未执行构建脚本批准' }
  const items = (issue.retry || []).slice()
  const failed = []
  let approved = 0
  let retried = 0
  try {
    const approval = await market.approveBuilds(builds)
    if (!approval.ok) {
      failed.push('允许构建脚本失败：' + (approval.error || '未知原因'))
    } else {
      approved = builds.length
      for (const item of items) {
        let r
        try { r = await runManagedPluginAction(item.id, item.action, { defer: true }) }
        catch (e) { r = { ok: false, error: (e && e.message) || String(e) } }
        if (r && r.ok) retried++
        else failed.push(item.label + '：' + ((r && r.error) || '未知原因'))
      }
    }
  } catch (e) {
    failed.push((e && e.message) || String(e))
  } finally {
    // 上面已经停过服务：无论批准成功与否都要把它叫回来。
    let started = false
    try { started = await (typeof withOwnedProfileStart === 'function' ? withOwnedProfileStart(() => handleStart()) : handleStart()) } catch (e) { failed.push('DSH 服务启动失败：' + ((e && e.message) || String(e))) }
    if (started) {
      clearPendingPluginRestart() // 刚起的服务已经加载了这批安装结果，别再挂「立即重启」
      clearPluginReceipts()
      invalidatePluginInventory()
    } else if (!failed.some((x) => x.indexOf('DSH 服务启动失败') === 0)) {
      failed.push('DSH 服务启动失败，请查看控制台日志')
    }
    broadcastState()
  }
  if (failed.length) return { ok: false, error: failed.join('；'), failed: failed.length, approved, retried }
  // 这一批彻底修好了：首启向导不该再被同一条错误卡住
  pluginSetup.error = ''
  log('plugins: 已允许构建脚本（' + builds.join('、') + '）并补装 ' + retried + ' 个插件')
  return { ok: true, approved, retried }
}

/** 拉取 npm 官方源上的目标版本号（普通插件为 latest，officialDsh 为当前 DSH 精确版本）；失败返回空串。 */
async function resolveNpmVersion(name) {
  const descriptor = MANAGED_NPM_PLUGINS.find((d) => d.npm === name)
  const trackDsh = !!(descriptor && descriptor.officialDsh)
  const targetVersion = trackDsh ? runningDshVersion() : ''
  // 已内置的不归 DSHL 管理版本：不查 npm，也清掉外置时期缓存的版本号。
  if (trackDsh && officialDshBundleInfo(name)) {
    npmVersionCache.delete(name)
    return ''
  }
  // 探测不到当前 DSH 版本时不清缓存去查 latest：只清掉可能残留的异版本缓存，且不记退避（环境就绪即可重查）。
  if (trackDsh && !targetVersion) {
    npmVersionCache.delete(name)
    return ''
  }
  const key = trackDsh ? name + '@' + targetVersion : name
  const hit = npmVersionCache.get(name)
  const hitUsable = hit && (!trackDsh || hit.version === targetVersion)
  if (hitUsable && Date.now() - hit.at < NPM_VERSION_TTL_MS) return hit.version
  // 上一轮查询已经失败过：短退避窗口（默认 60s）内不再自动重试（手点刷新会清掉这个记账）。
  const failTtl = typeof NPM_VERSION_FAIL_TTL_MS === 'number' ? NPM_VERSION_FAIL_TTL_MS : NPM_VERSION_TTL_MS
  const triedAt = npmVersionAttemptAt.get(key) || 0
  if (Date.now() - triedAt < failTtl) return hitUsable ? hit.version : ''
  npmVersionAttemptAt.set(key, Date.now())
  try {
    const v = trackDsh ? await market.verifyNpmPackage(name, targetVersion) : await market.verifyNpmPackage(name)
    // peerDependencies / engines 与 version 一起缓存：卡片上的门禁预判必须判"即将装的那一版"，
    // 另起一次 npm 查询会留出"查的和装的不一致"的窗口。
    const entry = { version: v.version, peerDependencies: v.peerDependencies || {}, at: Date.now() }
    if (v.engines && typeof v.engines === 'object') entry.engines = v.engines
    npmVersionCache.set(name, entry)
    npmVersionErrors.delete(key) // 恢复了：下次再失败要重新留证
    npmVersionAttemptAt.delete(key)
    return v.version
  } catch (e) {
    const detail = (e && e.message) || String(e)
    // 每次进插件页都会查一遍：同包同原因只记一次（理由变了或恢复后复发再记），避免一行日志刷满整屏。
    if (npmVersionErrors.get(key) !== detail) {
      npmVersionErrors.set(key, detail)
      log('[plugins] 版本查询失败 ' + name + '：' + detail)
    }
    return ''
  }
}

let pluginUpdateCheckPromise = null
/** 控制台「插件」页刷新时调用：补齐插件市场（dshmarket）与所有 npm 插件的「可更新」判定。 */
async function checkManagedPluginUpdates(options) {
  const force = !!(options && options.force)
  // 单飞：可见性事件、15 秒轮询、进页面可能挤在一起 —— 同一时刻只跑一轮 npm 查询。
  if (pluginUpdateCheckPromise) {
    if (!force) return pluginUpdateCheckPromise
    // 强制刷新要等前一轮落定再重来；期间如果又有人开了新一轮，继续等它。
    while (pluginUpdateCheckPromise) {
      try { await pluginUpdateCheckPromise } catch { /* noop */ }
    }
  }
  const run = (async () => {
    // 用户点「刷新」要的是现在的答案 —— TTL 缓存此刻可能还没过期，失败记账也一起清掉重来。
    // 先留一份旧缓存：整轮查询若失败（429/断网），把没拿到新值的包回退到旧值，别把已知版本/门禁信息抹成空白；
    // 同时 npmVersionErrors 精确记录本轮失败的包，前端据此标「版本检查失败」而不是误报「已是最新」。
    const prevVersions = force ? new Map(npmVersionCache) : null
    if (force) {
      npmVersionCache.clear()
      npmVersionAttemptAt.clear()
      if (market && typeof market.clearRecentVerified === 'function') market.clearRecentVerified()
      if (typeof npmVersionErrors !== 'undefined' && npmVersionErrors && typeof npmVersionErrors.clear === 'function') {
        npmVersionErrors.clear()
      }
    }
    const packages = []
    const seenPkg = new Set()
    const addPkg = (pkg) => { if (pkg && !seenPkg.has(pkg)) { seenPkg.add(pkg); packages.push(pkg) } }
    if (market && market.PLUGIN_NAME) addPkg(market.PLUGIN_NAME)
    for (const d of MANAGED_NPM_PLUGINS) addPkg(d && d.npm)
    // 有界并发（最多 4 路）：避免一次并发 15 个请求直接把 npm 源打到 429 限流。
    let cursor = 0
    const worker = async () => {
      while (cursor < packages.length) {
        const pkg = packages[cursor++]
        await resolveNpmVersion(pkg)
      }
    }
    const workers = []
    const limit = Math.min(4, packages.length)
    for (let i = 0; i < limit; i++) workers.push(worker())
    await Promise.all(workers)
    if (prevVersions) {
      for (const [name, hit] of prevVersions) {
        if (!npmVersionCache.has(name)) npmVersionCache.set(name, hit)
      }
    }
    broadcastState()
    return buildPluginCatalog(market.getState(), Config.pluginNotes)
  })()
  pluginUpdateCheckPromise = run
  try { return await run } finally { if (pluginUpdateCheckPromise === run) pluginUpdateCheckPromise = null }
}

/** 插件卡片上的本地备注：只存 DSHL 配置（~/.dsh/dshl/config.json），不写进 DSH profile。 */
function setManagedPluginNote(id, text) {
  const pid = String(id || '').slice(0, 80)
  if (!pid) return { ok: false, error: '插件 id 不能为空' }
  const known = pid === 'dshmarket' || MANAGED_NPM_PLUGINS.some((d) => d.id === pid)
  if (!known) return { ok: false, error: '未知插件：' + pid }
  const note = String(text == null ? '' : text).replace(/\s+/gu, ' ').trim().slice(0, 500)
  if (note) Config.pluginNotes[pid] = note
  else delete Config.pluginNotes[pid]
  try { saveConfig() } catch { /* noop */ }
  broadcastState()
  return { ok: true, note }
}

/**
 * 一键安装本页所有尚未安装的预装插件（「插件管理」页顶部按钮）。
 *   - 覆盖页面上的全部预装项：插件市场、手机连接 + 注册表里的 npm 推荐插件；
 *   - 开始时停一次服务，之后连续安装（pnpm 改写 profile 不需要服务在跑）；
 *   - 只装未安装的，已装的不动（不做静默升级——更新仍由卡片上的按钮显式触发）；
 *   - **中途不重启**：变更攒成「待重启生效」，由用户点顶部提醒条的「立即重启」一次性生效，
 *     避免装一个插件就打断一次会话。
 */
async function installAllManagedPlugins() {
  if (pluginInstallAllRunning) return { ok: false, error: '一键安装正在进行中' }
  // 同步占锁（在第一个 await 之前）：与 IPC 入口的检查之间没有可插入的窗口
  const releaseProfileOp = tryBeginProfileOp('一键安装所有预装插件')
  if (!releaseProfileOp) return profileBusyError()
  pluginInstallAllRunning = true
  pluginBatchKind = 'install'
  pluginInstallAllTarget = 0
  pluginInstallAllDone = 0
  pluginInstallAllCurrent = ''
  pluginInstallAllError = ''
  broadcastState()
  const failed = []
  let installed = 0
  let skipped = 0
  const gatedNames = []
  let stopFailed = null
  try {
    const targets = []
    for (const d of MANAGED_NPM_PLUGINS) {
      if (d.officialDsh && officialDshBundleInfo(d.npm)) continue // 已内置的随 DSH 提供，不参与批量安装
      if (market.getState(d.npm).installed) continue
      // 目标版本会被门禁拒绝的，不在这里装、也不代授权：一键安装只做"点一下就能成功"的那批，
      // 需要授权的那张卡片自己带「授权并安装」按钮（风险接受必须由用户单独拍板一次）。
      const latest = (npmVersionCache.get(d.npm) || {}).version || ''
      if (pluginGateVerdict(d.npm, latest).state === 'gated') { gatedNames.push(d.name); continue }
      targets.push({ key: d.id, label: d.name, run: () => runNpmPluginAction(d, 'install', { defer: true }) })
    }
    if (!market.getState().installed) {
      const mName = (market && market.PLUGIN_NAME) || 'dshmarket'
      const mLatest = (npmVersionCache.get(mName) || {}).version || ''
      if (pluginGateVerdict(mName, mLatest).state === 'gated') gatedNames.push('插件市场')
      else targets.push({ key: 'dshmarket', label: '插件市场', run: () => installManagedMarket({ defer: true }) })
    }
    if (gatedNames.length) log('[plugins] 一键安装跳过 ' + gatedNames.length + ' 个需先授权的插件：' + gatedNames.join('、'))
    pluginInstallAllTarget = targets.length
    if (targets.length) {
      // 只在最开始停一次服务；之后的安装都在服务停止状态下进行
      const stop = await stopServiceForPluginChange()
      if (!stop.ok) {
        // 停不下来就一个都别装：在别人还占着依赖树时改写它，正是 profile 损坏的来源
        stopFailed = stop.error
        log('[plugins] 一键安装中止：' + stop.error)
      } else {
        for (let i = 0; i < targets.length; i++) {
          const target = targets[i]
          pluginInstallAllCurrent = target.label
          markLoadingProgress('plugins')
          noteLauncherPhase('正在处理 ' + target.label + '（' + (i + 1) + '/' + targets.length + '）')
          broadcastState()
          let r
          try { r = await target.run() } catch (e) { r = { ok: false, error: (e && e.message) || String(e) } }
          if (r && r.ok) {
            if (r.already) skipped++
            else installed++
            clearPluginEnvFailure(target.key)
            notePluginReleaseAgeRetry(r.releaseAge)
          } else {
            const env = (r && r.env) || market.classifyEnvFailure(String((r && r.error) || ''))
            failed.push(target.label + '：' + pluginFailureReason(r))
            notePluginEnvFailure(target.key, 'install', env)
            log('[plugins] 一键安装失败 ' + target.label + '：' + ((r && r.error) || '未知原因'))
            // 构建脚本审批是全局门禁：后面的插件会重放同一棵依赖树、报同一份错。
            // 停在这里，但把没轮到的也记进重试清单 —— 否则「允许并重试」只补装第一个。
            if (env && env.kind === 'build-approval') {
              const rest = targets.slice(i + 1)
              for (const x of rest) notePluginEnvFailure(x.key, 'install', env)
              if (rest.length) failed.push(rest.map((x) => x.label).join('、') + ' 因同一原因未安装')
              pluginInstallAllDone = targets.length
              broadcastState()
              break
            }
          }
          pluginInstallAllDone++
          broadcastState()
        }
      }
    }
  } finally {
    pluginInstallAllRunning = false
    pluginBatchKind = ''
    noteLauncherPhase('') // 批次收尾：说明页回到"服务进程…/重启"那一段
    pluginInstallAllCurrent = ''
    pluginInstallAllError = stopFailed || (failed.length ? failed.join('；') : '')
    releaseProfileOp()
    // 结果回执：失败原因优先；否则说清装了几个 / 都已装好 / 缺的都需先授权
    const batchMessage = stopFailed
      || (failed.length ? failed.length + ' 个插件安装失败：' + failed.join('；')
        : (installed > 0 ? '已安装 ' + installed + ' 个插件，点顶部「立即重启」后启用'
          : (gatedNames.length ? gatedNames.length + ' 个缺失的预装插件需先授权，请在卡片上点「授权并安装」'
            : '所有预装插件都已安装')))
    pluginBatchResult = { at: Date.now(), kind: 'install', ok: !stopFailed && failed.length === 0, message: batchMessage }
    broadcastState()
  }
  const blocked = gatedNames.length
    ? gatedNames.length + ' 个插件需先授权才能安装（在卡片上点「授权并安装」）：' + gatedNames.join('、')
    : ''
  if (stopFailed) return { ok: false, error: stopFailed, installed, skipped, skippedGated: gatedNames.length }
  if (installed > 0) {
    notify('DeepSeek Harness', '已安装 ' + installed + ' 个插件，点控制台顶部的「立即重启」后启用'
      + (blocked ? '；' + blocked : ''), undefined, 'recovery')
  }
  if (failed.length) return { ok: false, error: [failed.join('；'), blocked].filter(Boolean).join('；'), installed, skipped, failed: failed.length, skippedGated: gatedNames.length }
  if (blocked) return { ok: installed > 0, error: blocked, installed, skipped, pendingRestart: installed > 0, skippedGated: gatedNames.length }
  if (!installed && !skipped) return { ok: true, installed: 0, skipped: 0, message: '所有插件都已安装' }
  return { ok: true, installed, skipped, pendingRestart: installed > 0, skippedGated: 0 }
}

/** 本页所有「可更新」的插件。目标与卡片同源：都来自 buildPluginCatalog 的 outdated。 */
function outdatedManagedPluginTargets() {
  const targets = []
  for (const card of buildPluginCatalog(market.getState(), Config.pluginNotes)) {
    if (!card.outdated) continue
    // gated = 目标版本会被 DSH 的版本门禁拒绝（卡片上写着「需授权后更新到 vX」的那批）。
    // 一键更新必须跳过它们，并且**不**代用户授权：授权是风险接受，只能在卡片上单独拍板一次。
    const gated = !!(card.gate && card.gate.state === 'gated')
    if (card.id === 'dshmarket') {
      targets.push({ key: 'dshmarket', label: '插件市场', gated, run: () => installManagedMarket({ force: true, defer: true, action: 'update' }) })
      continue
    }
    const def = MANAGED_NPM_PLUGINS.find((d) => d.id === card.id)
    if (def) targets.push({ key: def.id, label: def.name, gated, run: () => runNpmPluginAction(def, 'update', { defer: true }) })
  }
  return targets
}

/**
 * 「一键更新」：把所有**可更新**的插件更新一遍 —— 全程只停一次服务、中途不重启，
 * **全部完成后统一重启一次** DSH 生效（这是它与「一键安装」的唯一区别：后者把重启留给用户点）。
 * 目标清单来自 buildPluginCatalog 的 outdated，与卡片上写着「更新到 vX」的那批永远同一份，
 * 所以按钮不会去动一张没标可更新的卡片。
 */
async function updateAllManagedPlugins() {
  if (pluginInstallAllRunning) return { ok: false, error: '插件批量操作正在进行中' }
  // 同步占锁（在第一个 await 之前）：与 IPC 入口的检查之间没有可插入的窗口
  const releaseProfileOp = tryBeginProfileOp('一键更新所有插件')
  if (!releaseProfileOp) return profileBusyError()
  pluginInstallAllRunning = true
  pluginBatchKind = 'update'
  pluginInstallAllTarget = 0
  pluginInstallAllDone = 0
  pluginInstallAllCurrent = ''
  pluginInstallAllError = ''
  broadcastState()
  const failed = []
  let updated = 0
  let stopFailed = null
  let stoppedService = false
  let skippedNames = []
  try {
    // 先强制把 npm 侧最新版补齐再挑目标：缓存未过期但上游刚发新版时也能立刻发现并更新，
    // 不会出现刚点「一键更新」却因为命中旧缓存而报「所有插件都已是最新」。
    await checkManagedPluginUpdates({ force: true })
    const all = outdatedManagedPluginTargets()
    // 被门禁挡住的**不在一键更新里授权**：授权是风险接受，只能在卡片上单独拍板一次。
    // 批量的职责是"别去撞一堵已经知道的墙"，并把这件事如实说出来（既不静默授权，也不假装成功）。
    const gated = all.filter((t) => t.gated)
    const targets = all.filter((t) => !t.gated)
    skippedNames = gated.map((t) => t.label)
    if (skippedNames.length) log('[plugins] 一键更新跳过 ' + skippedNames.length + ' 个需先授权的插件：' + skippedNames.join('、'))
    pluginInstallAllTarget = targets.length
    if (targets.length) {
      // 只在最开始停一次服务；之后的更新都在服务停止状态下进行
      const wasRunning = typeof server !== 'undefined' && typeof server.running === 'function' && server.running()
      const stop = await stopServiceForPluginChange()
      if (!stop.ok) {
        stopFailed = stop.error
        log('[plugins] 一键更新中止：' + stop.error)
      } else {
        stoppedService = wasRunning
        for (let i = 0; i < targets.length; i++) {
          const target = targets[i]
          pluginInstallAllCurrent = target.label
          markLoadingProgress('plugins')
          noteLauncherPhase('正在处理 ' + target.label + '（' + (i + 1) + '/' + targets.length + '）')
          broadcastState()
          let r
          try { r = await target.run() } catch (e) { r = { ok: false, error: (e && e.message) || String(e) } }
          if (r && r.ok) {
            updated++
            clearPluginEnvFailure(target.key)
            notePluginReleaseAgeRetry(r.releaseAge)
          } else {
            const env = (r && r.env) || market.classifyEnvFailure(String((r && r.error) || ''))
            failed.push(target.label + '：' + pluginFailureReason(r))
            notePluginEnvFailure(target.key, 'update', env)
            log('[plugins] 一键更新失败 ' + target.label + '：' + ((r && r.error) || '未知原因'))
            if (env && env.kind === 'build-approval') {
              const rest = targets.slice(i + 1)
              for (const x of rest) notePluginEnvFailure(x.key, 'update', env)
              if (rest.length) failed.push(rest.map((x) => x.label).join('、') + ' 因同一原因未更新')
              pluginInstallAllDone = targets.length
              broadcastState()
              break
            }
          }
          pluginInstallAllDone++
          broadcastState()
        }
      }
    }
  } finally {
    pluginInstallAllRunning = false
    pluginBatchKind = ''
    noteLauncherPhase('') // 批次收尾：说明页回到"服务进程…/重启"那一段
    pluginInstallAllCurrent = ''
    pluginInstallAllError = stopFailed || (failed.length ? failed.join('；') : '')
    releaseProfileOp()
    broadcastState()
  }
  if (stopFailed) {
    pluginBatchResult = { at: Date.now(), kind: 'update', ok: false, message: stopFailed }
    broadcastState()
    return { ok: false, error: stopFailed, updated }
  }
  if (!updated) {
    // 若前面停过服务但全部更新失败，必须把服务拉回来，避免把 DSH 留在死态
    if (stoppedService && typeof server !== 'undefined' && !server.running() && typeof handleStart === 'function') {
      try { await handleStart() } catch (e) { log('[plugins] 一键更新失败后恢复服务异常：' + ((e && e.message) || String(e))) }
    }
    // 一个都没更新成：没有可更新的（正常收尾）、全失败了、或全被门禁挡着（要用户先授权）
    const blocked = skippedNames.length
      ? skippedNames.length + ' 个插件需先授权才能更新（在卡片上点「授权并更新到 vX」）：' + skippedNames.join('、')
      : ''
    const batchMessage = failed.length ? failed.length + ' 个插件更新失败：' + failed.join('；')
      : blocked || '所有插件都已是最新'
    pluginBatchResult = { at: Date.now(), kind: 'update', ok: !failed.length && !blocked, message: batchMessage }
    broadcastState()
    if (failed.length) return { ok: false, error: [failed.join('；'), blocked].filter(Boolean).join('；'), updated: 0, failed: failed.length, skipped: skippedNames.length }
    if (blocked) return { ok: false, error: blocked, updated: 0, skipped: skippedNames.length }
    return { ok: true, updated: 0, message: '所有插件都已是最新' }
  }
  // 全部更新完 → 只在这里重启一次，这就是「更新完所有的一起重启」的落点
  const applied = await applyPendingPluginChanges('batch')
  broadcastState()
  const restarted = !!(applied && applied.ok)
  const skippedNote = skippedNames.length
    ? '；' + skippedNames.length + ' 个需先授权，未更新（在卡片上点「授权并更新」）'
    : ''
  notify('DeepSeek Harness', restarted
    ? ('已更新 ' + updated + ' 个插件，服务已重启生效' + skippedNote)
    : ('已更新 ' + updated + ' 个插件，但重启失败，请到控制台重试' + skippedNote), undefined, 'recovery')
  pluginBatchResult = {
    at: Date.now(),
    kind: 'update',
    ok: restarted && !failed.length,
    message: failed.length
      ? failed.length + ' 个插件更新失败：' + failed.join('；')
      : restarted ? '已更新 ' + updated + ' 个插件，服务已重启生效' + skippedNote
        : '插件已更新，但服务重启失败，请到控制台重试',
  }
  broadcastState()
  if (failed.length) return { ok: false, error: failed.join('；'), updated, restarted, failed: failed.length, skipped: skippedNames.length }
  return { ok: restarted, updated, restarted, skipped: skippedNames.length, error: restarted ? '' : '重启失败' }
}

// 首次安装 / 自动预装批次的实时可视化元数据与取消控制（独立于 pluginSetup 的 6 字段契约，随 state.pluginSetupLive 下发）。
const pluginSetupMeta = { preparing: false, startedAt: 0, detail: '', cancelling: false, log: [] }
let pluginSetupAbort = null
let pluginSetupBroadcastAt = 0

function markPluginSetupPreparing(detail) {
  pluginSetupMeta.preparing = true
  if (!pluginSetupMeta.startedAt) pluginSetupMeta.startedAt = Date.now()
  pluginSetupMeta.detail = String(detail || '正在准备安装预装插件…')
  pluginSetupMeta.cancelling = false
  broadcastState()
}

function beginPluginSetupLive() {
  const alreadyCancelling = pluginSetupMeta.cancelling === true
  const ctrl = new AbortController()
  pluginSetupAbort = ctrl
  pluginSetupMeta.preparing = false
  pluginSetupMeta.startedAt = Date.now()
  pluginSetupMeta.detail = alreadyCancelling ? '正在取消插件安装并启动 DSH…' : '正在检查插件版本与兼容性…'
  pluginSetupMeta.cancelling = alreadyCancelling
  pluginSetupMeta.log = []
  // 若用户在 preparing 阶段已点击「跳过并启动」，立刻触发 abort，不吞掉取消意图
  if (alreadyCancelling) ctrl.abort()
  const onOutput = (line) => {
    const clean = String(line || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/gu, '').trim()
    if (!clean) return
    pluginSetupMeta.log.push(clean.slice(0, 260))
    if (pluginSetupMeta.log.length > 60) pluginSetupMeta.log.splice(0, pluginSetupMeta.log.length - 60)
    pluginSetupMeta.detail = clean.slice(0, 120)
    const now = Date.now()
    if (now - pluginSetupBroadcastAt >= 450) {
      pluginSetupBroadcastAt = now
      broadcastState()
    }
  }
  return { ctrl, signal: ctrl.signal, onOutput }
}

function setPluginSetupDetail(detail) {
  pluginSetupMeta.detail = String(detail || '')
  broadcastState()
}

function endPluginSetupLive(handle) {
  if (handle && pluginSetupAbort === handle.ctrl) pluginSetupAbort = null
  pluginSetupMeta.preparing = false
  pluginSetupMeta.cancelling = false
  pluginSetupMeta.detail = ''
}

function hasPendingAutoInstallPlugins() {
  if (SELF_TEST || Config.pluginSetupChoice !== 'install') return false
  if (!envReport || !envReport.pnpm || envReport.pnpm.status !== 'ok') return false
  const ver = app.getVersion()
  const marketPending = Config.pluginMarketAutoTryVersion !== ver && !Config.pluginMarketDeclined && pluginSetupSelected('dshmarket')
    && !market.getState(market.PLUGIN_NAME).installed
  if (marketPending) return true
  if (Config.pluginAutoInstallTriedVersion === ver) return false
  return pendingAutoInstallPlugins().length > 0
}

/** 取消正在进行的预装插件安装，跳过剩余插件并直接启动 DSH（不留卡死死路）。 */
function cancelPluginSetup() {
  if (!pluginSetup.running && !pluginSetupMeta.preparing) {
    return { ok: false, error: '当前没有进行中的预装插件安装' }
  }
  pluginSetupMeta.cancelling = true
  pluginSetupMeta.detail = '正在取消插件安装并启动 DSH…'
  log('plugins: 用户请求跳过预装插件安装，直接启动 DSH')
  if (pluginSetupAbort) {
    try { pluginSetupAbort.abort() } catch { /* noop */ }
  }
  broadcastState()
  return { ok: true }
}

// ---------- 推荐插件（npm 分发）：默认自动安装 ----------
// 与插件市场自动安装同一套触发点（启动 / 环境装好 / 服务就绪，见 main 启动流程与 onTick）：
//   - 只处理注册表里 autoInstall: true 的插件，且只装「当前缺失」的那些；
//   - 每个启动器版本最多真正尝试一次（pluginAutoInstallTriedVersion 记账，失败也不每次启动都刷屏）；
//   - 用户手动卸载过（pluginAutoDeclined）就不再自动装回来；
//   - 一次装完只重启一次服务，不逐个重启。
let recommendedAutoInstalling = false
let autoPluginPromise = null
const pluginSetup = { running: false, completed: false, current: '', done: 0, total: 0, error: '' }

/**
 * 插件动作失败时给用户看的原因：能归类就优先用归类后的中文说明。
 * 同一批里 N 个插件各报一句「dsh plugin 退出码 1」，会让首装用户以为 N 个插件都坏了，
 * 而真正的原因往往只有一个（构建脚本待批准、24h 观察期、文件被占用……）。
 */
function pluginFailureReason(r) {
  const env = (r && r.env) || market.classifyEnvFailure(String((r && r.error) || ''))
  if (env && env.kind) return (env.title ? env.title + '：' : '') + (env.reason || '')
  return (r && r.error) || '未知原因'
}

function pluginSetupPlugins() {
  return [{ id: 'dshmarket', name: '插件市场', npm: market.PLUGIN_NAME, description: '发现与管理更多 DSH 插件。' },
    ...MANAGED_NPM_PLUGINS.filter((d) => d.autoInstall)]
    .map(({ id, name, npm, description, buildAllowlist }) => ({ id, name, npm, description, buildAllowlist }))
}

/** 用户亲手卸载过、因此不该在预装选择里默认勾上的 id（只算预装清单里的）。 */
function pluginSetupDeclinedIds() {
  const presets = new Set(pluginSetupPlugins().map((p) => p.id))
  try {
    return Object.keys(Config.pluginAutoDeclined || {}).filter((id) => presets.has(id))
  } catch { return [] }
}

function normalizePluginSetupSelection(selectedIds) {
  const presets = pluginSetupPlugins().map((p) => p.id)
  if (!Array.isArray(selectedIds) || selectedIds.length > 100
    || selectedIds.some((id) => typeof id !== 'string' || !presets.includes(id))) {
    throw new Error('预装插件选择无效，请刷新清单后重试')
  }
  // 按权威清单排序并去重，不接受渲染进程指定包名或任意安装目标。
  return presets.filter((id) => selectedIds.includes(id))
}

// 预装槽位跨版本继任映射：旧预装项被新预装包替换时，用户对该槽位的勾选由继任项继承（键值都是选择清单 id）。
const PRESET_ID_SUCCESSORS = { 'bridge-next': 'agent-bridge' }

/**
 * 本地持久化选择（config.json）的迁移，仅用于 applyConfigJson；渲染进程 IPC 仍走严格 normalizePluginSetupSelection。
 * 预装清单演进（旧项改手动 / 被继任包替换）时映射继任 id、剔除已退出预装的 id，不把整份选择抹成 []
 * （旧写法会把其余有效勾选连带关掉，造成「install 却全部已关闭自动安装」的矛盾态）。结果始终是当前预装集合的子集，不扩大。
 */
function migratePersistedPluginSetupSelection(savedIds, choice) {
  if (savedIds == null) return null
  if (!Array.isArray(savedIds) || savedIds.length > 100 || savedIds.some((id) => typeof id !== 'string')) return []
  const mapped = savedIds.map((id) => (Object.prototype.hasOwnProperty.call(PRESET_ID_SUCCESSORS, id) ? PRESET_ID_SUCCESSORS[id] : id))
  const allowed = new Set(pluginSetupPlugins().map((p) => p.id))
  const kept = Array.from(new Set(mapped.filter((id) => allowed.has(id))))
  // 只有磁盘上原值已是 [] 且 choice='install' 才是旧版误清落盘的遗留态（UI 的 install 路径拒绝提交空选择，skip 才写 []）：
  // 归一为 null（与缺字段默认全选同语义，仍尊重 pluginAutoDeclined）。非空数组过滤后为空的属于无有效项输入，保持 [] fail-closed。
  if (choice === 'install' && savedIds.length === 0) return null
  return normalizePluginSetupSelection(kept)
}

function pluginSetupSelected(id) {
  return Config.pluginSetupSelectedIds == null
    || (Array.isArray(Config.pluginSetupSelectedIds) && Config.pluginSetupSelectedIds.includes(id))
}

function setPluginSetupChoice(choice, selectedIds) {
  if (!['install', 'skip'].includes(choice)) return { ok: false, error: '无效的插件安装选择' }
  if (pluginSetup.running || recommendedAutoInstalling || autoPluginPromise || profileOpBusy()) return profileBusyError()
  let selection
  try {
    selection = choice === 'skip' ? [] : normalizePluginSetupSelection(selectedIds === undefined
      ? pluginSetupPlugins().map((p) => p.id) : selectedIds)
  } catch (error) { return { ok: false, error: error.message } }
  if (choice === 'install' && !selection.length) return { ok: false, error: '请至少选择一个插件，或点击跳过插件安装' }
  const previous = Config.pluginSetupChoice
  const previousSelectedIds = Config.pluginSetupSelectedIds
  const previousAutoVersion = Config.pluginAutoInstallTriedVersion
  const previousMarketVersion = Config.pluginMarketAutoTryVersion
  const previousDeclined = Config.pluginAutoDeclined
  const previousMarketDeclined = Config.pluginMarketDeclined
  Config.pluginSetupChoice = choice
  Config.pluginSetupSelectedIds = selection
  if (choice === 'install') {
    // 这是显式安装请求：同版本也重查缺失项，而不是被后台“一版本一次”记账挡住。
    Config.pluginAutoInstallTriedVersion = ''
    Config.pluginMarketAutoTryVersion = ''
    Config.pluginAutoDeclined = Object.fromEntries(Object.entries(previousDeclined || {})
      .filter(([id]) => !selection.includes(id)))
    if (selection.includes('dshmarket')) Config.pluginMarketDeclined = false
  }
  // 所有相关设置一起保存；失败恢复原引用/值，打开界面本身不会触发任何安装。
  if (!saveConfig()) {
    Config.pluginSetupChoice = previous
    Config.pluginSetupSelectedIds = previousSelectedIds
    Config.pluginAutoInstallTriedVersion = previousAutoVersion
    Config.pluginMarketAutoTryVersion = previousMarketVersion
    Config.pluginAutoDeclined = previousDeclined
    Config.pluginMarketDeclined = previousMarketDeclined
    return { ok: false, error: '无法保存插件安装选择，请检查日志后重试' }
  }
  Object.assign(pluginSetup, { completed: false, current: '', done: 0, total: 0, error: '' })
  // 首装跳过仍继续基础启动；管理页再次跳过只保存设置，不意外启动已停止的服务。
  if (envReady() && (choice === 'install' || previous === 'pending')) {
    pluginSetup.running = true // 响应前给出排队事实，避免 UI 在异步启动空档抢先完成
    void (async () => {
      try {
        if (choice === 'install') {
          // 服务尚未运行时先直接装预装插件再拉起 DSH，省掉“刚启动又立刻杀掉装插件”的无谓冷启动
          await maybeAutoInstallRecommendedPlugins()
          if (!server.running() && !await (typeof withOwnedProfileStart === 'function' ? withOwnedProfileStart(() => handleStart()) : handleStart())) {
            pluginSetup.error = pluginSetup.error || 'DSH 服务尚未就绪，请在控制台处理启动问题'
          }
        } else if (!server.running() && !await (typeof withOwnedProfileStart === 'function' ? withOwnedProfileStart(() => handleStart()) : handleStart())) {
          pluginSetup.error = 'DSH 服务尚未就绪，请在控制台处理启动问题'
        }
      } catch (error) { pluginSetup.error = error.message || String(error); log('plugins: 首装流程异常：' + pluginSetup.error) }
      finally { pluginSetup.running = false; broadcastState() }
    })()
  }
  broadcastState()
  return { ok: true, choice, selectedIds: [...selection] }
}

/** 用户是否手动卸载过该推荐插件（卸载过就不再自动装回来；手动装回来会清除该标记）。 */
function pluginAutoDeclined(id) {
  return !!(Config.pluginAutoDeclined && Config.pluginAutoDeclined[id])
}

/** 记录 / 清除「不再自动安装」标记。 */
function notePluginAutoDeclined(id, declined) {
  const pid = String(id || '')
  if (!pid) return
  if (!Config.pluginAutoDeclined || typeof Config.pluginAutoDeclined !== 'object') Config.pluginAutoDeclined = {}
  if (declined) Config.pluginAutoDeclined[pid] = true
  else delete Config.pluginAutoDeclined[pid]
  try { saveConfig() } catch { /* noop */ }
}

/** DSH 安装期间后台预热预装插件的 npm 元数据：只读不写盘，失败静默，让插件批次直接复用零等待。 */
async function prewarmPresetPluginVersions() {
  if (SELF_TEST || Config.pluginSetupChoice === 'skip') return
  try {
    const pkgs = [...new Set(pluginSetupPlugins().map((p) => p && p.npm).filter(Boolean))]
    if (!pkgs.length) return
    let cursor = 0
    const worker = async () => {
      while (cursor < pkgs.length) {
        const pkg = pkgs[cursor++]
        try { await resolveNpmVersion(pkg) } catch { /* 静默：正式安装前还会兜底检查 */ }
      }
    }
    const limit = Math.min(4, pkgs.length)
    const workers = []
    for (let i = 0; i < limit; i++) workers.push(worker())
    await Promise.all(workers)
  } catch { /* noop */ }
}

/** 当前需要自动补装的推荐插件（纯判断，无副作用）。 */
function pendingAutoInstallPlugins() {
  const out = []
  for (const d of MANAGED_NPM_PLUGINS) {
    if (!d.autoInstall || !pluginSetupSelected(d.id)) continue
    if (pluginAutoDeclined(d.id)) continue
    if (market.getState(d.npm).installed) continue
    out.push(d)
  }
  return out
}

// ---------- 默认代装被版本门禁挡住时的「未装上清单」提醒 ----------
// 为什么需要：默认代装**不替用户授权**（不兼容风险只能由本人拍板），于是"缺了几个插件"这件事
// 只留在插件页那条提示条里 —— 而首次安装的用户很可能根本不会打开那一页，装完就以为万事俱备。
// 所以把它变成一条**要人确认的弹窗**：说清哪几个没装上、为什么、去哪手动装。
// 持久化到配置：用户还没看到就重启也不丢（下次打开控制台还会弹）；点过「去安装 / 稍后再说」才清。

/** 记下"这几个预装插件因为版本门禁没装上"（覆盖式：以最近一次代装的结果为准）。 */
function setPluginGateNotice(items) {
  const list = (Array.isArray(items) ? items : []).filter((x) => x && x.npm)
  if (!list.length) return false
  Config.pluginGateNotice = {
    at: Date.now(),
    items: list.map((x) => ({
      id: String(x.id || ''),
      name: String(x.name || x.npm),
      npm: String(x.npm),
      version: String(x.version || ''),
      dshVersion: String(x.dshVersion || ''),
    })),
  }
  try { saveConfig() } catch { /* noop */ }
  return true
}

/** 用户已经看过这条提醒（点了「去插件管理页安装」或「稍后再说」）：清掉，别反复打扰。 */
function ackPluginGateNotice() {
  if (!Config.pluginGateNotice) return { ok: true, already: true }
  Config.pluginGateNotice = null
  try { saveConfig() } catch { /* noop */ }
  broadcastState()
  return { ok: true, acked: true }
}

/**
 * 推荐插件默认自动安装（幂等，可多处调用）：
 *   - 首次运行 / 升级到本版本后，把 autoInstall 的插件里「缺的」补齐；
 *   - 环境或 pnpm 未就绪时不记账，等下一次触发点再来；
 *   - 其它安装流程（插件市场/远程连接自动安装、一键安装所有预装插件）在跑时不插队。
 */
async function maybeAutoInstallRecommendedPlugins() {
  if (autoPluginPromise) return autoPluginPromise
  autoPluginPromise = runAutoInstallPlugins()
  try { return await autoPluginPromise }
  finally { autoPluginPromise = null }
}

async function runAutoInstallPlugins() {
  if (SELF_TEST || Config.pluginSetupChoice === 'pending' || Config.pluginSetupChoice === 'skip') return
  if (recommendedAutoInstalling || pluginInstallAllRunning) return
  const ver = app.getVersion()
  const marketPending = Config.pluginMarketAutoTryVersion !== ver && !Config.pluginMarketDeclined && pluginSetupSelected('dshmarket')
    && !market.getState(market.PLUGIN_NAME).installed
  const targets = Config.pluginAutoInstallTriedVersion === ver ? [] : pendingAutoInstallPlugins()
  if (marketPending) targets.unshift({ id: 'dshmarket', name: '插件市场', npm: market.PLUGIN_NAME })
  if (!targets.length) {
    if (pluginSetup.completed) return // 本代批次已确认，tick 不重复写配置/推送
    // 没有缺失插件也是一个可验证的完成结果，不必停服。
    Config.pluginAutoInstallTriedVersion = ver
    Object.assign(pluginSetup, { completed: true, done: 0, total: 0 })
    try { saveConfig() } catch { /* noop */ }
    broadcastState()
    return
  }
  if (!envReady()) return
  if (!envReport || !envReport.pnpm || envReport.pnpm.status !== 'ok') {
    const detail = envReport && envReport.pnpm ? (envReport.pnpm.detail || '未就绪') : '未检测到 pnpm'
    pluginSetup.error = 'pnpm 未就绪，尚未安装预装插件：' + detail
    broadcastState()
    log('plugins: pnpm 未就绪，暂不自动安装推荐插件（' + detail + '）')
    return
  }
  const releaseProfileOp = tryBeginBackgroundProfileOp('自动安装预装插件')
  if (!releaseProfileOp) {
    pluginSetup.error = PROFILE_BUSY_ERROR
    broadcastState()
    return // 拿不到锁不记账，下次触发再试
  }
  recommendedAutoInstalling = true
  const setupLive = typeof beginPluginSetupLive === 'function' ? beginPluginSetupLive() : null
  const isCancelled = () => !!(setupLive && setupLive.signal && setupLive.signal.aborted)
  Object.assign(pluginSetup, { running: true, completed: false, current: '检查插件兼容性', done: 0, total: targets.length, error: '' })
  broadcastState()
  let stopped = false
  let cancelled = false
  const failed = []
  try {
    // 目标版本的 manifest 先补齐（就是 installByName 稍后要拉的那一份）：门禁预判要用它，
    // 顺带把 npm 侧版本喂给卡片 —— 代装跳过时卡片能直接写「需授权后安装 vX」。
    await Promise.all(targets.map((d) => resolveNpmVersion(d.npm)))
    if (isCancelled()) {
      cancelled = true
      Config.pluginAutoInstallTriedVersion = ver
      if (marketPending) Config.pluginMarketAutoTryVersion = ver
      try { saveConfig() } catch { /* noop */ }
      if (!server.running()) await handleStart()
      return
    }
    const gated = []
    const todo = []
    for (const d of targets) {
      const version = (npmVersionCache.get(d.npm) || {}).version || ''
      const gate = pluginGateVerdict(d.npm, version)
      if (gate.state === 'gated') gated.push({ id: d.id, npm: d.npm, name: d.name, version, gate })
      else todo.push(d)
    }
    // 与「一键安装」同口径：**不替用户授权**（风险接受只能由本人拍板），只把事实摆到提示条上。
    // 为什么要预判而不是硬装一次：装下去必然被门禁整条拒绝，白停一次服务、白跑一次 pnpm。
    if (gated.length) {
      pluginSetup.error = gated.map((x) => x.name).join('、') + '需要兼容性授权，尚未安装；请到插件管理查看'
      log('plugins: 默认代装跳过 ' + gated.length + ' 个需先授权的插件：' + gated.map((x) => x.name).join('、'))
      for (const x of gated) {
        notePluginEnvFailure(x.id, 'install', market.versionGateFailure({
          packageName: x.npm,
          version: x.version,
          dshVersion: x.gate.dshVersion,
        }))
      }
      // 光有插件页的提示条不够：首次安装的用户可能根本不会打开那一页。
      // 记一条待确认的弹窗提醒，把人引导到「插件管理」页手动点「授权并安装」。
      setPluginGateNotice(gated.map((x) => ({
        id: x.id,
        name: x.name,
        npm: x.npm,
        version: x.version,
        dshVersion: x.gate.dshVersion,
      })))
      // 控制台没开着就只能靠系统通知指路（不主动抢焦点/弹窗口）；开着的话弹窗会直接出现
      if (!consoleIsOpen()) {
        notify('DeepSeek Harness Launcher',
          gated.length + ' 个预装插件需要你手动安装：打开启动器控制台「插件管理」页，点对应卡片的「授权并安装」',
          undefined, 'recovery')
      }
    }
    if (!todo.length) {
      // 全是需授权的：一个都不装，不停服务、不重启。
      pluginSetup.error = '预装插件需要兼容性授权，尚未安装；请到插件管理查看'
      if (marketPending) Config.pluginMarketAutoTryVersion = ver
      Config.pluginAutoInstallTriedVersion = ver
      try { saveConfig() } catch { /* noop */ }
      broadcastState()
      return
    }
    log('plugins: 自动安装预装插件（' + todo.map((d) => d.name).join('、') + '）…')
    const stop = await stopServiceForPluginChange()
    if (!stop.ok) {
      pluginSetup.error = stop.error || '服务未完全停止，未安装任何插件'
      log('plugins: 自动安装中止：' + pluginSetup.error)
      return // 尚未改盘，不记本版本尝试
    }
    stopped = true
    markLoadingProgress('plugins') // 说明页从"停止旧服务"前进到"安装插件"
    Config.pluginAutoInstallTriedVersion = ver
    if (marketPending) Config.pluginMarketAutoTryVersion = ver
    try { saveConfig() } catch { /* noop */ }
    pluginSetup.total = todo.length
    pluginSetup.done = 0
    const installed = []
    let batchHandled = false
    // 快路径：多包一次 dsh plugin add（单次 pnpm 解析 + 镜像优先），将首次安装耗时从 5 次串行降为 1 次。
    // 批量遇到非环境级单包失败时自动回退逐个安装，保证其余健康插件照常装上。
    if (todo.length > 1 && typeof market.installBatch === 'function' && !isCancelled()) {
      pluginSetup.current = '正在批量安装 ' + todo.length + ' 个预装插件'
      noteLauncherPhase('正在批量安装 ' + todo.length + ' 个预装插件（' + todo.map((d) => d.name).join('、') + '）')
      if (typeof setPluginSetupDetail === 'function') setPluginSetupDetail('合并安装 ' + todo.length + ' 个插件，下载依赖中…')
      broadcastState()
      let batch
      try {
        batch = await market.installBatch(
          todo.map((d) => ({ name: d.npm, buildAllowlist: d.buildAllowlist })),
          { signal: setupLive && setupLive.signal, onOutput: setupLive && setupLive.onOutput },
        )
      } catch (error) {
        batch = { ok: false, error: error.message || String(error) }
      }
      if (batch && batch.ok) {
        batchHandled = true
        for (const d of todo) {
          const verStr = (batch.versions && batch.versions[d.npm]) || ''
          installed.push(d.name + (verStr ? '@' + verStr : ''))
          clearPluginEnvFailure(d.id)
        }
        notePluginReleaseAgeRetry(batch.releaseAge)
        pluginSetup.done = todo.length
        broadcastState()
      } else if ((batch && batch.cancelled) || isCancelled()) {
        batchHandled = true
        cancelled = true
        log('plugins: 用户跳过了预装插件安装，直接启动 DSH')
      } else {
        const env = (batch && batch.env) || market.classifyEnvFailure(String((batch && batch.error) || ''))
        if (env && env.kind === 'build-approval') {
          batchHandled = true
          failed.push('预装插件：' + pluginFailureReason(batch))
          for (const d of todo) notePluginEnvFailure(d.id, 'install', env)
          failed.push('打开控制台「插件管理」页，点「允许构建并重试」即可继续这批安装')
          pluginSetup.done = todo.length
          pluginSetup.current = ''
          broadcastState()
        } else {
          log('plugins: 批量安装未全部成功（' + ((batch && batch.error) || '未知原因') + '），回退逐个安装…')
          if (typeof setPluginSetupDetail === 'function') setPluginSetupDetail('批量安装未完成，正在逐个安装剩余插件…')
        }
      }
    }
    if (!batchHandled) {
      for (let i = 0; i < todo.length; i++) {
        if (isCancelled()) {
          cancelled = true
          log('plugins: 用户跳过了剩余预装插件安装，直接启动 DSH')
          break
        }
        const d = todo[i]
        pluginSetup.current = d.name
        noteLauncherPhase('正在安装 ' + d.name + '（' + (i + 1) + '/' + todo.length + '）')
        if (typeof setPluginSetupDetail === 'function') setPluginSetupDetail('正在安装 ' + d.name + '（' + (i + 1) + '/' + todo.length + '）…')
        broadcastState()
        let r
        const installOpts = { buildAllowlist: d.buildAllowlist }
        if (setupLive && setupLive.signal) installOpts.signal = setupLive.signal
        if (setupLive && setupLive.onOutput) installOpts.onOutput = setupLive.onOutput
        try { r = await market.installByName(d.npm, installOpts) }
        catch (error) { r = { ok: false, error: error.message || String(error) } }
        if ((r && r.cancelled) || isCancelled()) {
          cancelled = true
          log('plugins: 用户在安装 ' + d.name + ' 时跳过预装插件，直接启动 DSH')
          break
        }
        if (r && r.ok) {
          installed.push(d.name + (r.version ? '@' + r.version : ''))
          clearPluginEnvFailure(d.id)
          notePluginReleaseAgeRetry(r.releaseAge)
        } else {
          const env = (r && r.env) || market.classifyEnvFailure(String((r && r.error) || ''))
          failed.push(d.name + '：' + pluginFailureReason(r))
          notePluginEnvFailure(d.id, 'install', env)
          // 构建脚本审批是全局门禁：第一个插件撞上后，后面的插件会重放同一棵依赖树、
          // 报同一份错。停在第一个，但**必须把后面没轮到的插件也记进重试** —— 本版本的
          // 自动代装已经记账（pluginAutoInstallTriedVersion），漏记就永远不会再补装。
          if (env && env.kind === 'build-approval') {
            const rest = todo.slice(i + 1)
            for (const x of rest) notePluginEnvFailure(x.id, 'install', env)
            if (rest.length) failed.push(rest.map((x) => x.name).join('、') + ' 因同一原因未安装')
            // 向导这一屏没有恢复按钮，只说"失败"等于把人卡在这里：给出真实可点的下一步。
            failed.push('打开控制台「插件管理」页，点「允许构建并重试」即可继续这批安装')
            pluginSetup.done += 1 + rest.length
            pluginSetup.current = ''
            broadcastState()
            break
          }
        }
        pluginSetup.done++
        broadcastState()
      }
    }
    noteLauncherPhase(cancelled ? '已跳过预装插件，正在启动服务' : '插件已装好，正在重启服务让它们生效')
    pluginSetup.current = '启动 DSH，使插件生效'
    if (typeof setPluginSetupDetail === 'function') setPluginSetupDetail(cancelled ? '已跳过剩余插件，正在启动 DSH…' : '插件已安装完成，正在启动 DSH…')
    broadcastState()
    // 同一批只在这里启动一次。即使全失败，pnpm 也可能改了依赖；不能把服务留在停止状态。
    stopped = false // applyPluginChange 自己负责一次启动；不能因失败再重复启动
    const started = installed.length
      ? await applyPluginChange('install', '', { name: installed.join('、'), profile: market.PROFILE_NAME, logTag: 'plugins', label: '已装好的预装插件' })
      : await (typeof withOwnedProfileStart === 'function' ? withOwnedProfileStart(() => handleStart()) : handleStart()) // 全失败或跳过只恢复基础服务，绝不发“插件已安装”的通知
    if (!started) failed.push('插件安装已结束，但 DSH 启动失败，请查看控制台日志')
    if (failed.length) {
      log('plugins: 自动安装失败 ' + failed.join('；'))
      // 文案只说"去哪处理"：不同失败原因对应的按钮不同（重试 / 授权 / 允许构建），
      // 在这里点名某一个按钮等于替用户猜原因。
      notify('DeepSeek Harness Launcher', '推荐插件自动安装失败（打开控制台「插件管理」页可处理）：' + failed.join('；').slice(0, 160), undefined, 'recovery')
    }
  } catch (error) {
    failed.push(error.message || String(error))
    log('plugins: 自动安装异常：' + (error.message || String(error)))
  } finally {
    // 停服后的任何异常都必须收尾；预判/拿锁失败则不动服务。
    if (stopped) {
      try { if (!await (typeof withOwnedProfileStart === 'function' ? withOwnedProfileStart(() => handleStart()) : handleStart())) failed.push('DSH 服务恢复失败，请查看日志') }
      catch (error) { failed.push('DSH 服务恢复失败：' + (error.message || String(error))) }
    }
    if (failed.length) pluginSetup.error = failed.join('；')
    pluginSetup.running = false
    pluginSetup.completed = true
    pluginSetup.current = ''
    recommendedAutoInstalling = false
    if (typeof endPluginSetupLive === 'function') endPluginSetupLive(setupLive)
    releaseProfileOp()
    invalidatePluginInventory()
    broadcastState()
  }
}

// ---------- 退役插件：从注册表摘掉后，老用户机器上还要真正卸掉 ----------
// 为什么不能只删注册表条目：注册表只决定「页面上有没有这张卡片」，老用户的 profile 里已经装过它们，
// 不卸载就会继续被 DSH 加载（白占工具位与上下文）。触发点与默认代装完全一致；
// 失败不记账、下次启动再补；停不下服务时整次跳过且不记账（否则"本版本已试过"会让老插件永远卸不掉）。
// 会话归档已重新纳入注册表（手动安装项），不能再留在这里 —— 否则新版本启动会把它自动卸掉，
// 与卡片提供的安装/启停语义直接打架。
// 旧手机连接 dsh-bridge-next 被预装 Agent 接入（@agents-anywhere/dsh-agent-bridge）替换：老机器上残留的旧桥
// 走同一套退役卸载清掉，避免两套远程桥接并存。
const RETIRED_NPM_PLUGINS = [
  { id: 'mcp-lens', npm: 'dsh-mcp-lens', name: 'MCP Lens' },
  { id: 'bridge-next', npm: '@agents-anywhere/dsh-bridge-next', name: '旧手机连接' },
]
let retiredPluginCleanupRunning = false
let retiredPluginCleanupTried = false // 本次运行是否已经真尝试过（失败后不再每个 tick 重试）

/** 还没卸干净的退役插件（纯判断，无副作用）。 */
function pendingRetiredPlugins() {
  return RETIRED_NPM_PLUGINS.filter((d) => market.getState(d.npm).installed)
}

/** 退役插件的两张记账（不再自动安装 / 卡片备注）留着没意义：清理成功时一并删掉，别让 config 里积死键。 */
function pruneRetiredPluginConfig() {
  let changed = false
  for (const d of RETIRED_NPM_PLUGINS) {
    for (const store of [Config.pluginAutoDeclined, Config.pluginNotes]) {
      if (store && typeof store === 'object' && Object.prototype.hasOwnProperty.call(store, d.id)) {
        delete store[d.id]
        changed = true
      }
    }
  }
  return changed
}

/**
 * 自动卸载退役插件（幂等，可多处调用；触发点与 maybeAutoInstallRecommendedPlugins 相同）。
 *   - 没有残留（新用户或已卸干净）也记账：省掉之后每次 tick 去读 profile；
 *   - 真尝试过才置「本次运行已尝试」标记：失败留给下次启动，不会每 2s 停一次服务；
 *   - 卸载走公共 market.uninstallByName，成功后必须重启服务才真正不再加载（applyPluginChange 负责）。
 */
async function maybeRemoveRetiredPlugins() {
  if (SELF_TEST) return
  if (retiredPluginCleanupRunning) return
  const ver = app.getVersion()
  if (Config.pluginRetiredCleanupVersion === ver) return
  if (recommendedAutoInstalling || pluginInstallAllRunning) return
  const targets = pendingRetiredPlugins()
  if (!targets.length) {
    Config.pluginRetiredCleanupVersion = ver
    if (pruneRetiredPluginConfig()) { try { saveConfig() } catch { /* noop */ } }
    return
  }
  if (retiredPluginCleanupTried) return
  if (!envReady()) return
  if (!envReport || !envReport.pnpm || envReport.pnpm.status !== 'ok') {
    const detail = envReport && envReport.pnpm ? (envReport.pnpm.detail || '未就绪') : '未检测到 pnpm'
    log('plugins: pnpm 未就绪，暂不移除退役插件（' + detail + '）')
    return
  }
  retiredPluginCleanupRunning = true
  const isExiting = () => typeof reallyExit !== 'undefined' && reallyExit
  const deadline = Date.now() + 180 * 1000
  while (Date.now() < deadline && !server.running() && !isExiting()) await sleep(1000)
  if (isExiting()) { retiredPluginCleanupRunning = false; return }
  // 拿不到 profile 写锁就整次跳过，且不记账（记账会让"本版本已尝试过"成真，老插件就永远卸不掉）
  const releaseProfileOp = tryBeginBackgroundProfileOp('移除退役插件')
  if (!releaseProfileOp) { retiredPluginCleanupRunning = false; return }
  let stoppedForCleanup = false
  try {
    retiredPluginCleanupTried = true
    log('plugins: 移除退役插件（' + targets.map((d) => d.name).join('、') + '）…')
    const wasRunning = server.running()
    const stop = await stopServiceForPluginChange()
    if (!stop.ok) {
      log('plugins: 移除退役插件中止：' + stop.error)
      return
    }
    stoppedForCleanup = wasRunning
    const removed = []
    const failed = []
    for (const d of targets) {
      const beforeRows = pluginSwitch.rowIdsForPackage(d.npm)
      const beforeCarriers = pluginSwitch.carrierDisableIds(d.npm)
      const r = await market.uninstallByName(d.npm)
      if (r && r.ok) {
        // 行/载体强制项跟着一起清：否则残留在 patch 层，以后重装同包会被这些死行影响
        const cleaned = pluginSwitch.removeRows(d.npm, beforeRows, beforeCarriers)
        if (cleaned && cleaned.ok === false) log('plugins: 退役插件补丁层清理失败：' + cleaned.error)
        removed.push(d.name)
      } else {
        failed.push(d.name + '：' + ((r && r.error) || '未知原因'))
      }
    }
    if (failed.length) {
      log('plugins: 移除退役插件失败 ' + failed.join('；'))
      return
    }
    if (removed.length) {
      stoppedForCleanup = false
      await applyPluginChange('uninstall', '', {
        name: removed.join('、'),
        profile: market.PROFILE_NAME,
        logTag: 'plugins',
        label: '已停用的插件（' + removed.join('、') + '）',
      })
    }
    Config.pluginRetiredCleanupVersion = ver
    pruneRetiredPluginConfig()
    try { saveConfig() } catch { /* noop */ }
    log('plugins: 退役插件已清理（' + (removed.length ? removed.join('、') : '无残留') + '）')
  } finally {
    if (stoppedForCleanup && !server.running() && !isExiting() && typeof handleStart === 'function') {
      try { await (typeof withOwnedProfileStart === 'function' ? withOwnedProfileStart(() => handleStart()) : handleStart()) } catch (e) { log('plugins: 退役插件清理中止后恢复服务失败：' + ((e && e.message) || String(e))) }
    }
    retiredPluginCleanupRunning = false
    releaseProfileOp()
    broadcastState()
  }
}

/**
 * 为某个插件**当前的目标版本**授予精确版本豁免（交给 dsh 自己的 allow-version 落盘）。
 *
 * 为什么由 dsh 写而不是 DSHL 写：compatibility.json 是 DSH 的授权账本，它的命令会自己校验
 * 参数形状、校验 --dsh-version 必须等于运行中的 dsh、自己加文件锁原子写。DSHL 自己改那个文件
 * 就等于绕过了这套校验口径 —— 这里只负责"把用户拍板的风险接受交给它执行"。
 *
 * fail-closed：命令失败、或命令报成功但 compatibility.json 里读不到这一对精确版本 →
 * 一律返回失败，**绝不继续安装**（否则这次失败会被归到"安装失败"，把责任推给插件）。
 */
async function grantVersionExemptionFor(npmName, expectedTarget) {
  const name = String(npmName || '')
  const target = expectedTarget ? String(expectedTarget) : ((npmVersionCache.get(name) || {}).version || '')
  const dshVersion = runningDshVersion()
  if (!target) return { ok: false, error: '还没查到 ' + name + ' 的目标版本，先点「检查更新」再来授权' }
  if (!dshVersion) return { ok: false, error: '还没探测到运行中的 dsh 版本，等环境就绪后再授权' }
  const r = await market.allowVersionExemption(name, target, dshVersion)
  if (!r.ok) return { ok: false, error: '授权失败：' + r.error }
  // 二次校验：只信盘上的结果，不信命令自己的回执
  const granted = pluginCompat.isExempted(pluginCompat.readProfileExemptions(DSH_PROFILE_DIR), name + '@' + target, dshVersion)
  invalidateProfileExemptions()
  if (!granted) {
    return {
      ok: false,
      error: '授权命令已返回成功，但 compatibility.json 里读不到 ' + name + '@' + target
        + ' / dsh ' + dshVersion + '（视为未生效，已中止安装）',
    }
  }
  log('[plugins] 已授权精确版本豁免：' + name + '@' + target + ' on dsh ' + dshVersion)
  return { ok: true, version: target, dshVersion }
}

/**
 * 安装/卸载/更新推荐插件（调用方负责先停服务）。
 * opts.defer=true 时只改 profile、不重启，交给批量流程攒着等用户点「立即重启」。
 */
async function runNpmPluginAction(descriptor, action, opts = {}) {
  const beforeRows = pluginSwitch.rowIdsForPackage(descriptor.npm)
  const beforeCarriers = pluginSwitch.carrierDisableIds(descriptor.npm)
  const wasDisabled = pluginSwitch.isDisabled(descriptor.npm)
  if (action === 'install' || action === 'update' || action === 'reinstall') {
    const cur = market.getState(descriptor.npm)
    if (action === 'install' && cur.installed) return { ok: true, already: true }
    let targetVersion = ''
    if (descriptor.officialDsh) {
      if (officialDshBundleInfo(descriptor.npm)) {
        return { ok: false, error: '「' + descriptor.name + '」已内置于当前 DSH，随 DSH 版本提供，无需单独安装或更新' }
      }
      targetVersion = runningDshVersion()
      if (!targetVersion) {
        return { ok: false, error: '未探测到当前 DSH 版本，无法确定「' + descriptor.name + '」的配套版本，已中止安装（不会退回 npm latest）' }
      }
      await resolveNpmVersion(descriptor.npm)
    }
    // 「授权并安装/更新」：先落盘豁免再装，并把授予豁免的精确版本锁给安装调用（防 10 分钟 TOCTOU 漂移）。
    if (opts.grantExemption) {
      const granted = await grantVersionExemptionFor(descriptor.npm, targetVersion)
      if (!granted.ok) return granted
      if (!targetVersion && granted.version) targetVersion = granted.version
    }
    const r = await market.installByName(descriptor.npm, {
      force: true,
      buildAllowlist: descriptor.buildAllowlist,
      targetVersion: targetVersion || undefined,
    })
    if (!r.ok) return r
    const afterRows = pluginSwitch.rowIdsForPackage(descriptor.npm)
    const afterCarriers = pluginSwitch.carrierDisableIds(descriptor.npm)
    const staleRows = beforeRows.filter((rowId) => !afterRows.includes(rowId))
    const staleCarriers = beforeCarriers.filter((rowId) => !afterCarriers.includes(rowId))
    if (staleRows.length) {
      const cleaned = pluginSwitch.pruneRows(staleRows)
      if (cleaned && cleaned.ok === false) log('plugins: 清理旧开关行失败（下次启动可再清）：' + cleaned.error)
    }
    if (staleCarriers.length) {
      const cleaned = pluginSwitch.pruneCarrierForces(staleCarriers)
      if (cleaned && cleaned.ok === false) log('plugins: 清理载体覆盖行失败（下次启动可再清）：' + cleaned.error)
    }
    // 装/更新不能把用户关掉的开关悄悄打开；禁用状态继续压在新版本上。
    if (wasDisabled) {
      const restored = pluginSwitch.setEnabled(descriptor.npm, false)
      if (restored && restored.ok === false) log('plugins: 恢复禁用状态失败：' + restored.error)
    }
    notePluginAutoDeclined(descriptor.id, false) // 手动装回来 → 以后继续自动维护
    // 「手机连接」装/更新成功后立刻打运行时补丁（设置左栏入口 / 页面形态 / 进程查询修复）；
    // 其它插件不受影响（bridge-patch 只认这一个包）。补丁失败不影响安装结果。
    try { bridgePatch.apply({ profileDir: DSH_PROFILE_DIR, log }) } catch { /* fail-open */ }
    if (opts.defer) deferPluginChange(action, descriptor.npm, descriptor.name)
    else await applyPluginChange('install', r.version || '', { name: descriptor.npm, profile: market.PROFILE_NAME, logTag: 'plugins', label: descriptor.name })
    return { ok: true, version: r.version || '', releaseAge: r.releaseAge || null }
  }
  if (action === 'uninstall') {
    if (descriptor.officialDsh && officialDshBundleInfo(descriptor.npm)) {
      return { ok: false, error: '「' + descriptor.name + '」已内置于当前 DSH，不能卸载内置组件；请用开关停用它' }
    }
    const r = await market.uninstallByName(descriptor.npm)
    if (!r.ok) return r
    // 先记「用户明确卸载」再清理补丁层：补丁层写失败不能把这次卸载降级成失败，
    // 更不能让下一次启动把它当成"缺失的预装插件"装回来。
    notePluginAutoDeclined(descriptor.id, true)
    const cleaned = pluginSwitch.removeRows(descriptor.npm, beforeRows, beforeCarriers)
    if (cleaned && cleaned.ok === false) log('plugins: 补丁层清理失败（不影响卸载回执，下次启动可再清）：' + cleaned.error)
    if (opts.defer) deferPluginChange('uninstall', descriptor.npm, descriptor.name)
    else await applyPluginChange('uninstall', '', { name: descriptor.npm, profile: market.PROFILE_NAME, logTag: 'plugins', label: descriptor.name })
    return { ok: true }
  }
  if (action === 'enable' || action === 'disable') {
    const builtIn = !!(descriptor.officialDsh && officialDshBundleInfo(descriptor.npm))
    if (!builtIn && !market.getState(descriptor.npm).installed) return { ok: false, error: '插件尚未安装' }
    const r = pluginSwitch.setEnabled(descriptor.npm, action === 'enable')
    if (r.ok) {
      // 启停同样要重启：client 模块由服务端组装，刷新页面卸载不掉已注册的入口。
      deferPluginChange('toggle', descriptor.name, descriptor.npm)
      r.restartPending = true
      broadcastState()
    }
    return r
  }
  return { ok: false, error: '未知操作：' + descriptor.id + '/' + action }
}

async function runManagedPluginAction(id, action, opts = {}) {
  const r = await dispatchManagedPluginAction(id, action, opts)
  // 延迟模式（defer）：动作只改 profile、不重启，结论里要明确告诉调用方"还需一次重启才生效"。
  if (r && r.ok && opts.defer) r.restartPending = true
  // 环境级失败（与「装哪个插件」无关的那些）只解释一次；成功的动作把自己从聚合里摘掉。
  if (r && r.ok) {
    clearPluginEnvFailure(id)
    if (r.releaseAge) notePluginReleaseAgeRetry(r.releaseAge)
  } else if (r) {
    notePluginEnvFailure(id, action, r.env || market.classifyEnvFailure(String(r.error || '')))
  }
  broadcastState() // 让提示条立刻跟上（失败时上面的分发路径不一定推过状态）
  return r
}

async function dispatchManagedPluginAction(id, action, opts = {}) {
  const defer = !!opts.defer
  const pid = String(id || '')
  const act = String(action || '')
  // Profile 里"其余"的插件（不在注册表里）：只认能"让服务先起来"的三个动作，判据全部现查账本。
  // 安装/更新**故意不给**：它当初从哪装的我们不知道，编一个来源就是文案与真实动作不符。
  if (pid.startsWith(pluginInventory.INVENTORY_ID_PREFIX)) {
    const npm = pid.slice(pluginInventory.INVENTORY_ID_PREFIX.length)
    if (!recoveryPlan.PACKAGE_NAME_RE.test(npm)) return { ok: false, error: '插件名不合法' }
    const label = pluginDisplayName(pid)
    if (act === 'enable' || act === 'disable') {
      if (!pluginSwitch.canToggle(npm)) return { ok: false, error: '找不到它在 profile 补丁层里的加载项，无法安全地停用/启用' }
      const want = act === 'enable'
      if (pluginSwitch.isDisabled(npm) === !want) return { ok: true, already: true }
      const r = pluginSwitch.setEnabled(npm, want)
      if (!r.ok) return r
      // 写后回读：命令成功不等于状态变了（与恢复页同一条判据）
      if (pluginSwitch.isDisabled(npm) === want) return { ok: false, error: '已写入补丁层，但插件状态没有变化；请查看日志' }
      if (defer) deferPluginChange('toggle', npm, label)
      else await applyPluginChange('toggle', '', { name: npm, profile: market.PROFILE_NAME, logTag: 'plugins', label })
      return { ok: true }
    }
    if (act === 'uninstall') {
      // 兜底闸（第二道）：只允许卸载**真的装在 profile 里**的包。
      // 第一道在 plugin-inventory.js（只收 sources 含 dep 的条目）；这里再查一次实时账本，
      // 因为"能不能卸"是破坏性动作，宁可多一层。DSH 安装自带的核心 bundle（dsh-base 等）
      // 不在 dependencies 里 —— 对它们执行 dsh plugin remove 会动 profile 的 bundle 声明。
      const cur = market.getState(npm)
      if (!cur || !cur.installed) return { ok: false, error: '它不在当前 Profile 的依赖里，DSHL 不会卸载它' }
      const beforeRows = pluginSwitch.rowIdsForPackage(npm)
      const beforeCarriers = pluginSwitch.carrierDisableIds(npm)
      const stop = await stopServiceForPluginChange()
      if (!stop.ok) return stop
      const r = await market.uninstallByName(npm)
      if (!r || !r.ok) return r || { ok: false, error: '卸载失败' }
      const cleaned = pluginSwitch.removeRows(npm, beforeRows, beforeCarriers)
      if (cleaned && cleaned.ok === false) log('plugins: 补丁层清理失败（不影响卸载回执）：' + cleaned.error)
      if (defer) deferPluginChange('uninstall', npm, label)
      else await applyPluginChange('uninstall', '', { name: npm, profile: market.PROFILE_NAME, logTag: 'plugins', label })
      return { ok: true }
    }
    return { ok: false, error: '这类插件只支持停用/启用/卸载：' + pid + '/' + act }
  }
  const npmDef = MANAGED_NPM_PLUGINS.find((d) => d.id === pid)
  if (npmDef) {
    if (act === 'install' || act === 'uninstall' || act === 'update' || act === 'reinstall') {
      // 延迟模式与 DSH 内置插件市场一致：直接改 profile、不打断正在运行的服务（新 bundle 在下次重启加载）；
      // 只有「立即生效」（非 defer）的安装/卸载才需要先停服务。
      if (!defer) {
        const stop = await stopServiceForPluginChange()
        if (!stop.ok) return stop
      }
      return runNpmPluginAction(npmDef, act, { defer, grantExemption: !!opts.grantExemption })
    }
    // 「授权并安装 / 授权并更新」：动作本身还是 install/update，只是先落一次精确版本豁免。
    // 授权必须由用户在卡片上显式点（带风险确认），批量流程绝不静默授权。
    if (act === 'grant-install' || act === 'grant-update') {
      if (!defer) {
        const stop = await stopServiceForPluginChange()
        if (!stop.ok) return stop
      }
      return runNpmPluginAction(npmDef, act === 'grant-install' ? 'install' : 'update', { defer, grantExemption: true })
    }
    if (act === 'enable' || act === 'disable') return runNpmPluginAction(npmDef, act, { defer })
    return { ok: false, error: '未知操作：' + pid + '/' + act }
  }
  if (pid === 'dshmarket') {
    if (act === 'install' || act === 'update' || act === 'reinstall' || act === 'uninstall' || act === 'grant-install' || act === 'grant-update') {
      if (!defer) {
        const stop = await stopServiceForPluginChange()
        if (!stop.ok) return stop
      }
      if (act === 'install') return installManagedMarket({ defer, action: 'install' })
      if (act === 'update') return installManagedMarket({ force: true, defer, action: 'update' })
      if (act === 'reinstall') return reinstallManagedMarket({ defer })
      if (act === 'grant-install') return installManagedMarket({ defer, grantExemption: true, action: 'install' })
      if (act === 'grant-update') return installManagedMarket({ force: true, defer, grantExemption: true, action: 'update' })
      return uninstallManagedMarket({ defer })
    }
    if (act === 'enable' || act === 'disable') {
      if (!market.getState().installed) return { ok: false, error: '插件市场尚未安装' }
      const r = pluginSwitch.setEnabled(market.PLUGIN_NAME, act === 'enable')
      if (r.ok) {
        deferPluginChange('toggle', '插件市场', market.PLUGIN_NAME)
        r.restartPending = true
        broadcastState()
      }
      return r
    }
  }
  return { ok: false, error: '未知插件或操作：' + pid + '/' + act }
}

/**
 * 动作进行中的插件（id → action）。为什么需要独立记账：
 * 一次「卸载/安装」是「停服务 → pnpm 改 profile → 重启服务」三段，market 的 busy 只覆盖中间那段 ——
 * pnpm 一结束它就清空、磁盘上也已经生效，但服务还要 ~10 秒才回来。这 10 秒里卡片会渲染成
 * "未安装 + 可点安装"，看着像什么都没发生（用户反馈"点了卸载没有任何反馈"就是这么来的），
 * 而且此刻再点安装会撞上 profile 锁。这里按插件记账，直到动作（含重启）真正结束才释放。
 */
const pluginActionBusy = new Map()

/**
 * 动作 → 状态胶囊文案（与 market/bridge 的 installing/uninstalling 口径保持一致）。
 */
function pluginBusyLabel(action) {
  const a = String(action || '')
  if (a === 'install' || a === 'grant-install') return '安装中…'
  if (a === 'uninstall') return '卸载中…'
  if (a === 'switch') return '切换中…'
  if (a === 'reinstall') return '重新安装中…'
  if (a === 'update') return '更新中…'
  if (a === 'grant-update') return '授权并更新中…'
  return '处理中…'
}

// ---------- 插件更新的「版本门禁」预判（只读，不写任何状态） ----------
// 为什么需要它：DSH 在**安装前**就按插件声明的 `@deepseek-ai/dsh*` peer 做精确版本门禁，
// 「不满足 **且** 未豁免」直接整条拒绝（exit 1 / nothing was installed）。而 DSHL 的卡片此前只比
// npm 上的版本号，于是界面先承诺「可更新到 vX」，点下去必然失败 —— 文案与真实动作不符。
// 判据与 DSH 完全一致，直接复用 dsh-plugin-compat 的纯函数：只看 @deepseek-ai/dsh*，
// `semver.satisfies(目标, range, { includePrerelease: true })`，且 compatibility.json 里
// 已授权的**精确版本**豁免算数（否则刚授权过还会一直报"需授权"）。
//
// fail-closed：dsh 版本探测不到、或还没查到这一版的 npm manifest → state='unknown'。界面按
// "未能确认"处理：既不承诺兼容，也不改按钮语义（保持原来的「更新到 vX」），失败时由归类文案兜底。
// 绝不把拿不准当成兼容，也绝不因为拿不准就挡住一个真实可用的动作。

/** 运行中的 dsh 版本（门禁比较的基准，去掉可能存在的 v 前缀）；探测不到给空串。 */
function runningDshVersion() {
  const v = (envReport && envReport.dsh && envReport.dsh.version) || ''
  return String(v).replace(/^v/u, '')
}

/** profile 的精确版本豁免（带 mtime + TTL 缓存：状态推送很频繁，不能每次都读盘）。 */
const PROFILE_EXEMPTIONS_TTL_MS = 60 * 1000
let profileExemptionsCache = { key: '', at: 0, value: {} }
function profileVersionExemptions() {
  let mtime = 0
  try { mtime = fs.statSync(path.join(DSH_PROFILE_DIR, 'compatibility.json')).mtimeMs } catch { mtime = 0 }
  const key = String(mtime)
  if (profileExemptionsCache.key === key && Date.now() - profileExemptionsCache.at < PROFILE_EXEMPTIONS_TTL_MS) {
    return profileExemptionsCache.value
  }
  const value = pluginCompat.readProfileExemptions(DSH_PROFILE_DIR)
  profileExemptionsCache = { key, at: Date.now(), value }
  return value
}

/** 授权刚落盘时清一次缓存：卡片上的"需授权"必须立刻跟着变，不能等 TTL。 */
function invalidateProfileExemptions() {
  profileExemptionsCache = { key: '', at: 0, value: {} }
}

/**
 * 某个 npm 插件的目标版本在运行中的 dsh 下的门禁处境（纯查询）。
 * @param {string} npmName 包名
 * @param {string} targetVersion 即将安装/更新的精确版本
 * @returns {{state:'ok'|'exempt'|'gated'|'unknown', dshVersion:string, peers:Array<{name:string,range:string}>, reason:string}}
 */
function pluginGateVerdict(npmName, targetVersion) {
  const name = String(npmName || '')
  const target = String(targetVersion || '')
  const dshVersion = runningDshVersion()
  const cached = npmVersionCache.get(name) || {}
  const unknown = (reason) => ({ state: 'unknown', dshVersion, peers: [], reason })
  if (!dshVersion || !semver.valid(dshVersion)) return unknown('no-dsh-version')
  if (!target || cached.version !== target || (!cached.peerDependencies && !cached.engines)) return unknown('no-manifest')
  if (pluginCompat.isExempted(profileVersionExemptions(), name + '@' + target, dshVersion)) {
    return { state: 'exempt', dshVersion, peers: [], reason: 'exempted' }
  }
  const verdict = pluginCompat.evaluateManifestPeers({ peerDependencies: cached.peerDependencies, engines: cached.engines }, dshVersion)
  if (verdict.compatible) return { state: 'ok', dshVersion, peers: [], reason: 'compatible' }
  return { state: 'gated', dshVersion, peers: verdict.peers, reason: 'incompatible' }
}

/**
 * 门禁拒绝的原因（单行版 + 不满足的声明）：给卡片 tooltip 用，长尾不抢版面。
 */
function pluginGateReason(name, targetVersion, gate) {
  const g = gate || {}
  const peers = (g.peers || []).map((p) => '· ' + p.name + ' 声明 ' + p.range).join('\n')
  return [
    'DSH 在安装前按插件声明的 dsh peer 做精确版本门禁：' + name + '@' + targetVersion
      + ' 声明的范围里没有当前 dsh ' + (g.dshVersion || '') + '，所以直接拒绝安装。',
    peers ? '不满足的声明：\n' + peers : '',
  ].filter(Boolean).join('\n')
}

/**
 * 授权前的确认正文：说清"为什么被拒 / 授权的作用范围 / 接受的是什么风险"。
 * 授权是用户拍板的风险接受，不是安装细节 —— 所以这段文案必须出现在动手之前。
 */
function pluginGateConfirmBody(name, targetVersion, gate) {
  return [
    pluginGateReason(name, targetVersion, gate),
    '继续会先调用 dsh 自己的 allow-version，为「这一对精确版本」写入门禁豁免，再安装。',
    '授权等于接受作者标注的不兼容风险（可能崩溃或损坏数据），而且只对这一对版本生效：'
      + 'dsh 升级、或插件再发新版，都需要重新授权。',
  ].filter(Boolean).join('\n')
}

/**
 * 插件卡片的按钮形态（唯一来源，三类插件共用）：
 *   未安装 → 1 个按钮：安装
 *   已安装 → 2 个按钮：重新安装（有新版则「更新到 vX」）+ 卸载
 * 被版本门禁挡住时，按钮换成「授权并安装 / 授权并更新到 vX」：这时"先授权"是动作的一部分，
 * 按钮文案必须写出来 —— 否则界面上就只剩一个点了必然失败的按钮。
 * 需要真实启停语义的插件（手机连接）另有「启用」态，但已安装时的按钮数保持一致。
 */
function pluginCardActions(opts) {
  const o = opts || {}
  if (o.busy) return []
  const gated = o.gateState === 'gated'
  if (!o.installed) {
    return [gated
      ? { action: 'grant-install', label: '授权并安装', tone: 'primary', confirmTitle: '先授权再安装？', confirmBody: o.grantBody || '' }
      : { action: 'install', label: '安装', tone: 'primary' }]
  }
  const out = []
  if (o.outdated && o.latestVersion) {
    out.push(gated
      ? { action: 'grant-update', label: '授权并更新到 v' + o.latestVersion, tone: 'primary', confirmTitle: '先授权再更新？', confirmBody: o.grantBody || '' }
      : { action: 'update', label: '更新到 v' + o.latestVersion, tone: 'primary' })
  } else out.push({ action: 'reinstall', label: '重新安装', tone: 'default' })
  out.push({ action: o.uninstallAction || 'uninstall', label: '卸载', tone: 'danger', confirmTitle: o.uninstallTitle || ('卸载「' + (o.name || '') + '」？'), confirmBody: o.uninstallBody || '会重启 DSH 服务，正在运行的会话会中断；之后可在插件页重新安装。' })
  return out
}

function buildPluginCatalog(marketState, notes) {
  const noteOf = (id) => String((notes && notes[id]) || '')
  const m = marketState || {}
  // 动作忙态优先：它覆盖「停服务 → 改 profile → 重启服务」整段（market 自己的 busy 只到 pnpm 结束）
  const marketAct = String(pluginActionBusy.get('dshmarket') || '')
  const marketBusy = !!marketAct || m.busy === 'installing' || m.busy === 'uninstalling'

  // 「未生效」优先于「已开启 / 已安装」这类清单态：后者读的是 profile 文件，前者是运行中的真相。
  // DSH 对「bundle 被跳过 / 行没激活」只写 stderr、服务照常就绪，于是市场会一直说"重启后生效"，
  // 而重启永远不会改变它 —— 界面上必须有一条与之对应的文案（证据解析见 plugin-activation.js）。
  const unresolvedStatus = (packageName, status) => {
    const issue = activationIssueOf(packageName)
    if (!issue || status.tone === 'busy' || status.tone === 'error') return status
    return { label: '未生效', tone: 'warn', title: pluginActivation.activationIssueHint(issue) }
  }
  const activationText = (packageName) => {
    const issue = activationIssueOf(packageName)
    return issue ? pluginActivation.describeActivationIssue(issue) : ''
  }

  const versionErrorOf = (key) => (typeof npmVersionErrors !== 'undefined' && npmVersionErrors && typeof npmVersionErrors.get === 'function')
    ? (npmVersionErrors.get(key) || '')
    : ''
  const marketInstalledVer = m.installedPackageVersion || cleanInstalledVersion(m.version)
  const marketLatest = (npmVersionCache.get(market.PLUGIN_NAME) || {}).version || ''
  const marketOutdated = !!(m.installed && marketInstalledVer && marketLatest)
    && (semver.valid(marketInstalledVer) && semver.valid(marketLatest)
      ? semver.lt(marketInstalledVer, marketLatest)
      : marketInstalledVer !== marketLatest)
  const marketGate = pluginGateVerdict(market.PLUGIN_NAME, marketLatest)
  const marketGated = marketGate.state === 'gated'
  const marketDisabled = !!m.installed && pluginSwitch.isDisabled(market.PLUGIN_NAME)
  const marketToggle = !!m.installed && pluginSwitch.canToggle(market.PLUGIN_NAME)
  const marketStatus = unresolvedStatus(market.PLUGIN_NAME, marketBusy
    ? { label: marketAct ? pluginBusyLabel(marketAct) : (m.busy === 'installing' ? '安装中…' : '卸载中…'), tone: 'busy' }
    : (m.error
      ? { label: '操作失败', tone: 'error' }
      : (m.installed
        ? (marketDisabled ? { label: '已关闭', tone: 'muted' } : (marketOutdated ? { label: '可更新', tone: 'warn' } : { label: marketToggle ? '已启用' : '已安装', tone: 'ok' }))
        : { label: '未安装', tone: 'muted' })))
  if (marketGated && marketStatus && !marketStatus.title) marketStatus.title = pluginGateReason('插件市场', marketLatest, marketGate)
  const marketActions = pluginCardActions({
    busy: marketBusy,
    installed: !!m.installed,
    outdated: marketOutdated,
    latestVersion: marketLatest,
    name: '插件市场',
    gateState: marketGate.state,
    grantBody: marketGated ? pluginGateConfirmBody('插件市场', marketLatest, marketGate) : '',
    uninstallTitle: '卸载插件市场？',
    uninstallBody: '会重启 DSH 服务，正在运行的会话会中断；之后可随时重新安装。',
  })

  // 推荐插件（npm 分发）——卡片完全数据驱动，新增插件只需改 MANAGED_NPM_PLUGINS。
  // officialDsh 一旦进入 DSH 安装依赖（官方内置）：整张卡片从列表消失（pluginInventoryCards 的 known 仍含它，
  // 所以也不会落进「Profile 中的其他插件」），启停交给 DSH 自己的插件页，计数与筛选自然按可见卡片算。
  const npmEntries = MANAGED_NPM_PLUGINS.filter((d) => !(d.officialDsh && officialDshBundleInfo(d.npm))).map((d) => {
    const raw = market.getState(d.npm)
    const dshVersion = d.officialDsh ? runningDshVersion() : ''
    // 实际装的版本优先（node_modules）；读不到再退回把依赖范围里的版本号抠出来
    const installedVersion = raw.installedPackageVersion || cleanInstalledVersion(raw.version)
    const cachedLatest = (npmVersionCache.get(d.npm) || {}).version || ''
    // 官方同版本包的「目标版本」必须与当前 DSH 一致：DSH 刚升完级而缓存还是旧版时宁可暂不显示，也不拿旧目标去装。
    const latest = d.officialDsh ? (dshVersion && cachedLatest === dshVersion ? cachedLatest : '') : cachedLatest
    // 动作忙态（覆盖到服务重启结束）优先于 market 自己的 busy（只覆盖 pnpm 那段）
    const act = String(pluginActionBusy.get(d.id) || '')
    const busy = act || raw.busy || ''
    const busyText = act ? pluginBusyLabel(act) : (raw.busy === 'installing' ? '安装中…' : '卸载中…')
    const outdated = !!(raw.installed && installedVersion && latest)
      && (d.officialDsh
        ? installedVersion !== latest
        : (semver.valid(installedVersion) && semver.valid(latest)
          ? semver.lt(installedVersion, latest)
          : installedVersion !== latest))
    const disabled = !!raw.installed && pluginSwitch.isDisabled(d.npm)
    const toggle = !!raw.installed && pluginSwitch.canToggle(d.npm)
    // 门禁预判：判的是"即将装的那一版"（latest）在运行中的 dsh 下会不会被拒。
    // 判不了（unknown）就照旧给「更新到 vX」——不能用"拿不准"挡住真实可用的动作。
    const gate = pluginGateVerdict(d.npm, latest)
    const gated = gate.state === 'gated'
    const status = unresolvedStatus(d.npm, busy
      ? { label: busyText, tone: 'busy' }
      : (raw.error
        ? { label: '操作失败', tone: 'error' }
        : (raw.installed
          ? (disabled ? { label: '已关闭', tone: 'muted' } : (outdated ? { label: '可更新', tone: 'warn' } : { label: toggle ? '已启用' : '已安装', tone: 'ok' }))
          : { label: '未安装', tone: 'muted' })))
    // 状态胶囊说状态，被门禁挡住这件事退到 tooltip（版面留给下面那行"需授权…"）
    if (gated && status && !status.title) status.title = pluginGateReason(d.name, latest, gate)
    const actions = pluginCardActions({
      busy,
      installed: !!raw.installed,
      outdated,
      latestVersion: latest,
      name: d.name,
      gateState: gate.state,
      grantBody: gated ? pluginGateConfirmBody(d.name, latest, gate) : '',
    })
    // 自动安装是否仍然生效（用户手动卸载过就不再自动装回）：卡片字段与标签文案共用这一份判断
    const autoOn = !!(d.autoInstall && !pluginAutoDeclined(d.id) && pluginSetupSelected(d.id) && Config.pluginSetupChoice !== 'skip' && Config.pluginSetupChoice !== 'pending')
    return {
      note: noteOf(d.id),
      id: d.id,
      order: d.order,
      // 预装集合的成员（注册表声明 autoInstall）：页面上排在手插件前面。
      // 用注册表意图而不是运行时的 autoInstall —— 用户卸载/关闭某个预装插件后，列表不该跟着重排。
      preset: !!d.autoInstall,
      name: d.name,
      subtitle: d.subtitle,
      description: d.description,
      icon: d.icon,
      category: d.category,
      sourceLabel: 'npm 官方源',
      repo: pluginRepoOf(d.id),
      installed: !!raw.installed,
      enabled: !!raw.installed && !disabled,
      version: installedVersion, // 展示真实版本，不展示 ^1.2.6 这种依赖范围
      latestVersion: latest,
      outdated,
      versionCheckError: versionErrorOf(d.officialDsh && dshVersion ? d.npm + '@' + dshVersion : d.npm),
      // 门禁预判结果（只读）：state='gated' 时界面必须写"需授权…"，不能承诺点一下就更新好。
      // peers 只带不满足的那几条，用于 tooltip 与确认正文。
      gate: {
        state: gate.state,
        dshVersion: gate.dshVersion,
        targetVersion: latest,
        peers: gate.peers || [],
      },
      payloadReady: true,
      busy: busy || '',
      error: raw.error || '',
      activation: activationText(d.npm),
      lastChange: pluginReceiptText(raw),
      autoInstall: autoOn,
      // 官方实验包（officialDsh）即使误留 official 标记也不挂「官方推荐」
      tags: pluginTagsOf({ preset: !!d.autoInstall, official: !d.officialDsh && !!d.official, autoInstall: autoOn }),
      toggleAction: toggle ? 'toggle' : '', // 装/卸走下方按钮；开关走 user patch layer 的真实启停
      status,
      actions,
    }
  })

  return [
    {
            note: noteOf('dshmarket'),
      id: 'dshmarket',
      order: 10,
      preset: true, // 默认开启（随启动器代装）
      name: '插件市场',
      subtitle: 'dshmarket',
      description: '在 DSH 内浏览、安装和管理可视化插件，是后续插件分发的主要入口。',
      icon: '🧩',
      category: '发现与管理',
      sourceLabel: 'npm 官方源',
      repo: pluginRepoOf('dshmarket'),
      installed: !!m.installed,
      enabled: !!m.installed && !marketDisabled,
      version: marketInstalledVer || m.version || '',
      latestVersion: marketLatest,
      outdated: marketOutdated,
      versionCheckError: versionErrorOf(market.PLUGIN_NAME),
      gate: {
        state: marketGate.state,
        dshVersion: marketGate.dshVersion,
        targetVersion: marketLatest,
        peers: marketGate.peers || [],
      },
      payloadReady: true,
      busy: marketAct || m.busy || '', // 动作忙态覆盖到重启结束（旧实现只写 m.busy，动作期间开关仍可点）
      error: m.error || '',
      activation: activationText(market.PLUGIN_NAME),
      lastChange: pluginReceiptText(m),
      autoInstall: (!Config.pluginMarketDeclined && pluginSetupSelected('dshmarket') && Config.pluginSetupChoice !== 'skip' && Config.pluginSetupChoice !== 'pending'),
      tags: pluginTagsOf({
        preset: true, // 随启动器代装
        official: true, // DeepSeek 官方推荐
        autoInstall: (!Config.pluginMarketDeclined && pluginSetupSelected('dshmarket') && Config.pluginSetupChoice !== 'skip' && Config.pluginSetupChoice !== 'pending'),
        offLabel: '不自动安装',
      }),
      toggleAction: marketToggle ? 'toggle' : '',
      status: marketStatus,
      actions: marketActions,
    },
    ...npmEntries,
    // Profile 里真实存在、但不在上面的注册表里的插件（见 pluginInventoryCards）。
    // 放在最后：它们是"其余"，但**必须在页面上**——能导致启动失败的正是 profile 里的任意一个包。
    ...pluginInventoryCards(),
    // 排序契约：**已安装的一律排前面**（主键，与右上角「N 个已安装」同一个口径：都按 installed 字段算），
    // 其次才是预装集合（插件市场、手机连接 + 注册表声明 autoInstall 的那批）排在手动安装的前面，
    // 同组内按注册表的 order。未安装的卡片一律沉到底部，不会插在已安装的中间。
  ].sort((a, z) => (a.installed === z.installed
    ? (a.preset === z.preset ? a.order - z.order : (a.preset ? -1 : 1))
    : (a.installed ? -1 : 1)))
}

// ---------- 通知 ----------
// 同标题 + 同内容在窗口期内只弹一次：崩溃循环/反复重启时不再刷屏（日志仍逐条留证，含被抑制的记录）
const NOTIFY_DEDUPE_MS = 30000
const recentNotifies = new Map()

// category ∈ 'service' | 'recovery' | 'update' | undefined（undefined = 不分类，始终提醒，仍受总开关约束）
function notify(title, message, url, category) {
  if (!notifyPolicy.categoryEnabled(Config, category)) {
    log(`[notify] suppressed by ${category ? category + ' category' : 'master'} switch: ${title}: ${message}`)
    return
  }
  const key = title + '\u0000' + message
  const now = Date.now()
  const last = recentNotifies.get(key) || 0
  if (now - last < NOTIFY_DEDUPE_MS) {
    log(`[notify] suppressed duplicate within ${Math.round(NOTIFY_DEDUPE_MS / 1000)}s: ${title}: ${message}`)
    return
  }
  recentNotifies.set(key, now)
  if (recentNotifies.size > 64) { // 长期运行不积累：顺手清掉已过期项
    for (const [k, t] of recentNotifies) if (now - t >= NOTIFY_DEDUPE_MS) recentNotifies.delete(k)
  }
  if (SELF_TEST) { log('[notify] ' + title + ': ' + message); return } // 自检不弹真实通知
  try {
    if (Notification.isSupported()) {
      const n = new Notification({
        title,
        body: message,
        icon: IconNormal && !IconNormal.isEmpty() ? IconNormal : undefined,
      })
      n.on('click', () => openDshOrConsole())
      n.show()
    } else {
      log(`[notify] ${title}: ${message}`)
    }
  } catch (err) { log('notification failed: ' + err.message) }
}

function notifyStartResult(ok) {
  // 就绪/接管 = 恢复类；启动失败/被占端口/环境未就绪 = 服务异常类
  if (ok && server.owned()) notify('DeepSeek Harness', `服务已就绪：${WEB_URL}`, undefined, 'recovery')
  else if (ok && server.claimed()) notify('DeepSeek Harness', `服务已自行重启并由启动器接管（PID ${server.displayPid()}），不影响正在运行的会话`, undefined, 'recovery')
  else if (ok) notify('DeepSeek Harness', `检测到已在运行的服务（PID ${server.displayPid()}），已接管`, undefined, 'recovery')
  else if (server.blockedReason) notify('DeepSeek Harness', server.blockedReason + '（DSHL 控制台已打开，可一键切换）', undefined, 'service')
  else if (envReady()) {
    // 有原因就写进通知：用户不必先学会"打开控制台看日志"才知道出了什么事（那些日志还不一定有原因）
    const why = lastBootFailureInfo && lastBootFailureInfo.reason ? lastBootFailureInfo.reason : ''
    notify('DeepSeek Harness', why
      ? `服务启动失败：${why}。DSHL 控制台「日志与反馈」可查看服务日志`
      : '服务启动失败，请打开 DSHL 控制台查看日志', undefined, 'service')
  }
  else notify('DeepSeek Harness', '运行环境未就绪，请打开 DSHL 控制台一键安装', undefined, 'service')
}

// 统一启动入口：控制台按钮 / 托盘菜单 / 启动时共用。
// 返回 true = 服务确实在跑（自己拉起或接管外部实例）；false = 未就绪/环境未就绪/启动失败。
// 调用方（尤其 dsh-update 的"更新后校验"）必须依赖返回值判定，而不是 try/catch——本函数不抛错。
async function handleStart(allowDuringUpdate = false) {
  // 停止过程中点"启动"：直接拒绝（否则会在旧进程还没退干净时再 spawn 一个）
  if (serviceStopping()) {
    log('handleStart ignored (stop in progress)')
    return false
  }
  // 服务每次真正起来都代表 DSH 重新加载了 profile：挂起的插件变更随之生效
  clearPendingPluginRestart()
  markLoadingProgress('env') // 说明页步骤：检查运行环境
  if (!envReport) {
    try { envReport = await envDetect.detectEnv(false) } catch { /* 保持 null */ }
  }
  // 强制迁移闸门：本版本要求 Node.js 26 LTS；没升级就不启动服务（通知只发一次，别反复打扰）
  const gate = nodeGateState()
  if (gate.needed) {
    startWhenReady = true
    // 只在本次运行里记一次：自动重启/补启动会反复走到这里，逐次打点会把日志刷爆
    if (!nodeGateLogged) {
      nodeGateLogged = true
      log(`node gate: 拦住启动 —— 当前 Node.js v${gate.current}，要求 ${gate.targetMajor} LTS`)
    }
    if (!SELF_TEST) {
      // 控制台已经开着（闸门页是覆盖层）就别再抢一次焦点
      if (!consoleIsOpen()) showConsolePage('main')
      if (!nodeGateNotified) {
        nodeGateNotified = true
        notify('DeepSeek Harness', `本版本要求先把 Node.js 升到 ${gate.targetMajor} LTS（当前 v${gate.current}），控制台已打开`, undefined, 'service')
      }
    }
    broadcastState()
    return false
  }

  if (!envReady()) {
    startWhenReady = true
    log('environment not ready, start skipped（控制台"运行环境"页可一键安装；就绪后自动补启动）')
    notifyStartResult(false) // 让用户看得见：原来这条路径只有日志，控制台上"点了没反应"
    broadcastState()
    return false
  }
  startWhenReady = false
  const ok = await startServer(0, allowDuringUpdate)
  notifyStartResult(ok)
  if (ok) refreshWebUiOnReady()
  else if (server.blockedReason && !SELF_TEST) showConsolePage('main') // 端口被其他程序占用：自动打开控制台（警示卡 + 一键换端口）
  broadcastState()
  return !!ok
}

// 一键换端口（控制台警示卡 / WebUI 端口冲突说明页共用）：保存建议端口并立即尝试启动
async function switchToSuggestedPort(port) {
  const p = Number(port)
  if (!Number.isInteger(p) || p < 1024 || p > 65535) return false
  if (server.suggestedPort && p !== server.suggestedPort) return false // 只接受当前建议的端口
  Config.port = p
  saveConfig()
  applyRuntimePort()
  server.blockedReason = ''
  server.suggestedPort = 0
  webLoadTabs('start')
  await handleStart()
  if (!server.running()) void refreshWebUiPhase()
  broadcastState()
  if (server.running() && consoleIsOpen()) hideConsole()
  return true
}

// 控制台「启动服务」的结构化结果：控制台据此跳页/提示（环境未就绪时不再静默无反应）
async function startForConsole() {
  const ok = await handleStart()
  if (ok) {
    if (consoleIsOpen()) hideConsole()
    return { ok: true, reason: '' }
  }
  if (!envReady()) return { ok: false, reason: 'env-not-ready' }
  if (server.blockedReason) return { ok: false, reason: 'blocked', error: server.blockedReason }
  return { ok: false, reason: 'start-failed' }
}

// 统一"打开"入口：环境未就绪或端口被占用 → 打开 DSHL 控制台（一键安装/一键换端口入口）；否则 → 独立窗口
// 控制台「重启 DSH」/ 恢复页「重启服务」共用入口：停服务 → 起服务 → 刷新独立窗口（等价窗口左上角 ↻）。
// 服务本来就没在跑时退化为单纯启动；环境未就绪时连停都不停（旧服务还能用，比"停了起不来"好）。
// 动作序列与「插件市场变更生效」（applyPluginChange）同源，差别只在说明页文案。
async function restartDshForConsole() {
  if (serviceStopping()) return { ok: false, reason: 'busy' } // 停止流程在跑：不叠加第二条流程
  if (!envReport) {
    try { envReport = await envDetect.detectEnv(false) } catch { /* 保持 null */ }
  }
  if (!envReady()) return { ok: false, reason: 'env-not-ready' }
  if (server.running() || server.settling) {
    webLoadTabs('restartManual') // 停止期间页面必然失联：先切说明页，给"正在重启"的明确反馈
    if ((await stopServer()) === false) return { ok: false, reason: 'busy' }
  }
  const ok = await handleStart()
  if (!ok) {
    if (!SELF_TEST) void refreshWebUiPhase() // 说明页切到实际状态（未启动/端口被占/启动失败）
    broadcastState()
    if (server.blockedReason) return { ok: false, reason: 'blocked', error: server.blockedReason }
    return { ok: false, reason: 'start-failed' }
  }
  // 最后一步 = 独立窗口左上角 ↻（force：说明页与旧会话页统一换成本轮 token 的真实地址）
  refreshWebUiOnReady(true)
  broadcastState()
  if (consoleIsOpen()) hideConsole()
  return { ok: true, reason: '' }
}

// 统一"打开"入口：环境未就绪或端口被占用 → 打开控制台（一键安装/一键换端口入口）；否则 → 独立窗口
function openDshOrConsole() {
  // 闸门开启时服务本来就起不来：把控制台的闸门页推到前台，别把用户丢到离线页
  if (nodeGateState().needed) { showConsolePage('main'); return }
  // 启动首探尚未落定（envReport 仍为 null）：只唤起主窗口展示加载页，避免把"探测中"误判成"环境未就绪"弹环境页
  if (startupBootstrapInFlight && !envReport) { openWebUi({ loading: true, loadingReason: 'start' }); return }
  // 正在安装预装插件时服务暂缓启动：落回向导进度屏，让用户看到实时进度而不是离线说明页
  if ((typeof pluginSetup !== 'undefined' && pluginSetup.running) || (typeof pluginSetupMeta !== 'undefined' && pluginSetupMeta.preparing)) {
    showConsolePage('wizard')
    return
  }
  if (envReady() && !server.blockedReason) openWebUi({ hideConsole: true })
  else showConsolePage(server.blockedReason ? 'main' : (firstRun ? 'wizard' : 'env'))
}

// ---------- 托盘 ----------
let tray = null
let trayRebuildTimer = null

// 菜单里的状态行（与服务状态行同源，避免两处判定漂移）
function trayStatusLabel() {
  const phase = servicePhase()
  if (phase === 'stopping') return '服务：正在停止…'
  if (phase === 'starting') return '服务：启动中…'
  if (phase === 'restarting') return '服务：正在自动重启…'
  if (server.running() || (server.settling && phase === 'ready')) {
    const pid = server.displayPid()
    return `服务：运行中${pid ? `（PID ${pid}）` : ''}`
  }
  if (profileOpBusy()) return '服务：正在安装插件（暂缓启动）…'
  if (server.blockedReason) return '服务：已停止（端口被占用）'
  return autoRestartStopped ? '服务：已停止（自动恢复已停止）' : '服务：已停止'
}

// 更新相关行：按需出现（无对应状态时不显示，避免菜单噪音）
function trayUpdateItems() {
  const items = []
  try {
    const u = JSON.parse(updater.getState() || '{}')
    if (u.status === 'downloading') items.push({ label: `启动器更新：正在下载 ${u.percent || 0}%`, enabled: false })
    else if (u.status === 'downloaded' && u.latest) items.push({ label: `启动器 v${u.latest} 已就绪，点击安装`, click: () => { void updater.installNow() } })
  } catch { /* noop */ }
  try {
    const d = dshUpdater.getState() || {}
    if (d.status === 'available' && d.latest) items.push({ label: `DSH v${d.latest} 可用，点击更新`, click: () => { void dshUpdater.updateNow() } })
    else if (d.status === 'updating') items.push({ label: `DSH 更新中${d.latest ? ' v' + d.latest : ''}…`, enabled: false })
  } catch { /* noop */ }
  return items
}

function buildTrayMenu() {
  if (!tray) return
  const updates = trayUpdateItems()
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示 DSHL 控制台', click: () => showConsole() },
    { label: '打开 DeepSeek Harness', click: () => openDshOrConsole() },
    { type: 'separator' },
    { label: '服务与恢复…', click: () => showConsolePage('recovery') },
    { type: 'separator' },
    { label: trayStatusLabel(), enabled: false },
    ...updates,
    { type: 'separator' },
    { label: '退出', click: () => { void requestExit() } },
  ]))
  const status = trayStatusLabel().replace(/^服务：/, '')
  try { tray.setToolTip(`DSHL v${app.getVersion()} — ${status}${updates.length ? ' | ' + updates[0].label : ''}`) } catch { /* noop */ }
}

// 状态广播很频繁：重建节流 ≥1s，避免反复创建原生菜单
function scheduleTrayRebuild() {
  if (!tray) return
  if (trayRebuildTimer) return
  trayRebuildTimer = setTimeout(() => {
    trayRebuildTimer = null
    try { buildTrayMenu() } catch (err) { log('tray rebuild failed: ' + (err && err.message ? err.message : String(err))) }
  }, 1000)
}

function buildTray() {
  if (!IconNormal || IconNormal.isEmpty()) { log('tray icon missing, tray disabled'); return }
  tray = new Tray(IconNormal)
  tray.setToolTip('DeepSeek Harness Launcher')
  tray.on('click', () => openDshOrConsole()) // 环境未就绪时单击打开控制台（一键安装入口）
  buildTrayMenu()
}

// ---------- 闪烁（QQ/微信式：图标 ↔ 空白交替） ----------
// 语义（两条通道刻意分开）：
//   闪烁 = 「**未读**提醒」。用户已经在这个窗口上（有焦点）就不再闪；切过去/点托盘 → 立刻停。
//   系统通知 = 「异常告知」。**不**看焦点：服务崩溃这类事该说就说（见 notify）。
// 判据是**窗口焦点**，不是"窗口开没开"：窗口开着但被别的程序盖住、或最小化，用户并没有在看它，
// 提醒仍然该起作用（Windows 默认"点击聚焦"，鼠标移到窗口上不算获得焦点）。
// 停止路径有三条：托盘/打开动作（openWebUi 等）、窗口获得焦点、以及这里开始前的焦点判断。
let flashTimer = null
let flashOn = false

function startFlash() {
  // 集中在这里判断，而不是让每个调用点自己记得判断 —— 否则新增一个触发点就会漏（原来
  // 崩溃与更新两条路径都没判断，scanNotify 判断了，同一份语义有两个实现）。
  if (webUiFocused()) return
  if (!flashTimer) flashTimer = setInterval(onFlashTick, 600)
}

function stopFlash() {
  if (flashTimer) { clearInterval(flashTimer); flashTimer = null }
  if (flashOn) { flashOn = false; setTrayImage(IconNormal) }
}

function onFlashTick() {
  flashOn = !flashOn
  setTrayImage(flashOn ? IconBlank : IconNormal)
}

// ---------- 开机自启（Electron 原生：Windows Run 注册表项名 = AppUserModelID；macOS 系统登录项） ----------
// 注意：Windows 上 getLoginItemSettings 是把注册表里存的命令行与"当前进程命令行"做比较，
// 本工具经 vbs 以 `electron.exe .` 启动，argv 是 "." 与注册表存的绝对路径对不上 → 永远判 false。
// 因此读写都显式传同一组 path/args，比较两端一致，开关才可靠。
function autostartEnabled() {
  try {
    if (IS_WIN && !app.isPackaged) {
      return app.getLoginItemSettings({ path: process.execPath, args: [app.getAppPath()] }).openAtLogin
    }
    return app.getLoginItemSettings().openAtLogin
  } catch { return false }
}

function setAutostart(enabled) {
  try {
    const opts = { openAtLogin: enabled }
    // 开发模式必须显式给出可执行文件与参数，否则 Windows 上无法正确匹配/删除注册表项
    if (!app.isPackaged) { opts.path = process.execPath; opts.args = [app.getAppPath()] }
    app.setLoginItemSettings(opts)
    log('autostart ' + (enabled ? 'enabled' : 'disabled'))
  } catch (err) { log('autostart failed: ' + err.message) }
}

// 迁移：删除旧 C# 版"启动"文件夹快捷方式；清理历史身份的旧注册表项（com.dsh.tray / com.dsh.launcher）。
// 注意：Electron 按 AppUserModelID 匹配注册表项，身份改名为 com.dshl.launcher 后旧项成为 API 无法清除的孤儿，
// 必须手动清一次；若旧项曾存在则保留"开机自启"意图（当前项缺失时重建）。
// 仅打包版执行：dev 模式误删/误写自启项会把用户的开机自启改写成 dev electron 路径。
function migrateLegacyAutostart() {
  if (!IS_WIN || SELF_TEST) return
  if (!app.isPackaged) { log('dev mode: skip legacy autostart migration'); return }
  try {
    const lnk = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', 'dsh-tray.lnk') // 旧 C# 版遗留的自启快捷方式文件名，仅用于清理
    if (fs.existsSync(lnk)) { fs.unlinkSync(lnk); log('removed legacy C# autostart shortcut (dsh-tray.lnk)') }
  } catch { /* noop */ }
  let had = false
  for (const name of ['com.dsh.tray', 'com.dsh.launcher']) {
    try {
      execFileSync('reg', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', name, '/f'], { windowsHide: true, stdio: 'ignore', timeout: 8000 })
      had = true
      log('removed legacy autostart registry value: ' + name)
    } catch { /* 不存在则无需处理 */ }
  }
  if (had && !autostartEnabled()) setAutostart(true)
}

// ---------- DSHL 控制台（唯一窗口内的全页覆盖视图） ----------
let reallyExit = false
let ownsLauncherInstance = false

// DeepSeek Harness 独立窗口默认尺寸：
// 高 = 0.8 × 物理分辨率高（物理 = 逻辑 × 系统缩放，即窗口参数直接用 0.8 × 逻辑高）
// 宽:高 = 3:2（宽 = 高 × 1.5）；屏幕居中
function defaultWebSize() {
  try {
    const d = screen.getPrimaryDisplay()
    let h = Math.round(d.size.height * 0.8)
    const maxH = Math.max(480, d.workAreaSize.height - 48)
    if (h > maxH) h = maxH
    return [Math.round(h * 1.5), h]
  } catch { return [1728, 1152] }
}

function consoleIsOpen() {
  return !!(consoleSurfaceHandle && consoleSurfaceHandle.isOpen())
}

// 「用户又看到控制台了」：通知渲染层按当前页重新校准数据（插件页要重读磁盘状态 + 补查 npm 最新版）。
// 只靠 state 推送不够 —— alt-tab 回到窗口不走 showConsole，fs.watch 也可能漏事件。
let consoleVisibleNotifiedAt = 0
function notifyConsoleVisible() {
  if (!consoleIsOpen() || !consoleSurfaceHandle) return
  const now = Date.now()
  if (now - consoleVisibleNotifiedAt < 250) return
  consoleVisibleNotifiedAt = now
  try { consoleSurfaceHandle.send('console:visibility', JSON.stringify({ visible: true, at: now })) } catch { /* noop */ }
}

// 打开控制台；窗口尚未创建时由 openWebUi 一次性完成“窗口 + 控制台”创建，避免递归。
function showConsole(page) {
  stopFlash()
  if (!webWin || webWin.isDestroyed()) {
    openWebUi({ console: true, consolePage: page || 'main', loading: true, loadingReason: reasonForPhase(servicePhase()) })
    return
  }
  if (webWin.isMinimized()) webWin.restore()
  try { webWin.show(); webWin.focus(); webWin.moveTop() } catch { /* noop */ }
  if (consoleSurfaceHandle) consoleSurfaceHandle.show(page || '')
  pushUpdateState()
  webLayout()
  pushConsoleThemeToShell() // 切到控制台：顶栏改用控制台自己的主题色/导航宽度
  broadcastState()
  if (!page) notifyConsoleVisible()
}

function hideConsole() {
  if (consoleSurfaceHandle) consoleSurfaceHandle.hide()
  if (consoleSurfaceHandle) {
    try { consoleSurfaceHandle.send('console:visibility', JSON.stringify({ visible: false })) } catch { /* noop */ }
  }
  // 控制台隐藏后重置节流时间：250ms 内立刻重新打开时，visible=true 必须能发出去（否则渲染层停在不可见，15s 轮询不走）
  consoleVisibleNotifiedAt = 0
  webLayout()
  pushDshThemeTokensToShell() // 切回 DSH：顶栏恢复用 DSH 页面最近一次采到的主题
  const active = webTabs.find((t) => t.id === webActiveId)
  const wc = active && active.view && active.view.webContents
  if (wc && !wc.isDestroyed()) { try { wc.focus() } catch { /* noop */ } }
  webPushState()
}

function showConsolePage(page) {
  const target = String(page || 'main')
  showConsole(target)
  if (consoleSurfaceHandle) consoleSurfaceHandle.pushPage(target)
}

function toggleConsole(page) {
  if (consoleIsOpen()) hideConsole()
  else showConsole(page)
}

// ---------- 更新窗口（导航栏「有更新」按钮 → 独立窗口；双击逻辑与托盘一致） ----------
function updateStateSnapshot() {
  let launcher = {}
  let dsh = {}
  try { launcher = JSON.parse(updater.getState() || '{}') } catch { /* noop */ }
  try { dsh = dshUpdater.getState() || {} } catch { /* noop */ }
  return {
    // 与控制台/说明页同一口径：更新窗口内容区跟随最近解析出的 DSH 明暗，不回落系统配色
    theme: dshResolvedTheme(),
    launcher: {
      current: launcher.current || app.getVersion(),
      latest: launcher.latest || '',
      status: launcher.status || 'idle',
      percent: launcher.percent || 0,
      error: launcher.error || '',
      // 失败分类与「手动下载」指引：更新窗口据此把失败原因说清并给出可执行动作
      errorKind: launcher.errorKind || '',
      errorHint: launcher.errorHint || '',
    },
    zoom: Config.consoleZoom,
    dsh: {
      current: (envReport && envReport.dsh && envReport.dsh.version) || '',
      latest: dsh.latest || '',
      status: dsh.status || 'idle',
      kind: dsh.kind || (envReport && envReport.dsh && envReport.dsh.kind) || '',
      channel: dsh.channel || '',
      latestTag: dsh.latestTag || '',
      pluginCompat: dshPluginCompat(),
      error: dsh.error || '',
      // 就绪程度决定"点击后大概多久"（更新窗口与控制台 tooltip 共用同一份口径）
      prewarmed: !!dsh.prewarmed,
      staged: !!dsh.staged,
      // 预装探测已证明该目标版本自身跑不起来：界面不再提供更新按钮（见 dsh-update.js 的 stageBlock）
      targetBroken: dsh.targetBroken === true,
      targetBrokenDetail: dsh.targetBrokenDetail || '',
      // 因目标版本要求更高 Node 而被拦下：按钮改为"打开运行环境"，不重复无效更新
      nodeBlocked: dsh.nodeBlocked === true,
      // 环境页当前是否真的存在可执行的 Node 升级入口（nvm/Scoop/自定义 nodePath 时为 false）：
      // 为 false 时界面不能承诺"去环境页升级"，否则就是把用户导向一个没有按钮的页面。
      nodeUpgradeAvailable: !!(envReport && envReport.nodeUpgrade),
      // 更新进度：UI 只画"第几步 / 共几步 + 已用时间"，不在安装阶段伪造百分比
      phase: dsh.phase || '',
      phaseIndex: Number.isInteger(dsh.phaseIndex) ? dsh.phaseIndex : 0,
      phaseCount: Number.isInteger(dsh.phaseCount) ? dsh.phaseCount : 0,
      phaseDetail: dsh.phaseDetail || '',
      startedAt: Number(dsh.startedAt) || 0,
    },
  }
}

function updateWindowIsOpen() {
  return !!(updateWindowHandle && updateWindowHandle.isOpen())
}

/** 打开（或聚焦）更新窗口；页面内容与按钮状态全部由 update-window.js 自行渲染。 */
function showUpdateWindow() {
  stopFlash()
  if (!updateWindowHandle) {
    updateWindowHandle = createUpdateWindow({
      htmlPath: path.join(WWWROOT, 'update.html'),
      preloadPath: path.join(__dirname, 'preload.js'),
      icon: path.join(ASSETS_DIR, 'ds.ico'),
      initialTheme: dshResolvedTheme(),
      onError: (err) => log('update window: ' + ((err && err.message) || String(err))),
      // 更新窗口是独立 BrowserWindow：聚焦它同样算"用户已经看到提醒"
      onWebContents: (_wc, win) => { win.on('focus', () => stopFlash()) },
      onClosed: () => {
        updateWindowHandle = null
        webPushState()
      },
    })
  }
  updateWindowHandle.show()
  pushUpdateState()
  // 窗口刚创建时页面还在加载，首帧可能拿到空状态；加载完成后补推一次，保证一打开就有版本号
  // 同时为更新窗口挂齐本地导航守卫、外链拦截、右键菜单与缩放同步（只挂一次）。
  const target = updateWindowHandle.window()
  if (target) {
    const wc = target.webContents
    if (!wc.__dshlUpdateHardened) {
      wc.__dshlUpdateHardened = true
      guardChromeNavigation(wc, 'update')
      attachContextMenu(wc)
      try {
        wc.setWindowOpenHandler(({ url }) => {
          if (/^https?:\/\//i.test(String(url || ''))) {
            try { void shell.openExternal(url) } catch { /* noop */ }
          }
          return { action: 'deny' }
        })
      } catch { /* noop */ }
      wc.on('did-finish-load', () => {
        try { wc.setZoomFactor(Config.consoleZoom / 100) } catch { /* noop */ }
      })
    }
    const onceReady = () => {
      setTimeout(() => pushUpdateState(), 120)
    }
    try {
      if (wc.isLoading()) wc.once('did-finish-load', onceReady)
      else onceReady()
    } catch { /* noop */ }
  }
}

function pushUpdateState() {
  if (updateWindowHandle) updateWindowHandle.send('dsh:update', JSON.stringify(updateStateSnapshot()))
}

// ---------- DeepSeek Harness 窗口（Edge 式原生分屏：WebContentsView 由主进程挂载定位，无 DOM 搬移、零闪烁） ----------
// 标题栏基准高度：对齐官方 Windows titlebar 的 40px（--dsh-windows-titlebar-height，100% 时）；
// 实际高度按当前可见页面的缩放（webZoom / consoleZoom）等比放大，见 webTitlebarHeight()，与 browser.css 的 --dshl-bar-h 一致。
const WEB_TAB_H = 40
const WEB_DIVIDER_W = 5

let webWin = null
let webTabs = []        // { id, view(WebContentsView), title }
// 本次启动是否已经做过"服务就绪后的首次强制重载"：启动时窗口可能先恢复了旧地址
// （服务还没起），页面会停在 DSH 的 Host 配对/鉴权页；它不是空白页，常规 refresh 会跳过。
let webInitialReadyReloaded = false
let webActiveId = null
let webRightId = null
let webSplitOn = false
let webSplitRatio = 0.5
let webFocusedId = null
let webSeq = 0

// 空白页检测：加载失败后 Electron 显示的是空文档（title 空、body 空）
function isPageBlank(wc) {
  try {
    return wc.executeJavaScript(
      "document.title === '' || !document.body || document.body.innerHTML.length < 10",
    ).catch(() => true)
  } catch { return Promise.resolve(true) }
}

// 缩放调整时在指定视图中央显示半透明缩放值（末次调整 1 秒后淡出）
function showWebZoomOverlay(wc) {
  if (!wc || wc.isDestroyed()) return
  const pct = Math.round(wc.getZoomFactor() * 100)
  const js = `(function(){
    var el = document.getElementById('__dshZoomOverlay');
    if (!el) {
      el = document.createElement('div');
      el.id = '__dshZoomOverlay';
      el.style.cssText = 'position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:2147483647;background:rgba(15,17,21,0.62);color:#ffffff;font:500 28px/1.4 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;padding:10px 22px;border-radius:14px;pointer-events:none;opacity:0;transition:opacity 150ms ease;';
      document.documentElement.appendChild(el);
    }
    el.textContent = '${pct}%';
    el.style.opacity = '1';
    clearTimeout(el.__dshZoomTimer);
    el.__dshZoomTimer = setTimeout(function(){ el.style.opacity = '0'; }, 1000);
  })()`
  wc.executeJavaScript(js).catch(() => { /* 页面未就绪时静默 */ })
}

// 界面缩放（唯一缩放设置）：同一比例同时作用于控制台（CSS zoom，经 state.zoom 下发）
// 与所有 DSH 页面视图（zoomFactor），并落盘持久化。范围 50–200，与滑块一致。
function applyUiZoom(z, overlayWc) {
  const n = Math.round(Number(z))
  if (!Number.isFinite(n)) return Config.consoleZoom
  const pct = Math.min(200, Math.max(50, n))
  Config.consoleZoom = pct
  Config.webZoom = pct
  pushDshThemeTokensToShell() // 页面 zoom 改了：侧栏边界按新比例重发
  let first = null
  for (const t of webTabs) {
    const wc = t.view.webContents
    if (wc.isDestroyed()) continue
    try { wc.setZoomFactor(pct / 100) } catch { /* noop */ }
    if (!first) first = wc
  }
  const updWin = updateWindowHandle && updateWindowHandle.window()
  if (updWin && !updWin.isDestroyed()) {
    try { updWin.webContents.setZoomFactor(pct / 100) } catch { /* noop */ }
  }
  const consoleWc = consoleIsOpen() && consoleSurfaceHandle && consoleSurfaceHandle.view() && consoleSurfaceHandle.view().webContents
  showWebZoomOverlay(overlayWc || consoleWc || first)
  webLayout() // 标题栏高度跟当前可见侧（同值）同比放大/缩小
  saveConfig() // 用户设置持久化：重启后仍保持该缩放
  return pct
}

// ---------- 右键编辑菜单（Electron 无默认右键菜单：为控制台、窗口壳与 WebUI 页面补齐 剪切/复制/粘贴/全选） ----------
// withDev=true（DSHL 控制台）：额外提供"打开开发者工具"与"刷新"，用于 UI 可视化调试
function attachContextMenu(wc, withDev) {
  wc.on('context-menu', (_event, params) => {
    const items = []
    const selectedText = params.selectionText && params.selectionText.trim() ? params.selectionText.trim() : ''
    if (selectedText) {
      items.push({
        label: '搜索',
        click: () => {
          const query = selectedText.slice(0, 500)
          const url = 'https://www.google.com/search?q=' + encodeURIComponent(query)
          try { void shell.openExternal(url).catch(() => { /* noop */ }) } catch { /* noop */ }
        },
      })
    }
    if (params.isEditable) {
      if (items.length) items.push({ type: 'separator' })
      items.push(
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { type: 'separator' },
        { role: 'selectAll', label: '全选' },
      )
    } else if (selectedText) {
      if (items.length) items.push({ type: 'separator' })
      items.push(
        { role: 'copy', label: '复制' },
        { type: 'separator' },
        { role: 'selectAll', label: '全选' },
      )
    }
    if (params.linkURL) {
      if (items.length) items.push({ type: 'separator' })
      items.push({ label: '复制链接地址', click: () => { try { clipboard.writeText(params.linkURL) } catch { /* noop */ } } })
    }
    if (withDev) {
      if (items.length) items.push({ type: 'separator' })
      items.push(
        {
          label: '打开开发者工具（调试UI）',
          click: () => { try { wc.openDevTools({ mode: 'detach' }) } catch { /* noop */ } },
        },
        { label: '刷新控制台', click: () => { try { wc.reload() } catch { /* noop */ } } },
      )
    }
    if (!items.length) return
    Menu.buildFromTemplate(items).popup({ window: BrowserWindow.fromWebContents(wc) })
  })
}

// ---------- 页面内查找（Ctrl+F） ----------
// 查找条注入当前页面，文本索引也在页面内分块建立；F3/F4 只查索引字符串，不再反复做全页 findInPage。
// 页面里的动作只走独立的 dsh:find 通道，不复用 browser:* 控制域（DSH 页面仍拿不到改端口/重启/关窗权限）。

function webFindTabByContents(wc) {
  return webTabs.find((t) => t.view && t.view.webContents === wc) || null
}

function webFindFocusedTab() {
  const id = webFocusedId || webActiveId
  return webTabs.find((t) => t.id === id) || null
}

function injectFindBar(tab, initialQuery) {
  const wc = tab && tab.view && tab.view.webContents
  if (!wc || wc.isDestroyed()) return Promise.resolve(false)
  const seedQuery = typeof initialQuery === 'string' ? JSON.stringify(initialQuery) : 'null'
  const js = `(function(){
    var ROOT_ID = '__dshFindBar';
    var existing = document.getElementById(ROOT_ID);
    if (!window.__dshFindOpen || !existing) {
      if (existing && existing.parentNode) existing.parentNode.removeChild(existing);
      var oldStyle = document.getElementById('__dshFindStyle');
      if (oldStyle && oldStyle.parentNode) oldStyle.parentNode.removeChild(oldStyle);
      var css = [
        '#__dshFindBar{--dshl-find-bg:rgba(255,255,255,.98);--dshl-find-text:#202124;--dshl-find-border:rgba(0,0,0,.14);--dshl-find-shadow:0 8px 24px rgba(0,0,0,.18);--dshl-find-input-bg:#F1F3F4;--dshl-find-input-text:#202124;--dshl-find-input-border:rgba(0,0,0,.16);--dshl-find-focus:#1A73E8;--dshl-find-focus-ring:rgba(26,115,232,.24);--dshl-find-count:#5F6368;--dshl-find-hover:rgba(0,0,0,.07);--dshl-find-active:rgba(0,0,0,.12);position:fixed;top:46px;right:10px;z-index:2147483647;box-sizing:border-box;width:min(420px,calc(100vw - 20px));display:none;align-items:center;gap:6px;padding:6px;background:var(--dshl-find-bg);color:var(--dshl-find-text);border:1px solid var(--dshl-find-border);border-radius:10px;box-shadow:var(--dshl-find-shadow);font:13px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;}',
        'body[data-ds-dark-theme] #__dshFindBar,html[data-ds-theme-source="dark"] #__dshFindBar,html[data-theme="dark"] #__dshFindBar{--dshl-find-bg:rgba(32,33,36,.98);--dshl-find-text:#E8EAED;--dshl-find-border:rgba(255,255,255,.15);--dshl-find-shadow:0 8px 24px rgba(0,0,0,.32);--dshl-find-input-bg:#303134;--dshl-find-input-text:#F1F3F4;--dshl-find-input-border:rgba(255,255,255,.16);--dshl-find-focus:#8AB4F8;--dshl-find-focus-ring:rgba(138,180,248,.28);--dshl-find-count:#BDC1C6;--dshl-find-hover:rgba(255,255,255,.1);--dshl-find-active:rgba(255,255,255,.16);}',
        '@media (prefers-color-scheme: dark){#__dshFindBar{--dshl-find-bg:rgba(32,33,36,.98);--dshl-find-text:#E8EAED;--dshl-find-border:rgba(255,255,255,.15);--dshl-find-shadow:0 8px 24px rgba(0,0,0,.32);--dshl-find-input-bg:#303134;--dshl-find-input-text:#F1F3F4;--dshl-find-input-border:rgba(255,255,255,.16);--dshl-find-focus:#8AB4F8;--dshl-find-focus-ring:rgba(138,180,248,.28);--dshl-find-count:#BDC1C6;--dshl-find-hover:rgba(255,255,255,.1);--dshl-find-active:rgba(255,255,255,.16);}}',
        '#__dshFindBar.show{display:flex;}',
        '#__dshFindInput{flex:1;min-width:70px;height:28px;box-sizing:border-box;padding:0 9px;border:1px solid var(--dshl-find-input-border);border-radius:7px;outline:none;background:var(--dshl-find-input-bg);color:var(--dshl-find-input-text);font:13px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;}',
        '#__dshFindInput:focus{border-color:var(--dshl-find-focus);box-shadow:0 0 0 1px var(--dshl-find-focus-ring);}',
        '#__dshFindInput::-webkit-search-cancel-button{-webkit-appearance:none;}',
        '#__dshFindCount{min-width:42px;color:var(--dshl-find-count);font-size:12px;text-align:center;white-space:nowrap;}',
        '#__dshFindBar button{width:26px;height:26px;flex:none;padding:0;border:none;border-radius:7px;background:transparent;color:var(--dshl-find-text);font:18px/1 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;cursor:pointer;}',
        '#__dshFindBar button:hover{background:var(--dshl-find-hover);}',
        '#__dshFindBar button:active{background:var(--dshl-find-active);}',
        '::highlight(dshl-find-all){background:#FFE082;color:#111;}',
        '::highlight(dshl-find-current){background:#FF9800;color:#111;}'
      ].join('');
      var style = document.createElement('style'); style.id = '__dshFindStyle'; style.textContent = css;
      var root = document.createElement('div'); root.id = ROOT_ID; root.setAttribute('role', 'search');
      var input = document.createElement('input'); input.id = '__dshFindInput'; input.type = 'search';
      input.placeholder = '输入后按 F4 查找'; input.autocomplete = 'off'; input.spellcheck = false;
      input.setAttribute('aria-label', '在页面中查找');
      var count = document.createElement('span'); count.id = '__dshFindCount'; count.textContent = '';
      var prev = document.createElement('button'); prev.type = 'button'; prev.id = '__dshFindPrev';
      prev.title = '上一个 (F3)'; prev.textContent = '\\u2039';
      var next = document.createElement('button'); next.type = 'button'; next.id = '__dshFindNext';
      next.title = '下一个 (F4)'; next.textContent = '\\u203A';
      var close = document.createElement('button'); close.type = 'button'; close.id = '__dshFindClose';
      close.title = '关闭 (Esc)'; close.textContent = '\\u00D7';
      root.appendChild(input); root.appendChild(count); root.appendChild(prev); root.appendChild(next); root.appendChild(close);
      var host = document.documentElement || document.body;
      host.appendChild(style); host.appendChild(root);
      var state = { index: null, indexDirty: true, dirtySeq: 0, indexedSeq: -1, building: false, buildTimer: 0, buildToken: 0, waiters: [], query: '', matches: [], active: -1, observer: null };
      var inputTimer = 0;
      var emit = function(action, payload) { try { window.browserBridge.findCommand(action, payload || {}); } catch (e) {} };
      var setResult = function(active, matches) {
        var a = Number(active) || 0, m = Number(matches) || 0;
        count.textContent = m > 0 ? (a + '/' + m) : (input.value ? '0/0' : '');
      };
      var clearHighlights = function() {
        try {
          if (window.CSS && CSS.highlights) {
            CSS.highlights.delete('dshl-find-all');
            CSS.highlights.delete('dshl-find-current');
          }
        } catch (e) {}
      };
      var toRange = function(match) {
        try {
          if (!match) return null;
          var entries = state.index && state.index.entries;
          if (!entries || !entries.length) return null;
          var findEntry = function(offset) {
            var lo = 0, hi = entries.length - 1;
            while (lo <= hi) {
              var mid = (lo + hi) >> 1, it = entries[mid];
              if (offset < it.start) hi = mid - 1;
              else if (offset >= it.end) lo = mid + 1;
              else return it;
            }
            return null;
          };
          var startEntry = findEntry(match.start);
          var endEntry = findEntry(Math.max(match.start, match.end - 1));
          if (!startEntry || !endEntry || !startEntry.node.isConnected || !endEntry.node.isConnected) return null;
          var sOff = match.start - startEntry.start;
          var eOff = match.end - endEntry.start;
          var sLen = (startEntry.node.nodeValue || '').length;
          var eLen = (endEntry.node.nodeValue || '').length;
          if (sOff < 0 || sOff > sLen || eOff < 0 || eOff > eLen) return null;
          var range = document.createRange();
          range.setStart(startEntry.node, sOff);
          range.setEnd(endEntry.node, eOff);
          return range;
        } catch (e) { return null; }
      };
      var applyHighlights = function() {
        clearHighlights();
        if (!window.Highlight || !window.CSS || !CSS.highlights || !state.index || !state.matches.length) return;
        try {
          var limit = Math.min(state.matches.length, 800), ranges = [];
          for (var i = 0; i < limit; i++) {
            var r = toRange(state.matches[i]);
            if (r) ranges.push(r);
          }
          if (ranges.length) CSS.highlights.set('dshl-find-all', new Highlight(...ranges));
          var activeRange = toRange(state.matches[state.active]);
          if (activeRange) CSS.highlights.set('dshl-find-current', new Highlight(activeRange));
        } catch (e) {}
      };
      var scrollToMatch = function(match) {
        try {
          var range = toRange(match);
          if (!range || !range.startContainer || !range.startContainer.parentElement) return;
          range.startContainer.parentElement.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'auto' });
        } catch (e) {}
      };
      var BLOCK_SEL = 'p,div,li,tr,td,th,h1,h2,h3,h4,h5,h6,pre,blockquote,section,article,header,footer,aside,dt,dd';
      var ensureIndex = function(done) {
        if (state.index && !state.indexDirty) { done(); return; }
        if (state.building) { state.waiters = [done]; return; }
        state.building = true;
        state.waiters = [done];
        var buildSeq = state.dirtySeq;
        var token = ++state.buildToken;
        var walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT, {
          acceptNode: function(node) {
            var text = node.nodeValue || '';
            if (!text || !text.trim()) return NodeFilter.FILTER_REJECT;
            var parent = node.parentElement;
            if (!parent) return NodeFilter.FILTER_REJECT;
            var tag = parent.tagName;
            if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEXTAREA') return NodeFilter.FILTER_REJECT;
            if (typeof parent.closest === 'function' && parent.closest('#__dshFindBar,#__dshPaneRoot,#__dshZoomOverlay')) return NodeFilter.FILTER_REJECT;
            if (parent.hidden || parent.getAttribute('aria-hidden') === 'true') return NodeFilter.FILTER_REJECT;
            if (typeof parent.checkVisibility === 'function' && !parent.checkVisibility()) return NodeFilter.FILTER_REJECT;
            return NodeFilter.FILTER_ACCEPT;
          }
        });
        var parts = [], entries = [], pos = 0, prevBlock = null, prevEndsWs = true;
        var finish = function() {
          if (token !== state.buildToken) return;
          var raw = parts.join('');
          state.index = { text: raw.toLowerCase(), entries: entries };
          state.indexedSeq = buildSeq;
          state.indexDirty = state.dirtySeq !== buildSeq;
          state.building = false;
          state.buildTimer = 0;
          var waiters = state.waiters;
          state.waiters = [];
          for (var i = 0; i < waiters.length; i++) { try { waiters[i](); } catch (e) {} }
        };
        var step = function() {
          if (token !== state.buildToken) return;
          var deadline = performance.now() + 8;
          var node;
          while ((node = walker.nextNode())) {
            var text = node.nodeValue || '';
            var parent = node.parentElement;
            var curBlock = (parent && typeof parent.closest === 'function' && parent.closest(BLOCK_SEL)) || parent;
            if (pos > 0 && curBlock !== prevBlock && !prevEndsWs && !/^\\s/.test(text)) {
              parts.push(' ');
              pos += 1;
            }
            var start = pos;
            parts.push(text);
            entries.push({ node: node, start: start, end: start + text.length });
            pos += text.length;
            prevBlock = curBlock;
            prevEndsWs = /\\s$/.test(text);
            if (performance.now() >= deadline) { state.buildTimer = setTimeout(step, 0); return; }
          }
          finish();
        };
        step();
      };
      var search = function(forward) {
        var query = input.value || '';
        if (!query) { state.matches = []; state.active = -1; clearHighlights(); setResult(0, 0); return; }
        count.textContent = (!state.index || state.indexDirty) ? '建索引…' : '搜索中…';
        ensureIndex(function() {
          var needle = query.replace(/\\s+/g, ' ').trim().toLowerCase();
          if (!needle) { state.matches = []; state.active = -1; clearHighlights(); setResult(0, 0); return; }
          if (state.query !== needle || state.searchedSeq !== state.indexedSeq) {
            state.query = needle;
            state.searchedSeq = state.indexedSeq;
            state.matches = [];
            var from = 0;
            while (state.matches.length < 20000) {
              var at = state.index.text.indexOf(needle, from);
              if (at < 0) break;
              state.matches.push({ start: at, end: at + needle.length });
              from = at + Math.max(1, needle.length);
            }
            state.active = -1;
          }
          if (!state.matches.length) { clearHighlights(); setResult(0, 0); return; }
          if (state.active < 0) state.active = state.matches.length - 1;
          else state.active = (state.active + (forward ? 1 : state.matches.length - 1)) % state.matches.length;
          applyHighlights();
          setResult(state.active + 1, state.matches.length);
          scrollToMatch(state.matches[state.active]);
        });
      };
      var runSearch = function(forward) {
        clearTimeout(inputTimer);
        inputTimer = 0;
        search(forward);
      };
      var startObserver = function() {
        if (state.observer || typeof MutationObserver === 'undefined') return;
        try {
          state.observer = new MutationObserver(function() { state.indexDirty = true; state.dirtySeq++; });
          state.observer.observe(document.body || document.documentElement, { childList: true, subtree: true, characterData: true });
        } catch (e) { state.observer = null; }
      };
      input.addEventListener('input', function() {
        state.matches = []; state.active = -1; state.query = ''; clearHighlights(); count.textContent = '';
        clearTimeout(inputTimer);
        inputTimer = 0;
        var value = input.value;
        if (!value) return;
        inputTimer = setTimeout(function() {
          inputTimer = 0;
          if (input.value === value) search(true);
        }, 120);
      });
      input.addEventListener('focus', function() { emit('focus', { focused: true }); });
      input.addEventListener('blur', function() { emit('focus', { focused: false }); });
      input.addEventListener('keydown', function(e) {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') {
          e.preventDefault(); e.stopPropagation(); runSearch(!e.shiftKey);
        } else if (e.key === 'Escape') {
          e.preventDefault(); e.stopPropagation(); emit('close', {});
        } else if (e.key === 'F3') {
          e.preventDefault(); e.stopPropagation(); runSearch(false);
        } else if (e.key === 'F4') {
          e.preventDefault(); e.stopPropagation(); runSearch(true);
        }
      }, true);
      var keepFocus = function(e) { e.preventDefault(); };
      prev.addEventListener('mousedown', keepFocus);
      next.addEventListener('mousedown', keepFocus);
      close.addEventListener('mousedown', keepFocus);
      prev.addEventListener('click', function() { runSearch(false); });
      next.addEventListener('click', function() { runSearch(true); });
      close.addEventListener('click', function() { emit('close', {}); });
      window.__dshFindNavigate = function(forward) { runSearch(!!forward); };
      window.__dshFindOpen = function(query) {
        if (typeof query === 'string') input.value = query;
        count.textContent = '';
        root.classList.add('show');
        startObserver();
        input.focus(); input.select();
        if (input.value) setTimeout(function() { runSearch(true); }, 0);
      };
      window.__dshFindClose = function() {
        clearTimeout(inputTimer); inputTimer = 0;
        clearTimeout(state.buildTimer); state.buildTimer = 0;
        state.buildToken++; state.building = false; state.waiters = [];
        root.classList.remove('show'); clearHighlights();
        state.matches = []; state.active = -1; count.textContent = '';
        if (state.observer) { state.observer.disconnect(); state.observer = null; }
        try { input.blur(); } catch (e) {}
      };
      window.__dshFindSetResult = setResult;
    }
    if (window.__dshFindOpen) window.__dshFindOpen(${seedQuery});
  })()`
  return wc.executeJavaScript(js).then(() => true).catch(() => false)
}

async function webFindFromInput(tab, forward) {
  const wc = tab && tab.view && tab.view.webContents
  if (!wc || wc.isDestroyed() || !tab.findOpen) return
  await wc.executeJavaScript(`window.__dshFindNavigate&&window.__dshFindNavigate(${forward ? 'true' : 'false'})`).catch(() => { /* noop */ })
}

function webFindClose(tab) {
  const wc = tab && tab.view && tab.view.webContents
  if (!wc || wc.isDestroyed()) return
  tab.findOpen = false
  tab.findInputFocused = false
  wc.executeJavaScript('window.__dshFindClose&&window.__dshFindClose()').catch(() => { /* noop */ })
}

async function webOpenFind(targetTab, initialQuery) {
  if (consoleIsOpen()) return
  const tab = targetTab || webFindFocusedTab()
  if (!tab) return
  tab.findOpen = true
  const ok = await injectFindBar(tab, initialQuery)
  if (!ok || !tab.findOpen) {
    tab.findOpen = false
    return
  }
}

async function webOpenFindFromPage(tab) {
  const wc = tab && tab.view && tab.view.webContents
  if (!wc || wc.isDestroyed()) return
  let selected = ''
  try {
    selected = await wc.executeJavaScript(`(function(){
      var ae = document.activeElement, text = '';
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA') && typeof ae.selectionStart === 'number' && ae.selectionEnd > ae.selectionStart) {
        text = ae.value.slice(ae.selectionStart, ae.selectionEnd);
      } else if (window.getSelection) {
        text = window.getSelection().toString();
      }
      return text;
    })()`)
  } catch { /* 选区读取失败则按普通 Ctrl+F 处理 */ }
  const query = String(selected || '').replace(/\s+/g, ' ').trim().slice(0, 500)
  await webOpenFind(tab, query || null)
}

function webHandleFindCommand(tab, action, payload) {
  if (!tab || !tab.findOpen) return
  const value = payload && typeof payload === 'object' ? payload : {}
  if (action === 'focus') {
    tab.findInputFocused = !!value.focused
  } else if (action === 'next') {
    void webFindFromInput(tab, true)
  } else if (action === 'prev') {
    void webFindFromInput(tab, false)
  } else if (action === 'close') {
    webFindClose(tab)
  }
}

// ---------- 分屏状态与布局 ----------

// 壳页面 → 渲染状态推送
// 独立窗口标题栏悬停提示：只给版本号本身（安装形态/是不是源码版看控制台"运行环境"页，不塞进 tooltip）
function dshTitleTooltipVersion() {
  return (envReport && envReport.dsh && envReport.dsh.version) || ''
}

function webPushState() {
  if (!webWin || webWin.isDestroyed()) return
  webWin.webContents.send('browser:state', {
    tabs: webTabs.map((t) => ({ id: t.id, title: t.title, blank: !!t.blank })),
    activeId: webActiveId,
    rightId: webRightId,
    splitOn: webSplitOn,
    splitRatio: webSplitRatio,
    maximized: webWin.isMaximized(),
    tabsEnabled: Config.tabsEnabled, // 恒为 false（设置页开关已移除）：壳渲染精简标题栏
    consoleOpen: consoleIsOpen(),
    // 标题栏跟随当前可见页面的缩放：DSH 用 webZoom（zoomFactor），控制台用 consoleZoom（CSS zoom）
    zoom: Config.consoleZoom,
    cssZoom: Config.consoleZoom,
    webZoom: Config.webZoom,
    // 标题栏颜色：dsh=跟随当前可见页面的主题 token / light / dark=强制用 DSHL 自带亮暗配色
    titlebarColor: Config.titlebarColor || 'dsh',
    // 当前明暗 + 当前可见侧主题 token 与 state 同包送达：壳在 ready 之前就应用，
    // 避免 state/token 两条消息之间闪一帧静态兜底色。
    theme: dshResolvedTheme(),
    themeTokens: consoleIsOpen() ? lastConsoleThemeTokensJson : lastDshThemeTokensJson,
    launcherVersion: app.getVersion(),
    service: servicePhase(),
    pluginBusy: profileOpBusy(),
    pluginSetupRunning: !!((typeof pluginSetup !== 'undefined' && pluginSetup.running) || (typeof pluginSetupMeta !== 'undefined' && pluginSetupMeta.preparing)),
    // DSH 独立窗口的「处理插件冲突」按钮：与控制台主页面同一个状态源
    pluginRecovery: (() => {
      const pu = pluginUiState()
      return {
        // 恢复完成的隔离/安全模式不再占用标题栏：界面已恢复时不给用户「还有冲突」的错觉。
        // 恢复入口移到控制台的插件页，只有界面仍未就绪（degraded）才需要这个直达按钮。
        show: !!pu.degraded,
        degraded: !!pu.degraded,
        count: pu.criticalCount || pu.requiredCount || pu.count || 0,
      }
    })(),
    dshVersionText: dshTitleTooltipVersion(), // 标题栏悬停提示（'' = 还没探测到，壳就只显示标题）
    // 「有更新」徽标：两者任一有更新就显示；两档语义（有更新 / 可更新）由 updateBadgeTier 说了算，
    // 壳只按 tier 渲染文案与样式，不自己判断
    update: (() => {
      const lu = launcherUpdateInfo()
      const du = dshUpdateInfo()
      return {
        launcher: { latest: lu.latest, ready: lu.ready === true },
        dsh: { latest: du.latest, ready: du.ready === true, kind: du.kind, prewarmed: du.prewarmed === true },
        tier: updateBadgeTier(lu, du),
        windowOpen: updateWindowIsOpen(),
      }
    })(),
  })
}

/** 启动器更新摘要（导航栏徽标两档用；更新窗口走 updateStateSnapshot 直接读原状态）。 */
function launcherUpdateInfo() {
  try {
    const u = JSON.parse(updater.getState() || '{}')
    const has = (u.status === 'downloading' || u.status === 'downloaded') && !!u.latest
    return { latest: has ? u.latest : '', ready: u.status === 'downloaded' }
  } catch { return { latest: '', ready: false } }
}

/**
 * DSH 更新摘要（导航栏徽标两档 + 悬停说明用；更新窗口走 updateStateSnapshot 直接读原状态）。
 * ready = 后台预装好的那棵整树正好对应这个版本号 —— 只信版本号对得上的暂存树；
 * 没就绪时点下去会退回完整安装（约 1 分钟），只是慢，不会失败。
 */
function dshUpdateInfo() {
  try {
    const d = dshUpdater.getState() || {}
    const latest = d.status === 'available' ? (d.latest || '') : ''
    const ready = !!latest && d.staged === true && String(d.stageVersion || '') === latest
    return { latest, ready, kind: d.kind || '', prewarmed: d.prewarmed === true }
  } catch { return { latest: '', ready: false, kind: '', prewarmed: false } }
}

// 升级代价预判（只读）：目标 DSH 版本下哪些已装插件会被门禁拒绝。
// 跨 minor 升级会让只声明 ^0.1.x 的插件在升级后静默失效（bundle 被跳过、行被禁用），而服务本身
// 一切正常 —— 所以必须在点「立即更新」之前把代价摆出来，不能等用户事后自己发现。
// 按「目标版本 + profile 两个清单的 mtime」缓存：webPushState 调用很频繁，不能每次都读盘。
// 读不到 / 判不了都返回 ok:false，界面按「未能确认」呈现（fail-closed），绝不假装兼容。
const PLUGIN_COMPAT_TTL_MS = 60 * 1000
let pluginCompatCache = { key: '', at: 0, report: null }

function dshInstallModulesDirs() {
  try {
    const plan = (envReport && envReport.plan) || null
    return plan ? pluginCompat.installModulesDirsFromDshBin(plan.dshBin) : []
  } catch { return [] }
}

// 官方内置 bundle 探测缓存（5s TTL）：buildPluginCatalog 每次状态推送都跑，不能每次都读两份 JSON。
const OFFICIAL_DSH_INFO_TTL_MS = 5000
const officialDshInfoCache = new Map() // npm -> { at, info }

/** 返回非空对象表示该包已被 DSH 安装树携带（官方内置），info.dir 为安装树里的实际包目录；未内置返回 null。 */
function officialDshBundleInfo(npm) {
  const key = String(npm || '')
  const hit = officialDshInfoCache.get(key)
  if (hit && Date.now() - hit.at < OFFICIAL_DSH_INFO_TTL_MS) return hit.info
  let info = null
  try { info = pluginCompat.readShippedBundle(dshInstallModulesDirs(), key) } catch { info = null }
  officialDshInfoCache.set(key, { at: Date.now(), info })
  return info
}

/** 只把「确认由 DSH 安装树携带」的包目录交给 plugin-switch / profile-bundle：普通包绝不借此绕过 dependencies 校验。 */
function resolveShippedBundleDir(npm) {
  try {
    const info = officialDshBundleInfo(npm)
    return (info && info.dir) || ''
  } catch { return '' }
}

function dshPluginCompat() {
  let targetVersion = ''
  try {
    const d = dshUpdater.getState() || {}
    if (d.status !== 'available' || !d.latest) return null
    targetVersion = String(d.latest)
    const stamp = (file) => { try { return fs.statSync(file).mtimeMs } catch { return 0 } }
    // compatibility.json 也要进 key：用户刚授权/撤销豁免时，那行提示必须立刻跟着变
    const key = [targetVersion, stamp(DSH_PROFILE_PACKAGE), stamp(DSH_PROFILE_PATCH), stamp(path.join(DSH_PROFILE_DIR, 'compatibility.json'))].join('|')
    if (pluginCompatCache.key === key && Date.now() - pluginCompatCache.at < PLUGIN_COMPAT_TTL_MS) return pluginCompatCache.report
    const report = pluginCompat.checkProfileCompat({
      profileDir: DSH_PROFILE_DIR,
      installModulesDirs: dshInstallModulesDirs(),
      targetVersion,
    })
    // 不再归 DSHL 管理的插件不参与升级兼容预判（电脑操作等），避免更新提示里继续出现它
    if (report && typeof report === 'object') {
      const keep = (list) => (Array.isArray(list) ? list : []).filter((x) => !IGNORED_NPM_PLUGINS.has(String((x && x.name) || '')))
      report.incompatible = keep(report.incompatible)
      report.unknown = keep(report.unknown)
    }
    pluginCompatCache = { key, at: Date.now(), report }
    if (report && report.ok === true && report.incompatible.length) {
      log(`dsh-plugin-compat: 目标 v${targetVersion} 下 ${report.incompatible.length} 个插件会被禁用：` + report.incompatible.map((x) => x.name).join(', '))
    }
    return report
  } catch (err) {
    log('dsh-plugin-compat: 预判失败（界面按未能确认处理）：' + (err && err.message ? err.message : String(err)))
    return { ok: false, reason: 'internal-error', targetVersion }
  }
}

/**
 * 徽标两档判定（纯函数，便于测试）：
 *   'ready'   —— 全部"看得见的更新"都已就绪：启动器已下载 / DSH 已预装。点一下就是最快路径。
 *   'pending' —— 还有更新没就绪（下载中 / 预装中 / 该形态本来就没有快路径），或压根没有更新。
 * 缺字段、未知值一律算未就绪（fail-closed）：宁可不承诺"点一下就好"，也不让用户按 15 秒的预期去等 1 分钟。
 * 注意判据是"全部就绪"而不是"任一就绪"：徽标说的是整体状态，一半就绪时承诺就绪就是假的。
 */
function updateBadgeTier(launcher, dsh) {
  const items = []
  if (launcher && launcher.latest) items.push(launcher.ready === true)
  if (dsh && dsh.latest) items.push(dsh.ready === true)
  return items.length > 0 && items.every(Boolean) ? 'ready' : 'pending'
}

// 布局：仅把展示中的 1-2 个视图挂到 contentView 并 setBounds（原生合成器，切换零闪烁）
// 标题栏像素高度：壳的 CSS px 等于桌面 DIP、不跟页面缩放；页面以 120% 放大时，标题栏也要同比放大
// 才不会比下面的官方 UI 小一圈（40px × 1.2 = 48px）。可见侧是谁就用谁的缩放：DSH=webZoom，控制台=consoleZoom。
function webTitlebarHeight() {
  const pct = consoleIsOpen() ? Config.consoleZoom : Config.webZoom
  const zoom = Number.isFinite(pct) && pct > 0 ? pct : 100
  return Math.round(WEB_TAB_H * zoom / 100)
}

let webMountedViews = []
function webLayout() {
  if (!webWin || webWin.isDestroyed()) return
  // 最小化过渡期内容尺寸退化为 0×0：跳过本次布局，恢复后由 show/restore 事件重排，
  // 避免把视图压成零尺寸（症状：恢复后页面区整片灰，点标签才恢复）
  if (webWin.isMinimized()) return
  const [W, H] = webWin.getContentSize()
  if (W <= 0 || H <= 0) return
  const top = webTitlebarHeight()
  const availH = Math.max(0, H - top)
  const consoleView = consoleSurfaceHandle ? consoleSurfaceHandle.view() : null
  const desired = []
  if (consoleIsOpen() && consoleView) {
    consoleView.setBounds({ x: 0, y: top, width: W, height: availH })
    desired.push(consoleView)
  } else {
    const left = webTabs.find((t) => t.id === webActiveId)
    if (left) {
      const right = webSplitOn ? webTabs.find((t) => t.id === webRightId && t.id !== webActiveId) : null
      if (right) {
        const lw = Math.max(0, Math.round(W * webSplitRatio) - Math.round(WEB_DIVIDER_W / 2))
        const rx = Math.round(W * webSplitRatio) + Math.round(WEB_DIVIDER_W / 2)
        left.view.setBounds({ x: 0, y: top, width: lw, height: availH })
        right.view.setBounds({ x: rx, y: top, width: Math.max(0, W - rx), height: availH })
        desired.push(left.view, right.view)
      } else {
        left.view.setBounds({ x: 0, y: top, width: W, height: availH })
        desired.push(left.view)
      }
    }
  }
  const sameOrder = desired.length === webMountedViews.length && desired.every((v, i) => v === webMountedViews[i])
  if (!sameOrder) {
    for (const v of webMountedViews) {
      try { webWin.contentView.removeChildView(v) } catch { /* noop */ }
    }
    for (const t of webTabs) {
      if (t.view && !desired.includes(t.view)) {
        try { webWin.contentView.removeChildView(t.view) } catch { /* noop */ }
      }
    }
    if (consoleView && !desired.includes(consoleView)) {
      try { webWin.contentView.removeChildView(consoleView) } catch { /* noop */ }
    }
    for (const v of desired) {
      try { webWin.contentView.addChildView(v) } catch { /* noop */ }
    }
    webMountedViews = desired
  }
  webPushState()
  if (!(consoleIsOpen() && consoleView)) refreshPaneOverlays()
}

function compactPlanJson(plan) {
  const safe = Object.assign({}, plan)
  if (typeof safe.detail === 'string' && safe.detail.length > 400) safe.detail = safe.detail.slice(0, 400) + '…'
  if (typeof safe.sub === 'string' && safe.sub.length > 300) safe.sub = safe.sub.slice(0, 300) + '…'
  if (typeof safe.blocked === 'string' && safe.blocked.length > 300) safe.blocked = safe.blocked.slice(0, 300) + '…'
  if (typeof safe.title === 'string' && safe.title.length > 120) safe.title = safe.title.slice(0, 120) + '…'
  const out = JSON.stringify(safe)
  if (out.length <= 1500) return out
  // 极端情况（非预期长字段）再收缩 detail，始终保持合法 JSON，绝不截断序列化串
  if (typeof safe.detail === 'string') safe.detail = safe.detail.slice(0, 120) + '…'
  return JSON.stringify(safe)
}
// 服务状态说明页（白屏自愈 / 启动中 / 重启中 / 未启动 / 端口被占用）：文案随服务阶段生成，pane=标签 id 供页内按钮回传
function loadingUrl(reason, tabId, extra) {
  let q = `reason=${reason}&pane=${tabId || ''}`
  if (extra && extra.detail) q += '&detail=' + encodeURIComponent(String(extra.detail).slice(0, 500))
  if (extra && extra.suggest) q += '&suggest=' + encodeURIComponent(String(extra.suggest))
  if (extra && extra.tried) q += '&tried=1'
  // 说明页也按最近记住的 DSH 明暗着色，不退回系统 prefers-color-scheme（否则暗色系统会闪深色）。
  const loadingTheme = dshResolvedTheme()
  if (loadingTheme === 'light' || loadingTheme === 'dark') q += '&theme=' + loadingTheme
  // 恢复界面：标题/副文案/主次动作整包交给说明页，避免"文案在主进程、按钮在页面"两处各写一半。
  // 在序列化之前按字段截断，绝不直接截断 JSON 字符串（否则 JSON.parse 必然失败，按钮消失）。
  if (extra && extra.plan && extra.plan.reason) q += '&plan=' + encodeURIComponent(compactPlanJson(extra.plan))
  return `${pathToFileURL(path.join(WWWROOT, 'loading.html')).href}?${q}`
}
function reasonForPhase(phase) {
  if (server.blockedReason) return 'blocked' // 端口被其他程序占用：说明页直接展示冲突原因与一键换端口
  if (server.authPending && server.running()) return 'auth' // 自重启后继在服务，但拿不到它的访问凭据
  if (phase === 'starting') return 'start'
  if (phase === 'restarting') return 'restart'
  // 插件安装/卸载正在改写 profile 期间服务处于暂缓停止态：绝不能显示「服务未启动」，必须展示插件进度说明页。
  if (phase === 'stopped' && typeof profileOpBusy === 'function' && profileOpBusy()) return 'plugin'
  // 启动失败已分类 → 换成"带一个动作"的状态页（文案与动作都由 recovery-plan.js 派生）。
  // 判在 failed/offline 之前：这两个通用页对插件类失败只能给出"再启动一次"，而那必然再失败一次。
  const scenario = recoveryPlanNow().scenario
  if (scenario === 'plugin') return 'pluginFailed'
  if (scenario === 'settings') return 'settingsInvalid'
  if (scenario === 'patch') return 'patchInvalid'
  if (scenario === 'env') return 'envMissing'
  if (scenario === 'unknown') return 'bootUnknown'
  if (phase === 'ready') return 'failed'
  return 'offline'
}

// 端口冲突时说明页的附加参数（冲突详情 + 建议端口）；其余失败按 recovery-plan 的判定结果附带。
function loadingParams() {
  if (server.blockedReason) return { detail: server.blockedReason, suggest: server.suggestedPort || '' }
  // 每次都现算，不做缓存：这里面每一个 true 都直接等于"界面上会出现一个能改用户状态的按钮"，
  // 而 profile / 补丁层 / 检查点都可能在两次绘制之间被改掉。
  const plan = recoveryPlanNow()
  return plan.reason ? { plan } : {}
}

// 新建标签页：视图先在后台创建并加载，激活时才挂载（切换无白屏）
// targetUrl / targetTitle：分屏"在新标签页中打开"时复制来源页地址与标题
// opts.loading：服务未就绪时先加载状态说明页（窗口秒开），就绪后由 refreshWebUiOnReady 自动切到真实页面
// opts.loadingReason：说明页文案（start/restart/offline/failed/update）；缺省按当前服务阶段推导
function webCreateTab(targetUrl, targetTitle, opts = {}) {
  const id = 't' + (++webSeq)
  const view = new WebContentsView({
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      zoomFactor: Config.webZoom / 100,
      // 页面视图同样挂安全桥：供注入的分屏聚焦控件（✕/⋯）回传意图
      preload: path.join(__dirname, 'browser-preload.js'),
      // 注意：故意不注入 dshDesktop 标记（让 DSH 走 web 登录路径，登录链接才能交给系统浏览器；
      // 见 browser-preload.js 顶部说明与 tests/dsh-login-web-mode.test.js）
    },
  })
  const tab = {
    id,
    view,
    title: targetTitle || 'DeepSeek Harness',
    blank: false,
    findOpen: false,
    findInputFocused: false,
  }
  webTabs.push(tab)
  const wc = view.webContents
  const markBlank = (b) => { tab.blank = b; webPushState() }
  attachContextMenu(wc) // 页面正文同样需要剪切/复制/粘贴/全选；Electron 没有默认菜单
  // 浏览器控制台是第三证据源：DSH 对「可选插件没激活」只 console.warn（web boot: warning:），
  // 第三方插件还会把异常吞掉后用 console.info 打印（用量与计费就是这样暴露冲突的）。
  // 不限日志级别，只按失败签名过滤；只信 DSH 同源消息，不落用户页面正文，也不触发自动开恢复页。
  wc.on('console-message', (details, _level, message) => {
    const text = String((details && details.message) || message || '')
    if (!text) return
    const level = String((details && details.level) || '')
    recordConsoleTrail(level, text)
    if (!/Conflicting shortcut defaults|did not activate|Failed to load plugins/iu.test(text)) return
    const src = String((details && details.sourceId) || '')
    if (!consoleSourceTrusted(src)) {
      // 不改采信策略，但把“被忽略的来源”留在控制台尾部：下次排查能直接看到是不是来源判定误杀。
      pushConsoleTrail({ level, text: `(来源被忽略 ${src}) ${text}` })
      return
    }
    try { noteConsoleEvidence(text) } catch { /* noop */ }
  })
  // 外部链接（target=_blank / window.open）→ 统一交给系统默认浏览器打开，避免被 Electron 吞掉
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) { try { shell.openExternal(url) } catch { /* noop */ } }
    // DSH 的「登录账号」是「先 window.open('about:blank') 预开标签页 → 拿到 Host 授权的
    // authorizeUrl 后再写进 popup.location」两步式（见 dsh-client-ui-settings-account 的 BrowserLogin）。
    // 若这里把 about:blank 也 deny，登录弹窗拿不到 popup，只能退化成「复制链接」让用户手动粘贴。
    // 放行一个隐藏窗口接住这次预开，等它第一次真正导航时改交系统浏览器（见下面的 did-create-window）。
    if (url === '' || url === 'about:blank') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          show: false,
          skipTaskbar: true,
          webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
        },
      }
    }
    return { action: 'deny' }
  })
  // 接住「登录账号」预开的隐藏页：它一旦导航到真实授权地址，就交给系统默认浏览器并销毁隐藏窗口。
  // DSH 侧不靠这个弹窗接收回调（它轮询 Host 的 attempt 状态），所以改交外部浏览器不影响登录闭环。
  wc.on('did-create-window', (child) => {
    try { child.hide() } catch { /* noop */ }
    try { child.setSkipTaskbar(true) } catch { /* noop */ }
    const childWc = child.webContents
    // 禁止隐藏授权弹窗再派生嵌套窗口，并加 60s 回收超时防止登录取消后永久泄漏隐藏窗
    try { childWc.setWindowOpenHandler(() => ({ action: 'deny' })) } catch { /* noop */ }
    const expireTimer = setTimeout(() => {
      try { if (!child.isDestroyed()) child.destroy() } catch { /* noop */ }
    }, 60 * 1000)
    if (typeof expireTimer.unref === 'function') expireTimer.unref()
    child.once('closed', () => clearTimeout(expireTimer))
    const handOffToBrowser = (event, targetUrl) => {
      event.preventDefault()
      if (/^https?:\/\//i.test(String(targetUrl || ''))) {
        try { shell.openExternal(targetUrl) } catch { /* noop */ }
        try { log('external auth link handed to system browser: ' + new URL(targetUrl).host) } catch { /* noop */ }
      }
      try { child.destroy() } catch { /* noop */ }
    }
    childWc.on('will-navigate', handOffToBrowser)
    childWc.on('will-redirect', handOffToBrowser)
  })
  try { view.setBackgroundColor('#F9FAFB') } catch { /* 旧版无此 API，忽略 */ }
  wc.on('page-title-updated', (_e, t) => { tab.title = t || 'DeepSeek Harness'; webPushState() })
  wc.on('focus', () => {
    webFocusedId = id
    refreshPaneOverlays()
    // 点下面的页面内容也算"点别处"：通知窗口壳收起侧栏里展开的「⋯」动作组
    try { if (webWin && !webWin.isDestroyed()) webWin.webContents.send('browser:page-focused') } catch { /* noop */ }
  })
  // 页面开始导航或渲染进程崩溃后，查找条与桌面壳录键态都会失效，统一复位避免快捷键锁死
  wc.on('did-start-loading', () => {
    tab.findOpen = false
    tab.findInputFocused = false
    try { desktopShell.resetRecording() } catch { /* noop */ }
  })
  wc.on('render-process-gone', () => {
    try { desktopShell.resetRecording() } catch { /* noop */ }
  })
  // 加载失败（服务未起/端口不通）→ 标记白屏，并立即换成"服务状态说明页"（文字说明 + 当前页刷新按钮），
  // 服务就绪后 refreshWebUiOnReady 会自动切回真实页面；自检模式保持原逻辑（检查空白页）
  wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
    if (!isMainFrame) return
    // 用户主动取消（ERR_ABORTED/-3）不算白屏
    if (code === -3) return
    markHealthFault() // 主窗口加载失败：本次运行不捕获健康快照
    markBlank(true)
    if (!SELF_TEST) {
      try { wc.loadURL(loadingUrl(reasonForPhase(servicePhase()), id, loadingParams())) } catch { /* noop */ }
    }
  })
  wc.on('zoom-changed', (_e, direction) => {
    const f = wc.getZoomFactor()
    // 上限 2.0 与界面缩放滑块上限 200% 一致（控制台 CSS zoom 超过 200% 会撑坏布局）
    const next = direction === 'in' ? Math.min(f + 0.05, 2) : Math.max(f - 0.05, 0.5)
    applyUiZoom(Math.round(next * 100), wc)
    broadcastState()
  })
  wc.on('did-finish-load', () => {
    // 每次加载完成后应用当前设定（失败页/错误页会把缩放重置为 100%）
    try { wc.setZoomFactor(Config.webZoom / 100) } catch { /* noop */ }
    markBlank(false)
    // 分屏浮层：功能恒关 → 不注入，只清历史残留（它一旦裸奔就是页面底部那坨怪 UI）
    if (Config.tabsEnabled) injectPaneOverlay(tab)
    else removePaneOverlay(tab)
    // 说明页刚加载完：补推一次当前步骤（推送是即时的，晚加载完的页面会错过）
    pushLoadingProgress(wc)
    // 健康门快路径：真实应用页面（非状态说明页）加载成功 = 本代服务健康的最强证据。
    // authPending 时页面只会是 401 凭据页，不算应用真的可用。
    if (!SELF_TEST) {
      const loaded = (() => { try { return wc.getURL() || '' } catch { return '' } })()
      if (trust.isDshAppUrl(loaded, WEB_URL) && !server.authPending) {
        maybeCaptureHealthy('page-loaded')
      }
    }
    // 鉴权兜底：窗口落在 Host 的匿名登录页（「连接到此 Host / 配对此设备」）时，
    // 有 token → 换带 token 地址重载换取 cookie；没有（认领的自重启后继拿不到它的 stdout）
    // → 标记为需要一次由启动器发起的重启，页面给明确指引，而不是让人对着登录页猜。
    // 判据是**会话 cookie 的真实认证状态**（见 sessionNeedsAuth）：DSH 0.2.x 的登录页是一整份
    // 双语 HTML 文档，正文既不短于 300 字也不含旧版裸 401 的英文字样，读内文识别必然漏判。
    {
      const url = wc.getURL() || ''
      if (trust.isDshAppUrl(url, WEB_URL) && !url.includes('token=')) {
        void sessionNeedsAuth(wc.session)
          .then((needsAuth) => {
            if (wc.isDestroyed()) return
            if (needsAuth !== true) {
              // 200 = 页面能正常打开：清掉 authPending，避免控制台/说明页继续误导
              if (needsAuth === false && server.authPending && trust.isDshAppUrl(wc.getURL() || '', WEB_URL)) {
                server.authPending = false
                server.tokenPending = false
                log('页面已能正常加载：清除 authPending')
                broadcastState()
              }
              return
            }
            if (server.launchUrl) { try { wc.loadURL(uiUrl()) } catch { /* noop */ } return }
            if (!server.claimed()) {
              // 自己拉起的服务：token/cookie 可能还没换好。别把 Host 的登录页留给用户，
              // 先显示“正在完成登录验证”，就绪流程拿到凭据后会自动刷新进真实页面。
              tab.blank = true
              webPushState()
              try { wc.loadURL(loadingUrl('authWait', tab.id, loadingParams())) } catch { /* noop */ }
              return
            }
            if (server.authPending) {
              // 说明页点过「刷新页面」仍落回 401：确认没有有效凭据 → 换成带「重启服务」动作的说明页
              tab.blank = true
              webPushState()
              try { wc.loadURL(loadingUrl('auth', tab.id, { tried: 1 })) } catch { /* noop */ }
              return
            }
            markAuthPending()
            })
            .catch(() => { /* noop */ })
      }
    }
    // 失败页兜底：required 激活失败不一定写 stderr，页面原文是第二证据来源。
    // 按 frame 树逐层只读取证（含同源/嵌套 iframe 与开放 shadow root），不改 DSH 页面；
    // 正常页面没有失败签名，不会误判。
    //
    // 激活失败可能在 did-finish-load 之后才渲染出来（插件加载慢的机器尤甚），
    // 所以用有界轮询而不是固定两次延迟：拿到「失败/健康」结论就停，最多 90 秒。
    if (!SELF_TEST) {
      const url = wc.getURL() || ''
      if (url.startsWith(WEB_URL) || url === WEB_URL) {
        const seq = ++pageInspectSeq
        const startedAt = Date.now()
        const tick = async () => {
          const st = await inspectWebUiPage(wc, seq)
          if (st !== 'pending') return
          if (seq !== pageInspectSeq || wc.isDestroyed()) return
          if (Date.now() - startedAt > 90000) return
          setTimeout(() => { void tick() }, 3000)
        }
        void tick()
      }
    }
  })
  // 快捷键（焦点在页面内也生效）：Ctrl+F 页面查找、Ctrl+\ 分屏（仅分屏开启时接管）、
  // Ctrl+Del 关闭聚焦分屏、Shift+Alt+S 交换左右、F5/Ctrl+R 刷新聚焦页。
  // 归属判定全在 page-keys.js —— 那是唯一事实来源，也是"哪些键归 dshl、哪些必须让给 DSH"
  // 的契约（由 tests/page-keys.test.js 的归属网格钉住，新增拦截会让测试变红）。
  // dshl 不接管的键：桌面壳模式下再转给 DSH 的原生键盘桥（web runtime 下 ready=false，不做事）。
  wc.on('before-input-event', (event, input) => {
    // 录键期间把整条链都让开：DSH 的录键器靠 DOM keydown 收键，dshl 这里既不能吞（page-keys），
    // 也不能再转发给原生桥（否则同一个组合会被当成一次命令执行）。
    const recording = desktopShellModeActive() && desktopShell.recordingActive()
    const hit = recording ? null : pageKeys.routeKey(input, {
      scope: pageKeys.SCOPE_PAGE,
      tabsEnabled: Config.tabsEnabled,
      findOpen: tab.findOpen,
      findInputFocused: tab.findInputFocused,
    })
    if (hit !== null) {
      event.preventDefault()
      switch (hit.action) {
        case 'find-open': void webOpenFindFromPage(tab); return
        case 'find-close': webFindClose(tab); return
        case 'find-prev': void webFindFromInput(tab, false); return
        case 'find-next': void webFindFromInput(tab, true); return
        case 'find-submit': void webFindFromInput(tab, hit.forward); return
        case 'split-toggle': webToggleSplit(); return
        case 'pane-close': webCloseFocused(); return
        case 'pane-swap': webSwap(); return
        case 'pane-reload': webReloadFocusedPane(); return
      }
      return
    }
    // 只转发给真正的 DSH 应用页，且只有本次真正启用 desktop runtime 时才占用 IPC
    if (desktopShellModeActive() && !recording) {
      try {
        if (trust.isDshAppUrl(wc.getURL(), WEB_URL)) desktopShell.forwardKey(wc, input)
      } catch { /* 取 URL 失败 = 不转发（安全侧） */ }
    }
  })
  if (opts.loading && !SELF_TEST) beginLoadingProgress(opts.loadingReason || reasonForPhase(servicePhase())) // 首屏说明页（启动流程）
  view.webContents.loadURL((opts.loading && !SELF_TEST) ? loadingUrl(opts.loadingReason || reasonForPhase(servicePhase()), id, loadingParams()) : (targetUrl || uiUrl())).catch(() => { /* 服务未启动时空白，由自愈兜底 */ })
  webActivateTab(id)
  return tab
}

// 分屏聚焦控件（Edge 式）：注入到每个标签页，聚焦侧右上角浮出 ✕（关闭此分屏）与 ⋯ 菜单（切换左右分屏 / 在新标签页中打开此网页）。
// 与缩放浮层同一套路（executeJavaScript 注入）；动作经 browser-preload 桥回主进程。
//
// 两个必须记住的前提（2026-09 线上复现的教训）：
//   1) executeJavaScript 只绕过“脚本”的 CSP，注入的 <style> 仍受页面 style-src 约束。样式一被拦，
//      “默认隐藏”就没了，裸 DOM 会落进文档流末尾 —— 页面滚到底时露出（底部左侧两颗按钮 + 三行菜单），
//      页面还会被顶高约一个浮层的高度。所以隐藏态必须同时落在 DOM 上（root.hidden），不能只靠样式表。
//   2) 分屏自 v1.1.7 起恒关（Config.tabsEnabled 常 false），这套控件已无任何可达的显示路径，
//      连 ✕ 也是空点（trust.js 对标签页视图一律拒绝 browser:*）。功能关闭时既不注入、还要清掉历史残留。
function injectPaneOverlay(tab) {
  if (!Config.tabsEnabled) return // 功能恒关：不可达的浮层一律不注入（清理见 removePaneOverlay）
  const wc = tab.view && tab.view.webContents
  if (!wc || wc.isDestroyed()) return
  const paneId = tab.id
  const js = `(function(){
    if (document.getElementById('__dshPaneRoot')) return;
    var css = [
      '#__dshPaneRoot{position:fixed;top:10px;right:10px;z-index:2147483646;display:none;flex-direction:column;align-items:flex-end;gap:6px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;pointer-events:none;}',
      '#__dshPaneRoot.show{display:flex;}',
      '#__dshPaneBar{display:flex;gap:4px;pointer-events:auto;}',
      '#__dshPaneBar button{width:26px;height:26px;border:none;border-radius:7px;background:rgba(15,17,21,0.72);color:#FFFFFF;font-size:13px;line-height:1;cursor:pointer;display:flex;align-items:center;justify-content:center;box-shadow:0 2px 8px rgba(0,0,0,0.25);}',
      '#__dshPaneBar button:hover{background:rgba(30,35,44,0.92);}',
      '#__dshPaneClose:hover{background:rgba(214,30,30,0.92) !important;}',
      '#__dshPaneMenu{display:none;pointer-events:auto;background:rgba(21,24,29,0.95);border:1px solid rgba(255,255,255,0.08);border-radius:10px;box-shadow:0 6px 20px rgba(0,0,0,0.3);padding:5px;min-width:192px;}',
      '#__dshPaneMenu.open{display:block;}',
      '#__dshPaneMenu div{padding:8px 12px;border-radius:6px;color:#E8EAED;font-size:12px;white-space:nowrap;cursor:pointer;}',
      '#__dshPaneMenu div:hover{background:rgba(255,255,255,0.08);}'
    ].join('');
    var root = document.createElement('div'); root.id = '__dshPaneRoot';
    // 隐藏态同时落到 DOM（hidden 属性 → UA 的 [hidden]{display:none}）：
    // 下面这段 <style> 若被页面 CSP 拦掉/被清掉，光靠它“默认不可见”就失效，裸 DOM 会随页面滚动露出来。
    root.hidden = true;
    var st = document.createElement('style'); st.textContent = css;
    var bar = document.createElement('div'); bar.id = '__dshPaneBar';
    var btnMenu = document.createElement('button'); btnMenu.title = '更多分屏操作'; btnMenu.textContent = '\\u22EF';
    var btnClose = document.createElement('button'); btnClose.id = '__dshPaneClose'; btnClose.title = '关闭此分屏'; btnClose.textContent = '\\u2715';
    var menu = document.createElement('div'); menu.id = '__dshPaneMenu';
    var swap = document.createElement('div'); swap.textContent = '切换左右分屏';
    var reload = document.createElement('div'); reload.textContent = '刷新此页';
    var openTab = document.createElement('div'); openTab.textContent = '在新标签页中打开此网页';
    menu.appendChild(swap); menu.appendChild(reload); menu.appendChild(openTab);
    bar.appendChild(btnMenu); bar.appendChild(btnClose);
    root.appendChild(bar); root.appendChild(menu);
    var host = document.body || document.documentElement;
    host.appendChild(st); host.appendChild(root);
    var send = function(name, payload) { try { window.browserBridge.send(name, payload); } catch (e) {} };
    var hideMenu = function() { menu.classList.remove('open'); };
    btnClose.addEventListener('click', function() { hideMenu(); send('closePane'); });
    btnMenu.addEventListener('click', function() { menu.classList.toggle('open'); });
    swap.addEventListener('click', function() { hideMenu(); send('swapPanes'); });
    reload.addEventListener('click', function() { hideMenu(); send('fixPane', { id: '${paneId}' }); });
    openTab.addEventListener('click', function() { hideMenu(); send('paneToTab', { id: '${paneId}' }); });
    document.addEventListener('click', function(e) { if (!root.contains(e.target)) hideMenu(); }, true);
    window.addEventListener('blur', function() { hideMenu(); });
  })()`
  wc.executeJavaScript(js).catch(() => { /* 页面未就绪时静默，下次 did-finish-load 重试 */ })
}

// 清掉页面上残留的分屏浮层（裸 DOM + 随它注入的 <style>）。功能恒关时每次页面加载完都跑一遍：
// 只删自己注入的节点、不改写页面内容；只有真删到了才记一行日志（残留属于异常，不该是常规噪音）。
// 注入的 <style> 当年没设 id，只能按内容特征（含 __dshPaneRoot）识别。
function removePaneOverlay(tab) {
  const wc = tab.view && tab.view.webContents
  if (!wc || wc.isDestroyed()) return
  const js = `(function(){
    var removed = 0;
    var root = document.getElementById('__dshPaneRoot');
    if (root && root.parentNode) { root.parentNode.removeChild(root); removed++; }
    var styles = document.querySelectorAll('style');
    for (var i = 0; i < styles.length; i++) {
      var s = styles[i];
      if (s.textContent && s.textContent.indexOf('__dshPaneRoot') >= 0 && s.parentNode) {
        s.parentNode.removeChild(s);
        removed++;
      }
    }
    return removed;
  })()`
  let url = ''
  try { url = wc.getURL() || '' } catch { /* 取不到 URL 就只记条数 */ }
  wc.executeJavaScript(js)
    .then((n) => { if (n) log('分屏浮层残留已清理：' + n + ' 个节点' + (url ? ' @ ' + url : '')) })
    .catch(() => { /* 页面未就绪时静默 */ })
}

// 仅"分屏开启 + 本页是当前聚焦且正在展示的一侧"时显示控件（Edge 行为）
function refreshPaneOverlays() {
  if (!Config.tabsEnabled) return // 功能恒关：没有可显示的浮层，也不向页面下发任何指令
  for (const t of webTabs) {
    const wc = t.view && t.view.webContents
    if (!wc || wc.isDestroyed()) continue
    const shown = !!(webSplitOn && t.id === webFocusedId && (t.id === webActiveId || t.id === webRightId))
    // 显隐同时落到 DOM（hidden）与样式类：只改 class 的话，样式表一旦没生效就永远显示着
    wc.executeJavaScript(`(function(){var el=document.getElementById('__dshPaneRoot');if(el){var on=${shown};el.classList.toggle('show',on);el.hidden=!on;}})()`).catch(() => { /* noop */ })
  }
}

function webActivateTab(id) {
  if (!webTabs.find((t) => t.id === id)) return
  if (webSplitOn && webActiveId && webActiveId !== id) webRightId = webActiveId
  webActiveId = id
  webLayout()
}

function webCloseTab(id) {
  const idx = webTabs.findIndex((t) => t.id === id)
  if (idx < 0) return
  const tab = webTabs[idx]
  webTabs.splice(idx, 1)
  try { desktopShell.resetRecording() } catch { /* noop */ }
  try { if (webWin && !webWin.isDestroyed()) webWin.contentView.removeChildView(tab.view) } catch { /* noop */ }
  webMountedViews = webMountedViews.filter((v) => v !== tab.view)
  try { tab.view.webContents.close() } catch { /* noop */ }
  if (webRightId === id) webRightId = null
  if (webActiveId === id) webActiveId = webTabs.length ? (webTabs[idx - 1] || webTabs[0]).id : null
  if (webTabs.length < 2) { webSplitOn = false; webRightId = null }
  // 关闭最后一个标签 → 立即补一个全新标签（窗口永远至少有 1 个标签，避免内容区整片空白）
  if (webTabs.length === 0) webCreateTab()
  webLayout()
}

function webToggleSplit() {
  if (!Config.tabsEnabled) return // 功能恒关：分屏整体禁用
  webSplitOn = !webSplitOn
  if (webSplitOn && !webRightId) {
    if (webTabs.length > 1) {
      webRightId = webTabs.find((t) => t.id !== webActiveId).id
    } else if (webActiveId) {
      // 单标签分屏（Edge 行为）：复制当前页作为右分屏，原页保持左侧
      const cur = webTabs.find((t) => t.id === webActiveId)
      let url = uiUrl()
      try {
        const u = cur.view.webContents.getURL()
        if (u && u !== '' && !u.startsWith('about:')) url = u
      } catch { /* noop */ }
      const dup = webCreateTab(url, cur.title) // 新标签被激活为左，原标签被指为右
      dup.fromSplitDup = true
      const t = webActiveId
      webActiveId = webRightId
      webRightId = t
    } else {
      webSplitOn = false // 没有任何标签：分屏无从谈起，回退
    }
  } else if (!webSplitOn) {
    // 退出分屏：关闭由"单标签分屏"自动复制的右分屏（Edge 行为），正常标签保留
    const right = webTabs.find((t) => t.id === webRightId)
    if (right && right.fromSplitDup) webCloseTab(right.id)
    webRightId = null
  }
  webLayout()
}

function webSetRatio(r) {
  webSplitRatio = Math.min(0.8, Math.max(0.2, Number(r) || 0.5))
  webLayout()
}

function webSwap() {
  if (!webSplitOn || !webRightId || !webActiveId) return
  const t = webActiveId
  webActiveId = webRightId
  webRightId = t
  webLayout()
}

// 分屏菜单"在新标签页中打开此网页"：复制该分屏当前 URL 到新标签（保持会话视图），
// 然后关闭原分屏；剩余分屏铺满（Edge 行为：退出分屏回到单视图）
function webPaneToTab(id) {
  const tab = webTabs.find((t) => t.id === id)
  if (!tab || !webSplitOn || (id !== webActiveId && id !== webRightId)) return
  let url = uiUrl()
  try {
    const u = tab.view.webContents.getURL()
    if (u && u !== '' && !u.startsWith('about:')) url = u
  } catch { /* noop */ }
  // 先退出分屏再建新标签，避免 webCreateTab 把右视图指到旧标签
  webSplitOn = false
  webRightId = null
  webCreateTab(url, tab.title)
  webCloseTab(id)
  webLayout()
}

// 刷新"当前聚焦页面"（无聚焦则活动标签）：F5 / Ctrl+R / 顶栏 ↻ / 分屏 ⋯ 菜单共用入口
function webReloadFocusedPane() {
  const id = webFocusedId || webActiveId
  if (id) void webReloadPane(id)
}

// "修复"按钮：先确保服务在跑（没起才启动，已起不动它），再重载该标签为真实应用
async function webReloadPane(id) {
  const tab = webTabs.find((t) => t.id === id)
  if (!tab) return
  const wc = tab.view && tab.view.webContents
  if (!wc || wc.isDestroyed()) return
  tab.blank = false
  webPushState()
  // 插件操作正在改写 profile 且服务未运行：绝不绕过 profile 锁强行启动 DSH，继续留在插件加载说明页并推送最新进度。
  if (!server.running() && profileOpBusy()) {
    try { wc.loadURL(loadingUrl('plugin', tab.id, loadingParams())) } catch { /* noop */ }
    if (typeof pushLoadingProgress === 'function') pushLoadingProgress()
    return
  }
  // 服务没在跑 → 走统一启动入口（幂等；服务已在运行则直接返回，不打断会话）。
  // 先切到「正在启动」说明页给出即时反馈；若端口被占/环境未就绪，handleStart 会置 blockedReason / startWhenReady。
  if (!server.running()) {
    try { wc.loadURL(loadingUrl('start', tab.id, loadingParams())) } catch { /* noop */ }
    await handleStart()
  }
  const phase = servicePhase()
  // 就绪 → 真实页面；未就绪 → 状态说明页（说明 + 刷新按钮）；自检模式保持原逻辑
  const url = (SELF_TEST || phase === 'ready') ? uiUrl() : loadingUrl(reasonForPhase(phase), tab.id, loadingParams())
  try { wc.loadURL(url) } catch { /* noop */ }
}

// 关闭当前聚焦的分屏：分屏时关聚焦侧（左关左保留右），未分屏时关当前标签
function webCloseFocused() {
  if (!Config.tabsEnabled) return // 功能恒关：不关闭唯一标签
  if (!webSplitOn) { if (webActiveId) webCloseTab(webActiveId); return }
  if (webFocusedId && webFocusedId === webRightId) webCloseTab(webRightId)
  else if (webActiveId) webCloseTab(webActiveId)
  // Edge 行为：关闭任一侧即退出分屏，剩余一侧铺满
  webSplitOn = false
  webRightId = null
  webLayout()
}

// ---------- 独立窗口几何持久化（尺寸/位置/最大化，重启后恢复） ----------
function saveWebWindowState() {
  if (!webWin || webWin.isDestroyed()) return false
  try {
    // 最小化时绝不改写 webWindowMaximized 或常规尺寸（否则最大化→最小化→退出会丢掉最大化标记）
    if (webWin.isMinimized()) return false
    if (webWin.isMaximized()) {
      const changed = Config.webWindowMaximized !== true
      Config.webWindowMaximized = true
      return changed
    }
    const [w, h] = webWin.getSize()
    const [x, y] = webWin.getPosition()
    if (w >= 640 && h >= 480) {
      const changed = Config.webWindowWidth !== w || Config.webWindowHeight !== h
        || Config.webWindowX !== x || Config.webWindowY !== y || Config.webWindowMaximized !== false
      Config.webWindowWidth = w
      Config.webWindowHeight = h
      Config.webWindowX = x
      Config.webWindowY = y
      Config.webWindowMaximized = false
      return changed
    }
  } catch { /* noop */ }
  return false
}

let webStateSaveTimer = null
function scheduleSaveWebWindowState() {
  clearTimeout(webStateSaveTimer)
  webStateSaveTimer = setTimeout(() => {
    if (saveWebWindowState()) saveConfig()
  }, 500) // resize/move 事件密集，防抖后落盘
}

function openWebUi(opts = {}) {
  log('open DeepSeek Harness window')
  stopFlash() // 任何"打开"动作都视为已读提醒
  if (webWin && !webWin.isDestroyed()) {
    if (webWin.isMinimized()) webWin.restore()
    if (opts.console) {
      if (!opts.hidden) { try { webWin.show(); webWin.focus() } catch { /* noop */ } }
      showConsole(opts.consolePage || 'main')
    } else {
      if (opts.hideConsole && consoleIsOpen()) hideConsole()
      if (!opts.hidden) { try { webWin.show(); webWin.focus() } catch { /* noop */ } }
    }
    return
  }
  // 独立窗口尺寸：上次手动调整过的尺寸（≥最小）优先，否则默认 0.8×物理高、3:2
  const [defW, defH] = defaultWebSize()
  const webW = (Config.webWindowWidth >= 640 && Config.webWindowHeight >= 480) ? Config.webWindowWidth : defW
  const webH = (Config.webWindowWidth >= 640 && Config.webWindowHeight >= 480) ? Config.webWindowHeight : defH
  webWin = new BrowserWindow({
    width: webW,
    height: webH,
    minWidth: 640,
    minHeight: 480,
    show: !opts.hidden,
    frame: false, // 无边框：tab 栏即标题栏（Edge 式，-webkit-app-region: drag 拖动窗口）
    autoHideMenuBar: true,
    backgroundColor: '#F9FAFB',
    title: 'DeepSeek Harness',
    icon: path.join(ASSETS_DIR, 'ds.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'browser-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  })
  // session-end 只派发到窗口上（App 没有这个事件）：关机/注销时靠它清掉 active-run 标记。
  // 主窗口常驻，所以这一个挂点覆盖了"关掉窗口只剩托盘"的情形；处理体见文件末尾的 onSessionEnd。
  webWin.on('session-end', onSessionEnd)
  guardChromeNavigation(webWin.webContents, 'shell')
  // 控制台视图与窗口同生命周期：窗口创建后即可懒加载 index.html，但只有 showConsole 时才挂到标题栏下方。
  consoleSurfaceHandle = createConsoleSurface({
    ownerWindow: webWin,
    htmlPath: path.join(WWWROOT, 'index.html'),
    preloadPath: path.join(__dirname, 'preload.js'),
    onLayout: () => webLayout(),
    onError: (err) => log('console surface: ' + (err && err.message ? err.message : String(err))),
    onWebContents: (wc) => {
      attachContextMenu(wc, true) // 控制台保留旧面板的右键编辑/刷新/DevTools
      guardChromeNavigation(wc, 'console')
      wc.on('before-input-event', (e, input) => {
        if (input.type === 'keyDown' && input.key === 'F12') {
          e.preventDefault()
          try { wc.toggleDevTools() } catch { /* noop */ }
        }
      })
      // 控制台 webContents 真正拿到焦点（切回控制台 / 从别的应用回来）→ 重新校准当前页
      wc.on('focus', () => { if (consoleIsOpen()) notifyConsoleVisible() })
    },
  })
  // 定位：上次位置仍在某个显示器工作区内 → 原位恢复；否则居中（防拔掉副屏后窗口落在屏幕外）
  let posApplied = false
  if (Number.isInteger(Config.webWindowX) && Number.isInteger(Config.webWindowY)) {
    const px = Config.webWindowX
    const py = Config.webWindowY
    const onScreen = screen.getAllDisplays().some((d) => {
      const wa = d.workArea
      return px + webW > wa.x + 80 && px < wa.x + wa.width - 80 && py >= wa.y - 8 && py + 80 < wa.y + wa.height
    })
    if (onScreen) {
      try { webWin.setPosition(px, py) } catch { /* noop */ }
      posApplied = true
    }
  }
  if (!posApplied) {
    // 显式居中：基于主显示器工作区计算坐标（不依赖 center 选项，虚拟显示器环境下更可靠）
    try {
      const wa = screen.getPrimaryDisplay().workArea
      webWin.setPosition(Math.round(wa.x + (wa.width - webW) / 2), Math.round(wa.y + (wa.height - webH) / 2))
    } catch { /* noop */ }
  }
  if (Config.webWindowMaximized) {
    try { webWin.maximize() } catch { /* noop */ }
  }
  // 抢前台：确保窗口可见并置顶于当前层（远程串流场景防被遮挡；自检可要求隐藏创建）
  try { if (!opts.hidden) { webWin.show(); webWin.focus(); webWin.moveTop() } } catch { /* noop */ }
  log(`web win created: size=${webW}x${webH} bounds=${JSON.stringify(webWin.getBounds())}`)
  // 壳页面缩放固定 100%（Ctrl+滚轮只作用于页面视图）
  webWin.webContents.on('zoom-changed', () => {
    try { webWin.webContents.setZoomLevel(0) } catch { /* noop */ }
  })
  // 焦点在壳（标签栏）时 Ctrl+F 仍查找当前聚焦页面，F5 / Ctrl+R 仍刷新（默认菜单已移除，不会误触发壳重载）。
  // 归属判定与页面视图共用 page-keys.js，只是 scope 换成 shell：分屏一类在壳上没有上下文，不在这里接管。
  webWin.webContents.on('before-input-event', (_event, input) => {
    if (consoleIsOpen()) return // 控制台打开时不要刷新背后的 DSH 页面
    const tab = webFindFocusedTab()
    const hit = pageKeys.routeKey(input, {
      scope: pageKeys.SCOPE_SHELL,
      findOpen: !!(tab && tab.findOpen),
      findInputFocused: false, // 壳侧没有查找输入框的上下文
    })
    if (hit === null) return
    _event.preventDefault()
    switch (hit.action) {
      case 'find-open': void webOpenFind(); return
      case 'find-close': webFindClose(tab); return
      case 'find-prev': void webFindFromInput(tab, false); return
      case 'find-next': void webFindFromInput(tab, true); return
      case 'pane-reload': webReloadFocusedPane(); return
    }
  })
  attachContextMenu(webWin.webContents)
  webWin.on('resize', () => { webLayout(); scheduleSaveWebWindowState() })
  webWin.on('move', () => scheduleSaveWebWindowState())
  // 最小化→恢复 / 隐藏→显示 不一定触发 resize：显式重排，防止页面区残留零尺寸（整片灰）
  webWin.on('show', () => webLayout())
  webWin.on('restore', () => webLayout())
  // 「聚焦即已读」：与 openWebUi 的 stopFlash 同一语义，但覆盖**窗口本来就开着**的情况 ——
  // 用户 alt-tab / 点任务栏 / 直接点窗口把 DSH 切到前台时不会走 openWebUi（那是"打开"入口），
  // 于是原来只能靠点托盘才能让图标停止闪烁。
  webWin.on('focus', () => stopFlash())
  // 窗口重新获得焦点（alt-tab 回来）也重新校准：这条路不经过 showConsole，只靠 state 推送会漏。
  webWin.on('focus', () => { if (consoleIsOpen()) notifyConsoleVisible() })
  // 最大化状态变化 → 重排 + 壳按钮图标/提示实时切换（□ ↔ ❐）+ 持久化
  webWin.on('maximize', () => { webLayout(); webPushState(); saveWebWindowState() })
  webWin.on('unmaximize', () => { webLayout(); webPushState(); saveWebWindowState() })
  // 壳加载完成后再补一次状态：避免窗口创建与控制台自动打开同帧时，齿轮/标题栏状态推送被丢在加载前。
  webWin.webContents.on('did-finish-load', () => {
    webPushState()
    // 壳页面重载后把最近一次官方主题色补回去（当前可见的那一侧：控制台开着就发控制台的）
    if (consoleIsOpen() && lastConsoleThemeTokensJson) {
      try { webWin.webContents.send('dshl:theme-tokens', lastConsoleThemeTokensJson) } catch { /* noop */ }
    } else if (lastDshThemeTokensJson) {
      try { webWin.webContents.send('dshl:theme-tokens', lastDshThemeTokensJson) } catch { /* noop */ }
    }
  })
  webWin.loadFile(path.join(WWWROOT, 'browser.html')).catch(() => { /* noop */ })
  webCreateTab(undefined, undefined, { loading: !!opts.loading, loadingReason: opts.loadingReason }) // 首个标签页：后台加载，挂载即显示（loading=先开状态说明页）
  if (opts.console) showConsole(opts.consolePage || 'main')
  else webLayout()
  // 点 ✕ 只隐藏到后台继续运行（页面与会话保持存活），托盘退出时才真正关闭
  webWin.on('close', (e) => {
    if (!reallyExit) {
      e.preventDefault()
      webWin.hide()
      // 托盘引导提示只弹一次：首次关闭窗口时告知"未退出、缩到托盘"，之后静默隐藏。
      if (!Config.panelHideNotified) {
        Config.panelHideNotified = true
        saveConfig()
        notify('DeepSeek Harness', '已最小化到托盘，单击图标打开 DeepSeek Harness，右键可打开 DSHL 控制台')
      }
    }
  })
  webWin.on('closed', () => {
    if (consoleSurfaceHandle) { try { consoleSurfaceHandle.dispose() } catch { /* noop */ } }
    consoleSurfaceHandle = null
    if (updateWindowHandle) { try { updateWindowHandle.dispose() } catch { /* noop */ } }
    updateWindowHandle = null
    webWin = null
    webTabs = []
    webMountedViews = []
    webActiveId = null
    webRightId = null
    webFocusedId = null
    webSplitOn = false
  })
}

// 服务就绪时自愈：逐个检查标签页视图，状态说明页/空白错误页 → 重新加载真实应用；健康页面不打扰
// force=true：无条件重载所有标签（DSH 版本升级后必须用新版本页面替换旧会话）
async function refreshWebUiOnReady(force = false) {
  for (const t of webTabs) {
    const wc = t.view.webContents
    if (wc.isDestroyed()) continue
    if (force || (wc.getURL() || '').includes('loading.html') || await isPageBlank(wc)) {
      try { wc.loadURL(uiUrl()) } catch { /* noop */ }
    }
  }
}

// 把 WebUI 窗口所有标签切到状态说明页（DSH 更新/重启期间给出文字说明与进度，避免白屏）
function webLoadTabs(reason) {
  if (SELF_TEST) return
  beginLoadingProgress(reason) // 说明页出现即开始记步骤（reason 没有步骤表就不显示）
  for (const t of webTabs) {
    const wc = t.view && t.view.webContents
    if (wc && !wc.isDestroyed()) {
      t.blank = true
      try { wc.loadURL(loadingUrl(reason, t.id, loadingParams())) } catch { /* noop */ }
    }
  }
  webPushState()
}

// 启动失败/阶段变化后：把还在显示"启动中"的说明页刷新为当前实际状态（未启动/重启中/卡住）
// 观察点（2026-10 加）：新加的四类失败页（recovery-plan.js 派生的）在野外到底会不会出现？
// 合成场景很难造 —— 当前 dsh 对第三方插件失败只写 warning、不阻断启动，所以 pluginFailed /
// settingsInvalid 至今没被真实观察到。与其再钻沙箱，不如留一行日志让**真实使用**回答"可达性"：
// 第一次真出现时日志里就有 reason/kind/targets。只在四类里记（常态页每次状态变化都刷新，记了是噪音），
// 且按签名去重（同一种失败反复刷新不该刷屏）。
let lastRecoveryPageLogged = ''
function noteRecoveryPageShown(reason) {
  if (!recoveryPlan.PAGE_REASONS.includes(reason)) return
  try {
    const f = bootFailureState() || {}
    const targets = Array.isArray(f.targets) ? f.targets : []
    const sig = reason + '|' + (f.kind || '') + '|' + targets.join(',')
    if (sig === lastRecoveryPageLogged) return // 同一种失败只记一次
    lastRecoveryPageLogged = sig
    log(`recovery: page reason=${reason} kind=${f.kind || '-'} target=${f.target || '-'}`
      + ` targets=${targets.length ? targets.join('、') : '-'} streak=${f.count || 0}`)
  } catch (e) { log('recovery: page note failed: ' + ((e && e.message) || String(e))) }
}

async function refreshWebUiPhase() {
  if (SELF_TEST) return
  const reason = reasonForPhase(servicePhase())
  noteRecoveryPageShown(reason)
  for (const t of webTabs) {
    const wc = t.view.webContents
    if (wc.isDestroyed()) continue
    if ((wc.getURL() || '').includes('loading.html')) {
      try { wc.loadURL(loadingUrl(reason, t.id, loadingParams())) } catch { /* noop */ }
    }
  }
}

// 崩溃提示分级（控制台据此决定"红卡+恢复入口"还是"中性一行"）：
// 本次运行里出现配置回退 / 自动恢复已停止 → alert；24 小时内第 2 次 → notice；单次无影响 → info。
function crashNoticeSeverity() {
  const hasPreviousRun = !!(runGuardHandle && runGuardHandle.previousRun)
  return crashNote.severityFor({
    hasPreviousRun,
    streak: Config.crashStreak,
    hasImpact: !!(lastRecoveryAt || autoRestartStopped),
  })
}

// ---------- 状态 ----------
function stateJson() {
  let logTail = ''
  try {
    // 日志与反馈页唯一日志区：给足最近 60 行（文件本身只在打开日志文件夹时看全套）
    const lines = fs.readFileSync(TRAY_LOG, 'utf8').split(/\r?\n/)
    logTail = lines.slice(-60).join('\n')
  } catch { /* noop */ }
  const marketState = market.getState()
  return JSON.stringify({
    running: server.running(),
    owned: server.owned(),
    // 服务来源：owned=本工具拉起 / claimed=认领的 DSH 自重启后继 / external=接管外部实例 / none=未运行
    origin: server.origin(),
    managed: server.managed(),
    settling: server.settling, // 交接裁决中（控制台不能塌成"已停止"）
    authPending: server.authPending, // 服务在跑但缺访问凭据，需要一次由启动器发起的重启
    hasLaunchToken: !!server.launchUrl,
    handover: server.handover || null,
    restartRetryPending: restartRetryPending(),
    phase: servicePhase(), // starting | restarting | ready | stopped（控制台"启动中…"状态与按钮禁用依赖它）
    pid: server.displayPid(),
    url: WEB_URL,
    port: PORT,
    blocked: server.blockedReason || '',
    suggestedPort: server.suggestedPort || 0,
    // 服务侧失败的一句话真因（来自子进程 stderr）：控制台据此在日志卡片顶部显示原因行。
    // 只在确实有未处理的失败时非空（成功就绪会清掉），所以不会长期占版面。
    serviceError: lastServiceError || '',
    serviceErrorKind: (lastBootFailureInfo && lastBootFailureInfo.kind) || '',
    // 本次启动失败的完整分类（kind/target/reason/count）。此前只下发 kind 且界面零引用，
    // target（到底哪个包）连界面都拿不到 —— 恢复页据此显示"是什么坏了 + 该点哪个动作"。
    // 只做纯计算、不做 IO：stateJson 会被 broadcastState 高频调用。
    bootFailure: bootFailureState(),
    version: app.getVersion(),
    firstRun: firstRun,
    pluginSetup: { ...pluginSetup, choice: Config.pluginSetupChoice, selectedIds: Config.pluginSetupSelectedIds, declined: pluginSetupDeclinedIds() },
    pluginSetupLive: {
      preparing: !!pluginSetupMeta.preparing,
      startedAt: pluginSetupMeta.startedAt || 0,
      detail: pluginSetupMeta.detail || '',
      cancelling: !!pluginSetupMeta.cancelling,
      log: pluginSetupMeta.log.slice(-40),
    },
    pluginSetupPlugins: pluginSetupPlugins(),
    autostart: autostartEnabled(),
    notify: Config.notify,
    autoRestart: Config.autoRestart,
    tabsEnabled: Config.tabsEnabled,
    // 桌面快捷键模式：enabled=开关；active=本次真正切了 desktop runtime；reason=未激活的稳定原因（控制台文案依据）。
    // 注意：这里只读内存/小文件，不做进程探测（进程启动时刻已在闸门刷新时算过）。
    desktopShell: (() => {
      let signin = { installed: false, version: '', installedAtMs: 0 }
      try {
        const s = desktopSignin.getState()
        signin = { installed: !!s.installed, version: s.version || '', installedAtMs: s.installedAtMs || 0 }
      } catch { /* noop */ }
      let bridge = { ready: false, version: '', error: '' }
      try {
        const b = desktopShell.getState()
        bridge = { ready: !!b.ready, version: b.version || '', error: b.error || '' }
      } catch { /* noop */ }
      return {
        enabled: Config.desktopShell === true,
        active: desktopShellModeActive(),
        reason: desktopGate.reason,
        restartPending: desktopShellTogglePending,
        autoEnabledFor: Config.desktopShellAutoEnabledFor || '',
        bridge,
        signin,
      }
    })(),
    consoleOpen: consoleIsOpen(),
    zoom: Config.consoleZoom, // 界面缩放：控制台与 DSH 页同值
    cssZoom: Config.consoleZoom,
    webZoom: Config.webZoom,
    zoomDefault: defaultWebZoomPct(), // 「恢复默认」按钮只在当前值不等于默认时显示
    // 控制台自己的明暗跟随 DSH 的解析结果（DSH 未采样/不在 → system 跟随系统），不再有独立主题设置
    theme: dshResolvedTheme(),
    titlebarColor: Config.titlebarColor || 'dsh',
    consoleNavWidth: consoleNavWidthPx(),
    env: envDetect.envSummary(envReport),
    // Node.js 强制迁移闸门：needed=true 时界面只留「升级」和「退出启动器」
    nodeGate: nodeGateState(),
    // 升级代价预判（只读）：目标版本下哪些插件会被 DSH 门禁拒绝；没有待升级版本时为 null
    // nodeUpgradeAvailable：控制台据此决定「打开运行环境」按钮是否真的能落到升级入口上
    // （与更新窗口的 updateStateSnapshot 同源，两条数据链都必须带）。
    dshUpdate: Object.assign({}, dshUpdater.getState(), {
      pluginCompat: dshPluginCompat(),
      nodeUpgradeAvailable: !!(envReport && envReport.nodeUpgrade),
    }),
    launcherChannel: Config.launcherChannel,
    launcherUpdateSource: Config.launcherUpdateSource,
    log: logTail,
    // 稳定性状态（控制台"上次未正常退出/已回退配置"提示用）
    lastExit: runGuardHandle ? (runGuardHandle.previousRun ? 'crashed' : 'clean') : 'unknown',
    lastCrashAt: (runGuardHandle && runGuardHandle.previousRun && runGuardHandle.previousRun.startedAt) || '',
    // 是否还要展示崩溃提示：该次崩溃已被用户"知道了/关闭"过就不再重复打扰（不可读 marker 用固定哨兵）
    crashNotice: (() => {
      const prev = runGuardHandle && runGuardHandle.previousRun
      if (!prev) return false
      const key = prev.startedAt || (prev.unreadable ? 'unreadable' : '')
      return !!key && key !== Config.crashNoticeDismissed
    })(),
    crashStreak: Config.crashStreak,
    crashSeverity: crashNoticeSeverity(),
    recoveredAt: lastRecoveryAt || '',
    autoRestartStopped: autoRestartStopped,
    notifyCategories: Config.notifyCategories,
    // 使用量统计：只暴露"是否开启/是否已配置接收端/上次成功时间"，不把接收地址下发给页面
    usageStats: {
      enabled: Config.usageStats !== false,
      endpointConfigured: !!Config.usageStatsUrl,
      lastAt: Number(Config.usageStatsAt) || 0,
    },
    // 恢复页数据：健康检查点 + 最近回退 + 崩溃提示（控制台只读）
    // 回退动作走两阶段：previewHealthRestore 签发一次性凭据 → healthRestore 核销执行
    recovery: {
      lastExit: runGuardHandle ? (runGuardHandle.previousRun ? 'crashed' : 'clean') : 'unknown',
      lastCrashAt: (runGuardHandle && runGuardHandle.previousRun && runGuardHandle.previousRun.startedAt) || '',
      crashNotice: !!(runGuardHandle && runGuardHandle.previousRun && runGuardHandle.previousRun.startedAt !== Config.crashNoticeDismissed),
      recoveredAt: lastRecoveryAt || '',
      backupFile: lastRestoreBackup || '',
      autoRestartStopped: autoRestartStopped,
      checkpoints: recoveryCheckpoints(),
    },
    pluginMarket: marketState,
    plugins: buildPluginCatalog(marketState, Config.pluginNotes),
    // 插件冲突的"界面未就绪"事实 + 安全模式入口（主页面警示卡与恢复页共用）
    pluginUi: pluginUiState(),
    pluginInstallAll: {
      running: pluginInstallAllRunning,
      kind: pluginBatchKind, // 'install' | 'update'：两个按钮据此决定谁显示进度
      target: pluginInstallAllTarget,
      done: pluginInstallAllDone,
      current: pluginInstallAllCurrent,
      error: pluginInstallAllError,
      // 这批跑完的最后结果（页面据此播一次 toast；见 app.js renderInstallAll）
      result: pluginBatchResult || null,
    },
    // 插件写锁（profile 锁）：占用期间所有卡片按钮/开关/批量按钮都要禁用 ——
    // 否则用户点了才发现"另一个插件操作正在进行"（日志里那一串 profile-lock 拒绝就是这么来的）。
    pluginOp: {
      busy: profileOpBusy(),
      label: (profileOp && profileOp.label) || '',
    },
    // npm 版本查询失败的插件（限流/网络）：页面在刷新后提示"暂时无法判断更新"，不装作已是最新
    pluginVersionQueryErrors: [...npmVersionErrors.keys()],
    // 插件变更已落到 profile 但还没重启生效：控制台顶部提示条据此显示「立即重启」
    pluginPendingRestart: {
      count: (Config.pluginPendingRestart && Config.pluginPendingRestart.count) || 0,
      names: (Config.pluginPendingRestart && Config.pluginPendingRestart.names) || [],
      mode: (Config.pluginPendingRestart && Config.pluginPendingRestart.mode) || 'restart',
    },
    // 插件安装的环境级故障（与具体插件无关）：插件页据此把 N 条「操作失败」收敛成一条解释
    pluginEnvIssue: pluginEnvIssue
      ? {
        kind: pluginEnvIssue.kind,
        title: pluginEnvIssue.title,
        reason: pluginEnvIssue.reason,
        entries: pluginEnvIssue.entries,
        recoversAt: pluginEnvIssue.recoversAt,
        names: pluginEnvIssue.names,
        retryCount: (pluginEnvIssue.retry || []).length,
        // 构建脚本审批：给「允许构建并重试」用的精确 包@版本 清单
        builds: (pluginEnvIssue.builds || []).slice(),
        // 版本门禁失败：给「授权并重试」用的精确 包@版本 清单（含 dsh 版本，界面据此说清作用范围）
        grants: (pluginEnvIssue.grants || []).map((g) => ({
          packageName: g.packageName,
          version: g.version,
          dshVersion: g.dshVersion,
          label: g.label,
        })),
        at: pluginEnvIssue.at,
      }
      : null,
    pluginEnvNote: pluginEnvNote || '',
    // 默认代装因版本门禁没装上的那批（待用户确认的弹窗）：控制台据此弹一次并把用户引导到插件管理页
    pluginGateNotice: Config.pluginGateNotice || null,
    diagnosticsDir: DIAG_DIR,
  })
}

let lastBroadcast = ''
function broadcastState() {
  const json = stateJson()
  if (json === lastBroadcast) return
  lastBroadcast = json
  if (consoleSurfaceHandle) consoleSurfaceHandle.send('dsh:state', json)
  webPushState() // WebUI 壳同步服务阶段（白屏说明文案依赖）
  scheduleTrayRebuild() // 托盘状态行/更新行跟随（内部节流 ≥1s）
}

// 判断 WebUI 窗口当前是否正在被用户聚焦（聚焦时不弹提醒、不闪烁图标）
function webUiFocused() {
  try { return !!(webWin && !webWin.isDestroyed() && webWin.isFocused()) } catch { return false }
}

// ---------- 通知 dropbox 扫描（dsh-notify 插件投递） ----------
function scanNotify() {
  let file = null
  try {
    const files = fs.readdirSync(NOTIFY_DIR).filter((f) => f.endsWith('.json')).sort()
    if (!files.length) return
    file = path.join(NOTIFY_DIR, files[0])
  } catch { return }
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (doc && typeof doc.title === 'string' && doc.title && typeof doc.message === 'string' && doc.message) {
      if (Config.notify && !webUiFocused()) {
        startFlash()
        notify(doc.title, doc.message, typeof doc.url === 'string' ? doc.url : WEB_URL)
      }
    }
  } catch (err) { log('failed to parse notify file: ' + err.message) }
  try { fs.unlinkSync(file) } catch { /* noop */ }
}

function clearStaleNotify() {
  try {
    for (const f of fs.readdirSync(NOTIFY_DIR)) {
      if (f.endsWith('.json')) { try { fs.unlinkSync(path.join(NOTIFY_DIR, f)) } catch { /* noop */ } }
    }
  } catch { /* dir missing */ }
}

// 非自有世代（认领的自重启后继 / 接管的外部实例）看护状态：连续负样本计数 + 持有者复核节流
let trackedDownTicks = 0
let ownerCheckTicks = 0
let watchTrackedInFlight = false

async function watchTrackedService() {
  if (watchTrackedInFlight || reallyExit) return
  watchTrackedInFlight = true
  try {
    const trackedPid = server.claimed() ? server.claimedPid : server.adoptedPid
    const up = server.claimed() ? server.claimedAlive : server.adoptedAlive
    if (await portOpen()) {
      trackedDownTicks = 0
      if (!up) {
        if (server.claimed()) server.claimedAlive = true
        else server.adoptedAlive = true
        log(`服务重新在线（PID ${trackedPid}）`)
        void refreshWebUiOnReady() // 错误页/空白页需要一次补拉
        void refreshDesktopShellGate('watchdog-online')
        broadcastState()
      }
      // 端口有应答 ≠ 应答者还是原来那个进程：定期复核持有者，否则认领状态会悄悄失真
      if (++ownerCheckTicks >= OWNER_VERIFY_EVERY_TICKS) {
        ownerCheckTicks = 0
        const listener = await findListenPid()
        if (listener && trackedPid && listener !== trackedPid) {
          log(`端口持有者已变化（PID ${trackedPid} → ${listener}），重新裁决`)
          lifecycle.emit('service.handover', { fromPid: trackedPid, toPid: listener, verdict: 'recheck', source: 'watchdog', port: PORT, elapsedMs: 0 })
          server.settling = false
          if (server.claimed()) clearClaimed()
          else { server.adoptedPid = 0; server.adoptedAlive = false }
          server.handoverPromise = runHandover(trackedPid, null, null).catch((err) => {
            server.settling = false
            server.settlingServing = false
            log('watchdog handover recheck failed: ' + (err && err.message ? err.message : String(err)))
          })
        }
      }
      return
    }
    // 端口没人应答：先分清"还在交接/正在 bind"与"真的没了"
    const listener = await findListenPid()
    if (listener && listener !== trackedPid) {
      trackedDownTicks = 0
      server.settling = false
      if (server.claimed()) clearClaimed()
      else { server.adoptedPid = 0; server.adoptedAlive = false }
      server.handoverPromise = runHandover(trackedPid, null, null).catch((err) => {
        server.settling = false
        server.settlingServing = false
        log('watchdog handover switch failed: ' + (err && err.message ? err.message : String(err)))
      })
      return
    }
    if (!handover.shouldDeclareGone({ downStreak: ++trackedDownTicks, tickMs: TRACK_WATCHDOG_MS, confirmMs: ADOPT_DOWN_CONFIRM_MS })) return
    if (!up) return // 早已判定消失，不重复通知
    if (server.claimed()) { clearClaimed(); server.handoverPromise = null }
    else { server.adoptedPid = 0; server.adoptedAlive = false }
    trackedDownTicks = 0
    void refreshDesktopShellGate('watchdog-down')
    log(`服务端口连续 ${Math.round(ADOPT_DOWN_CONFIRM_MS / 1000)}s 无人应答（原 PID ${trackedPid || '未知'}）：进入交接裁决，确认是否有后续进程`)
    server.settlingServing = false
    server.handoverPromise = runHandover(trackedPid, null, null).catch((err) => {
      server.settling = false
      server.settlingServing = false
      log('watchdog handover failed: ' + (err && err.message ? err.message : String(err)))
    })
    broadcastState()
  } finally {
    watchTrackedInFlight = false
  }
}

// ---------- 使用量统计（可关闭；不阻塞启动，失败静默） ----------
// 启动后先让服务与页面就绪，再发首条统计：15s 后再看，避免和 DSH 初始化抢磁盘/CPU。
const USAGE_STATS_FIRST_DELAY_MS = 15000
const USAGE_STATS_RETRY_MS = 30 * 60 * 1000
let usageStatsFirstAt = Date.now() + USAGE_STATS_FIRST_DELAY_MS
let usageStatsRetryAt = 0
let usageStatsInFlight = null

function maybeSendUsageStats() {
  if (SELF_TEST || !Config.usageStats || !Config.usageStatsUrl) return
  if (usageStatsInFlight) return
  if (!envReady() || !envReport || !envReport.plan) return
  const now = Date.now()
  if (now < usageStatsFirstAt || now < usageStatsRetryAt) return
  if (!usageStats.shouldReport({ enabled: true, lastAt: Config.usageStatsAt, now, intervalMs: usageStats.REPORT_INTERVAL_MS })) return
  const payload = usageStats.buildPayload({
    launcherVersion: app.getVersion(),
    launcherChannel: Config.launcherChannel,
    dshVersion: envReport.plan.dshVersion,
    dshChannel: Config.dshChannel,
    platform: process.platform,
    release: os.release(),
  })
  if (!payload) {
    // 版本信息还不完整（环境探测尚未给出实际 DSH 版本）：1 分钟后再看，不报假数据
    usageStatsRetryAt = now + 60 * 1000
    return
  }
  usageStatsInFlight = usageStats.sendReport({ endpoint: Config.usageStatsUrl, payload })
    .then((result) => {
      if (result.ok) {
        Config.usageStatsAt = Date.now()
        try { saveConfig() } catch { /* noop */ }
        log('usage-stats: 已上报本日使用量样本（不含任何设备标识）')
      } else {
        usageStatsRetryAt = Date.now() + USAGE_STATS_RETRY_MS
        logThrottled('usage-stats-failed', 'usage-stats: 上报失败（不影响使用，30 分钟后再试）：' + (result.error || ''))
      }
    })
    .catch((error) => {
      usageStatsRetryAt = Date.now() + USAGE_STATS_RETRY_MS
      logThrottled('usage-stats-failed', 'usage-stats: 上报异常（不影响使用）：' + ((error && error.message) || String(error)))
    })
    .finally(() => { usageStatsInFlight = null })
}

let tickTimer = null
function onTick() {
  if (reallyExit || exitCleanupComplete) return
  // 环境未就绪时周期性重测（缓存 30s 节流），用户在外部装好 Node/DSH 后自动就绪；
  // 启动首探期（含中断更新自愈 + 首次强探）与任意强探在途期间不发非强制重测，避免半成品探测/并发干扰。
  if (!envReady() && !startupBootstrapInFlight && envForceRefreshCount === 0) void refreshEnv(false)
  maybeSendUsageStats()
  expirePluginReceipts() // 动作回执超时兜底：不重启的机器上也要自己退场
  pollManagedPluginDiskChanges() // fs.watch 漏事件兜底：插件状态文件的指纹变了就补一次状态同步
  maybeStartDeferred() // 安装完成/启动请求时环境未就绪 → 就绪后自动补启动
  if (envReady()) void maybeRepairPnpm() // pnpm 缺失/版本不匹配时后台对齐一次
  if (envReady() && server.running()) void maybeAutoInstallRecommendedPlugins() // 服务就绪时补装默认代装插件（含手机连接）
  if (envReady() && server.running()) void maybeRemoveRetiredPlugins() // 服务就绪时清理退役插件（成功即记账，之后不再读 profile）
  // 交接裁决自己驱动状态，不叠第二份探测
  if (!server.settling && (server.claimed() || server.adoptedPid)) void watchTrackedService()
  scanNotify()
}

// ---------- 问题反馈（飞书群机器人 webhook：POST 到固定地址，作者群内即时收到） ----------
const FEEDBACK_BODY_MAX = 60000 // 反馈正文上限（本地落盘同样截断，避免异常超大文件；发送侧另有分片兜底）
const FEISHU_WEBHOOK_RE = /^https:\/\/open\.feishu\.cn\/open-apis\/bot\/v2\/hook\/[0-9a-fA-F-]+$/

// 内置反馈通道：assets/feishu-webhook.txt（.gitignore 排除，不进仓库；打包时随安装包分发）
// 群机器人 webhook 仅能向指定群发文本消息，泄露可随时在群设置里重置，风险面小
function embeddedFeishuWebhook() {
  try {
    const t = fs.readFileSync(path.join(ASSETS_DIR, 'feishu-webhook.txt'), 'utf8').trim()
    return FEISHU_WEBHOOK_RE.test(t) ? t : ''
  } catch { return '' }
}

// 生效通道 = config.json 手动覆盖（作者换群用，界面无入口）|| 内置
function effectiveFeishuWebhook() {
  const custom = String(Config.feedbackWebhook || '').trim()
  return FEISHU_WEBHOOK_RE.test(custom) ? custom : embeddedFeishuWebhook()
}

// 长度问题改由 feedback-pack.js 处理：先把重复行折叠，再按**字符**（飞书口径）分片发送。
// 旧实现是按 UTF-8 字节截断单条消息 —— 中文场景下会"看着没超却仍被飞书截断"，且超限即丢尾部。

// 发送文本消息到飞书群机器人：成功返回 true，失败抛出可读错误（含飞书错误码）。
// `retryable` 标记限流/服务端抖动这类"重试有意义"的失败，交给 sendChunked 退避重试；
// webhook 失效、参数错误等重试也没用，直接失败（避免把同一份日志反复灌进群里）。
async function sendToFeishu(text, hook) {
  const url = hook || effectiveFeishuWebhook()
  const fetchFn = (typeof electronNet !== 'undefined' && electronNet && typeof electronNet.fetch === 'function')
    ? electronNet.fetch.bind(electronNet)
    : fetch
  const ac = typeof AbortController === 'function' ? new AbortController() : null
  const timer = ac ? setTimeout(() => { try { ac.abort() } catch { /* noop */ } }, 15000) : null
  let res
  try {
    res = await fetchFn(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msg_type: 'text', content: { text } }),
      ...(ac ? { signal: ac.signal } : {}),
    })
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw Object.assign(new Error('请求超时（15 秒）'), { retryable: true })
    }
    throw err
  } finally {
    if (timer) clearTimeout(timer)
  }
  const data = await res.json().catch(() => ({}))
  const msg = String(data.msg || data.StatusMessage || '')
  const throttle = /too many|rate|frequen|限流|频繁/i.test(msg)
  if (!res.ok && data.code === undefined) {
    throw Object.assign(new Error('HTTP ' + res.status), { retryable: res.status === 429 || res.status >= 500 })
  }
  if (data.code !== 0 && data.StatusCode !== 0) {
    throw Object.assign(new Error(msg || ('飞书错误码 ' + data.code)), {
      retryable: res.status === 429 || res.status >= 500 || throttle,
    })
  }
  return true
}

function tailOf(file, lines) {
  try {
    const txt = fs.readFileSync(file, 'utf8')
    return txt.split(/\r?\n/).slice(-lines).join('\n')
  } catch { return '(无日志文件：' + path.basename(file) + ')' }
}

// ---------- 运行日志的来源切换 ----------
// 原来控制台只有一个日志区，读的是**启动器自己的** dshl.log；而"服务为什么起不来"写在
// 子进程的 server.err.log 里，那条路径只在「导出诊断报告」里出现。
// 于是最典型的场景变成：通知说"请打开控制台查看日志" → 用户打开 → 只看到
// `starting DSH web` / `DSH exited unexpectedly`，没有一行解释。
const LOG_SOURCES = {
  launcher: { label: '启动器', file: () => TRAY_LOG, lines: 60 },
  'server-err': { label: '服务错误', file: () => ERR_LOG, lines: 120 },
  'server-out': { label: '服务输出', file: () => OUT_LOG, lines: 120 },
}

/**
 * 读一个日志来源的尾部若干行。文本统一走 redact()：server.out.log 里会有一次性 launch token。
 * @param {string} source launcher | server-err | server-out
 * @param {number} [lines]
 */
function readLogSource(source, lines) {
  const key = String(source || 'launcher')
  const spec = LOG_SOURCES[key]
  if (!spec) return { ok: false, source: key, error: '未知的日志来源' }
  const n = Math.min(Math.max(Math.floor(Number(lines)) || spec.lines, 1), 500)
  const file = spec.file()
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(-n).join('\n').trim()
  } catch { text = '' }
  return {
    ok: true,
    source: key,
    label: spec.label,
    file: path.basename(file),
    lines: n,
    text: text ? redact(text) : '',
  }
}

function buildFeedbackPack(text, contact, includeLogs) {
  const version = app.getVersion()
  const subject = `[DSHL 反馈] v${version} - ${String(text).slice(0, 40).replace(/\r?\n/g, ' ')}`
  const env = envDetect.envSummary(envReport)
  const parts = [
    '# DeepSeek Harness Launcher 问题反馈',
    '',
    '## 问题描述',
    text,
  ]
  if (contact) parts.push('', '## 联系方式', contact)
  parts.push('', '## 环境信息',
    `- 版本：v${version}`,
    `- 平台：${process.platform} ${os.release()}`,
    `- 服务地址：${WEB_URL}（端口 ${PORT}）`,
    `- 服务状态：${server.running() ? '运行中' : '已停止'}${server.blockedReason ? '（' + server.blockedReason + '）' : ''}`,
    `- 环境就绪：${envReady() ? '是' : '否'}`,
    `- 环境报告：${JSON.stringify(env)}`,
  )
  const fullParts = parts.slice()
  if (includeLogs) {
    // 折叠重复行再入正文：反馈日志的长度主因是同一种错误/生命周期事件重复几十次（见 feedback-pack.js）。
    // 只带「启动器时间线 + 服务错误」两段：server.out.log 是例行心跳/模型列表，信息量低且会顶出额外的
    // 飞书消息，不再附带（日志仍在 ~/.dsh/dshl-logs 里，需要时作者会另行索取）。
    parts.push('', '## 日志 dshl.log（末尾 120 行）', '```', compactLog(tailOf(TRAY_LOG, 120)), '```')
    parts.push('', '## 日志 server.err.log（末尾 60 行）', '```', compactLog(tailOf(ERR_LOG, 60)), '```')
    fullParts.push('', '## 日志 dshl.log（末尾 120 行，未折叠）', '```', tailOf(TRAY_LOG, 120), '```')
    fullParts.push('', '## 日志 server.err.log（末尾 60 行，未折叠）', '```', tailOf(ERR_LOG, 60), '```')
  }
  const raw = parts.join('\n')
  const rawFull = fullParts.join('\n')
  let body = raw
  if (body.length > FEEDBACK_BODY_MAX) body = body.slice(0, FEEDBACK_BODY_MAX) + '\n\n…（超出长度限制，已截断）'
  // 统一脱敏：server.out/err 是 DSH 子进程 stdout/stderr 原样落盘（含 "?token=<一次性启动令牌>"），
  // 反馈正文会 POST 到外部 webhook，因此落盘与发送前都必须过 redact（dshl.log 在写入时已脱敏）。
  body = redact(body)
  const ts = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  const dir = path.join(LOG_DIR, 'feedback')
  try { fs.mkdirSync(dir, { recursive: true }) } catch { /* noop */ }
  const filePath = path.join(dir, `feedback-${ts}.md`)
  try { fs.writeFileSync(filePath, body, 'utf8') } catch { /* noop */ }
  // 另存一份**未折叠**原文：折叠只丢"完全重复的行"，但排查时想看完整时间线还有这一份
  const fullPath = path.join(dir, `feedback-${ts}.full.md`)
  try { fs.writeFileSync(fullPath, redact(rawFull).slice(0, FEEDBACK_BODY_MAX * 4), 'utf8') } catch { /* noop */ }
  return { subject, body, filePath, fullPath }
}

// ---------- IPC 命令桥（Bridge.cs 移植） ----------
// 判定规则在 trust.js（纯函数、可单测）；这里只把 event.sender 归类成描述对象。
// 自己人：控制台（index.html，挂 console WebContentsView）与独立窗口壳（browser.html）——全部命令放行。
// 必须封死的是挂在每个页面视图上的 browser-preload 桥：DSH 页面（或用户在其中跳转到的任意站点）
// 若能在同页拿到 window.browserBridge，就能调 browser:* 改端口/重启服务/关窗口。
// 唯一例外：说明页（loading.html）挂在标签视图里，webContents 不等于控制台/窗口壳，它自己那几条
// 按钮要能用——按"必须是本机 loading.html 且只放行白名单命令"放行（trust.js 的 LOADING_PAGE_COMMANDS）。
const normalizeFileDrive = (u) => IS_WIN ? String(u || '').replace(/^file:\/\/\/([a-z]):\//i, (_, d) => `file:///${d.toUpperCase()}:/`) : String(u || '')
const LOADING_PAGE_URL = normalizeFileDrive(pathToFileURL(path.join(WWWROOT, 'loading.html')).href)
// 控制台/窗口壳只允许停留本机 wwwroot 页面（senderOf 与导航守卫共用这一份判据）。
const WWWROOT_URL = normalizeFileDrive(pathToFileURL(WWWROOT).href)
function isLocalWwwrootUrl(url) {
  const value = normalizeFileDrive(url)
  return value === WWWROOT_URL || value.startsWith(WWWROOT_URL + '/')
}

/**
 * 受信任的本地页面（控制台 / 窗口壳）一律禁止导航到外部内容：
 * 它们的 webContents 身份等于"自己人"，一旦被导航到网页，preload 桥会跟着新文档重装，
 * 外部页面就能调 `dsh:cmd`。命中外部 http(s) 时改交系统浏览器，行为不比原来差。
 */
function guardChromeNavigation(wc, label) {
  if (!wc || typeof wc.on !== 'function') return
  const block = (event, url) => {
    const target = String(url || '')
    try { event.preventDefault() } catch { /* noop */ }
    log(`${label}: 拦截页面导航到 ${target.slice(0, 200)}`)
    if (/^https?:\/\//iu.test(target)) { try { void shell.openExternal(target) } catch { /* noop */ } }
  }
  const check = (event, url) => { if (!isLocalWwwrootUrl(url)) block(event, url) }
  try { wc.on('will-navigate', check) } catch { /* noop */ }
  try { wc.on('will-redirect', check) } catch { /* noop */ }
}

// 页面不需要摄像头/麦克风/屏幕共享/定位/串口……这些默认策略会直接授予；
// 且只对受信任的本机来源（DSH 页面与本地 wwwroot）放行剪贴板与通知，第三方页面一律拒绝。
const ALLOWED_PERMISSIONS = new Set(['notifications', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen', 'pointerLock'])
function isPermissionOriginTrusted(originOrUrl) {
  const raw = String(originOrUrl || '')
  if (!raw) return false
  return trust.isDshAppUrl(raw, WEB_URL) || isLocalWwwrootUrl(raw)
}
function installPermissionPolicy() {
  try {
    const ses = session.defaultSession
    ses.setPermissionRequestHandler((wc, permission, callback, details) => {
      const origin = (details && details.requestingUrl) || (() => { try { return wc && !wc.isDestroyed() ? wc.getURL() : '' } catch { return '' } })()
      const ok = ALLOWED_PERMISSIONS.has(String(permission)) && isPermissionOriginTrusted(origin)
      try { callback(ok) } catch { /* noop */ }
    })
    ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
      const url = details && details.requestingUrl
      const origin = url
        || (requestingOrigin && requestingOrigin !== 'file://' && requestingOrigin !== 'null' ? requestingOrigin : '')
        || (() => { try { return wc && !wc.isDestroyed() ? wc.getURL() : '' } catch { return '' } })()
      return ALLOWED_PERMISSIONS.has(String(permission)) && isPermissionOriginTrusted(origin)
    })
  } catch (err) { log('permission policy init failed: ' + ((err && err.message) || String(err))) }
}

function senderOf(event) {
  try {
    const wc = event.sender
    if (!wc || wc.isDestroyed()) return { kind: 'none' } // 销毁中的发送方一律按不可信处理
    let url = ''
    try { url = wc.getURL() || '' } catch { /* 取不到 URL → 按不可信处理 */ }
    // 身份 + 内容双重判定：控制台/窗口壳只在自己那份本地页面上才算"自己人"。
    // 只看 webContents 身份的话，页面被导航到外部站点后，新文档会继承 preload 桥却仍被当成自己人。
    if (consoleSurfaceHandle && consoleSurfaceHandle.view() && wc === consoleSurfaceHandle.view().webContents) {
      return { kind: isLocalWwwrootUrl(url) ? 'console' : 'none', url }
    }
    if (webWin && !webWin.isDestroyed() && wc === webWin.webContents) {
      return { kind: isLocalWwwrootUrl(url) ? 'shell' : 'none', url }
    }
    if (webTabs.some((t) => t.view && t.view.webContents === wc)) return { kind: 'tab', url }
    return { kind: 'none' }
  } catch { return { kind: 'none' } }
}

/**
 * 页面里的「打开本地文件」只信任本机 DSH 应用页（与桌面壳桥同一判定：同源 + 路径前缀）。
 * 说明页（file://）、外部站点、其它标签页一律拒绝；页面脚本也拿不到 ipcRenderer，无法绕过 preload。
 * @param {Electron.IpcMainEvent|Electron.IpcMainInvokeEvent} event
 * @returns {boolean}
 */
function isDshPageSender(event) {
  try {
    const wc = event && event.sender
    if (!wc || wc.isDestroyed()) return false
    const known = (webWin && !webWin.isDestroyed() && wc === webWin.webContents)
      || webTabs.some((tab) => tab && tab.view && tab.view.webContents === wc)
    return known && trust.isDshAppUrl(wc.getURL(), WEB_URL)
  } catch {
    return false
  }
}

// 说明页（loading.html）挂在标签视图里：重启/启动时它才是可见页面，主题采样也要能送达顶栏。
// 只认本机这份 wwwroot/loading.html（可带查询参数），其它 file:// 一律不算。
function isDshlLoadingPageSender(event) {
  try {
    const wc = event && event.sender
    if (!wc || wc.isDestroyed()) return false
    const known = webTabs.some((tab) => tab && tab.view && tab.view.webContents === wc)
    if (!known) return false
    const url = String(wc.getURL() || '')
    return url === LOADING_PAGE_URL || url.startsWith(LOADING_PAGE_URL + '?')
  } catch {
    return false
  }
}

// 控制台页面（index.html）自己的主题采样：只认控制台那个 webContents 且必须还在本机 wwwroot 页上。
function isConsolePageSender(event) {
  try {
    const wc = event && event.sender
    if (!wc || wc.isDestroyed()) return false
    const view = consoleSurfaceHandle && consoleSurfaceHandle.view()
    if (!view || view.webContents !== wc) return false
    return isLocalWwwrootUrl(wc.getURL() || '')
  } catch {
    return false
  }
}

// 官方主题 token 的只读投影（DSH 页面 → 窗口壳标题栏）。只认白名单里的短 CSS 值，
// 防止壳的 :root 被任意文本污染；读不到这些 token 时标题栏退回 browser.css 的静态色。
const DSH_THEME_TOKEN_NAMES = [
  '--dsw-specific-sidebar-fill',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-border-l1',
  '--dsw-alias-interactive-bg-hover',
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-state-error-primary',
  '--dsw-alias-bg-base',
  '--dsw-alias-border-l3',
  '--dsw-alias-bg-mask-1',
  '--dsw-mask-blur',
  '--dsw-radius-sm',
  '--dsw-radius-md',
]
let lastDshThemeTokensJson = ''
let lastDshThemeRaw = null
let lastConsoleThemeTokensJson = ''
let lastConsoleThemeRaw = null
// 最近一次展开状态的 DSH 侧栏宽度（DSH 页面 CSS px）：控制台左栏用它换算成同宽，折叠态/加载页不覆盖。
let lastDshSidebarWidthCss = 280

// DSHL 控制台（index.html）、说明页与标题栏静态兜底共用的明暗：永远跟随最近一次 DSH 页面采到的
// 深/浅色（跨重启由 Config.lastDshTheme 记住）；DSH 还没采样过时按浅色兜底，不回落系统配色。
function dshResolvedTheme() {
  if (Config.lastDshTheme === 'light' || Config.lastDshTheme === 'dark') return Config.lastDshTheme
  // 还不知道 DSH 主题（首次启动/升级后的第一次）：用浅色静态兜底，绝不能回落到 prefers-color-scheme ——
  // 那正是「Windows 深色 + DSH 浅色」时启动控制台默认变深色的来源。
  return 'light'
}

// 控制台左侧导航宽度与 DSH 界面侧栏在屏幕上同宽：DSH 侧栏宽是页面 CSS px，乘 webZoom 得到壳上 DIP，
// 再除以控制台自己的 CSS zoom 得到控制台页面里的 CSS px（两边缩放相同则直接相等；DSH 拖动过侧栏也跟随）。
function consoleNavWidthPx() {
  const webPct = Number.isFinite(Config.webZoom) && Config.webZoom > 0 ? Config.webZoom : 100
  const conPct = Number.isFinite(Config.consoleZoom) && Config.consoleZoom > 0 ? Config.consoleZoom : 100
  const base = Number.isFinite(lastDshSidebarWidthCss) && lastDshSidebarWidthCss > 0 ? lastDshSidebarWidthCss : 280
  return Math.round((base * webPct / conPct) * 100) / 100
}
function sanitizeDshThemeTokens(payload) {
  let raw = payload
  if (typeof payload === 'string') {
    if (payload.length > 4096) return null
    try { raw = JSON.parse(payload) } catch { return null }
  }
  if (!raw || typeof raw !== 'object') return null
  const source = (raw.tokens && typeof raw.tokens === 'object') ? raw.tokens : raw
  const tokens = {}
  for (const name of DSH_THEME_TOKEN_NAMES) {
    const value = source[name]
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (!text || text.length > 160 || /[;{}<>]/u.test(text)) continue
    tokens[name] = text
  }
  // 顶栏要在侧栏边界处切色：sidebarWidth 是官方 AppFrame 里 centerCol 的左边界（展开 280 / 收起 56）。
  // 保留两位小数（不整取整——整取整会带来 ≤0.5px 的偏差）；sidebarBorderWidth 是官方 sidebarCol 的 border-right 宽度，
  // 我们的线要从边界线左侧开始画（宽度同官方）才能同一条线，否则右偏 1~2px。
  const rawWidth = Number(raw.sidebarWidth)
  const width = Math.round(rawWidth * 100) / 100
  const sidebarWidth = Number.isFinite(width) && width > 0 ? Math.min(4000, width) : 0
  const rawBorder = Number(raw.sidebarBorderWidth)
  const border = Math.round(rawBorder * 100) / 100
  const sidebarBorderWidth = Number.isFinite(border) && border > 0 ? Math.min(20, border) : 0
  const sidebarCollapsed = raw.sidebarCollapsed === true
  const modalOpen = raw.modalOpen === true
  const layoutReady = raw.layoutReady !== false
  const pb = typeof raw.pageBackground === 'string' ? raw.pageBackground.trim() : ''
  const pageBackground = pb && pb.length <= 160 && !/[;{}<>]/u.test(pb) ? pb : ''
  // DSH 解析出的明暗（body[data-ds-dark-theme]）；DSHL 控制台页面跟随它，不再有独立的主题设置。
  const dark = raw.dark === true
  // 只有带 DSH 主题标记（html[data-ds-theme-source]）的页面才能决定「最近一次 DSH 明暗」：
  // DSH 页面会写这个标记；说明页只有主进程传了 ?theme 并声明后才算，没有参数的不算。
  const themeKnown = raw.themeKnown === true
  // loading 状态即使没有 token/宽度也要发给壳：它要撤掉旧的侧栏切分、铺页面底色。
  if (!Object.keys(tokens).length && !sidebarWidth && layoutReady) return null
  return { tokens, sidebarWidth, sidebarBorderWidth, sidebarCollapsed, modalOpen, layoutReady, pageBackground, dark, themeKnown }
}

/** 把官方页面里量到的 CSS px 宽度换算成窗口壳的 CSS px：DSH 页面有 webZoom（zoomFactor）放大。 */
function dshThemeTokensForShell(cleaned, theme) {
  const zoom = Number.isFinite(Config.webZoom) && Config.webZoom > 0 ? Config.webZoom : 100
  const scale = (value) => Math.round((Number(value) || 0) * zoom / 100 * 100) / 100
  return JSON.stringify({
    tokens: cleaned.tokens,
    sidebarWidth: scale(cleaned.sidebarWidth),
    sidebarBorderWidth: scale(cleaned.sidebarBorderWidth),
    sidebarCollapsed: cleaned.sidebarCollapsed === true,
    modalOpen: cleaned.modalOpen === true,
    layoutReady: cleaned.layoutReady !== false,
    pageBackground: cleaned.pageBackground || '',
    webZoom: zoom,
    // 解析后的明暗随 token 同包送达：说明页没有 token 时壳仍能选对静态兜底色。
    theme: theme === 'light' || theme === 'dark' ? theme : '',
  })
}
// 控制台页面用 CSS zoom（不是 zoomFactor）：getBoundingClientRect 量到的宽度/边框已含缩放，
// 主进程不能再乘 Config.webZoom，只原样转发（webZoom 填 100，壳里按 webZoom 缩放的变量对控制台不生效）。
function consoleThemeTokensForShell(cleaned, theme) {
  return JSON.stringify({
    tokens: cleaned.tokens,
    sidebarWidth: cleaned.sidebarWidth,
    sidebarBorderWidth: cleaned.sidebarBorderWidth,
    sidebarCollapsed: false,
    modalOpen: false,
    layoutReady: true,
    pageBackground: cleaned.pageBackground || '',
    webZoom: 100,
    theme: theme === 'light' || theme === 'dark' ? theme : '',
  })
}
function sendThemeTokensToShell(json) {
  if (!json) return
  if (webWin && !webWin.isDestroyed()) {
    try { webWin.webContents.send('dshl:theme-tokens', json) } catch { /* noop */ }
  }
}
function emptyShellThemeTokens(zoom) {
  return JSON.stringify({ tokens: {}, sidebarWidth: 0, sidebarBorderWidth: 0, sidebarCollapsed: false, modalOpen: false, layoutReady: false, pageBackground: '', webZoom: zoom || 100, theme: dshResolvedTheme() })
}
function pushDshThemeTokensToShell() {
  if (!lastDshThemeRaw) {
    if (!consoleIsOpen()) sendThemeTokensToShell(emptyShellThemeTokens(Config.webZoom))
    return
  }
  lastDshThemeTokensJson = dshThemeTokensForShell(lastDshThemeRaw, dshResolvedTheme())
  if (consoleIsOpen()) return
  sendThemeTokensToShell(lastDshThemeTokensJson)
}
function pushConsoleThemeToShell() {
  if (lastConsoleThemeRaw) lastConsoleThemeTokensJson = consoleThemeTokensForShell(lastConsoleThemeRaw, dshResolvedTheme())
  if (!consoleIsOpen()) return
  sendThemeTokensToShell(lastConsoleThemeRaw ? lastConsoleThemeTokensJson : emptyShellThemeTokens(100))
}

function registerIpc() {
    // 更新窗口专用通道：与 dsh:cmd 完全分开，避免把「内部工具窗口」塞进信任表
  // （trust.decideCommand 对无法归类的发送方一律 deny，这是有测试守护的安全不变量）。
  // 放行条件三重且 fail-closed：窗口得是我们自己创建的、发送方必须是那个 webContents、命令名必须在白名单里。
  ipcMain.handle('update:cmd', async (event, name, value) => {
    try {
      const win = updateWindowHandle && updateWindowHandle.window()
      const wc = win && !win.isDestroyed() ? win.webContents : null
      let senderUrl = ''
      try { senderUrl = wc ? (wc.getURL() || '') : '' } catch { /* noop */ }
      if (!wc || wc.isDestroyed() || event.sender !== wc || !isLocalWwwrootUrl(senderUrl)) {
        log('update bridge: rejected command from untrusted sender (' + String(name) + ')')
        return JSON.stringify({ ok: false, error: '不可信的调用方' })
      }
      switch (name) {
        case 'changelogGet': {
          try {
            const r = await changelog.getReleases(!!(value && value.force))
            log('[changelog] 取到 ' + r.releases.length + ' 个版本（cached=' + r.cached + (r.error ? ', error=' + r.error : '') + '）')
            return JSON.stringify({ ok: true, releases: r.releases, cached: r.cached, at: r.at, error: r.error || '' })
          } catch (err) {
            return JSON.stringify({ ok: false, error: (err && err.message) || String(err) })
          }
        }
        // 更新窗口是内部工具窗口，不能进 dsh:cmd 的信任域；这里只放行它确实需要的动作。
        case 'getState': return stateJson()
        case 'updaterGetState': return updater.getState()
        case 'updaterCheck': void updater.check(); return updater.getState()
        case 'updaterInstall': void updater.installNow(); return updater.getState()
        case 'dshCheckNow': {
          // 检查是异步的：这里立刻回执，结果由后端状态推送。必须接住 rejection ——
          // 否则未处理的 Promise 拒绝只在主进程日志里留一行，界面永远等不到任何反馈。
          void dshUpdater.checkOnce('manual', true).catch((err) => {
            log('dsh-update: 手动检查异常：' + (err && err.message ? err.message : String(err)))
          })
          return '{}'
        }
        case 'dshUpdateNow': void dshUpdater.updateNow(); return '{}'
        // 只读预检：渲染层据此把「立即更新」一次点击合并成"必要时先升 Node"的串行流程。
        case 'dshUpdatePreflight': return JSON.stringify(await dshUpdater.preflightNodeForTarget())
        // 更新窗口也能发起同一条串行动作（Node 升级成功后自动继续 DSH 更新）。
        case 'dshUpdateWithNode': return JSON.stringify(await startNodeUpgradeThenDshUpdate())
        // 更新窗口里被 Node 版本拦下时的出路：关掉本窗口，把控制台切到「运行环境」页。
        // 只放行这一个固定页面，不接受参数 —— 更新窗口依旧无法驱动控制台的任意页面/动作。
        case 'openEnvPage': {
          if (updateWindowHandle) updateWindowHandle.close()
          showConsolePage('env')
          return '{}'
        }
        // 自动更新失败时的手动出路：打开固定发布页。不接受任何 URL 参数 ——
        // 更新窗口/控制台只能"打开这一页"，没法借命令跳转到任意地址。
        case 'openLauncherDownload': try { shell.openExternal(LAUNCHER_RELEASES_URL) } catch { /* noop */ } return '{}'
        default: return JSON.stringify({ ok: false, error: '未知命令：' + String(name) })
      }
    } catch (err) {
      return JSON.stringify({ ok: false, error: (err && err.message) || String(err) })
    }
  })
  // 页面内查找专用通道：只接受 DSHL 自己创建的 tab 视图，并且只操作发送方自己的 webContents。
  // 即使 DSH 页面主动调用 bridge，也只能搜索它自己，拿不到 browser:* 的控制权限。
  ipcMain.handle('dsh:find', async (event, message) => {
    try {
      const tab = webFindTabByContents(event.sender)
      if (!tab || !event.sender || event.sender.isDestroyed()) return '{}'
      webHandleFindCommand(tab, message && message.action, message && message.payload)
    } catch { /* 查找失败不能影响页面主流程 */ }
    return '{}'
  })

  // 文件链接的 Ctrl/Cmd+点击（preload 捕获真实用户手势后发出）：用系统默认程序打开 / 定位本地文件。
  // 能力不暴露到页面主世界（页面脚本拿不到 ipcRenderer）；这里仍复核发送方是本机 DSH 页，
  // 并与 file-open.js 一起把路径收成"存在的本地绝对路径"——失败只回执原因并记日志。
  ipcMain.on('dshl:file-open:origin', (event) => {
    try {
      // 只回答我们自己创建的视图（preload 在文档加载早期同步问这一句，此时 URL 还不保证已提交，
      // 所以这里按 webContents 身份判定；即便被外部页面读到，也只有它自己的 host/port）。
      const wc = event && event.sender
      const known = !!wc && !wc.isDestroyed() && (
        webTabs.some((tab) => tab && tab.view && tab.view.webContents === wc)
        || (webWin && !webWin.isDestroyed() && wc === webWin.webContents)
        || (consoleSurfaceHandle && consoleSurfaceHandle.view() && wc === consoleSurfaceHandle.view().webContents))
      event.returnValue = known ? { host: HOST, port: String(PORT) } : null
    } catch {
      event.returnValue = null
    }
  })
  // 相对路径链接的解析（同步）：preload 必须在点击的当拍就决定「拦下还是放行 DSH 的预览」，
  // 所以走 sendSync。只做只读判断（会话 → 工作区根目录 → 拼绝对路径 → 文件存在），**不执行打开**；
  // 真正的打开仍走下面的 dsh:file-open 并重新校验发送方/路径/存在性。
  ipcMain.on('dshl:file-open:resolve', (event, payload) => {
    try {
      if (!isDshPageSender(event)) {
        event.returnValue = { ok: false }
        return
      }
      const value = payload && typeof payload === 'object' ? payload : {}
      const sessionId = typeof value.sessionId === 'string' ? value.sessionId : ''
      const relativePath = typeof value.path === 'string' ? value.path.trim() : ''
      const cwd = workspaceMap.pathForSession(sessionId)
      const filePath = workspaceMapModule.filePathInWorkspace(cwd, relativePath)
      if (filePath === '' || !fs.existsSync(filePath)) {
        event.returnValue = { ok: false }
        return
      }
      log('file-open: 解析相对路径 ' + relativePath + ' → ' + filePath)
      event.returnValue = { ok: true, path: filePath }
    } catch {
      event.returnValue = { ok: false }
    }
  })
  ipcMain.handle('dsh:file-open', async (event, payload) => {
    try {
      if (!isDshPageSender(event)) {
        log('file-open: rejected from untrusted sender')
        return JSON.stringify({ ok: false, error: '不可信的调用方' })
      }
      const request = fileOpen.classifyOpenRequest(payload)
      if (!request.ok) {
        log('file-open: rejected (' + request.error + ')')
        return JSON.stringify({ ok: false, error: request.error })
      }
      if (!fs.existsSync(request.path)) {
        log('file-open: missing ' + request.path)
        return JSON.stringify({ ok: false, error: '文件不存在', path: request.path })
      }
      if (request.mode === 'reveal') {
        shell.showItemInFolder(request.path)
        log('file-open: 定位 ' + request.path)
        return JSON.stringify({ ok: true, mode: 'reveal', path: request.path })
      }
      const failure = await shell.openPath(request.path)
      if (failure) {
        log('file-open: 打开失败 ' + request.path + '：' + failure)
        return JSON.stringify({ ok: false, error: failure, path: request.path })
      }
      log('file-open: 用默认程序打开 ' + request.path)
      return JSON.stringify({ ok: true, mode: 'open', path: request.path })
    } catch (err) {
      const message = (err && err.message) || String(err)
      log('file-open: 异常：' + message)
      return JSON.stringify({ ok: false, error: message })
    }
  })

  // 官方主题 token 的只读转发：DSH 页面 / 说明页 preload 采样 → 主进程 → 窗口壳的标题栏。
  ipcMain.on('dshl:theme-tokens', (event, payload) => {
    try {
      if (!isDshPageSender(event) && !isDshlLoadingPageSender(event)) return
      const cleaned = sanitizeDshThemeTokens(payload)
      if (!cleaned) return
      const prevTheme = dshResolvedTheme()
      const prevNavWidth = consoleNavWidthPx()
      // 页面刚 reload、主题 CSS 还没挂上时采样到的 tokens 为空：只有明暗相同时才沿用上一份有效调色板，
      // 防止浅色/深色切换瞬间把旧调色板硬套到新主题上导致白底白字或黑底黑字。
      if (!Object.keys(cleaned.tokens).length && lastDshThemeRaw && Object.keys(lastDshThemeRaw.tokens).length
          && (!cleaned.themeKnown || lastDshThemeRaw.dark === cleaned.dark)) {
        cleaned.tokens = lastDshThemeRaw.tokens
      }
      lastDshThemeRaw = cleaned
      if (cleaned.themeKnown) {
        const scheme = cleaned.dark ? 'dark' : 'light'
        if (Config.lastDshTheme !== scheme) {
          Config.lastDshTheme = scheme
          saveConfig()
        }
      }
      // 只记展开态、已就绪页面的侧栏宽度（折叠态 56 / 加载页 0 不算），控制台左栏跟随它
      if (cleaned.layoutReady && !cleaned.sidebarCollapsed && cleaned.sidebarWidth > 0) {
        lastDshSidebarWidthCss = cleaned.sidebarWidth
      }
      pushDshThemeTokensToShell()
      if (dshResolvedTheme() !== prevTheme) {
        webPushState()
        pushUpdateState() // 更新窗口开着时也切到新的明暗
      }
      // 控制台页面跟随 DSH 明暗/侧栏宽度：只有控制台可见时才推完整 state（拖动 DSH 侧栏每帧都会变化，
      // 隐藏时别触发全量 stateJson/插件清单重建；下次打开控制台 showConsole 会广播最新状态）。
      if (consoleIsOpen() && (dshResolvedTheme() !== prevTheme || consoleNavWidthPx() !== prevNavWidth)) broadcastState()
    } catch { /* noop */ }
  })
  // 控制台页面（index.html）的主题采样 → 只在控制台可见时覆盖标题栏。
  ipcMain.on('dshl:console-theme', (event, payload) => {
    try {
      if (!isConsolePageSender(event)) return
      const cleaned = sanitizeDshThemeTokens(payload)
      if (!cleaned) return
      lastConsoleThemeRaw = cleaned
      pushConsoleThemeToShell()
    } catch { /* noop */ }
  })

ipcMain.handle('dsh:cmd', async (event, name, value) => {
    try {
      const verdict = trust.decideCommand(senderOf(event), LOADING_PAGE_URL, name)
      if (process.env.DSHL_DEBUG_STOP === '1' && name !== 'getState') log(`ipc: ${name} (trusted=${verdict === 'allow'})`)
      if (verdict !== 'allow') {
        log('bridge: rejected command from untrusted sender (' + String(name) + ')')
        return '{}'
      }
      switch (name) {
        case 'getState': return stateJson()
        case 'browserInit': return JSON.stringify({ url: WEB_URL })
        case 'browser:consoleToggle':
          if (consoleIsOpen() && typeof nodeGateState === 'function' && nodeGateState().needed) {
            return JSON.stringify({ open: true })
          }
          toggleConsole(value && value.page); return JSON.stringify({ open: consoleIsOpen() })
      case 'browser:updateOpen': showUpdateWindow(); return JSON.stringify({ open: updateWindowIsOpen() })

        case 'browser:tabNew': if (Config.tabsEnabled) webCreateTab(); return '{}'
        case 'browser:tabActivate': webActivateTab(value && value.id); return '{}'
        case 'browser:tabClose': webCloseTab(value && value.id); return '{}'
        case 'browser:splitToggle': webToggleSplit(); return '{}'
        case 'browser:splitRatio': webSetRatio(value); return '{}'
        case 'browser:closePane': webCloseFocused(); return '{}'
        case 'browser:swapPanes': webSwap(); return '{}'
        case 'browser:paneToTab': webPaneToTab(value && value.id); return '{}'
        case 'browser:fixPane': await webReloadPane(value && value.id); return '{}'
        case 'browser:restartDsh': {
          // 插件操作正在改写 profile 时不允许重启：启动路径会补写 profile，两路并发正是起不来的来源。
          if (profileOpBusy()) return JSON.stringify(profileBusyError())
          // 独立窗口标题栏的「重启 DSH」：与控制台同一入口（停 → 起 → 刷新窗口）
          const r = await restartDshForConsole()
          // 环境未就绪 / 端口被占用：说明页给不出下一步动作，直接打开控制台对应页面
          if (!r.ok && !SELF_TEST) {
            if (r.reason === 'env-not-ready') showConsolePage(firstRun ? 'wizard' : 'env')
            else if (r.reason === 'blocked') showConsolePage('main')
          }
          return JSON.stringify(r)
        }
        case 'browser:authRestart': await restartForAuth(); return '{}'
        case 'browser:blockSwitch': await switchToSuggestedPort((value && value.port) || server.suggestedPort); return '{}'
        // 恢复界面唯一写入口：说明页只发 action id，目标/槽位/是否可做全部由主进程现算（见 runBootRepair）。
        case 'browser:repairBoot': {
          const r = await runBootRepair(String((value && value.action) || ''))
          // 取消不动状态，也就不该刷掉用户正看着的那一屏
          if (!r.cancelled) void refreshWebUiPhase()
          return JSON.stringify(r)
        }
        // 恢复界面唯一的**导航**入口（palette: 「管理插件」）：只认白名单里的页面 key，
        // 不接受 URL / 路径 / 任意页码，主进程自己映射成控制台页面。不改任何状态。
        case 'browser:openConsole': {
          const page = String((value && value.page) || '')
          if (!recoveryPlan.CONSOLE_PAGES.includes(page)) return JSON.stringify({ ok: false, error: '未知的控制台页面' })
          if (!SELF_TEST) showConsolePage(page)
          return JSON.stringify({ ok: true, page })
        }
        case 'browser:pluginRecovery': if (!SELF_TEST) showConsolePage('recovery'); return '{}'
        case 'browser:winMin': if (webWin && !webWin.isDestroyed()) { try { webWin.minimize() } catch { /* noop */ } } return '{}'
        case 'browser:winMax': {
          if (webWin && !webWin.isDestroyed()) {
            try { if (webWin.isMaximized()) webWin.unmaximize(); else webWin.maximize() } catch { /* noop */ }
          }
          return '{}'
        }
        case 'browser:winClose': if (webWin && !webWin.isDestroyed()) { try { webWin.close() } catch { /* noop */ } } return '{}'
        case 'start':
          if (profileOpBusy()) return JSON.stringify(profileBusyError())
          return JSON.stringify(await startForConsole())
        case 'restartDsh':
          if (profileOpBusy()) return JSON.stringify(profileBusyError())
          return JSON.stringify(await restartDshForConsole())
        case 'stop': {
          // 停止中重复点击：直接返回，不再重复 taskkill / 重复弹"服务已停止"通知
          if (serviceStopping()) {
            if (process.env.DSHL_DEBUG_STOP === '1') log('stop ignored (already stopping)')
            return JSON.stringify({ ok: false, stopping: true })
          }
          if (process.env.DSHL_DEBUG_STOP === '1') log(`stop begin (owned=${server.owned()} adopted=${server.adoptedPid} running=${server.running()})`)
          // 不在这里置位：由 stopServer → beginServiceStop 统一置位（含看门狗）。
          // 先广播一次"停止中"由 stopServer 内部置位后负责，避免两处状态不同步。
          const ok = await stopServer()
          if (ok === true) notify('DeepSeek Harness', '服务已停止')
          broadcastState()
          if (process.env.DSHL_DEBUG_STOP === '1') log('stop handler done')
          return JSON.stringify({ ok: ok === true, stopping: ok === false })
        }
        case 'openWeb': openDshOrConsole(); return '{}' // 环境未就绪/端口被占用时自动打开控制台
        case 'consoleClose':
          if (typeof nodeGateState === 'function' && nodeGateState().needed) return '{}'
          hideConsole(); return '{}'
        case 'openUrlExternal': try { shell.openExternal(uiUrl()) } catch { /* noop */ } return '{}'
        case 'openLauncherRelease': {
          try { shell.openExternal(changelog.launcherReleaseUrl(app.getVersion())) } catch { /* noop */ }
          return '{}'
        }
        case 'openDshRelease': {
          const version = (envReport && envReport.dsh && envReport.dsh.version) || dshUpdater.getState().current || ''
          try { shell.openExternal(changelog.dshReleaseUrl(version)) } catch { /* noop */ }
          return '{}'
        }
        case 'openLogs': try { shell.openPath(LOG_DIR) } catch { /* noop */ } return '{}'
        // 日志与反馈页的来源切换：launcher=启动器自己的日志；server-* = DSH 子进程的 stdout/stderr
        case 'logRead': return JSON.stringify(readLogSource(value && value.source, value && value.lines))
        // 回退配置的两阶段（控制台）：先签发凭据 + 把权威事实交给页面渲染确认文案，
        // 确认后凭 healthRestore 核销执行。凭据是**一次性**的，且绑定到槽的 snapshotId —— 
        // 槽在这中间被重新捕获过就判 stale，宁可让用户重来一次。
        case 'previewHealthRestore': return JSON.stringify(previewConsoleRestore(String((value && value.slotId) || '')))
        case 'healthRestore': return JSON.stringify(await executeRepair(String((value && value.previewId) || '')))
        case 'openHealthSnapshot': {
          const slotId = String((value && value.slotId) || '')
          if (!/^slot-[123]$/.test(slotId)) return JSON.stringify({ ok: false, error: '未知的检查点' })
          try {
            const err = await shell.openPath(path.join(HEALTH_SNAPSHOT_DIR, slotId))
            return JSON.stringify({ ok: !err, error: err || '' })
          } catch (e) { return JSON.stringify({ ok: false, error: e && e.message ? e.message : String(e) }) }
        }
        case 'setUsageStats': {
          Config.usageStats = !!value
          saveConfig()
          broadcastState()
          return JSON.stringify({ ok: true, usageStats: { enabled: Config.usageStats } })
        }
        case 'setNotifyCategory': {
          const key = value && value.key
          if (notifyPolicy.CATEGORIES.includes(key)) {
            Config.notifyCategories = Object.assign({}, notifyPolicy.normalizeNotifyCategories(Config.notifyCategories), { [key]: !!value.value })
            saveConfig()
          }
          broadcastState()
          return JSON.stringify({ ok: true, notifyCategories: Config.notifyCategories })
        }
        case 'openGithub': try { shell.openExternal('https://github.com/IMHaoyan/deepseek-harness-launcher') } catch { /* noop */ } return '{}'

        case 'openChangelog': try { shell.openExternal(LAUNCHER_RELEASES_URL) } catch { /* noop */ } return '{}'
        // 更新检查/下载失败时的「手动下载」：与控制台同一出口
        case 'openLauncherDownload': try { shell.openExternal(LAUNCHER_RELEASES_URL) } catch { /* noop */ } return '{}'
        case 'openPluginRepo': {
          // 只收插件 id、不收 URL：跳转地址在主进程按注册表拼，渲染层无法借这条命令打开任意站点。
          const url = pluginRepo.releasesUrl(pluginRepoOf(value && value.id))
          if (!url) return JSON.stringify({ ok: false, error: '该插件没有声明 GitHub 仓库' })
          try { shell.openExternal(url) } catch { /* noop */ }
          return JSON.stringify({ ok: true, url })
        }
        case 'toggleAutostart': setAutostart(!autostartEnabled()); broadcastState(); return '{}'
        case 'testNotify': notify('DeepSeek Harness', '测试通知：链路正常，点击本通知打开 DeepSeek Harness', WEB_URL); return '{}'
        case 'setUiZoom': {
          const z = Number(value)
          // 界面缩放：50-200，同一比例同时作用于控制台与所有 DSH 页面视图；用户设置持久化
          if (Number.isInteger(z) && z >= 50 && z <= 200) applyUiZoom(z)
          broadcastState()
          return '{}'
        }
        case 'resetUiZoom': {
          applyUiZoom(defaultWebZoomPct())
          broadcastState()
          return '{}'
        }
        case 'setTitlebarColor': {
          // 标题栏颜色：只有 DSHL 自身标题栏的手动覆盖（跟随 DSH / 亮色 / 暗色）；不动 DSH 页面主题，
          // 也不再写 nativeTheme.themeSource（nativeTheme 始终跟随系统，DSH 的「跟随系统」才看得到真实系统深浅色）。
          if (value === 'dsh' || value === 'light' || value === 'dark') {
            Config.titlebarColor = value
            saveConfig()
          }
          broadcastState()
          return '{}'
        }
        case 'setNotify': Config.notify = !!value; saveConfig(); broadcastState(); return '{}'
        case 'setDesktopShell': {
          // 桌面快捷键模式开关。保存后需重启启动器才生效（preload 在页面脚本执行前决定 runtime）；
          // 关闭时立即撤掉就绪标记，Host 登录插件马上退回 no-op（不必等重启）。
          const enabled = value === true || value === 'true'
          if (Config.desktopShell !== enabled) {
            Config.desktopShell = enabled
            Config.desktopShellAutoEnabledFor = enabled ? app.getVersion() : ''
            desktopShellTogglePending = true
            saveConfig()
            if (enabled) {
              // 提前把桥连上（下次启动更快），但**不改当前页面的 runtime**：
              // preload 同步配置只在页面加载时读一次，所以开关语义是"重启启动器后生效"。
              void ensureDesktopShellPrepared().then((result) => {
                if (!result.ok) log('desktop-shell: 已打开开关，但桥暂时不可用：' + (result.error || '未知原因'))
              })
            }
            // 关闭也不立即改当前页面：本会话保持现有桌面运行时（登录辅助标记仍是真相），
            // 下次启动时 startServerInner 会按开关落闸并撤标记。界面用 restartPending 如实提示。
            broadcastState()
          }
          return JSON.stringify({ ok: true, enabled: Config.desktopShell === true, restartRequired: true })
        }
        case 'resetDefaults': {
          // 恢复默认设置：所有选项回到默认值，窗口恢复默认尺寸与位置
          const zoomDefault = defaultWebZoomPct()
          Config.consoleZoom = zoomDefault
          Config.webZoom = zoomDefault
          pushDshThemeTokensToShell()
          webLayout()
          Config.titlebarColor = 'dsh'
          Config.notify = true
          Config.autoRestart = true
          const portBefore = PORT
          Config.port = 0
          Config.feedbackWebhook = ''
          Config.webWindowWidth = 0
          Config.webWindowHeight = 0
          Config.webWindowMaximized = false
          Config.webWindowX = null
          Config.webWindowY = null
          Config.harnessRoot = ''
          Config.nodePath = ''
          Config.dshVersion = 'latest' // 重置默认：安装/升级都装 latest
          Config.pnpmVersion = '11.8.0'
          Config.dshChannel = 'latest' // 更新渠道也回默认
          Config.launcherChannel = 'latest' // 启动器更新渠道同理（默认只收正式版）
          Config.launcherUpdateSource = 'auto' // 更新源也回默认（GitHub 优先、失败回退国内加速）
          Config.launcherUpdateMirror = ''
          Config.launcherUpdateSourceOk = ''
          updater.onChannelChanged() // 渠道+源都回默认：作废已下载的旧渠道/旧源安装包
          updater.onSourceChanged()
          Config.nodeMajor = envDetect.DEFAULT_NODE_MAJOR
          Config.nodeMajorMigratedTo = String(envDetect.DEFAULT_NODE_MAJOR)
          Config.dshTargetEngines = null
          Config.nodeMirror = ''
          Config.npmRegistry = ''
          Config.dshUpdateCheckedAt = 0
          Config.dshMigrateRetryAt = 0
          Config.defExcludeTryVersion = ''
          Config.panelHideNotified = false

          Config.crashNoticeSeen = ''
          Config.crashNoticeDismissed = ''
          Config.crashStreak = 0
          Config.lastCrashReportedAt = ''
          Config.notifyCategories = notifyPolicy.defaultCategories()
          Config.usageStats = false // 使用量统计回默认（关闭，与 docs/internals.md 与初始默认值一致）
          Config.desktopShell = true // 桌面快捷键模式也回默认（开启）；下次启动生效
          Config.desktopShellAutoEnabledFor = ''
          Config.notifiedLauncherVersion = ''
          Config.notifiedDshVersion = ''
          applyRuntimePort()
          // 端口复位到默认 3080：若自己拉起的服务跑在自定义端口，重启到默认端口并重载页面
          if (PORT !== portBefore && server.managed()) await restartServerOnNewPort()
          if (!autostartEnabled()) setAutostart(true)
          if (webWin && !webWin.isDestroyed()) {
            try {
              if (webWin.isMaximized()) webWin.unmaximize()
              const [ww2, wh2] = defaultWebSize()
              webWin.setSize(ww2, wh2)
              webWin.center()
            } catch { /* noop */ }
            for (const t of webTabs) {
              const wc = t.view.webContents
              if (wc.isDestroyed()) continue
              try { wc.setZoomFactor(Config.webZoom / 100) } catch { /* noop */ }
            }
            webLayout() // 缩放回默认值后标题栏高度同步
          }
          saveConfig()
          broadcastState()
          return '{}'
        }
        case 'setAutoRestart': Config.autoRestart = !!value; saveConfig(); broadcastState(); return '{}'
        case 'setDshChannel': {
          const ch = value === 'alpha' ? 'alpha' : 'latest'
          if (Config.dshChannel !== ch) {
            Config.dshChannel = ch
            Config.dshUpdateCheckedAt = 0 // 换渠道后立刻重新检查，不必等最小间隔地板
            saveConfig()
            log('dsh-update: channel switched to ' + ch)
            dshUpdater.noteChannelChange() // 作废旧渠道的版本缓存：否则「重试」会照着旧渠道的缓存装
            armDshCheckTimer() // 节奏随渠道变（alpha 1 小时 / latest 6 小时）：立刻按新渠道重新武装
            void dshUpdater.checkOnce('manual', true)
          }
          broadcastState()
          return '{}'
        }
        case 'setLauncherChannel': {
          const ch = value === 'alpha' ? 'alpha' : 'latest'
          if (Config.launcherChannel !== ch) {
            Config.launcherChannel = ch
            try { saveConfig() } catch { /* noop */ }
            updater.onChannelChanged() // 落到 electron-updater，并作废已下载的旧渠道包
            void updater.check() // 换渠道后立刻按新渠道检查一次（打包态才真正联网）
          }
          broadcastState()
          return '{}'
        }
        case 'setLauncherSource': {
          const src = updater.normalizeUpdateSource(value)
          if (Config.launcherUpdateSource !== src) {
            Config.launcherUpdateSource = src
            try { saveConfig() } catch { /* noop */ }
            updater.onSourceChanged() // 重建源链并作废旧源已下载的包（不安装来路已变的产物）
            void updater.check() // 立刻按新源检查一次（打包态才真正联网）
          }
          broadcastState()
          return '{}'
        }
        case 'feedbackBuild': {
          const text = String(value && value.text || '').trim()
          if (!text) return '{}'
          const contact = String(value && value.contact || '').trim().slice(0, 200)
          return JSON.stringify(buildFeedbackPack(text, contact, value && value.includeLogs !== false))
        }
        case 'feedbackSend': {
          const text = String(value && value.text || '').trim()
          if (!text) return JSON.stringify({ ok: false, error: '请先填写问题描述' })
          const contact = String(value && value.contact || '').trim().slice(0, 200)
          // 联系方式必填（作者要能回访）：渲染层先拦一次，这里再守一次 ——
          // 旧界面/直接调 IPC 都绕不过去，也不会再把"没留联系方式"的反馈发进群。
          if (!contact) return JSON.stringify({ ok: false, error: '请填写联系方式（邮箱 / 飞书号 / QQ 等），方便作者回访' })
          const pack = buildFeedbackPack(text, contact, value && value.includeLogs !== false)
          if (!effectiveFeishuWebhook()) {
            return JSON.stringify({ ok: false, needWebhook: true, filePath: pack.filePath })
          }
          // 长度：先折叠重复行（buildFeedbackPack 内），仍超就分片发多条（每条带 [i/N]）。
          // 单条上限可用 config.json 的 feedbackChunkChars 调（界面无入口，作者按飞书实测上限调）。
          const maxChars = clampChunkChars(Config.feedbackChunkChars)
          try {
            const result = await sendChunked({ text: pack.body, maxChars, sendOne: (chunk) => sendToFeishu(chunk) })
            log(`feedback sent to feishu bot（${result.chunks} 条）`)
            return JSON.stringify({ ok: true, filePath: pack.filePath, fullPath: pack.fullPath, chunks: result.chunks })
          } catch (err) {
            log('feedback send failed: ' + err.message)
            return JSON.stringify({
              ok: false,
              error: '发送失败：' + err.message + '（可改用"复制全部"手动提交）',
              filePath: pack.filePath,
              fullPath: pack.fullPath,
              chunks: err && err.total ? err.total : 0,
              sent: err && err.sent ? err.sent : 0,
            })
          }
        }
        case 'clipboardWrite': try { clipboard.writeText(String(value)) } catch { /* noop */ } return '{}'
        case 'setPort': {
          // 服务端口（1024–65535）：保存后立即生效——自己拉起的服务重启到新端口并重载页面；
          // 接管的外部实例不受控制，仅提示"下次由启动器启动时生效"
          const p = Number(value)
          if (!Number.isInteger(p) || p < 1024 || p > 65535) return '{}'
          Config.port = p
          saveConfig()
          const before = PORT
          applyRuntimePort()
          if (PORT !== before) {
            if (server.managed()) {
              const ok = await restartServerOnNewPort()
              notify('DeepSeek Harness', ok ? `服务已切换到端口 ${PORT}` : '新端口启动失败，请打开 DSHL 控制台查看日志', undefined, 'recovery')
            } else if (server.adoptedPid) {
              notify('DeepSeek Harness', `端口已保存为 ${PORT}；当前接管的外部实例不受控制，下次由启动器启动服务时生效`, undefined, 'recovery')
            }
          }
          broadcastState()
          return '{}'
        }
        case 'portSwitchStart': {
          // "端口被占用"场景的一键换端口：保存建议端口并立即尝试启动
          await switchToSuggestedPort(value && value.port)
          return '{}'
        }
        case 'envDetect': {
          // 强制重新探测环境（控制台"运行环境"页刷新按钮）
          const report = await refreshEnv(true)
          return JSON.stringify(envDetect.envSummary(report))
        }
        case 'envInstall': {
          const items = value && Array.isArray(value.items) ? value.items : []
          const opts = value && typeof value === 'object' ? value : {}
          delete opts.items
          // 白名单过滤 IPC 参数，避免透传内部测试钩子字段到 envInstall
          const allowedInstallOpts = new Set(['forceNodeInstall', 'nodeInstallMode', 'nodeUpgrade', 'nodeGate', 'engineRange', 'dshVersion', 'pnpmVersion', 'silent', 'migrate', 'autoUpdate'])
          for (const key of Object.keys(opts)) {
            if (!allowedInstallOpts.has(key)) delete opts[key]
          }
          // 目标 DSH 的 engines 范围必须带给安装侧：Node 的"复用/升级/验收"都按它判。
          // 优先用 targetEngineRange（已安装 DSH 与目标 DSH 要求的并集）：回滚后只看旧 DSH 的
          // engines 会把 26.10 当成合格，升级入口点了也不会真正升级。
          const engineRange = envReport && (envReport.targetEngineRange || envReport.engineRange)
          if (!opts.engineRange && engineRange) opts.engineRange = engineRange
          // 「升级 Node.js」是唯一会动"已就绪环境"的安装动作：旧 node.exe 正被服务占用时，
          // MSI 的 major upgrade 会因删不掉旧文件而失败（这次失败是整包回滚，不会留半截）。
          // 所以先把服务停稳；停止无法确认就一个字节都不改（fail-closed）。
          // 失败/取消后由 initInstaller 的 onFail 把服务拉回来。
          if (opts.nodeUpgrade === true) {
            const snap = envInstall.getJob()
            if (snap && snap.job && snap.job.status === 'running') {
              return JSON.stringify({ ok: false, error: '已有安装任务正在进行，请等它结束后再升级 Node.js' })
            }
            if (server.running()) {
              log('node upgrade: stopping service before MSI major upgrade')
              nodeUpgradeRestartPending = true
              let stopped = false
              try { stopped = (await stopServer()) === true } catch (err) { log('node upgrade: stop service failed: ' + (err && err.message ? err.message : String(err))) }
              if (!stopped) {
                nodeUpgradeRestartPending = false
                return JSON.stringify({ ok: false, error: '服务未能确认停止，已暂停 Node.js 升级（请先停止服务后重试）' })
              }
            }
          }
          try {
            envInstall.startInstall(items, opts)
            return JSON.stringify({ ok: true, state: envInstall.getJob() })
          } catch (err) {
            // 服务已经停了但任务没能启动：立刻恢复，别把用户环境留在"服务已停"的状态
            if (nodeUpgradeRestartPending) {
              nodeUpgradeRestartPending = false
              if (envReady() && !server.running()) void handleStart()
            }
            return JSON.stringify({ ok: false, error: err.message || String(err) })
          }
        }
        case 'envCancel': envInstall.cancelInstall(); return '{}'
        case 'envGetState': {
          // 控制台（重新）打开环境页时的全量快照：任务状态 + 环形日志
          return JSON.stringify(envInstall.getJob())
        }
        case 'openInstallLog': try { envInstall.flushInstallLog(); shell.openPath(envInstall.installLogPath()) } catch { /* noop */ } return '{}'
        case 'diagnosticNow': {
          // 手动生成诊断报告（反馈前可先产出）：保存到日志目录诊断文件夹，保留最近 3 份
          const file = diagnostics.saveReport(buildDiagReport())
          try { if (file) lifecycle.emit('diagnostics.saved', { reason: 'manual', file: path.basename(file) }) } catch { /* noop */ }
          notify('DeepSeek Harness Launcher', file ? `诊断报告已保存：${path.basename(file)}（"打开日志目录"可查看）` : '诊断报告保存失败，请查看日志')
          return JSON.stringify({ ok: !!file, file })
        }
        case 'openDiagnosticsDir': try { shell.openPath(DIAG_DIR) } catch { /* noop */ } return '{}'
        case 'ackCrashNotice': {
          // 用户点击崩溃提示的「知道了/×」：按该次崩溃的启动时间戳（或不可读哨兵）记账，之后不再重复提示
          const prev = runGuardHandle && runGuardHandle.previousRun
          const at = (prev && (prev.startedAt || (prev.unreadable ? 'unreadable' : ''))) || ''
          Config.crashNoticeDismissed = at
          try { saveConfig() } catch { /* noop */ }
          broadcastState()
          return JSON.stringify({ ok: true, at })
        }
        // ---------- 插件市场（dshmarket 安装/卸载） ----------
        case 'marketGetState': return JSON.stringify(market.getState())
        case 'marketInstall': return JSON.stringify(await withProfileOp('安装插件市场', () => installManagedMarket()))
        case 'marketUninstall': return JSON.stringify(await withProfileOp('卸载插件市场', () => uninstallManagedMarket()))
        case 'marketDecline': {
          // 用户在设置里明确卸载 → 不再自动装回来（直到手动重新安装）
          Config.pluginMarketDeclined = !!value
          try { saveConfig() } catch { /* noop */ }
          return JSON.stringify({ ok: true, declined: Config.pluginMarketDeclined })
        }
        // ---------- 通用插件注册表（控制台「插件」页） ----------
        // 凡是会改 profile 的入口一律走 profile 写锁：并发改写同一份依赖树是
        // "装完插件 DSH 就起不来" 的直接来源（详见 PROFILE_BUSY_ERROR 上方的说明）。
        case 'pluginsSetSetupChoice': return JSON.stringify(setPluginSetupChoice(value && value.choice, value && value.selectedIds))
        case 'pluginsCancelSetup': return JSON.stringify(cancelPluginSetup())
        case 'pluginsGetState': return JSON.stringify(buildPluginCatalog(market.getState(), Config.pluginNotes))
        case 'pluginCheckUpdates': return JSON.stringify(await checkManagedPluginUpdates(value && typeof value === 'object' ? value : {}))
        case 'pluginSetNote': return JSON.stringify(setManagedPluginNote(value && value.id, value && value.text))
        case 'pluginsApplyRestart': return JSON.stringify(await withProfileOp('重启生效', () => applyPendingPluginChanges()))
        // 插件冲突急救：安全模式 / 按插件隔离 / 恢复 Profile。三者都走 profile 写锁。
        case 'pluginSafeMode': return JSON.stringify(await withProfileOp('插件安全模式', () => enablePluginSafeMode()))
        case 'pluginSafeModeRestore': return JSON.stringify(await withProfileOp('恢复安全模式前的 Profile', () => restorePluginSafeMode()))
        case 'pluginDisableSuspects': return JSON.stringify(await withProfileOp('禁用冲突插件', () => disableSuspectPlugins(value && value.npms)))
        case 'pluginQuarantineRestore': return JSON.stringify(await withProfileOp('恢复禁用前的 Profile', () => restorePluginQuarantine()))
        case 'pluginsInstallAll': {
          if (pluginInstallAllRunning) return JSON.stringify({ ok: false, error: '插件批量操作正在进行中' })
          if (profileOpBusy()) return JSON.stringify(profileBusyError())
          // 后台跑：立刻回执让按钮进入进度态，安装明细随后由 state 推送刷新。
          // 锁由 installAllManagedPlugins 自己在第一个 await 之前同步占用。
          void installAllManagedPlugins()
          return JSON.stringify({ ok: true, started: true })
        }
        case 'pluginsUpdateAll': {
          if (pluginInstallAllRunning) return JSON.stringify({ ok: false, error: '插件批量操作正在进行中' })
          if (profileOpBusy()) return JSON.stringify(profileBusyError())
          // 同上：后台跑、进度由 state 推送；更新完由流程自己重启一次服务（不是留给用户点）
          void updateAllManagedPlugins()
          return JSON.stringify({ ok: true, started: true })
        }
        case 'pluginAction': {
          const id = String((value && value.id) || '').slice(0, 80)
          const action = String((value && value.action) || '').slice(0, 40)
          // 单卡片动作也支持「先改 profile、最后统一重启」：控制台更新/安装时传 defer，
          // 与「一键更新/一键安装」同一套挂起机制，避免点一次更新就重启一次服务。
          const defer = !!(value && value.defer)
          // 仅在真正拿到 profile 写锁后才登记并清理 pluginActionBusy：被锁拒绝的重复点击不会误清在途卡片的忙态。
          return JSON.stringify(await withProfileOp(`插件 ${action}`, async () => {
            pluginActionBusy.set(id, action)
            broadcastState()
            try {
              return await runManagedPluginAction(id, action, { defer })
            } finally {
              pluginActionBusy.delete(id)
              broadcastState() // 忙态解除 + 结果（lastChange/error）一起推给控制台
            }
          }))
        }
        case 'pluginsRetryEnvFailed': return JSON.stringify(await withProfileOp('重试失败的插件', () => retryPluginEnvFailures()))
        case 'pluginsAckGateNotice': return JSON.stringify(ackPluginGateNotice())
        case 'pluginsGrantEnvFailed': return JSON.stringify(await withProfileOp('授权并重试失败的插件', () => grantAndRetryPluginEnvFailures()))
        case 'pluginsApproveBuilds': return JSON.stringify(await withProfileOp('允许构建脚本并重试', () => approveAndRetryPluginEnvFailures()))
        case 'openDshDir': { // 源码形态"手动更新"：打开源码仓库目录
          const dir = envReport && envReport.dsh && envReport.dsh.dir
          if (dir) {
            try {
              const err = await shell.openPath(dir)
              return JSON.stringify({ ok: !err, error: err || '', dir })
            } catch (e) { return JSON.stringify({ ok: false, error: e.message, dir }) }
          }
          return JSON.stringify({ ok: false, error: '未找到 DSH 安装目录' })
        }
        case 'envCopyDiagnostics': {
          // 一键复制完整诊断信息到剪贴板（版本/环境报告/安装任务/平台），便于反馈排查
          const diag = {
            version: app.getVersion(),
            packaged: app.isPackaged,
            platform: process.platform + '-' + process.arch,
            home: realHome,
            env: envDetect.envSummary(envReport),
            install: envInstall.getJob(),
            running: server.running(),
            pid: server.displayPid(),
          }
          try { clipboard.writeText(redact(JSON.stringify(diag, null, 2))) } catch { /* noop */ }
          notify('DeepSeek Harness', '诊断信息已复制到剪贴板，请粘贴给开发者')
          return '{}'
        }
        case 'updaterGetState': return updater.getState()
        case 'updaterCheck': void updater.check(); return updater.getState()
        case 'updaterInstall': void updater.installNow(); return updater.getState()
        case 'dshUpdateNow': void dshUpdater.updateNow(); return '{}'
        // 只读预检：让「立即更新」在第一次点击时就知道需不需要先升 Node。
        case 'dshUpdatePreflight': return JSON.stringify(await dshUpdater.preflightNodeForTarget())
        // 一次点击的串行流程：Node 升级成功后再自动更新 DSH（见 startNodeUpgradeThenDshUpdate）
        case 'dshUpdateWithNode': return JSON.stringify(await startNodeUpgradeThenDshUpdate())
        case 'dshCheckNow': {
          // 检查是异步的：这里立刻回执，结果由后端状态推送。必须接住 rejection ——
          // 否则未处理的 Promise 拒绝只在主进程日志里留一行，界面永远等不到任何反馈。
          void dshUpdater.checkOnce('manual', true).catch((err) => {
            log('dsh-update: 手动检查异常：' + (err && err.message ? err.message : String(err)))
          })
          return '{}'
        }
        case 'exit': void requestExit(); return '{}'
        default: log('bridge: unknown command ' + name); return '{}'
      }
    } catch (err) {
      const error = redact(err && err.message || String(err))
      log('bridge command failed: ' + error)
      return JSON.stringify({ ok: false, error })
    }
  })
}

// 退出/更新使用同一停止实现：仅自管服务，强杀后仍验证 PID 已退出。
async function stopServerFast() {
  if (serviceStopPromise) {
    try {
      await Promise.race([serviceStopPromise, sleep(10000)])
    } catch { /* 在途普通停服报错不阻断强杀兜底 */ }
  }
  const stopped = await stopServer({ managedOnly: true, force: true })
  if (stopped !== true) throw new Error('服务正在停止中，尚未确认退出，请稍候重试')
  return true
}

// ---------- 退出（普通退出清理失败不阻断；更新安装必须有停服证据） ----------
let exitPromise = null
let exitCleanupComplete = false
let systemSessionEnding = false
function requestExit(reason = 'tray') {
  if (exitPromise) return exitPromise
  reallyExit = true // 首先禁止新启动与自动恢复
  exitPromise = (async () => {
    let stopped = false
    try {
      stopFlash()
      saveWebWindowState()
      // 退出前先认领并结束自己拉起的安装子进程：否则 npm/pnpm 会带着它的子树继续写全局目录，
      // 与下次启动的自动修复并发改写同一棵树。
      try {
        const job = envInstall.getJob()
        if (job && job.job && job.job.status === 'running') {
          log('退出收尾：取消正在运行的安装任务')
          try { envInstall.cancelInstall() } catch (err) { log('退出收尾：取消安装任务失败：' + ((err && err.message) || String(err))) }
        }
      } catch { /* 读不到任务状态不阻断退出 */ }
      // 若正在安装预装插件：一并终止子进程，避免 pnpm 带着子树继续改写 profile
      if (typeof pluginSetupAbort !== 'undefined' && pluginSetupAbort) {
        log('退出收尾：取消正在进行的预装插件安装')
        try { pluginSetupAbort.abort() } catch { /* noop */ }
      }
      if (dshUpdater.getState().status === 'updating') {
        log('退出收尾：DSH 更新尚未完成 —— 更新事务已落盘，下次启动会按事务状态自愈')
        notify('DeepSeek Harness', 'DSH 更新尚未完成，退出后下次启动会自动修复', undefined, 'recovery')
      }
      await stopServerFast() // 包括正在启动/交接的世代；外部接管服务保持不动
      stopped = true
    } catch (err) {
      log('退出收尾未确认成功；本次不安装更新：' + redact(err && err.message || String(err)))
    } finally {
      try { saveConfig() } catch { /* noop */ }
      try { if (runGuardHandle) runGuardHandle.markClean() } catch { /* 证据清理失败不阻断退出 */ }
      try { lifecycle.emit('app.exit', { reason, serviceStopped: stopped }) } catch { /* noop */ }
      if (tray) { try { tray.destroy() } catch { /* noop */ } tray = null }
      exitCleanupComplete = true
    }
    // 库的无条件退出安装已关闭；只在收尾成功的普通退出上显式交接。
    if (stopped && !systemSessionEnding && reason !== 'sigint' && reason !== 'sigterm') {
      try { if (await updater.installOnExit()) return } catch (err) { log('退出安装失败：' + (err && err.message || String(err))) }
    }
    app.quit()
  })()
  return exitPromise
}

// ---------- 自检（对齐 C# selftest：READY / STOPPED / WEBVIEW OK） ----------
// killPid 返回时子进程的 exit 事件往往还没派发完：需要轮询等状态跃迁，不能同步读
async function waitUntil(fn, timeoutMs = 5000, stepMs = 200) {
  const t0 = Date.now()
  for (;;) {
    try { if (fn()) return true } catch { /* 判定失败继续等 */ }
    if (Date.now() - t0 > timeoutMs) return false
    await sleep(stepMs)
  }
}
function selftestPrint(line) {
  try { fs.appendFileSync(SELFTEST_RESULT, line + '\n') } catch { /* noop */ }
  try { console.log(line) } catch { /* noop */ }
}

async function runSelfTest() {
  try {
    log('selftest begin')
    // 环境探测（只读，绝不触发安装；selftest 用独立端口/临时 DSH_HOME，不动真实服务）
    {
      const env = await envDetect.detectEnv(true)
      envReport = env
      selftestPrint(`ENV ${env.ready ? 'OK' : 'NOT-READY'}: node=${env.node.status}${env.node.version ? ' ' + env.node.version : ''} | pnpm=${env.pnpm ? env.pnpm.status + (env.pnpm.version ? ' ' + env.pnpm.version : '') : '?'} | dsh=${env.dsh.kind || 'none'}${env.dsh.version ? ' ' + env.dsh.version : ''}${env.dsh.status === 'unbuilt' ? ' (unbuilt)' : ''} | plugin=${env.plugin.status}`)
      if (env.issues.length) selftestPrint('ENV ISSUES: ' + env.issues.join('；'))
    }
    broadcastState()
    const ready = await startServer()
    broadcastState()
    if (!ready) { selftestPrint('FAILED: server did not become ready'); app.exit(1); return }
    if (!server.owned()) {
      // 端口被外部服务占用（接管模式）：自检绝不停止外部实例
      selftestPrint('FAILED: port already in use by external server, refusing to touch it')
      app.exit(1)
      return
    }
    selftestPrint('READY ' + WEB_URL)
    selftestPrint('SYSTEM SCALE ' + systemZoom() + '% / CONSOLE ZOOM ' + Config.consoleZoom + '%')
    selftestPrint(`ICONS OK: colored=${!IconNormal.isEmpty()} blank=${!IconBlank.isEmpty()}`)
    const [ww2, wh2] = defaultWebSize()
    const prim = screen.getPrimaryDisplay()
    const primScale = prim.scaleFactor || 1
    selftestPrint(`WEB DEFAULT SIZE ${ww2}x${wh2} logical = ${ww2 * primScale}x${wh2 * primScale} physical (0.8 of ${Math.round(prim.size.height * primScale)} physical height, 3:2)`)
    await sleep(2000)
    // 独立窗口：原生视图（WebContentsView）挂载，初始缩放应等于配置的界面缩放
    openWebUi({ hidden: true })
    const wc = await new Promise((resolve) => {
      const t0 = Date.now()
      const iv = setInterval(() => {
        const act = webTabs.find((t) => t.id === webActiveId)
        if (act && !act.view.webContents.isDestroyed() && !act.view.webContents.isLoading()) { clearInterval(iv); resolve(act.view.webContents) }
        else if (Date.now() - t0 > 15000) { clearInterval(iv); resolve(null) }
      }, 200)
    })
    if (!wc) { selftestPrint('FAILED: tab view not created'); app.exit(2); return }
    const wfPct = Math.round(wc.getZoomFactor() * 100)
    if (wfPct !== Config.webZoom) { selftestPrint(`FAILED: webui zoom ${wfPct}% != expected ${Config.webZoom}%`); app.exit(2); return }
    selftestPrint(`WEBUI OK: initial zoom ${wfPct}% (matches configured ${Config.webZoom}%)`)
    // 缩放提示浮层：注入到 webview 后应显示当前百分比
    showWebZoomOverlay(wc)
    await sleep(400)
    const overlayTxt = await wc.executeJavaScript(
      "(function(){var el=document.getElementById('__dshZoomOverlay');return el?el.textContent:''})()",
    ).catch(() => '')
    if (!String(overlayTxt).includes('%')) { selftestPrint('FAILED: zoom overlay not shown'); app.exit(2); return }
    selftestPrint('WEBUI OK: zoom overlay ' + overlayTxt)
    // 诊断：临时显示独立窗口并记录坐标/可见性（排查"窗口不弹出"问题）
    webWin.show()
    await sleep(400)
    selftestPrint(`WEBWIN DIAG: visible=${webWin.isVisible()} minimized=${webWin.isMinimized()} bounds=${JSON.stringify(webWin.getBounds())} workArea=${JSON.stringify(screen.getPrimaryDisplay().workArea)}`)
    webWin.hide()
    await stopServer()
    broadcastState()
    selftestPrint('STOPPED')
    if (!webWin || webWin.isDestroyed()) { selftestPrint('FAILED: window not created'); app.exit(2); return }
    showConsolePage('main')
    const consoleWc = await new Promise((resolve) => {
      const t0 = Date.now()
      const iv = setInterval(() => {
        const cv = consoleSurfaceHandle && consoleSurfaceHandle.view()
        if (cv && !cv.webContents.isDestroyed() && !cv.webContents.isLoading()) { clearInterval(iv); resolve(cv.webContents) }
        else if (Date.now() - t0 > 15000) { clearInterval(iv); resolve(null) }
      }, 200)
    })
    if (!consoleWc) { selftestPrint('FAILED: console view not created'); app.exit(2); return }
    const title = await consoleWc.executeJavaScript('document.title')
    const consoleOk = await consoleWc.executeJavaScript(
      "typeof window.dshBridge !== 'undefined' && window._lastZoom !== undefined && typeof window._running === 'boolean' && document.getElementById('consoleNav') !== null && document.getElementById('consoleContent') !== null && document.getElementById('navGeneral') !== null && document.getElementById('navPlugins') !== null && document.getElementById('pagePlugins') !== null && document.getElementById('pluginCards') !== null && document.getElementById('btnPluginEnvGrant') !== null && document.getElementById('navLog') !== null && document.getElementById('btnEnvBack') !== null && document.getElementById('btnOpenEnv') !== null && document.getElementById('btnRecoveryStart') !== null && document.getElementById('btnRecoveryRestart') !== null && document.getElementById('btnRecoveryStop') !== null && document.getElementById('btnRecoveryDiag') !== null && document.getElementById('btnRecoveryDiagDir') !== null && document.getElementById('btnOpenLogsDir') !== null && document.getElementById('recoverySlots') !== null && document.getElementById('logFull') !== null && document.getElementById('logSources') !== null && document.getElementById('logCause') !== null && document.getElementById('logCauseText') !== null && document.getElementById('btnLogCauseJump') !== null && document.getElementById('btnGithub') !== null && document.getElementById('btnChangelog') !== null && document.getElementById('pendingRestartBar') !== null && document.getElementById('btnApplyRestart') !== null && document.getElementById('btnConsoleReturn') !== null && document.getElementById('btnPort') !== null && document.getElementById('feedbackContact') !== null && document.getElementById('btnUpdateNow') !== null && document.getElementById('btnWizardStart') !== null && document.getElementById('wizardPercent') !== null && document.getElementById('btnWizardRetry') !== null && document.getElementById('btnDshUpdateNow') !== null && document.getElementById('launcherVersion') !== null && document.getElementById('dshVersion') !== null && document.getElementById('dshChannelChips') !== null && document.querySelector('#btnUiZoom .zoom-slider') !== null && document.querySelector('#btnUiZoom .zoom-value') !== null && document.querySelector('#btnUiZoom .zoom-reset') !== null && document.getElementById('btnReset') !== null ? 'console-ok' : 'console-missing'",
    )
    selftestPrint(`CONSOLE OK: ${title} | ${consoleOk}`)
    if (consoleOk !== 'console-ok') { selftestPrint('FAILED: console DOM incomplete'); app.exit(2); return }
    // 插件页：点击左侧「插件」，卡片必须由 state.plugins 自动渲染出来。
    await consoleWc.executeJavaScript("document.getElementById('navPlugins').click()").catch(() => { /* noop */ })
    await sleep(250)
    const pluginCardCount = await consoleWc.executeJavaScript("document.querySelectorAll('#pluginCards .plugin-card').length").catch(() => 0)
    if (pluginCardCount < 2) { selftestPrint('FAILED: plugin cards not rendered (' + pluginCardCount + ')'); app.exit(2); return }
    // 卡片清单一并写进自检结果：新增/丢失插件时一眼能看出是哪一个
    const pluginIds = await consoleWc.executeJavaScript("[...document.querySelectorAll(\"#pluginCards .plugin-card\")].map(function (el) { return el.dataset.pluginId }).join(\",\")").catch(function () { return '' })
    selftestPrint('PLUGINS PAGE OK: ' + pluginCardCount + ' cards | ' + pluginIds)
    // 更新窗口（导航栏「有更新」徽标点开）：能开、DOM 完整、更新内容区能拉到 GitHub Releases。
    showUpdateWindow()
    const updateWc = await new Promise((resolve) => {
      const t0 = Date.now()
      const iv = setInterval(() => {
        const w = updateWindowHandle && updateWindowHandle.window()
        if (w && !w.webContents.isDestroyed() && !w.webContents.isLoading()) { clearInterval(iv); resolve(w.webContents) }
        else if (Date.now() - t0 > 15000) { clearInterval(iv); resolve(null) }
      }, 200)
    })
    if (!updateWc) { selftestPrint('FAILED: update window not created'); app.exit(2); return }
    const updateOk = await updateWc.executeJavaScript(
      "typeof window.dshBridge !== 'undefined' && typeof window.dshBridge.onUpdate === 'function' && document.getElementById('updLauncherVersion') !== null && document.getElementById('updLauncherActions') !== null && document.getElementById('updDshVersion') !== null && document.getElementById('updDshActions') !== null && document.getElementById('updChangelog') !== null && document.getElementById('btnUpdRefresh') !== null ? 'update-ok' : 'update-missing'",
    )
    if (updateOk !== 'update-ok') { selftestPrint('FAILED: update window DOM incomplete'); app.exit(2); return }
    const launcherShown = await updateWc.executeJavaScript(`(async () => {
      const t0 = Date.now()
      while (Date.now() - t0 < 8000) {
        const t = (document.getElementById('updLauncherVersion') || {}).textContent || ''
        if (t && t !== '-') return t
        await new Promise(function (r) { setTimeout(r, 150) })
      }
      return (document.getElementById('updLauncherVersion') || {}).textContent || ''
    })()`).catch(() => '')
    // 更新内容要等主进程拉完 GitHub Releases（首个窗口打开时通常是冷请求），轮询到「加载中」结束为止
    const changelog = await updateWc.executeJavaScript(`(async () => {
      const t0 = Date.now()
      while (Date.now() - t0 < 20000) {
        const status = (document.getElementById('updChangelogStatus') || {}).textContent || ''
        const n = document.querySelectorAll('#updChangelog .upd-release').length
        if (n > 0 || (status && status !== '加载中…')) return n
        await new Promise(function (r) { setTimeout(r, 200) })
      }
      return document.querySelectorAll('#updChangelog .upd-release').length
    })()`).catch(() => 0)
    const changelogStatus = await updateWc.executeJavaScript("(document.getElementById('updChangelogStatus') || {}).textContent || ''").catch(() => '')
    selftestPrint('UPDATE WINDOW OK: 启动器 ' + launcherShown + ' | 更新内容 ' + changelog + ' 个版本 | 内容状态：' + changelogStatus)
    if (launcherShown.indexOf('v') !== 0) { selftestPrint('FAILED: update window 未显示启动器版本'); app.exit(2); return }
    // 更新内容来自网络（GitHub API）：能取到就写进结果，取不到不判失败（离线自检不应红）
    if (!changelog) selftestPrint('WARN: 更新内容未取到（离线或 GitHub 不可达），窗口本身正常')
    // 控制台开关不得重载 DSH 页面：给页面埋一个内存探针，切换视图后仍是同一份文档。
    await wc.executeJavaScript('window.__dshlConsoleProbe = 42').catch(() => { /* noop */ })
    hideConsole()
    await sleep(200)
    if (consoleIsOpen()) { selftestPrint('FAILED: console did not hide'); app.exit(2); return }
    showConsolePage('main')
    await sleep(200)
    if (!consoleIsOpen()) { selftestPrint('FAILED: console did not reopen'); app.exit(2); return }
    const probeAfter = await wc.executeJavaScript('window.__dshlConsoleProbe').catch(() => 0)
    if (probeAfter !== 42) { selftestPrint('FAILED: DSH page reloaded while toggling console'); app.exit(2); return }
    hideConsole()
    selftestPrint('CONSOLE TOGGLE OK: DSH view preserved')
    // 从标题栏壳发真实 IPC：验证齿轮不是只画了按钮。
    await webWin.webContents.executeJavaScript("window.browserBridge.send('consoleToggle')").catch(() => { /* noop */ })
    await sleep(250)
    if (!consoleIsOpen()) { selftestPrint('FAILED: shell consoleToggle did not open console'); app.exit(2); return }
    await webWin.webContents.executeJavaScript("window.browserBridge.send('consoleToggle')").catch(() => { /* noop */ })
    await sleep(250)
    if (consoleIsOpen()) { selftestPrint('FAILED: shell consoleToggle did not close console'); app.exit(2); return }
    selftestPrint('CONSOLE SHELL IPC OK')
    // 自愈链路：服务已停止 → webview 重载为空白；重启服务 → 自动恢复真实应用
    await wc.loadURL(uiUrl()).catch(() => { /* 服务已停，预期失败 */ })
    await sleep(1500)
    if (!(await isPageBlank(wc))) { selftestPrint('FAILED: webview not blank while service down'); app.exit(2); return }
    selftestPrint('WEBUI OK: blank page while service down')
    const ready2 = await startServer()
    if (!ready2) { selftestPrint('FAILED: server restart for self-heal failed'); app.exit(1); return }
    broadcastState()
    void refreshWebUiOnReady()
    const healed = await new Promise((resolve) => {
      const t0 = Date.now()
      const iv = setInterval(() => {
        wc.executeJavaScript("document.title === 'DeepSeek Harness' && document.body && document.body.innerHTML.length > 100")
          .then((ok) => { if (ok || Date.now() - t0 > 15000) { clearInterval(iv); resolve(!!ok) } })
          .catch(() => { if (Date.now() - t0 > 15000) { clearInterval(iv); resolve(false) } })
      }, 300)
    })
    if (!healed) { selftestPrint('FAILED: webui did not self-heal'); app.exit(2); return }
    selftestPrint('WEBUI OK: self-healed to app page')
    // 看护自动重启：直接杀死服务进程，应自动拉起（标记为预期崩溃：跳过交接裁决，专测崩溃路径）
    server.expectCrash = true
    const deadPid = server.displayPid()
    try { process.kill(deadPid, 'SIGKILL') } catch { /* noop */ }
    const revived = await new Promise((resolve) => {
      const t0 = Date.now()
      const iv = setInterval(() => {
        if (servicePhase() === 'ready' && server.running() && server.displayPid() !== deadPid) { clearInterval(iv); resolve(true) }
        else if (Date.now() - t0 > 25000) { clearInterval(iv); resolve(false) }
      }, 500)
    })
    if (!revived) { selftestPrint('FAILED: auto-restart watchdog did not revive service'); app.exit(2); return }
    selftestPrint('AUTO-RESTART OK (revived PID ' + server.displayPid() + ')')
    // —— 集成演练：DSH 内「重启服务」= 克隆自己再退出 → 必须认领，不得判成崩溃后抢端口 ——
    {
      clearRestartTracking() // 上一轮 AUTO-RESTART 的重启计数会污染"没被当成崩溃"的断言
      autoRestartStopped = false
      const sig2 = server.launchSig
      // 必须是"已经就绪"的自有服务：启动阶段被杀不会被判成交接（那是 startServer 的职责）
      const readyGen = await waitUntil(() => server.owned() && !server.child.__starting && servicePhase() === 'ready', 30000)
      const plan2 = envReport && envReport.plan
      const oldPid2 = server.child ? server.child.pid : server.displayPid()
      if (!readyGen || !plan2 || !sig2 || !oldPid2) {
        selftestPrint('FAILED: SELF-RESTART 前置不足（需要自有服务与启动签名）')
        app.exit(2); return
      }
      // 克隆体：argv 与启动签名逐字一致；stdio=ignore → 我们收不到它的 launch token（认领后的真实主路径）
      const clone = spawn(plan2.nodeCmd, [sig2.script, ...sig2.args], {
        cwd: plan2.cwd || harnessRoot,
        env: { ...process.env, DSH_HOME: HOME },
        stdio: 'ignore',
        detached: true,
        windowsHide: true,
      })
      clone.unref()
      // 只看本次演练新增的事件：tail 的固定窗口会把上一轮 AUTO-RESTART 的事件也算进来
      let lifecycleOffset = 0
      try { lifecycleOffset = fs.statSync(lifecycle.getPath()).size } catch { /* 取不到就退化为窗口内判定 */ }
      const readNewEvents = () => {
        try {
          const fd = fs.openSync(lifecycle.getPath(), 'r')
          try {
            const size = fs.fstatSync(fd).size
            const len = Math.max(0, size - lifecycleOffset)
            const buf = Buffer.alloc(len)
            fs.readSync(fd, buf, 0, len, lifecycleOffset)
            return String(buf).split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
          } finally { fs.closeSync(fd) }
        } catch { return [] }
      }
      await killPid(oldPid2, true) // 我们追踪的进程消失，端口由克隆体接管 = 事故现场
      const claimedOk = await waitUntil(() => server.claimed() && server.displayPid() !== oldPid2, 20000, 400)
      const events = readNewEvents()
      const ho = [...events].reverse().find((e) => e.event === 'service.handover')
      const st = JSON.parse(stateJson())
      const authOk = await waitUntil(() => server.authPending, 8000)
      const claimChecks = [
        claimedOk,
        !!ho && !events.some((e) => e.event === 'service.autoRestart'),
        restartAttemptsInWindow() === 0,
        !!ho && !!(ho.detail && ho.detail.verdict === 'self-restart'),
        servicePhase() === 'ready',
        st.origin === 'claimed' && st.managed === true && st.owned === false,
        authOk,
      ]
      const claimPass = claimChecks.every(Boolean)
      selftestPrint(`SELF-RESTART ${claimPass ? 'OK' : 'FAILED'} (PID ${oldPid2} → ${server.displayPid()}, 崩溃重启次数=${restartAttemptsInWindow()}, authPending=${server.authPending})`)
      if (!claimPass) {
        selftestPrint(`FAILED: SELF-RESTART checks=${JSON.stringify(claimChecks)} settling=${server.settling} running=${server.running()} origin=${st.origin}`)
        await stopServer() // 克隆体还占着自检端口：不清掉会污染下一次 selftest
        app.exit(2); return
      }
      // —— 真实事故变体：后继还没开始应答的"冷端口" ——
      // 旧行为：看门狗判定端口静默 → 直接当崩溃 → 撞上刚 bind 的后继 → 误报"端口被其他程序占用"→ 换端口起出第二个实例。
      // 这里被杀的是"认领的后继"（非自有 child），所以不会走 child-exit 交接路径，只能由看门狗触发交接裁决。
      {
        const claimedPidBefore = server.claimedPid
        const portBeforeCold = Config.port
        let offsetCold = 0
        try { offsetCold = fs.statSync(lifecycle.getPath()).size } catch { /* noop */ }
        const readColdEvents = () => {
          try {
            const fd = fs.openSync(lifecycle.getPath(), 'r')
            try {
              const size = fs.fstatSync(fd).size
              const len = Math.max(0, size - offsetCold)
              const buf = Buffer.alloc(len)
              fs.readSync(fd, buf, 0, len, offsetCold)
              return String(buf).split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
            } finally { fs.closeSync(fd) }
          } catch { return [] }
        }
        await killPid(claimedPidBefore, true) // 端口进入静默：看门狗确认消失后应进入交接裁决（settling）
        // 自检模式不跑周期性 onTick（init() 在 SELF_TEST 分支提前 return，setInterval 在其后），
        // 这里手动驱动看门狗：端口静默时每次调用 = 一个 2s tick，3 次即达 6s 判定阈值。
        let settlingUp = false
        for (let i = 0; i < 10 && !settlingUp; i++) {
          await watchTrackedService()
          settlingUp = server.settling === true
          if (!settlingUp) await sleep(300)
        }
        const cloneCold = spawn(plan2.nodeCmd, [sig2.script, ...sig2.args], {
          cwd: plan2.cwd || harnessRoot,
          env: { ...process.env, DSH_HOME: HOME },
          stdio: 'ignore',
          detached: true,
          windowsHide: true,
        })
        cloneCold.unref()
        const claimedCold = await waitUntil(() => server.claimed() && server.displayPid() === cloneCold.pid, 20000, 400)
        const coldEvents = readColdEvents()
        const coldState = JSON.parse(stateJson())
        const coldChecks = [
          settlingUp,
          claimedCold,
          servicePhase() === 'ready',
          coldState.origin === 'claimed',
          Config.port === portBeforeCold,
          !server.blockedReason,
          !server.suggestedPort,
          !coldEvents.some((e) => e.event === 'service.blocked'),
          !coldEvents.some((e) => e.event === 'service.autoRestart'),
        ]
        const coldPass = coldChecks.every(Boolean)
        selftestPrint(`SELF-RESTART COLD-PORT ${coldPass ? 'OK' : 'FAILED'} (settling=${settlingUp}, claimed=${claimedCold}, pid=${server.displayPid()}, port=${PORT}, blocked=${server.blockedReason || '-'})`)
        if (!coldPass) {
          selftestPrint(`FAILED: SELF-RESTART COLD-PORT checks=${JSON.stringify(coldChecks)}`)
          await stopServer()
          app.exit(2); return
        }
      }
      // 认领的服务必须停得掉（否则"控制台说属于我们、实际无人管"）
      await stopServer()
      const stopPass = !server.claimed() && !server.running() && !(await portOpen())
      selftestPrint(`SELF-RESTART-STOP ${stopPass ? 'OK' : `FAILED (claimed=${server.claimedPid} portOpen=${await portOpen()})`}`)
      if (!stopPass) { selftestPrint('FAILED: claimed successor not stopped'); app.exit(2); return }
    }
    // —— 集成演练：冷却期内的一次崩溃必须由补偿定时器接住（旧行为=直接 return，看护静默停摆）——
    {
      const back = await startServer()
      if (!back) { selftestPrint('FAILED: RESTART-COOLDOWN 前置启动失败'); app.exit(1); return }
      server.expectCrash = true
      lastRestartAt = Date.now() // 伪装"刚刚自动重启过"，让这次退出正好落在冷却窗口里
      const deadPid3 = server.child.pid
      await killPid(deadPid3, true)
      const scheduled = await waitUntil(() => restartRetryPending(), 6000)
      // 等待"补偿定时器到期 → 重启成功"要覆盖：剩余冷却（≤RESTART_COOLDOWN_MS=10s）
      // + maybeAutoRestart 里的等端口 sleep(3000) + DSH 真实启动耗时（实测 13~15s）。
      // 25s 在 DSH 0.2.2-alpha.3 上只剩 1~2s 余量：启动完成的瞬间被判负，随后被本测试杀掉
      // （2026-11-03 alpha.4 自检实测 revived=false、exit 紧跟在窗口到期后）。45s 留足余量。
      const revived3 = await waitUntil(() => servicePhase() === 'ready' && server.running() && server.displayPid() !== deadPid3, 45000, 500)
      // 用户主动停止必须取消待触的延后重启
      server.expectCrash = true
      lastRestartAt = Date.now()
      const deadPid4 = server.displayPid()
      await killPid(deadPid4, true)
      const rescheduled = await waitUntil(() => restartRetryPending(), 6000)
      await stopServer()
      const cancelled = !restartRetryPending()
      const coolOk = scheduled && revived3 && rescheduled && cancelled
      selftestPrint(`RESTART-COOLDOWN ${coolOk ? 'OK' : 'FAILED'} (deferred=${scheduled}, revived=${revived3}, re-deferred=${rescheduled}, cancelledOnStop=${cancelled})`)
      if (!coolOk) { selftestPrint('FAILED: cooldown retry broken'); app.exit(2); return }
      clearRestartTracking()
      autoRestartStopped = false
    }
    // —— 硬止损：就绪后立即崩溃连续达阈值 → 即使计数窗口为空也必须停止自动恢复 ——
    {
      clearRestartTracking() // 模拟"窗口被清空"的坏情况：靠 streak 仍必须停下来
      autoRestartStopped = false
      recoveryDone = true // 本场景只验 halt 分支
      fastCrashStreak = RESTART_MAX
      await maybeAutoRestart()
      const halted = autoRestartStopped === true && !server.running() && !restartRetryPending()
      selftestPrint(`FAST-CRASH-HALT ${halted ? 'OK' : 'FAILED'} (stopped=${autoRestartStopped}, running=${server.running()}, retryPending=${restartRetryPending()})`)
      if (!halted) { selftestPrint('FAILED: fast-crash hard stop broken'); app.exit(2); return }
      autoRestartStopped = false
      fastCrashStreak = 0
      clearRestartTracking()
    }
    // —— 通知去重：同标题+同内容在窗口期内只弹一次（崩溃循环不再刷屏）——
    {
      const tag = 'dedupe-' + Date.now()
      notify('SELFTEST', tag)
      notify('SELFTEST', tag)
      let text = ''
      try { text = fs.readFileSync(TRAY_LOG, 'utf8') } catch { /* noop */ }
      const lines = text.split(/\r?\n/)
      const shown = lines.filter((l) => l.includes('[notify] SELFTEST: ' + tag)).length
      const suppressed = lines.filter((l) => l.includes('suppressed duplicate') && l.includes(tag)).length
      const dedupeOk = shown === 1 && suppressed === 1
      selftestPrint(`NOTIFY-DEDUPE ${dedupeOk ? 'OK' : 'FAILED'} (shown=${shown}, suppressed=${suppressed})`)
      if (!dedupeOk) { selftestPrint('FAILED: notify dedupe broken'); app.exit(2); return }
    }
    const tStop = Date.now()
    await stopServerFast() // 验证退出路径的快速停止（应远小于 1s）
    selftestPrint(`EXIT-STOP FAST: ${Date.now() - tStop}ms`)
    broadcastState()
    // 日志轮转验证
    try { fs.appendFileSync(TRAY_LOG, 'x'.repeat(LOG_MAX_BYTES + 1000)) } catch { /* noop */ }
    rotateFileSync(TRAY_LOG)
    if (!fs.existsSync(TRAY_LOG + '.1')) { selftestPrint('FAILED: log rotation'); app.exit(2); return }
    selftestPrint('LOG ROTATION OK')
    // —— 稳定性机制自检：run-guard / redact / lifecycle / health ——
    try {
      const gp = path.join(LOG_DIR, 'active-run.test.json')
      const g1 = runGuard.beginRun(gp, { startedAt: new Date().toISOString(), pid: process.pid, version: 'selftest' })
      const g2 = runGuard.beginRun(gp, { startedAt: new Date().toISOString(), pid: process.pid, version: 'selftest-2' })
      const prevOk = !!(g2.previousRun && g2.previousRun.pid === process.pid)
      g1.markClean() // 旧进程延迟退出：不得删 g2 的 marker
      const keepOk = fs.existsSync(gp)
      g2.markClean()
      const cleanOk = !fs.existsSync(gp)
      selftestPrint(`RUN-GUARD ${prevOk && keepOk && cleanOk ? 'OK' : 'FAILED'}`)
      // 未清理 → 下次检测到崩溃证据（g3 不 markClean 模拟崩溃，g4 应检测到）
      const g3 = runGuard.beginRun(gp, { startedAt: new Date().toISOString(), pid: process.pid, version: 'selftest-3' })
      const g4 = runGuard.beginRun(gp, { startedAt: new Date().toISOString(), pid: process.pid, version: 'selftest-4' })
      const crashDetect = !!(g4.previousRun && g4.previousRun.pid === process.pid)
      g4.markClean()
      selftestPrint(`RUN-GUARD CRASH-DETECT ${crashDetect ? 'OK' : 'FAILED'}`)
      // session-end 的接线必须落在**窗口对象**上（Electron 只在窗口上派发它，App 没有这个事件）。
      // 2026-09-20 的线上 bug 就是挂在 app 上：handler 永不触发，每次关机都被下次启动判成崩溃。
      // 这里在运行期直接查监听器数量 —— 源码文本对不上对象，只有这条能证明真的接上了。
      const winWired = !!webWin && !webWin.isDestroyed() && webWin.listenerCount('session-end') >= 1
      const appClean = app.listenerCount('session-end') === 0
      if (!winWired || !appClean) {
        selftestPrint(`SESSION-END WIRING FAILED (window=${winWired ? webWin.listenerCount('session-end') : 'none'} app=${app.listenerCount('session-end')})`)
        app.exit(2)
        return
      }
      selftestPrint('SESSION-END WIRING OK')
    } catch (err) { selftestPrint('RUN-GUARD FAILED: ' + err.message) }
    {
      const ok = redact('sk-abcdefghijklmnopqrstuvwxyz123456') === 'sk-***' && redact('plain text 123') === 'plain text 123'
      selftestPrint(`REDACT ${ok ? 'OK' : 'FAILED'}`)
    }
    {
      // 崩溃计数时间窗：填充到阈值必须"看得见"，清空后必须归零（否则回退/halt 永远不可达）
      seedRestartAttempts(RESTART_MAX)
      const full = restartAttemptsInWindow()
      clearRestartTracking()
      const cleared = restartAttemptsInWindow()
      selftestPrint(`RESTART-WINDOW ${full === RESTART_MAX && cleared === 0 ? 'OK' : 'FAILED'} (full=${full} cleared=${cleared})`)
    }
    try {
      lifecycle.emit('app.started', { version: 'selftest', seq: 'roundtrip' })
      const lcOk = lifecycle.tail(10).some((l) => { try { return JSON.parse(l).detail && JSON.parse(l).detail.seq === 'roundtrip' } catch { return false } })
      selftestPrint(`LIFECYCLE ${lcOk ? 'OK' : 'FAILED'}`)
    } catch (err) { selftestPrint('LIFECYCLE FAILED: ' + err.message) }
    try {
      // 健康快照往返：捕获 → 篡改 → 恢复 → skip marker 消费（临时路径，不影响真实配置）
      if (!fs.existsSync(CONFIG_PATH)) fs.writeFileSync(CONFIG_PATH, JSON.stringify(Config, null, 2))
      const before = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
      const h1 = health.captureHealthy({ dshlVersion: 'selftest', reason: 'selftest' })
      const snapDir = path.join(HOME, 'dshl', 'health-snapshots')
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(Object.assign({}, before, { theme: 'dark' }), null, 2))
      const target = health.pickRestoreTarget(health.configHash())
      const h2 = health.restore(target)
      const after = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
      const snapCfg = JSON.parse(fs.readFileSync(path.join(snapDir, h1.slotId, 'config.json'), 'utf8'))
      const restoreOk = h1.status === 'captured' && h2.status === 'restored' && after.theme === snapCfg.theme && fs.existsSync(h2.backupPath)
      selftestPrint(`HEALTH ${restoreOk ? 'OK' : 'FAILED'}`)
      const h3 = health.captureHealthy({ dshlVersion: 'selftest', reason: 'selftest-2' })
      selftestPrint(`HEALTH SKIP-MARKER ${h3.status === 'skipped' ? 'OK' : 'FAILED'}`)
      // —— 集成演练：连续失败(5) → 自动回退（真实接线：maybeAutoRestart → attemptConfigRecovery → restore）——
      const cfgSaved = fs.readFileSync(CONFIG_PATH, 'utf8')
      const hRec = health.captureHealthy({ dshlVersion: 'selftest', reason: 'recovery-drill' })
      // 篡改配置（模拟"用户改了配置后从未健康启动"），并把重试计数推向触发阈值
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(Object.assign({}, Config, { theme: 'dark', port: 3888 }), null, 2))
      seedRestartAttempts(RESTART_MAX) // 直接填满计数窗口（避免真等 10 分钟）
      lastRestartAt = 0
      fastCrashStreak = 0 // 前面的演练故意杀过服务：先清掉，确保走"窗口阈值"这条路径
      recoveryDone = false
      lastRestoredSlot = ''
      lastRecoveryAt = ''
      await maybeAutoRestart() // 应触发恢复：恢复配置 + 备份 + 计数复位 + 重新拉起服务
      const cfgAfterRec = fs.readFileSync(CONFIG_PATH, 'utf8')
      const recJson = JSON.parse(stateJson())
      const recEvent = lifecycle.tail(30).some((l) => { try { return JSON.parse(l).event === 'recovery.restore' } catch { return false } })
      const recOk = cfgAfterRec === cfgSaved
        && restartAttemptsInWindow() === 0
        && recoveryDone === true
        && !!lastRecoveryAt
        && !!lastRestoredSlot
        && recJson.recoveredAt === lastRecoveryAt
        && recEvent
      selftestPrint(`RECOVERY ${recOk ? 'OK' : 'FAILED'}`)
      if (server.owned()) await stopServerFast() // 恢复演练拉起过服务：收尾停掉
      // —— 恢复失败后的显式停止：不再发起新一轮崩溃循环（借鉴 dsh-desktop "失败代际不自动复活"） ——
      seedRestartAttempts(RESTART_MAX)
      lastRestartAt = 0
      await maybeAutoRestart() // recoveryDone=true → halt 分支（不再重启服务、只发一次通知）
      const haltEvent = lifecycle.tail(30).some((l) => { try { return JSON.parse(l).event === 'service.autoRestartHalted' } catch { return false } })
      const haltState = JSON.parse(stateJson())
      const haltOk = autoRestartStopped === true
        && haltState.autoRestartStopped === true
        && haltEvent
        && !server.running()
      selftestPrint(`RECOVERY-HALT ${haltOk ? 'OK' : 'FAILED'}`)
      // —— 手动回退（控制台"恢复页"走的那条路）：restoreCheckpoint → 备份当前配置 + 写回快照 + recovery.manual 事件 ——
      // 断言只压确定性部分（写回/备份/事件/控制台数据）；服务能否拉起取决于自检环境，仅作为附注打印。
      const beforeManual = fs.readFileSync(CONFIG_PATH, 'utf8')
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(Object.assign({}, Config, { theme: 'dark', port: 3889 }), null, 2))
      const manualTarget = recoveryCheckpoints().find((s) => s.valid)
      const manualStart = Date.now()
      const manualRes = manualTarget ? await restoreCheckpoint(manualTarget.slotId) : { ok: false, error: 'no valid checkpoint' }
      const manualCfg = fs.readFileSync(CONFIG_PATH, 'utf8')
      const manualEvent = lifecycle.tail(40).some((l) => { try { return JSON.parse(l).event === 'health.restore.manual' } catch { return false } })
      const manualState = JSON.parse(stateJson())
      const manualParts = {
        target: !!manualTarget,
        restored: manualRes.status === 'restored',
        backupFile: !!manualRes.backupFile,
        backupOnDisk: !!manualRes.backupFile && fs.existsSync(path.join(path.dirname(CONFIG_PATH), manualRes.backupFile)),
        configSame: manualCfg === beforeManual,
        event: manualEvent,
        stateBackup: manualState.recovery.backupFile === manualRes.backupFile,
        stateTime: Date.parse(manualState.recovery.recoveredAt) >= manualStart - 1000,
      }
      const manualOk = Object.values(manualParts).every(Boolean)
      selftestPrint(`MANUAL-RECOVERY ${manualOk ? 'OK' : 'FAILED'} (slot=${manualTarget ? manualTarget.slotId : '-'}, restored=${manualRes.status}, started=${manualRes.ok === true}, parts=${JSON.stringify(manualParts)})`)
      // —— 无效槽必须被拒绝（控制台上"回退并重启"对空/损坏槽是禁用的，主进程也要兜住） ——
      const invalidRes = await restoreCheckpoint('slot-3-is-not-a-slot')
      selftestPrint(`MANUAL-RECOVERY INVALID ${invalidRes.ok === false && invalidRes.status === 'invalid' ? 'OK' : 'FAILED'}`)
      if (server.owned()) await stopServerFast()
      // 复位，避免影响后续检查
      autoRestartStopped = false
      clearRestartTracking()
      recoveryDone = false
      lastRecoveryAt = ''
      lastRestoreBackup = ''
      invalidateRecoverySlots()
      // 清理 selftest 快照目录，避免残留
      try { fs.rmSync(snapDir, { recursive: true, force: true }) } catch { /* noop */ }
    } catch (err) { selftestPrint('HEALTH FAILED: ' + err.message) }
    try {
      // 诊断接线自检：直接落入日志的敏感行（绕过 log() 脱敏）→ 报告文本必须脱敏；stateJson 暴露稳定性字段
      fs.appendFileSync(TRAY_LOG, 'FAKEKEY sk-abcdefghijklmnopqrstuvwxyz123456 redact-check\n')
      saveCrashDiagnostics()
      const files = fs.readdirSync(DIAG_DIR).filter((f) => f.startsWith('diag-')).sort()
      const newest = files[files.length - 1]
      const st = JSON.parse(stateJson())
      let diagOk = false
      if (newest) {
        const text = fs.readFileSync(path.join(DIAG_DIR, newest), 'utf8')
        const noLeak = !text.includes('sk-abcdefghijklmnopqrstuvwxyz123456')
        const masked = text.includes('sk-***')
        const stateOk = typeof st.lastExit === 'string' && typeof st.lastCrashAt === 'string' && typeof st.diagnosticsDir === 'string'
        diagOk = noLeak && masked && stateOk
      }
      selftestPrint(`DIAG-REPORT ${diagOk ? 'OK' : 'FAILED'}`)
    } catch (err) { selftestPrint('DIAG-REPORT FAILED: ' + err.message) }
    // —— 控制台「重启 DSH」：停 → 起 → 刷新窗口，必须换新进程且回到 ready（不能留双实例/端口冲突）——
    try {
      if (!server.running()) {
        const up = await startServer()
        if (!up) { selftestPrint('FAILED: RESTART-DSH 前置启动失败'); app.exit(1); return }
      }
      const pidBeforeRestart = server.displayPid()
      const portBeforeRestart = PORT
      const cfgPortBeforeRestart = Config.port // 自检固定 3999：配置端口只比"重启前后不变"
      const r = await restartDshForConsole()
      const afterRestart = JSON.parse(stateJson())
      const restartChecks = [
        !!r && r.ok === true,
        server.running(),
        servicePhase() === 'ready',
        afterRestart.phase === 'ready',
        server.displayPid() !== 0 && server.displayPid() !== pidBeforeRestart,
        PORT === portBeforeRestart,
        Config.port === cfgPortBeforeRestart,
        !server.blockedReason,
        !afterRestart.suggestedPort,
      ]
      const restartPass = restartChecks.every(Boolean)
      selftestPrint(`RESTART-DSH ${restartPass ? 'OK' : 'FAILED'} (pid=${pidBeforeRestart}→${server.displayPid()}, port=${PORT}, phase=${servicePhase()}, token=${server.launchUrl ? 'yes' : 'no'})`)
      if (!restartPass) {
        selftestPrint('FAILED: RESTART-DSH checks=' + JSON.stringify(restartChecks))
        await stopServer()
        app.exit(2); return
      }
      await stopServer() // 收尾：自检退出前不留服务进程
    } catch (err) { selftestPrint('RESTART-DSH FAILED: ' + err.message) }
    // —— 标题栏 tooltip：主进程必须给出带"当前 DSH 版本"的文案（壳直接显示这行）——
    try {
      const tip = dshTitleTooltipVersion()
      const tipOk = /^\d+\.\d+/.test(tip)
      selftestPrint(`TITLE-TIP ${tipOk ? 'OK' : 'FAILED'} (${tip || '(empty)'})`)
      if (!tipOk) { selftestPrint('FAILED: 标题栏 tooltip 缺少 DSH 版本号'); app.exit(2); return }
    } catch (err) { selftestPrint('TITLE-TIP FAILED: ' + err.message) }
    // —— 控制台「启动服务」在环境未就绪时必须回结构化原因（旧行为：静默无反应）——
    try {
      const savedReport = envReport
      const savedDetect = envDetect.detectEnv
      const savedStartWhenReady = startWhenReady
      try {
        envReport = null
        // 形状必须是完整报告：stateJson → envSummary() 会读 node/dsh/pnpm/plugin（残缺对象会在广播时抛错）
        envDetect.detectEnv = async () => ({
          plan: null,
          engineRange: envDetect.DEFAULT_ENGINE_RANGE,
          source: 'selftest',
          node: { status: 'missing', version: '', path: '', source: '' },
          dsh: { status: 'missing', kind: 'none', version: '', built: false, dir: '' },
          pnpm: { status: 'missing', version: '', detail: 'selftest' },
          plugin: { status: 'missing', path: '' },
          issues: ['selftest: environment not ready'],
        })
        const r = await startForConsole()
        const ok = !!r && r.ok === false && r.reason === 'env-not-ready'
        selftestPrint(`START-FEEDBACK ${ok ? 'OK' : 'FAILED'} (reason=${r && r.reason})`)
        if (!ok) { selftestPrint('FAILED: 环境未就绪时启动服务未回 env-not-ready'); app.exit(2); return }
      } finally {
        envReport = savedReport
        envDetect.detectEnv = savedDetect
        startWhenReady = savedStartWhenReady
      }
    } catch (err) { selftestPrint('START-FEEDBACK FAILED: ' + err.message) }
    try { fs.rmSync(path.join(os.tmpdir(), 'dshl-selftest-home'), { recursive: true, force: true }) } catch { /* noop */ }
    try { fs.rmSync(path.join(os.tmpdir(), 'dshl-selftest-agents'), { recursive: true, force: true }) } catch { /* noop */ }
    try { fs.unlinkSync(path.join(os.tmpdir(), 'dshl-selftest-config.json')) } catch { /* noop */ }
    log('selftest ok')
    reallyExit = true
    app.exit(0)
  } catch (err) {
    selftestPrint('FAILED: ' + (err && err.message ? err.message : err))
    app.exit(1)
  }
}

// ---------- 系统缩放（Windows：每次启动实时读取"设置→屏幕→缩放"，绝不写死） ----------
function systemZoom() {
  try {
    if (IS_WIN) {
      const pct = Math.round(screen.getPrimaryDisplay().scaleFactor * 100)
      // 75–500 是「这确实是个缩放值」的合法区间（Windows 自定义缩放上限就是 500%），
      // 挡在这里的只有异常读数，挡下来就 fail-closed 回退 100%。
      // 上界曾经卡在 200，于是 225%/250% 这些合法值被当成异常 → 回退 100% →
      // 4K 笔记本（Windows 推荐 250%）的默认缩放反而比 1080p 笔记本（125%）还小，正好反了。
      if (pct >= 75 && pct <= 500) return pct
    }
  } catch { /* noop */ }
  return 100
}

// 主屏物理短边（物理 = DIP × scaleFactor，见 defaultWebSize 同一口径）；取短边避开旋转与宽屏差异。
// 读不到时返回 0，调用方按「未知屏」保守处理。
function displayPhysicalShortSide() {
  try {
    if (!IS_WIN) return 0
    const d = screen.getPrimaryDisplay()
    const s = d && d.size
    const f = Number(d && d.scaleFactor)
    if (!s || !(s.width > 0) || !(s.height > 0) || !(f > 0)) return 0
    return Math.round(Math.min(s.width, s.height) * f)
  } catch { return 0 }
}

// 控制台与对话界面的默认缩放同源：系统缩放 ×0.8，再收敛到 100–125%。
// 锚点：系统 150% → 120%（实机 4K@150% 校准）；125% 及以下 → 100，160% 及以上 → 125。
// 2K 级屏（2560×1440 / 2560×1600、带鱼屏 1440p 等，物理短边 ≤ 1700）默认绝不放大到 100% 以上：
// 这类屏 Windows 常给 150%，×0.8 得 120%，但逻辑空间本就偏紧（1440p@150% ≈ 1707×960），
// 放大后更挤。4K（物理短边 2160）及以上仍按上面的公式走。
// 「界面缩放」的默认值取自这里（见 init()），控制台与 DSH 页共用同一个值。
const ZOOM_UPGRADE_MIN_SHORT_SIDE = 1700
function defaultWebZoomPct() {
  const scale = systemZoom()
  const shortSide = displayPhysicalShortSide()
  const corrected = Math.round(scale * (IS_WIN ? 100 / 125 : 1))
  const upper = IS_WIN && shortSide > 0 && shortSide <= ZOOM_UPGRADE_MIN_SHORT_SIDE ? 100 : 125
  return Math.min(Math.max(corrected, 100), upper)
}

// ---------- DSH market 插件状态同步 ----------
let pluginStateSyncTimer = null
const pluginStateWatchers = []

function scheduleManagedPluginStateSync() {
  if (SELF_TEST) return
  clearTimeout(pluginStateSyncTimer)
  pluginStateSyncTimer = setTimeout(() => {
    if (profileOpBusy()) { scheduleManagedPluginStateSync(); return }
    try {
      const names = [...new Set(MANAGED_NPM_PLUGINS.map((d) => d.npm).concat([market.PLUGIN_NAME], profileTargetNamesCached()))]
      const r = pluginSwitch.reconcileDisabledPackages(names)
      if (r.changed) log('plugins: 已同步 DSH 市场禁用状态（' + r.names.join('、') + '）')
    } catch (e) { log('plugins: 同步禁用状态失败：' + ((e && e.message) || String(e))) }
    try { pluginDiskStamp = managedPluginDiskStamp() } catch { /* noop */ }
    broadcastState()
  }, 400)
}

function watchManagedPluginState() {
  if (SELF_TEST || pluginStateWatchers.length) return
  const profile = path.join(HOME, 'profiles', 'web')
  const market = path.join(profile, '.dsh-market')
  const add = (dir, accept) => {
    try {
      const watcher = fs.watch(dir, (event, filename) => {
        const name = String(filename || '')
        if (accept(name)) scheduleManagedPluginStateSync()
      })
      watcher.on('error', () => { /* 目录被删除/重命名时静默忽略，由周期性指纹同步兜底 */ })
      pluginStateWatchers.push(watcher)
    } catch { /* directory not created yet */ }
  }
  add(profile, (name) => name === 'cordis.patch.yml' || name === 'package.json')
  add(market, (name) => name === 'state.json')
}

// fs.watch 在 Windows 上可能漏事件（原子重写走临时文件 + rename，事件里的文件名可能对不上）。
// 每轮看护再比一次插件状态文件的指纹，变了就补跑同一套同步 —— 实时刷新不能只押在一种信号上。
let pluginDiskStamp = ''
function managedPluginDiskStamp() {
  const parts = []
  const add = (file) => { try { const st = fs.statSync(file); parts.push(st.mtimeMs + ':' + st.size) } catch { parts.push('-') } }
  add(DSH_PROFILE_PACKAGE)
  add(DSH_PROFILE_PATCH)
  add(path.join(DSH_PROFILE_DIR, '.dsh-market', 'state.json'))
  const names = MANAGED_NPM_PLUGINS.map((d) => d.npm).concat([market.PLUGIN_NAME], profileTargetNamesCached())
  for (const name of names) add(path.join(DSH_PROFILE_DIR, 'node_modules', ...String(name).split('/'), 'package.json'))
  return parts.join('|')
}
function pollManagedPluginDiskChanges() {
  if (SELF_TEST) return
  const stamp = managedPluginDiskStamp()
  if (stamp === pluginDiskStamp) return
  if (pluginDiskStamp) scheduleManagedPluginStateSync()
  pluginDiskStamp = stamp
}

// DSH 更新检查的节奏定时器：周期由 dsh-update.checkTickMs() 按当前渠道给出（alpha 1 小时 / latest 6 小时）。
// 单独抽成函数是因为换渠道必须重新武装 —— 否则切到 alpha 后要等下次启动才享受到 1 小时节奏。
let dshCheckTimer = null
function armDshCheckTimer() {
  if (dshCheckTimer) { clearInterval(dshCheckTimer); dshCheckTimer = null }
  dshCheckTimer = setInterval(() => { void dshUpdater.checkOnce('timer') }, dshUpdater.checkTickMs())
}

// ---------- 初始化 ----------
function init() {
  loadConfig()
  // 行为锁定：DSH 始终使用启动器独立窗口；意外退出自动重启看护。
  Config.autoRestart = true
  applyRuntimePort(true) // 端口配置生效（启动时 CLI --port 作种子；运行时切换以 Config.port 为准）
  initEnvRuntime()
  // 界面缩放的默认值来自系统缩放推导；用户改过则从持久化配置恢复（见 applyConfigJson）。
  const zoomDefault = defaultWebZoomPct()
  if (!uiZoomLoaded) { Config.consoleZoom = zoomDefault; Config.webZoom = zoomDefault }
  // 不再把 nativeTheme.themeSource 跟任何 DSHL 配置绑定：它保持系统默认，DSH 的「跟随系统」才看得到真实系统深浅色；
  // 说明页 / 窗口壳兜底 / 托盘也自然跟随系统。DSHL 标题栏颜色由 Config.titlebarColor 在壳里单独处理。
  // 移除默认应用菜单：其 Ctrl+R 加速键会重载"壳窗口"而非对话页面（视图在主进程持有，壳重载≠页面刷新）。
  // 刷新统一走 F5 / Ctrl+R（页面级）/ 顶栏 ↻ 按钮；改用前后行为一致。
  try { Menu.setApplicationMenu(null) } catch { /* noop */ }
  harnessRoot = resolveHarnessRoot()
  loadIcons()
  fs.mkdirSync(LOG_DIR, { recursive: true })
  // —— 稳定性：活跃运行证据 / 生命周期事件 / 健康快照 / 诊断（借鉴 dsh-desktop） ——
  try {
    runGuardHandle = runGuard.beginRun(ACTIVE_RUN, {
      startedAt: new Date().toISOString(),
      pid: process.pid,
      version: app.getVersion(),
    })
    if (runGuardHandle && !runGuardHandle.previousRun) log('run-guard: clean previous exit')
  } catch (err) { log('run-guard begin failed: ' + err.message) }
  // 开发者热重启（tools/dev.mjs 写 .dev-restart.json 后强杀）：这次退出是"预期"的，
  // 不算崩溃证据，避免每次改主进程代码都弹一次崩溃提示卡 + 生成诊断报告。
  try {
    const devMarker = path.join(LOG_DIR, '.dev-restart.json')
    if (fs.existsSync(devMarker)) {
      const info = JSON.parse(fs.readFileSync(devMarker, 'utf8'))
      fs.unlinkSync(devMarker)
      const prevPid = runGuardHandle && runGuardHandle.previousRun ? runGuardHandle.previousRun.pid : 0
      if (info && (!info.pid || !prevPid || Number(info.pid) === Number(prevPid))) {
        runGuardHandle.previousRun = undefined
        log(`run-guard: dev restart detected (prev PID ${info.pid || '?'}), crash evidence ignored`)
      } else {
        log('run-guard: dev restart marker found but PID mismatch, keeping crash evidence')
      }
    }
  } catch (err) { log('run-guard: dev marker check failed: ' + (err && err.message ? err.message : String(err))) }
  lifecycle.initLifecycle({ dir: LOG_DIR, log })
  health.initHealth({ configPath: CONFIG_PATH, snapshotDir: HEALTH_SNAPSHOT_DIR, extraFiles: healthExtraFiles(), log })
  diagnostics.initDiagnostics({ dir: DIAG_DIR, log })
  // 安装/升级结束：安装器会直接结束旧进程，marker 来不及 markClean。
  // 版本已经变了，这不是“上次启动器崩溃”，不弹崩溃提示（用户升级后看到的假告警）。
  if (runGuardHandle && runGuardHandle.previousRun
    && crashNote.endedByVersionChange(runGuardHandle.previousRun, app.getVersion())) {
    const prev = runGuardHandle.previousRun
    lifecycle.emit('app.exit.versionChanged', { from: prev.version, to: app.getVersion() })
    log(`run-guard: previous run version ${prev.version || '?'} != current ${app.getVersion()}（升级/换版结束），不记崩溃`)
    runGuardHandle.previousRun = undefined
  }
  registerIpc()
  installPermissionPolicy()
  // 桌面壳桥（desktop-shell.js）：给 DSH 页面提供 data-platform + dshDesktop.keyboard/shortcuts。
  // ipc handler 必须早于任何窗口创建；真正的连接在环境就绪后由 ensureDesktopShellPrepared() 完成，
  // 失败则页面按 web runtime 加载（fail-closed）。
  desktopShell.init({
    ipcMain,
    log,
    isEnabled: () => Config.desktopShell === true,
    isLoginReady: () => desktopShellModeActive(),
    getOrigin: () => ({ host: HOST, port: PORT }),
    isTrustedSender: (event) => {
      try {
        const sender = event && event.sender
        if (!sender || typeof sender.getURL !== 'function') return false
        if (!trust.isDshAppUrl(sender.getURL(), WEB_URL)) return false
        return webTabs.some((tab) => tab && tab.view && tab.view.webContents === sender)
      } catch {
        return false
      }
    },
    getTabs: () => webTabs,
    // DSH「关闭当前页面/窗口」最后一步（page.close → shortcuts.closeWindow → 原生关窗）：
    // 与托盘「关闭」同语义 —— 只隐藏窗口，进程与服务继续常驻。
    closeWindow: () => { if (webWin && !webWin.isDestroyed()) { try { webWin.close() } catch { /* noop */ } } },
    userDataDir: SELF_TEST ? path.join(HOME, 'userdata') : app.getPath('userData'),
    platform: process.platform,
  })
  // Host 侧登录辅助 bundle（登录授权页由它打开；见 desktop-signin.js）。
  // home 用有效 HOME：SELF_TEST 下是隔离目录，正常模式才是 ~/.dsh。
  desktopSignin.init({ home: HOME, envDetect, log, payloadRoot: resolveDesktopSigninPayloadRoot() })
  // 启动即清掉上一次运行遗留的就绪标记：Host 登录插件只认这个文件，只有本次真正激活后才会重写。
  // （旧版本只在"开关关闭"时清；升级默认开启后必须无条件清，避免把上次的激活状态带进本次 web 模式。）
  try { fs.rmSync(DESKTOP_SHELL_MARKER, { force: true }) } catch { /* noop */ }

  if (SELF_TEST) {
    void (async () => {
      if (!args.port && !(await canBindPort(selfTestPort))) {
        const alt = await findBindablePort(15081)
        if (alt > 0) {
          selfTestPort = alt
          applyRuntimePort()
          log(`selftest: 默认端口 3999 不可监听，自动切换至空闲端口 ${alt}`)
        }
      }
      openWebUi({ hidden: true })
      if (webWin) webWin.webContents.once('did-finish-load', () => { void runSelfTest() })
    })()
    return
  }

  buildTray()
  log('tray started')
  lifecycle.emit('app.started', { version: app.getVersion(), platform: process.platform })
  // 上次非受控退出证据：通知 + 自动收集诊断报告（脱敏，保留 3 份）
  // 先过一道"随系统结束"的判定：本次开机发生在那次运行开始之后 → 是关机/重启带走的，不是崩溃。
  // 这一层只用于**少报**（漏掉 session-end 的路径也不再误报），绝不会把真崩溃说成正常退出。
  if (runGuardHandle && runGuardHandle.previousRun) {
    const prevRun = runGuardHandle.previousRun
    if (crashNote.endedBySystemRestart({ startedAt: prevRun.startedAt, uptimeSeconds: os.uptime() })) {
      lifecycle.emit('app.exit.systemEnded', Object.assign({}, 'unreadable' in prevRun
        ? { unreadable: true }
        : { pid: prevRun.pid, startedAt: prevRun.startedAt }))
      log('run-guard: previous run ended with the OS session (boot after run start)，不记崩溃')
      runGuardHandle.previousRun = undefined
    }
  }
  if (runGuardHandle && runGuardHandle.previousRun) {
    const prev = runGuardHandle.previousRun
    lifecycle.emit('crash.previousRun', Object.assign({}, 'unreadable' in prev
      ? { unreadable: true }
      : { pid: prev.pid, startedAt: prev.startedAt, version: prev.version }))
    if (!SELF_TEST) saveCrashDiagnostics()
    // 连续次数记账（24 小时窗口；纯计数，不做任何自动动作）
    const crashAt = typeof prev.startedAt === 'string' ? prev.startedAt : ''
    if (crashAt && crashAt !== Config.lastCrashReportedAt) {
      Config.crashStreak = crashNote.nextStreak({ streak: Config.crashStreak, lastAt: Config.lastCrashReportedAt }, crashAt)
      Config.lastCrashReportedAt = crashAt
      try { saveConfig() } catch { /* noop */ }
    }
    // 每次崩溃都会重新提示一次（按该次崩溃的启动时间戳去重，用户关掉后不再重复）
    if (prev.startedAt && prev.startedAt !== Config.crashNoticeSeen) {
      Config.crashNoticeSeen = prev.startedAt
      Config.crashNoticeDismissed = ''
      try { saveConfig() } catch { /* noop */ }
      // 单次孤立异常退出（info）不弹系统通知：绝大多数情况下对用户没有影响，控制台里给一条中性说明即可
      const sev = crashNote.severityFor({ hasPreviousRun: true, streak: Config.crashStreak, hasImpact: false })
      if (!SELF_TEST && Config.notify && crashNote.shouldNotify(sev)) {
        notify('DeepSeek Harness Launcher', sev === 'alert'
          ? `启动器 24 小时内已异常退出 ${Config.crashStreak} 次：诊断报告已保存（${DIAG_DIR}），建议在控制台「恢复」页排查`
          : `启动器近期连续异常退出 ${Config.crashStreak} 次（诊断报告已保存）：不影响 DSH 使用，可在控制台「恢复」页查看`, undefined, 'recovery')
      } else {
        log(`crash: single abnormal exit recorded (streak=${Config.crashStreak})，按分级不弹通知`)
      }
    }
  }
  // 自动更新（electron-updater → GitHub Releases）：状态推送走 dsh:updater，下载完成弹通知 + 托盘闪烁
  updater.initUpdater({
    log,
    currentVersion: app.getVersion(),
    // 渠道由配置说了算（设置页可切）：latest=只收正式版，alpha=预发布版
    getChannel: () => Config.launcherChannel,
    // 更新源：auto=GitHub 优先、失败回退国内加速（默认）；github=只用官方；domestic=只用国内源。
    // 自建镜像可选（launcherUpdateMirror），没配时国内源=公共 GitHub 加速代理。
    getSource: () => Config.launcherUpdateSource,
    getMirror: () => Config.launcherUpdateMirror,
    getLastSource: () => Config.launcherUpdateSourceOk,
    recordSource: (id) => {
      if (Config.launcherUpdateSourceOk === id) return
      Config.launcherUpdateSourceOk = id
      try { saveConfig() } catch { /* noop */ }
    },
    // 更新通知统一 update 分类；"已下载"按版本跨重启去重（同一版本只提醒一次）
    onNotify: (title, message, meta) => {
      const version = meta && meta.version ? String(meta.version) : ''
      if (version) {
        const claimed = notifyPolicy.claimVersionNotice({ launcher: Config.notifiedLauncherVersion, dsh: Config.notifiedDshVersion }, 'launcher', version)
        if (!claimed.claimed) { log('[notify] launcher v' + version + ' already notified, skip'); return }
        Config.notifiedLauncherVersion = claimed.store.launcher
        try { saveConfig() } catch { /* noop */ }
      }
      notify(title, message, undefined, 'update')
    },
    onFlash: startFlash,
    sendToPanel: (json) => {
      if (consoleSurfaceHandle) consoleSurfaceHandle.send('dsh:updater', json)
      webPushState() // 壳「有更新」徽标跟随（status/latest 变化时自动显隐）
      pushUpdateState() // 更新窗口若开着，进度与按钮状态同步刷新
      scheduleTrayRebuild() // 托盘"下载中 / 已就绪"行跟随更新状态
    },
    beforeInstall: () => stopServerFast(),
    onEvent: (event, detail) => lifecycle.emit(event, detail),
  })
  // DSH 更新（dsh-update.js）：检测全自动、更新全手动（主页卡片按钮触发）
  dshUpdater.initDshUpdater({
    Config,
    saveConfig,
    log,
    // DSH 更新相关通知统一 update 分类；"新版本可用"另按版本跨重启去重（claimAvailableNotice）
    notify: (title, message, url) => notify(title, message, url, 'update'),
    claimAvailableNotice: (version) => {
      const claimed = notifyPolicy.claimVersionNotice({ launcher: Config.notifiedLauncherVersion, dsh: Config.notifiedDshVersion }, 'dsh', version)
      if (!claimed.claimed) return false
      Config.notifiedDshVersion = claimed.store.dsh
      try { saveConfig() } catch { /* noop */ }
      return true
    },
    refreshEnv,
    envInstall,
    envDetect,
    getServerState: () => ({ running: server.running(), owned: server.owned(), stopping: serviceStopping(), settling: server.settling, starting: !!server.startPromise }),
    // 页面凭据状态：更新后若拿不到本轮 launch token（服务是被接管的外部实例），
    // 用户自己开的浏览器页面会停在 401 上，成功通知要给出"重新打开"的指引。
    getPageCredential: () => ({ hasToken: !!server.launchUrl }),
    stopService: () => stopServer(),
    startService: () => handleStart(true), // 只有更新协调器允许在更新期启动校验/恢复服务
    loadWebTabs: (reason) => webLoadTabs(reason),
    reloadWebTabs: () => { void refreshWebUiOnReady(true) },
    markProgress: (key) => markLoadingProgress(key),
    onState: () => {
      broadcastState()
      pushUpdateState() // DSH 检测到新版本/更新完成时，更新窗口内容同步
    },
    lifecycleEmit: (event, detail) => lifecycle.emit(event, detail),
    statePath: path.join(HOME, 'dshl', 'dsh-update-state.json'),
  })
  // 插件市场（market.js）：把 dshmarket 装进 DSH 的 web profile（dsh plugin add/remove 薄封装）
  market.initMarket({ home: realHome, envDetect, log, getConfig: () => Config })
  pluginSwitch.initPluginSwitch({ home: HOME, log, resolveInstallPackageDir: resolveShippedBundleDir })
  // dsh CLI 薄封装：桌面壳登录辅助等仍需往 profile 里装 link: 包（dsh-cli.js）
  dshCli.initCli({ home: realHome, envDetect, log })
  // DSH market 的禁用选择也要落到 patch 层：carrier 插件（如 codex-ui）只关自己的
  // hot mount 会留下它对外层 sidebar 的 disabled:true，导致侧栏整块消失。
  const initialPluginSync = pluginSwitch.reconcileDisabledPackages(MANAGED_NPM_PLUGINS.map((d) => d.npm).concat([market.PLUGIN_NAME]))
  if (initialPluginSync.changed) log('plugins: 启动时同步 DSH 市场禁用状态：' + initialPluginSync.names.join('、'))
  watchManagedPluginState()
  if (firstRun) {
    // 全新机模拟（DSHL_FRESH_TEST=1）时不动真实系统的开机自启
    if (process.env.DSHL_FRESH_TEST !== '1' && !autostartEnabled()) setAutostart(true) // 默认开启开机自启与消息提醒
    saveConfig()
  }
  clearStaleNotify()
  migrateLegacyAutostart()
  // 启动默认打开唯一窗口：窗口先出现并显示加载页；首次运行/环境未就绪时控制台自动覆盖到前台。
  startupBootstrapInFlight = true
  void (async () => {
    try {
      openWebUi({ loading: true, loadingReason: 'start', console: firstRun, consolePage: firstRun ? 'wizard' : 'main' })
      // 上次 DSH 更新若被中断（装到一半退出启动器），安装目录会残留半套文件 → 先自愈再正式探测/拉服务
      try { await dshUpdater.recoverInterruptedUpdate() } catch (err) { log('dsh-update: 中断恢复异常：' + (err && err.message ? err.message : String(err))) }
      await refreshEnv(true)
    } finally {
      startupBootstrapInFlight = false
    }
    maybeMigrateDsh()
    // 安装/升级后首次运行：若即将走官方 MSI 首装 Node，则把 Defender 排除项合并到 MSI 同一次 UAC 中，
    // 避免连弹两次 UAC 并确保排除项在 DSH 大量文件落盘前生效；其余场景沿用启动期检查。
    if (shouldDeferDefenderExclusionForMsi(envReport, Config)) {
      log('defender: 检测到将通过官方 MSI 安装 Node.js，排除项申请已合并至安装授权（仅弹一次 UAC）')
    } else {
      void maybeApplyDefenderExclusion()
    }
    if (!envReady()) {
      if (!SELF_TEST) startWhenReady = true
      showConsolePage(firstRun ? 'wizard' : 'env')
      log('environment not ready, console opened for one-click install')
      // ★ 说明页也要切到实际状态。这条路径以前直接 return，而 startForConsole 在 envReady 那关就
      //   早退了（永远到不了它自己的 refreshWebUiPhase）—— 于是背后的说明页一直停在
      //   openWebUi({loadingReason:'start'}) 那一页，显示「正在启动…（已等待 N 秒）」**永远等下去**，
      //   而实际上什么都没在启动。这正是"界面文案与实际动作不符"：用户点掉控制台就看到它在撒谎。
      if (!SELF_TEST) void refreshWebUiPhase()
      return
    }
    if (Config.pluginSetupChoice === 'pending') showConsolePage('wizard')
    if (args.console && Config.pluginSetupChoice !== 'pending') showConsolePage('main')
    // 有待安装的预装插件且服务尚未运行：先装插件再启动一次 DSH，省掉一次冷启动+立刻停服。
    if (hasPendingAutoInstallPlugins() && !server.running()) {
      markPluginSetupPreparing('正在准备安装预装插件…')
      webLoadTabs('plugin')
      await maybeAutoInstallRecommendedPlugins()
      if (!server.running()) await handleStart()
    } else {
      // 先完成基础服务启动，避免启动准备与 pnpm 改 profile 交叉。
      const started = await handleStart()
      if (started) await maybeAutoInstallRecommendedPlugins()
    }
    void maybeRemoveRetiredPlugins() // 退役清理与新装不同，不改变用户的插件安装选择
    if (!server.running() && !SELF_TEST) void refreshWebUiPhase() // 启动失败：说明页切换为对应状态（未启动/卡住等）
  })()
  tickTimer = setInterval(onTick, TRACK_WATCHDOG_MS)
  // 开发模式热刷新（npm run dev / VS Code F5）：wwwroot 产物变化 → 控制台/窗口壳自动重载，无需重启启动器。
  // DSH 页面视图不受影响（分屏视图挂的是 DSH 页面）。
  if (!app.isPackaged) {
    let devReloadTimer = null
    try {
      const devWatcher = fs.watch(WWWROOT, () => {
        clearTimeout(devReloadTimer)
        devReloadTimer = setTimeout(() => {
          if (consoleSurfaceHandle) consoleSurfaceHandle.reload()
          if (webWin && !webWin.isDestroyed()) { try { webWin.reload() } catch { /* noop */ } }
          log('dev: wwwroot changed → console hot-reloaded')
        }, 150)
      })
      devWatcher.on('error', () => { /* noop */ })
      log('dev: console hot reload enabled (npm run dev)')
    } catch (err) { log('dev: hot reload watch failed: ' + (err && err.message ? err.message : String(err))) }
  }
  // 启动后 10 秒静默检查启动器更新（仅打包版；轻量只读 GitHub latest.yml，10s 避开新窗口弹出瞬间即可，开发模式跳过）
  setTimeout(() => updater.autoCheck(), 10000)
  // DSH 更新检查：启动后 15 秒首次（此时环境探测/服务启动均已完成，检测越早用户越早看到新版提示），
  // 此后按渠道周期检查 —— **armDshCheckTimer 里的定时器就是检查节奏的载体**，
  // 周期数字的唯一来源是 dsh-update.js 的 checkTickMs（alpha 1 小时 / latest 6 小时），
  // 模块内只剩一个 30 分钟最小间隔地板
  // （dsh-update.js 的 CHECK_MIN_GAP_MS，只防启动器被反复重启时每次启动都联网）；只检测绝不自动更新
  // 发现新版后由 dsh-update.warmLatest 立即后台预热缓存，用户点"立即更新"时秒级完成
  setTimeout(() => { void dshUpdater.checkOnce('startup') }, 15000)
  armDshCheckTimer()
}

// ---------- 应用生命周期 ----------
if (IS_WIN) { try { app.setAppUserModelId('com.dshl.launcher') } catch { /* noop */ } }
app.on('before-quit', (event) => {
  if (exitCleanupComplete || systemSessionEnding || SELF_TEST || !ownsLauncherInstance) {
    try { if (runGuardHandle) runGuardHandle.markClean() } catch { /* noop */ }
    return
  }
  event.preventDefault() // Electron 不等待异步监听器；完成统一收尾后再真正退出。
  void requestExit('quit')
})
app.on('will-quit', () => {
  // 桌面壳桥收尾：撤掉 Host 登录辅助插件的就绪标记（它只应在 dshl 以桌面壳身份运行时存在）
  try { fs.rmSync(DESKTOP_SHELL_MARKER, { force: true }) } catch { /* noop */ }
  try { desktopShell.dispose() } catch { /* noop */ }
  // 兜底：任何走到 will-quit 的路径都算受控退出（幂等，重复调用无副作用）
  try { if (runGuardHandle) runGuardHandle.markClean() } catch { /* noop */ }
  try { if (tickTimer) { clearInterval(tickTimer); tickTimer = null } } catch { /* noop */ }
  try { for (const w of pluginStateWatchers.splice(0)) { try { w.close() } catch { /* noop */ } } } catch { /* noop */ }
  try { envInstall.flushInstallLog() } catch { /* noop */ }
})
app.on('window-all-closed', () => { /* 托盘常驻，不退出 */ })
app.on('activate', () => openDshOrConsole()) // macOS Dock 点击
// 开发者热重启（tools/dev.mjs 写 .dev-restart.json 后强杀）：这次退出是"预期"的，
// 不算崩溃证据，避免每次改主进程代码都弹一次崩溃提示卡 + 生成诊断报告。
// 注意：真正的兜底是下面那个标记文件，不是下面的 SIGTERM —— Windows 上 taskkill /F 是
// TerminateProcess，根本投递不了 SIGTERM；那句 handler 只在类 Unix 上有效。
// Windows 关机/注销：Electron 只在 **窗口**（BaseWindow / BrowserWindow）上派发 session-end，
// App 上根本没有这个事件（以 electron.d.ts 的 interface App 为准）；这条路径也**不经过**
// before-quit / will-quit。挂错对象 = handler 永不触发 = 每次关机都被下次启动判成
// 「上次非受控退出」：弹崩溃卡 + 发通知 + 落一份诊断报告，而且 crashStreak 一路累加。
// 主窗口常驻（close 只 hide，真退出才 destroy），所以挂在它上面即覆盖"关掉窗口只剩托盘"的情形；
// 接线点在 openWebUi 创建窗口之后：webWin.on('session-end', onSessionEnd)。
function onSessionEnd() {
  systemSessionEnding = true // 系统关机不等待异步收尾，也不自动安装更新。
  reallyExit = true
  try { if (saveWebWindowState()) saveConfig() } catch { /* noop */ }
  try { if (runGuardHandle) runGuardHandle.markClean() } catch { /* noop */ }
  try { lifecycle.emit('app.exit', { reason: 'session-end' }) } catch { /* noop */ }
}
process.on('SIGTERM', () => {
  void requestExit('sigterm') // markClean 在统一收尾 finally 中执行，不抢先宣称完成。
})
// 控制台 Ctrl+C / VS Code 停止按钮：Windows 上映射为 SIGINT（不是 SIGTERM）。
// 没有这个 handler 时会直接终止进程、不走 before-quit，同样留下假的崩溃证据。
process.on('SIGINT', () => {
  void requestExit('sigint') // markClean 与停服等待共用同一 finally。
})
process.on('uncaughtException', (err) => {
  // 只记录，不清理 active-run marker：本进程未受控退出（随后可能被系统/用户强杀），
  // marker 必须留下作为"上次非正常退出"的证据，交给下次启动弹通知 + 自动收集诊断报告。
  try { lifecycle.emit('app.uncaught', { err: ((err && err.message) || String(err)).slice(0, 128) }) } catch { /* noop */ }
  try { log('uncaught: ' + ((err && err.stack) || err)) } catch { /* noop */ }
})
process.on('unhandledRejection', (reason) => {
  const msg = (reason && reason.message) ? reason.message : String(reason || '')
  try { lifecycle.emit('app.uncaught', { err: ('rejection: ' + msg).slice(0, 128) }) } catch { /* noop */ }
  try { log('unhandledRejection: ' + ((reason && reason.stack) || msg)) } catch { /* noop */ }
})

try { fs.unlinkSync(SELFTEST_RESULT) } catch { /* noop */ }

if (!SELF_TEST) {
  if (!app.requestSingleInstanceLock()) {
    app.quit()
  } else {
    ownsLauncherInstance = true
    app.on('second-instance', () => {
      // 已有一个实例在跑：提示用户（避免"双击了新包但好像没反应"的困惑），并打开窗口
      notify('DeepSeek Harness', '启动器已在运行（托盘图标），本次双击未启动新实例')
      openDshOrConsole()
    })
    app.whenReady().then(init)
  }
} else {
  app.whenReady().then(init)
}
