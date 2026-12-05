// tests/msi-timeout.test.js — 提权等待的自计时机制（node --test）
// 背景：提权 PowerShell 拉起的 msiexec 会继承 stdout 句柄，父进程被杀后 execFile 的回调不返回，
// 所以闸门的 MSI 步骤必须自己计时，到点就判定超时并改走用户级副本。
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const envInstall = require('../env-install')

test('awaitWithTimeout：永远不会 resolve 的任务也要到点返回 timeout 并触发收尾', async () => {
  let aborted = 0
  const t0 = Date.now()
  const r = await envInstall.awaitWithTimeout(new Promise(() => {}), 80, () => { aborted++ })
  const dt = Date.now() - t0
  assert.equal(r.timedOut, true, '到点必须判超时')
  assert.equal(aborted, 1, '超时要执行 onTimeout（杀提权子进程）')
  assert.ok(dt >= 60 && dt < 2000, '不能提前返回，也不能拖太久：' + dt + 'ms')
})

test('awaitWithTimeout：正常完成/失败都当作已结束，不产生未处理 rejection', async () => {
  assert.deepEqual(await envInstall.awaitWithTimeout(Promise.resolve('x'), 1000), { timedOut: false })
  const bad = await envInstall.awaitWithTimeout(Promise.reject(new Error('boom')), 1000)
  assert.equal(bad.timedOut, false)
  assert.ok(bad.error instanceof Error, '失败原因要带回来，供上层记录')
})
