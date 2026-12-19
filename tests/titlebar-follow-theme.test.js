// tests/titlebar-follow-theme.test.js — 顶栏「跟随官方主题」的接线与行为护栏。
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n?/gu, '\n')
const main = read('main.js')
const preload = read('browser-preload.js')
const shellJs = read('ui-src/browser.js')
const shellCss = read('ui-src/browser.css')

test('标题栏主题接线：DSH preload 采样 → 主进程白名单转发 → 窗口壳 CSS 变量', () => {
  assert.match(preload, /--dsw-specific-sidebar-fill/, '采样器要读官方的 sidebar-fill / title-row token')
  assert.match(preload, /ipcRenderer\.send\('dshl:theme-tokens', json\)/, 'preload 要把采样值发给主进程')
  assert.match(main, /ipcMain\.on\('dshl:theme-tokens'/, '主进程要有主题 token 通道')
  assert.match(main, /if \(!isDshPageSender\(event\) && !isDshlLoadingPageSender\(event\)\) return/, '只接受本机 DSH 页 / 说明页的发送方')
  assert.match(main, /webWin\.webContents\.send\('dshl:theme-tokens'/, '主进程要转发给窗口壳（标题栏）')
  assert.match(preload, /onThemeTokens: \(cb\) => ipcRenderer\.on\('dshl:theme-tokens'/, 'browserBridge 要暴露只读的 onThemeTokens')
  assert.match(shellJs, /function applyDshThemeTokens\(json\)/, '窗口壳要把 token 应用到 :root 的 CSS 变量')
  assert.match(shellJs, /'--bg': '--dsw-specific-sidebar-fill'/, '顶栏底色要映射到官方 title-row 背景 token')
  assert.match(shellJs, /onThemeTokens\(applyDshThemeTokens\)/, '窗口壳要订阅主题 token')
  assert.match(main, /sanitizeDshThemeTokens/, '主进程要清洗白名单/长度，防任意 CSS 文本注入壳的 :root')
})

test('顶栏几何对齐官方：40px 高；按实测侧栏边界切色并延伸官方侧栏分割线', () => {
  assert.match(main, /const WEB_TAB_H = 40\b/, 'WEB_TAB_H 应与官方 Windows titlebar 的 40px 对齐')
  assert.match(shellCss, /#tabbar \{[\s\S]{0,260}?height: var\(--dshl-bar-h\);/, '#tabbar 高度 = 40px × 当前页面缩放（--dshl-bar-h）')
  assert.doesNotMatch(shellCss, /#tabbar \{[\s\S]{0,500}?border-bottom/, '官方标题条没有单独分隔线')
  assert.match(shellCss, /#divider \{[\s\S]{0,80}?top: var\(--dshl-bar-h\);/, '#divider 的 top 要跟标题栏高度一致（--dshl-bar-h）')
  assert.match(shellCss, /linear-gradient\(to right, var\(--bg\) 0 var\(--dshl-sidebar-width\), var\(--bg-main\)/, '顶栏左=侧栏色、右=主区色，在侧栏边界处切开')
  assert.match(shellCss, /#tabbar::after \{[\s\S]{0,320}?left: calc\(var\(--dshl-sidebar-width\) - var\(--dshl-sidebar-border-width\)\)/, '官方侧栏的竖分割线要延伸到标题栏顶，并从边界左侧画起')
  assert.match(shellCss, /--bg-main:/, '主区底色变量存在（官方 --dsw-alias-bg-base 的投影）')
  assert.match(preload, /_centerCol/, '侧栏边界从官方 AppFrame 的 centerCol.left 实测')
  assert.match(preload, /sidebarWidth/, '采样负载要带 sidebarWidth')
  assert.match(main, /--dsw-alias-bg-base/, '白名单要包含主区底色 token')
  assert.match(main, /--dsw-alias-border-l3/, '白名单要包含官方侧栏分割线 token')
  assert.match(preload, /borderRightWidth/, '要采官方 sidebarCol 的 border-right 宽度（对齐的关键）')
  assert.match(preload, /ResizeObserver/, '拖动侧栏要 RésizeObserver 即时跟，不能只等 500ms 轮询')
  assert.match(main, /sidebarBorderWidth/, '主进程要转发 sidebarBorderWidth')
})

function loadSanitizer() {
  const start = main.indexOf('const DSH_THEME_TOKEN_NAMES = [')
  const end = main.indexOf('\nfunction registerIpc()', start)
  assert.ok(start > 0 && end > start, '找不到主题 token 清洗函数块')
  return new Function(main.slice(start, end) + '\nreturn { DSH_THEME_TOKEN_NAMES, sanitizeDshThemeTokens }')()
}

test('主题 token 清洗：只收白名单里的短 CSS 值，拒绝注入 / 超长 / 非法 JSON；侧面宽度夹紧', () => {
  const { sanitizeDshThemeTokens } = loadSanitizer()
  const ok = sanitizeDshThemeTokens({
    sidebarWidth: 280,
    tokens: {
      '--dsw-specific-sidebar-fill': 'rgb(27, 27, 28)',
      '--dsw-alias-label-primary': 'rgb(249, 250, 251)',
      '--not-in-whitelist': 'red',
    },
  })
  assert.deepEqual(ok, {
    sidebarWidth: 280,
    sidebarBorderWidth: 0,
    sidebarCollapsed: false,
    modalOpen: false,
    layoutReady: true,
    pageBackground: '',
    dark: false,
    themeKnown: false,
    tokens: {
      '--dsw-specific-sidebar-fill': 'rgb(27, 27, 28)',
      '--dsw-alias-label-primary': 'rgb(249, 250, 251)',
    },
  }, '只保留白名单里的 token + 合法 sidebarWidth')
  assert.equal(sanitizeDshThemeTokens({ '--dsw-specific-sidebar-fill': 'red; position:fixed' }), null, '分号注入要拦掉')
  assert.equal(sanitizeDshThemeTokens({ '--dsw-specific-sidebar-fill': '{bad}' }), null)
  assert.equal(sanitizeDshThemeTokens({ '--dsw-specific-sidebar-fill': 'x'.repeat(200) }), null, '超长值要拦掉')
  assert.equal(sanitizeDshThemeTokens('not json'), null)
  assert.equal(sanitizeDshThemeTokens({ '--dsw-alias-label-primary': 123 }), null)
  assert.deepEqual(sanitizeDshThemeTokens(JSON.stringify({ '--dsw-alias-label-primary': 'rgb(1,2,3)' })),
    { sidebarWidth: 0, sidebarBorderWidth: 0, sidebarCollapsed: false, modalOpen: false, layoutReady: true, pageBackground: '', dark: false, themeKnown: false, tokens: { '--dsw-alias-label-primary': 'rgb(1,2,3)' } }, '旧的纯 token JSON 也要接受')
  assert.equal(sanitizeDshThemeTokens({ sidebarWidth: 280, dark: true, themeKnown: true }).themeKnown, true, 'themeKnown 只在显式 true 时透传')
  assert.equal(sanitizeDshThemeTokens({ sidebarWidth: 280, themeKnown: 'yes' }).themeKnown, false, '非布尔 themeKnown 不算')
  assert.equal(sanitizeDshThemeTokens({ sidebarWidth: 999999 }).sidebarWidth, 4000, 'sidebarWidth 要有上限')
  assert.equal(sanitizeDshThemeTokens({ sidebarWidth: 280.25, sidebarBorderWidth: 0.5 }).sidebarBorderWidth, 0.5, 'border 宽度要保留小数')
  assert.equal(sanitizeDshThemeTokens({ sidebarWidth: 280, sidebarCollapsed: true }).sidebarCollapsed, true, 'collapsed 是布尔')
  assert.equal(sanitizeDshThemeTokens({ sidebarWidth: -5 }), null, '负数宽度无效')
})

function loadApply() {
  const start = shellJs.indexOf('const DSH_THEME_VAR_MAP = {')
  assert.ok(start > 0, '找不到 DSH_THEME_VAR_MAP')
  const props = new Map()
  const classes = new Set()
  const attrs = new Map()
  let receive = null
  const windowStub = { browserBridge: { onThemeTokens: (cb) => { receive = cb } } }
  const documentStub = {
    documentElement: {
      style: {
        setProperty: (name, value) => { props.set(name, value) },
        removeProperty: (name) => { props.delete(name) },
      },
      setAttribute: (name, value) => { attrs.set(name, value) },
      classList: {
        add: (name) => { classes.add(name) },
        remove: (name) => { classes.delete(name) },
        contains: (name) => classes.has(name),
      },
    },
  }
  new Function('window', 'document', shellJs.slice(start))(windowStub, documentStub)
  assert.equal(typeof receive, 'function', '窗口壳要订阅 onThemeTokens')
  return { props, classes, attrs, receive }
}

test('窗口壳应用主题 payload：暗色主区/侧栏色分开、侧栏边界与分割线；丢 token 时回退默认', () => {
  const { props, classes, attrs, receive } = loadApply()
  receive(JSON.stringify({
    sidebarWidth: 280,
    sidebarBorderWidth: 0.6,
    tokens: {
      '--dsw-specific-sidebar-fill': 'rgb(27, 27, 28)',
      '--dsw-alias-bg-base': 'rgb(21, 21, 23)',
      '--dsw-alias-border-l3': 'rgba(255, 255, 255, 0.16)',
      '--dsw-alias-label-primary': 'rgb(249, 250, 251)',
      '--dsw-alias-label-secondary': 'rgb(200, 201, 203)',
      '--dsw-alias-border-l1': 'rgba(255, 255, 255, 0.06)',
      '--dsw-alias-interactive-bg-hover': 'rgba(255, 255, 255, 0.08)',
      '--dsw-alias-bg-layer-1': 'rgb(40, 40, 42)',
      '--dsw-alias-state-error-primary': 'rgb(242, 90, 90)',
    },
  }))
  assert.equal(props.get('--bg'), 'rgb(27, 27, 28)', '暗色顶栏要用官方 sidebar-fill（#1B1B1C）而不是旧的 #353536')
  assert.equal(props.get('--bg-main'), 'rgb(21, 21, 23)', '标题栏右侧/主区要用官方 bg-base (#151517)——和侧栏色不一样')
  assert.equal(props.get('--sidebar-divider'), 'rgba(255, 255, 255, 0.16)', '分割线要用官方 border-l3')
  assert.equal(props.get('--dshl-sidebar-width'), '280px', '侧栏边界 x 来自官方 centerCol.left 实测')
  assert.equal(props.get('--dshl-sidebar-border-width'), '0.6px', '线宽跟官方 border-right 一致（且已乘 webZoom）')
  assert.ok(classes.has('dshl-sidebar-measured'), '有实测宽度后才启用切色/分割线')
  assert.equal(props.get('--text-primary'), 'rgb(249, 250, 251)')
  assert.equal(props.get('--ghost-hover'), 'rgba(255, 255, 255, 0.08)')
  assert.equal(props.get('--danger'), 'rgb(242, 90, 90)')
  receive(JSON.stringify({ sidebarWidth: 0, tokens: { '--dsw-alias-label-primary': 'rgb(1, 2, 3)' } }))
  assert.equal(props.get('--bg'), undefined, 'token 缺失要移除覆盖、退回 browser.css 的默认值')
  assert.equal(props.get('--dshl-sidebar-width'), undefined, '没有宽度要撤掉切色')
  assert.equal(props.get('--dshl-sidebar-border-width'), undefined, '没有 border 宽度要撤掉覆盖')
  assert.ok(!classes.has('dshl-sidebar-measured'))
  assert.equal(props.get('--text-primary'), 'rgb(1, 2, 3)')
  receive(JSON.stringify({ sidebarWidth: 0, tokens: {}, layoutReady: false, pageBackground: 'rgb(53, 53, 54)', theme: 'dark' }))
  assert.equal(attrs.get('data-dshl-theme'), 'dark', '说明页无 token 时 payload.theme 也要切换静态兜底配色')
  assert.equal(props.get('--bg'), undefined)
})

function samplerHarness(protocol = 'http:', initialSidebarWidth = 280, opts = {}) {
  const start = preload.indexOf('const THEME_TOKEN_NAMES = [')
  assert.ok(start > 0, '找不到主题采样器')
  const sent = []
  let sidebarWidth = initialSidebarWidth
  const values = {
    '--dsw-specific-sidebar-fill': 'rgb(249, 250, 251)',
    '--dsw-alias-label-primary': 'rgb(15, 17, 21)',
  }
  let observer = null
  let resizeCb = null
  let sidebarCollapsed = false
  class FakeMutationObserver { constructor(cb) { observer = cb } observe() {} disconnect() {} }
  class FakeResizeObserver { constructor(cb) { resizeCb = cb } observe() {} disconnect() {} }
  const ctx = {
    window: { addEventListener: () => {} },
    document: {
      body: opts.body || {}, documentElement: opts.documentElement || {}, head: {}, readyState: 'complete',
      querySelector: (sel) => sel.includes('_centerCol')
        ? { getBoundingClientRect: () => ({ left: sidebarWidth }) }
        : sel.includes('_sidebarCol') ? {}
          : sel.includes('data-sidebar-collapsed') ? (sidebarCollapsed ? {} : null) : null,
    },
    getComputedStyle: () => ({ getPropertyValue: (name) => values[name] || '', borderRightWidth: '0.5px' }),
    location: { protocol, pathname: opts.pathname },
    MutationObserver: FakeMutationObserver,
    ResizeObserver: FakeResizeObserver,
    matchMedia: () => ({ addEventListener: () => {}, matches: opts.matchMediaDark === true }),
    requestAnimationFrame: (fn) => { fn(); return 1 },
    setTimeout,
    setInterval: () => 0,
    ipcRenderer: { send: (channel, json) => { sent.push({ channel, json }) } },
  }
  const names = Object.keys(ctx)
  new Function(...names, preload.slice(start))(...names.map((k) => ctx[k]))
  return { sent, values, setSidebarWidth: (w) => { sidebarWidth = w }, setSidebarCollapsed: (b) => { sidebarCollapsed = b }, fireMutation: () => observer && observer(), fireResize: () => resizeCb && resizeCb() }
}

test('主题采样器：只读 getComputedStyle 的官方 token + 侧栏边界；变化会重新发送；file:// 不采样', () => {
  const h = samplerHarness()
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].channel, 'dshl:theme-tokens')
  const first = JSON.parse(h.sent[0].json)
  assert.equal(first.tokens['--dsw-specific-sidebar-fill'], 'rgb(249, 250, 251)')
  assert.equal(first.tokens['--dsw-alias-label-primary'], 'rgb(15, 17, 21)')
  assert.equal(first.sidebarWidth, 280, '要带官方 centerCol.left 的实测宽度')
  assert.equal(first.sidebarBorderWidth, 0.5, '要带官方 sidebarCol border-right 的宽度')
  assert.ok(Object.keys(first.tokens).every((k) => k.startsWith('--dsw-')), '只上报白名单 token')
  h.values['--dsw-specific-sidebar-fill'] = 'rgb(27, 27, 28)'
  h.fireMutation()
  assert.equal(h.sent.length, 2, '主题变化后要再发一次')
  assert.equal(JSON.parse(h.sent[1].json).tokens['--dsw-specific-sidebar-fill'], 'rgb(27, 27, 28)')
  h.setSidebarWidth(56)
  h.fireResize()
  assert.equal(h.sent.length, 3, 'ResizeObserver 让侧栏拖动/折叠即时重发（不用等轮询）')
  assert.equal(JSON.parse(h.sent[2].json).sidebarWidth, 56)
  assert.equal(JSON.parse(h.sent[2].json).sidebarCollapsed, true, '宽度 <150 也判为收起（data 属性缺失时兜底）')
  h.fireMutation()
  assert.equal(h.sent.length, 3, '值没变不重复发')
  const hc = samplerHarness()
  hc.setSidebarCollapsed(true)
  hc.fireMutation()
  assert.equal(hc.sent.length, 2, '官方 data-sidebar-collapsed 属性变化 → 重发')
  assert.equal(JSON.parse(hc.sent[1].json).sidebarCollapsed, true)
  assert.equal(samplerHarness('file:').sent.length, 0, 'file:// 页面不采样')
})

test('采样器不能假设 preload 时 body 已存在：等 DOMContentLoaded 后再开始读 token', () => {
  const start = preload.indexOf('const THEME_TOKEN_NAMES = [')
  const sent = []
  let domReady = null
  const documentStub = {
    body: null, documentElement: {}, head: {}, readyState: 'loading',
    addEventListener: (name, cb) => { if (name === 'DOMContentLoaded') domReady = cb },
  }
  const ctx = {
    window: { addEventListener: () => {} },
    document: documentStub,
    getComputedStyle: () => ({ getPropertyValue: (n) => (n === '--dsw-specific-sidebar-fill' ? 'rgb(27, 27, 28)' : '') }),
    location: { protocol: 'http:' },
    MutationObserver: class { observe() {} disconnect() {} },
    matchMedia: () => ({ addEventListener: () => {} }),
    requestAnimationFrame: (fn) => { fn(); return 1 },
    setTimeout,
    setInterval: () => 0,
    ipcRenderer: { send: (ch, json) => sent.push(json) },
  }
  const names = Object.keys(ctx)
  new Function(...names, preload.slice(start))(...names.map((k) => ctx[k]))
  assert.equal(sent.length, 0, 'preload 执行时 body 还是 null，不能就此放弃采样')
  assert.equal(typeof domReady, 'function', '要挂 DOMContentLoaded 等价 body 出现后再采样')
  documentStub.body = {}
  domReady()
  assert.equal(sent.length, 1, 'DOMContentLoaded 后应立刻读到官方 token 并上报')
  assert.equal(JSON.parse(sent[0]).tokens['--dsw-specific-sidebar-fill'], 'rgb(27, 27, 28)')
})

test('sidebarWidth 要按 webZoom 换算成窗口壳 CSS px（截图里 280×120% = 336）', () => {
  const start = main.indexOf('function dshThemeTokensForShell(cleaned, theme) {')
  const end = main.indexOf('\n}', start) + 2
  assert.ok(start > 0 && end > start, '找不到 dshThemeTokensForShell')
  const fn = new Function('Config', main.slice(start, end) + '\nreturn dshThemeTokensForShell')
  const at120 = fn({ webZoom: 120 })
  assert.equal(JSON.parse(at120({ tokens: {}, sidebarWidth: 280 })).sidebarWidth, 336, '页面 120% zoom 时，官方 280 CSS px 的侧栏在壳上是 336px')
  assert.equal(JSON.parse(at120({ tokens: {}, sidebarWidth: 56 })).sidebarWidth, 67.2, '小数保留：56×1.2=67.2')
  assert.equal(JSON.parse(at120({ tokens: {}, sidebarWidth: 280, sidebarBorderWidth: 0.5 })).sidebarBorderWidth, 0.6, 'border 宽度也要乘 webZoom')
  assert.equal(JSON.parse(fn({ webZoom: 100 })({ tokens: {}, sidebarWidth: 280 })).sidebarWidth, 280)
  assert.match(main, /Config\.webZoom = z\n\s+pushDshThemeTokensToShell\(\)/, '改 webZoom 后要按新比例重发侧栏边界')
  assert.match(main, /Config\.webZoom = Math\.round\(next \* 100\)\n\s+pushDshThemeTokensToShell\(\)/, 'Ctrl+滚轮缩放后也要重发')
})

test('侧栏收起时：刷新/重启收成一个「⋯」，点开后在收起侧栏右侧展开（静态接线）', () => {
  const html = read('ui-src/browser.html')
  assert.match(html, /id="quickActions" class="quick-actions"/, '刷新/重启要包进一个 quick-actions 组，收起后才能整组移动')
  assert.match(html, /id="btnActionsToggle"[^>]*hidden/, '收起后的单个按钮默认隐藏，由 render 按 sidebar collapsed 切换')
  assert.match(shellJs, /function setActionsExpanded\(open\)/, '要有展开/收起状态函数')
  assert.match(shellJs, /\$\('btnActionsToggle'\)\.addEventListener\('click'/, '点单个按钮才展开')
  assert.match(shellJs, /\$\(\'btnReload\'\)\.addEventListener\('click', \(\) => \{ setActionsExpanded\(false\);/, '点完刷新要收起展开组')
  assert.match(shellJs, /classList\.contains\('dshl-sidebar-collapsed'\)/, 'render 要看侧栏收起态')
  assert.match(shellCss, /html\.dshl-sidebar-collapsed:not\(\.dshl-actions-open\) \.quick-actions \{ display: none; \}/, '收起且未展开时：两个原按钮隐藏，只留一个按钮')
  assert.match(shellCss, /html\.dshl-sidebar-collapsed\.dshl-actions-open #btnActionsToggle \{[\s\S]{0,240}?margin-right: calc\(var\(--dshl-sidebar-width\) \/ 2 - var\(--dshl-sidebar-icon-size\) \/ 2 \+ calc\(2px \* var\(--dshl-ui-scale\)\)\)/, '点开后用 flex margin 把整组推到收起侧栏的右侧（不能 absolute）')
  assert.doesNotMatch(shellCss, /html\.dshl-sidebar-collapsed\.dshl-actions-open \.quick-actions \{[^}]*position: absolute/, '绝对定位在 drag 区里点击会被吃掉：用 flow')
  assert.match(shellCss, /html\.dshl-sidebar-collapsed\.dshl-actions-open \.quick-actions \{ height: var\(--dshl-bar-h\); align-items: stretch; \}/, '展开组在 flex 流里，不脱离文档流')
  const htmlSrc = read('ui-src/browser.html')
  assert.ok(htmlSrc.indexOf('id="btnActionsToggle"') < htmlSrc.indexOf('id="quickActions"'), 'DOM 里 toggle 要在 quick-actions 之前，margin 才能把组推到边界右侧')
  assert.match(shellJs, /sidebarCollapsed === true/, '壳侧按 payload 的 sidebarCollapsed 切 dshl-sidebar-collapsed 类')
  assert.match(shellJs, /window\.addEventListener\('keydown'[\s\S]{0,200}?actionsExpanded/, 'Esc 要能收起展开组')
  assert.match(shellJs, /document\.addEventListener\('pointerdown'[\s\S]{0,300}?btnActionsToggle/, '点别处要收起展开组（且不拦按钮自身）')
})

test('Ctrl+滚轮缩放/窗口 resize 时采样器要立刻重新发（Window resize 监听 + ResizeObserver 已在）', () => {
  assert.match(preload, /window\.addEventListener\('resize', schedule\)/, '页面 zoom 会改 innerWidth/触发 resize → 重新采样，不能等 500ms 轮询')
  assert.match(preload, /bridge|window\.addEventListener/, 'sanity')
})

test('设置/Modal 打开时：采 modalOpen 与官方蒙层 token，顶栏加同款遮罩', () => {
  const { sanitizeDshThemeTokens } = loadSanitizer()
  assert.equal(sanitizeDshThemeTokens({ sidebarWidth: 280, modalOpen: true }).modalOpen, true)
  assert.match(preload, /--dsw-alias-bg-mask-1/)
  assert.match(preload, /aria-modal="true"/, '要检测官方 modal 出现')
  assert.match(shellJs, /'--dshl-mask-color': '--dsw-alias-bg-mask-1'/)
  assert.match(shellJs, /classList\.toggle\('dshl-modal-open', payload\.modalOpen === true\)/)
  assert.match(shellCss, /html\.dshl-modal-open #tabbar::before \{[\s\S]{0,200}?background: var\(--dshl-mask-color\)/)
  assert.match(shellCss, /html\.dshl-modal-open #tabbar::before \{[\s\S]{0,200}?pointer-events: none/)
})

test('「⋯」按钮与标题栏其他功能按钮同规格：28×28 基准、8px 基准圆角，随标题栏同比缩放并垂直居中', () => {
  assert.match(shellCss, /--dshl-sidebar-icon-size: calc\(28px \* var\(--dshl-ui-scale\)\)/, '图标基准 28px，随标题栏缩放')
  assert.match(shellCss, /--dshl-sidebar-icon-radius: calc\(var\(--dshl-radius-sm, 8px\) \* var\(--dshl-ui-scale\)\)/, '圆角基准 8px×缩放（官方 sm）')
  assert.match(shellCss, /html\.dshl-sidebar-collapsed #btnActionsToggle \{[\s\S]{0,300}?width: var\(--dshl-sidebar-icon-size\);/, '宽度用基准×缩放')
  assert.match(shellCss, /html\.dshl-sidebar-collapsed #btnActionsToggle \{[\s\S]{0,400}?align-self: center;/, '在标题栏里垂直居中 → 上下各 6px×缩放 的空隙')
  assert.match(shellCss, /margin-left: calc\(var\(--dshl-sidebar-width\) \/ 2 - var\(--dshl-sidebar-icon-size\) \/ 2 - var\(--dshl-bar-pad\)\)/, '用 flex margin 在侧栏列里居中（不能 absolute）')
  assert.doesNotMatch(shellJs, /'\(36 \* z\)/, '不能再用 36×webZoom 顶出标题栏')
  assert.match(main, /webZoom: zoom,/, '主进程 payload 要带 webZoom')
  assert.match(main, /webZoom: zoom,/, '主进程要带 webZoom')
  assert.match(shellCss, /\.quick-actions \{[^}]*?webkit-app-region: no-drag/, '展开组要声明 no-drag（否则绝对定位后真正的鼠标点击被窗口拖拽区吃掉）')
  assert.doesNotMatch(shellCss, /dshl-actions-open #tabbar \{ -webkit-app-region: no-drag/, '不用关掉整条 tabbar 的拖拽（flow 布局本来就可点）')
  assert.match(shellCss, /html\.dshl-sidebar-collapsed #btnActionsToggle \{[\s\S]{0,80}?flex: none;/, 'toggle 在流内（flex item），不是 absolute')
})

test('加载/重启阶段（官方 AppFrame 未挂载）：layoutReady=false 要清掉旧 sidebar 切分、整条顶栏用页面底色', () => {
  const { sanitizeDshThemeTokens } = loadSanitizer()
  const loading = sanitizeDshThemeTokens({ sidebarWidth: 0, tokens: {}, layoutReady: false, pageBackground: 'rgb(255, 255, 255)' })
  assert.ok(loading, '没有 token/宽度时 loading 负载也要保留（否则壳继续显示旧 split）')
  assert.equal(loading.layoutReady, false)
  assert.equal(loading.pageBackground, 'rgb(255, 255, 255)')
  assert.equal(sanitizeDshThemeTokens({ sidebarWidth: 280, layoutReady: true }).layoutReady, true)
  assert.ok(!sanitizeDshThemeTokens({ sidebarWidth: 0, tokens: {} }), '非 loading 的空 payload 仍然丢弃')
  assert.equal(sanitizeDshThemeTokens({ sidebarWidth: 280, pageBackground: 'red; position:fixed' }).pageBackground, '', 'pageBackground 同样要防注入')
  assert.match(preload, /const layoutReady = sidebarWidth > 0/, '没有 centerCol（宽 0）就是 layoutReady=false')
  assert.match(preload, /pageBackground = String\(style\.backgroundColor \|\| ''\)\.trim\(\)/)
  assert.match(shellJs, /classList\.toggle\('dshl-page-loading', payload\.layoutReady === false\)/)
  assert.match(shellJs, /setProperty\('--dshl-page-bg', pbg\)/)
  assert.match(shellCss, /html\.dshl-page-loading #tabbar \{ background: var\(--dshl-page-bg, var\(--bg-main\)\); \}/, 'loading 时整条顶栏平铺页面底色')
  assert.match(shellCss, /html\.dshl-page-loading #tabbar::after \{ display: none; \}/, 'loading 时不画旧分割线')
  assert.match(preload, /waitReady\.observe\(document\.documentElement, \{ childList: true, subtree: true \}\)/, '加载完后 centerCol 挂载要立刻重采（临时子树观察器）')
})

test('重启时加载的说明页（file:// loading.html）也要采样并带 layoutReady=false + 页面底色', () => {
  const start = preload.indexOf('const THEME_TOKEN_NAMES = [')
  const sent = []
  const ctx = {
    window: { addEventListener: () => {} },
    document: {
      body: {}, documentElement: {}, head: {}, readyState: 'complete',
      querySelector: () => null,
    },
    getComputedStyle: () => ({ getPropertyValue: () => '', backgroundColor: 'rgb(249, 250, 251)', borderRightWidth: '0px' }),
    location: { protocol: 'file:', pathname: '/C:/Users/gonghaoyan/Desktop/dshl/wwwroot/loading.html' },
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    matchMedia: () => ({ addEventListener: () => {} }),
    requestAnimationFrame: (fn) => { fn(); return 1 },
    setTimeout,
    setInterval: () => 0,
    ipcRenderer: { send: (channel, json) => sent.push({ channel, json }) },
  }
  const names = Object.keys(ctx)
  new Function(...names, preload.slice(start))(...names.map((k) => ctx[k]))
  assert.equal(sent.length, 1, 'loading.html 也要采样（否则重启时顶栏沿用旧的侧栏切分）')
  const p = JSON.parse(sent[0].json)
  assert.equal(p.layoutReady, false, '没有 centerCol → layoutReady=false')
  assert.equal(p.pageBackground, 'rgb(249, 250, 251)', '要带 body 当前底色（来源同加载页）')
  assert.equal(p.sidebarWidth, 0)
})

test('主进程接受说明页/控制台的采样通道（sender 校验），并按可见侧切换顶栏主题', () => {
  assert.match(main, /function isDshlLoadingPageSender\(event\)/, '说明页发送方校验')
  assert.match(main, /url === LOADING_PAGE_URL \|\| url\.startsWith\(LOADING_PAGE_URL \+ '\?'\)/, '只认本机 loading.html（可带 query）')
  assert.match(main, /function isConsolePageSender\(event\)/, '控制台发送方校验')
  assert.match(main, /view\.webContents !== wc/, '只认控制台那个 webContents')
  assert.match(main, /ipcMain\.on\('dshl:console-theme'/, '控制台主题独立通道')
  assert.match(main, /function consoleThemeTokensForShell\(cleaned, theme\)/, '控制台宽度已含 CSS zoom，不再乘 webZoom')
  assert.match(main, /if \(consoleIsOpen\(\)\) return\n  sendThemeTokensToShell\(lastDshThemeTokensJson\)/, '控制台可见时 DSH 采样只记账不覆盖顶栏')
  assert.match(main, /function pushConsoleThemeToShell\(\)[\s\S]{0,200}?if \(!consoleIsOpen\(\)\) return/, '控制台隐藏时不覆盖顶栏')
  assert.match(main, /consoleSurfaceHandle\.show\(page \|\| ''\)[\s\S]{0,200}?pushConsoleThemeToShell\(\)/, 'showConsole 切到控制台主题')
  assert.match(main, /pushDshThemeTokensToShell\(\) \/\/ 切回 DSH/, 'hideConsole 切回 DSH 主题')
  assert.match(main, /if \(consoleIsOpen\(\) && lastConsoleThemeTokensJson\)/, '壳重载时按当前可见侧补发主题')
  assert.match(main, /'--dsw-radius-sm',\n  '--dsw-radius-md',/, '白名单收官方圆角 token')
})

test('控制台采样器：读控制台自己的主题令牌/导航宽度，CSS zoom 已含在 rect 里，边框按 rendered 宽度（computed × zoom）', () => {
  const start = read('preload.js').indexOf('function installConsoleThemeSampler() {')
  assert.ok(start > 0, '找不到控制台主题采样器')
  const sent = []
  const nav = {
    getBoundingClientRect: () => ({ width: 336.6667, right: 336.67, left: 0 }),
    offsetWidth: 280, clientWidth: 279,
  }
  const tokens = {
    '--bg': 'rgb(249, 250, 251)',
    '--surface': 'rgb(255, 255, 255)',
    '--border-mid': 'rgba(0, 0, 0, 0.12)',
    '--text-primary': 'rgb(15, 17, 21)',
    '--text-secondary': 'rgb(97, 102, 107)',
    '--border-soft': 'rgba(0, 0, 0, 0.04)',
    '--ghost-hover': 'rgba(38, 49, 72, 0.06)',
    '--card': 'rgb(255, 255, 255)',
    '--danger-text': 'rgb(192, 15, 15)',
    '--radius-sm': '8px',
    '--radius-md': '12px',
  }
  const ctx = {
    window: { addEventListener: () => {} },
    document: {
      body: {},
      documentElement: { style: { zoom: '1.2' } },
      getElementById: (id) => (id === 'consoleNav' ? nav : null),
      addEventListener: () => {},
      readyState: 'complete',
    },
    getComputedStyle: (el) => (el === nav
      ? { borderRightWidth: '0.555556px' }
      : { getPropertyValue: (name) => tokens[name] || '' }),
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (fn) => { fn(); return 1 },
    setTimeout,
    setInterval: () => 0,
    ipcRenderer: { send: (channel, json) => sent.push({ channel, json }) },
  }
  const names = Object.keys(ctx)
  new Function(...names, read('preload.js').slice(start))(...names.map((k) => ctx[k]))
  assert.equal(sent.length, 1)
  assert.equal(sent[0].channel, 'dshl:console-theme')
  const p = JSON.parse(sent[0].json)
  assert.equal(p.sidebarWidth, 336.67, '导航宽度已含 CSS zoom（280×1.2）')
  assert.equal(p.sidebarBorderWidth, 0.67, '边框 = computed 0.5556 × zoom 1.2 = 0.67 CSS px（与页面里吸附后的 1 物理像素线同宽，不能再乘成 1.2）')
  assert.equal(p.tokens['--dsw-specific-sidebar-fill'], 'rgb(249, 250, 251)', '侧栏底色映射到 --bg')
  assert.equal(p.tokens['--dsw-alias-bg-base'], 'rgb(255, 255, 255)', '主区色映射到 --surface')
  assert.equal(p.tokens['--dsw-alias-border-l3'], 'rgba(0, 0, 0, 0.12)', '分割线映射到 --border-mid')
  assert.equal(p.tokens['--dsw-radius-md'], '12px', '圆角 token 也跟控制台')
  assert.equal(p.webZoom, 100, '宽度已含缩放：主进程不再乘 webZoom')
})

test('标题栏功能按钮按 DSH 官方 sm 比例（28px 高 + 8px 圆角、统一 8px 间距）并随当前页面缩放同步；最小化/最大化/关闭保持原样', () => {
  assert.match(shellCss, /--dshl-radius-sm: 8px;/)
  assert.match(shellCss, /--dshl-radius-md: 12px;/)
  assert.match(shellCss, /--dshl-bar-btn-h: calc\(28px \* var\(--dshl-ui-scale\)\)/)
  assert.match(shellCss, /\.bar-btn \{[\s\S]{0,360}?height: var\(--dshl-bar-btn-h\);[\s\S]{0,200}?border-radius: calc\(var\(--dshl-radius-sm, 8px\) \* var\(--dshl-ui-scale\)\)/, '.bar-btn 高度/圆角 = sm 基准 × 当前页面缩放')
  assert.match(shellCss, /\.win-btn \{[\s\S]{0,180}?width: calc\(36px \* var\(--dshl-ui-scale\)\);[\s\S]{0,100}?height: var\(--dshl-bar-btn-h\);[\s\S]{0,140}?border-radius: calc\(var\(--dshl-radius-sm, 8px\) \* var\(--dshl-ui-scale\)\)/, '.win-btn 同比例缩放')
  assert.match(shellCss, /#tabbar \{[\s\S]{0,320}?padding: 0 0 0 var\(--dshl-bar-pad\);/, '左侧功能按钮留 8px×缩放；最右窗口三键保持贴边')
  assert.match(shellCss, /\.quick-actions \{[^}]*?gap: var\(--dshl-bar-gap\);/, '刷新/重启之间 8px×缩放')
  assert.match(shellCss, /\.win-group \{[\s\S]{0,200}?gap: var\(--dshl-bar-gap\);/, '右侧功能按钮之间 8px×缩放')
  assert.match(shellCss, /\.win-controls \{[\s\S]{0,160}?gap: 0;/, '窗口三键彼此相连（原来的 Windows/Edge 式）')
  assert.match(shellCss, /#btnMin,\n#btnMax,\n#btnClose \{[\s\S]{0,160}?width: 46px;[\s\S]{0,120}?height: 100%;[\s\S]{0,160}?border-radius: 0;/, '最小化/最大化/关闭保持 46px 全高直角，不用 DSH 圆角')
  const html = read('ui-src/browser.html')
  assert.match(html, /<div id="winControls" class="win-controls">[\s\S]{0,900}?id="btnMin"[\s\S]{0,700}?id="btnMax"[\s\S]{0,700}?id="btnClose"/, '窗口三键要包进独立的 win-controls 组')
  assert.match(shellJs, /'--dshl-radius-sm': '--dsw-radius-sm'/, '壳半径跟官方 token')
  assert.match(shellJs, /'--dshl-radius-md': '--dsw-radius-md'/)
})

test('标题栏高度与控件随当前页面缩放同步：DSH 用 webZoom、控制台用 consoleZoom（120% → 48px）', () => {
  assert.match(main, /function webTitlebarHeight\(\) \{[\s\S]{0,200}?consoleIsOpen\(\) \? Config\.consoleZoom : Config\.webZoom/, '可见侧缩放决定标题栏高度：DSH=webZoom / 控制台=consoleZoom')
  assert.match(main, /const top = webTitlebarHeight\(\)/, 'webLayout 的页面视图顶部偏移要用缩放后的标题栏高度')
  assert.match(main, /Config\.webZoom = Math\.round\(next \* 100\)\n\s+pushDshThemeTokensToShell\(\)[^\n]*\n\s+webLayout\(\)/, 'Ctrl+滚轮缩放后要重排（标题栏变高/变矮）')
  assert.match(main, /Config\.webZoom = z\n\s+pushDshThemeTokensToShell\(\) \/\/[^\n]*\n\s+let first = null[\s\S]{0,500}?webLayout\(\)/, 'setWebZoom 后要重排')
  assert.match(main, /case 'setZoom':[\s\S]{0,500}?webLayout\(\) \/\/ 控制台可见时标题栏高度/, '控制台缩放后要重排')
  assert.match(main, /case 'resetZoom':[\s\S]{0,200}?webLayout\(\)/, '控制台恢复默认缩放后要重排')
  assert.match(main, /case 'resetWebZoom':[\s\S]{0,600}?webLayout\(\)/, '对话界面恢复默认缩放后要重排')
  assert.match(shellJs, /function applyTitlebarScale\(s\) \{[\s\S]{0,500}?consoleOpen[\s\S]{0,200}?cssZoom \?\? s\.zoom[\s\S]{0,120}?s\.webZoom/, '壳侧按 state 里的当前可见侧缩放写 --dshl-ui-scale')
  assert.match(shellJs, /applyTitlebarScale\(s\)[\s\S]{0,400}?body\.classList\.add\('ready'\)/, '状态推送到达时同步缩放')
  assert.match(main, /consoleOpen: consoleIsOpen\(\),[\s\S]{0,200}?zoom: Config\.consoleZoom,[\s\S]{0,80}?webZoom: Config\.webZoom,/, '窗口壳状态推送要带 consoleOpen / 缩放字段（否则壳拿不到比例）')
  assert.match(shellCss, /--dshl-ui-scale: 1;/)
  assert.match(shellCss, /--dshl-bar-h: calc\(40px \* var\(--dshl-ui-scale\)\)/, '40px × 缩放（120% → 48px）')
  assert.match(shellJs, /setProperty\('--dshl-bar-h', Math\.round\(40 \* scale\) \+ 'px'\)/, '壳侧标题栏高度取整与主进程 webTitlebarHeight 一致')
  assert.match(preload, /onPageFocused: \(cb\) => ipcRenderer\.on\('browser:page-focused'/, '预加载暴露页面焦点事件')
  assert.match(main, /webWin\.webContents\.send\('browser:page-focused'\)/, '页面视图获得焦点通知窗口壳')
  assert.match(shellJs, /onPageFocused\(\(\) => \{ if \(actionsExpanded\) setActionsExpanded\(false\); \}\)/, '点页面收起侧栏展开的「⋯」动作组')
  assert.match(main, /consoleVisibleNotifiedAt = 0/, '隐藏控制台重置可见性通知节流')
})

test('DSH 明暗解析：优先读 html[data-ds-theme-source] + body[data-ds-dark-theme]；说明页退回 prefers-color-scheme', () => {
  const { sanitizeDshThemeTokens } = loadSanitizer()
  assert.equal(sanitizeDshThemeTokens({ sidebarWidth: 280, dark: true }).dark, true, 'dark 布尔透传')
  assert.equal(sanitizeDshThemeTokens({ sidebarWidth: 280, dark: false }).dark, false, '默认 false')
  const darkDsh = samplerHarness('http:', 280, {
    documentElement: { dataset: { dsThemeSource: 'system' } },
    body: { hasAttribute: (n) => n === 'data-ds-dark-theme' },
    matchMediaDark: false,
  })
  assert.equal(JSON.parse(darkDsh.sent[0].json).dark, true, 'DSH body[data-ds-dark-theme] 存在 → dark')
  const lightDsh = samplerHarness('http:', 280, {
    documentElement: { dataset: { dsThemeSource: 'light' } },
    body: { hasAttribute: () => false },
    matchMediaDark: true,
  })
  assert.equal(JSON.parse(lightDsh.sent[0].json).dark, false, 'DSH 明确亮色时以 body 属性为准，不被 prefers-color-scheme 干扰')
  const fallback = samplerHarness('http:', 0, { matchMediaDark: true })
  assert.equal(JSON.parse(fallback.sent[0].json).dark, true, '没有 DSH 标记的页面（说明页）：退回 prefers-color-scheme（跟随系统）')
})

test('设置页「标题栏颜色」：跟随 DSH（默认）/ 亮色 / 暗色 —— 新配置键，忽略旧 theme；不再写 nativeTheme', () => {
  assert.match(main, /titlebarColor: 'dsh'/, 'Config 默认 titlebarColor=dsh')
  assert.match(main, /if \(cfg\.titlebarColor === 'dsh' \|\| cfg\.titlebarColor === 'light' \|\| cfg\.titlebarColor === 'dark'\) Config\.titlebarColor = cfg\.titlebarColor/, '读取合法 titlebarColor')
  assert.doesNotMatch(main, /cfg\.theme\b/, '旧 theme 字段不再读取（避免老配置卡在亮色）')
  assert.doesNotMatch(main, /Config\.theme\b/, '不再有 Config.theme')
  assert.doesNotMatch(main, /nativeTheme\.themeSource\s*=/, '不再由 DSHL 覆写 nativeTheme.themeSource（DSH 的跟随系统看真实系统）')
  assert.doesNotMatch(main, /case 'setTheme'/, '删掉旧 setTheme 命令')
  assert.match(main, /case 'setTitlebarColor':[\s\S]{0,400}?Config\.titlebarColor = value[\s\S]{0,80}?saveConfig\(\)/, 'setTitlebarColor 只改 Config.titlebarColor 并持久化')
  assert.match(main, /titlebarColor: Config\.titlebarColor \|\| 'dsh',/, 'stateJson 下发 titlebarColor')
  assert.match(main, /titlebarColor: Config\.titlebarColor \|\| 'dsh',[\s\S]{0,300}?launcherVersion/, 'webPushState 也下发 titlebarColor')
  assert.match(main, /function dshResolvedTheme\(\) \{[\s\S]{0,400}?Config\.lastDshTheme === 'light' \|\| Config\.lastDshTheme === 'dark'\) return Config\.lastDshTheme/, '明暗跟随最近一次记住的 DSH 采样结果（跨重启）')
  assert.match(main, /if \(cleaned\.themeKnown\) \{[\s\S]{0,200}?Config\.lastDshTheme = scheme[\s\S]{0,60}?saveConfig\(\)/, '只有已知主题的页面才更新并持久化 lastDshTheme')
  assert.match(main, /if \(cfg\.lastDshTheme === 'light' \|\| cfg\.lastDshTheme === 'dark'\) Config\.lastDshTheme = cfg\.lastDshTheme/, '读取合法 lastDshTheme')
  assert.match(main, /theme: dshResolvedTheme\(\),/, '控制台 state.theme 改为 DSH 解析结果')
  assert.match(main, /if \(consoleIsOpen\(\) && \(dshResolvedTheme\(\) !== prevTheme \|\| consoleNavWidthPx\(\) !== prevNavWidth\)\) broadcastState\(\)/, '控制台可见时 DSH 主题/侧栏宽度变化才推完整状态（拖动侧栏不做每帧全量广播）')
  assert.match(main, /Config\.titlebarColor = 'dsh'/, '恢复默认设置时标题栏颜色回跟随 DSH')
  const html = read('ui-src/index.html')
  const appJs = read('ui-src/app.js')
  assert.match(html, /<span class="label">标题栏颜色<\/span>/, '设置项改名为「标题栏颜色」')
  assert.match(html, /id="titlebarColorChips"/)
  assert.doesNotMatch(html, /id="themeChips"/, '旧主题 chips 移除')
  assert.match(appJs, /\{ key: 'dsh', label: '跟随 DSH' \}/, '选项：跟随 DSH')
  assert.match(appJs, /buildChips\('titlebarColorChips', TITLEBAR_COLOR_VALUES, titlebarColor, \(t\) => cmd\('setTitlebarColor', t\.key\)\)/)
  assert.doesNotMatch(appJs, /THEME_VALUES|cmd\('setTheme'/, '删掉旧主题选项逻辑')
})

test('标题栏颜色覆盖：follow 走 token；亮/暗用 html[data-dshl-titlebar-color] 静态配色覆盖（几何仍跟实测）', () => {
  assert.match(shellCss, /html\[data-dshl-titlebar-color="light"\] \{[\s\S]{0,500}?--bg: #F9FAFB !important;[\s\S]{0,500}?--text-primary: #0F1115 !important;/, '亮色强制静态亮色令牌')
  assert.match(shellCss, /html\[data-dshl-titlebar-color="dark"\] \{[\s\S]{0,500}?--bg: #353536 !important;[\s\S]{0,500}?--text-primary: #F9FAFB !important;/, '暗色强制静态暗色令牌')
  assert.doesNotMatch(shellCss, /html\[data-dshl-titlebar-color="dark"\] \{[\s\S]{0,600}?--dshl-sidebar-width/, '几何字段（侧栏切分宽度）不被覆盖')
  assert.match(shellCss, /html\[data-dshl-titlebar-color="dark"\] \{[\s\S]{0,300}?--dshl-page-bg: #151517 !important;/, '加载态平铺底色也跟着强制色')
  assert.match(shellCss, /html\[data-dshl-titlebar-color="light"\] #tabbar,\nhtml\[data-dshl-titlebar-color="dark"\] #tabbar \{[\s\S]{0,120}?background: var\(--bg\) !important;/, '强制亮/暗时标题栏整条纯色（不再按侧栏边界切色）')
  assert.match(shellCss, /html\[data-dshl-titlebar-color="light"\] #tabbar::after,[\s\S]{0,400}?display: none !important;/, '强制亮/暗时不画侧栏分割线和 Modal 蒙层')
  assert.match(shellJs, /function applyTitlebarColor\(s\) \{[\s\S]{0,300}?setAttribute\('data-dshl-titlebar-color', v\)/, '壳按状态写属性')
  assert.match(shellJs, /applyTitlebarScale\(s\);\s+applyTitlebarColor\(s\);/, 'onState 同步应用')
})

test('控制台侧栏宽度与 DSH 界面侧栏同宽：页面 CSS px × webZoom ÷ consoleZoom；折叠/加载态不覆盖', () => {
  const start = main.indexOf('function consoleNavWidthPx() {')
  const end = main.indexOf('\n}', start) + 2
  assert.ok(start > 0 && end > start, '找不到 consoleNavWidthPx')
  const load = (Config, base) => new Function('Config', 'lastDshSidebarWidthCss', main.slice(start, end) + '\nreturn consoleNavWidthPx()')(Config, base)
  assert.equal(load({ webZoom: 120, consoleZoom: 120 }, 280), 280, '两边缩放相同：页面 CSS px 直接相等（120% 下都渲染 336 DIP）')
  assert.equal(load({ webZoom: 120, consoleZoom: 120 }, 320), 320, 'DSH 侧栏拖动到 320 → 控制台左栏也 320')
  assert.equal(load({ webZoom: 120, consoleZoom: 100 }, 280), 336, '缩放不同时按 DIP 等宽换算：280×1.2=336')
  assert.equal(load({ webZoom: 100, consoleZoom: 120 }, 280), 233.33, '反向缩放：280÷1.2≈233.33')
  assert.match(main, /if \(cleaned\.layoutReady && !cleaned\.sidebarCollapsed && cleaned\.sidebarWidth > 0\)/, '只记展开态就绪页面的侧栏宽度')
  assert.match(main, /consoleIsOpen\(\) && \(dshResolvedTheme\(\) !== prevTheme \|\| consoleNavWidthPx\(\) !== prevNavWidth\)\) broadcastState\(\)/, '控制台可见时 DSH 侧栏宽度变化立刻推给控制台')
  assert.match(main, /consoleNavWidth: consoleNavWidthPx\(\),/, 'stateJson 下发 consoleNavWidth')
  const appJs = read('ui-src/app.js')
  assert.match(appJs, /function applyConsoleNavWidthSync\(widthPx\)/, '控制台渲染层应用同步宽度')
  assert.match(appJs, /rootStyle\.setProperty\('--console-nav-w', syncedConsoleNavWidth \+ 'px'\)/, '写入 --console-nav-w')
  assert.match(appJs, /matchMedia\('\(max-width: 960px\)'\)\.matches/, '窄窗口不写内联变量，保留 CSS 的 72px 图标栏响应式规则')
  assert.match(appJs, /applyConsoleNavWidthSync\(navWidth\)/, 'render 里按 state.consoleNavWidth 更新')
  assert.match(read('ui-src/console.css'), /--console-nav-w: 280px;/, '默认兜底仍是 280px')
})

test('说明页（DSH 未启动/启动失败）明暗同步：loadingUrl 带 ?theme，loading.js 写主题标记，CSS 按标记选色', () => {
  assert.match(main, /const loadingTheme = dshResolvedTheme\(\)\n\s+if \(loadingTheme === 'light' \|\| loadingTheme === 'dark'\) q \+= '&theme=' \+ loadingTheme/, 'loadingUrl 要按记住的 DSH 明暗附带 theme 参数')
  const loadingJs = read('ui-src/loading.js')
  const loadingHtml = read('ui-src/loading.html')
  assert.match(loadingJs, /const themeParam = q\.get\('theme'\)/)
  assert.match(loadingJs, /document\.documentElement\.setAttribute\('data-ds-theme-source', themeParam\)/, '说明页把 ?theme 写成 DSH 主题标记（采样器据此认定主题已知）')
  assert.match(loadingHtml, /html\[data-ds-theme-source="dark"\] body \{ background: #353536; color: #F9FAFB; \}/, '显式暗色不依赖系统配色')
  assert.match(loadingHtml, /@media \(prefers-color-scheme: dark\) \{\s*html:not\(\[data-ds-theme-source\]\) body/, '只有没有 theme 参数时才退回 prefers-color-scheme')
  const builtHtml = read('wwwroot/loading.html')
  assert.ok(builtHtml.includes('html[data-ds-theme-source="dark"]'), 'wwwroot/loading.html 未同步：请执行 npm run build:assets')
})

test('说明页声明主题后采样器上报 themeKnown；无主题标记的页面仍退回系统配色', () => {
  const dark = samplerHarness('file:', 0, {
    pathname: '/C:/Users/gonghaoyan/Desktop/dshl/wwwroot/loading.html',
    documentElement: { dataset: { dsThemeSource: 'dark' } },
    matchMediaDark: false,
  })
  assert.equal(dark.sent.length, 1)
  const dp = JSON.parse(dark.sent[0].json)
  assert.equal(dp.dark, true, '说明页声明的暗色优先于系统浅色')
  assert.equal(dp.themeKnown, true, '声明了 data-ds-theme-source → 主题已知')
  assert.equal(dp.layoutReady, false)
  const light = samplerHarness('file:', 0, {
    pathname: '/C:/Users/gonghaoyan/Desktop/dshl/wwwroot/loading.html',
    documentElement: { dataset: { dsThemeSource: 'light' } },
    matchMediaDark: true,
  })
  const lp = JSON.parse(light.sent[0].json)
  assert.equal(lp.dark, false, '说明页声明的亮色不被系统深色覆盖')
  assert.equal(lp.themeKnown, true)
  const noParam = samplerHarness('file:', 0, {
    pathname: '/C:/Users/gonghaoyan/Desktop/dshl/wwwroot/loading.html',
    matchMediaDark: true,
  })
  const np = JSON.parse(noParam.sent[0].json)
  assert.equal(np.dark, true, '没有 theme 参数的说明页才退回 prefers-color-scheme')
  assert.equal(np.themeKnown, false, '没声明主题标记不能覆盖已记住的 DSH 明暗')
  assert.match(preload, /attributeFilter: \['style', 'class', 'data-ds-theme-source'\]/, '主题标记变化要触发重采')
})

test('壳在 ready 前按 state.theme/themeTokens 着色；静态兜底跟 DSH 明暗而非系统配色', () => {
  assert.match(main, /theme: dshResolvedTheme\(\),\n\s+themeTokens: consoleIsOpen\(\) \? lastConsoleThemeTokensJson : lastDshThemeTokensJson,/, 'webPushState 与明暗同包下发当前可见侧 token')
  assert.match(main, /theme: theme === 'light' \|\| theme === 'dark' \? theme : '',/, 'token payload 带上同一刻解析的明暗')
  assert.match(main, /lastDshThemeTokensJson = dshThemeTokensForShell\(lastDshThemeRaw, dshResolvedTheme\(\)\)/, '推 DSH token 时带当前明暗')
  assert.match(shellJs, /function applyThemeScheme\(theme\) \{[\s\S]{0,200}?setAttribute\('data-dshl-theme', theme\)/, '壳侧写 data-dshl-theme')
  assert.match(shellJs, /applyThemeScheme\(s && s\.theme\);\s*\/\/[^\n]*\n?\s*if \(s && s\.themeTokens\) applyDshThemeTokens\(s\.themeTokens\);/, 'onState 在 ready 前应用明暗与同包 token')
  assert.match(shellCss, /html\[data-dshl-theme="dark"\] \{[\s\S]{0,400}?--bg: #353536;/, '显式暗色静态兜底')
  assert.match(shellCss, /@media \(prefers-color-scheme: dark\) \{\s*html:not\(\[data-dshl-theme\]\) \{/, '没有明暗状态时才退回系统配色')
  const builtCss = read('wwwroot/browser.css')
  assert.ok(builtCss.includes('html[data-dshl-theme="dark"]'), 'wwwroot/browser.css 未同步：请执行 npm run build:assets')
})
