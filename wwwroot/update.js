// update.js — DSHL 更新窗口渲染。
//
// 数据来源全部走更新窗口专用 dshBridge：
//   - 主进程推送：onUpdate → { launcher, dsh }
//   - 首帧兜底：cmd('updaterGetState') / cmd('getState')，避免推送到达前空白
//   - 动作：cmd('updaterCheck' | 'updaterInstall' | 'dshCheckNow' | 'dshUpdateNow')
//   - 更新内容：cmd('changelogGet') 走主进程（changelog.js → GitHub Releases，带缓存）
//   - 所有 cmd 都走 update:cmd；此窗口不属于 dsh:cmd 的 console/shell 信任域
//
// 版本与更新动作的口径与「通用」页那两行完全一致：启动器负责 DSHL 自身，DSH 更新全手动。
'use strict'

const $ = (id) => document.getElementById(id)

// 更新内容：由主进程 changelog.js 从 GitHub Releases 取（渲染层是 file:// 页面，直连 API 会被 CORS/UA 挡掉）
const MAX_VERSIONS = 30

// 动作进行中时抑制状态回跳（下载进度推送会让状态在 downloading 间抖动）
const busy = { launcher: false, dsh: false }
const released = { launcher: false }
let lastLauncherState = null
let lastDshState = null
let hasLivePush = false

/** 更新窗口的所有命令都走独立通道 update:cmd；主进程只放行该窗口需要的一组动作。 */
async function cmd(name, value) {
  try {
    const result = await window.dshBridge.upd(name, value)
    return result ? JSON.parse(result) : null
  } catch (err) {
    console.error('[update] update-bridge error:', err)
    return null
  }
}
const cmdUpd = cmd

// ---------- 主题：跟随 DSH / 控制台解析出的明暗（主进程经 ?theme= 与状态推送下发） ----------
// 不能回落 prefers-color-scheme：Windows 深色 + DSH 浅色时，更新窗口会和主窗口底色脱节。
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light')
}
try {
  applyTheme(new URLSearchParams(location.search).get('theme'))
} catch { applyTheme('light') }

// ---------- 版本行 ----------

const LAUNCHER_STATUS = {
  checking: '检查中…',
  downloading: '下载中',
  downloaded: '已下载',
  'up-to-date': '已是最新',
  error: '检查失败',
  dev: '开发模式（不检查更新）',
  idle: '未检查',
}

const DSH_STATUS = {
  checking: '检查中…',
  available: '有新版本',
  updating: '更新中…',
  updated: '已更新',
  'up-to-date': '已是最新',
  error: '检查/更新失败',
  idle: '未检查',
}

/**
 * 点击闩锁是否该释放（纯函数，便于测试钉住「主进程报出终态就必须释放」这条不变式）。
 *
 * busy.dsh 是渲染进程本地的「我刚在这里点了更新」标记，只负责盖住「点击 → 主进程把状态置为
 * updating」之间那一小段空档。它必须由主进程报出的状态收尾：成功是 updated、失败是 error，
 * 而旧写法只在「available 且带错误」时释放 —— 成功与失败两种收场都会永远停在「更新中…」，
 * 一直到窗口重开为止（2026-09-17 实测：更新已完成、服务已重启，行内仍显示更新中）。
 * 只有 updating（确实在进行中）与 available（点击后可能先到的一条旧状态）不释放。
 */
function dshBusyRelease(input) {
  const src = input || {}
  if (src.busy !== true) return false
  if (src.status === 'updating') return false
  if (src.status === 'available') return !!src.error
  return true
}

function renderVersion(el, current, latest, pending) {
  el.textContent = current ? 'v' + current : '-'
  const shown = latest && latest !== current
  if (!shown) return
  const span = document.createElement('span')
  span.className = 'upd-new' + (pending ? ' upd-new-pending' : '')
  span.textContent = (pending ? '→ v' : '，可更新到 v') + latest
  el.appendChild(span)
}

function renderLauncher(state) {
  const s = state || {}
  lastLauncherState = s
  const status = s.status || 'idle'
  if (busy.launcher && ((status !== 'downloading' && status !== 'downloaded') || s.error)) busy.launcher = false
  if (status === 'downloaded' && s.latest) released.launcher = true
  if (busy.launcher && status === 'downloading') released.launcher = false

  renderVersion($('updLauncherVersion'), s.current, (released.launcher || status === 'downloading') ? s.latest : '', status === 'downloading')

  const box = $('updLauncherActions')
  box.textContent = ''

  if (busy.launcher) {
    const note = document.createElement('span')
    note.className = 'upd-note'
    note.textContent = status === 'downloading' ? `下载中 ${s.percent || 0}%…` : '正在安装…'
    box.appendChild(note)
    return
  }

  if (status === 'downloaded' && s.latest) {
    const btn = document.createElement('button')
    btn.className = 'upd-btn primary'
    btn.textContent = s.error ? `重试更新到 v${s.latest}` : `更新到 v${s.latest}`
    btn.addEventListener('click', async () => {
      released.launcher = false
      busy.launcher = true
      btn.disabled = true
      btn.textContent = '正在安装…'
      const res = await cmd('updaterInstall')
      if (res && res.ok === false) {
        busy.launcher = false
        renderLauncher(lastLauncherState)
      }
    })
    box.appendChild(btn)
    if (s.error) {
      const note = document.createElement('span')
      note.className = 'upd-note'
      note.textContent = '更新已暂停'
      note.title = s.error
      box.appendChild(note)
    }
    return
  }

  if (status === 'downloading') {
    const note = document.createElement('span')
    note.className = 'upd-note'
    note.textContent = `下载中 ${s.percent || 0}%…`
    box.appendChild(note)
    return
  }

  const note = document.createElement('span')
  const tone = (status === 'up-to-date' || status === 'dev') ? ' upd-note ok' : ' upd-note'
  note.className = tone.trim()
  note.textContent = LAUNCHER_STATUS[status] || LAUNCHER_STATUS.idle
  box.appendChild(note)
  if (status === 'error') {
    // 失败原因与「手动下载」指引放 tooltip（这一行只放状态词，长文案会撑破布局）；
    // 旁边补一颗按钮：自动更新失败时这是唯一能执行的出路。
    note.title = [s.error, s.errorHint].filter(Boolean).join('\n')
    const btn = document.createElement('button')
    btn.className = 'upd-btn'
    btn.textContent = '手动下载'
    btn.title = '在浏览器打开发布页，手动下载安装包'
    btn.addEventListener('click', () => { void cmd('openLauncherDownload') })
    box.appendChild(btn)
  }
}

// 一次点击的更新入口：先只读预检，需要 Node 时把升级并进同一次确认。
// 更新窗口没有运行环境页，确认后启动串行流程并关窗切到控制台环境页看 Node 进度。
async function startDshUpdateSmart() {
  let pre = null
  try { pre = await cmd('dshUpdatePreflight') } catch { pre = null }
  if (pre && pre.ok === true && pre.needsNode) {
    if (!pre.canUpgrade) {
      window.alert('需要 Node.js ' + (pre.targetMajor || 26) + ' LTS：'
        + (pre.error || '本机 Node 由其他方式管理，请先用它的方式升级后再试'))
      return false
    }
    const major = pre.targetMajor || 26
    const ok = window.confirm(`先升级 Node.js 到 ${major} LTS，再更新 DSH？\n\n`
      + `更新到 v${pre.latest || '新版本'} 需要 Node.js ${major} LTS`
      + (pre.engines ? `（目标版本要求 ${pre.engines}）` : '')
      + `，本机是 v${pre.nodeVersion || '未知'}。\n\n`
      + `将先升级 Node.js${pre.upgradeMode === 'msi' ? '（需要一次管理员授权）' : '（免管理员授权）'}，完成后自动继续更新 DSH。`
      + 'DSH 更新会重启服务，进行中的对话会中断；若 Node 升级失败，当前 DSH 不会被改动。')
    if (!ok) return false
    const r = await cmd('dshUpdateWithNode')
    if (!r || r.ok === false) {
      window.alert('无法开始升级：' + ((r && r.error) || '无响应，请查看日志'))
      return false
    }
    if (r.direct) return true // 预检后 Node 已达标：直接更新 DSH，留在本窗口看进度
    void cmd('openEnvPage')
    return true
  }
  await cmd('dshUpdateNow')
  return true
}

function renderDsh(state) {
  const s = state || {}
  lastDshState = s
  const status = s.status || 'idle'
  // 进度块独立于版本行的按钮分支：renderDsh 在 updating 分支会提前 return，
  // 所以必须在入口先画，否则"更新中"永远看不到步骤与已用时间。
  renderDshProgress(s)
  if (dshBusyRelease({ busy: busy.dsh, status, error: s.error })) busy.dsh = false

  // 目标版本的安装树已被证明跑不起来（主进程预装探测的结论）：不画"可更新到 vX"，
  // 也不给更新按钮 —— 否则界面就承诺了一个必然失败、还会把服务切坏的动作。
  const broken = s.targetBroken === true
  renderVersion($('updDshVersion'), s.current, status === 'available' && !broken ? s.latest : '', status === 'updating')

  const box = $('updDshActions')
  box.textContent = ''

  if (busy.dsh || status === 'updating') {
    const note = document.createElement('span')
    note.className = 'upd-note'
    note.textContent = '更新中…'
    box.appendChild(note)
    return
  }

  if (status === 'available' && broken) {
    const note = document.createElement('span')
    note.className = 'upd-note'
    note.textContent = s.latest ? `v${s.latest} 的安装包当前不可用` : '新版本安装包当前不可用'
    // 具体原因（官方包自身依赖不匹配）放 tooltip：这一行只放结论，长错误会撑破布局
    note.title = s.targetBrokenDetail
      ? '这个版本的安装包在本机无法运行：' + s.targetBrokenDetail
        + '\n可能是该版本发布包有问题，也可能是本次安装不完整；禁用或卸载插件无效。可稍后重试检查更新。'
      : '这个版本的安装包在本机无法运行（依赖导出缺失）。可能是该版本发布包有问题，也可能是本次安装不完整；'
        + '禁用或卸载插件无效。可稍后重试检查更新。'
    box.appendChild(note)
    return
  }

  if (status === 'available' && s.latest && s.kind === 'source') {
    const note = document.createElement('span')
    note.className = 'upd-note'
    note.textContent = '源码安装，需手动更新'
    note.title = '当前 DSH 以源码形态运行，请到源码仓库拉取代码并构建更新'
    box.appendChild(note)
    return
  }

  if (status === 'available' && s.latest) {
    const btn = document.createElement('button')
    btn.className = 'upd-btn primary'
    btn.textContent = `更新到 v${s.latest}`
    btn.addEventListener('click', async () => {
      busy.dsh = true
      btn.disabled = true
      btn.textContent = '正在更新…'
      const started = await startDshUpdateSmart()
      if (started === false) {
        busy.dsh = false
        renderDsh(lastDshState)
      }
    })
    box.appendChild(btn)
    // 耗时口径按实测给，并区分"预装就绪"与"还得现装"：两者差 4 倍左右，混着说用户没法预期
    const hint = document.createElement('span')
    hint.className = 'upd-note'
    hint.textContent = s.staged
      ? '已预装就绪，约 15 秒'
      : s.prewarmed
        ? '依赖已缓存，约 1 分钟'
        : '约 1-2 分钟'
    box.appendChild(hint)
    return
  }

  const note = document.createElement('span')
  note.className = 'upd-note' + ((status === 'up-to-date' || status === 'updated') ? ' ok' : '')
  note.textContent = (status === 'error' && s.nodeBlocked) ? '需先升级 Node.js' : (DSH_STATUS[status] || DSH_STATUS.idle)
  // 失败原因按需降级到 tooltip：行内只放状态词，原因一长就会撑破这一行
  if (s.error) note.title = s.error
  box.appendChild(note)
}

// ---------- DSH 更新进度（更新窗口） ----------
// 与控制台同一口径：第几步 / 共几步 + 已用时间 + 当前动作，不伪造百分比。
let updDshTimer = null
function stopUpdDshTimer() { if (updDshTimer) { clearInterval(updDshTimer); updDshTimer = null } }
function fmtUpdElapsed(ms) {
  const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
  if (sec < 60) return `${sec} 秒`
  return `${Math.floor(sec / 60)} 分 ${String(sec % 60).padStart(2, '0')} 秒`
}
function renderDshProgress(s) {
  const box = $('updDshProgress')
  if (!box) return
  const status = s ? s.status : 'idle'
  stopUpdDshTimer()

  if (status === 'updating') {
    box.classList.remove('hidden')
    box.textContent = ''
    const startedAt = Number(s.startedAt) || Date.now()
    const head = document.createElement('div'); head.className = 'upd-p-head'
    const phase = document.createElement('span'); phase.className = 'upd-p-phase'
    phase.textContent = s.phase || '更新中…'
    const elapsed = document.createElement('span'); elapsed.className = 'upd-p-elapsed'
    const tick = () => { elapsed.textContent = '已用 ' + fmtUpdElapsed(Date.now() - startedAt) }
    tick()
    head.appendChild(phase); head.appendChild(elapsed); box.appendChild(head)

    const count = Math.max(1, Number(s.phaseCount) || 5)
    const idx = Math.min(count - 1, Math.max(0, Number(s.phaseIndex) || 0))
    const steps = document.createElement('div'); steps.className = 'upd-p-steps'
    for (let i = 0; i < count; i++) {
      const seg = document.createElement('span')
      seg.className = 'upd-p-step ' + (i < idx ? 'done' : i === idx ? 'current' : '')
      steps.appendChild(seg)
    }
    box.appendChild(steps)
    if (s.phaseDetail) {
      const detail = document.createElement('div'); detail.className = 'upd-p-detail'
      detail.textContent = s.phaseDetail
      box.appendChild(detail)
    }
    updDshTimer = setInterval(() => {
      if (box.classList.contains('hidden')) { stopUpdDshTimer(); return }
      tick()
    }, 1000)
    return
  }

  if (status === 'error' && s && s.error) {
    box.classList.remove('hidden')
    box.textContent = ''
    const head = document.createElement('div'); head.className = 'upd-p-head'
    const title = document.createElement('span'); title.className = 'upd-p-phase'
    title.textContent = (s.phaseDetail && s.phaseDetail === s.error) ? '更新未完成' : '检查/更新未完成'
    head.appendChild(title); box.appendChild(head)
    const err = document.createElement('div'); err.className = 'upd-p-error'
    err.textContent = s.error
    box.appendChild(err)
    // 被 Node 版本拦下且环境页确实有升级入口：直接给"一步到位"的动作，
    // 确认后启动串行流程并关窗切到控制台环境页看 Node 进度；没有入口时不画按钮。
    if (s.nodeBlocked && s.nodeUpgradeAvailable) {
      const actions = document.createElement('div'); actions.className = 'upd-p-actions'
      const btn = document.createElement('button')
      btn.className = 'upd-btn primary'
      btn.textContent = '升级 Node 并更新 DSH'
      btn.title = '先升级 Node.js（免管理员授权），成功后自动继续更新 DSH'
      btn.addEventListener('click', async () => {
        btn.disabled = true
        btn.textContent = '正在开始…'
        const started = await startDshUpdateSmart()
        if (started === false) {
          btn.disabled = false
          btn.textContent = '升级 Node 并更新 DSH'
        }
      })
      actions.appendChild(btn)
      box.appendChild(actions)
    }
    return
  }

  box.classList.add('hidden')
  box.textContent = ''
}

/** 两者都有更新时的顺序建议：先更启动器（内含更稳的 DSH 更新链路），再更 DSH。 */
function renderOrderHint(state) {
  const el = $('updOrderHint')
  const lu = state && state.launcher
  const du = state && state.dsh
  const launcherPending = !!(lu && lu.latest && (lu.status === 'downloading' || lu.status === 'downloaded'))
  const dshPending = !!(du && du.latest && du.status === 'available' && du.targetBroken !== true && du.kind !== 'source')
  if (!launcherPending || !dshPending) {
    el.classList.add('hidden')
    el.textContent = ''
    return
  }
  el.classList.remove('hidden')
  el.textContent = '建议先更新启动器：DSHL 负责 DSH 的更新与启动收尾，新版本可能包含更稳的更新链路；更新完启动器后再更新 DSH。'
}

function renderAll(state) {
  if (state && (state.theme === 'light' || state.theme === 'dark')) applyTheme(state.theme)
  renderLauncher(state.launcher)
  renderDsh(state.dsh)
  renderOrderHint(state)
}

// ---------- 更新内容（GitHub Releases） ----------

function renderInline(parent, text) {
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\[[^\]]+\]\([^)]+\))/g
  let last = 0
  let m = pattern.exec(text)
  while (m) {
    if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)))
    const token = m[0]
    if (token.startsWith('`')) {
      const code = document.createElement('code')
      code.textContent = token.slice(1, -1)
      parent.appendChild(code)
    } else if (token.startsWith('**')) {
      const strong = document.createElement('strong')
      strong.textContent = token.slice(2, -2)
      parent.appendChild(strong)
    } else {
      const link = token.match(/\[([^\]]+)\]\(([^)]+)\)/)
      if (link && /^https:\/\//i.test(link[2])) {
        const a = document.createElement('a')
        a.textContent = link[1]
        a.href = link[2]
        a.target = '_blank'
        a.rel = 'noreferrer noopener'
        parent.appendChild(a)
      } else {
        parent.appendChild(document.createTextNode(token))
      }
    }
    last = pattern.lastIndex
    m = pattern.exec(text)
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)))
}

/** 去掉正文开头的版本标题（Release 正文常以「## v1.3.1 — 2026-09-13」开头，
 *  而列表里已经画了自己的版本头 + 日期，重复一遍只是噪音）。 */
function stripLeadingVersionHeading(body) {
  const lines = String(body || '').split(/\r?\n/)
  let i = 0
  while (i < lines.length && !lines[i].trim()) i += 1
  if (i >= lines.length) return ''
  const first = lines[i].trim()
  // 只吃「纯版本标题」：## 开头、含 vX.Y.Z、整行不含其它说明文字
  if (/^#{1,6}\s+v?\d+\.\d+\.\d+[^\n]*$/iu.test(first)) {
    i += 1
    while (i < lines.length && (!lines[i].trim() || /^-{3,}$/u.test(lines[i].trim()))) i += 1
  }
  return lines.slice(i).join('\n')
}

/** Release 正文是受控 Markdown（约定：**分组** + "- 一条"）。这里按需渲染，
 *  用 document.createTextNode / createElement 构造，绝不使用 innerHTML。 */
function renderMarkdown(body) {
  const frag = document.createDocumentFragment()
  let list = null
  for (const raw of stripLeadingVersionHeading(body).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line) { list = null; continue }
    if (/^#{1,6}\s+/.test(line)) {
      list = null
      const p = document.createElement('p')
      const strong = document.createElement('strong')
      strong.textContent = line.replace(/^#{1,6}\s+/, '')
      p.appendChild(strong)
      frag.appendChild(p)
      continue
    }
    if (/^[-*]\s+/.test(line)) {
      if (!list) {
        list = document.createElement('ul')
        frag.appendChild(list)
      }
      const li = document.createElement('li')
      renderInline(li, line.replace(/^[-*]\s+/, ''))
      list.appendChild(li)
      continue
    }
    list = null
    const p = document.createElement('p')
    renderInline(p, line)
    frag.appendChild(p)
  }
  return frag
}

/** 主进程已归一化（version/date/body/url/prerelease）；这里兼容原始 Release 结构以便单测。 */
function releaseVersionOf(rel) {
  return String(rel.version || rel.tag_name || rel.name || '').replace(/^v/i, '').trim()
}

function formatDate(iso) {
  const d = new Date(iso)
  if (!iso || Number.isNaN(d.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function renderReleases(releases) {
  const box = $('updChangelog')
  box.textContent = ''
  if (!releases.length) {
    const empty = document.createElement('div')
    empty.className = 'upd-empty'
    empty.textContent = '还没有发布记录。'
    box.appendChild(empty)
    return
  }
  for (const rel of releases) {
    const item = document.createElement('article')
    item.className = 'upd-release'

    const head = document.createElement('div')
    head.className = 'upd-release-head'
    const ver = document.createElement('span')
    ver.className = 'upd-release-ver'
    ver.textContent = 'v' + releaseVersionOf(rel)
    head.appendChild(ver)
    if (rel.prerelease) {
      const tag = document.createElement('span')
      tag.className = 'upd-release-tag'
      tag.textContent = '预发布'
      head.appendChild(tag)
    }
    const date = document.createElement('span')
    date.className = 'upd-release-date'
    date.textContent = formatDate(rel.date || rel.published_at)
    head.appendChild(date)
    item.appendChild(head)

    const body = document.createElement('div')
    body.className = 'upd-release-body'
    const text = String(rel.body || '').trim()
    if (text) body.appendChild(renderMarkdown(text))
    else {
      const p = document.createElement('p')
      p.textContent = '（这个版本没有写更新说明）'
      body.appendChild(p)
    }
    item.appendChild(body)
    box.appendChild(item)
  }
}

let changelogLoaded = false
let changelogSeq = 0

async function loadChangelog(force) {
  if (changelogLoaded && !force) return
  const seq = ++changelogSeq
  const status = $('updChangelogStatus')
  status.textContent = '加载中…'
  status.title = '' // 上一次的失败理由不能留在 tooltip 上冒充这一次的
  try {
    const r = await cmdUpd('changelogGet', { force: !!force })
    if (seq !== changelogSeq) return
    if (!r || !r.ok) throw new Error((r && r.error) || '主进程未返回更新内容')
    const releases = (Array.isArray(r.releases) ? r.releases : []).slice(0, MAX_VERSIONS)
    changelogLoaded = true
    renderReleases(releases)
    const more = releases.length === MAX_VERSIONS ? `（只看最近 ${MAX_VERSIONS} 个版本）` : ''
    // 主进程用旧缓存兜底时如实说明，别让用户以为这就是最新列表。
    // 失败原因不占版面（行内只够放"刷新失败"），具体理由挂 tooltip —— 而"离线"是猜的，不能用它当理由。
    status.title = r.error || ''
    status.textContent = r.error
      ? `共 ${releases.length} 个版本（刷新失败，显示上次缓存）`
      : `共 ${releases.length} 个版本${more}`
  } catch (err) {
    if (seq !== changelogSeq) return
    const box = $('updChangelog')
    box.textContent = ''
    const empty = document.createElement('div')
    empty.className = 'upd-empty error'
    empty.textContent = '无法读取更新内容：' + ((err && err.message) || String(err))
    box.appendChild(empty)
    status.textContent = '读取失败：' + ((err && err.message) || String(err))
    const retry = document.createElement('button')
    retry.className = 'upd-btn'
    retry.textContent = '重试'
    retry.style.marginTop = '8px'
    retry.addEventListener('click', () => void loadChangelog(true))
    box.appendChild(retry)
  }
}

// ---------- 事件与启动 ----------

$('btnUpdRefresh').addEventListener('click', async () => {
  const btn = $('btnUpdRefresh')
  btn.disabled = true
  try {
    await cmd('updaterCheck')
    await cmd('dshCheckNow')
    await loadChangelog(true)
  } finally {
    btn.disabled = false
  }
})

window.dshBridge.onUpdate((json) => {
  try {
    const state = typeof json === 'string' ? JSON.parse(json) : json
    if (state) {
      hasLivePush = true
      renderAll(state)
    }
  } catch (err) {
    console.error('[update] onUpdate parse error:', err)
  }
})

// 首帧兜底：推送可能在本页加载完成前就发出去了（主进程有排队，这里再取一次做保险）
void (async () => {
  try {
    const launcher = await cmd('updaterGetState')
    const full = await cmd('getState')
    if (!hasLivePush) {
      const env = (full && full.env) || {}
      renderAll({
        theme: full && full.theme,
        launcher: launcher || {},
        dsh: Object.assign({}, (full && full.dshUpdate) || {}, {
          current: (env.dsh && env.dsh.version) || '',
        }),
      })
    }
  } catch (err) {
    // 首帧失败不能静默：把原因写进版本行，自检与用户都能看到
    console.error('[update] initial state failed:', err)
    const el = $('updLauncherVersion')
    if (el) el.textContent = '读取失败'
  }
  void loadChangelog(false)
})()