// tests/console-zoom.test.js — 界面缩放：控制台与 DSH 页共用一个比例（50–200%、5% 滑块、百分比输入、恢复默认仅非默认时显示、配置持久化）
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.resolve(__dirname, '..')
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n?/gu, '\n')

test('界面缩放不使用系统 DPI 叠加校正', () => {
  const main = read('main.js')
  assert.match(main, /const Config = \{ consoleZoom: 100, webZoom: 100,/, '界面缩放应默认 100%')
  assert.doesNotMatch(main, /Config\.zoom\b|cfg\.zoom\b/, '旧 zoom 字段应退场，避免历史系统值被当成用户设置')
  assert.doesNotMatch(main, /cssZoomPct\(/, '不应再对控制台应用 scaleFactor ÷1.2 校正')
  assert.doesNotMatch(main, /Config\.consoleZoom = systemZoom\(\)/, '启动时不得用系统 DPI 覆盖用户设置')
  assert.match(main, /zoom: Config\.consoleZoom,/, '状态应把实际界面缩放下发给界面')
  assert.match(main, /cssZoom: Config\.consoleZoom,/, 'CSS 缩放应与显示值一致')
  assert.match(main, /zoomDefault: defaultWebZoomPct\(\),/, '状态应下发默认值，供恢复默认按钮判断显隐')
})

test('界面缩放是单个 5% 滑块，并带有可编辑百分比框与默认隐藏的恢复默认按钮', () => {
  const html = read('ui-src/index.html')
  const app = read('ui-src/app.js')
  const css = read('ui-src/styles.css')

  assert.match(html, /<span class="label">界面缩放<\/span>/, '设置页应显示统一的「界面缩放」')
  assert.doesNotMatch(html, /控制台缩放|对话界面缩放/, '两个旧缩放项应已合并移除')
  assert.match(html, /id="btnUiZoom"[\s\S]*?class="zoom-slider"[^>]*min="50" max="200" step="5"/, '界面缩放应是 50–200、5% 一档的滑块')
  assert.match(html, /id="btnUiZoom"[\s\S]*?class="zoom-value" type="text"[\s\S]*?value="100%"/, '滑块后应有百分比文本框')
  assert.match(html, /<button class="zoom-reset is-hidden" id="btnUiZoomReset"[^>]*>恢复默认<\/button>/, '恢复默认按钮初始隐藏，等状态判断显隐')
  assert.match(app, /makeZoomWidget\('btnUiZoom', 50, 200, 'setUiZoom', 'resetUiZoom'\)/, '单一控件同时下发控制台与 DSH 页')
  assert.match(app, /slider\.addEventListener\('input'/, '拖动滑块时要实时更新')
  assert.match(app, /valueEl\.addEventListener\('focus'/, '点击百分比框要进入编辑')
  assert.match(app, /valueEl\.select\(\)/, '编辑时应全选当前比例')
  assert.match(app, /resetEl\.addEventListener\('click',[\s\S]{0,120}?cmd\(resetCmdName\)/, '恢复默认按钮应走主进程默认值命令')
  assert.match(app, /replace\('%', ''\)/, '输入支持带百分号的值')
  assert.match(css, /\.zoom-slider \{[\s\S]{0,220}?flex: 1 1 240px;[\s\S]{0,120}?max-width: 300px;/, '滑块应比原按钮更长并自适应')
  assert.match(css, /\.zoom-reset\.is-hidden \{\n\s+visibility: hidden;\n\s+pointer-events: none;\n\}/, '隐藏用 visibility 占位，拖动经过默认值时轨道宽度不跳')
})

test('界面缩放配置：旧配置合并读取、统一持久化、恢复默认取系统默认值', () => {
  const main = read('main.js')
  assert.match(main, /const savedWeb = Number\.isInteger\(cfg\.webZoom\) && cfg\.webZoom >= 50 && cfg\.webZoom <= 300/, '旧 webZoom 合法值仍可读')
  assert.match(main, /const savedConsole = Number\.isInteger\(cfg\.consoleZoom\) && cfg\.consoleZoom >= 50 && cfg\.consoleZoom <= 200/, '旧 consoleZoom 合法值仍可读')
  assert.match(main, /const z = Math\.min\(200, Math\.max\(50, savedWeb \? cfg\.webZoom : cfg\.consoleZoom\)\)/, '合并时优先 webZoom 并收敛到统一区间')
  assert.match(main, /Config\.consoleZoom = z\n\s+Config\.webZoom = z\n\s+uiZoomLoaded = true/, '两个字段同步为同一个值并标记已保存')
  assert.match(main, /if \(!uiZoomLoaded\) \{ Config\.consoleZoom = zoomDefault; Config\.webZoom = zoomDefault \}/, '未保存过缩放时两端共用系统推导默认值')
  assert.match(main, /function applyUiZoom\(z, overlayWc\) \{[\s\S]{0,800}?Config\.consoleZoom = pct\n\s+Config\.webZoom = pct/, '应用界面缩放必须同时写两个字段')
  assert.match(main, /case 'setUiZoom':[\s\S]{0,300}?if \(Number\.isInteger\(z\) && z >= 50 && z <= 200\) applyUiZoom\(z\)/, '修改界面缩放必须落到统一入口（含持久化）')
  assert.match(main, /case 'resetUiZoom':[\s\S]{0,160}?applyUiZoom\(defaultWebZoomPct\(\)\)/, '恢复默认应重新取系统默认值')
  assert.doesNotMatch(main, /consoleZoomLoaded|webZoomLoaded/, '两个独立的缩放加载标记应已合并为 uiZoomLoaded')
  assert.doesNotMatch(main, /case 'setWebZoom'|case 'resetWebZoom'|case 'setZoom'|case 'resetZoom'/, '旧的双缩放命令应已收敛为单组命令')
  assert.match(main, /function defaultWebZoomPct\(\) \{[\s\S]{0,180}?systemZoom\(\)/, '默认值仍按系统 DPI 独立计算')
})

test('恢复默认按钮：仅在当前值不等于默认值时显示（相等隐藏、偏离显示、点击回默认）', () => {
  const app = read('ui-src/app.js')
  const start = app.indexOf('function makeZoomWidget(')
  const end = app.indexOf('\n}\n// 界面缩放：', start)
  assert.ok(start > 0 && end > start, '找不到 makeZoomWidget')
  const src = app.slice(start, end + 2)
  const listeners = {}
  const hidden = new Set()
  const slider = { step: '5', value: '100', addEventListener: (ev, fn) => { listeners['slider:' + ev] = fn } }
  const valueEl = { value: '', addEventListener: (ev, fn) => { listeners['value:' + ev] = fn }, select() {}, blur() {} }
  const resetEl = { addEventListener: (ev, fn) => { listeners['reset:' + ev] = fn }, classList: { toggle(cls, force) { if (force) hidden.add(cls); else hidden.delete(cls) } } }
  const rootEl = {
    querySelector: (sel) => (sel === '.zoom-slider' ? slider : sel === '.zoom-value' ? valueEl : sel === '.zoom-reset' ? resetEl : null),
  }
  const cmds = []
  const makeZoomWidget = new Function('$', 'cmd', src + '\nreturn makeZoomWidget')(
    () => rootEl, (name, val) => { cmds.push([name, val]); return Promise.resolve(null) },
  )
  const w = makeZoomWidget('btnUiZoom', 50, 200, 'setUiZoom', 'resetUiZoom')

  w.setFromState(100, 100)
  assert.equal(hidden.has('is-hidden'), true, '等于默认值时隐藏恢复默认')
  w.setFromState(120, 100)
  assert.equal(hidden.has('is-hidden'), false, '偏离默认值时显示恢复默认')
  assert.equal(slider.value, '120')
  w.setFromState(104, 104)
  assert.equal(hidden.has('is-hidden'), true, '非 5 倍数默认值相等也隐藏')
  assert.equal(slider.step, '1', '非 5 倍数状态值用 step=1 对齐显示')
  listeners['reset:click']()
  assert.deepEqual(cmds, [['resetUiZoom', undefined]], '点恢复默认发统一重置命令')
})

test('默认缩放：按系统缩放收敛到 100–125%，高 DPI（225%/250%）不再掉回 100%', () => {
  const main = read('main.js')
  const slice = (sig) => {
    const start = main.indexOf(sig)
    assert.ok(start > 0, '找不到 ' + sig)
    return main.slice(start, main.indexOf('\n}\n', start) + 3)
  }
  const src = slice('function systemZoom() {') + '\n' + slice('function displayPhysicalShortSide() {') + '\n' + slice('function defaultWebZoomPct() {')
  // 4K 屏（物理 3840×2160）：size 是 DIP，物理 = DIP × scaleFactor
  const disp = { scaleFactor: 1, size: { width: 2560, height: 1440 } }
  const setDisplay = (w, h, scale) => {
    disp.scaleFactor = scale / 100
    disp.size = { width: Math.round(w / (scale / 100)), height: Math.round(h / (scale / 100)) }
  }
  const ctx = { IS_WIN: true, screen: { getPrimaryDisplay: () => disp }, ZOOM_UPGRADE_MIN_SHORT_SIDE: 1700 }
  const names = Object.keys(ctx)
  const ev = new Function(...names, src + '\nreturn { systemZoom, defaultWebZoomPct }')(...names.map((k) => ctx[k]))

  // 真函数跑表（4K 屏）：默认缩放 = clamp(round(系统缩放 × 0.8), 100, 125)；锚点 150% → 120%
  for (const [scale, expected] of [
    [75, 100], [100, 100], [120, 100], [125, 100], // 低缩放全被下限收敛到 100
    [130, 104], [135, 108], [140, 112], // 中间档按系统缩放 ×0.8 折算
    [150, 120], // ← 实机 4K@150% 的校准锚点（用户指定：不是 125）
    [160, 125], [175, 125], [200, 125], // 160% 起被上限收敛到 125
    [225, 125], [250, 125], [300, 125], [500, 125], // ← 修复点：以前 225% 以上会被当成异常读数掉回 100%
  ]) {
    setDisplay(3840, 2160, scale)
    assert.equal(ev.systemZoom(), scale, `系统 ${scale}% 应被当成合法缩放值`)
    assert.equal(ev.defaultWebZoomPct(), expected, `4K 屏系统 ${scale}% → 默认 ${expected}%`)
  }

  // 2K 级屏：物理短边 ≤ 1700（2560×1440 / 2560×1600 / 3440×1440）不放大，恒 100%
  for (const [w, h] of [[2560, 1440], [2560, 1600], [3440, 1440]]) {
    for (const scale of [100, 125, 130, 150, 175, 200, 250]) {
      setDisplay(w, h, scale)
      assert.equal(ev.defaultWebZoomPct(), 100, `${w}×${h} @ ${scale}% → 默认 100%`)
    }
  }
  // 1080p 这类更小的屏同样不放大
  setDisplay(1920, 1080, 150)
  assert.equal(ev.defaultWebZoomPct(), 100, '1080p@150% → 默认 100%')

  // 读不到屏幕尺寸：退回纯公式（fail-open 到原行为，不抛错）
  disp.size = undefined
  disp.scaleFactor = 1.5
  assert.equal(ev.defaultWebZoomPct(), 120, '无屏幕尺寸读数时退回原公式')

  // 异常读数（失败、0、明显不是缩放值）：fail-closed 回退 100%，不抛错也不算出离谱的值
  setDisplay(3840, 2160, 150)
  for (const bad of [0, 0.5, NaN, 6]) {
    disp.scaleFactor = bad
    assert.equal(ev.systemZoom(), 100, `异常读数 ${bad} 应回退 100`)
    assert.equal(ev.defaultWebZoomPct(), 100)
  }
  const throwing = new Function(names[0], names[1], names[2], src + '\nreturn defaultWebZoomPct')(
    true, { getPrimaryDisplay: () => { throw new Error('no display') } }, 1700,
  )
  assert.equal(throwing(), 100, '读显示器失败也要有确定结果')

  // 非 Windows：不读系统缩放，恒 100%
  const mac = new Function(names[0], names[1], names[2], src + '\nreturn defaultWebZoomPct')(
    false, { getPrimaryDisplay: () => ({ scaleFactor: 2, size: { width: 1280, height: 720 } }) }, 1700,
  )
  assert.equal(mac(), 100, 'mac / Linux 不做 DPI 校正')
})


test('状态值原样显示：setFromState 不能再按 5% 档取整（104% 不能显示成 105%）', () => {
  const app = read('ui-src/app.js')
  const at = app.indexOf('setFromState(v, defaultV) {')
  assert.ok(at > 0, '找不到 setFromState')
  const block = app.slice(at, app.indexOf('\n    },', at) + 6)
  assert.doesNotMatch(block, /clamp5/, '状态值不做 5% 档取整：显示值必须与实际 cssZoom / webZoom 一一对应')
  assert.match(block, /Number\.isFinite/, '仍要挡住非数字状态值')
  assert.match(block, /value = n/, '状态值原样显示')
  assert.match(block, /defaultValue = d/, '同时同步默认值，供恢复默认按钮判断显隐')
  // 滑块/手动输入仍按 5% 档取整：apply 里保留 clamp5
  assert.match(app, /const apply = \(v, force\) => \{\n\s+const next = clamp5\(Number\(v\)\)/, '用户拖动/输入仍走 5% 档')
})
test('界面缩放控件可见，且 wwwroot 与源码同步', () => {
  const html = read('ui-src/index.html')
  const app = read('ui-src/app.js')
  const builtHtml = read('wwwroot/index.html')
  const builtApp = read('wwwroot/app.js')
  const builtCss = read('wwwroot/styles.css')

  assert.match(html, /<span class="label">界面缩放<\/span>/, '设置页应显示界面缩放')
  assert.doesNotMatch(html, /<div class="row hidden">\s*<span class="label">界面缩放/, '界面缩放不能隐藏')
  assert.match(html, /id="btnUiZoom"[\s\S]*?class="zoom-slider"/, '界面缩放控件应存在')
  assert.match(app, /uiZoomWidget\.setFromState\(state\.zoom, state\.zoomDefault\)/, '控件应跟随主进程状态与默认值')
  assert.match(app, /applyZoom\(state\.cssZoom \?\? state\.zoom\)/, '页面应按主进程下发值应用缩放')
  assert.match(builtHtml, /id="btnUiZoom"[\s\S]*?class="zoom-slider"/, 'wwwroot 未同步：请执行 npm run build:assets')
  assert.match(builtApp, /slider\.addEventListener\('input'/, 'wwwroot 未同步：请执行 npm run build:assets')
  assert.match(builtCss, /\.zoom-reset\.is-hidden \{/, 'wwwroot 未同步：请执行 npm run build:assets')
})