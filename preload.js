// preload.js — 渲染进程与主进程之间的最小桥（sandbox + contextIsolation 安全模型）
'use strict'

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('dshBridge', {
  // 命令信封：cmd('getState') → 状态 JSON 字符串；其余命令 → '{}'
  cmd: (name, value) => ipcRenderer.invoke('dsh:cmd', name, value),
  // 主进程状态推送（JSON 字符串）
  onState: (cb) => ipcRenderer.on('dsh:state', (_event, json) => { try { cb(json) } catch { /* noop */ } }),
  // 环境安装任务推送（JSON 字符串：{job, lines}）
  onEnv: (cb) => ipcRenderer.on('dsh:env', (_event, json) => { try { cb(json) } catch { /* noop */ } }),
  // 自动更新状态推送（JSON 字符串）
  onUpdater: (cb) => ipcRenderer.on('dsh:updater', (_event, json) => { try { cb(json) } catch { /* noop */ } }),
  // 更新窗口专用命令（走独立通道 update:cmd，只认 changelogGet）：与 dsh:cmd 的信任通道分开
  upd: (name, value) => ipcRenderer.invoke('update:cmd', name, value),  // 更新窗口状态推送（JSON 字符串：{launcher, dsh}）——「有更新」按钮打开的独立窗口专用
  onUpdate: (cb) => ipcRenderer.on('dsh:update', (_event, json) => { try { cb(json) } catch { /* noop */ } }),
  // 控制台定向跳页推送（JSON 字符串：{page}）——托盘「恢复…」等入口
  onConsolePage: (cb) => ipcRenderer.on('console:page', (_event, json) => { try { cb(json) } catch { /* noop */ } }),
  // 控制台重新可见 / 重新被看见（切回窗口、从 DSH 页切回控制台）：按当前页重新校准数据
  onConsoleVisibility: (cb) => ipcRenderer.on('console:visibility', (_event, json) => { try { cb(json) } catch { /* noop */ } }),
})


// ---------- 控制台标题栏主题：控制台可见时顶栏按控制台自己的主题/导航宽度来 ----------
// 控制台是独立 WebContentsView（自己的 data-theme 令牌和 --console-nav-w）。窗口壳若继续用 DSH 页面的
// 旧采样值就会错位；这里只读 computed style，把边界/颜色发给主进程（它只在 consoleIsOpen 时转发）。
function installConsoleThemeSampler() {
  try {
    if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return
    let last = ''
    let scheduled = false
    const read = () => {
      scheduled = false
      try {
        const root = document.documentElement
        const cs = getComputedStyle(root)
        const v = (name) => String(cs.getPropertyValue(name) || '').trim()
        const nav = document.getElementById('consoleNav')
        if (!nav) return
        const nr = nav.getBoundingClientRect()
        const ns = getComputedStyle(nav)
        const zoom = Number.parseFloat(root.style.zoom) || 1
        // 控制台用 CSS zoom：getComputedStyle().borderRightWidth 返回的是「未乘 zoom」的布局值，
        // 且 Chromium 会先按设备像素吸附（实测 1px 边框在 zoom 1.2 / dpr 1.5 下是 0.5556px），
        // 乘 zoom 后才是壳上实际渲染的 CSS 像素宽度（0.6667 → 正好 1 个物理像素）；
        // 不能用 offsetWidth−clientWidth：那是未吸附的标称 1px，乘 zoom 会变成 1.2px（比页面里的线粗 1 个像素）。
        const border = (Number.parseFloat(ns.borderRightWidth) || 0) * zoom
        const surface = v('--surface')
        const tokens = {
          '--dsw-specific-sidebar-fill': v('--bg'),
          '--dsw-alias-bg-base': surface,
          '--dsw-alias-border-l3': v('--border-mid'),
          '--dsw-alias-label-primary': v('--text-primary'),
          '--dsw-alias-label-secondary': v('--text-secondary'),
          '--dsw-alias-border-l1': v('--border-soft'),
          '--dsw-alias-interactive-bg-hover': v('--ghost-hover'),
          '--dsw-alias-bg-layer-1': v('--card'),
          '--dsw-alias-state-error-primary': v('--danger-text') || v('--danger'),
          '--dsw-radius-sm': v('--radius-sm'),
          '--dsw-radius-md': v('--radius-md'),
        }
        // getBoundingClientRect 已含 CSS zoom；webZoom 传 100 避免主进程再乘一次。
        const payload = JSON.stringify({
          tokens,
          sidebarWidth: Math.round(nr.right * 100) / 100,
          sidebarBorderWidth: Math.round(border * 100) / 100,
          sidebarCollapsed: false,
          modalOpen: false,
          layoutReady: true,
          pageBackground: surface,
          webZoom: 100,
        })
        if (payload === last) return
        last = payload
        ipcRenderer.send('dshl:console-theme', payload)
      } catch { /* noop */ }
    }
    const schedule = () => {
      if (scheduled) return
      scheduled = true
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(read)
      else setTimeout(read, 60)
    }
    const begin = () => {
      try {
        // 这个 preload 也挂在更新窗口（update.html）上：没有控制台导航就不是控制台页，不启动采样。
        const nav = document.getElementById('consoleNav')
        if (!nav) return
        if (typeof MutationObserver === 'function') {
          const ob = new MutationObserver(schedule)
          ob.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'style', 'class'] })
        }
        if (typeof ResizeObserver === 'function') new ResizeObserver(schedule).observe(nav)
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') window.addEventListener('resize', schedule)
        if (typeof setInterval === 'function') setInterval(schedule, 500)
        schedule()
      } catch { /* noop */ }
    }
    if (document.body) { begin(); return }
    if (typeof document.addEventListener === 'function') document.addEventListener('DOMContentLoaded', begin, { once: true })
  } catch { /* noop */ }
}
installConsoleThemeSampler()
