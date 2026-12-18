// tests/node-gate-wiring.test.js — 闸门接线：主进程拦住启动、界面只留升级/退出
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const root = path.join(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8').replace(/\r\n/g, '\n')
const main = read('main.js')
const app = read('ui-src/app.js')
const html = read('ui-src/index.html')
const builtHtml = read('wwwroot/index.html')

test('补启动不空转：闸门开着时 onTick 不再每 2 秒重试一次', () => {
  const start = main.indexOf('function maybeStartDeferred() {')
  assert.ok(start > 0, '找不到 maybeStartDeferred')
  const body = main.slice(start, start + 600)
  assert.match(body, /!nodeGateState\(\)\.needed/, '闸门开着时不得再触发补启动')
})

test('主进程接线：闸门模块、配置字段、启动拦截、状态推送、装完收尾', () => {
  assert.match(main, /const nodeGate = require\('\.\/node-gate'\)/, '要引入闸门模块')
  assert.match(main, /nodeGateDone: ''/, 'Config 要有闸门记账字段')
  assert.match(main, /if \(typeof cfg\.nodeGateDone === 'string'\) Config\.nodeGateDone = cfg\.nodeGateDone/, '配置要能读回记账')
  assert.match(main, /nodeGate: nodeGateState\(\)/, '状态载荷要带 nodeGate')
  assert.match(main, /function recordNodeGateDone\(reason\)/, '要有闸门通过记账')
  assert.match(main, /await settleNodeGateAfterInstall\(snap\)/, '安装完成后要复核闸门')
  // 用户级副本必须被固定下来：机器 PATH 上的旧 MSI 会遮蔽它，不固定下次就退回旧版本
  assert.match(main, /if \(major !== null && major >= nodeGate\.TARGET_MAJOR\) \{[\s\S]{0,160}?Config\.nodeGatePath = bin/, '装好的用户级 Node 要单独固定（不能写 nodePath，否则等于让闸门失效）')
})

test('handleStart：闸门判定在环境就绪判定之前，命中就返回 false', () => {
  const start = main.indexOf('async function handleStart(allowDuringUpdate = false) {')
  assert.ok(start > 0, '找不到 handleStart')
  const body = main.slice(start, start + 2200)
  const gateAt = body.indexOf('const gate = nodeGateState()')
  const readyAt = body.indexOf('if (!envReady()) {')
  assert.ok(gateAt > 0, 'handleStart 里要判闸门')
  assert.ok(readyAt > gateAt, '闸门必须排在环境就绪判定之前')
  assert.match(body, /if \(gate\.needed\) \{[\s\S]{0,900}?return false/, '命中闸门必须拒绝启动服务')
  assert.match(body, /if \(!nodeGateLogged\) \{[\s\S]{0,120}?log\(`node gate: 拦住启动/, '闸门日志每次运行只记一次（补启动会反复走到这里）')
})

test('nodeGateState 用真实探测结果驱动判定（切片执行）', () => {
  const start = main.indexOf('function nodeGateState()')
  const end = main.indexOf('function recordNodeGateDone(reason)')
  assert.ok(start > 0 && end > start, '找不到 nodeGateState')
  const src = main.slice(start, end)
  const factory = new Function('envReport', 'Config', 'nodeGate', 'SELF_TEST', 'app',
    src + '\nreturn nodeGateState()')
  const nodeGate = require('../node-gate')
  const appStub = { getVersion: () => '1.4.20-alpha.2' }
  const on24 = factory({ node: { status: 'ok', version: '24.22.3' } }, { nodeGateDone: '', nodePath: '' }, nodeGate, false, appStub)
  assert.equal(on24.needed, true, 'Node 24 的机器要被拦')
  const on26 = factory({ node: { status: 'ok', version: '26.13.1' } }, { nodeGateDone: '', nodePath: '' }, nodeGate, false, appStub)
  assert.equal(on26.needed, false, 'Node 26 的机器不受影响')
  const done = factory({ node: { status: 'ok', version: '24.22.3' } }, { nodeGateDone: '1.4.20-alpha.2', nodePath: '' }, nodeGate, false, appStub)
  assert.equal(done.needed, true, '记过通过记录不能放行：Node 仍是 24 就必须继续拦')
  const pinned = factory({ node: { status: 'ok', version: '24.22.3' } }, { nodeGateDone: '', nodePath: 'C:/node/node.exe' }, nodeGate, false, appStub)
  assert.equal(pinned.needed, false, '显式指定 nodePath 的不强制')
})

test('界面接线：闸门页不可绕过，只提供升级与退出两条路', () => {
  assert.match(html, /id="nodeGateOverlay"/, '控制台要有闸门遮罩')
  assert.match(html, /id="btnNodeGateUpgrade"/, '要有升级按钮')
  assert.match(html, /id="btnNodeGateQuit"/, '要有退出启动器')
  assert.match(app, /renderNodeGate\(state\.nodeGate\)/, '每次状态推送都要渲染闸门')
  // 托盘/双击：闸门开着时不能把用户丢到离线网页，必须落到控制台的闸门页
  assert.match(main, /function openDshOrConsole\(\) \{\n  [^\n]*\n  if \(nodeGateState\(\)\.needed\) \{ showConsolePage\('main'\); return \}/, '打开入口要认闸门')
  assert.match(app, /cmd\('envInstall', \{ items: \['node'\], forceNodeInstall: true, nodeUpgrade: true, nodeGate: true \}\)/, '升级走真实的 Node 升级通道，并带上闸门标记（没受管安装时改用自己的用户级副本）')
  assert.match(app, /\$\('btnNodeGateQuit'\)\.addEventListener\('click', \(\) => \{ void cmd\('exit'\); \}\)/, '退出走真实退出通道')
})

test('构建产物同步：wwwroot 里也带闸门页', () => {
  assert.ok(builtHtml.includes('id="nodeGateOverlay"'), 'wwwroot/index.html 要同步')
  const builtApp = read('wwwroot/app.js')
  assert.match(builtApp, /renderNodeGate\(state\.nodeGate\)/, 'wwwroot/app.js 要同步')
})

test('闸门直接装用户级副本：不碰 MSI，也绝不留死路', () => {
  const envInstall = read('env-install.js')
  assert.match(envInstall, /const gateMode = !!\(job\.opts && job\.opts\.nodeGate\)/, '安装侧要认闸门标记')
  assert.match(envInstall, /reason: gateMode \? 'gate-user-only' : 'user-requested'/, '闸门/显式升级都直接装用户级副本')
  assert.match(envInstall, /installNodeUserLevel\(job, stageIdx, \{ force: true, targetMajor, range: engineRange, keepBackupWithGlobals: true \}\)/, '兜底必须强制装目标大版本（否则会复用现有的 24）')
})

test('闸门 pin 与用户 nodePath 分开：pin 不参与放行判定', () => {
  const main = read('main.js')
  const envDetect = read('env-detect.js')
  // 判定只认用户手写的 nodePath；我们自己 pin 的那份必须照常参与判定（Node 落后就要拦）
  assert.match(main, /nodeStatus: \(n && n\.status\) \|\| '',\n\s+nodePath: Config\.nodePath,/, '判定只看用户的 nodePath')
  assert.doesNotMatch(main, /nodeGatePath[\s\S]{0,40}nodeGate\.decision/, 'pin 不能塞进判定输入')
  assert.match(envDetect, /source: 'gate-pin'/, '探测要把 pin 当作候选（机器 PATH 上的旧 MSI 会挡住用户级副本）')
  assert.match(envDetect, /Config\.nodeGatePath && fs\.existsSync\(Config\.nodeGatePath\)/, 'pin 指向的文件不存在就不参与探测（自动退回其它候选）')
})

test('界面把闸门 pin 标成「由启动器安装」，与真实来源一致', () => {
  const app = read('ui-src/app.js')
  assert.match(app, /n\.source === 'gate-pin' \? '由启动器安装'/, 'gate-pin 要有可读来源标签')
})

test('闸门升级 done 后仍被拦：必须重新检测并把重试权还给用户，不能永久 disabled', () => {
  const start = app.indexOf('async function pollNodeGateJob() {')
  const end = app.indexOf("$('btnNodeGateUpgrade').addEventListener", start)
  assert.ok(start > 0 && end > start, '找不到 pollNodeGateJob')
  const poll = app.slice(start, end)
  assert.match(poll, /job\.status === 'done'[\s\S]{0,200}?recheckNodeGateAfterDone\(\)/, 'done 后必须继续复核闸门')
  const rStart = app.indexOf('async function recheckNodeGateAfterDone() {')
  assert.ok(rStart > 0, '要有 done 后的闸门复核函数')
  const recheck = app.slice(rStart, start)
  assert.match(recheck, /window\._nodeGateActive/, '闸门已放行（状态推送隐藏遮罩）就停止等待')
  assert.match(recheck, /st\.nodeGate\.needed === false/, 'getState 报已放行时停止')
  assert.match(recheck, /btn\.disabled = false/, '复核超时仍被拦时必须恢复升级按钮')
  assert.match(recheck, /当前仍检测到 Node\.js/, '必须说明仍未通过及当前版本，而不是只说正在启动')
  assert.match(app, /if \(!r \|\| r\.ok !== true\) \{[\s\S]{0,160}?btn\.disabled = false/, '升级请求无回执/失败也必须恢复按钮')
})
