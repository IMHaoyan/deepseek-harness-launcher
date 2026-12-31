// DSHL 浏览器壳脚本：纯 tab 条渲染 + 意图上报（页面视图由主进程 WebContentsView 原生挂载，零闪烁）
'use strict';

const $ = (id) => document.getElementById(id);
const send = (name, payload) => window.browserBridge.send(name, payload);

let state = { tabs: [], activeId: null, rightId: null, splitOn: false, splitRatio: 0.5, maximized: false, tabsEnabled: false, consoleOpen: false, update: null, pluginRecovery: null };
let restartErrTimer = null; // 重启失败的红字提示窗口：期间 render 不覆盖按钮文案
let actionsExpanded = false; // 侧栏收起时，刷新/重启组是否已点开

// DSH 侧就绪说明（徽标悬停提示用）。口径与控制台「立即更新」按钮的 tooltip 完全一致，
// 避免同一个就绪状态在两处说成两样；拿不到形态（老推送/探测失败）时不编造解释，返回空串。
function dshReadyHint(d) {
  if (d.ready) return '（已预装就绪，约 15 秒）';
  if (d.kind === 'source') return '（源码安装，需手动更新）';
  if (d.prewarmed) return '（依赖已缓存，约 1 分钟）';
  if (d.kind === 'global' || d.kind === 'managed' || d.kind === 'npx') return '（约 1-2 分钟）';
  return '';
}

function render() {
  // 标签/分屏恒关（设置页开关已移除）：标题栏只保留 标题 + 最小化/最大化/关闭
  const tabsEnabled = state.tabsEnabled !== false;

  const tabsEl = $('tabs');
  tabsEl.textContent = '';
  if (tabsEnabled) {
    for (const t of state.tabs) {
      const btn = document.createElement('div');
      btn.className = 'tab' + (t.id === state.activeId ? ' active' : '');
      const title = document.createElement('span');
      title.className = 't-title';
      title.textContent = t.title || 'DeepSeek Harness';
      const close = document.createElement('button');
      close.className = 't-close';
      close.title = '关闭标签页';
      close.textContent = '×';
      btn.appendChild(title);
      btn.appendChild(close);
      btn.addEventListener('click', () => send('tabActivate', { id: t.id }));
      close.addEventListener('click', (e) => { e.stopPropagation(); send('tabClose', { id: t.id }); });
      tabsEl.appendChild(btn);
    }
  }

  // 精简形态：标题栏只显示当前页标题
  $('tabs').style.display = tabsEnabled ? '' : 'none';
  $('btnNew').style.display = tabsEnabled ? '' : 'none';
  $('btnSplit').style.display = tabsEnabled ? '' : 'none';
  // 「有更新」徽标：DSHL 或 DSH 任一新版本可用即显示（无更新时整颗隐藏，不占位）；分两档，由主进程的 tier 决定：
  //   有更新（pending）= 检测到新版本，快路径还没备好（下载中 / 预装中，或该形态本来就没有快路径）
  //   可更新（ready）  = 全部可见更新都已就绪（启动器已下载 / DSH 已预装）：点一下就是最快路径
  // 缺 tier 一律按"有更新"渲染（fail-closed：不承诺没有依据的"就绪"）。
  const upd = state.update || {};
  const updLatest = (upd.launcher && upd.launcher.latest) || (upd.dsh && upd.dsh.latest) || '';
  const btnUpdateNotice = $('btnUpdateNotice');
  if (btnUpdateNotice) {
    const updReady = upd.tier === 'ready';
    btnUpdateNotice.classList.toggle('hidden', !updLatest);
    btnUpdateNotice.classList.toggle('ready', !!updLatest && updReady);
    if (updLatest) {
      const label = btnUpdateNotice.querySelector('.update-badge-label');
      if (label) label.textContent = updReady ? '✓ 可更新' : '有更新';
      const parts = [];
      if (upd.launcher && upd.launcher.latest) parts.push('DSHL v' + upd.launcher.latest + (upd.launcher.ready ? '（已下载，点安装）' : '（下载中）'));
      if (upd.dsh && upd.dsh.latest) parts.push('DSH v' + upd.dsh.latest + dshReadyHint(upd.dsh));
      const title = (updReady ? '更新已就绪' : '有新版本') + '：' + parts.join('，') + '。点击查看更新内容';
      btnUpdateNotice.title = title;
      btnUpdateNotice.setAttribute('aria-label', title);
    }
  }

  // 插件冲突恢复入口：DSH 独立窗口也要能一步跳到恢复卡，不能只藏在控制台里
  const pr = state.pluginRecovery || {};
  const btnPR = $('btnPluginRecovery');
  if (btnPR) {
    btnPR.classList.toggle('hidden', !pr.show);
    btnPR.classList.toggle('warn', !!pr.degraded);
    btnPR.textContent = pr.degraded ? '⚠️ 处理插件冲突' : '插件恢复';
    btnPR.title = pr.degraded
      ? 'DSH 界面未就绪：打开恢复页处理插件冲突'
      : '查看插件恢复状态';
    btnPR.setAttribute('aria-label', btnPR.title);
  }

  // 控制台打开时隐藏刷新/重启：控制台内部有自己的操作；关闭后恢复 DSH 快捷动作。
  const active = state.tabs.find((t) => t.id === state.activeId);
  const consoleOpen = !!state.consoleOpen;
  $('btnReload').classList.toggle('hidden', consoleOpen);
  $('btnReload').classList.toggle('warn', !!(active && active.blank));
  $('btnRestart').classList.toggle('hidden', consoleOpen);
  // 侧栏收起：两个按钮收成一个「⋯」；点它才在收起侧栏的右侧展开刷新/重启（见 setActionsExpanded）。
  const sidebarCollapsed = document.documentElement.classList.contains('dshl-sidebar-collapsed');
  const btnActions = $('btnActionsToggle');
  if (btnActions) {
    btnActions.classList.toggle('hidden', consoleOpen || !sidebarCollapsed);
    btnActions.setAttribute('aria-expanded', actionsExpanded ? 'true' : 'false');
  }
  if ((!sidebarCollapsed || consoleOpen) && actionsExpanded) setActionsExpanded(false);

  // 重启 DSH 按钮：与控制台同源（未运行=启动 / 运行中=重启）。启停/交接/重启/插件安装期间禁用并显示进度文案，
  // 避免连点出第二条流程或撞 profile 写锁；失败态由 flashRestartError 短时接管（此间不覆盖）。
  const btnRestart = $('btnRestart');
  if (btnRestart && !restartErrTimer) {
    const phase = state.service || 'ready';
    const pluginBusy = !!(state.pluginBusy || state.pluginSetupRunning);
    const busy = phase === 'starting' || phase === 'stopping' || phase === 'restarting' || pluginBusy;
    btnRestart.disabled = busy;
    setRestartLabel(busy
      ? (phase === 'stopping' ? '停止中…'
        : phase === 'restarting' ? '重启中…'
          : phase === 'starting' ? '启动中…'
            : '装插件中…')
      : (phase === 'stopped' ? '启动' : '重启'));
    btnRestart.title = pluginBusy
      ? '正在安装或变更插件，期间暂缓启动；完成后会自动启动或恢复 DSH 服务'
      : (phase === 'stopped'
        ? '启动 DSH 服务'
        : '重启 DSH 服务（停止 → 启动 → 刷新窗口；会中断正在跑的会话）');
  }
  const titleOnly = $('titleOnly');
  const titleText = $('titleText');
  if (titleOnly && titleText) {
    const text = consoleOpen ? 'DSHL 控制台' : ((active && active.title) || 'DeepSeek Harness');
    titleText.textContent = text;
    // 控制台显示启动器版本；DSH 页面悬停只给当前运行的 DSH 版本号。
    titleText.title = consoleOpen ? (state.launcherVersion ? 'v' + state.launcherVersion : '') : (state.dshVersionText || '');
  }
  const btnConsole = $('btnConsole');
  if (btnConsole) {
    btnConsole.classList.toggle('active', consoleOpen);
    btnConsole.setAttribute('aria-pressed', consoleOpen ? 'true' : 'false');
    btnConsole.title = consoleOpen ? '返回 DeepSeek Harness' : '打开启动器控制台';
    btnConsole.setAttribute('aria-label', btnConsole.title);
  }

  $('btnSplit').classList.toggle('on', state.splitOn);
  $('divider').classList.toggle('hidden', !state.splitOn);

  // 最大化/还原按钮：Edge 式细线图标实时切换（□ ↔ 双层还原）
  const iconMax = $('iconMax');
  const iconRestore = $('iconRestore');
  if (iconMax && iconRestore) {
    iconMax.hidden = !!state.maximized;
    iconRestore.hidden = !state.maximized;
    $('btnMax').title = state.maximized ? '还原' : '最大化';
  }
  document.documentElement.style.setProperty('--ratio', String(state.splitRatio));
}

// ---------- 分隔条拖拽（rAF 节流上报比例） ----------
let dragging = false;
let ratioPending = false;

$('divider').addEventListener('pointerdown', (e) => {
  dragging = true;
  $('divider').classList.add('dragging');
  $('divider').setPointerCapture(e.pointerId);
  e.preventDefault();
});

window.addEventListener('pointermove', (e) => {
  if (!dragging) return;
  const r = Math.min(0.8, Math.max(0.2, e.clientX / window.innerWidth));
  document.documentElement.style.setProperty('--ratio', String(r));
  if (ratioPending) return;
  ratioPending = true;
  requestAnimationFrame(() => {
    ratioPending = false;
    send('splitRatio', r);
  });
});

window.addEventListener('pointerup', () => {
  if (!dragging) return;
  dragging = false;
  $('divider').classList.remove('dragging');
});

// 重启失败的就地提示：按钮红字 5s（环境未就绪 / 端口被占用时主进程还会把DSHL 控制台带到前台）
const RESTART_ERR_TEXT = {
  'env-not-ready': '运行环境未就绪：已打开 DSHL 控制台，请先完成环境安装',
  blocked: '端口被其他程序占用：已打开 DSHL 控制台，可一键换端口',
  'start-failed': '服务启动失败：打开 DSHL 控制台查看日志',
  busy: '服务正在停止或交接中：请稍候再试',
  'profile-busy': '正在安装插件，完成后会自动启动服务',
};

// 文案写在按钮内的 span 上（图标是 SVG，不能被 textContent 冲掉）
function setRestartLabel(text, btn) {
  const target = $('btnRestartLabel') || btn || $('btnRestart');
  if (target) target.textContent = text;
}

function parseResult(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw || '{}')); } catch { return {}; }
}

function flashRestartError(reason, isStart) {
  const btn = $('btnRestart');
  if (!btn) return;
  // busy / profile-busy 不是失败（另一个停止/交接或插件安装流程在途）：只提示稍候，不染红
  const soft = reason === 'busy' || reason === 'profile-busy';
  const failWord = isStart ? '启动失败' : '重启失败';
  if (!soft) btn.classList.add('failed');
  setRestartLabel(reason === 'profile-busy' ? '装插件中' : (soft ? '请稍候' : failWord), btn);
  btn.title = RESTART_ERR_TEXT[reason] || (failWord + '：打开 DSHL 控制台查看日志');
  btn.disabled = true;
  if (restartErrTimer) clearTimeout(restartErrTimer);
  restartErrTimer = setTimeout(() => {
    restartErrTimer = null;
    btn.classList.remove('failed');
    render();
  }, 5000);
}

// ---------- 快捷键（焦点在壳上时；焦点在页面内时由主进程 before-input-event 处理） ----------
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && actionsExpanded) { e.preventDefault(); setActionsExpanded(false); return; }
  if (e.key === 'Escape' && state.consoleOpen) { e.preventDefault(); send('consoleToggle'); return; }
  if (state.tabsEnabled === false) return; // 功能恒关：标签/分屏快捷键一并禁用
  const key = (e.key || '').toLowerCase();
  if (e.ctrlKey && key === '\\') { e.preventDefault(); send('splitToggle'); }
  else if (e.ctrlKey && e.key === 'Delete') { e.preventDefault(); send('closePane'); }
  else if (e.shiftKey && e.altKey && key === 's') { e.preventDefault(); send('swapPanes'); }
});

// ---------- 按钮 ----------
$('btnNew').addEventListener('click', () => send('tabNew'));
$('btnSplit').addEventListener('click', () => send('splitToggle'));
// ---------- 侧栏收起时的折叠动作组 ----------
function setActionsExpanded(open) {
  const collapsed = document.documentElement.classList.contains('dshl-sidebar-collapsed');
  actionsExpanded = !!open && collapsed;
  document.documentElement.classList.toggle('dshl-actions-open', actionsExpanded);
  const toggle = $('btnActionsToggle');
  if (toggle) toggle.setAttribute('aria-expanded', actionsExpanded ? 'true' : 'false');
}
$('btnActionsToggle').addEventListener('click', (e) => {
  e.stopPropagation();
  setActionsExpanded(!actionsExpanded);
});
// 点别处 / 用离开这两个按钮就收起（pointerdown 不拦按钮本身，否则按钮会在 click 前被 display:none 掉）
document.addEventListener('pointerdown', (e) => {
  if (!actionsExpanded) return;
  if (e.target && typeof e.target.closest === 'function' && e.target.closest('#btnActionsToggle, #btnReload, #btnRestart')) return;
  setActionsExpanded(false);
}, true);
$('btnReload').addEventListener('click', () => { setActionsExpanded(false); send('fixPane', { id: state.activeId }); });
// 重启 DSH：与控制台同一入口（停 → 起 → 刷新窗口）；失败就地提示，绝不静默
$('btnRestart').addEventListener('click', async () => {
  setActionsExpanded(false);
  const btn = $('btnRestart');
  if (btn.disabled) return;
  const isStart = (state.service || 'ready') === 'stopped';
  btn.disabled = true; // 状态推送到达前先自锁，避免连点
  try {
    const r = parseResult(await send('restartDsh'));
    // 成功：保持禁用，等主进程状态推送把它切到"重启中…/重启"（避免二次点击叠出第二条流程）
    if (r && r.ok === false) flashRestartError(r.reason, isStart);
  } catch {
    flashRestartError('start-failed', isStart);
  }
});
$('btnConsole').addEventListener('click', () => send('consoleToggle'));
$('btnPluginRecovery').addEventListener('click', () => send('pluginRecovery'));
$('btnUpdateNotice').addEventListener('click', () => send('updateOpen'));
$('btnMin').addEventListener('click', () => send('winMin'));
$('btnMax').addEventListener('click', () => send('winMax'));
$('btnClose').addEventListener('click', () => send('winClose'));

// ---------- 标题栏跟随当前页面缩放 ----------
// 壳的 CSS px 是桌面 DIP、不跟页面缩放：DSH 页面按 webZoom（zoomFactor）、控制台按 consoleZoom（CSS zoom）放大后，
// 标题栏若不按同一比例放大，按钮就会比下面官方 UI 小一圈。--dshl-ui-scale 在 CSS 里撑开标题栏高度与各控件尺寸。
function applyTitlebarScale(s) {
  try {
    const pct = s && s.consoleOpen
      ? (Number(s.cssZoom ?? s.zoom) || 100)
      : (Number(s && s.webZoom) || 100);
    const scale = Math.min(Math.max(pct / 100, 0.5), 3);
    document.documentElement.style.setProperty('--dshl-ui-scale', String(scale));
    // 标题栏高度与 main.js webTitlebarHeight() 用同一取整（Math.round(40×zoom/100)），
    // 否则 104% 时 CSS 是 41.6px、视图顶部是 42px，会露出 0.4px 缝。
    document.documentElement.style.setProperty('--dshl-bar-h', Math.round(40 * scale) + 'px');
  } catch { /* noop */ }
}

// ---------- 标题栏颜色：跟随 DSH（默认）/ 亮色 / 暗色 ----------
// follow(默认) 时标题栏用主题 token 跟随当前可见页面；强制亮/暗时 CSS 用 html[data-dshl-titlebar-color]
// 覆盖颜色变量（几何如侧栏切分仍用实测值），与 DSH 页面本身的主题互不影响。
function applyTitlebarColor(s) {
  try {
    const v = s && (s.titlebarColor === 'light' || s.titlebarColor === 'dark') ? s.titlebarColor : 'dsh';
    document.documentElement.setAttribute('data-dshl-titlebar-color', v);
  } catch { /* noop */ }
}

if (window.browserBridge && typeof window.browserBridge.onPageFocused === 'function') {
  window.browserBridge.onPageFocused(() => { if (actionsExpanded) setActionsExpanded(false); });
}

// 标题栏跟随 DSH 时先按主进程解析出的明暗选静态兜底色（html[data-dshl-theme]），
// 避免 state 与 token 两条消息之间/说明页无 token 时落到系统 prefers-color-scheme。
function applyThemeScheme(theme) {
  try {
    if (theme === 'light' || theme === 'dark') document.documentElement.setAttribute('data-dshl-theme', theme);
  } catch { /* noop */ }
}

// ---------- 初始化 ----------
window.browserBridge.onState((s) => {
  state = s;
  applyTitlebarScale(s);
  applyTitlebarColor(s);
  applyThemeScheme(s && s.theme);
  // state 同包带的当前可见侧主题 token 在 ready 前就应用，避免闪一帧静态兜底色。
  if (s && s.themeTokens) applyDshThemeTokens(s.themeTokens);
  document.body.classList.add('ready');
  render();
});

// ---------- 标题栏跟随官方主题 ----------
// 主进程把 DSH 页面里采到的官方 CSS 变量值转过来（只读投影）。只覆盖 browser.css 的默认色；
// 没采到（老 DSH / 页面还没加载）就保持现在的静态配色。
const DSH_THEME_VAR_MAP = {
  '--bg': '--dsw-specific-sidebar-fill',
  '--text-primary': '--dsw-alias-label-primary',
  '--text-secondary': '--dsw-alias-label-secondary',
  '--border-soft': '--dsw-alias-border-l1',
  '--ghost-hover': '--dsw-alias-interactive-bg-hover',
  '--ghost-active': '--dsw-alias-interactive-bg-hover',
  '--card': '--dsw-alias-bg-layer-1',
  '--danger': '--dsw-alias-state-error-primary',
  '--bg-main': '--dsw-alias-bg-base',
  '--sidebar-divider': '--dsw-alias-border-l3',
  '--dshl-mask-color': '--dsw-alias-bg-mask-1',
  '--dshl-mask-blur': '--dsw-mask-blur',
  '--dshl-radius-sm': '--dsw-radius-sm',
  '--dshl-radius-md': '--dsw-radius-md',
};
function applyDshThemeTokens(json) {
  try {
    const payload = JSON.parse(json);
    if (!payload || typeof payload !== 'object') return;
    const tokens = payload.tokens && typeof payload.tokens === 'object' ? payload.tokens : payload;
    const rootStyle = document.documentElement.style;
    for (const [shellVar, tokenName] of Object.entries(DSH_THEME_VAR_MAP)) {
      const value = tokens[tokenName];
      if (typeof value === 'string' && value) rootStyle.setProperty(shellVar, value);
      else rootStyle.removeProperty(shellVar);
    }
    // payload 若是同一刻解析的明暗，连带切换静态兜底配色（无 token 的说明页尤其依赖它）。
    if (payload.theme === 'light' || payload.theme === 'dark') {
      document.documentElement.setAttribute('data-dshl-theme', payload.theme);
    }
    // 侧栏边界（官方 centerCol 的 left）：顶栏从这里切开，左=侧栏底色、右=主区底色，并补上侧栏分割线。
    const width = Number(payload.sidebarWidth);
    if (Number.isFinite(width) && width > 0) {
      rootStyle.setProperty('--dshl-sidebar-width', width + 'px');
      document.documentElement.classList.add('dshl-sidebar-measured');
    } else {
      rootStyle.removeProperty('--dshl-sidebar-width');
      document.documentElement.classList.remove('dshl-sidebar-measured');
    }
    // 官方 sidebarCol 的 border-right 宽度（页面 CSS px，主进程已乘 webZoom）：
    // 我们的线从 （边界 − 宽度）画到边界，才能和下面的官方线是同一条；否则会右偏。
    const border = Number(payload.sidebarBorderWidth);
    if (Number.isFinite(border) && border > 0) rootStyle.setProperty('--dshl-sidebar-border-width', border + 'px');
    else if (Number.isFinite(border) && border === 0) rootStyle.setProperty('--dshl-sidebar-border-width', '0px');
    else rootStyle.removeProperty('--dshl-sidebar-border-width');
    // 标题栏尺寸倍数不在这里算：由 state 推送里的当前可见页面缩放统一驱动（见 applyTitlebarScale）。
    // 官方打开设置/Modal 时会用 --dsw-alias-bg-mask-1 蒙层压暗页面；我们的顶栏在页面外，跟着同样压暗。
    document.documentElement.classList.toggle('dshl-modal-open', payload.modalOpen === true);
    // 加载/重启阶段官方 AppFrame 还没挂（layoutReady=false）：撤掉旧的侧栏切分和分割线，
    // 整条顶栏铺页面当前底色（body 的 backgroundColor 是官方 boot theme 设的），才和下面加载画面一致。
    document.documentElement.classList.toggle('dshl-page-loading', payload.layoutReady === false);
    const pbg = typeof payload.pageBackground === 'string' ? payload.pageBackground : '';
    if (pbg) rootStyle.setProperty('--dshl-page-bg', pbg);
    else rootStyle.removeProperty('--dshl-page-bg');
    // 侧栏是否收起（官方 AppFrame 的 data-sidebar-collapsed）：收起时把刷新/重启收成一个「⋯」，
    // 点它才在收起的侧栏右侧展开两个按钮；状态一变就收起展开态并重渲染。
    const collapsed = payload.sidebarCollapsed === true;
    const wasCollapsed = document.documentElement.classList.contains('dshl-sidebar-collapsed');
    document.documentElement.classList.toggle('dshl-sidebar-collapsed', collapsed);
    if (collapsed !== wasCollapsed) { setActionsExpanded(false); render(); }
  } catch { /* 非法负载忽略，保留默认色 */ }
}
if (window.browserBridge && typeof window.browserBridge.onThemeTokens === 'function') {
  window.browserBridge.onThemeTokens(applyDshThemeTokens);
}
