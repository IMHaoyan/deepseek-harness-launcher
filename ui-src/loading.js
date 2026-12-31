'use strict'
// loading.html 的文案与按钮（白屏/启动中/重启中/未启动/端口被占用状态页；页面视图由主进程加载，参数经 URL 传入）
const q = new URLSearchParams(location.search)
const reason = q.get('reason') || 'start'
const pane = q.get('pane') || ''
// 说明页的明暗由主进程按最近一次 DSH 主题经 ?theme=light|dark 传入（loadingUrl）：
// 写到 html[data-ds-theme-source]，页面 CSS 按它选色，preload 采样器也据此认定这是已知主题
// （而不是退回 prefers-color-scheme —— 否则 Windows 深色 + DSH 浅色时说明页/标题栏会和 DSH 底色脱节）。
const themeParam = q.get('theme')
if (themeParam === 'light' || themeParam === 'dark') document.documentElement.setAttribute('data-ds-theme-source', themeParam)

// 恢复界面：主进程按失败分类给出的「一个状态一个动作」（判定在 recovery-plan.js，取证在 main.js）。
// 参数不存在时保持本页原有行为，一个字都不变 —— 这条是回归安全的底线。
//
// ★ 只在**本页确实是恢复界面**时才采纳 plan。主进程的 loadingParams() 对"进行中"的页面
//   （plugin / recovery / update …）也会照常附带 plan（那里还留着上一次失败的分类），
//   若不加这道闸，"正在应用插件变更…"那一屏会被渲染成上一次失败的标题 —— 正是本仓库
//   反复强调的"文案与真实动作不符"。
const PLAN_REASONS = new Set(['pluginFailed', 'settingsInvalid', 'patchInvalid', 'envMissing', 'bootUnknown'])
let plan = null
if (PLAN_REASONS.has(reason)) {
  try {
    const raw = q.get('plan')
    if (raw) plan = JSON.parse(raw)
  } catch (e) { plan = null }
  if (!plan || typeof plan !== 'object') plan = null
}
const planAction = (plan && plan.primary && typeof plan.primary.id === 'string') ? plan.primary.id : ''
const planLabel = (plan && plan.primary && typeof plan.primary.label === 'string') ? plan.primary.label : ''
// 导航入口（不是动作）：不改状态，只把人送到控制台里能一次看完的那一页（目前只有插件清单）。
const planEntry = (plan && plan.entry && typeof plan.entry.page === 'string' && typeof plan.entry.label === 'string')
  ? plan.entry : null

const TEXTS = {
  start: {
    title: '正在启动 DeepSeek Harness 服务…',
    sub: '首次启动通常需要 10~25 秒（插件越多越久），服务就绪后窗口会自动进入。',
    btn: '重新加载',
  },
  restart: {
    title: '服务正在自动重启…',
    sub: '服务意外退出后，看护正在恢复它（几秒内）。恢复后窗口会自动进入。',
    btn: '重新加载',
  },
  restartManual: {
    title: '正在重启 DeepSeek Harness…',
    sub: '已停止旧服务，正在拉起新进程（通常 10~25 秒，插件越多越久）。',
    // 第二行单独成段：句号后断行，避免在“进入。”中间被自动折行（展示口径见 tests/loading-texts.test.js）
    sub2: '就绪后窗口会自动刷新进入。',
    btn: '重新加载',
  },
  plugin: {
    title: '正在应用插件变更…',
    // 首次安装要下载依赖并跑构建脚本，实测六件套在干净机器上要两分多钟；
    // 只报 10~60 秒会让人在第 61 秒就以为卡住了。
    sub: '正在安装或卸载 DSH 插件：首次安装要下载依赖，可能需要几分钟；之后每次变更通常 10~60 秒。完成后会自动重启服务并回到页面。',
    btn: '重新加载',
  },
  recovery: {
    title: '正在回退到健康检查点…',
    sub: '正在把配置写回上一个正常快照（当前配置已备份），随后自动重启服务并回到页面。',
    btn: '重新加载',
  },
  update: {
    title: '正在更新 DeepSeek Harness…',
    sub: '正在安装新版本；完成后会自动重启服务并进入新版页面。预装就绪时约十几秒，未预装时约 1~2 分钟。',
    btn: '重新加载',
  },
  offline: {
    title: 'DeepSeek Harness 服务未启动',
    sub: '点击下方按钮启动服务（或回到 DSHL 控制台点「启动 DSH」），就绪后自动进入。',
    btn: '启动服务',
  },
  failed: {
    title: '页面加载失败',
    sub: '服务在运行，但页面没有加载成功（可能卡住了）。点击下方按钮重新加载；仍失败请到 DSHL 控制台「查看日志」。',
    btn: '重新加载',
  },
  blocked: {
    title: '端口被其他程序占用',
    sub: '', // 由 detail 参数填充（占用原因 + 建议端口）
    btn: '换到空闲端口并启动',
  },
  authWait: {
    title: '正在完成登录验证…',
    sub: '服务已启动，正在换取会话凭据；完成后会自动进入。',
    btn: '重新加载',
  },
  auth: {
    title: '服务已自行重启，页面需要重新连接',
    sub: '服务在正常运行，窗口里的登录凭据通常仍然有效：先刷新一次页面即可恢复。'
      + '如果刷新后仍停在 401 凭据页，页面会给出「重启服务以恢复访问」的选项（重启会中断正在跑的会话）。',
    btn: '刷新页面',
  },
  authRestart: {
    title: '页面仍缺少有效的登录凭据',
    sub: '窗口当前没有有效的登录凭据（cookie），刷新无法恢复。需要由启动器重启一次服务来恢复访问'
      + '（会中断正在跑的会话）；不想中断的话，也可以自己在服务里重新打开页面。',
    btn: '重启服务以恢复访问',
    alt: '再刷新一次',
  },
  // ---- 启动失败分类页（reason 由 main.js 的 reasonForPhase 按 recovery-plan 的判定给出）----
  // 这里的文案是**兜底**：plan 参数在时以主进程的判定为准（title 取 plan.title、按钮取
  // plan.primary.label、副文案取 plan.sub），三者都缺才用到下面这份。
  // 兜底也必须诚实 —— 主进程判定拿不到时，本页唯一真能做的事就是「重新检测」（fixPane）。
  pluginFailed: {
    title: '服务因插件启动失败',
    sub: '当前 Profile 里有插件加载失败，服务因此起不来。',
    btn: '重新检测',
  },
  settingsInvalid: {
    title: 'DSH 设置文件解析失败',
    sub: '设置文件无法解析，服务因此起不来。',
    btn: '重新检测',
  },
  patchInvalid: {
    title: 'Profile 补丁层解析失败',
    sub: 'Profile 的配置补丁无法解析，服务因此起不来。',
    btn: '重新检测',
  },
  envMissing: {
    title: '运行环境未就绪',
    sub: '启动器还没有可用的 dsh 运行环境，服务无法启动。',
    btn: '重新检测',
  },
  bootUnknown: {
    title: '服务启动失败',
    // ★ 这句兜底必须对**两种事实**同时成立：服务有输出但 DSHL 认不出、和服务压根没输出。
    //   旧文案写死「服务没有输出可识别的错误。」—— 真机实测里日志明明白白有
    //   `SyntaxError: Unexpected token '}'`，用户拿着日志一对照就发现界面在撒谎。
    //   到底属于哪一种，由下面的 detail 行回答（有原文就摆出来，没有就是不吭声退的）。
    sub: 'DSHL 认不出这次启动失败的原因。',
    btn: '重新检测',
  },
}
const triedAuth = reason === 'auth' && q.get('tried') === '1'
const t = (triedAuth ? TEXTS.authRestart : TEXTS[reason]) || TEXTS.start
const subEl = document.getElementById('sub')
const sub2El = document.getElementById('sub2')
const btnEl = document.getElementById('btnReload')
document.getElementById('title').textContent = (plan && plan.title) || t.title
subEl.textContent = t.sub
btnEl.textContent = planLabel || t.btn

const btnAlt = document.getElementById('btnSecondary')
if (triedAuth && t.alt) {
  btnAlt.textContent = t.alt
  btnAlt.classList.remove('hidden')
}
// 有恢复动作时同时给出「重新检测」：修完（或不想动插件）之后，用户总得有一条不依赖任何判定的退路。
// 它走的是既有的 fixPane，不需要新权限。
if (planAction) {
  btnAlt.textContent = '重新检测'
  btnAlt.classList.remove('hidden')
}
// 导航入口抢次按钮位：插件类失败时"去清单里一次看完"比"再检测一次"有用得多
//（失败页只能处理一个包，而清单是整份 Profile）。两者共用同一个按钮位 —— 状态页只留两个按钮，
// 免得异常页变成一排操作。清单页自己有重启入口，所以不冲突。
if (planEntry) {
  btnAlt.textContent = planEntry.label
  btnAlt.classList.remove('hidden')
  btnAlt.title = '打开控制台，查看当前 Profile 里的全部插件并逐个停用/启用/卸载'
}
if (reason === 'failed' || reason === 'offline' || reason === 'auth' || plan || PLAN_REASONS.has(reason)) document.body.classList.add('failed')

// 端口冲突页：detail 展示冲突原因；suggest 有值 → 一键换端口启动；
// 无值（附近端口全被占）→ 就地重新探测端口并重试启动。
// 按钮文案必须等于真实动作：这里以前写「打开 DSHL 控制台（更换端口）」，点下去发的却是 fixPane（重载本页），说的和做的不是一回事。
const detail = (q.get('detail') || '').slice(0, 500)
const suggest = q.get('suggest') || ''
if (reason === 'blocked') {
  subEl.textContent = detail || t.sub
  btnEl.textContent = suggest ? `换到端口 ${suggest} 并启动` : '重新检测端口并重试'
  document.body.classList.add('failed')
}

// ---------- 步骤进度（主进程在真实检查点推 loading:progress） ----------
// 只负责"第几步/共几步 + 已等待秒数"这行文字：进度条保持循环动画（不按步数画死宽度）。
// 没数据 / reason 不匹配（未启动、端口冲突、页面失败、凭据页）→ 不显示步骤行。
const stepEl = document.getElementById('step')
const phaseEl = document.getElementById('phase')
const baseSub = (plan && plan.sub) ? plan.sub : t.sub
const baseSub2 = t.sub2 || '' // 可选的第二行（见 TEXTS.restartManual）
let progressData = null
let tickTimer = null
let revealTimer = null
let lastProgressSig = ''

// 文案渲染：单行状态照旧写进 #sub；有第二行的状态把它挂在 #sub2。
// 「（已等待 N 秒）」永远跟在最后一行后面 —— 不给两行各挂一个，也不让它跑回第一行。
function renderSub(suffix) {
  const tail = suffix || ''
  subEl.textContent = baseSub + (baseSub2 ? '' : tail)
  if (!sub2El) return
  sub2El.textContent = baseSub2 ? baseSub2 + tail : ''
  sub2El.classList.toggle('hidden', !baseSub2)
}
if (reason !== 'blocked') renderSub('')

// 当前环节行：转述服务进程自己刚打印的那条日志（主进程已清洗/脱敏，页面只做展示）。
// 超过 3 秒没有新日志就标注"（N 秒前）"——不把已经过去的事说成"正在执行"。
function renderPhase() {
  if (!phaseEl) return
  if (!progressData) { phaseEl.textContent = ''; phaseEl.classList.add('hidden'); return }
  const line = String(progressData.phase || '')
  if (line) {
    const ago = progressData.phaseAt ? Math.round((Date.now() - progressData.phaseAt) / 1000) : 0
    // 前缀必须跟着**来源**走：装插件那一行是启动器自己写的，冒充"服务进程日志"就是撒谎
    // （那时候服务已经停了，不可能有服务日志）。
    const prefix = progressData.phaseFrom === 'launcher' ? '当前：' : '服务进程日志：'
    phaseEl.textContent = prefix + line + (ago >= 3 ? '（' + ago + ' 秒前）' : '')
  } else {
    // 插件批次里服务是停着的，"暂无输出"会被读成"卡住了"；这里说的是真实状态：在准备装插件。
    phaseEl.textContent = progressData.reason === 'plugin' ? '正在准备插件安装…' : (progressData.phaseFallback || '')
  }
  phaseEl.classList.toggle('hidden', !phaseEl.textContent)
}

function tickElapsed() {
  if (!progressData || !subEl) return
  const sec = Math.max(0, Math.round((Date.now() - progressData.startedAt) / 1000))
  renderSub('（已等待 ' + sec + ' 秒）')
  renderPhase()
}

function renderProgress(p) {
  if (!p || p.reason !== reason || !p.total) {
    progressData = null
    if (stepEl) stepEl.classList.add('hidden')
    if (phaseEl) { phaseEl.textContent = ''; phaseEl.classList.add('hidden') }
    if (subEl && reason !== 'blocked') renderSub('')
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null }
    return
  }
  progressData = p
  const sig = String(p.step || '') + '|' + String(p.phaseAt || '') + '|' + String(p.phase || '')
  if (sig !== lastProgressSig) {
    lastProgressSig = sig
    if (revealMs > 0) armRevealTimer()
  }
  if (stepEl) {
    stepEl.textContent = '第 ' + p.step + '/' + p.total + ' 步 · ' + p.label
    stepEl.classList.remove('hidden')
  }
  tickElapsed()
  if (!tickTimer) tickTimer = setInterval(tickElapsed, 1000)
}

// 动作按钮的出场时机：需要用户介入的状态（未启动 / 端口被占用 / 页面加载失败 / 凭据失效）立刻给按钮；
// 纯"进行中"的状态（启动 / 重启 / 更新 / 插件变更 / 回退）先不给 —— 主进程就绪后会自动把说明页换成真实页面，
// 提前摆一个「重新加载」只会让人以为必须手点。超过阈值还停在说明页（说明卡住了）才放出兜底按钮 + 提示。
const BUSY_REVEAL_MS = { start: 25000, restart: 25000, restartManual: 25000, plugin: 120000, recovery: 25000, update: 90000, authWait: 15000 }
const revealMs = BUSY_REVEAL_MS[reason] || 0
const hintEl = document.getElementById('hint')

function armRevealTimer() {
  if (revealMs <= 0) return
  if (revealTimer) clearTimeout(revealTimer)
  revealTimer = setTimeout(() => {
    btnEl.classList.remove('hidden')
    if (hintEl) {
      const waitedSec = (progressData && progressData.startedAt)
        ? Math.max(1, Math.round((Date.now() - progressData.startedAt) / 1000))
        : Math.round(revealMs / 1000)
      hintEl.textContent = `已等待 ${waitedSec} 秒仍未就绪：可以手动重试一次（不会打断后台启动）。`
      hintEl.classList.remove('hidden')
    }
  }, revealMs)
}

// 恢复界面：把"为什么没有动作"（blocked）或原始报错摆出来。
// 按需降噪 —— 有 blocked 时只讲 blocked（它才是可行动的）；原文单独一行只在 plan **主动给了**
// detail 时才出现（plugin 场景在有动作时会给空串，所以那里不会多出这一行）。
// ★ 别把 detail 只在"没有动作"时才显示：实测 kind=unknown 时页面上写着"没有输出错误"，
//   而原文 `SyntaxError: Unexpected token '}'` 就在手边 —— 那正是最需要摆出来的一行。
// ★ 兜底路径（主进程没下发 plan）同样要摆原文。这条路径以前一个字都不显示，
//   只留一句被写死的"认不出/没输出"，是全页最误导的组合；detail 本来就单独传了（上面 148 行）。
if (plan) {
  if (plan.detail) subEl.title = String(plan.detail)
  const note = plan.blocked || (plan.detail ? '原始报错：' + plan.detail : '')
  if (note && hintEl) {
    hintEl.textContent = note
    hintEl.classList.remove('hidden')
  }
} else if (detail && reason !== 'blocked') {
  subEl.title = detail // blocked 已把它当副文案显示了，不重复
  if (hintEl) {
    hintEl.textContent = '原始报错：' + detail
    hintEl.classList.remove('hidden')
  }
}

if (revealMs > 0) {
  btnEl.classList.add('hidden')
  armRevealTimer()
}
document.getElementById('btnReload').addEventListener('click', async () => {
  // 有主进程判定时，按钮发的就是它承诺的那个动作本身（文案来自同一个 plan.primary.label）。
  // 目标（哪个插件 / 哪个槽位）不在页面里，由主进程从账本现算，页面只传 id。
  if (planAction) {
    btnEl.disabled = true
    try {
      const r = JSON.parse(await window.browserBridge.send('repairBoot', { action: planAction }) || '{}')
      // 取消（用户在原生确认框里点了「取消」）不改任何东西，也不刷新本页 —— 保持原位即可。
      if (r.cancelled) {
        // 取消不是失败：页面不会刷新，必须把主按钮恢复可点，否则用户永久卡在这一屏。
        btnEl.disabled = false
        try { btnEl.focus() } catch (e) { /* noop */ }
      } else if (!r.ok) {
        if (hintEl) {
          hintEl.textContent = '没能完成：' + (r.error || '未知原因')
          hintEl.classList.remove('hidden')
        }
        btnEl.disabled = false
      }
    } catch (e) {
      btnEl.disabled = false
    }
    return
  }
  const origText = btnEl.textContent
  btnEl.disabled = true
  btnEl.textContent = '处理中…'
  const restoreBtn = () => {
    btnEl.disabled = false
    btnEl.textContent = origText
  }
  const fallbackTimer = setTimeout(restoreBtn, 8000)
  try {
    // blocked 且没有建议端口时走 fixPane：主进程会重新探测端口 → 重试启动 → 按最新状态刷新本页
    if (reason === 'blocked' && suggest) window.browserBridge.send('blockSwitch', { port: Number(suggest) })
    else if (triedAuth) window.browserBridge.send('authRestart', { id: pane })
    else window.browserBridge.send('fixPane', { id: pane })
  } catch (e) {
    clearTimeout(fallbackTimer)
    restoreBtn()
  }
})
btnAlt.addEventListener('click', () => {
  // 导航入口优先：它就是按钮上写的那件事（把控制台切到那一页），不改任何状态。
  if (planEntry) {
    try { window.browserBridge.send('openConsole', { page: planEntry.page }) } catch (e) { /* 桥未就绪忽略 */ }
    return
  }
  try { window.browserBridge.send('fixPane', { id: pane }) } catch (e) { /* 桥未就绪忽略 */ }
})

// 步骤进度订阅：主进程推、本页按自己的 reason 过滤（桥不支持时静默）
try { window.browserBridge.onLoadingProgress(renderProgress) } catch (e) { /* 桥未就绪忽略 */ }
