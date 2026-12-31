// DSHL 控制台脚本：Electron IPC 桥 + 状态渲染
'use strict';

const $ = (id) => document.getElementById(id);

let consoleToastTimer = null;
let consoleToastHideTimer = null;
function showConsoleToast(text) {
  const el = $('consoleToast');
  if (!el) return;
  clearTimeout(consoleToastTimer);
  clearTimeout(consoleToastHideTimer);
  el.textContent = text;
  el.classList.remove('hidden');
  requestAnimationFrame(() => el.classList.add('show'));
  consoleToastTimer = setTimeout(() => {
    el.classList.remove('show');
    consoleToastHideTimer = setTimeout(() => el.classList.add('hidden'), 200);
  }, 2600);
}

// Electron 桥（preload 暴露 dshBridge；invoke 异步返回 JSON 字符串）
async function cmd(name, value) {
  try {
    const result = await window.dshBridge.cmd(name, value);
    return result ? JSON.parse(result) : null;
  } catch (err) {
    console.error('[dshl] bridge error:', err);
    return null;
  }
}

// 标题栏颜色：跟随 DSH（默认，与当前可见页面主题一致）/ 手动固定亮色 / 暗色
const TITLEBAR_COLOR_VALUES = [
  { key: 'dsh', label: '跟随 DSH' },
  { key: 'light', label: '亮色' },
  { key: 'dark', label: '暗色' },
];
// DSH 更新渠道：latest = npm latest（默认，稳定线）；alpha = npm alpha（预览线）
const DSH_CHANNEL_VALUES = [
  { key: 'latest', label: 'latest' },
  { key: 'alpha', label: 'alpha' },
];
// 启动器自身的更新渠道：latest = GitHub 正式版（默认）；alpha = 预发布版（GitHub prerelease）
const LAUNCHER_CHANNEL_VALUES = [
  { key: 'latest', label: 'latest' },
  { key: 'alpha', label: 'alpha' },
];
// 启动器更新源：auto = GitHub 优先、失败回退国内加速；github = 只用官方；domestic = 只用国内源
const LAUNCHER_SOURCE_VALUES = [
  { key: 'auto', label: '自动' },
  { key: 'github', label: 'GitHub' },
  { key: 'domestic', label: '国内加速' },
];

// ---------- 缩放滑块：5% 一档；右侧文本框实时显示，点击即可输入 ----------
function makeZoomWidget(id, min, max, cmdName, resetCmdName) {
  const root = $(id);
  const slider = root.querySelector('.zoom-slider');
  const valueEl = root.querySelector('.zoom-value');
  const resetEl = root.querySelector('.zoom-reset');
  if (!slider || !valueEl) return { setFromState() {} };

  let value = 100;
  let defaultValue = null;
  let editing = false;
  const clamp5 = (v) => Math.min(max, Math.max(min, Math.round(v / 5) * 5));
  const renderReset = () => {
    // 「恢复默认」只在当前值与系统默认不一致时显示；用 is-hidden（visibility）占位，
    // 拖动滑块经过默认值时轨道宽度不跳，拇指始终跟着鼠标。
    if (!resetEl) return;
    const show = defaultValue !== null && value !== defaultValue;
    resetEl.classList.toggle('is-hidden', !show);
  };
  const render = () => {
    // <input type=range step=5> 会把 104 这类状态值吸附成 105：状态值不是 5 的倍数时临时 step=1，
    // 让滑块位置与实际缩放/文本一致；用户一拖动/输入仍按 apply 里的 5% 档吸附。
    slider.step = (Number.isInteger(value) && value % 5 !== 0) ? '1' : '5';
    slider.value = String(value);
    if (!editing) valueEl.value = value + '%';
    renderReset();
  };
  const apply = (v, force) => {
    const next = clamp5(Number(v));
    const changed = next !== value;
    value = next;
    render();
    if (changed || force) cmd(cmdName, value);
  };

  // 滑块拖动/键盘操作时实时更新显示与实际缩放。
  slider.addEventListener('input', () => {
    editing = false;
    apply(slider.value);
  });

  // 点击文本框进入编辑：去掉百分号并全选，方便直接输入数字。
  valueEl.addEventListener('focus', () => {
    editing = true;
    valueEl.value = String(value);
    requestAnimationFrame(() => valueEl.select());
  });
  valueEl.addEventListener('click', () => {
    if (editing) valueEl.select();
  });
  const finishEdit = () => {
    const raw = parseInt(String(valueEl.value).replace('%', ''), 10);
    editing = false;
    if (Number.isInteger(raw)) apply(raw, true);
    else render();
  };
  valueEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); valueEl.blur(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); editing = false; render(); valueEl.blur(); }
  });
  valueEl.addEventListener('blur', () => {
    if (editing) finishEdit();
    else render();
  });
  if (resetEl) resetEl.addEventListener('click', () => { editing = false; cmd(resetCmdName); });

  return {
    setFromState(v, defaultV) {
      if (editing) return;
      // 状态值原样显示：不再按 5% 档取整（默认 104% 曾被显示成 105%，与实际 zoom 对不上）
      const n = Number(v);
      if (Number.isFinite(n)) value = n;
      const d = Number(defaultV);
      if (Number.isFinite(d)) defaultValue = d;
      render();
    },
  };
}
// 界面缩放：控制台与 DSH 对话页共用同一个比例；「恢复默认」仅在偏离系统默认时显示
const uiZoomWidget = makeZoomWidget('btnUiZoom', 50, 200, 'setUiZoom', 'resetUiZoom');

// ---------- 服务端口控件：单击变输入框（1024–65535），保存后服务自动切换端口 ----------
function initPortWidget() {
  const el = $('btnPort');
  const ui = { value: 3080, editing: false };
  const setText = () => {
    el.textContent = String(ui.value);
    el.setAttribute('aria-label', `服务端口 ${ui.value}，点击修改`);
  };
  setText();
  el.addEventListener('click', () => {
    if (ui.editing) return;
    ui.editing = true;
    const input = document.createElement('input');
    input.type = 'number';
    input.min = 1024;
    input.max = 65535;
    input.step = 1;
    input.value = ui.value;
    input.className = 'zoom-input';
    el.textContent = '';
    el.appendChild(input);
    input.focus();
    input.select();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      ui.editing = false;
      input.remove();
      setText();
    };
    const commit = () => {
      const v = parseInt(input.value, 10);
      if (Number.isInteger(v) && v >= 1024 && v <= 65535) {
        ui.value = v;
        cmd('setPort', v);
      }
      finish();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commit(); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(); }
    });
    input.addEventListener('blur', commit);
  });
  return {
    setFromState(v) {
      if (ui.editing || !Number.isInteger(v)) return;
      ui.value = v;
      setText();
    },
  };
}
const portCtl = initPortWidget();

function buildChips(containerId, items, checkedKey, onPick) {
  const container = $(containerId);
  container.textContent = '';
  for (const item of items) {
    const chip = document.createElement('button');
    chip.className = 'chip';
    chip.textContent = typeof item === 'object' ? item.label : item + '%';
    const key = typeof item === 'object' ? item.key : item;
    if (key === checkedKey) chip.classList.add('checked');
    chip.addEventListener('click', () => onPick(item));
    container.appendChild(chip);
  }
}

// 开关型控件（消息提醒 / 开机自启 / 桌面快捷键模式）：拨杆语义，选中态不再用整块品牌蓝胶囊
function renderToggleChip(id, enabled, labelOn, labelOff) {
  const el = $(id);
  if (!el) return;
  el.classList.toggle('checked', enabled);
  el.setAttribute('aria-checked', enabled ? 'true' : 'false');
  const label = typeof el.querySelector === 'function' ? el.querySelector('.switch-label') : null;
  if (label) label.textContent = enabled ? labelOn : labelOff;
  else el.textContent = enabled ? labelOn : labelOff;
}

// cssZoom：控制台实际使用的 CSS 缩放值；与界面显示值一一对应
function applyZoom(cssZoom) {
  document.documentElement.style.zoom = (cssZoom / 100).toString();
}

function applyTheme(mode) {
  document.documentElement.dataset.theme = mode; // system|light|dark（CSS 处理 system+系统暗色）
}

// 控制台左侧导航宽度跟随 DSH 界面的侧栏宽度（state.consoleNavWidth，已换算成控制台页面 CSS px）。
// 窄窗口（≤960px 媒体查询）仍收成 72px 图标栏：此时不写内联变量，交回 console.css 的媒体查询。
let syncedConsoleNavWidth = 0;
function syncConsoleNavWidthVar() {
  const rootStyle = document.documentElement.style;
  const narrow = typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 960px)').matches;
  if (!syncedConsoleNavWidth || narrow) rootStyle.removeProperty('--console-nav-w');
  else rootStyle.setProperty('--console-nav-w', syncedConsoleNavWidth + 'px');
}
function applyConsoleNavWidthSync(widthPx) {
  const w = Number(widthPx);
  syncedConsoleNavWidth = Number.isFinite(w) && w > 0 ? w : 0;
  syncConsoleNavWidthVar();
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('resize', syncConsoleNavWidthVar);
}

const CONSOLE_PAGE_LABELS = { general: '通用', plugins: '插件管理', env: '运行环境', logs: '日志与反馈', wizard: '首次设置' };
// env 是「通用 → 服务与更新」里的二级页：导航高亮仍落在通用上
const CONSOLE_NAV_IDS = { general: 'navGeneral', plugins: 'navPlugins', env: 'navGeneral', logs: 'navLog' };
// 旧名兼容：概览/设置已合并成「通用」（主进程很多入口还在推 main）；服务与诊断已合并进「日志与反馈」
const CONSOLE_PAGE_ALIASES = { main: 'general', settings: 'general', recovery: 'logs', service: 'logs', log: 'logs' };

function updateConsoleChrome(state) {
  const dot = $('consoleServiceDot');
  const text = $('consoleServiceText');
  const version = $('consoleVersion');
  if (version) version.textContent = state && state.version ? `DSHL v${state.version}` : 'DSHL';
  if (!dot || !text) return;
  const phase = (state && state.phase) || (state && state.running ? 'ready' : 'stopped');
  const pluginBusy = !!(state && ((state.pluginSetup && state.pluginSetup.running)
    || (state.pluginSetupLive && state.pluginSetupLive.preparing)
    || (state.pluginOp && state.pluginOp.busy)));
  dot.className = 'dot';
  if (phase === 'stopping') {
    text.textContent = '服务停止中…';
  } else if (phase === 'starting' || phase === 'restarting') {
    dot.classList.add('running');
    text.textContent = phase === 'restarting' ? '服务重启中…' : '服务启动中…';
  } else if (state && (state.running || state.settling)) {
    dot.classList.add('running');
    text.textContent = '服务运行中';
  } else if (pluginBusy) {
    dot.classList.add('busy');
    text.textContent = '正在安装插件…';
  } else if (state && state.blocked) {
    dot.classList.add('stopped');
    text.textContent = '端口被占用';
  } else {
    dot.classList.add('stopped');
    text.textContent = '服务已停止';
  }
  const statusEl = dot.closest('.console-status');
  if (statusEl) statusEl.title = text.textContent;
}

function showPage(name) {
  name = CONSOLE_PAGE_ALIASES[name] || name;
  // 侧栏离开向导页时复位编辑态与向导定时，防止「预装插件选择」劫持后续的「新手向导」入口及定时器空转
  if (name !== 'wizard') {
    window._pluginSetupEditing = false;
    window._wizardActive = false;
    if (typeof stopWizardTimer === 'function') stopWizardTimer();
    if (typeof stopPluginSetupTimer === 'function') stopPluginSetupTimer();
  }
  window._consolePage = name; // 供「重新可见时校准」判定当前看的是哪一页
  const activeNav = CONSOLE_NAV_IDS[name] || '';
  document.querySelectorAll('#consoleNav .console-nav-item').forEach((el) => {
    const active = el.id === activeNav;
    el.classList.toggle('active', active);
    if (active) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });
  document.title = 'DSHL 控制台 · ' + (name === 'wizard' && window._pluginSetupEditing
    ? '预装插件选择' : (CONSOLE_PAGE_LABELS[name] || '通用'));
  const content = $('consoleContent');
  if (content) content.scrollTop = 0;
  $('pageGeneral').classList.toggle('hidden', name !== 'general');
  $('pagePlugins').classList.toggle('hidden', name !== 'plugins');
  $('pageLog').classList.toggle('hidden', name !== 'logs');
  $('pageEnv').classList.toggle('hidden', name !== 'env');
  $('pageWizard').classList.toggle('hidden', name !== 'wizard');
  if (typeof renderPluginSetupBar === 'function' && window._lastState) renderPluginSetupBar(window._lastState);
  if (name === 'logs') {
    // 进入合并页（运行日志 + 服务与诊断）先拉一次最新状态（检查点列表主进程侧有 5s 缓存）
    void cmd('getState').then((s) => { if (s) render(s); });
    // 非「启动器」来源不走状态推送，进页面时补拉一次，免得看到上一次打开的旧内容
    if ((window._logSource || 'launcher') !== 'launcher') void loadLogSource(window._logSource);
  }
  if (name === 'plugins') {
    // 打开插件页：重读磁盘状态 + 补查 npm 最新版（见 refreshPluginsView）
    void refreshPluginsView(true);
  }
  if (name === 'env') {
    // 打开环境页：拉取安装任务快照 + 强制重新检测
    void cmd('envGetState').then((s) => { if (s) renderEnvSnapshot(s); });
    void cmd('envDetect');
  }
  if (name === 'wizard') {
    // 插件选择始终先于环境流程；环境快照不能覆盖 pending / 插件批次。
    void cmd('envGetState').then((s) => {
      if (!s) return;
      if (s.job) {
        if (s.job.status === 'running' || s.job.status === 'done') window._wizardActive = true;
        renderWizardJob(s.job);
      }
      if (Array.isArray(s.log)) appendWizardLog(s.log.map((e) => (typeof e === 'object' && e.line != null ? e.line : String(e))));
    });
    window._wizardActive = true;
    routeWizard();
  }
}

// 插件页的「重新看一遍」：本地状态每次现读；npm 最新版走主进程 TTL 缓存（过期才补查）。
// 进入页面、窗口重新获得焦点、控制台重新可见时共用 —— 只靠 state 推送会漏：用户在 DSH 里
// 升级插件后切回来时，可能既没有新推送，上一次 npm 查询也还在 10 分钟缓存内。
let pluginsViewRefreshPromise = null;
let pluginsViewRefreshAgain = false;
function refreshPluginsView(force) {
  if (pluginsViewRefreshPromise) {
    pluginsViewRefreshAgain = true;
    return pluginsViewRefreshPromise;
  }
  pluginsViewRefreshPromise = (async () => {
    do {
      pluginsViewRefreshAgain = false;
      const s = await cmd('pluginsGetState');
      if (s) renderPlugins(s, !!force);
      const fresh = await cmd('pluginCheckUpdates');
      if (fresh) renderPlugins(fresh, !!force);
    } while (pluginsViewRefreshAgain);
  })().finally(() => { pluginsViewRefreshPromise = null; });
  return pluginsViewRefreshPromise;
}

function revalidateVisibleConsole() {
  if (window._consolePage !== 'plugins') return;
  void refreshPluginsView(false);
}

if (typeof window.addEventListener === 'function') window.addEventListener('focus', revalidateVisibleConsole);
if (typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => { if (!document.hidden) revalidateVisibleConsole(); });
}
window._consoleVisible = window._consoleVisible !== false;
if (window.dshBridge && typeof window.dshBridge.onConsoleVisibility === 'function') {
  window.dshBridge.onConsoleVisibility((json) => {
    let p = null;
    try { p = JSON.parse(json); } catch { /* noop */ }
    window._consoleVisible = !!(p && p.visible);
    if (window._consoleVisible) revalidateVisibleConsole();
  });
}

// 停在插件页不动时也定期校准：本地状态现读、几乎零成本；npm 最新版仍受主进程 TTL 约束，不会刷接口。
if (typeof setInterval === 'function') setInterval(() => {
  if (!window._consoleVisible || window._consolePage !== 'plugins') return;
  if (pluginsViewRefreshPromise) return;
  void refreshPluginsView(false);
}, 15000);

function render(state) {
  updateConsoleChrome(state);
  window._lastState = state;
  renderNodeGate(state.nodeGate);
  window._running = !!state.running;
  window._firstRun = !!state.firstRun;
  window._pluginOpBusy = !!(state.pluginOp && state.pluginOp.busy);
  window._pluginSetupLive = state.pluginSetupLive || null;
  renderPluginSetup(state.pluginSetup, state.pluginSetupPlugins, state.pluginSetupLive);
  renderPluginSetupBar(state);

  // 最低端版本行：启动器版本 / DSH 版本（DSH 优先取环境探测的已安装版本，回退更新器记录；点击打开对应的 GitHub Release）
  const lvEl = $('launcherVersion');
  if (lvEl) {
    const launcherVer = state.version ? `v${state.version}` : '';
    lvEl.textContent = launcherVer || '-';
    lvEl.title = launcherVer
      ? `${launcherVer} · 在 GitHub 打开此版本的 Release`
      : '在浏览器打开 GitHub Releases 页面';
  }
  const dshV = (state.env && state.env.dsh && state.env.dsh.version) || (state.dshUpdate && state.dshUpdate.current) || '';
  const dshKind = state.env && state.env.dsh ? state.env.dsh.kind : '';
  const dshKindLabel = ENV_KIND_LABELS[dshKind];
  // 已安装的这一版**就是**渠道最新版、且只挂在 next 上时，同样标注 (next)：升级完成后标记不会消失，
  // 直到上游把它推到 alpha/latest —— 判定仍来自每次检查的 latestTag，所以下次检查一变标记就没了。
  const dshUpd = state.dshUpdate || null;
  const installedFromNext = !!(dshUpd && dshUpd.latestTag === 'next' && dshV && dshUpd.latest === dshV);
  const dshNextMark = installedFromNext ? ' (next)' : '';
  const dshVerText = dshV ? `v${dshV}${dshNextMark}` : (state.env ? '未安装' : '检测中…');
  const dshVerEl = $('dshVersion');
  if (dshVerEl) {
    dshVerEl.textContent = dshVerText;
    dshVerEl.title = dshV && state.env && state.env.dsh && state.env.dsh.dir
      ? `v${dshV}${installedFromNext ? ' · 目前只发布在 npm next（候选发布），上游推到 alpha/latest 后此标记会自动消失' : ''} · ${dshKindLabel || ''} · ${state.env.dsh.dir} · 在 GitHub 打开此版本的 Release`
      : '在浏览器打开 GitHub Releases 页面';
  }
  // DSH 更新渠道（设置页）：latest / alpha，切换后主进程立即按新渠道重新检查
  const dshChannel = (state.dshUpdate && state.dshUpdate.channel) || 'latest';
  if (window._lastDshChannel !== dshChannel) {
    window._lastDshChannel = dshChannel;
    buildChips('dshChannelChips', DSH_CHANNEL_VALUES, dshChannel, (c) => cmd('setDshChannel', c.key));
  }
  // 启动器更新渠道（设置页）：latest = 只收正式版，alpha = 预发布版；同样切完立即重查
  const launcherChannel = state.launcherChannel === 'alpha' ? 'alpha' : 'latest';
  if (window._lastLauncherChannel !== launcherChannel) {
    window._lastLauncherChannel = launcherChannel;
    buildChips('launcherChannelChips', LAUNCHER_CHANNEL_VALUES, launcherChannel, (c) => cmd('setLauncherChannel', c.key));
  }
  // 启动器更新源（设置页）：auto = GitHub 优先、失败回退国内加速；显式选择后不做跨源回退
  const launcherSource = state.launcherUpdateSource === 'github' || state.launcherUpdateSource === 'domestic'
    ? state.launcherUpdateSource
    : 'auto';
  if (window._lastLauncherSource !== launcherSource) {
    window._lastLauncherSource = launcherSource;
    buildChips('launcherSourceChips', LAUNCHER_SOURCE_VALUES, launcherSource, (c) => cmd('setLauncherSource', c.key));
  }

  // 状态
  const running = window._running;
  // 启动中/重启中：服务进程已起但端口还没就绪（或看护正在重启）。此时不能显示"已停止"，
  // 也不能让"启动服务"按钮可点（再点一次会命中 startServer 的早退 → 误报"服务已就绪"）。
  const phase = state.phase || (running ? 'ready' : 'stopped');
  const stopping = phase === 'stopping';
  // 交接裁决中（DSH 自重启换新进程）：端口可能还在服务，只是我们暂时说不出 PID —— 不能塌成"已停止"
  const settling = !!state.settling;
  const serving = running || (settling && phase === 'ready');
  const starting = phase === 'starting' || phase === 'restarting';
  const pluginSetupBusy = !!((state.pluginSetup && state.pluginSetup.running)
    || (state.pluginSetupLive && state.pluginSetupLive.preparing));
  const pluginOpLocked = !!(window._pluginOpBusy || pluginSetupBusy);
  window._starting = starting;
  window._stopping = stopping;
  const rowDot = $('statusRowDot');
  const rowWrap = $('statusText');
  $('portWarnCard').classList.add('hidden');
  if (stopping) {
    rowWrap.className = 'value strong status-value stopped';
    rowDot.className = 'dot stopped';
    $('statusRowText').textContent = '正在停止服务…';
    $('statusRowText').title = '正在结束服务进程，请稍候';
  } else if (starting) {
    rowWrap.className = 'value strong status-value running';
    rowDot.className = 'dot running';
    $('statusRowText').textContent = phase === 'restarting' ? '服务正在自动重启…' : '正在启动服务…';
    $('statusRowText').title = '服务进程已启动，正在等待端口就绪';
  } else if (serving) {
    rowWrap.className = 'value strong status-value running';
    rowDot.className = 'dot running';
    const ORIGIN_TEXT = { owned: '由本工具启动', claimed: '服务自重启后已接管', external: '接管外部服务' };
    // 缺省按旧字段兜底，兼容控制台先于主进程更新的情况
    const origin = settling && !running ? '正在确认新进程…'
      : (ORIGIN_TEXT[state.origin] || (state.owned ? '由本工具启动' : '接管外部服务'));
    $('statusRowText').textContent = `运行中（${origin}）`;
    const ho = state.handover;
    $('statusRowText').title = settling && !running ? '检测到服务进程更换，正在确认新进程（无需操作）'
      : state.origin === 'claimed' && ho ? `DSH 内部重启换了新进程（PID ${ho.fromPid} → ${ho.toPid}），启动器已认领并继续看护`
        : (state.authPending ? '服务在正常运行，但窗口没有有效登录凭据：先在 DeepSeek Harness 窗口点「刷新页面」，仍不行再点「重启服务以恢复访问」' : '');
  } else if (state.blocked) {
    // 端口被非 DSH 程序占用：拒绝接管，也不允许启动
    rowWrap.className = 'value strong status-value stopped';
    rowDot.className = 'dot stopped';
    $('statusRowText').textContent = '已停止（端口被占用）';
    $('statusRowText').title = state.blocked;
    // 警示卡：完整原因 + 一键换到建议的空闲端口
    $('portWarnCard').classList.remove('hidden');
    $('portWarnDetail').textContent = state.blocked;
    const suggested = Number.isInteger(state.suggestedPort) && state.suggestedPort > 0 ? state.suggestedPort : 0;
    window._suggestedPort = suggested;
    const sw = $('btnPortSwitch');
    sw.classList.toggle('hidden', !suggested);
    if (suggested) sw.textContent = `换到端口 ${suggested} 并启动`;
  } else if (pluginOpLocked) {
    rowWrap.className = 'value strong status-value busy';
    rowDot.className = 'dot busy';
    const opLabel = (state.pluginOp && state.pluginOp.label) || '正在安装预装插件';
    $('statusRowText').textContent = pluginSetupBusy ? '正在安装预装插件（暂缓启动）' : '插件处理中（暂缓启动）';
    $('statusRowText').title = opLabel + '；完成后会自动启动或恢复 DSH 服务';
  } else {
    rowWrap.className = 'value strong status-value stopped';
    rowDot.className = 'dot stopped';
    $('statusRowText').textContent = state.autoRestartStopped ? '已停止（自动恢复已停止，请查看日志）' : '已停止';
    $('statusRowText').title = state.autoRestartStopped ? '服务连续启动失败，自动恢复已停止；请查看日志后手动启动服务' : '';
  }
  $('urlText').textContent = state.url || '-';
  window._currentUrl = state.url || '';

  // 稳定性提示（分级展示）：
  //   info   —— 单次异常退出、无影响：中性一行，主按钮「知道了」，不推恢复、不弹通知（大多数强杀/断电属于这档）
  //   notice —— 24 小时内第 2 次：中性提示"近期连续异常退出 N 次"
  //   alert  —— 配置已回退 / 自动恢复已停止 / 24 小时内 ≥3 次：红卡 + 「打开恢复」主按钮（这档才真需要处理）
  const crashEl = $('crashNote');
  if (crashEl) {
    const notes = [];
    const severity = state.crashSeverity || 'none';
    const alert = severity === 'alert';
    const streak = Number(state.crashStreak) || 0;
    const when = (iso) => fmtLocalTime(iso) || '未知时间';
    // crashNotice 由主进程按「该次崩溃是否已被关闭」下发；缺省时按 lastExit 兜底（兼容旧状态）
    const showCrash = state.crashNotice !== undefined ? !!state.crashNotice : state.lastExit === 'crashed';
    if (showCrash && state.lastExit === 'crashed') {
      if (alert) notes.push(`上次启动器未正常退出（${when(state.lastCrashAt)}），诊断报告已保存到日志目录`);
      else if (severity === 'notice') notes.push(`启动器近期连续异常退出 ${streak} 次（最近一次 ${when(state.lastCrashAt)}）：不影响 DSH 使用，诊断报告已自动保存`);
      else notes.push(`上次启动器异常退出（${when(state.lastCrashAt)}），不影响使用：服务已由启动器重新接管，诊断报告已自动保存`);
    }
    if (state.recoveredAt) {
      notes.push(`服务反复启动失败，已自动回退到上一个正常配置（${when(state.recoveredAt)}）`);
    }
    // 自动恢复已停止：服务不会再被自动拉起 —— 这条才是真需要用户处理的
    if (state.autoRestartStopped) {
      notes.push('自动恢复已停止，服务保持停止状态');
    }
    // 服务起来了 ≠ 插件起来了：DSH 对「bundle 被跳过 / 行没激活」只写 stderr、退出码 0，
    // 所以它既不是启动失败、也不会有任何主动提示 —— 插件就那么静默地没工作。
    // 有 required 插件失败时 DSH 会直接给一张 Failed to load plugins 页：这条必须升级成
    // "界面未就绪"，并把恢复页的主操作（按插件禁用 / 安全模式）露出来，不能只留一行中性提示。
    // ★ 不能只在 notActive.length 里判断：失败的常是 DSH 自带的 @deepseek-ai/* UI 包，
    //   它们在插件页没有卡片，notActive 会是空的，但 pluginUi.degraded 已经是 true。
    const pu = state.pluginUi || {};
    const pluginDegraded = !!pu.degraded;
    // 忽略清单里的包（如电脑操作）即使装着并在插件页显示真实状态，也不拉高主页面的全局警示
    const notActive = (state.plugins || []).filter((p) => p && p.activation && !p.ignored);
    const suspects = Array.isArray(pu.suspects) ? pu.suspects : [];
    const criticalIssues = Array.isArray(pu.issues) ? pu.issues.filter((x) => x && x.critical) : [];
    if (notActive.length || pluginDegraded) {
      if (pluginDegraded) {
        // 界面未就绪时先点名疑似冲突插件；没有归因结果再列 required 条目。
        // 不能拿 notActive 里的 dsh-mcp-client 来顶替 —— 它不是这次界面失败的原因。
        if (suspects.length) {
          const names = suspects.slice(0, 3).map((s) => (s.name || s.npm) + (s.disabled ? '（已临时禁用）' : ''));
          notes.push(`DSH 界面未就绪：疑似冲突插件 ${names.join('、')} → 可在恢复页处理`);
        } else {
          const names = criticalIssues.slice(0, 3).map((x) => x.packageName || x.entryId).filter(Boolean);
          const count = Number(pu.requiredCount) || criticalIssues.length || 1;
          notes.push(`DSH 界面未就绪：${count} 个界面必需插件未激活${names.length ? '：' + names.join('、') : ''}`
            + ' → 可在恢复页禁用疑似冲突插件或使用安全模式');
        }
      } else if (notActive.length) {
        const names = notActive.slice(0, 3).map((p) => p.name || p.subtitle || p.id);
        notes.push(`${notActive.length} 个插件未生效（重启不会改变）：${names.join('、')}`
          + `${notActive.length > 3 ? ' 等' : ''} → 可在「插件管理」页查看`);
      }
    }
    const noteSig = notes.join('||');
    window._crashNoteSig = noteSig;
    const dismissedBySession = !!noteSig && window._crashNoteDismissedSig === noteSig;
    crashEl.classList.toggle('env-warning', alert || pluginDegraded); // 插件冲突也要用警示卡，而不是中性一行
    crashEl.classList.toggle('hidden', notes.length === 0 || dismissedBySession);
    if (notes.length) {
      const t = $('crashNoteText');
      if (t) {
        t.textContent = ((alert || pluginDegraded) ? '⚠ ' : '') + notes.join('；');
        t.classList.toggle('muted', !alert && !pluginDegraded); // 中性：次要色、常规字重
      }
    }
    // 按钮主次随分级变化：非 alert 时「知道了」是主按钮，恢复入口降级为「查看恢复页」，
    // 同时收起「导出诊断」（诊断报告本就自动生成，"导出"是给需要提交问题的人用的，放在恢复页里）
    const recoverBtn = $('btnCrashNoteRecover');
    const diagBtn = $('btnCrashNoteDiag');
    const closeBtn = $('btnCrashNoteClose');
    if (recoverBtn) {
      recoverBtn.textContent = pluginDegraded ? '处理插件冲突' : (alert ? '打开恢复' : '查看恢复页');
      recoverBtn.classList.toggle('primary', alert || pluginDegraded);
    }
    if (diagBtn) diagBtn.classList.toggle('hidden', !alert && !pluginDegraded);
    if (closeBtn) closeBtn.classList.toggle('primary', !alert && !pluginDegraded);
  }

  // 启动/重启 合一按钮：运行中 = 重启 DSH（停 → 起 → 刷新独立窗口），未运行 = 启动 DSH。
  // 单纯的"停止"只留在恢复页：日常停一下没有出口（停了还得手动起、窗口停在未启动说明页），不如一键重启。
  const toggle = $('btnToggle');
  const togglePluginLocked = !serving && pluginOpLocked;
  const busy = starting || stopping || settling || togglePluginLocked; // 启动/重启/停止/交接裁决/插件安装中一律禁用，避免重复点击或撞锁
  toggle.textContent = stopping ? '停止中…'
    : starting ? (phase === 'restarting' ? '重启中…' : '启动中…')
      : settling ? '确认中…'
        : togglePluginLocked ? '插件安装中…'
          : (serving ? '重启 DSH' : '启动 DSH');
  toggle.disabled = busy;
  toggle.classList.toggle('primary', !serving && !busy);
  toggle.title = togglePluginLocked
    ? '正在安装或变更插件，期间不能同时启动服务；完成后会自动启动'
    : serving
      ? '停止并重新启动服务，然后刷新独立窗口（会中断正在运行的会话）'
      : '启动服务；环境未就绪时会引导到环境页';

  // 开关 chip
  renderToggleChip('btnNotify', state.notify !== false, '开启', '关闭');
  renderToggleChip('btnAuto', !!state.autostart, '开启', '关闭');

  // 运行环境：状态卡 + 主页面警示行；未就绪时首次自动进入环境页
  renderEnvSummary(state.env);

  // DSH 新版本卡片（检测自动、更新手动）
  renderDshUpdate(state.dshUpdate);

  // 只按真实环境、服务与插件批次状态推进，不用等待时长冒充成功。
  if (window._wizardActive) routeWizard();

  // 插件页：卡片完全由 state.plugins 驱动；新增插件不需要改这里
  // 插件操作锁（profile 写锁）：主进程同一时刻只允许一个流程改 profile。页面必须让
  // 「别的卡片/按钮」一起进入禁用态，否则用户点了才收到「另一个插件操作正在进行」的失败，
  // 看起来像插件坏了（2026-10-19 日志里就有一串这样的 profile-lock 拒绝）。
  window._pluginOpBusy = !!(state.pluginOp && state.pluginOp.busy)
  window._pluginVersionQueryErrors = Array.isArray(state.pluginVersionQueryErrors) ? state.pluginVersionQueryErrors : []
  renderPlugins(state.plugins);
  renderInstallAll(state.pluginInstallAll, state.plugins);
  renderPendingRestart(state.pluginPendingRestart);
  renderPluginEnvIssue(state.pluginEnvIssue, state.pluginEnvNote);
  void renderPluginGateNotice(state.pluginGateNotice);

  // 通知分类开关（设置页）+ 桌面快捷键模式状态 + 恢复页（检查点/回退记录/服务操作）
  renderNotifyCategories(state.notifyCategories);
  renderDesktopShell(state.desktopShell);
  renderRecovery(state);
  renderPluginRecovery(state.pluginUi);
  // 插件冲突常驻跳转：警示卡被「知道了」关掉后，主页面仍要有一条路到恢复卡
  {
    const jump = $('btnPluginRecoveryJump');
    if (jump) {
      const pu = state.pluginUi || {};
      // 恢复完成的隔离记录不再常驻主页面：未就绪或用户主动进入的安全模式才需要入口。
      // 隔离记录的恢复入口在插件页工具栏，不需要一直占着主页面。
      const showJump = pluginRecoveryVisible(pu);
      jump.classList.toggle('hidden', !showJump);
      jump.classList.toggle('primary', !!pu.degraded);
      jump.textContent = pu.degraded ? '处理插件冲突' : '查看插件恢复状态';
      jump.title = pu.degraded
        ? '打开恢复页：禁用疑似冲突插件或使用安全模式'
        : '查看已临时禁用的插件并恢复';
    }
  }

  // 界面缩放微调按钮（拖动/双击输入；值变化时应用；同时作用于控制台与 DSH 页）
  uiZoomWidget.setFromState(state.zoom, state.zoomDefault);
  if (window._lastZoom !== state.zoom) {
    window._lastZoom = state.zoom;
    applyZoom(state.cssZoom ?? state.zoom);
  }
  portCtl.setFromState(state.port || 3080);

  // 控制台自身明暗跟随 DSH 解析结果（state.theme = light/dark，拿不到时为 system 跟随系统）
  const resolvedTheme = state.theme || 'system';
  if (window._lastTheme !== resolvedTheme) {
    window._lastTheme = resolvedTheme;
    applyTheme(resolvedTheme);
  }
  // 标题栏颜色 chips（仅值变化时重建，避免打断点击）
  const titlebarColor = state.titlebarColor || 'dsh';
  if (window._lastTitlebarColor !== titlebarColor) {
    window._lastTitlebarColor = titlebarColor;
    buildChips('titlebarColorChips', TITLEBAR_COLOR_VALUES, titlebarColor, (t) => cmd('setTitlebarColor', t.key));
  }
  // 控制台侧栏宽度跟随 DSH 界面侧栏（同一缩放下屏幕宽度一致）
  const navWidth = Number(state.consoleNavWidth);
  if (window._lastConsoleNavWidth !== navWidth) {
    window._lastConsoleNavWidth = navWidth;
    applyConsoleNavWidthSync(navWidth);
  }

  // 日志区：只在选中「启动器」时跟随状态推送；其它来源按需拉取（见 loadLogSource）
  renderLogCause(state);
  if ((window._logSource || 'launcher') === 'launcher') {
    const el = $('logFull');
    const rawLog = state.log || '';
    if (el) {
      if (window._logClearedBase !== undefined) {
        if (rawLog && rawLog !== window._logClearedBase) {
          const added = rawLog.startsWith(window._logClearedBase) ? rawLog.slice(window._logClearedBase.length).replace(/^\r?\n/, '') : rawLog;
          if (added) {
            window._logClearedBase = undefined;
            el.textContent = added;
          }
        }
      } else if (el.textContent !== (rawLog || '暂无日志')) {
        el.textContent = rawLog || '暂无日志';
      }
    }
  }
}

// ---------- 运行环境（检测结果 + 一键安装向导） ----------

const ENV_KIND_LABELS = {
  source: '源码仓库',
  global: '全局 npm 安装',
  npx: 'npx 缓存',
  managed: '托管安装',
  none: '未安装',
};

// 卡片：{ badge: 'ok'|'warn'|'bad'|'optional', name, version, detail, item, btnLabel, actHtml }
// optional = 可选组件未装（不影响使用，用中性提示而不是故障红叉）
// btnLabel → 单项安装按钮（data-env-item，走事件委托）；actHtml → 自定义动作块（需要自己的 payload 时用）
const ENV_BADGE_ICON = { ok: '✓', warn: '⚠', bad: '✕', optional: '–' };

function envCardHtml(c) {
  const actions = c.actHtml
    ? `<div class="env-card-actions">${c.actHtml}</div>`
    : c.btnLabel
      ? `<div class="env-card-actions"><button class="btn sm" data-env-item="${esc(c.item)}">${esc(c.btnLabel)}</button></div>`
      : '';
  return `<div class="env-card">
    <div class="env-card-head">
      <span class="env-badge env-badge-${esc(c.badge)}">${ENV_BADGE_ICON[c.badge] || '✕'}</span>
      <span class="env-card-name">${esc(c.name)}</span>
      <span class="env-card-version">${esc(c.version || '')}</span>
    </div>
    <div class="env-card-detail">${c.detailHtml != null ? c.detailHtml : esc(c.detail || '')}</div>
    ${actions}
  </div>`;
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

function missingEnvItems(env) {
  const items = [];
  if (!env) return items;
  if (env.node && env.node.status !== 'ok') items.push('node');
  if (env.pnpm && env.pnpm.status !== 'ok') items.push('pnpm');
  if (env.dsh && env.dsh.status !== 'ok') items.push('dsh');
  if (env.plugin && env.plugin.status !== 'ok') items.push('plugin');
  return items;
}

// missingEnvItems 返回的是主进程协议里的键名（envInstall 按它执行）；界面文案必须映射成用户看得懂的名字
const ENV_MISSING_LABELS = {
  node: 'Node.js',
  pnpm: 'pnpm',
  dsh: 'DeepSeek Harness',
  plugin: '桌面通知',
};

// Node.js 升级的唯一入口（首页状态卡 / 运行环境页的「Node.js 升级」卡共用）：
// 先讲清代价（停服务、msi 需一次管理员授权），确认后把"升级"作为事实交给主进程；
// 任务启动成功后切到运行环境页 —— 进度、日志、重试按钮都在那里，保证每个动作都有可见结果。
async function startNodeUpgrade() {
  const up = (window._envSummary && window._envSummary.nodeUpgrade) || {};
  const targetMajor = up.targetMajor || 26;
  const ok = await confirmDialog({
    title: `升级 Node.js 到 ${targetMajor} LTS？`,
    body: '升级会先停止 DSH 服务（升级期间服务不可用），完成后自动恢复；若升级失败，也会尝试自动恢复服务。\n\n'
      + `本次无需管理员授权：为 dshl 安装一份 Node.js ${targetMajor}，不改动系统里现有的 Node 安装与 PATH 顺序；全局包仍落在 %APPDATA%\\npm。`,
    confirmText: '开始升级',
    danger: true,
  });
  if (!ok) return;
  const r = await cmd('envInstall', { items: ['node'], forceNodeInstall: true, nodeUpgrade: true, nodeInstallMode: 'user' });
  if (!r || r.ok === false) {
    showConsoleToast('✕ Node.js 升级启动失败：' + ((r && r.error) || '无响应，请查看日志'));
    return;
  }
  showPage('env');
}

function renderEnvSummary(env) {
  window._envSummary = env;
  // 主页面警示卡
  const warnCard = $('envWarnCard');
  if (env && (!env.ready || !env.pnpmReady)) {
    warnCard.classList.remove('hidden');
    // 详情 = 具体问题列表 + 原始状态速览（node/dsh/plugin/ready），排查时一眼定位
    const issues = (env.issues && env.issues.length) ? env.issues.join('；') : '检测到运行环境缺失';
    const raw = `[node=${env.node ? env.node.status : '?'}, pnpm=${env.pnpm ? env.pnpm.status + '/' + (env.pnpm.version || '-') : '?'}, dsh=${env.dsh ? env.dsh.status + '/' + env.dsh.kind : '?'}, plugin=${env.plugin ? env.plugin.status : '?'}, ready=${env.ready}]`;
    $('envWarnDetail').textContent = issues + ' ' + raw;
    // 仅首次运行自动进入新手向导；已有用户的运行环境缺失由启动流程打开环境页，"新手向导"仍可从环境页手动进入。
    if (!window._envAutoShown && window._firstRun) {
      window._envAutoShown = true;
      window._wizardActive = true;
      showPage('wizard');
    }
  } else {
    warnCard.classList.add('hidden');
  }

  // 状态卡仅在摘要变化时重建（广播频繁，避免打断交互）
  const envJson = JSON.stringify(env);
  if (window._lastEnvJson === envJson) return;
  window._lastEnvJson = envJson;

  // 首页状态卡的 Node.js 升级行：只在真有"可升级事实"时出现（不常驻、不占版面）；
  // 文案与按钮跟着 mode 走（msi 需一次管理员授权 / 用户级免授权），点击走同一入口。
  {
    const up = env && env.nodeUpgrade;
    const row = $('nodeUpgradeRow');
    const btn = $('btnNodeUpgrade');
    if (row && btn && up) {
      const targetMajor = up.targetMajor || 26;
      $('nodeUpgradeVersion').textContent = `v${up.from}`;
      $('nodeUpgradeHint').textContent = `可升级到 Node.js ${targetMajor} LTS（免管理员授权）`;
      btn.textContent = `升级到 ${targetMajor} LTS`;
      btn.title = '升级会先停止服务，安装 dshl 专用 Node.js 副本（免管理员授权，不改动系统现有 Node 与 PATH 顺序），完成后自动恢复服务';
    }
    // 显隐统一由"有没有升级事实 + 有没有待执行的 DSH 更新"决定（见 applyNodeUpgradeVisibility）
    applyNodeUpgradeVisibility();
  }

  // 环境页状态卡
  if (!env) {
    $('envCards').innerHTML = '<div class="env-card"><div class="env-card-detail">环境检测中…</div></div>';
    const btn = $('btnEnvInstallAll');
    btn.disabled = true;
    $('envInstallHint').textContent = '检测中…';
    return;
  }
  const cards = [];
  {
    const n = env.node;
    const badge = n.status === 'ok' ? 'ok' : n.status === 'tooOld' ? 'warn' : 'bad';
    const version = n.version ? `v${n.version}` : '';
    const detail = n.status === 'ok'
      ? (n.source === 'user' ? '用户级安装' : n.source === 'managed' ? '托管安装' : n.source === 'config' ? '手动指定' : n.source === 'gate-pin' ? '由启动器安装' : '系统检测') + (n.path ? ` · ${n.path}` : '')
      : n.status === 'tooOld' ? `版本过低（需要 ${env.engineRange || '22.19+/24+'}）${n.path ? ' · ' + n.path : ''}`
      : n.path ? `配置的路径不可用：${n.path}` : '未检测到 Node.js';
    // 升级卡存在时 Node 卡不再给安装入口：真实动作会走官方 MSI major upgrade（需管理员授权），
    // 文案若仍是「安装 Node.js（用户级）」就与真实动作不符；升级统一由下面的「Node.js 升级」卡承担。
    cards.push({ badge, name: 'Node.js', version, detail, item: 'node', btnLabel: n.status === 'ok' || env.nodeUpgrade ? '' : '安装 Node.js' });
  }

  // Node.js 升级（旧版 Node → 26 LTS）：是否存在由主进程探测后放在 env.nodeUpgrade 里，
  // 渲染层只消费事实、不做版本判断。点击后统一免授权安装用户级副本，不改动系统现有 Node 与 PATH 顺序。
  if (env.nodeUpgrade) {
    const up = env.nodeUpgrade;
    const targetMajor = esc(up.targetMajor);
    const detailHtml = `当前 Node.js 位于 ${esc(up.dir)}。升级到 Node.js ${targetMajor} LTS 无需管理员授权：`
      + '为 dshl 安装一份用户级 Node.js 副本，不改动系统现有 Node 安装与 PATH 顺序；升级前自动停止服务、完成后自动恢复；'
      + '全局包仍落在 %APPDATA%\\npm。';
    cards.push({
      badge: 'warn',
      name: 'Node.js 升级',
      version: `v${esc(up.from)}`,
      detailHtml,
      actHtml: `<button class="btn sm" data-env-act="upgrade-node">升级到 Node.js ${targetMajor} LTS（免管理员授权）</button>`,
    });
  }

  {
    const p = env.pnpm;
    const badge = p && p.status === 'ok' ? 'ok' : p && p.status === 'mismatch' ? 'warn' : 'bad';
    const version = p && p.version ? `v${p.version}` : '';
    const detail = p && p.status === 'ok'
      ? (p.source === 'corepack' ? 'Corepack 管理' : p.source === 'npm-global' ? 'npm 全局安装' : 'PATH 安装') + (p.path ? ` · ${p.path}` : '')
      : p && p.status === 'mismatch'
        ? `版本不匹配：当前 v${p.version}，期望 v${p.expectedVersion}（dsh plugin / 插件市场需要）${p.path ? ` · ${p.path}` : ''}`
        : '未检测到 pnpm（dsh plugin / 插件市场需要）';
    cards.push({ badge, name: 'pnpm', version, detail, item: 'pnpm', btnLabel: p && p.status === 'ok' ? '' : '安装/对齐 pnpm' });
  }
  {
    const d = env.dsh;
    const badge = d.status === 'ok' ? 'ok' : d.status === 'unbuilt' ? 'warn' : 'bad';
    const version = d.version ? `v${d.version}` : '';
    const kindLabel = ENV_KIND_LABELS[d.kind] || d.kind || '未安装';
    let detail = `${kindLabel}` + (d.dir ? ` · ${d.dir}` : '');
    if (d.status === 'unbuilt') detail = '源码仓库已检出，但尚未构建（缺少 apps/cli/lib/bin.js，需 pnpm install && pnpm run build）';
    if (env.source && env.source.found && !env.source.built && d.kind !== 'source') detail += ` · 当前回退到${kindLabel}，构建源码后自动优先使用源码版`;
    cards.push({ badge, name: 'DeepSeek Harness', version, detail, item: 'dsh', btnLabel: d.status === 'ok' ? '' : '安装 DSH（全局 npm）' });
  }
  {
    const p = env.plugin;
    const badge = p.status === 'ok' ? 'ok' : 'optional';
    const detail = p.status === 'ok' ? (p.path || '') : '不装也能正常使用，只是少了完成/提问的托盘提醒';
    cards.push({ badge, name: '桌面通知（可选）', version: '', detail, item: 'plugin', btnLabel: p.status === 'ok' ? '' : '安装桌面通知' });
  }
  // Node 的"旧布局"：dshl 曾用官方 zip 把 Node 装到用户级目录，全局包（含 DSH）也跟着落在那里。
  // 现在默认改用官方安装包（与 nodejs.org 的 .msi 一致），这类机器可以一次性迁移过去。
  // 只在确实存在旧布局时出现（legacyNode 由主进程的环境探测给出），显示什么就代表能做什么。
  if (env.legacyNode && env.legacyNode.dir) {
    const others = Array.isArray(env.legacyNode.otherGlobals) ? env.legacyNode.otherGlobals : [];
    const detailHtml = `当前是 dshl 的用户级安装（${esc(env.legacyNode.dir)}），全局包跟随放在该目录内。`
      + '迁移会安装官方 Node.js 安装包（与官网 .msi 一致，落位 Program Files 并注册进「应用和功能」），'
      + '把 DSH 装到全局根 %APPDATA%\\npm，然后只清理旧目录里 DSH 自己那份'
      + (others.length ? `；目录下另外 ${others.length} 个全局包不会被迁移、也不会被删除。` : '。');
    cards.push({
      badge: 'warn',
      name: 'Node.js 安装方式',
      version: env.legacyNode.version ? `v${env.legacyNode.version}` : '',
      detailHtml,
      actHtml: '<button class="btn sm" data-env-act="migrate-msi">迁移到官方安装（需一次管理员授权）</button>',
    });
  }
  $('envCards').innerHTML = cards.map(envCardHtml).join('');

  const missing = missingEnvItems(env);
  const jobRunning = !!(window._envJob && window._envJob.status === 'running');
  const btn = $('btnEnvInstallAll');
  btn.disabled = missing.length === 0 || jobRunning;
  if (jobRunning) {
    document.querySelectorAll('#envCards button[data-env-item], #envCards button[data-env-act]')
      .forEach((b) => { b.disabled = true; });
  }
  const missingLabels = missing.map((k) => ENV_MISSING_LABELS[k] || k);
  const coreMissing = missing.some((k) => k !== 'plugin');
  $('envInstallHint').textContent = missing.length === 0 ? '环境已就绪 ✓'
    : coreMissing
      ? `缺失：${missingLabels.join('、')}（安装过程实时显示进度与日志）`
      : `可选组件未安装：${missingLabels.join('、')}（不影响使用；安装过程实时显示进度与日志）`;
}

// 安装任务视图：阶段列表 + 进度条 + 阶段说明 + 日志
function renderEnvJob(job) {
  if (!job) return;
  window._envJob = job;
  window._lastInstallItems = job.items || [];
  $('envProgressWrap').classList.remove('hidden');
  const stagesEl = $('envStages');
  if (JSON.stringify(window._envStagesJson) !== JSON.stringify(job.stages)) {
    window._envStagesJson = JSON.stringify(job.stages);
    stagesEl.innerHTML = job.stages.map((s) => `<div class="env-stage ${s.status}">${esc(s.label)}</div>`).join('');
  } else {
    for (let i = 0; i < job.stages.length; i++) {
      const el = stagesEl.children[i];
      if (el) el.className = 'env-stage ' + job.stages[i].status;
    }
  }
  $('envProgressBar').style.width = Math.max(0, Math.min(100, job.percent || 0)) + '%';
  const running = job.status === 'running';
  if (running) {
    $('envStageText').textContent = job.stageText || '准备中…';
  } else if (job.status === 'done') {
    const setupBusy = !!((window._pluginSetup && window._pluginSetup.running)
      || (window._pluginSetupLive && window._pluginSetupLive.preparing));
    $('envStageText').textContent = setupBusy
      ? '✓ 主程序已就绪，正在安装预装插件…'
      : '✓ 安装完成，正在重新检测环境…';
  } else if (job.status === 'failed') {
    $('envStageText').textContent = '✕ 安装失败：' + (job.error || '未知错误');
  } else if (job.status === 'cancelled') {
    $('envStageText').textContent = '已取消安装';
  }
  $('btnEnvCancel').style.display = running ? '' : 'none';
  $('btnEnvRetry').style.display = (job.status === 'failed' || job.status === 'cancelled') ? '' : 'none';
  const btn = $('btnEnvInstallAll');
  btn.disabled = running;
  // 迁移 / Node.js 升级入口（卡片由 renderEnvSummary 重建，可能不存在）：安装进行中一律禁用，
  // 避免并发第二个安装任务。用 querySelectorAll：两张卡片可能同时存在。
  document.querySelectorAll('#envCards button[data-env-act="migrate-msi"], #envCards button[data-env-act="upgrade-node"], #envCards button[data-env-item]')
    .forEach((b) => { b.disabled = running; });
  // 首页状态卡上的升级按钮同样要进忙态（动作入口有两个，任务只有一个）
  const homeUpBtn = $('btnNodeUpgrade');
  if (homeUpBtn) homeUpBtn.disabled = running;
  // 提示文案只认"检测结果"（renderEnvSummary 负责），安装任务状态只显示在阶段文本里，
  // 避免"安装完成"与"检测未就绪"互相矛盾；安装进行中时给出进度提示。
  if (running) $('envInstallHint').textContent = '安装进行中…';

  // 新手向导联动（仅在向导流程激活时驱动向导屏）
  if (window._wizardActive) renderWizardJob(job);
}

// ---------- 新手安装向导（欢迎 → 极简进度 → 完成/失败；错误翻译成大白话） ----------

const WIZARD_STAGE_LABELS = {
  'node-dl': '准备基础组件（Node.js）',
  'node-ex': '校验并安装基础组件',
  'pnpm': '安装插件管理工具（pnpm）',
  'dsh-npm': '安装 DeepSeek Harness 主程序',
  'dsh-verify': '检查安装结果',
  'plugin': '安装桌面通知（可选）',
};

const WIZARD_STAGE_ACTION = {
  'node-dl': '正在准备基础组件…',
  'node-ex': '正在校验并安装…',
  'pnpm': '正在安装插件管理工具（pnpm）…',
  'dsh-npm': '正在安装 DeepSeek Harness 主程序…',
  'dsh-verify': '正在检查安装结果…',
  'plugin': '正在安装桌面通知组件…',
};

function pluginSetupPreparing() {
  return !!(window._pluginSetupLive && window._pluginSetupLive.preparing);
}

function pluginSetupPending() {
  return !window._pluginSetup || window._pluginSetup.choice === 'pending';
}

function pluginSetupSelecting() {
  return pluginSetupPending() || !!window._pluginSetupEditing;
}

function pluginSetupEntryBusy() {
  return !!(window._pluginSetupOpening || window._pluginSetupSubmitting || window._pluginOpBusy
    || (window._pluginSetup && window._pluginSetup.running) || pluginSetupPreparing());
}

function pluginSetupBlocksFinish() {
  const setup = window._pluginSetup;
  return window._pluginSetupSubmitting || pluginSetupSelecting() || setup.running || pluginSetupPreparing() || !!setup.error
    || (setup.choice === 'install' && setup.completed !== true);
}

function pluginSetupSelectedIds() {
  return (window._pluginSetupPlugins || []).filter((p) => window._pluginSetupDraft && window._pluginSetupDraft.has(p.id)).map((p) => p.id);
}

function pluginSetupCanEdit() {
  return !!window._pluginSetup && pluginSetupSelecting() && !pluginSetupEntryBusy();
}

/**
 * 预装选择的默认草稿：已保存的选择优先；没有保存过就是清单全选。
 * 但用户亲手卸载过的插件（declined）默认不勾 —— 否则「卸载过就不再自动装回」会被
 * “打开预装选择 → 直接点安装”悄悄推翻（并且顺手清掉 declined 记忆）。
 */
function pluginSetupDefaultIds() {
  const setup = window._pluginSetup || {};
  const declined = new Set(Array.isArray(setup.declined) ? setup.declined : []);
  const all = (window._pluginSetupPlugins || []).map((p) => p.id);
  const base = Array.isArray(setup.selectedIds) ? setup.selectedIds
    : setup.choice === 'skip' ? [] : all;
  return base.filter((id) => !declined.has(id));
}

function resetPluginSetupDraft() {
  window._pluginSetupDraft = new Set(pluginSetupDefaultIds());
}

async function openPluginSetup() {
  if (pluginSetupEntryBusy()) return;
  window._pluginSetupOpening = true;
  renderPluginSetup();
  const latest = await cmd('getState');
  window._pluginSetupOpening = false;
  if (!latest || !latest.pluginSetup) {
    renderPluginSetup();
    showConsoleToast('无法读取预装选择，请刷新后重试');
    return;
  }
  if (latest.pluginSetup.running || (latest.pluginOp && latest.pluginOp.busy) || pluginSetupEntryBusy()) {
    window._pluginOpBusy = !!(latest.pluginOp && latest.pluginOp.busy);
    renderPluginSetup(latest.pluginSetup, latest.pluginSetupPlugins);
    showConsoleToast('插件操作正在进行，请完成后再修改预装选择');
    return;
  }
  // 只打开本地编辑态，不能把真实 choice 改成 pending，更不能在入口写配置。
  window._pluginSetupEditing = latest.pluginSetup.choice !== 'pending';
  window._wizardActive = true;
  window._pluginSetupChoiceError = '';
  wizardStartState = null;
  clearTimeout(window._wizardDoneTimer);
  window._wizardDoneTimer = null;
  render(latest);
  resetPluginSetupDraft();
  renderPluginSetup();
  showPage('wizard');
}

function cancelPluginSetupEditing() {
  if (!window._pluginSetupEditing || window._pluginSetupSubmitting) return;
  window._pluginSetupEditing = false;
  window._pluginSetupChoiceError = '';
  resetPluginSetupDraft();
  window._wizardActive = false;
  stopWizardTimer();
  renderPluginSetup();
  showPage('plugins');
}

function selectPluginSetupAll(all) {
  if (!pluginSetupCanEdit()) return;
  window._pluginSetupDraft = new Set(all ? (window._pluginSetupPlugins || []).map((p) => p.id) : []);
  renderPluginSetup();
}

let pluginSetupTimer = null;
function stopPluginSetupTimer() {
  if (pluginSetupTimer) { clearInterval(pluginSetupTimer); pluginSetupTimer = null; }
}
function startPluginSetupTimer(startedAt) {
  const base = Number(startedAt) > 0 ? Number(startedAt) : Date.now();
  const update = () => {
    const el = $('wizardPluginElapsed');
    if (el) el.textContent = `已用时 ${mmss(Math.max(0, Math.floor((Date.now() - base) / 1000)))}`;
  };
  update();
  if (window._pluginSetupTimerBase === base && pluginSetupTimer) return;
  stopPluginSetupTimer();
  window._pluginSetupTimerBase = base;
  pluginSetupTimer = setInterval(update, 1000);
}

function renderPluginSetup(setup, plugins, live) {
  if (setup) window._pluginSetup = setup;
  if (Array.isArray(plugins)) window._pluginSetupPlugins = plugins;
  if (live !== undefined) window._pluginSetupLive = live || null;
  const list = window._pluginSetupPlugins || [];
  // 草稿只初始化一次：pending 的状态广播与离开/重开向导都不能抹掉用户勾选。
  if (!window._pluginSetupDraft && list.length) {
    window._pluginSetupDraft = new Set(pluginSetupDefaultIds());
  }
  const listJson = JSON.stringify(list);
  if (window._pluginSetupListJson !== listJson) {
    window._pluginSetupListJson = listJson;
    $('wizardPluginList').innerHTML = list.length ? list.map((p) => `<li class="wizard-plugin-item">
      <label class="wizard-plugin-option">
        <input type="checkbox" data-plugin-setup-id="${esc(p.id)}" aria-label="${esc(p.name || p.id)}">
        <span class="wizard-plugin-copy"><span class="wizard-plugin-name">${esc(p.name || p.id)}</span>
          <span class="wizard-plugin-description">${esc(p.description)}</span>
          ${p.npm ? `<span class="wizard-plugin-package">${esc(p.npm)}</span>` : ''}
        </span>
      </label>
    </li>`).join('') : '<li class="wizard-plugin-item muted">正在读取预装插件清单…</li>';
  }
  const s = window._pluginSetup || {};
  const liveInfo = window._pluginSetupLive || {};
  const active = !!(s.running || liveInfo.preparing);
  const pending = pluginSetupPending();
  const selecting = pluginSetupSelecting();
  const editing = !!window._pluginSetupEditing;
  const submitting = !!window._pluginSetupSubmitting;
  $('btnPluginsSetup').disabled = pluginSetupEntryBusy();
  $('wizardPluginKicker').textContent = editing ? '插件管理 · 可选插件' : (active && !selecting ? '首次设置 · 安装预装插件' : '首次设置 · 可选插件');
  $('wizardPluginTitle').textContent = editing ? '预装插件选择' : (active && !selecting ? '正在安装预装插件…' : '为 DSH 添加常用功能');
  $('wizardPluginExplanation').textContent = editing
    ? '取消勾选不卸载已安装插件，只影响自动补装；点击安装只补缺失项。未勾选项以后不会自动补装，仍可手动安装。'
    : (active && !selecting
      ? '首次安装需要下载依赖，通常需要 30 秒到 2 分钟；安装完成后会自动启动 DSH。若不想等待，也可随时点击下方按钮跳过插件直接启动。'
      : '跳过不会影响 DSH 使用。未勾选的插件以后不会自动补装，可在「插件管理」手动安装。选中项联网安装，批次末尾统一重启一次生效。');
  $('btnWizardPluginsBack').classList.toggle('hidden', !editing);
  $('btnWizardPluginsBack').disabled = submitting;
  $('btnWizardPluginsMain').classList.toggle('hidden', editing);
  $('wizardPluginExitNote').classList.toggle('hidden', editing);
  const selectedIds = pluginSetupSelectedIds();
  const editable = pluginSetupCanEdit();
  $('wizardPluginList').querySelectorAll('input[data-plugin-setup-id]').forEach((input) => {
    input.checked = selectedIds.includes(input.dataset.pluginSetupId);
    input.disabled = !editable;
  });
  $('wizardPluginSelection').classList.toggle('hidden', !selecting);
  $('btnWizardPluginsAll').disabled = !editable || !list.length;
  $('btnWizardPluginsClear').disabled = !editable || !list.length;
  $('wizardPluginSelectedCount').textContent = `已选 ${selectedIds.length}/${list.length}`;
  $('wizardPluginChoices').classList.toggle('hidden', !selecting);
  $('btnWizardPluginsInstall').disabled = !editable || selectedIds.length === 0;
  $('btnWizardPluginsSkip').disabled = !editable;
  $('btnWizardPluginsInstall').textContent = submitting ? '正在保存选择…' : `安装选中的 ${selectedIds.length} 个插件`;
  const current = list.find((p) => p.id === s.current || p.npm === s.current);
  const done = Math.max(0, Number(s.done) || 0);
  const total = Math.max(0, Number(s.total) || 0);
  $('wizardPluginStatus').textContent = window._pluginSetupChoiceError || s.error
    ? (window._pluginSetupChoiceError ? '选择未保存：' + window._pluginSetupChoiceError : '插件安装没有全部完成：' + s.error)
    : selecting ? (submitting ? '正在保存选择，请稍候…' : editing ? '勾选后保存，或返回插件页放弃本次修改。' : '请先选择是否安装预装插件。')
      : liveInfo.cancelling ? '正在跳过剩余预装插件并直接启动 DSH…'
        : s.running ? `正在安装：${current ? current.name || current.id : s.current || '准备批次…'} · ${done}/${total}`
          : liveInfo.preparing ? '正在准备预装插件安装，请稍候…'
            : s.choice === 'install' ? `正在准备预装插件批次 · ${done}/${total}` : '已跳过插件安装';
  $('wizardPluginStatus').classList.toggle('error', !!(window._pluginSetupChoiceError || s.error));
  $('wizardPluginProgress').classList.toggle('hidden', selecting || (!active && !s.error));
  $('wizardPluginBar').style.width = (total > 0 ? Math.min(100, done / total * 100) : 0) + '%';
  $('wizardPluginBar').classList.toggle('indeterminate', active && (done === 0 || total === 0));
  const showMeta = !selecting && active;
  $('wizardPluginMeta').classList.toggle('hidden', !showMeta);
  $('wizardPluginActions').classList.toggle('hidden', !showMeta);
  if (showMeta) {
    $('wizardPluginDetail').textContent = liveInfo.detail || (s.current ? String(s.current) : '准备下载依赖…');
    startPluginSetupTimer(liveInfo.startedAt || Date.now());
  } else {
    stopPluginSetupTimer();
    window._pluginSetupTimerBase = 0;
  }
  const cancelBtn = $('btnWizardPluginsCancel');
  if (cancelBtn) {
    cancelBtn.disabled = !!liveInfo.cancelling;
    cancelBtn.textContent = liveInfo.cancelling ? '正在取消并启动 DSH…' : '跳过插件，直接启动 DSH';
  }
  const logEl = $('wizardPluginLog');
  if (logEl) {
    const lines = Array.isArray(liveInfo.log) ? liveInfo.log : [];
    logEl.textContent = lines.length ? lines.join('\n') : '（等待插件安装输出…）';
    if (!showMeta) logEl.classList.add('hidden');
    else if (!logEl.classList.contains('hidden')) logEl.scrollTop = logEl.scrollHeight;
  }
  // pending 首次出现必须提示；用户仍可主动去主页排障，后续广播不反复抢页面。
  if (pending && !window._pluginSetupPromptShown) {
    window._pluginSetupPromptShown = true;
    window._wizardActive = true;
    showPage('wizard');
  }
}

function wizardStartFailureReason(state) {
  if (!state || window._running) return '';
  const phase = state.phase || (state.running ? 'ready' : 'stopped');
  if (phase === 'starting' || phase === 'restarting' || phase === 'stopping' || state.settling) return '';
  if (state.blocked) return String(state.blocked);
  const bf = state.bootFailure;
  if (bf && (bf.reason || bf.target)) {
    return (bf.reason || '服务启动失败') + (bf.target ? '（' + bf.target + '）' : '');
  }
  if (state.autoRestartStopped) return state.serviceError || '服务连续启动失败，自动恢复已停止';
  if (state.serviceError) return String(state.serviceError);
  return '';
}

function showWizardStartFailure(reason) {
  stopWizardTimer();
  // 标记失败态：ensureWizardStart 排队的 rAF 与恢复等待态都要看它，失败时进度条不能再往 90% 走。
  if (wizardStartState) wizardStartState.failed = true;
  const doneEl = $('wizardDone');
  if (doneEl && typeof doneEl.querySelector === 'function') {
    const icon = doneEl.querySelector('.wizard-done-icon');
    const title = doneEl.querySelector('.wizard-title');
    if (icon) { icon.textContent = '⚠'; icon.classList.add('failed'); }
    if (title) title.textContent = '服务启动未完成';
  }
  const sub = $('wizardStartSub');
  if (sub) sub.textContent = 'DeepSeek Harness 服务没有启动成功';
  const note = $('wizardStartNote');
  if (note) {
    note.textContent = reason + '。请点下方按钮查看失败原因并重试。';
  }
  const btn = $('btnWizardStartMain');
  if (btn) btn.textContent = '查看原因 / 重试';
  const bar = $('wizardStartBar');
  if (bar) { bar.style.transition = 'none'; bar.style.width = '0%'; }
}

function wizardStartWaitingNote() {
  return window._pluginSetup && window._pluginSetup.choice === 'skip'
    ? '已跳过插件安装。正在等待服务就绪，完成后自动打开 DeepSeek Harness。'
    : '插件批次已结束。正在等待服务就绪，完成后自动打开 DeepSeek Harness。';
}

function startWizardBarProgress() {
  const bar = $('wizardStartBar');
  if (!bar) return;
  bar.style.transition = 'none';
  bar.style.width = '0%';
  requestAnimationFrame(() => {
    if (!wizardStartState || wizardStartState.finished || wizardStartState.failed || pluginSetupBlocksFinish()) return;
    bar.style.transition = 'width 10s linear';
    bar.style.width = '90%';
  });
}

// 失败后自动重启进入 starting：清掉失败态，恢复"等待服务就绪"的文案与进度条。
function resumeWizardStartWaiting() {
  if (!wizardStartState || !wizardStartState.failed) return;
  wizardStartState.failed = false;
  wizardStartState.t0 = Date.now();
  const sub = $('wizardStartSub');
  if (sub) sub.textContent = '正在确认 DeepSeek Harness 服务状态…';
  const note = $('wizardStartNote');
  if (note) note.textContent = wizardStartWaitingNote();
  const btn = $('btnWizardStartMain');
  if (btn) btn.textContent = '查看通用页 / 启动状态';
  startWizardBarProgress();
}

function routeWizard() {
  const setup = window._pluginSetup;
  if (pluginSetupSelecting() || window._pluginSetupSubmitting || setup.running || pluginSetupPreparing() || setup.error) {
    stopWizardTimer();
    showWizardScreen('plugins');
    return;
  }
  if (window._envJob && window._envJob.status === 'running') { renderWizardJob(window._envJob); return; }
  if (window._envSummary && window._envSummary.ready) {
    if (pluginSetupBlocksFinish()) { stopWizardTimer(); showWizardScreen('plugins'); return; }
    showWizardScreen('done');
    ensureWizardStart();
    if (window._running) { finishWizardStart(); return; }
    const failure = wizardStartFailureReason(window._lastState);
    if (failure) showWizardStartFailure(failure);
    else resumeWizardStartWaiting();
  } else if (window._envJob && window._envJob.status !== 'done') {
    renderWizardJob(window._envJob);
  } else showWizardScreen('welcome');
}

async function choosePluginSetup(choice) {
  if (!pluginSetupCanEdit()) return;
  const wasEditing = !!window._pluginSetupEditing;
  const selectedIds = choice === 'skip' ? [] : pluginSetupSelectedIds();
  if (choice === 'install' && selectedIds.length === 0) return;
  window._pluginSetupSubmitting = true;
  window._pluginSetupChoiceError = '';
  renderPluginSetup();
  const result = await cmd('pluginsSetSetupChoice', { choice, selectedIds });
  if (!result || result.ok !== true) {
    window._pluginSetupSubmitting = false;
    window._pluginSetupChoiceError = (result && result.error) || '无响应，请重试或查看日志';
    renderPluginSetup();
    showWizardScreen('plugins');
    return;
  }
  // IPC 的 ok 是持久化证据；不在发起请求时乐观放行。随后回读完整状态确认批次。
  const latest = await cmd('getState');
  if (latest) render(latest);
  window._pluginSetupSubmitting = false;
  const savedIds = Array.isArray(result.selectedIds) ? result.selectedIds : selectedIds;
  window._pluginSetupDraft = new Set(savedIds);
  const savedChoice = result.choice || choice;
  const current = window._pluginSetup || {};
  const sameSavedBatch = current.choice === savedChoice
    && JSON.stringify(current.selectedIds) === JSON.stringify(savedIds);
  // 回读失败/旧广播错位时不能把上一次 completed 沿用为新批次的成功证据。
  window._pluginSetup = { ...current, ...(savedChoice === 'install' && !sameSavedBatch
    ? { completed: false, running: false, current: '', done: 0, total: 0, error: '' } : {}), choice: savedChoice, selectedIds: savedIds };
  window._pluginSetupEditing = false;
  wizardStartState = null;
  renderPluginSetup();
  if (wasEditing && window._pluginSetup.choice === 'skip') {
    window._wizardActive = false;
    stopWizardTimer();
    showPage('plugins');
  } else routeWizard();
}

function showWizardScreen(name) {
  // 防住异步 envGetState / 环境 job done 等所有旧入口，不能盖掉尚未保存的选择。
  if (name !== 'plugins' && (pluginSetupSelecting() || window._pluginSetupSubmitting
    || window._pluginSetup.running || pluginSetupPreparing() || window._pluginSetup.error)) name = 'plugins';
  if (name === 'done' && pluginSetupBlocksFinish()) name = 'plugins';
  $('wizardPlugins').classList.toggle('hidden', name !== 'plugins');
  $('wizardWelcome').classList.toggle('hidden', name !== 'welcome');
  $('wizardProgress').classList.toggle('hidden', name !== 'progress');
  $('wizardDone').classList.toggle('hidden', name !== 'done');
  $('wizardFail').classList.toggle('hidden', name !== 'fail');
}

let wizardTimer = null;
let wizardStartState = null; // 启动进度屏状态 { t0, finished, failed }

// 启动进度条：10 秒线性走到 90%（首次启动初始化），服务就绪后跳到 100% 并回主页
function ensureWizardStart() {
  if (pluginSetupBlocksFinish() || wizardStartState) return;
  wizardStartState = { t0: Date.now(), finished: false, failed: false };
  $('wizardStartNote').textContent = wizardStartWaitingNote();
  const sub = $('wizardStartSub');
  if (sub) sub.textContent = '正在确认 DeepSeek Harness 服务状态…';
  const startMainBtn = $('btnWizardStartMain');
  if (startMainBtn) startMainBtn.textContent = '查看通用页 / 启动状态';
  startWizardBarProgress();
}

function finishWizardStart() {
  if (pluginSetupBlocksFinish() || !window._running || !wizardStartState || wizardStartState.finished) return;
  wizardStartState.finished = true;
  wizardStartState.failed = false;
  const bar = $('wizardStartBar');
  bar.style.transition = 'width 400ms ease-out';
  bar.style.width = '100%';
  const sub = $('wizardStartSub');
  if (sub) sub.textContent = 'DeepSeek Harness 服务已就绪';
  $('wizardStartNote').textContent = '已就绪，正在打开 DeepSeek Harness…';
  if (window._wizardDoneTimer) clearTimeout(window._wizardDoneTimer);
  window._wizardDoneTimer = setTimeout(() => {
    window._wizardDoneTimer = null;
    if (!pluginSetupBlocksFinish() && window._running && !$('pageWizard').classList.contains('hidden')) {
      window._wizardActive = false;
      showPage('main');
    }
  }, 600);
}

function mmss(sec) { return `${Math.floor(sec / 60)}:${String(Math.max(0, sec) % 60).padStart(2, '0')}`; }

// 科学剩余时间估算：
//   当前阶段 ETA + 后续阶段名义值
//   - node-dl：用真实下载速率（剩余比例 ÷ 已用时间 × 剩余比例）
//   - dsh-npm：本机学习值 − 本阶段已用时（主进程每次安装后 EWMA 更新）
//   - 其他阶段：名义值
function computeRemainingSec(job) {
  if (!job || !Array.isArray(job.stages)) return 0;
  const idx = job.currentStage >= 0 ? job.currentStage : 0;
  const st = job.stages[idx] || {};
  const nominal = job.stageNominalMs || {};
  const stageElapsedSec = Math.max(0, (Date.now() - (window._stageStartedAt || Date.now())) / 1000);
  let etaCurrent;
  if (st.id === 'node-dl' && (job.stageProgress || 0) > 0.02) {
    etaCurrent = stageElapsedSec * (1 - job.stageProgress) / job.stageProgress; // 真实速率推算
  } else if (st.id === 'dsh-npm') {
    const estMs = job.estimateNpmMs || 210000;
    etaCurrent = Math.max(0, estMs / 1000 - stageElapsedSec);
  } else {
    etaCurrent = (nominal[st.id] || 10000) / 1000;
  }
  // 当前阶段已超预估：剩余未知，显示"即将完成"，不再叠加后续阶段名义值（否则会卡死在虚假的固定剩余上）
  if (etaCurrent <= 0) return 0;
  let futureSec = 0;
  for (let i = idx + 1; i < job.stages.length; i++) {
    futureSec += (nominal[job.stages[i].id] || 10000) / 1000;
  }
  return Math.max(0, Math.round(etaCurrent + futureSec));
}

function startWizardTimer() {
  if (wizardTimer) return;
  const start = (window._envJob && window._envJob.startedAt) || Date.now();
  wizardTimer = setInterval(() => {
    const s = Math.floor((Date.now() - start) / 1000);
    $('wizardElapsed').textContent = `已用时 ${mmss(s)}`;
    const remain = $('wizardRemain');
    if (remain) {
      const r = computeRemainingSec(window._envJob);
      remain.textContent = r > 0 ? `预计剩余 ${mmss(r)}` : '预计剩余 即将完成';
    }
  }, 1000);
}
function stopWizardTimer() {
  if (wizardTimer) { clearInterval(wizardTimer); wizardTimer = null; }
}

// 错误翻译：把底层错误映射成一句大白话 + 行动建议（原文放小字详情）
function translateInstallError(job) {
  const e = String(job.error || '');
  if (job.status === 'cancelled') return { title: '安装已取消，随时可以重新开始' };
  if (/ETIMEDOUT|ECONNREFUSED|ECONNRESET|getaddrinfo|ENOTFOUND|网络|下载失败|超时/i.test(e)) {
    return { title: '网络不通或防火墙拦截，下载失败了：请检查网络后点"重试"（已下载的部分会保留，不会重来）' };
  }
  if (/npm 退出码|is not recognized|不是内部或外部命令/i.test(e)) {
    return { title: '安装组件时出了点小问题：点"重试"通常就能继续；反复失败请复制诊断信息反馈' };
  }
  if (/ENOSPC|空间不足|no space/i.test(e)) {
    return { title: '磁盘空间不足：请清理一些空间后点"重试"' };
  }
  return { title: '安装没有完成：点"重试"再试一次；反复失败请复制诊断信息反馈，作者会尽快修复' };
}

// 百分比数字平滑动画：阶段跳变（如 npm 完成 77%→95%）变成 600ms 快速滑行，不再瞬跳
function tweenWizardPercent(target) {
  const el = $('wizardPercent');
  if (!el) return;
  const from = (window._wizardPctShown == null) ? target : window._wizardPctShown;
  window._wizardPctShown = target;
  if (from === target) { el.textContent = target + '%'; return; }
  const t0 = performance.now();
  const dur = 600;
  if (window._wizardPctAnim) cancelAnimationFrame(window._wizardPctAnim);
  const step = (now) => {
    const k = Math.min(1, (now - t0) / dur);
    el.textContent = Math.round(from + (target - from) * k) + '%';
    if (k < 1) window._wizardPctAnim = requestAnimationFrame(step);
  };
  window._wizardPctAnim = requestAnimationFrame(step);
}

function renderWizardJob(job) {
  if (!job) return;
  window._envJob = job;
  window._lastInstallItems = job.items || [];
  if (pluginSetupSelecting() || window._pluginSetupSubmitting || window._pluginSetup.running || pluginSetupPreparing() || window._pluginSetup.error) {
    stopWizardTimer();
    showWizardScreen('plugins');
    return;
  }
  if (job.status === 'running') {
    // 新任务：重置计时；阶段切换：记录本阶段开始时刻（速率型 ETA 的基准）
    if (window._wizardJobId !== job.id) {
      window._wizardJobId = job.id;
      stopWizardTimer();
      window._stageKey = null;
      window._wizardPctShown = null;
    }
    if (window._stageKey !== job.id + ':' + job.currentStage) {
      window._stageKey = job.id + ':' + job.currentStage;
      window._stageStartedAt = Date.now();
    }
    showWizardScreen('progress');
    tweenWizardPercent(job.percent || 0);
    $('wizardBar').style.width = Math.max(0, Math.min(100, job.percent || 0)) + '%';
    const cs = job.stages[job.currentStage] || {};
    $('wizardStepText').textContent = WIZARD_STAGE_ACTION[cs.id] || job.stageText || '准备中…';
    $('wizardSteps').innerHTML = job.stages.map((s) => {
      const icon = s.status === 'done' ? '✓' : s.status === 'active' ? '●' : '○';
      return `<div class="wizard-step ${s.status}"><span class="wizard-step-icon">${icon}</span>${esc(WIZARD_STAGE_LABELS[s.id] || s.label)}</div>`;
    }).join('');
    if (cs.id === 'node-dl') {
      const sp = job.stageProgress || 0;
      if (sp >= 1) {
        // 内置包：免下载，直接进入安装（官方 MSI 是 msiexec 安装；zip 兜底是解压落位）
        $('wizardStageHint').textContent = '已使用安装包内置组件（免下载），正在安装…';
      } else {
        // 回退在线下载：按真实进度百分比显示
        const pct = Math.max(0, Math.min(100, Math.round(sp * 100)));
        $('wizardStageHint').textContent = pct > 0 ? `正在下载 Node.js 安装包（${pct}%）…` : '正在连接下载源…';
      }
    } else if (cs.id === 'node-ex') {
      $('wizardStageHint').textContent = '如系统弹出管理员授权提示（UAC），请点击「是」继续';
    } else if (cs.id === 'pnpm') {
      $('wizardStageHint').textContent = '正在准备插件管理工具（pnpm），内置离线包通常几秒完成';
    } else if (cs.id === 'dsh-npm') {
      const estMin = Math.max(1, Math.round((job.estimateNpmMs || 60000) / 60000));
      $('wizardStageHint').textContent = `这一步要组装约 500 个小组件（本机通常约 ${estMin} 分钟）；进度条按预计时间平滑前进，请勿关闭`;
    } else {
      $('wizardStageHint').textContent = '';
    }
    startWizardTimer();
  } else if (job.status === 'done') {
    stopWizardTimer();
    if (window._envSummary && window._envSummary.ready) routeWizard();
    else { showWizardScreen('progress'); $('wizardStepText').textContent = '完成检查…'; }
  } else if (job.status === 'failed' || job.status === 'cancelled') {
    stopWizardTimer();
    showWizardScreen('fail');
    $('wizardErrorText').textContent = translateInstallError(job).title;
    $('wizardErrorDetail').textContent = job.error || '';
  }
}

function appendWizardLog(lines) {
  if (!Array.isArray(lines) || !lines.length) return;
  if (!window._wizardLogLines) window._wizardLogLines = [];
  window._wizardLogLines = window._wizardLogLines.concat(lines).slice(-300);
  const el = $('wizardLog');
  el.textContent = window._wizardLogLines.join('\n');
  if (!$('wizardLog').classList.contains('hidden')) el.scrollTop = el.scrollHeight;
}

$('btnPluginsSetup').addEventListener('click', () => openPluginSetup());
$('btnWizardPluginsBack').addEventListener('click', cancelPluginSetupEditing);
$('wizardPluginList').addEventListener('change', (event) => {
  const input = event.target.closest('input[data-plugin-setup-id]');
  if (!input || !$('wizardPluginList').contains(input) || !pluginSetupCanEdit()) return;
  const id = input.dataset.pluginSetupId;
  if (!(window._pluginSetupPlugins || []).some((p) => p.id === id)) return;
  if (input.checked) window._pluginSetupDraft.add(id);
  else window._pluginSetupDraft.delete(id);
  renderPluginSetup();
});
$('btnWizardPluginsAll').addEventListener('click', () => selectPluginSetupAll(true));
$('btnWizardPluginsClear').addEventListener('click', () => selectPluginSetupAll(false));
$('btnWizardPluginsInstall').addEventListener('click', () => void choosePluginSetup('install'));
$('btnWizardPluginsSkip').addEventListener('click', () => void choosePluginSetup('skip'));
$('btnWizardPluginLog').addEventListener('click', () => {
  const el = $('wizardPluginLog');
  el.classList.toggle('hidden');
  if (!el.classList.contains('hidden')) el.scrollTop = el.scrollHeight;
});
async function cancelPluginSetupWithConfirm() {
  const ok = await confirmDialog({
    title: '跳过预装插件并直接启动 DSH？',
    body: '会中止当前未完成的预装插件安装并立即启动 DSH 服务。未装上的插件以后随时可以在控制台「插件管理」页单独安装。',
    confirmText: '跳过并直接启动',
    danger: true,
  });
  if (!ok) return;
  const r = await cmd('pluginsCancelSetup');
  if (r && r.ok === false) showConsoleToast('✕ ' + (r.error || '未能取消插件安装'));
  else showConsoleToast('已跳过剩余预装插件，正在启动 DSH…');
}
$('btnWizardPluginsCancel').addEventListener('click', () => void cancelPluginSetupWithConfirm());
for (const id of ['btnWizardPluginsMain', 'btnWizardStartMain']) {
  $(id).addEventListener('click', () => {
    window._wizardActive = false;
    stopWizardTimer();
    showPage('main'); // 只离开向导，不改选择、不取消批次，也不报告成功。
  });
}
$('btnWizardStart').addEventListener('click', () => {
  window._wizardActive = true;
  if (pluginSetupSelecting() || window._pluginSetupSubmitting) { showWizardScreen('plugins'); return; }
  const items = missingEnvItems(window._envSummary);
  if (items.length) void cmd('envInstall', { items });
  else routeWizard();
});
$('btnWizardSkip').addEventListener('click', async () => {
  if (pluginSetupSelecting() || window._pluginSetupSubmitting) { showWizardScreen('plugins'); return; }
  const ok = await confirmDialog({
    title: '跳过向导？',
    body: '跳过向导需要你手动安装 Node / npm / pnpm / DSH；建议先试自动安装（约 3-5 分钟，已装好的组件会自动跳过）。',
    confirmText: '仍要跳过',
  });
  if (!ok) return;
  window._wizardActive = false;
  stopWizardTimer();
  showPage('env');
});
$('btnWizardCancel').addEventListener('click', async () => {
  const ok = await confirmDialog({
    title: '取消当前安装？',
    body: '取消会中止正在进行的环境安装并返回通用页；随时可以从「运行环境」页重新开始。',
    confirmText: '确认取消',
    danger: true,
  });
  if (!ok) return;
  void cmd('envCancel');
  window._wizardActive = false;
  stopWizardTimer();
  showPage('main');
});
$('btnWizardRetry').addEventListener('click', () => {
  window._wizardActive = true;
  if (pluginSetupSelecting() || window._pluginSetupSubmitting) { showWizardScreen('plugins'); return; }
  const items = window._lastInstallItems || [];
  if (items.length) void cmd('envInstall', { items });
  else showWizardScreen('welcome');
});
$('btnWizardCopyDiag').addEventListener('click', async () => {
  await cmd('envCopyDiagnostics');
  showConsoleToast('✓ 诊断信息已复制到剪贴板');
});
$('btnWizardFailEnv').addEventListener('click', () => {
  window._wizardActive = false;
  stopWizardTimer();
  showPage('env');
});
$('btnWizardLogToggle').addEventListener('click', () => {
  const el = $('wizardLog');
  el.classList.toggle('hidden');
  if (!el.classList.contains('hidden')) el.scrollTop = el.scrollHeight;
});
$('btnEnvWizard').addEventListener('click', () => {
  if (window._envJob && window._envJob.status === 'running') window._wizardActive = true;
  showPage('wizard');
});

// 环境页打开时的全量快照（任务状态 + 环形日志）
function renderEnvSnapshot(s) {
  if (s && s.job) renderEnvJob(s.job);
  if (s && Array.isArray(s.log)) {
    window._envLogLines = s.log.map((e) => (typeof e === 'object' && e.line != null ? e.line : String(e)));
    refreshEnvLog();
  }
}

function appendEnvLog(lines) {
  if (!Array.isArray(lines) || !lines.length) return;
  if (!window._envLogLines) window._envLogLines = [];
  window._envLogLines = window._envLogLines.concat(lines).slice(-400);
  refreshEnvLog();
}

function refreshEnvLog() {
  const el = $('envLog');
  const lines = window._envLogLines || [];
  el.textContent = lines.join('\n') || '（暂无日志）';
  if ($('envLogAuto').checked) el.scrollTop = el.scrollHeight;
}

// ---------- 轻量确认框（危险操作统一入口） ----------
// 不用 window.confirm：沙箱渲染进程里它可能被忽略。Esc=取消，默认焦点在「取消」。
// 串行队列防并发重入：后台广播弹窗（如 pluginGateNotice）绝不能覆盖用户正打开的危险确认框。
let confirmDialogTail = Promise.resolve();
function confirmDialog(opts) {
  const o = opts || {};
  const run = () => new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const overlay = $('confirmOverlay');
    const okBtn = $('btnConfirmOk');
    const cancelBtn = $('btnConfirmCancel');
    $('confirmTitle').textContent = o.title || '确认';
    $('confirmBody').textContent = o.body || '';
    okBtn.textContent = o.confirmText || '确定';
    cancelBtn.textContent = o.cancelText || '取消';
    okBtn.className = 'btn ' + (o.danger ? 'danger' : 'primary');
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      overlay.classList.add('hidden');
      okBtn.removeEventListener('click', onOk);
      cancelBtn.removeEventListener('click', onCancel);
      overlay.removeEventListener('mousedown', onBackdrop);
      window.removeEventListener('keydown', onKey, true);
      try { if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) prevFocus.focus(); } catch { /* noop */ }
      resolve(v);
    };
    const onOk = () => finish(true);
    const onCancel = () => finish(false);
    const onBackdrop = (e) => { if (e.target === overlay) finish(false); };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); finish(false); } };
    okBtn.addEventListener('click', onOk);
    cancelBtn.addEventListener('click', onCancel);
    overlay.addEventListener('mousedown', onBackdrop);
    window.addEventListener('keydown', onKey, true);
    overlay.classList.remove('hidden');
    try { cancelBtn.focus(); } catch { /* noop */ } // 默认焦点在取消：危险操作不能一键误触
  });
  const next = confirmDialogTail.then(run, run);
  confirmDialogTail = next.then(() => {}, () => {});
  return next;
}

// ---------- 通知分类开关（设置页 · 提醒内容） ----------
const NOTIFY_CATEGORY_VALUES = [
  { key: 'service', label: '服务异常' },
  { key: 'recovery', label: '服务恢复' },
  { key: 'update', label: '更新提醒' },
];

// ---------- 桌面快捷键模式（设置页 · 界面与使用） ----------
// 开关只是「意愿」；真正是否生效由主进程的激活闸门决定（桥就绪 + 登录辅助已被当前服务加载）。
// 提示文案必须与真实状态一一对应：没生效就写清原因，不能只写"已开启"让用户以为 Ctrl+B 已经能用。
const DESKTOP_SHELL_REASON_TEXT = {
  'bridge-not-ready': '桥不可用，按网页模式运行',
  'signin-not-installed': '服务重启后生效',
  'signin-not-loaded': '服务重启后生效',
  'signin-install-failed': '登录辅助安装失败，按网页模式运行',
  'service-identity-unknown': '正在确认服务状态…',
  'profile-busy': '插件正在变更，完成后重启生效',
  'start-failed': '服务启动失败，待恢复后生效',
};

function renderDesktopShell(info) {
  const enabled = !!(info && info.enabled);
  renderToggleChip('btnDesktopShell', enabled, '开启', '关闭');
  const chip = $('btnDesktopShell');
  if (chip) {
    chip.title = enabled
      ? '已开启：快捷键按桌面运行时解析（Ctrl+B 等可用）；点击关闭后需重启启动器生效'
      : '已关闭：快捷键按浏览器白名单解析；点击开启后需重启启动器生效';
  }
  const hint = $('desktopShellHint');
  if (!hint) return;
  let text = '';
  if (info) {
    if (info.restartPending) text = '重启启动器后生效';
    else if (!enabled) text = '';
    else if (info.active) text = ''; // 健康态由开关本身（开启 + aria-checked）表达，仅异常才占版面
    else if (DESKTOP_SHELL_REASON_TEXT[info.reason]) text = DESKTOP_SHELL_REASON_TEXT[info.reason];
    else if (info.reason === 'disabled') text = '重启启动器后生效';
    else if (info.reason === 'initializing' || info.reason === 'service-not-running') text = '等待服务启动…';
    else text = '重启启动器后生效';
  }
  hint.textContent = text;
  hint.title = text;
}

function renderNotifyCategories(cats) {
  const box = $('notifyCategoryChips');
  if (!box) return;
  const c = cats && typeof cats === 'object' ? cats : {};
  const sig = JSON.stringify(NOTIFY_CATEGORY_VALUES.map((i) => c[i.key] !== false));
  if (box.dataset.sig === sig) return; // 值没变就不重建，避免打断点击
  box.dataset.sig = sig;
  box.textContent = '';
  for (const item of NOTIFY_CATEGORY_VALUES) {
    const on = c[item.key] !== false;
    const chip = document.createElement('button');
    // multi：多选项的选中态带 ✓ 前缀，与单选胶囊（标题栏颜色 / 更新渠道等）区分开
    chip.className = 'chip multi' + (on ? ' checked' : '');
    chip.textContent = item.label;
    chip.title = (on ? '已开启' : '已关闭') + '：点击切换（关闭后该类系统通知不再弹出，日志仍逐条记录）';
    chip.addEventListener('click', () => { void cmd('setNotifyCategory', { key: item.key, value: !on }) });
    box.appendChild(chip);
  }
}

// ---------- 恢复与诊断页 ----------
const RECOVERY_REASON_LABELS = {
  'page-loaded': '页面加载成功',
  'survived-120s': '稳定运行 2 分钟',
  'pre-write': '变更前自动备份',
  'recovery-drill': '自检演练',
  selftest: '自检',
  'selftest-2': '自检',
};

function fmtLocalTime(iso) {
  const t = Date.parse(iso || '');
  return Number.isFinite(t) ? new Date(t).toLocaleString('sv-SE', { hour12: false }) : String(iso || '');
}

function setRecoverySlotStatus(text, kind) {
  const el = $('recoverySlotStatus');
  if (el) {
    el.textContent = text || '';
    el.className = 'recovery-hint' + (kind ? ' ' + kind : '');
  }
}

function setRecoveryDiagStatus(text, kind) {
  const el = $('recoveryDiagStatus');
  if (el) {
    el.textContent = text || '';
    el.className = 'recovery-hint' + (kind ? ' ' + kind : '');
  }
}

// 单个检查点：紧凑一行（名字 · 时间/环境 · 目录 / 回退并重启），不再是一整张卡
// opts.demote：服务健康时的常驻最新检查点 —— 回退是救火动作，健康态降级为普通次按钮（不再红字抢眼）
function recoverySlotEl(s, opts) {
  const demote = !!(opts && opts.demote);
  const el = document.createElement('div');
  el.className = 'recovery-row';

  const name = document.createElement('span');
  name.className = 'recovery-row-name' + (s.valid ? '' : ' muted');
  name.textContent = s.slotId + (s.valid ? '' : (s.exists ? ' · 损坏' : ' · 为空'));

  const meta = document.createElement('span');
  meta.className = 'recovery-row-meta';
  meta.textContent = s.valid
    ? ([
      fmtLocalTime(s.capturedAt),
      s.dshVersion ? 'DSH v' + s.dshVersion : '',
      s.port ? '端口 ' + s.port : '',
      RECOVERY_REASON_LABELS[s.reason] || s.reason || '',
    ].filter(Boolean).join(' · ') || '配置快照可用')
    : (s.exists ? '快照损坏或不完整，无法回退' : '还没有快照（服务正常启动后会自动记录）');

  const actions = document.createElement('span');
  actions.className = 'recovery-row-actions';
  const openBtn = document.createElement('button');
  openBtn.className = 'btn sm';
  openBtn.textContent = '目录';
  openBtn.title = '打开该检查点的目录';
  openBtn.addEventListener('click', () => { void cmd('openHealthSnapshot', { slotId: s.slotId }) });
  const restoreBtn = document.createElement('button');
  restoreBtn.className = 'btn sm' + (demote ? '' : ' danger');
  restoreBtn.textContent = '回退并重启';
  restoreBtn.title = '用这份检查点的配置覆盖当前配置，并重启服务（会中断正在运行的会话）';
  restoreBtn.disabled = !s.valid;
  restoreBtn.addEventListener('click', () => { void doRestoreSlot(s) });
  actions.appendChild(openBtn);
  actions.appendChild(restoreBtn);

  el.appendChild(name);
  el.appendChild(meta);
  el.appendChild(actions);
  return el;
}
async function doRestoreSlot(s) {
  // 两阶段：先签发一次性凭据，确认文案里的每个事实（槽位、捕获时间、DSH 版本）都由主进程
  // 在签发这一刻从权威记录里取，而不是用列表里那份可能已经过期的显示值。
  const p = await cmd('previewHealthRestore', { slotId: s.slotId });
  if (!p || !p.ok) {
    setRecoverySlotStatus('✕ ' + ((p && p.error) || '该检查点当前不可用'), 'error');
    return;
  }
  const when = fmtLocalTime(p.capturedAt);
  const ok = await confirmDialog({
    title: '回退到 ' + p.slotId + '？',
    body: '将用' + (when ? when + ' ' : '') + '捕获的这份配置覆盖当前配置'
      + (p.dshVersion ? '（DSH ' + p.dshVersion + '）' : '')
      + '。会中断正在运行的会话；当前配置会先备份（日志目录可查），不会丢东西。回退后启动器会自动重启服务。'
      + '若这期间配置或检查点已经变化，本次回退会被拒绝，需要重新点一次。',
    confirmText: '回退并重启',
    danger: true,
  });
  if (!ok) return;
  setRecoverySlotStatus('正在回退并重启服务…', '');
  const r = await cmd('healthRestore', { previewId: p.previewId });
  if (r && r.ok) {
    setRecoverySlotStatus('✓ 已回退到 ' + (r.slotId || p.slotId) + (r.backupFile ? '，原配置备份为 ' + r.backupFile : '') + '，服务已重新启动', 'ok');
  } else {
    setRecoverySlotStatus('✕ ' + ((r && r.error) || '回退失败，请查看日志'), 'error');
  }
  const st = await cmd('getState');
  if (st) render(st);
}

// ---------- 插件冲突恢复：界面未就绪 → 只停冲突元凶 / 安全模式 / 恢复 Profile ----------
// 位置：日志与反馈页顶部（与检查点卡片相邻）。主页面只给「处理插件冲突」入口，
// 真正的写操作集中在这里，和「一个状态一个主操作」的恢复页约定一致。
// 批量文案规则（用户要求「清楚知道哪几个插件被禁用」）：
//   1 个 → 直呼其名；2 个 → 两个都列出；3+ → 「这 N 个」，完整清单在详情与确认框里。
function pluginBatchDisableLabel(suspects) {
  const names = (Array.isArray(suspects) ? suspects : [])
    .map((s) => (s && (s.name || s.npm)) || '').filter(Boolean);
  if (!names.length) return '禁用冲突插件并重启 DSH';
  if (names.length === 1) return `禁用 ${names[0]} 并重启 DSH`;
  if (names.length === 2) return `禁用 ${names[0]}、${names[1]} 并重启 DSH`;
  return `禁用这 ${names.length} 个冲突插件并重启 DSH`;
}

function pluginSuspectLine(s) {
  const name = (s && (s.name || s.npm)) || '';
  const npm = (s && s.npm) || '';
  const reason = (s && Array.isArray(s.reasons) && s.reasons[0]) || '';
  return name + (npm && npm !== name ? `（${npm}）` : '') + (reason ? '：' + reason : '')
    + (s && s.disabled ? '（已临时禁用）' : '');
}

function pluginQuarantineNames(q) {
  const list = (q && Array.isArray(q.disabled)) ? q.disabled : [];
  return list.map((d) => {
    const name = d.name || d.npm || '';
    return d.npm && d.npm !== name ? `${name}（${d.npm}）` : name;
  }).filter(Boolean);
}

/**
 * 恢复入口（恢复卡 / 主页面跳转）是否占据版面。
 * 只有「界面未就绪」和「用户主动进入的安全模式」需要；按插件隔离成功、页面已恢复后，
 * 隔离记录不再出现在通用页/日志页/标题栏，恢复入口收进插件页工具栏。
 */
function pluginRecoveryVisible(ui) {
  const u = ui || {};
  return !!(u.degraded || u.safeMode);
}

// 恢复动作进行中：卡片里的所有按钮一起锁住，避免在“禁用并重启”还没结束时就点安全模式/恢复。
const RECOVERY_ACTION_IDS = [
  'btnPluginDisableSuspects',
  'btnPluginSafeMode',
  'btnPluginQuarantineRestore',
  'btnPluginSafeModeRestore',
  'btnPluginOpenList',
  'btnPluginsQuarantineRestore',
];
let recoveryBusy = false;
function setRecoveryBusy(busy, label) {
  recoveryBusy = busy;
  for (const id of RECOVERY_ACTION_IDS) {
    const el = $(id);
    if (el) el.disabled = busy;
  }
  const main = $('btnPluginDisableSuspects');
  if (main) {
    if (busy) main.textContent = label || '正在禁用并重启…';
    else {
      const ui = window._pluginUi || {};
      const actionable = (Array.isArray(ui.suspects) ? ui.suspects : []).filter((s) => s && s.actionable);
      main.textContent = pluginBatchDisableLabel(actionable);
    }
  }
}

function renderPluginRecovery(p) {
  const card = $('pluginRecoveryCard');
  if (!card) return;
  const ui = p || {};
  window._pluginUi = ui;
  const safe = ui.safeMode || null;
  const quarantine = ui.quarantine || null;
  const suspects = Array.isArray(ui.suspects) ? ui.suspects : [];
  const actionableSuspects = suspects.filter((s) => s && s.actionable);
  // 只有“界面还没恢复”(degraded) 与“用户主动进入的安全模式”需要占用版面。
  // 按插件隔离成功后，页面已健康，这张卡就不该继续挂着：恢复入口移到插件页的工具栏。
  const show = pluginRecoveryVisible(ui);
  card.classList.toggle('hidden', !show);
  // 只有真正“未就绪”才升级成红色强调；安全模式是用户主动选择，保持中性。
  card.classList.toggle('recovery-alert', !!ui.degraded);
  // 隔离记录的恢复入口：无论卡片是否显示，都放进插件页（低噪音、可找到）。
  const btnPluginsRestore = $('btnPluginsQuarantineRestore');
  if (btnPluginsRestore) {
    const qNames = pluginQuarantineNames(quarantine);
    btnPluginsRestore.classList.toggle('hidden', !qNames.length);
    btnPluginsRestore.title = qNames.length
      ? '恢复禁用前的 Profile（当前禁用：' + qNames.join('、') + '）'
      : '';
  }
  if (!show) return;
  const title = $('pluginRecoveryTitle');
  const detail = $('pluginRecoveryDetail');
  const btnSafe = $('btnPluginSafeMode');
  const btnSafeRestore = $('btnPluginSafeModeRestore');
  const btnDisable = $('btnPluginDisableSuspects');
  const btnQuarantineRestore = $('btnPluginQuarantineRestore');
  const dot = $('pluginRecoveryDot');
  const offNow = quarantine ? (quarantine.disabled || []).filter((d) => d.disabled) : [];
  const offNames = offNow.map((d) => {
    const name = d.name || d.npm || '';
    return d.npm && d.npm !== name ? `${name}（${d.npm}）` : name;
  }).filter(Boolean);
  const allQuarantineNames = pluginQuarantineNames(quarantine);
  if (dot) dot.className = 'dot' + (ui.degraded ? ' stopped' : ' running');
  if (ui.degraded) {
    const allIssues = Array.isArray(ui.issues) ? ui.issues : [];
    const requiredIssues = allIssues.filter((x) => x && x.required);
    const criticalIssues = allIssues.filter((x) => x && x.critical);
    const listed = (requiredIssues.length ? requiredIssues
      : (criticalIssues.length ? criticalIssues : allIssues)).slice(0, 4);
    const names = listed.map((x) => x.packageName || x.entryId).filter(Boolean);
    const requiredCount = Number(ui.requiredCount) || requiredIssues.length;
    const criticalCount = Number(ui.criticalCount) || criticalIssues.length;
    const countText = requiredCount
      ? `${requiredCount} 个界面必需插件未激活`
      : (criticalCount ? `${criticalCount} 个界面相关插件未激活` : `${ui.count || allIssues.length || 0} 个插件未激活`);
    const lines = [`${countText}${names.length ? '：' + names.join('、') : ''}；继续重启不会改变。`];
    const actionable = actionableSuspects;
    if (suspects.length) {
      const basis = ui.suspicionSource === 'shortcut-defaults'
        ? '根据已安装插件声明的默认快捷键比对，疑似冲突插件：'
        : '根据报错，疑似冲突插件：';
      lines.push(basis + suspects.map(pluginSuspectLine).join('；') + '。');
      if (actionable.length === suspects.length) {
        lines.push(`将只禁用以上 ${actionable.length} 个疑似冲突插件，其他插件不受影响；会先备份 Profile，之后可整体恢复。`);
      } else if (actionable.length) {
        lines.push(`其中 ${actionable.length} 个尚未停用，将只禁用这 ${actionable.length} 个；其余已停用的不需要重复操作。`);
      } else {
        lines.push('这些疑似冲突插件已经处于停用状态；如果界面仍未恢复，请重启 DSH，或使用安全模式。');
      }
    } else {
      // 报错原文没点名插件（冲突行可能根本没渲染进可达的 DOM）：
      // 不瞎猜归因，但把「Profile 中声明、且未停用」的第三方插件列为排查范围。
      // Profile 声明 ≠ 已真正装载，所以这里只说「声明/未停用」，不称「已启用」。
      const tp = (Array.isArray(ui.thirdPartyEnabled) ? ui.thirdPartyEnabled
        : (Array.isArray(ui.thirdParty) ? ui.thirdParty : []))
        .map((npm) => pluginDisplayName(npm)).filter(Boolean);
      if (tp.length) {
        const shown = tp.slice(0, 8);
        lines.push('报错原文没有点名具体插件；Profile 中声明且未停用的第三方插件：'
          + shown.join('、') + (tp.length > shown.length ? ` 等 ${tp.length} 个` : '')
          + '。可在插件页逐个禁用排查，或用安全模式先只加载官方插件。');
      } else {
        lines.push('未能从报错中唯一确定具体插件；可用安全模式先只加载官方插件。');
      }
    }
    if (offNames.length) lines.push(`已临时禁用 ${offNames.length} 个：${offNames.join('、')}。`);
    title.textContent = '插件导致界面未就绪';
    detail.textContent = lines.join('');
    detail.title = (ui.issues || []).map((x) => (x.packageName || x.entryId) + '：' + (x.detail || '')).join('\n');
  } else if (safe) {
    title.textContent = '安全模式已启用';
    const removed = (safe && Array.isArray(safe.removed)) ? safe.removed : [];
    const lines = [`第三方插件已临时停用${safe && safe.at ? '（' + (fmtLocalTime(safe.at) || safe.at) + '）' : ''}；`
      + (removed.length ? `本次停用 ${removed.length} 个：${removed.slice(0, 6).join('、')}${removed.length > 6 ? ' 等' : ''}。` : '')
      + '可在「插件」页逐个重新启用，或恢复到安全模式前的完整 Profile。'];
    if (allQuarantineNames.length) lines.push(`此前按插件隔离：${allQuarantineNames.join('、')}。`);
    detail.textContent = lines.join('');
    detail.title = safe && safe.manifest ? '备份：' + safe.manifest : '';
  } else if (quarantine) {
    title.textContent = '已临时禁用冲突插件';
    const time = quarantine.at ? (fmtLocalTime(quarantine.at) || quarantine.at) : '';
    if (offNow.length) {
      detail.textContent = `为排除插件冲突，已临时禁用 ${offNow.length} 个插件${time ? '（' + time + '）' : ''}：`
        + offNames.join('、')
        + '。插件没有被卸载；界面恢复后可恢复禁用前的 Profile，或在「插件」页逐个重新启用。';
    } else {
      detail.textContent = `此前的隔离记录${time ? '（' + time + '）' : ''}已不再生效：相关插件已重新启用。仍可恢复到禁用前的 Profile。`;
    }
    detail.title = quarantine.manifest ? '备份：' + quarantine.manifest : '';
  }
  if (btnDisable) {
    const showDisable = !!(ui.degraded && actionableSuspects.length);
    btnDisable.classList.toggle('hidden', !showDisable);
    btnDisable.disabled = !showDisable;
    btnDisable.textContent = pluginBatchDisableLabel(actionableSuspects);
    btnDisable.title = showDisable
      ? '根据报错疑似为：\n' + actionableSuspects.map(pluginSuspectLine).join('\n')
      : '';
  }
  if (btnSafe) {
    const canSafe = !!(ui.degraded && ui.canSafeMode);
    btnSafe.classList.toggle('hidden', !canSafe);
    btnSafe.disabled = !canSafe;
    btnSafe.textContent = suspects.length ? '安全模式启动（停用全部第三方）' : '安全模式启动';
  }
  if (btnSafeRestore) {
    btnSafeRestore.classList.toggle('hidden', !safe);
    btnSafeRestore.disabled = !safe;
  }
  if (btnQuarantineRestore) {
    btnQuarantineRestore.classList.toggle('hidden', !quarantine);
    btnQuarantineRestore.disabled = !quarantine;
  }
  // 状态推送可能在动作进行中到达：重渲染后仍要保持整组按钮锁定与进行中文案。
  if (recoveryBusy) {
    for (const id of RECOVERY_ACTION_IDS) {
      const el = $(id);
      if (el) el.disabled = true;
    }
    if (btnDisable) btnDisable.textContent = '正在禁用并重启…';
  }
}

/** 检查点展示口径：只把有效快照当「最新」，按捕获时间倒序；空槽不占「还有 N 条」，损坏槽只放折叠区。 */
function checkpointGroups(slots) {
  const list = Array.isArray(slots) ? slots.slice() : [];
  list.sort((a, b) => {
    const av = !!(a && a.valid);
    const bv = !!(b && b.valid);
    if (av !== bv) return av ? -1 : 1;
    return (Date.parse(b && b.capturedAt) || 0) - (Date.parse(a && a.capturedAt) || 0);
  });
  const valid = list.filter((s) => s && s.valid);
  const damaged = list.filter((s) => s && !s.valid && s.exists);
  return { latest: valid.length ? valid[0] : null, rest: valid.slice(1).concat(damaged) };
}

function renderRecovery(state) {
  const r = (state && state.recovery) || {};

  // 需要注意的情况：有异常才用警示配色，正常时就一行"一切正常"
  const notes = [];
  if (r.lastExit === 'crashed') {
    notes.push('上次启动器未正常退出（最近一次启动 ' + (fmtLocalTime(r.lastCrashAt) || '未知时间') + '），诊断报告已保存到日志目录');
  }
  if (r.recoveredAt) {
    notes.push('已回退到健康配置（' + fmtLocalTime(r.recoveredAt) + '）' + (r.backupFile ? '，原配置已备份为 ' + r.backupFile : ''));
  }
  if (r.autoRestartStopped) {
    notes.push('自动恢复已停止：服务连续启动失败，请查看日志后手动处理');
  }
  // 本次启动失败的分类（主进程 boot-failure.js 判定 → recovery-plan.js 派生动作为止）。
  // 以前这里只说"已停止"，不说"为什么"；target（哪个包/哪个文件）此前连界面都拿不到。
  const bf = state && state.bootFailure;
  if (bf && bf.kind && !(state && state.running)) {
    const detail = bf.target ? '（' + bf.target + '）' : '';
    notes.push('本次启动失败：' + (bf.reason || '原因未识别') + detail);
  }
  const noteRow = $('recoveryStatusRow');
  if (noteRow) noteRow.classList.toggle('warn', notes.length > 0);
  const iconEl = $('recoveryStatusIcon');
  if (iconEl) iconEl.textContent = notes.length ? '⚠' : '✓';
  const detailEl = $('recoveryStatusDetail');
  if (detailEl) {
    detailEl.textContent = notes.length ? notes.join('；') : '没有未处理的异常。服务反复启动失败时，可用下面的检查点回退配置。';
  }

  // 健康检查点：只把有效快照按捕获时间倒序；最新一条常驻可见，其余默认收起。
  const groups = checkpointGroups(r.checkpoints);
  const latest = groups.latest;
  const rest = groups.rest;
  const slotCount = $('recoverySlotCount');
  if (slotCount) slotCount.textContent = rest.length ? `（还有 ${rest.length} 条）` : '';
  // 健康态判定：服务在运行、没有任何异常/崩溃/回退记录，也没有插件冲突面板
  const healthy = !!(state && state.running) && notes.length === 0 && !!(state && !(state.pluginUi && state.pluginUi.degraded));
  const fillSlots = (wrap, items, emptyText, opts) => {
    if (!wrap) return;
    const sig = JSON.stringify({ items, demote: !!(opts && opts.demote) });
    if (wrap.dataset.sig === sig) return;
    wrap.dataset.sig = sig;
    wrap.textContent = '';
    if (!items.length) {
      if (!emptyText) return;
      const empty = document.createElement('div');
      empty.className = 'recovery-hint';
      empty.textContent = emptyText;
      wrap.appendChild(empty);
      return;
    }
    for (const s of items) wrap.appendChild(recoverySlotEl(s, opts));
  };
  fillSlots($('recoverySlotsLatest'), latest ? [latest] : [], '还没有检查点：服务正常启动一次后会自动记录。', { demote: healthy });
  fillSlots($('recoverySlots'), rest, '没有更早的检查点。');

  // 服务状态 + 操作按钮
  const phase = (state && state.phase) || (state && state.running ? 'ready' : 'stopped');
  const pluginBusy = !!((state && state.pluginOp && state.pluginOp.busy)
    || (state && state.pluginSetup && state.pluginSetup.running)
    || (state && state.pluginSetupLive && state.pluginSetupLive.preparing));
  const busy = phase === 'starting' || phase === 'stopping' || phase === 'restarting' || !!(state && state.settling) || pluginBusy;
  const sState = $('recoveryServiceState');
  if (sState) {
    sState.textContent = phase === 'stopping' ? '正在停止…'
      : phase === 'restarting' ? '正在重启…'
        : phase === 'starting' ? '正在启动…'
          : (state && state.settling) ? '正在确认服务状态…'
            : (state && state.running) ? '运行中（PID ' + (state.pid || '-') + '）'
              : pluginBusy ? '正在安装插件（暂缓启动）'
                : (state && state.blocked) ? '端口被占用' : '已停止';
  }
  const dot = $('diagServiceDot');
  if (dot) {
    const dotCls = (phase === 'stopping' || phase === 'starting' || phase === 'restarting' || (state && state.settling) || pluginBusy)
      ? ' busy'
      : (state && state.running ? ' running' : ' stopped');
    dot.className = 'dot' + dotCls;
  }
  const bStart = $('btnRecoveryStart');
  const bStop = $('btnRecoveryStop');
  const bRestart = $('btnRecoveryRestart');
  if (bStart) bStart.disabled = !!(state && state.running) || busy;
  if (bStop) bStop.disabled = !(state && state.running) || (phase === 'stopping' || !!(state && state.settling));
  if (bRestart) bRestart.disabled = busy;
}
$('btnRecoveryRefresh').addEventListener('click', () => {
  void cmd('getState').then((s) => { if (s) render(s) });
  if ((window._logSource || 'launcher') !== 'launcher') void loadLogSource(window._logSource);
});
$('btnRecoveryStart').addEventListener('click', async () => {
  const r = await cmd('start');
  if (r && r.ok === false) showConsoleToast('✕ ' + (r.error || '服务启动失败，请查看日志'));
});
$('btnRecoveryStop').addEventListener('click', () => { void cmd('stop') });
// 与主页按钮同一入口：停 → 起 → 刷新独立窗口（服务未运行时就退化为单纯启动）
$('btnRecoveryRestart').addEventListener('click', async () => {
  const r = await cmd('restartDsh');
  if (r && r.ok === false) showConsoleToast('✕ ' + (r.error || '服务重启失败，请查看日志'));
});
$('btnRecoveryDiag').addEventListener('click', async () => {
  setRecoveryDiagStatus('正在生成诊断报告…', '');
  const r = await cmd('diagnosticNow');
  if (r && r.ok) setRecoveryDiagStatus('✓ 诊断报告已保存到诊断目录（保留最近 3 份）', 'ok');
  else setRecoveryDiagStatus('✕ 生成失败，请查看日志', 'error');
});
$('btnRecoveryDiagDir').addEventListener('click', () => { void cmd('openDiagnosticsDir') });
// 插件冲突恢复：按插件隔离 / 安全模式 / 恢复 Profile（都会重启服务，确认框说明真实动作与备份）
$('btnPluginDisableSuspects').addEventListener('click', async () => {
  const ui = window._pluginUi || {};
  const suspects = (Array.isArray(ui.suspects) ? ui.suspects : []).filter((s) => s && s.actionable);
  if (!suspects.length) return;
  const lines = suspects.map((s) => '· ' + pluginSuspectLine(s));
  const existing = (ui.quarantine && Array.isArray(ui.quarantine.disabled)) ? ui.quarantine.disabled : [];
  const ok = await confirmDialog({
    title: suspects.length === 1 ? '禁用疑似冲突插件并重启 DSH？' : `禁用这 ${suspects.length} 个疑似冲突插件并重启 DSH？`,
    body: '将只禁用以下疑似冲突插件：\n' + lines.join('\n')
      + '\n\n会先备份当前 Profile；界面恢复后可在本页整体恢复。其他插件不受影响。'
      + (existing.length ? '\n\n已有隔离记录，本次会扩大隔离范围；恢复时仍回到第一次隔离前的状态。' : ''),
    confirmText: '禁用并重启',
    danger: true,
  });
  if (!ok) return;
  // 禁用 + 重启是一次会改 Profile 的连续动作：整组按钮锁住，直到命令返回。
  setRecoveryBusy(true);
  try {
    const r = await cmd('pluginDisableSuspects', { npms: suspects.map((s) => s.npm) });
    const done = ((r && Array.isArray(r.disabled)) ? r.disabled : []).map((d) => d.name || d.npm).filter(Boolean);
    const extra = (r && Array.isArray(r.warnings) && r.warnings.length) ? '；' + r.warnings.join('；') : '';
    if (!r || r.ok === false) {
      const prefix = done.length ? `已禁用 ${done.join('、')}，但` : '';
      showConsoleToast('✕ ' + prefix + ((r && r.error) || '操作失败，请查看日志') + extra);
      return;
    }
    const failed = Array.isArray(r.failed) ? r.failed : [];
    const base = done.length ? `✓ 已禁用 ${done.join('、')}，正在重启 DSH` : '✓ 正在重启 DSH';
    showConsoleToast((failed.length
      ? `${base}；未能停用 ${failed.map((f) => f.npm).join('、')}`
      : base) + extra);
  } finally {
    setRecoveryBusy(false);
  }
});
async function restoreQuarantineProfile() {
  const q = (window._pluginUi || {}).quarantine || null;
  const names = pluginQuarantineNames(q);
  const ok = await confirmDialog({
    title: '恢复禁用前的 Profile？',
    body: '会用备份覆盖当前 Profile 并重启 DSH；隔离期间对插件做的改动（启停/安装）会被撤销。'
      + (names.length ? '\n\n当前隔离：' + names.join('、') : ''),
    confirmText: '恢复并重启',
    danger: true,
  });
  if (!ok) return;
  setRecoveryBusy(true);
  try {
    const r = await cmd('pluginQuarantineRestore');
    if (!r || r.ok === false) showConsoleToast('✕ 恢复失败：' + ((r && r.error) || '无响应，请查看日志'));
    else showConsoleToast('✓ 已恢复禁用前的 Profile，正在重启 DSH');
  } finally {
    setRecoveryBusy(false);
  }
}
$('btnPluginQuarantineRestore').addEventListener('click', restoreQuarantineProfile);
// 卡片在界面健康后会隐藏；插件页工具栏保留同一个入口，动作与确认文案完全一致。
$('btnPluginsQuarantineRestore').addEventListener('click', restoreQuarantineProfile);
$('btnPluginSafeMode').addEventListener('click', async () => {
  const ok = await confirmDialog({
    title: '以安全模式重启 DSH？',
    body: '会先备份当前 Profile，然后只加载官方插件并重启服务。第三方插件不会被卸载，之后可以逐个重新启用或整体恢复。',
    confirmText: '安全模式重启',
    danger: true,
  });
  if (!ok) return;
  setRecoveryBusy(true);
  try {
    const r = await cmd('pluginSafeMode');
    const extra = (r && Array.isArray(r.warnings) && r.warnings.length) ? '；' + r.warnings.join('；') : '';
    if (!r || r.ok === false) showConsoleToast('✕ 安全模式启动失败：' + ((r && r.error) || '无响应，请查看日志') + extra);
    else showConsoleToast('✓ 已进入安全模式，正在重启 DSH' + extra);
  } finally {
    setRecoveryBusy(false);
  }
});
$('btnPluginSafeModeRestore').addEventListener('click', async () => {
  const ok = await confirmDialog({
    title: '恢复安全模式前的 Profile？',
    body: '会用备份覆盖当前 Profile 并重启 DSH；安全模式期间对插件做的改动（启停/安装）会被撤销。',
    confirmText: '恢复并重启',
    danger: true,
  });
  if (!ok) return;
  setRecoveryBusy(true);
  try {
    const r = await cmd('pluginSafeModeRestore');
    if (!r || r.ok === false) showConsoleToast('✕ 恢复失败：' + ((r && r.error) || '无响应，请查看日志'));
    else showConsoleToast('✓ 已恢复 Profile，正在重启 DSH');
  } finally {
    setRecoveryBusy(false);
  }
});
$('btnPluginOpenList').addEventListener('click', () => showPage('plugins'));

// ---------- 事件绑定 ----------

$('btnOpen').addEventListener('click', () => {
  // 环境缺失时"打开 DeepSeek Harness"→ 直接跳转运行环境页（一键安装向导），不尝试打开独立窗口
  const env = window._envSummary;
  if (env && !env.ready) { showPage('env'); return; }
  cmd('openWeb');
});
// 可复制的链接式文字：拖选文字时不打开网页，单击仍保留原动作。
function selectedTextTouches(el) {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.toString()) return false;
  for (let i = 0; i < selection.rangeCount; i++) {
    if (selection.getRangeAt(i).intersectsNode(el)) return true;
  }
  return false;
}
$('urlText').addEventListener('click', (event) => {
  if (!selectedTextTouches(event.currentTarget) && window._currentUrl) cmd('openUrlExternal');
});
// 两个具体版本号：分别打开 DSHL / DSH 仓库中对应版本的 GitHub Release
$('launcherVersion').addEventListener('click', (event) => {
  if (!selectedTextTouches(event.currentTarget)) cmd('openLauncherRelease');
});
$('dshVersion').addEventListener('click', (event) => {
  if (!selectedTextTouches(event.currentTarget)) cmd('openDshRelease');
});
// 启动/停止：启动失败不再静默 —— 按主进程回传的原因跳页或就地提示 8 秒
let toggleHintTimer = null;
function showToggleHint(text, kind) {
  const el = $('toggleHint');
  if (!el) return;
  el.textContent = text;
  el.className = 'recovery-hint' + (kind ? ' ' + kind : '');
  if (toggleHintTimer) clearTimeout(toggleHintTimer);
  toggleHintTimer = setTimeout(() => {
    const now = $('toggleHint');
    if (now) now.classList.add('hidden');
  }, 8000);
}
$('btnToggle').addEventListener('click', async () => {
  const btn = $('btnToggle');
  const wasServing = !!window._running; // 运行中点击 = 重启；未运行 = 启动（主进程同一入口，语义一致）
  btn.disabled = true;
  const r = await cmd('restartDsh');
  const st = window._lastState;
  const ph = (st && st.phase) || '';
  const stillBusy = ph === 'starting' || ph === 'stopping' || ph === 'restarting' || !!(st && st.settling) || (!window._running && !!window._pluginOpBusy);
  btn.disabled = stillBusy;
  if (r && r.ok) return;
  const reason = (r && r.reason) || 'start-failed';
  if (reason === 'env-not-ready') {
    // 环境未就绪：把用户直接送到"运行环境"页（那里就是一键安装入口）
    showToggleHint('运行环境未就绪：先完成环境安装，装好后会自动启动服务', 'error');
    showPage('env');
  } else if (reason === 'blocked') {
    showToggleHint((r && r.error) || '端口被其他程序占用：按上方警示卡一键换端口，或关闭占用程序', 'error');
  } else if (reason === 'profile-busy') {
    showToggleHint((r && r.error) || '正在安装插件，完成后会自动启动服务', '');
  } else if (reason === 'busy') {
    showToggleHint('服务正在停止或交接中：请稍候再试', 'error');
  } else {
    showToggleHint(wasServing ? '重启失败，服务已停止：请查看日志后重试' : '服务启动失败：请查看日志（详细原因已写入 dshl.log）', 'error');
  }
});
// 崩溃/异常提示卡「知道了」：主进程记账崩溃项 + 会话级记住当前提示签名，确保非崩溃类提醒也能正常收起
$('btnCrashNoteClose').addEventListener('click', async () => {
  if (window._crashNoteSig) window._crashNoteDismissedSig = window._crashNoteSig;
  await cmd('ackCrashNotice');
  const el = $('crashNote');
  if (el) el.classList.add('hidden');
});
$('btnCrashNoteRecover').addEventListener('click', () => showPage('recovery'));
$('btnCrashNoteDiag').addEventListener('click', async () => {
  const btn = $('btnCrashNoteDiag');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '导出中…';
  const r = await cmd('diagnosticNow');
  btn.textContent = r && r.ok ? '已导出 ✓' : '导出失败';
  setTimeout(() => { btn.textContent = old; btn.disabled = false; }, 3000);
});
$('btnTest').addEventListener('click', () => cmd('testNotify'));
$('btnLogs').addEventListener('click', () => showPage('log'));
$('btnPluginRecoveryJump').addEventListener('click', () => showPage('recovery'));

$('btnConsoleReturn').addEventListener('click', () => { void cmd('consoleClose'); });
document.querySelectorAll('#consoleNav .console-nav-item').forEach((el) => {
  el.addEventListener('click', () => showPage(el.dataset.page));
});
$('btnOpenLogsDir').addEventListener('click', () => cmd('openLogs'));


// 日志与反馈页：复制全部日志 / 清空显示（只清界面，不动日志文件）
$('btnLogCopyAll').addEventListener('click', async () => {
  const btn = $('btnLogCopyAll');
  const text = $('logFull').textContent || '';
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = '已复制 ✓';
  } catch {
    btn.textContent = '复制失败';
  }
  setTimeout(() => { btn.textContent = '复制日志'; }, 2000);
});

// ---------- 日志来源切换 ----------
// 原来只有一个日志区，读的是**启动器自己的**日志；而"服务为什么起不来"写在 DSH 子进程的
// stderr 里（server.err.log），那条路径只在「导出诊断报告」里出现 —— 用户被通知"查看日志"
// 却看不到原因。这里给出来源切换，服务侧失败时默认按钮直接把人送到「服务错误」。
window._logSource = 'launcher';
const LOG_SOURCE_HINT = {
  launcher: '显示最近 60 行；更早的日志见「打开日志文件夹」',
  'server-err': 'DSH 服务进程的错误输出（最近 120 行）—— 服务起不来时原因在这里',
  'server-out': 'DSH 服务进程的正常输出（最近 120 行，含启动地址）',
};

function renderLogCause(state) {
  const row = $('logCause');
  if (!row) return;
  const text = (state && state.serviceError) || '';
  const el = $('logCauseText');
  if (el) el.textContent = text;
  row.classList.toggle('hidden', !text);
}

let logSourceSeq = 0;
async function loadLogSource(source) {
  const seq = ++logSourceSeq;
  const key = LOG_SOURCE_HINT[source] ? source : 'launcher';
  window._logSource = key;
  window._logClearedBase = undefined;
  document.querySelectorAll('#logSources [data-log-source]').forEach((el) => {
    const active = el.dataset.logSource === key;
    el.classList.toggle('checked', active);
    el.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const hint = $('logHint');
  if (hint) hint.textContent = LOG_SOURCE_HINT[key];
  const el = $('logFull');
  if (!el) return;
  if (key === 'launcher') {
    el.textContent = (window._lastState && window._lastState.log) || '暂无日志';
    return;
  }
  const r = await cmd('logRead', { source: key });
  if (seq !== logSourceSeq || window._logSource !== key) return; // 防止慢返回的旧日志源覆盖当前选中的源
  if (!r || !r.ok) {
    el.textContent = '读取失败：' + ((r && r.error) || '未知原因');
    return;
  }
  el.textContent = r.text || `（${r.label}日志暂无内容 —— 服务还没启动过，或日志已轮转）`;
}

$('logSources').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-log-source]');
  if (!btn) return;
  void loadLogSource(btn.dataset.logSource);
});
$('btnLogCauseJump').addEventListener('click', () => { void loadLogSource('server-err'); });

$('btnLogClear').addEventListener('click', () => {
  if ((window._logSource || 'launcher') === 'launcher') {
    window._logClearedBase = (window._lastState && window._lastState.log) || '';
  }
  $('logFull').textContent = '（已清空显示，新日志会继续追加）';
});
$('btnAuto').addEventListener('click', () => cmd('toggleAutostart'));
$('btnNotify').addEventListener('click', () => {
  const chip = $('btnNotify');
  cmd('setNotify', !chip.classList.contains('checked'));
});
// 桌面快捷键模式：切换只写配置；真正生效需重启启动器（preload 在页面脚本前决定 runtime）
$('btnDesktopShell').addEventListener('click', () => {
  const chip = $('btnDesktopShell');
  void cmd('setDesktopShell', !chip.classList.contains('checked'));
});
$('btnOpenEnv').addEventListener('click', () => showPage('env'));
// 首页状态卡：Node.js 升级入口（该行只在 env.nodeUpgrade 存在时可见；与运行环境页的升级卡同一份逻辑）
$('btnNodeUpgrade').addEventListener('click', () => void startNodeUpgrade());
$('btnEnvBack').addEventListener('click', () => showPage('settings'));
$('btnReset').addEventListener('click', async () => {
  const ok = await confirmDialog({
    title: '恢复默认设置？',
    body: '会重置缩放、主题、端口、更新渠道、通知开关与桌面快捷键模式，并把窗口恢复为默认尺寸；已安装的 Node / pnpm / DSH 与 DSH 自己的数据不受影响。',
    confirmText: '恢复默认',
    danger: true,
  });
  if (ok) void cmd('resetDefaults');
});

// 运行环境页
$('btnEnvFix').addEventListener('click', () => showPage('env'));
$('btnEnvOpen').addEventListener('click', () => showPage('env'));
$('btnPortSwitch').addEventListener('click', () => {
  if (window._suggestedPort) cmd('portSwitchStart', { port: window._suggestedPort });
});
$('btnPortOpenSettings').addEventListener('click', () => {
  if (window._consolePage !== 'general') showPage('general');
  const btn = $('btnPort');
  if (btn) {
    try { btn.scrollIntoView({ behavior: 'smooth', block: 'center' }); } catch { /* noop */ }
    try { btn.focus(); } catch { /* noop */ }
  }
});
$('btnEnvRecheck').addEventListener('click', () => { void cmd('envDetect'); });
$('btnEnvCopyDiag').addEventListener('click', async () => {
  await cmd('envCopyDiagnostics');
  showConsoleToast('✓ 诊断信息已复制到剪贴板');
});
$('btnEnvInstallAll').addEventListener('click', () => {
  const items = missingEnvItems(window._envSummary);
  if (items.length) void cmd('envInstall', { items });
});
$('btnEnvCancel').addEventListener('click', () => void cmd('envCancel'));
$('btnEnvRetry').addEventListener('click', () => {
  const items = window._lastInstallItems || [];
  if (items.length) void cmd('envInstall', { items });
});
$('btnEnvOpenInstallLog').addEventListener('click', () => void cmd('openInstallLog'));

// 版本行内联检查结果提示：终态（已是最新/发现新版本）3 秒后自动消失（新状态到达会重置计时）。
// opts.sticky：「检查中…」这类"还没结束"的提示不参与 3 秒清除 —— 一次检查最坏可能几十秒到几分钟，
// 提示先消失会让界面看起来"点了没反应"（2026-10 反馈），而后续状态推送会自己把它换掉。
const versionHintTimers = {};
function flashVersionHint(el, text, title, key, opts) {
  if (!el) return;
  if (versionHintTimers[key]) { clearTimeout(versionHintTimers[key]); versionHintTimers[key] = null; }
  el.textContent = text;
  el.title = title || '';
  if (text && !(opts && opts.sticky)) versionHintTimers[key] = setTimeout(() => { el.textContent = ''; el.title = ''; versionHintTimers[key] = null; }, 3000);
}

// ---------- 自动更新（electron-updater → GitHub Releases） ----------
// 启动器更新失败：按主进程给的 errorKind 给一句短标签（行内只放得下几个字），
// 完整原因 + 手动下载指引放 tooltip；失败态提示常驻，不再自动消失（要让人来得及看和操作）。
const UPDATER_FAIL_LABELS = {
  network: '网络不可达',
  blocked: 'GitHub 访问受限',
  'not-found': '暂无发布信息',
  checksum: '安装包校验失败',
  install: '安装程序启动失败',
  unknown: '检查更新失败',
};
function updaterFailureLabel(u) {
  return UPDATER_FAIL_LABELS[(u && u.errorKind) || ''] || '检查更新失败';
}
function updaterFailureTitle(u) {
  const lines = [];
  if (u && u.error) lines.push(u.error);
  if (u && u.errorHint) lines.push(u.errorHint);
  return lines.join('\n');
}

function renderUpdater(u) {
  if (!u) return;
  window._updater = u;
  const hasUpdate = (u.status === 'downloading' || u.status === 'downloaded') && !!u.latest;

  // 主页面最低端"启动器版本"行：检测到更新时同行显示"更新到 vX"按钮
  const updateBtn = $('btnUpdateNow');
  updateBtn.classList.toggle('hidden', !hasUpdate);
  updateBtn.disabled = u.status === 'downloading'; // 下载中禁用：此时点它只会"重新检查"，误导用户
  updateBtn.classList.toggle('update-ready', u.status === 'downloaded'); // 只对"已就绪"用绿色强调
  if (u.status === 'downloading') updateBtn.textContent = `下载中 ${u.percent || 0}%…`;
  else if (hasUpdate) updateBtn.textContent = `更新到 v${u.latest}`;
  // 版本行"检查更新"按钮常驻（有可用更新时隐藏，避免与"更新到 vX"并存）；检查中显示"检查中…"并禁用
  const hoverCheck = $('btnUpCheckNow');
  if (hoverCheck) {
    hoverCheck.style.display = hasUpdate ? 'none' : '';
    hoverCheck.disabled = u.status === 'checking';
    hoverCheck.textContent = u.status === 'checking' ? '检查中…' : '检查更新';
    hoverCheck.title = u.status === 'dev'
      ? '当前从源码运行（开发模式），启动器自动更新仅在安装版可用'
      : '检查启动器更新';
  }
  // 版本行内联检查结果反馈（终态 3 秒后自动消失；"检查中"常驻到结果到达，避免慢检查看起来没反应）
  const rowHint = $('updRowHint');
  if (rowHint) {
    let text = '';
    let title = '';
    let sticky = false;
    if (u.status === 'checking') { text = '正在检查更新…'; sticky = true; }
    else if (u.status === 'dev') {
      text = '开发模式不检查更新';
      title = '当前从源码运行（开发模式），启动器自动更新仅在安装版可用；DSH 更新不受影响';
    }
    else if (u.status === 'downloading') text = `发现新版本 v${u.latest}，下载中…`;
    else if (u.status === 'downloaded') text = `新版本 v${u.latest} 已就绪`;
    else if (u.status === 'up-to-date') text = '已是最新版本';
    else if (u.status === 'error') { text = updaterFailureLabel(u); title = updaterFailureTitle(u); sticky = true; }
    flashVersionHint(rowHint, text, title, 'upd', { sticky });
  }
  // 失败态给「手动下载」：自动更新走不通时（尤其没 VPN 连不上 GitHub），还能让能访问的同事
  // 下载安装包后转交；成功/进行中不出现，不占常规版面。
  const manualBtn = $('btnUpManual');
  if (manualBtn) {
    const failed = u.status === 'error';
    manualBtn.classList.toggle('hidden', !failed);
    manualBtn.title = failed ? (updaterFailureTitle(u) || '在浏览器打开发布页手动下载安装包') : '';
  }
}

// 主页面底端链接
$('btnGithub').addEventListener('click', () => void cmd('openGithub'));
$('btnChangelog').addEventListener('click', () => void cmd('openChangelog'));
// 主页面"启动器版本"行按钮：已就绪 → 立即安装；否则 → 检查更新
$('btnUpdateNow').addEventListener('click', () => {
  const u = window._updater;
  if (u && u.status === 'downloaded') void cmd('updaterInstall');
  else void cmd('updaterCheck');
});
// 主页面"启动器版本"行：常驻"检查更新"按钮
// 点击当刻就反馈，不等主进程状态推送；撞上在途检查时 checkForUpdates 不会再发 checking 事件，
// 没有这段即时反馈，按钮看起来就像点了没反应。开发模式（未打包）主进程会直接回 status=dev。
$('btnUpCheckNow').addEventListener('click', () => {
  const rowHint = $('updRowHint');
  const hoverCheck = $('btnUpCheckNow');
  flashVersionHint(rowHint, '正在检查更新…', '', 'upd', { sticky: true });
  if (hoverCheck) { hoverCheck.disabled = true; hoverCheck.textContent = '检查中…'; }
  void cmd('updaterCheck').then((r) => {
    if (r && r.status === 'dev') { renderUpdater(r); return; }
    if (!r || !r.status) {
      flashVersionHint(rowHint, '检查更新失败', '主进程未返回状态', 'upd');
      if (hoverCheck) { hoverCheck.disabled = false; hoverCheck.textContent = '检查更新'; }
    }
  });
});
// 失败态「手动下载」：打开官方发布页（固定地址由主进程决定，界面不传 URL）
$('btnUpManual').addEventListener('click', () => void cmd('openLauncherDownload'));

// ---------- DSH 更新（检测全自动、更新全手动：点"立即更新"才执行） ----------

/** 当前 Node 升级目标大版本（来自环境探测；缺省 26，与主进程策略一致）。 */
function nodeTargetMajor() {
  const up = window._envSummary && window._envSummary.nodeUpgrade;
  return (up && up.targetMajor) || 26;
}

/**
 * 「Node.js 升级」行的显隐：有可升级事实、且当前没有待执行的 DSH 更新时才显示。
 * 有 DSH 更新时，Node 会被「立即更新」一键串行带上，不再作为第三个必须点的按钮；
 * 用户仍可去运行环境页手动提前升级。状态变化后由 renderEnvSummary / renderDshUpdate 共同刷新。
 */
function applyNodeUpgradeVisibility() {
  const row = $('nodeUpgradeRow');
  const btn = $('btnNodeUpgrade');
  if (!row || !btn) return;
  const up = window._envSummary && window._envSummary.nodeUpgrade;
  const u = window._dshUpdate;
  const dshPending = !!(u && (u.status === 'available' || u.status === 'updating' || (u.status === 'error' && u.nodeBlocked)));
  const show = !!(up && !dshPending);
  row.classList.toggle('hidden', !show);
  btn.classList.toggle('hidden', !show);
}

/**
 * 首次点击「立即更新」：先只读预检，必要时把 Node 升级并进同一次确认。
 * 这样用户不会先被拦下、再去找第二个按钮；预检不可用时仍退回原来的更新入口（主进程会给出准确错误）。
 */
async function startDshUpdateSmart() {
  const u = window._dshUpdate || {};
  if (window._dshUpdatePlanning) return; // 预检可能几秒：防双击/重复确认
  if (u.kind === 'source') { void cmd('openDshDir'); return; }
  window._dshUpdatePlanning = true;
  const btn = $('btnDshUpdateNow');
  if (btn) { btn.disabled = true; btn.textContent = '检查中…'; }
  let started = false;
  try {
    let pre = null;
    try { pre = await cmd('dshUpdatePreflight'); } catch { pre = null; }
    if (!pre || pre.ok !== true) { void cmd('dshUpdateNow'); started = true; return; }
    if (!pre.needsNode) { void cmd('dshUpdateNow'); started = true; return; }
    if (!pre.canUpgrade) {
      showConsoleToast('✕ 需要 Node.js ' + (pre.targetMajor || 26) + ' LTS：'
        + (pre.error || '本机 Node 由其他方式管理，请先用它的方式升级后再试'));
      return;
    }
    const major = pre.targetMajor || 26;
    const ok = await confirmDialog({
      title: `先升级 Node.js 到 ${major} LTS，再更新 DSH？`,
      body: `更新到 v${pre.latest || '新版本'} 需要 Node.js ${major} LTS`
        + (pre.engines ? `（目标版本要求 ${pre.engines}）` : '')
        + `，本机是 v${pre.nodeVersion || '未知'}。\n\n`
        + '将先升级 Node.js（免管理员授权，不改动系统现有 Node 与 PATH 顺序）'
        + '，完成后自动继续更新 DSH。DSH 更新会重启服务，进行中的对话会中断；'
        + '若 Node 升级失败，当前 DSH 不会被改动。',
      confirmText: '开始升级并更新',
      danger: true,
    });
    if (!ok) return;
    const r = await cmd('dshUpdateWithNode');
    if (!r || r.ok === false) {
      showConsoleToast('✕ 无法开始升级：' + ((r && r.error) || '无响应，请查看日志'));
      return;
    }
    started = true;
    // 预检后 Node 已达标：直接更新 DSH，留在「通用」页看进度
    if (r.direct) return;
    // 先看 Node 安装进度；Node 完成后主进程会切回「通用」显示 DSH 更新进度
    showPage('env');
  } finally {
    window._dshUpdatePlanning = false;
    // 没有真正开始更新（取消确认/预检失败/无法升级）：把按钮恢复成当前状态的正确文案
    if (!started && window._dshUpdate) renderDshUpdate(window._dshUpdate);
  }
}

/**
 * 「升级 Node 并更新 DSH」：一次确认 + 一次 UAC，Node 成功后主进程自动继续 DSH 更新。
 * 这是 nodeBlocked 状态下的主操作；用确认框说清两个阶段与中断风险，不做无提示的后台系统变更。
 */
async function startDshUpdateWithNode() {
  const u = window._dshUpdate || {};
  const from = String((window._envSummary && window._envSummary.node && window._envSummary.node.version) || '较低版本');
  const major = nodeTargetMajor();
  const ok = await confirmDialog({
    title: `先升级 Node.js 到 ${major} LTS，再更新 DSH？`,
    body: `更新到 v${u.latest || '新版本'} 需要 Node.js ${major} LTS，本机是 v${from}。\n\n`
      + '将先升级 Node.js（免管理员授权，不改动系统现有 Node 与 PATH 顺序），完成后自动继续更新 DSH。'
      + 'DSH 更新会重启服务，进行中的对话会中断；若 Node 升级失败，当前 DSH 不会被改动。',
    confirmText: '开始升级并更新',
    danger: true,
  });
  if (!ok) return;
  const r = await cmd('dshUpdateWithNode');
  if (!r || r.ok === false) {
    showConsoleToast('✕ 无法开始升级：' + ((r && r.error) || '无响应，请查看日志'));
    return;
  }
  // 预检后 Node 已达标：直接更新 DSH，留在「通用」页看进度
  if (r.direct) return;
  // 先看 Node 安装进度；Node 完成后主进程会切回「通用」显示 DSH 更新进度
  showPage('env');
}

function renderDshUpdate(u) {
  window._dshUpdate = u || null;
  const status = u ? u.status : 'idle';
  const latest = u ? u.latest : '';
  const kind = u ? u.kind : '';
  const isSource = kind === 'source';
  // 版本来源标记：只在"该版本本次检查仍只挂在 next 上"时显示。它来自本次检查的结果（u.latestTag），
  // 每次检查重算 —— 上游把它推到 alpha/latest 之后，下一次检查这一行就不再带标记（不粘历史、不落盘）。
  const nextMark = u && u.latestTag === 'next' ? ' (next)' : '';

  // 常驻"目标版本"：有可用更新/更新中时显示 → vX (next)，随每次检查结果刷新
  const targetEl = $('dshUpdTarget');
  if (targetEl) {
    const showTarget = (status === 'available' || status === 'updating') && !!latest;
    targetEl.textContent = showTarget ? `→ v${latest}${nextMark}` : '';
    targetEl.classList.toggle('hidden', !showTarget);
  }

  // 主页面按钮
  const btn = $('btnDshUpdateNow');
  if (btn) {
    const show = status === 'available' || status === 'updating' || status === 'error';
    btn.classList.toggle('hidden', !show);
    if (show) {
      if (status === 'available' && isSource) {
        btn.disabled = false;
        btn.textContent = '手动更新';
        btn.title = `新版本 v${latest}${nextMark} 可用：当前为源码安装，点此打开源码目录（git pull && pnpm run build 后重启服务）`;
      } else if (status === 'available' && u.targetBroken) {
        // 目标版本的安装树已被证明跑不起来：不给可点的"立即更新"，否则文案承诺了一个必然失败的动作。
        btn.disabled = true;
        btn.textContent = '该版本不可用';
        btn.title = `新版本 v${latest}${nextMark} 的安装包在本机无法运行`
          + (u.targetBrokenDetail ? `（${u.targetBrokenDetail}）` : '（依赖导出缺失）')
          + '：可能是该版本发布包有问题，也可能是本次安装不完整；禁用或卸载插件无效。可稍后重试检查更新';
      } else if (status === 'available') {
        btn.disabled = false;
        btn.textContent = '立即更新';
        // 耗时口径按实测给，且明确区分"预装好了"与"还得现装"：
        // 预装就绪 = 改名切换 + 重启服务（实测约 15s）；只有缓存 = 整树解包落盘（实测约 1 分钟）
        btn.title = u.staged
          ? `新版本 v${latest}${nextMark} 可用（已预装就绪）：点击后约 15 秒完成（会重启服务，进行中的对话会中断）`
          : u.prewarmed
            ? `新版本 v${latest}${nextMark} 可用（依赖已缓存）：点击后约 1 分钟完成（会重启服务，进行中的对话会中断）`
            : `新版本 v${latest}${nextMark} 可用：点击后约 1-2 分钟完成（会重启服务，进行中的对话会中断）`;
      } else if (status === 'updating') {
        btn.disabled = true;
        btn.textContent = '更新中…';
        btn.title = '更新完成后会自动重启服务';
      } else if (u.nodeBlocked) {
        // 目标版本要求更高 Node：有可执行的升级入口时给"一步到位"的动作（先升 Node 再自动更新 DSH），
        // 没有入口（nvm/Scoop/自定义路径）才退回"重试"，不把用户导向没有按钮的页面。
        btn.disabled = false;
        if (u.nodeUpgradeAvailable) {
          btn.textContent = '升级 Node 并更新';
          btn.title = (u.error || '新版本要求更高版本的 Node.js')
            + `（点此先升级 Node.js ${nodeTargetMajor()} LTS（免管理员授权），成功后自动更新 DSH；当前版本不受影响）`;
        } else {
          btn.textContent = '重试';
          btn.title = (u.error || '新版本要求更高版本的 Node.js')
            + '（请先用当前 Node 的版本管理器升级，再点此重试；当前 DSH 版本不受影响）';
        }
      } else {
        btn.disabled = false;
        btn.textContent = '重试';
        btn.title = (u.error || '未知错误') + '（旧版本不受影响，仍可正常使用）';
      }
    }
  }

  // 升级代价（只读预判，来自主进程）：目标版本下会被 DSH 门禁拒绝的插件。
  // 只在"真有插件会失效"或"判不了"时占版面；全部兼容时这行不存在 —— 常规升级不多一行噪音。
  const compatEl = $('dshUpdCompat');
  if (compatEl) {
    const c = u && u.pluginCompat ? u.pluginCompat : null;
    const bad = c && c.ok === true && Array.isArray(c.incompatible) ? c.incompatible : [];
    const unknown = c && c.ok === true && Array.isArray(c.unknown) ? c.unknown : [];
    let text = '';
    if (status === 'available' && !(u && u.targetBroken) && bad.length) {
      const names = bad.map((x) => x.name).join('、');
      text = `⚠ 升级后 ${bad.length} 个插件会失效：${names}。插件不会被动到；等作者发布兼容版后在插件页更新即可，也可逐条授权豁免`;
    } else if (status === 'available' && !(u && u.targetBroken) && unknown.length) {
      text = `⚠ 未能确认 ${unknown.length} 个插件的兼容性：${unknown.map((x) => x.name).join('、')}`;
    } else if (status === 'available' && !(u && u.targetBroken) && c && c.ok === false) {
      text = '⚠ 未能确认已装插件在新版本下的兼容性（读不到 profile 或目标版本非法）';
    }
    compatEl.textContent = text;
    compatEl.classList.toggle('hidden', !text);
  }

  // 版本行"检查更新"按钮常驻：已有更新/更新中时隐藏；检查中显示"检查中…"并禁用
  // 失败态（error）保留这个按钮：更新被拦下（目标版本低于当前/缓存已作废）时，用户需要一条"重新检查"的路，
  // 否则失败态下只剩「重试」，而重试走的是同一条被拦下的判定。
  const hoverCheck = $('btnDshCheckHover');
  if (hoverCheck) {
    hoverCheck.style.display = (status === 'available' || status === 'updating') ? 'none' : '';
    hoverCheck.disabled = status === 'checking';
    hoverCheck.textContent = status === 'checking' ? '检查中…' : '检查更新';
  }
  // 版本行内联检查结果反馈（终态 3 秒后自动消失；"检查中"常驻到结果到达，避免慢检查看起来没反应）
  const rowHint = $('dshUpdRowHint');
  if (rowHint) {
    let text = '';
    let sticky = false;
    if (status === 'checking') { text = '正在检查更新…'; sticky = true; }
    // 版本号（含 (next) 标记）由上面的常驻"目标版本"显示，这里不再重复一遍
    else if (status === 'available') text = u.targetBroken ? '新版本安装包不可用' : '发现新版本';
    else if (status === 'updating') text = '更新中…';
    else if (status === 'updated') text = `已更新到 v${u.current}`;
    else if (status === 'up-to-date') text = '已是最新版本';
    else if (status === 'error') text = u.nodeBlocked ? '需先升级 Node.js' : '检查/更新失败';
    flashVersionHint(rowHint, text, status === 'error' ? (u.error || '') : '', 'dsh', { sticky });
  }

  // 设置页不再有"DSH 版本与更新"行：版本、检查、更新入口都在主页面行内

  renderDshUpdateProgress(u);
  // DSH 更新待执行时隐藏独立的 Node 升级按钮（由「立即更新」一键串行带上）
  applyNodeUpgradeVisibility();
}

// ---------- DSH 更新进度卡 ----------
// 只画"第几步 / 共几步 + 已用时间 + 当前动作"：npm 安装没有可靠百分比，伪造进度比没有更糟。
let dshUpdTimer = null;
function stopDshUpdTimer() { if (dshUpdTimer) { clearInterval(dshUpdTimer); dshUpdTimer = null; } }
function fmtUpdElapsed(ms) {
  const s = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (s < 60) return `${s} 秒`;
  const m = Math.floor(s / 60);
  return `${m} 分 ${String(s % 60).padStart(2, '0')} 秒`;
}
function renderDshUpdateProgress(u) {
  const box = $('dshUpdateProgress');
  if (!box) return;
  const status = u ? u.status : 'idle';
  stopDshUpdTimer();

  if (status === 'updating') {
    box.classList.remove('hidden');
    box.textContent = '';
    const startedAt = Number(u.startedAt) || Date.now();
    const head = document.createElement('div'); head.className = 'upd-p-head';
    const phase = document.createElement('span'); phase.className = 'upd-p-phase';
    phase.textContent = u.phase || '更新中…';
    const elapsed = document.createElement('span'); elapsed.className = 'upd-p-elapsed';
    const tick = () => { elapsed.textContent = '已用 ' + fmtUpdElapsed(Date.now() - startedAt); };
    tick();
    head.appendChild(phase); head.appendChild(elapsed); box.appendChild(head);

    const count = Math.max(1, Number(u.phaseCount) || 5);
    const idx = Math.min(count - 1, Math.max(0, Number(u.phaseIndex) || 0));
    const steps = document.createElement('div'); steps.className = 'upd-p-steps';
    for (let i = 0; i < count; i++) {
      const seg = document.createElement('span');
      seg.className = 'upd-p-step ' + (i < idx ? 'done' : i === idx ? 'current' : '');
      steps.appendChild(seg);
    }
    box.appendChild(steps);

    if (u.phaseDetail) {
      const detail = document.createElement('div'); detail.className = 'upd-p-detail';
      detail.textContent = u.phaseDetail;
      box.appendChild(detail);
    }
    dshUpdTimer = setInterval(() => {
      if (box.classList.contains('hidden')) { stopDshUpdTimer(); return; }
      tick();
    }, 1000);
    return;
  }

  if (status === 'error' && u && u.error) {
    box.classList.remove('hidden');
    box.textContent = '';
    const head = document.createElement('div'); head.className = 'upd-p-head';
    const title = document.createElement('span'); title.className = 'upd-p-phase';
    title.textContent = (u.phaseDetail && u.phaseDetail === u.error) ? '更新未完成' : '检查/更新未完成';
    head.appendChild(title); box.appendChild(head);
    const err = document.createElement('div'); err.className = 'upd-p-error';
    err.textContent = u.error;
    box.appendChild(err);
    // 因 Node 版本被拦且环境页确有升级入口：给一个"一步到位"的动作（先升 Node 再自动更新 DSH）。
    // 入口不存在（nvm/Scoop/自定义 nodePath）时不画按钮 —— 错误文案已说明去用对应方式升级。
    if (u.nodeBlocked && u.nodeUpgradeAvailable) {
      const actions = document.createElement('div'); actions.className = 'upd-p-actions';
      const btn = document.createElement('button');
      btn.className = 'btn sm primary';
      btn.textContent = '升级 Node 并更新 DSH';
      btn.title = `先升级 Node.js ${nodeTargetMajor()} LTS（免管理员授权），成功后自动继续更新 DSH`;
      btn.addEventListener('click', () => { void startDshUpdateWithNode(); });
      actions.appendChild(btn);
      box.appendChild(actions);
    }
    return;
  }

  box.classList.add('hidden');
  box.textContent = '';
}
$('btnDshUpdateNow').addEventListener('click', () => {
  const u = window._dshUpdate;
  if (!u) { void cmd('dshCheckNow'); return; }
  // 失败重试：源码或无目标版本（检查失败）→ 重新检查；Node 被拦 → 串行升级 Node 再更新；其余 → 重试更新；
  // 可用态：源码 → 打开源码目录手动更新；其余 → 预检后必要时串行带上 Node。
  if (u.status === 'error' && u.nodeBlocked && u.nodeUpgradeAvailable) void startDshUpdateWithNode();
  else if (u.status === 'error') {
    if (u.kind === 'source' || !u.latest) void cmd('dshCheckNow');
    else void cmd('dshUpdateNow');
  } else if (u.kind === 'source') void cmd('openDshDir');
  else if (u.status === 'available') void startDshUpdateSmart();
  else void cmd('dshCheckNow');
});
// 主页面"DSH 版本"行：常驻"检查更新"按钮
// 点击当刻就反馈，不等主进程状态推送：撞上在途检查（启动/定时检查或上一次点击）时，
// 主进程会把这次点击并入并在结束后补查，状态推送可能几十秒后才到；这段空窗期界面必须已经显示"在检查"。
$('btnDshCheckHover').addEventListener('click', () => {
  const rowHint = $('dshUpdRowHint');
  const hoverCheck = $('btnDshCheckHover');
  flashVersionHint(rowHint, '正在检查更新…', '', 'dsh', { sticky: true });
  if (hoverCheck) { hoverCheck.disabled = true; hoverCheck.textContent = '检查中…'; }
  void cmd('dshCheckNow').then((r) => {
    // 主进程侧异常（命令被拒/更新器未初始化）必须给出可读结果，不能静默；
    // 这种失败不会带来任何状态推送，按钮得自己恢复成可点，否则会永远停在"检查中…"
    if (r && r.ok === false) {
      flashVersionHint(rowHint, '检查更新失败', r.error || '', 'dsh');
      if (hoverCheck) { hoverCheck.disabled = false; hoverCheck.textContent = '检查更新'; }
    }
  });
});

// ---------- 插件页：state.plugins 数据驱动，新增插件无需改渲染逻辑 ----------
/** 主进程 profile 写锁是否被占用：占用期间所有插件写操作按钮/开关都要禁用。 */
function pluginOpBusyNow() {
  return !!window._pluginOpBusy
}

function pluginMatches(p, filter, query) {
  // 口径与右上角「N 个已安装」严格一致：只认 installed。
  // 不能把 enabled 也算进来 —— 手机连接「已开启但 payload 没装」时会出现
  // 「计数 7、筛已安装出来 8 张」这种自相矛盾。
  if (filter === 'installed' && !p.installed) return false;
  if (filter === 'available' && p.installed) return false;
  // 预装与官方推荐按标签的 key 算（不是文案）——「已关闭自动安装」仍然算 DSHL 预装成员
  const tags = Array.isArray(p.tags) ? p.tags : [];
  // 「其它收录」= 已收录（非 profile: 卡片）里不属于「DSHL 预装」「官方推荐」的其余项；不含未收录的 Profile 其他插件。
  if (filter === 'other-curated') {
    if (isProfileInventoryCard(p)) return false;
    if (tags.some((t) => t && (t.key === 'preinstall' || t.key === 'official'))) return false;
  }
  if (filter === 'preinstall' && !tags.some((t) => t.key === 'preinstall')) return false;
  if (filter === 'official' && !tags.some((t) => t.key === 'official')) return false;
  if (!query) return true;
  return [p.name, p.subtitle, p.description, p.id, p.category].some((v) => String(v || '').toLowerCase().includes(query));
}

/**
 * 「需授权」那行提示的 tooltip：为什么会被拒 + 按钮接下来会做什么（长尾留 tooltip，单行不抢版面）。
 * 数据全部来自主进程的门禁预判（p.gate），壳不自己判兼容性。
 */
function pluginGateHint(p) {
  const g = (p && p.gate) || {};
  const peers = (g.peers || []).map((x) => '· ' + x.name + ' 声明 ' + x.range).join('\n');
  return 'DSH 的版本门禁：' + ((p && p.name) || '') + '@' + (g.targetVersion || (p && p.latestVersion) || '')
    + ' 声明的 dsh 范围里没有当前 dsh ' + (g.dshVersion || '') + '，直接安装/更新会被拒。\n'
    + '点按钮会先调用 dsh 自己的 allow-version，为「这一对精确版本」授权后再装；'
    + '授权只对这一对版本生效，dsh 升级或插件再发新版都要重新授权。'
    + (peers ? '\n不满足的声明：\n' + peers : '');
}

function pluginCardEl(p) {
  const card = document.createElement('article');
  // 清单外的卡片再挂一枚类：排序是「已安装优先」，所以**未安装的清单内卡片会排在这一组后面**
  // （实测顺序：… 6 张清单外卡片 → Codex 风格界面 / 会话导入）。只插一枚分组小标题的话，
  // 它们会被读成组里的人；把归属标在卡片自己身上，位置就改变不了语义（筛到「其他」那档同样成立）。
  card.className = 'plugin-card' + (p.busy ? ' busy' : '') + (isProfileInventoryCard(p) ? ' plugin-card-other' : '');
  card.dataset.pluginId = p.id;

  // 标题行：名称 + 版本（参考「设置 → 插件」的排版）。
  // 声明了 GitHub 仓库的插件：标题本身是按钮，点了在系统默认浏览器打开它的发布页；
  // 没有仓库的（手机连接）保持纯文本 —— 不留一块点了没反应的可点区域。
  const head = document.createElement('div'); head.className = 'plugin-card-head';
  const repo = String(p.repo || '');
  const name = document.createElement(repo ? 'button' : 'span');
  name.className = 'plugin-name';
  if (repo) {
    name.type = 'button';
    name.dataset.pluginOpen = p.id;
    name.title = '在浏览器打开 GitHub 发布页：' + repo.replace(/^https:\/\//u, '');
  }
  const ver = String(p.version || '').trim();
  const nameText = ver ? (p.name || p.id) + ' v' + ver : (p.name || p.id);
  name.textContent = nameText;
  head.appendChild(name);

  // 包名（等宽字体，长名自动换行不撑破卡片）
  const subtitle = document.createElement('div'); subtitle.className = 'plugin-subtitle';
  subtitle.textContent = p.subtitle || p.id;

  // 归属标签（可多枚）放在标题行右端：DSHL 预装 = 绿色，官方推荐 = 品牌蓝，
  // 中性的状态说明（已关闭自动安装 / 不自动安装 / 已关闭 / payload 不可用）走 muted 灰。
  const tags = Array.isArray(p.tags) ? p.tags : [];
  if (tags.length) {
    const wrap = document.createElement('span'); wrap.className = 'plugin-badges';
    for (const t of tags) {
      if (!t || !t.label) continue; // 没文案的标签不渲染空胶囊
      const tag = document.createElement('span');
      tag.className = (t.tone === 'official' ? 'plugin-badge-official' : 'plugin-badge-preinstall')
        + (t.tone === 'muted' ? ' muted' : '');
      tag.textContent = t.label;
      wrap.appendChild(tag);
    }
    if (wrap.childNodes.length) head.appendChild(wrap);
  }

  const desc = document.createElement('div'); desc.className = 'plugin-description'; desc.textContent = p.description || '';
  // 说明被两行截断（-webkit-line-clamp: 2）：完整文字挂到 title 上，鼠标悬停就能看全
  if (p.description) desc.title = p.description;

  // 底部：启用开关 + 版本说明 + 操作按钮
  const footer = document.createElement('div'); footer.className = 'plugin-card-footer';
  const active = !!(p.installed || p.enabled);

  // 真实启停：手机连接走装/卸，npm 插件走 user patch layer（不卸载、可直接热切换）。
  // 不能识别加载项的插件仍退化为只读状态胶囊，避免出现点了没反应的开关。
  // locked：别的插件正在改 profile —— 开关/按钮一起禁用，别让用户点了才吃 profile-lock。
  const locked = !p.busy && pluginOpBusyNow();
  const switchWrap = document.createElement('label'); switchWrap.className = 'plugin-switch';
  const switchInput = document.createElement('input');
  switchInput.type = 'checkbox';
  switchInput.checked = !!p.enabled;
  switchInput.disabled = !!p.busy || locked;
  if (p.toggleAction) switchInput.dataset.pluginAction = p.toggleAction;
  switchInput.dataset.pluginId = p.id;
  switchInput.title = p.busy ? '处理中…' : locked ? '另一个插件操作正在进行，请稍候' : (p.enabled ? '关闭' : '开启');
  switchInput.setAttribute('aria-label', switchInput.title);
  const switchTrack = document.createElement('span'); switchTrack.className = 'plugin-switch-track';
  const switchThumb = document.createElement('span'); switchThumb.className = 'plugin-switch-thumb';
  switchTrack.appendChild(switchThumb);
  switchWrap.appendChild(switchInput); switchWrap.appendChild(switchTrack);

  // 只读状态胶囊：无法识别加载项、未安装或操作中时展示状态
  const statePill = document.createElement('span');
  statePill.className = 'plugin-state-pill ' + ((p.status && p.status.tone) || 'muted');
  statePill.textContent = (p.status && p.status.label) || (active ? '已启用' : '未安装');
  // 「未生效」这类判定要能展开看原因原文（长尾留 tooltip，不抢版面）
  if (p.status && p.status.title) statePill.title = p.status.title;

  const actions = document.createElement('div'); actions.className = 'plugin-actions';
  const list = Array.isArray(p.actions) ? p.actions : [];
  // 版本提示：只有拿到 npm 侧最新版且本轮检查没失败时才显示「已是最新」，避免把查询失败伪装成最新
  const checkErr = String(p.versionCheckError || '').trim();
  const latestKnown = !checkErr && !!(p.latestVersion && p.version && p.latestVersion === p.version);
  // 版本门禁预判（主进程给）：目标版本会被 DSH 拒绝时，这里不能写「可更新到 vX」——
  // 那是在承诺一个点下去必然失败的动作；改成"需授权"，按钮也由主进程换成「授权并更新」。
  const gated = !!(p.gate && p.gate.state === 'gated');
  // 操作按钮文案已经写明「更新到 vX」时，不再在左侧重复一行「可更新到 vX」：
  // 1024 视口下那一行会被省略号截断，而且信息与按钮完全一样。
  const actionCarriesVersion = !!p.latestVersion && list.some((act) =>
    act && typeof act.label === 'string' && act.label.includes('v' + p.latestVersion));
  if (p.outdated && p.latestVersion) {
    if (gated) {
      const latest = document.createElement('span');
      latest.className = 'plugin-latest gate';
      latest.textContent = '需授权后更新到 v' + p.latestVersion;
      latest.title = pluginGateHint(p);
      actions.appendChild(latest);
    } else if (!actionCarriesVersion) {
      // 忙态等暂时没有操作按钮的场景仍保留版本提示；挂 title 防窄卡片截断后看不全
      const latest = document.createElement('span');
      latest.className = 'plugin-latest';
      latest.textContent = '可更新到 v' + p.latestVersion;
      latest.title = latest.textContent;
      actions.appendChild(latest);
    }
  } else if (gated && !p.installed && p.latestVersion) {
    // 还没装、但 npm 上最新那版会被门禁拒绝：安装同样得先授权，先说清楚
    const latest = document.createElement('span');
    latest.className = 'plugin-latest gate';
    latest.textContent = '需授权后安装 v' + p.latestVersion;
    latest.title = pluginGateHint(p);
    actions.appendChild(latest);
  } else if (checkErr && p.installed) {
    const latest = document.createElement('span');
    latest.className = 'plugin-latest error';
    latest.textContent = '版本检查失败';
    latest.title = '版本查询失败（可点右上角「刷新」重试）：' + checkErr;
    actions.appendChild(latest);
  } else if (latestKnown) {
    const latest = document.createElement('span'); latest.className = 'plugin-latest'; latest.textContent = '已是最新';
    actions.appendChild(latest);
  }
  if (!list.length && p.busy) {
    // 忙态文案由主进程给（安装中…/卸载中…/重新安装中…/更新中…）：带开关的卡片没有状态胶囊，
    // 这行就是"正在做什么"的唯一落点，泛泛的"正在处理…"说不清在做什么。
    const wait = document.createElement('span'); wait.className = 'plugin-action-hint';
    wait.textContent = (p.status && p.status.label) || '正在处理…';
    actions.appendChild(wait);
  }
  for (const act of list) {
    const btn = document.createElement('button');
    btn.className = 'btn ' + (act.tone === 'primary' ? 'primary ' : act.tone === 'danger' ? 'danger ' : '') + 'plugin-action-btn';
    btn.dataset.pluginId = p.id;
    btn.dataset.pluginAction = act.action;
    if (act.confirmTitle) btn.dataset.confirmTitle = act.confirmTitle;
    if (act.confirmBody) btn.dataset.confirmBody = act.confirmBody;
    btn.textContent = act.label || act.action;
    if (p.busy || locked) btn.disabled = true;
    if (locked) btn.title = '另一个插件操作正在进行，请稍候';
    actions.appendChild(btn);
  }
  footer.appendChild(p.toggleAction ? switchWrap : statePill); footer.appendChild(actions);

  const feedback = document.createElement('div'); feedback.className = 'plugin-feedback';
  // 启动时没起来（bundle 被跳过 / 行没激活）与"操作失败"是两回事：前者服务照常运行、
  // 重启也不会改变，所以单独一行说出来，并用 ⚠ 与 ✕ 区分开。
  const feedbackText = p.error ? '✕ ' + p.error
    : (p.activation ? '⚠ ' + p.activation : (p.lastChange ? '✓ ' + p.lastChange : ''));
  feedback.textContent = feedbackText;
  feedback.classList.toggle('hidden', !feedbackText);

  card.appendChild(head); card.appendChild(subtitle); card.appendChild(desc);
  card.appendChild(footer); card.appendChild(feedback);
  return card;
}

/**
 * 这一张是不是「Profile 中的其他插件」（主进程 plugin-inventory.js 补的那种卡片）。
 * 判据只用 id 前缀 —— 那是主进程统一发的（INVENTORY_ID_PREFIX = 'profile:'），
 * 渲染层不自己按"有没有标签"猜：预装插件的自动安装被关掉后标签会变成中性状态说明，
 * 按标签猜会把它们错划进这一组。读不到 id 的卡片一律当预装侧（少插一个标题，不会有别的后果）。
 */
function isProfileInventoryCard(p) {
  return !!p && typeof p.id === 'string' && p.id.startsWith('profile:');
}

/**
 * 「Profile 中的其他插件」分组小标题：把这些卡片和 DSHL 代管的预装卡片在视觉上隔开。
 * 数字是**当前筛选下可见**的条数，与它下面真正渲染出来的卡片同口径（筛选/搜索后不会对不上）。
 */
function pluginGroupHeadEl(count) {
  const head = document.createElement('div');
  head.className = 'plugin-group-head';
  const title = document.createElement('span');
  title.className = 'plugin-group-title';
  title.textContent = 'Profile 中的其他插件（' + count + '）';
  const note = document.createElement('span');
  note.className = 'plugin-group-note';
  note.textContent = '不在 DSHL 清单中：手动装的，或由 DSH 内的插件市场装的。服务被它们搞挂时，可以在这里停用或卸载。';
  head.appendChild(title); head.appendChild(note);
  return head;
}

function renderPlugins(plugins, force) {
  const list = Array.isArray(plugins) ? plugins : [];
  const cards = $('pluginCards');
  if (!cards) return;
  window._plugins = list;
  const sig = JSON.stringify(list);
  if (!force && sig === window._lastPluginsJson) return;
  window._lastPluginsJson = sig;

  const query = ($('pluginSearch') && $('pluginSearch').value ? $('pluginSearch').value : '').trim().toLowerCase();
  const filter = window._pluginFilter || 'all';
  const visible = list.filter((p) => pluginMatches(p, filter, query));
  const installedCount = list.filter((p) => p.installed).length;
  const summary = $('pluginSummary');
  const installAll = window._pluginInstallAll;
  const summaryError = installAll && installAll.error ? ' · 上次一键安装有失败项' : '';
  // 环境提示（如「profile 里有不足 24h 的新版本，本次靠一次性放行装好」）只占概览行后缀，
  // 全文退到 tooltip：常规信息不抢版面，但需要解释时能查。
  const envNote = window._pluginEnvNote || '';
  if (summary) {
    summary.textContent = list.length + ' 个插件 · ' + installedCount + ' 个已安装' + summaryError
      + (envNote ? ' · ' + envNote.split('；')[0] : '');
    summary.title = envNote;
  }
  cards.textContent = '';
  // 「Profile 中的其他插件」分组：先渲染清单内卡片，再插入小标题 + 只渲染清单外卡片。
  // 旧写法是「在第一张清单外卡片前插一次标题」——排序把未安装的清单内卡片排在它后面时，
  // 标题下面会混进不属于这一组的卡（QA 实测「Profile 中的其他插件（2）」下面有 3 张，
  // 其中「会话导入」是清单内卡片）。分组语义不能靠卡片位置，索性把这一组整体放到最后。
  const managed = visible.filter((p) => !isProfileInventoryCard(p))
  const inventory = visible.filter(isProfileInventoryCard)
  for (const p of managed) cards.appendChild(pluginCardEl(p))
  if (inventory.length) {
    cards.appendChild(pluginGroupHeadEl(inventory.length))
    for (const p of inventory) cards.appendChild(pluginCardEl(p))
  }
  const empty = $('pluginEmpty');
  if (empty) empty.classList.toggle('hidden', visible.length > 0);
  renderInstallAll(installAll, list);
}

/**
 * 插件变更提示条：装了/卸了插件但还没重启时，内容区顶部常驻一条提醒 + 「立即重启」。
 * 状态由主进程持久化在配置里，所以关掉控制台再打开、甚至重启启动器都还在。
 */
function renderPendingRestart(info) {
  const bar = $('pendingRestartBar');
  if (!bar) return;
  const count = (info && info.count) || 0;
  const names = (info && Array.isArray(info.names)) ? info.names : [];
  bar.classList.toggle('hidden', !count);
  const content = $('consoleContent');
  if (content) content.classList.toggle('with-pending-bar', !!count);
  const text = $('pendingRestartText');
  const btn = $('btnApplyRestart');
  if (btn) {
    // 重启本身就是一次 profile 操作：进行中（含状态推送到达时）绝不能再让它可点，
    // 旧实现每次状态推送都把它重置为 enabled，用户会看到按钮在"重启中…"和可点之间闪。
    const applying = !!window._applyRestartBusy;
    const locked = pluginOpBusyNow();
    btn.disabled = applying || locked;
    btn.textContent = applying ? '重启中…' : '立即重启';
    btn.title = locked && !applying ? '另一个插件操作正在进行，请稍候' : '立即重启 DSH 服务并刷新页面';
  }
  if (!count) {
    if (window._applyRestartBusy) window._applyRestartBusy = false; // 挂起项已清空：重启结束（或无需重启）
    if (text) text.title = '';
    return;
  }
  if (text) {
    const what = names.length ? names.join('、') : (count + ' 个插件');
    text.textContent = '插件变更待生效：' + what;
    text.title = text.textContent; // 插件多时可能被省略号截断，悬停看全
  }
}

/**
 * 全局预装/批量插件安装提示条：用户在通用/环境/插件/日志任意页面都能看到正在装什么、
 * 为什么此刻 DSH 暂缓启动，并可一键回到向导进度屏或直接跳过插件启动 DSH。
 */
function renderPluginSetupBar(state) {
  const bar = $('pluginSetupBar');
  if (!bar) return;
  const setup = (state && state.pluginSetup) || window._pluginSetup || {};
  const live = (state && state.pluginSetupLive) || window._pluginSetupLive || {};
  const batch = (state && state.pluginInstallAll) || window._pluginInstallAll || {};
  const setupActive = !!(setup.running || live.preparing);
  const batchActive = !!batch.running;
  const onWizard = window._consolePage === 'wizard';
  const show = (setupActive && !onWizard) || (batchActive && window._consolePage !== 'plugins');
  bar.classList.toggle('hidden', !show);
  if (!show) return;
  const textEl = $('pluginSetupBarText');
  const viewBtn = $('btnPluginSetupView');
  const cancelBtn = $('btnPluginSetupCancel');
  if (setupActive) {
    const done = Math.max(0, Number(setup.done) || 0);
    const total = Math.max(0, Number(setup.total) || 0);
    const step = live.cancelling
      ? '正在跳过剩余预装插件并启动 DSH…'
      : setup.current
        ? `正在安装预装插件：${setup.current}${total > 0 ? `（${done}/${total}）` : ''} — 完成后自动启动 DSH`
        : '正在准备安装预装插件，完成后会自动启动 DSH…';
    if (textEl) { textEl.textContent = step; textEl.title = live.detail ? step + '\n' + live.detail : step; }
    if (viewBtn) { viewBtn.classList.remove('hidden'); viewBtn.textContent = '查看进度'; }
    if (cancelBtn) {
      cancelBtn.classList.remove('hidden');
      cancelBtn.disabled = !!live.cancelling;
      cancelBtn.textContent = live.cancelling ? '取消中…' : '跳过并直接启动';
    }
  } else {
    const kindLabel = batch.kind === 'update' ? '更新' : '安装';
    const step = `正在批量${kindLabel}插件${batch.target ? `（${batch.done || 0}/${batch.target}）` : ''}${batch.current ? ' · ' + batch.current : ''}…`;
    if (textEl) { textEl.textContent = step; textEl.title = step; }
    if (viewBtn) { viewBtn.classList.remove('hidden'); viewBtn.textContent = '查看插件管理'; }
    if (cancelBtn) cancelBtn.classList.add('hidden');
  }
}

$('btnPluginSetupView').addEventListener('click', () => {
  const setupActive = !!((window._pluginSetup && window._pluginSetup.running) || pluginSetupPreparing());
  if (setupActive) {
    window._wizardActive = true;
    showPage('wizard');
  } else {
    showPage('plugins');
  }
});
$('btnPluginSetupCancel').addEventListener('click', () => void cancelPluginSetupWithConfirm());

// 生效按钮：停服务 → 起服务 → 刷新窗口。
$('btnApplyRestart').addEventListener('click', async () => {
  if (window._applyRestartBusy || pluginOpBusyNow()) return;
  window._applyRestartBusy = true;
  const btn = $('btnApplyRestart');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '重启中…';
  const r = await cmd('pluginsApplyRestart');
  window._applyRestartBusy = false;
  if (!r || !r.ok) {
    btn.disabled = false;
    btn.textContent = old;
    showConsoleToast('✕ 重启失败：' + ((r && r.error) || '无响应，请查看日志'));
  }
});

/**
 * 插件页「一键更新」的进度与可用态（复用主进程 pluginInstallAll 状态）：
 * 只有 kind=update 显示进度；其它批量操作进行中时按钮禁用但不假装在干活。
 * 空闲时两个按钮都不按「当前没目标」置灰：点一下会得到可读的解释（disabled 的 title 不可靠，
 * 而且旧实现把「没有可更新的插件」那段提示永久关在 disabled 后面，用户只看到一个死按钮）。
 */
function renderInstallAll(info, list) {
  window._pluginInstallAll = info || null;
  const running = !!(info && info.running);
  const kind = (info && info.kind) || '';
  const total = (info && info.target) || 0;
  const done = (info && info.done) || 0;
  const current = info && info.current ? ' · ' + info.current : '';
  const locked = pluginOpBusyNow();
  const plugins = Array.isArray(list) ? list : [];

  // 批量完成回执：主进程把这批的最后结果写进 result（成功 / 失败 / 一个都没得装都算），
  // 页面在 running 结束后播一次 toast。旧实现只把按钮文案恢复，用户不知道跑完了没有、结果如何。
  const result = info && info.result;
  if (result && result.at && result.at !== window._batchResultShownAt) {
    const age = Date.now() - Number(result.at || 0);
    const shouldToast = window._batchSawRunning || age < 15000; // 重开控制台时不重播旧回执
    window._batchResultShownAt = result.at;
    if (shouldToast && result.message) showConsoleToast((result.ok ? '' : '✕ ') + result.message);
  }
  if (running) window._batchSawRunning = true;
  else if (result) window._batchSawRunning = false;

  const updateBtn = $('btnPluginsUpdate');
  if (updateBtn) {
    const outdated = plugins.filter((p) => p && p.outdated);
    // 被版本门禁挡住的那些不归「一键更新」管（授权必须由用户在卡片上单独拍板一次）。
    const updatable = outdated.filter((p) => !(p.gate && p.gate.state === 'gated'));
    const gated = outdated.filter((p) => p.gate && p.gate.state === 'gated');
    updateBtn.textContent = '一键更新';
    if (running && kind === 'update') {
      updateBtn.textContent = '更新中 (' + done + '/' + total + ')' + current + '…';
      updateBtn.disabled = true;
      updateBtn.title = '正在更新可更新的插件；全部完成后会自动重启一次 DSH';
    } else if (running) {
      updateBtn.disabled = true;
      updateBtn.title = '另一个插件批量操作正在进行中';
    } else if (locked) {
      updateBtn.disabled = true;
      updateBtn.title = '另一个插件操作正在进行，请稍候';
    } else {
      updateBtn.disabled = false;
      updateBtn.title = updatable.length
        ? '更新 ' + updatable.length + ' 个可更新的插件（' + updatable.map((p) => p.name).join('、') + '）；全部完成后自动重启一次 DSH 生效'
          + (gated.length ? '。另有 ' + gated.length + ' 个需先授权（' + gated.map((p) => p.name).join('、') + '），请在卡片上单独点「授权并更新」' : '')
        : (gated.length
          ? gated.length + ' 个可更新的插件都需先授权（' + gated.map((p) => p.name).join('、') + '）：在卡片上点「授权并更新到 vX」'
          : '当前没有可更新的插件');
    }
  }
}

/**
 * 环境级故障提示条：一批插件同一原因失败时，主进程只归类出一条解释（pluginEnvIssue）——
 * 卡片上仍各自保留自己的错误原文，这里回答「为什么一起失败 / 何时自己好 / 要不要重试」。
 * 只显示能归类的故障；「知道了」按这条故障的生成时刻记，同一批不再打扰。
 */
function renderPluginEnvIssue(info, note) {
  const nextNote = note || '';
  const nextIssue = info && info.kind ? info : null;
  const noteChanged = window._pluginEnvNote !== nextNote;
  window._pluginEnvNote = nextNote;
  window._pluginEnvIssue = nextIssue;
  // 仅当概览行备注文本变化时才触发插件列表重绘，避免每次广播强制重建全部卡片导致焦点/点击丢失
  if (noteChanged) renderPlugins(window._plugins || [], true);
  const bar = $('pluginEnvBar');
  if (!bar) return;
  const issue = window._pluginEnvIssue;
  const dismissed = !!issue && window._pluginEnvDismissedAt === issue.at;
  bar.classList.toggle('hidden', !issue || dismissed);
  if (!issue || dismissed) return;
  const busy = pluginOpBusyNow();
  const title = $('pluginEnvTitle');
  if (title) title.textContent = issue.title || '插件安装被环境拦下了';
  const detail = $('pluginEnvDetail');
  if (detail) {
    const names = Array.isArray(issue.names) ? issue.names : [];
    const parts = [issue.reason || ''];
    if (names.length) parts.push('本次受影响：' + names.join('、') + '。');
    if (issue.recoversAt) {
      const when = fmtLocalTime(issue.recoversAt);
      if (when) parts.push('预计 ' + when + ' 之后自动恢复。');
    }
    detail.textContent = parts.filter(Boolean).join(' ');
    const entries = Array.isArray(issue.entries) ? issue.entries : [];
    detail.title = entries.length
      ? '被 pnpm 拒绝的条目：\n' + entries.map((e) => '· ' + e.name + '（' + fmtLocalTime(e.publishedAt) + ' 发布）').join('\n')
      : '';
  }
  const retry = $('btnPluginEnvRetry');
  if (retry) {
    const n = Number(issue.retryCount) || 0;
    // 构建脚本审批不能用普通「重试」：没批准之前 pnpm 会再拒一次，按钮只会让用户白等。
    retry.classList.toggle('hidden', n === 0 || issue.kind === 'build-approval');
    retry.disabled = busy;
    retry.textContent = n > 1 ? '重试这 ' + n + ' 个插件' : '重试失败的插件';
  }
  // 版本门禁失败：普通"重试"不会变好（DSH 还会照样拒），所以给的是「授权并重试」——
  // 按钮只在真有可授权的 包@版本 时出现，tooltip 里写明会授权哪几对。
  const grant = $('btnPluginEnvGrant');
  if (grant) {
    const items = Array.isArray(issue.grants) ? issue.grants : [];
    const builds = Array.isArray(issue.builds) ? issue.builds : [];
    // 同一个按钮承担两种恢复动作：判据必须与「隐藏普通重试」用的是同一个状态（kind），
    // 否则提示条可能在只剩 builds 字段时给出一个错误语义的按钮。
    const isBuildApproval = issue.kind === 'build-approval' && builds.length > 0;
    grant.classList.toggle('hidden', items.length === 0 && !isBuildApproval);
    grant.disabled = busy;
    if (isBuildApproval) {
      grant.textContent = builds.length > 1 ? '允许这 ' + builds.length + ' 个构建脚本并重试' : '允许构建并重试';
      grant.title = '会先停服务，允许 pnpm 执行这些依赖的安装脚本，然后补装失败的插件并重启服务：\n'
        + builds.map((spec) => '· ' + spec).join('\n')
        + '\n\n构建脚本以你的用户权限运行，只允许你信任的依赖。';
    } else {
      grant.textContent = items.length > 1 ? '授权这 ' + items.length + ' 个并重试' : '授权并重试';
      grant.title = items.length
        ? '会为这些「插件版本 + dsh 版本」逐个授予精确版本豁免（等价于 dsh plugin allow-version），然后重新安装：\n'
          + items.map((g) => '· ' + (g.label || g.packageName) + '：' + g.packageName + '@' + g.version + ' on dsh ' + g.dshVersion).join('\n')
        : '';
    }
  }
}

/**
 * 默认代装因版本门禁没装上的那批：弹一次窗，把"哪几个、为什么、去哪装"讲清楚。
 *
 * 为什么要弹窗而不是只留提示条：提示条在「插件管理」页里，而首次安装的用户很可能压根不会打开那一页 ——
 * 装完向导就以为万事俱备，最后缺插件这件事谁也没告诉他。默认代装又**不会替他授权**
 * （不兼容风险只能本人拍板），所以这里只做提醒 + 指路，动作仍由用户在卡片上点「授权并安装」。
 * 只弹一次：点过任何一个按钮都会 ack（主进程把这条记在配置里），重开控制台也不会再弹。
 */
async function renderPluginGateNotice(notice) {
  const info = (notice && Array.isArray(notice.items) && notice.items.length) ? notice : null;
  if (!info) { window._gateNoticeAt = 0; return; }
  if (window._gateNoticeAt === info.at || window._gateNoticeBusy) return; // 同一条只弹一次
  window._gateNoticeAt = info.at;
  window._gateNoticeBusy = true;
  try {
    const list = info.items.map((x) => '· ' + x.name + '（' + x.npm + (x.version ? '@' + x.version : '') + '）');
    const dsh = (info.items[0] && info.items[0].dshVersion) || '';
    const ok = await confirmDialog({
      title: info.items.length + ' 个预装插件需要你手动安装',
      body: '默认代装不会替你接受插件的兼容风险，所以下面这几个没有自动安装：\n' + list.join('\n')
        + '\n\n原因：它们声明的 dsh 版本范围里没有当前 dsh' + (dsh ? ' ' + dsh : '') + '，直接安装会被 DSH 拒绝。'
        + '\n\n要装的话，去「插件管理」页点对应卡片的「授权并安装」—— 那一步会把风险和生效范围讲清楚，由你自己确认。',
      confirmText: '去插件管理页安装',
      cancelText: '稍后再说',
    });
    await cmd('pluginsAckGateNotice'); // 看过了就不再弹（去装 / 稍后都算看过）
    if (ok) {
      showPage('plugins');
      // 顺手把第一张「需授权」的卡片滚进视野：用户点完就知道该点哪儿
      const chip = document.querySelector('.plugin-card .plugin-latest.gate');
      const card = chip && chip.closest('.plugin-card');
      if (card && card.scrollIntoView) card.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  } finally {
    window._gateNoticeBusy = false;
  }
}

// 授权并重试：逐个把「这一对精确版本」交给 dsh 的 allow-version 授权，然后重装 ——
// 风险接受必须显式确认一次（按钮不是"再试一下"，而是"接受不兼容风险并继续"），文案里写清作用范围。
$('btnPluginEnvGrant').addEventListener('click', async () => {
  const btn = $('btnPluginEnvGrant');
  const issue = window._pluginEnvIssue || {};
  const builds = Array.isArray(issue.builds) ? issue.builds : [];
  const items = Array.isArray(issue.grants) ? issue.grants : [];
  const isBuildApproval = issue.kind === 'build-approval' && builds.length > 0;
  if (!items.length && !isBuildApproval) return;
  const ok = await confirmDialog(isBuildApproval ? {
    title: '允许这些依赖的构建脚本并重试？',
    body: 'pnpm 拦截了下面这些依赖的安装脚本：\n'
      + builds.map((spec) => '· ' + spec).join('\n')
      + '\n\n构建脚本会以你的用户权限运行。允许期间会先停掉 DSH 服务，补装完再启动。'
      + '只有当这些依赖来自你信任的插件时才允许继续。',
    confirmText: '允许并重试',
  } : {
    title: '授权并重试这些插件？',
    body: '会为下面这些「插件版本 + dsh 版本」逐个授予精确版本豁免（等价于 dsh 的 allow-version），然后重新安装：\n'
      + items.map((g) => '· ' + (g.label || g.packageName) + '：' + g.packageName + '@' + g.version + ' on dsh ' + g.dshVersion).join('\n')
      + '\n\n授权等于接受作者标注的不兼容风险（可能崩溃或损坏数据）。授权只对这一对精确版本生效：'
      + 'dsh 升级、或插件再发新版，都需要重新授权。',
    confirmText: '授权并重试',
  });
  if (!ok) return;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = isBuildApproval ? '允许中…' : '授权中…';
  const r = await cmd(isBuildApproval ? 'pluginsApproveBuilds' : 'pluginsGrantEnvFailed');
  const fresh = await cmd('pluginsGetState');
  if (fresh) renderPlugins(fresh, true);
  btn.disabled = false;
  btn.textContent = old;
  showConsoleToast(r && r.ok
    ? (isBuildApproval ? '已允许构建脚本并补装完成，服务已重启生效' : '已授权并重新安装，点顶部「立即重启」后启用')
    : ((isBuildApproval ? '允许或重试仍有失败：' : '授权或重试仍有失败：') + ((r && r.error) || '未知原因')));
});

// 重试失败项：只跑这批失败的插件，装完仍由顶部「立即重启」统一生效
$('btnPluginEnvRetry').addEventListener('click', async () => {
  const btn = $('btnPluginEnvRetry');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '重试中…';
  const r = await cmd('pluginsRetryEnvFailed');
  const fresh = await cmd('pluginsGetState');
  if (fresh) renderPlugins(fresh, true);
  btn.disabled = false;
  btn.textContent = old;
  showConsoleToast(r && r.ok ? '重试已完成，点顶部「立即重启」后启用' : ('重试仍有失败：' + ((r && r.error) || '未知原因')));
});

$('btnPluginEnvDismiss').addEventListener('click', () => {
  const issue = window._pluginEnvIssue;
  if (issue) window._pluginEnvDismissedAt = issue.at;
  const bar = $('pluginEnvBar');
  if (bar) bar.classList.add('hidden');
});

function setPluginFilter(filter) {
  window._pluginFilter = filter;
  document.querySelectorAll('#pluginFilters [data-plugin-filter]').forEach((el) => {
    el.classList.toggle('checked', el.dataset.pluginFilter === filter);
  });
  renderPlugins(window._plugins || [], true);
}

// 卡片内所有交互走这里：操作按钮 + 开关式插件的启停
// 动作 → 结果措辞（按钮文案的动词化）。按钮走的是"停服务 → 改 profile → 重启服务"整段，
// 耗时与说明页同口径（loading.js 的 plugin 档：约 10~60 秒），所以进度与结果都必须显式说出来。
const PLUGIN_ACTION_VERB = {
  install: '安装', uninstall: '卸载', reinstall: '重新安装', update: '更新',
  'grant-install': '授权并安装', 'grant-update': '授权并更新',
  enable: '启用', disable: '关闭', switch: '切换',
};
function pluginDisplayName(id) {
  const p = (window._plugins || []).find((x) => x.id === id);
  return (p && (p.name || p.id)) || id;
}
/** 卡片级进度/结果文案：按钮自己的"处理中…"只在那一个节点上，重渲染就没了，这里落在卡片上。 */
function setPluginCardFeedback(btn, text) {
  const card = btn && btn.closest('.plugin-card');
  const feedback = card && card.querySelector('.plugin-feedback');
  if (!feedback) return;
  feedback.textContent = text;
  feedback.classList.remove('hidden');
}

$('pluginCards').addEventListener('click', async (e) => {
  // 标题即入口：声明了仓库的插件，点标题在系统默认浏览器打开它的 GitHub 发布页
  const open = e.target.closest('button[data-plugin-open]');
  if (open) {
    const r = await cmd('openPluginRepo', { id: open.dataset.pluginOpen });
    if (r && !r.ok) showConsoleToast('✕ ' + (r.error || '打开 GitHub 发布页失败'));
    return;
  }
  const btn = e.target.closest('button[data-plugin-action]');
  if (!btn) return;
  if (pluginOpBusyNow()) {
    showConsoleToast('另一个插件操作正在进行，请稍候');
    return;
  }
  const id = btn.dataset.pluginId;
  const action = btn.dataset.pluginAction;
  if (btn.dataset.confirmTitle) {
    const ok = await confirmDialog({
      title: btn.dataset.confirmTitle,
      body: btn.dataset.confirmBody || '',
      confirmText: btn.textContent,
      danger: btn.classList.contains('danger'),
    });
    if (!ok) return;
  }
  // 更新/安装类动作默认「延迟生效」：只改 profile、不自动重启，和「一键更新 / 一键安装」一致 ——
  // 这样用户可以连续更新多个插件，最后点一次顶部「立即重启」。卸载保持立即重启（应急恢复用）。
  const defer = action === 'install' || action === 'update' || action === 'reinstall'
    || action === 'grant-install' || action === 'grant-update';
  const old = btn.textContent;
  const name = pluginDisplayName(id);
  const verb = PLUGIN_ACTION_VERB[action] || '处理';
  btn.disabled = true;
  btn.textContent = '处理中…';
  const changeHint = (action === 'enable' || action === 'disable')
    ? '修改启用状态后，需要手动重启服务生效'
    : defer
      ? '会直接更新 profile，不打断正在运行的服务；改完点顶部「立即重启」一次性生效'
      : '会停止并重启 DSH 服务，进行中的会话会中断，约 10~60 秒';
  setPluginCardFeedback(btn, `正在${verb}「${name}」…（${changeHint}）`);
  const r = await cmd('pluginAction', { id, action, defer });
  if (!r || !r.ok) {
    const msg = (r && r.error) || '操作失败，请查看日志';
    setPluginCardFeedback(btn, '✕ ' + msg);
    showConsoleToast(`✕ ${verb}「${name}」失败：${msg}`);
    btn.disabled = false;
    btn.textContent = old;
  } else {
    // 成功必须自己说一声：卡片重渲染只是"状态变了"，不解释"刚刚发生了什么"
    const needsRestart = defer || r.restartPending;
    showConsoleToast(needsRestart
      ? `已${verb}「${name}」；点顶部「立即重启」后生效`
      : `已${verb}「${name}」，服务已重启生效`);
  }
  // 刷新放最后：重渲染会把上面写过的卡片节点换掉，失败提示靠 toast + 主进程下发的 error 落地
  const fresh = await cmd('pluginsGetState');
  if (fresh) renderPlugins(fresh, true);
});

// 开关式插件（走 user patch layer 的真实启停）：勾选即启用、取消即停用（不卸载包）
$('pluginCards').addEventListener('change', async (e) => {
  const input = e.target.closest('input[data-plugin-action]');
  if (!input) return;
  const id = input.dataset.pluginId;
  const turnOn = input.checked;
  const action = turnOn ? 'enable' : 'disable';
  if (pluginOpBusyNow()) {
    input.checked = !turnOn;
    showConsoleToast('另一个插件操作正在进行，请稍候');
    return;
  }
  input.disabled = true;
  // 统一传 defer:true：无论受管插件还是 Profile 中的其他插件，拨动开关都不无确认直接停服中断会话
  const r = await cmd('pluginAction', { id, action, defer: true });
  if (r && r.ok) {
    const verb = turnOn ? '已开启' : '已关闭';
    showConsoleToast(r.restartPending ? `插件${verb}；点顶部「立即重启」后生效` : `插件${verb}`);
  }
  const fresh = await cmd('pluginsGetState');
  if (fresh) renderPlugins(fresh, true);
  if (!r || !r.ok) {
    const msg = (r && r.error) || '操作失败，请查看日志';
    // 重绘后原 input 已游离，重新查询新渲染的同 id 卡片来展示错误反馈并复原开关态
    const liveInput = $('pluginCards').querySelector(`input[data-plugin-action][data-plugin-id="${CSS.escape ? CSS.escape(id) : id}"]`) || input;
    liveInput.checked = !turnOn;
    liveInput.disabled = false;
    const card = liveInput.closest('.plugin-card');
    const feedback = card && card.querySelector('.plugin-feedback');
    if (feedback) {
      feedback.textContent = '✕ ' + msg;
      feedback.classList.remove('hidden');
    }
    showConsoleToast('✕ ' + (turnOn ? '开启' : '关闭') + '「' + pluginDisplayName(id) + '」失败：' + msg);
  }
});

$('btnPluginsRefresh').addEventListener('click', async () => {
  const btn = $('btnPluginsRefresh');
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '检查中…';
  try {
    // 手动「刷新」必须真的重查 npm 最新版（不能命中还没过期的 10 分钟 TTL 缓存）。
    const fresh = await cmd('pluginCheckUpdates', { force: true });
    if (fresh) renderPlugins(fresh, true);
    // 旧实现刷新完只把按钮文案换回去：npm 限流（HTTP 429）时「可更新」消失、一键更新变灰，
    // 用户完全不知道"是查失败了"还是"真没更新"。这里必须给一句可读结果。
    if (!fresh) {
      showConsoleToast('✕ 检查更新失败：请查看日志');
      return;
    }
    const outdated = (fresh || []).filter((p) => p && p.outdated).length;
    const cardErrCount = (fresh || []).filter((p) => p && p.versionCheckError).length;
    const stateErrors = Array.isArray(window._pluginVersionQueryErrors) ? window._pluginVersionQueryErrors : [];
    const errCount = cardErrCount || stateErrors.length;
    showConsoleToast(errCount
      ? '已刷新；' + errCount + ' 个插件的版本查询失败（可能被 npm 限流），暂时无法判断更新'
      : outdated ? '已刷新：' + outdated + ' 个插件可更新' : '已刷新：所有插件都是最新版');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
});

// 一键更新：把所有「可更新」的插件更新一遍 —— 中途不重启，全部更新完自动重启一次 DSH 生效
$('btnPluginsUpdate').addEventListener('click', async () => {
  const btn = $('btnPluginsUpdate');
  if (pluginOpBusyNow()) {
    showConsoleToast('另一个插件操作正在进行，请稍候');
    return;
  }
  const outdated = (window._plugins || []).filter((p) => p && p.outdated);
  // 需先授权的那些不进这批：批量里静默替用户接受不兼容风险是错的，它们由卡片上的按钮单独拍板
  const gated = outdated.filter((p) => p.gate && p.gate.state === 'gated');
  const targets = outdated.filter((p) => !(p.gate && p.gate.state === 'gated'));
  if (!targets.length) {
    showConsoleToast(gated.length
      ? '这些插件需先授权：请在卡片上点「授权并更新到 vX」'
      : '没有可更新的插件');
    return;
  }
  const ok = await confirmDialog({
    title: '更新所有可更新的插件？',
    body: '会依次更新本页 ' + targets.length + ' 个可更新的插件（' + targets.map((p) => p.name).join('、') + '）。'
      + '开始前会先停止 DSH 服务，进行中的会话会中断；中途不重启，全部更新完自动重启一次 DSH 生效。'
      + (gated.length
        ? '\n\n另有 ' + gated.length + ' 个需先授权（' + gated.map((p) => p.name).join('、') + '），不在这批里：'
          + '请在卡片上单独点「授权并更新到 vX」（授权是风险接受，只对这一对精确版本生效）。'
        : ''),
    confirmText: '开始更新',
  });
  if (!ok) return;
  btn.disabled = true;
  btn.textContent = '启动中…';
  const r = await cmd('pluginsUpdateAll');
  if (!r || !r.ok) {
    showConsoleToast('✕ 一键更新启动失败：' + ((r && r.error) || '无响应，请查看日志'));
    btn.textContent = '一键更新';
    btn.disabled = false;
  }
});


$('pluginSearch').addEventListener('input', () => renderPlugins(window._plugins || [], true));
document.querySelectorAll('#pluginFilters [data-plugin-filter]').forEach((el) => {
  el.addEventListener('click', () => setPluginFilter(el.dataset.pluginFilter));
});
// 状态卡上的单项安装按钮（事件委托：卡片由 render 重建）
$('envCards').addEventListener('click', async (e) => {
  // 迁移到官方安装：重装 Node（官方 MSI）+ DSH 落到 %APPDATA%\npm + 旧残留由后端清理。
  // DSH 会在后端按"旧目录里有 DSH"自动补进安装项（nodeReplacePlan），这里只声明"要重装 Node"。
  const act = e.target.closest('button[data-env-act]');
  if (act) {
    if (act.getAttribute('data-env-act') === 'migrate-msi') {
      void cmd('envInstall', { items: ['node'], forceNodeInstall: true, nodeInstallMode: 'msi' });
      return;
    }
    if (act.getAttribute('data-env-act') === 'upgrade-node') {
      // Node.js 升级：入口逻辑集中在 startNodeUpgrade（与首页状态卡同一份：确认 → 启动任务 → 跳到进度页）
      await startNodeUpgrade();
      return;
    }
    return;
  }
  const btn = e.target.closest('button[data-env-item]');
  if (!btn) return;
  const item = btn.getAttribute('data-env-item');
  const itemMap = { dsh: ['dsh'], node: ['node'], pnpm: ['pnpm'], plugin: ['plugin'] };
  const items = itemMap[item];
  if (!items) return;
  void cmd('envInstall', { items });
});

// ---------- 反馈问题对话框 ----------
// 联系方式是必填项（作者要能回访）：渲染层与主进程 feedbackSend 用同一判据各拦一次。
const FEEDBACK_CONTACT_REQUIRED = '请填写联系方式（邮箱 / 飞书号 / QQ 等），方便作者回访';
function feedbackContact() {
  const el = $('feedbackContact');
  return el ? el.value.trim() : '';
}
function showFeedbackStatus(text, kind) {
  const el = $('feedbackStatus');
  el.textContent = text;
  el.className = 'modal-status' + (kind ? ' ' + kind : '');
}
// 填上联系方式后立刻撤掉"必填"提示：字段已有值、提示还挂着会被读成矛盾
$('feedbackContact').addEventListener('input', () => {
  if ($('feedbackStatus').textContent === FEEDBACK_CONTACT_REQUIRED) showFeedbackStatus('', '');
});
// 反馈表单已从弹窗搬进「日志与反馈」页：入口只负责跳页并聚焦
$('btnFeedbackCopy').addEventListener('click', async () => {
  const text = $('feedbackText').value.trim();
  if (!text) { showFeedbackStatus('请先填写问题描述', 'error'); return; }
  const pack = await cmd('feedbackBuild', { text, contact: feedbackContact(), includeLogs: $('feedbackLogs').checked });
  if (pack && pack.body) {
    await cmd('clipboardWrite', pack.body);
    showFeedbackStatus('已复制完整反馈内容（含版本/环境/日志），粘贴到任意地方发送即可', 'ok');
  } else {
    showFeedbackStatus('生成失败', 'error');
  }
});
$('btnFeedbackSend').addEventListener('click', async () => {
  const btn = $('btnFeedbackSend');
  if (btn.disabled) return;
  const text = $('feedbackText').value.trim();
  if (!text) { showFeedbackStatus('请先填写问题描述', 'error'); return; }
  if (!feedbackContact()) {
    showFeedbackStatus(FEEDBACK_CONTACT_REQUIRED, 'error');
    $('feedbackContact').focus();
    return;
  }
  btn.disabled = true;
  showFeedbackStatus('正在提交…');
  try {
    const r = await cmd('feedbackSend', { text, contact: feedbackContact(), includeLogs: $('feedbackLogs').checked });
    if (!r) { showFeedbackStatus('提交失败：无响应', 'error'); return; }
    if (r.ok) {
      const extra = r.chunks > 1 ? `（日志较长，已分 ${r.chunks} 条发送）` : '';
      showFeedbackStatus(`已发送到飞书反馈群${extra}，作者会即时收到，感谢反馈！`, 'ok');
      $('feedbackText').value = '';
      return;
    }
    if (r.needWebhook) {
      showFeedbackStatus('未配置反馈通道：请用"复制全部"手动提交，或联系作者', 'error');
      return;
    }
    showFeedbackStatus(r.error || '提交失败', 'error');
  } finally {
    btn.disabled = false;
  }
});
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('confirmOverlay').classList.contains('hidden')) return; // 确认框的捕获监听器优先处理
  if (window._nodeGateActive) return; // 强制迁移闸门开启期间不允许按 Esc 绕过关闭控制台
  void cmd('consoleClose');
});

// 主进程 → JS 状态推送
window.dshBridge.onState((json) => {
  try { render(JSON.parse(json)); } catch (err) { console.error('[dshl] render error:', err); }
});

// 主进程 → 环境安装任务推送（进度 + 日志批量）
window.dshBridge.onEnv((json) => {
  try {
    const p = JSON.parse(json);
    if (p && p.job) renderEnvJob(p.job);
    if (p && p.lines) appendEnvLog(p.lines);
    if (p && p.lines && window._wizardActive) appendWizardLog(p.lines);
  } catch (err) { console.error('[dshl] env push error:', err); }
});

// 主进程 → 控制台定向跳页（托盘「恢复…」等入口）
window.dshBridge.onConsolePage((json) => {
  try {
    const p = JSON.parse(json);
    if (p && p.page) showPage(p.page);
  } catch (err) { console.error('[dshl] console page push error:', err); }
});

// 主进程 → 自动更新状态推送
window.dshBridge.onUpdater((json) => {
  try { renderUpdater(JSON.parse(json)); } catch (err) { console.error('[dshl] updater push error:', err); }
});

$('envLogAuto').addEventListener('change', () => refreshEnvLog());

// 初始状态拉取
(async () => {
  try {
    render(await cmd('getState'));
    renderUpdater(await cmd('updaterGetState'));
  } catch (err) { console.error('[dshl] initial state failed:', err); }
})();

// ---------- Node.js 强制迁移闸门 ----------
// 本版本要求 Node.js 26 LTS：没升级就不启动服务，界面只留「升级」和「退出启动器」。
function renderNodeGate(gate) {
  const overlay = $('nodeGateOverlay');
  if (!overlay) return;
  const needed = !!(gate && gate.needed);
  window._nodeGateActive = needed;
  overlay.classList.toggle('hidden', !needed);
  if (!needed) {
    const btn = $('btnNodeGateUpgrade');
    const hint = $('nodeGateHint');
    const box = $('nodeGateProgress');
    if (btn) btn.disabled = false;
    if (hint) hint.textContent = '';
    if (box) { box.classList.add('hidden'); box.textContent = ''; }
    return;
  }
  const target = gate.targetMajor || 26;
  const version = (window._lastState && window._lastState.version) || '';
  $('nodeGateTitle').textContent = '本版本要求先升级 Node.js ' + target + ' LTS';
  $('nodeGateBody').textContent = [
    '当前 Node.js：v' + (gate.current || '未知') + '。'
      + '启动器已升级到' + (version ? ' v' + version : '本版本') + '，本版本要求 Node.js ' + target + ' LTS：不升级就无法启动 DSH 服务。',
    '升级会先停止服务，完成后自动恢复。安装的是 dshl 自带的 Node.js（免管理员授权），不改动系统里现有的 Node 安装与 PATH 顺序。',
  ].join('\n');
  const btn = $('btnNodeGateUpgrade');
  if (btn) btn.textContent = '升级到 Node.js ' + target + ' LTS';
}

let nodeGateRecheckSeq = 0;

async function startNodeGateUpgrade() {
  const btn = $('btnNodeGateUpgrade');
  const hint = $('nodeGateHint');
  if (!btn || btn.disabled) return;
  nodeGateRecheckSeq += 1
  btn.disabled = true;
  if (hint) hint.textContent = '正在启动升级…';
  const r = await cmd('envInstall', { items: ['node'], forceNodeInstall: true, nodeUpgrade: true, nodeGate: true });
  if (!r || r.ok !== true) {
    btn.disabled = false;
    if (hint) hint.textContent = (r && r.error) || '升级没能启动，请重试';
    return;
  }
  void pollNodeGateJob();
}

// 升级任务 done ≠ 闸门已通过：主进程要重新探测并固定 Node 后才可能放行。
// 等待状态推送清闸；一段时间仍开着，就把重试权还给用户，不能永久停在 disabled。
async function recheckNodeGateAfterDone() {
  const seq = ++nodeGateRecheckSeq;
  for (let i = 0; i < 15; i++) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    if (seq !== nodeGateRecheckSeq || !window._nodeGateActive) return;
    const st = await cmd('getState');
    if (seq !== nodeGateRecheckSeq || !window._nodeGateActive) return;
    if (st && st.nodeGate && st.nodeGate.needed === false) { render(st); return; }
    if (i < 14) continue;
    const btn = $('btnNodeGateUpgrade');
    const hint = $('nodeGateHint');
    if (btn) btn.disabled = false;
    if (hint) {
      const current = st && st.nodeGate && st.nodeGate.current;
      hint.textContent = current
        ? '升级任务已完成，但当前仍检测到 Node.js v' + current + '。请重试；若仍不行，可退出启动器后查看日志。'
        : '升级任务已完成，但 Node.js 检测仍未通过。请重试；若仍不行，可退出启动器后查看日志。';
    }
  }
}

async function pollNodeGateJob() {
  if (!window._nodeGateActive) return;
  const box = $('nodeGateProgress');
  const hint = $('nodeGateHint');
  const btn = $('btnNodeGateUpgrade');
  const s = await cmd('envGetState');
  const job = s && s.job;
  if (job) {
    const tail = (s.log || []).slice(-4).map((e) => (typeof e === 'object' && e.line != null ? String(e.line) : String(e)));
    if (box) {
      box.classList.remove('hidden');
      box.textContent = [ '状态：' + (job.status === 'running' ? '进行中' : job.status === 'done' ? '已完成' : '已中止') ].concat(tail).join('\n');
    }
    if (job.status === 'running') { setTimeout(() => { void pollNodeGateJob(); }, 1200); return; }
    if (job.status === 'done') {
      if (hint) hint.textContent = '升级完成，正在重新检测 Node.js…';
      void recheckNodeGateAfterDone();
      return;
    }
    if (btn) btn.disabled = false;
    if (hint) hint.textContent = job.error || '升级未完成：可以重试，也可以先退出启动器';
    return;
  }
  setTimeout(() => { void pollNodeGateJob(); }, 1200);
}

$('btnNodeGateUpgrade').addEventListener('click', () => { void startNodeGateUpgrade(); });
$('btnNodeGateQuit').addEventListener('click', () => { void cmd('exit'); });
