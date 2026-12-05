// tests/node-gate.test.js — Node.js 强制迁移闸门判定（node --test）
'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const gate = require('../node-gate')

const base = { launcherVersion: '1.4.20-alpha.2', nodeVersion: '24.22.3', nodeStatus: 'ok' }

test('闸门版本以下是老启动器：不拦（否则老版本会被新规则误伤）', () => {
  const r = gate.decision(Object.assign({}, base, { launcherVersion: '1.4.19' }))
  assert.equal(r.needed, false)
  assert.equal(r.reason, 'below-gate')
})

test('到闸门版本且 Node 24：必须拦，并带上当前版本与目标大版本', () => {
  const r = gate.decision(base)
  assert.equal(r.needed, true)
  assert.equal(r.reason, 'node-below-target')
  assert.equal(r.current, '24.22.3')
  assert.equal(r.targetMajor, 26)
})

test('正式版 1.4.20 也跨过 alpha 闸门（semver 预发布序）', () => {
  assert.equal(gate.decision(Object.assign({}, base, { launcherVersion: '1.4.20' })).needed, true)
  assert.equal(gate.decision(Object.assign({}, base, { launcherVersion: '1.4.21' })).needed, true)
})

test('Node 26/27 不拦；24 与 25 都拦', () => {
  assert.equal(gate.decision(Object.assign({}, base, { nodeVersion: '26.13.1' })).needed, false)
  assert.equal(gate.decision(Object.assign({}, base, { nodeVersion: '27.1.0' })).needed, false)
  assert.equal(gate.decision(Object.assign({}, base, { nodeVersion: '25.4.0' })).needed, true)
})

test('记过往也不放行：Node 仍低于目标就继续拦（删掉用户级副本后不会静默退回旧版本）', () => {
  const r = gate.decision(Object.assign({}, base, { doneVersion: '1.4.20-alpha.2' }))
  assert.equal(r.needed, true)
  assert.equal(r.reason, 'node-below-target')
})

test('Node 缺失/不可用不拦：那条路径本来就装 26，不能拦两次', () => {
  assert.equal(gate.decision(Object.assign({}, base, { nodeStatus: 'missing', nodeVersion: '' })).needed, false)
  assert.equal(gate.decision(Object.assign({}, base, { nodeStatus: 'tooOld', nodeVersion: '22.1.0' })).needed, false)
})

test('用户显式指定 nodePath 不强制（自己接管的环境）', () => {
  const r = gate.decision(Object.assign({}, base, { nodePath: 'C:/Program Files/nodejs/node.exe' }))
  assert.equal(r.needed, false)
  assert.equal(r.reason, 'pinned-node-path')
})

test('自检模式与拿不到版本号时不拦（宁可少拦，不误伤）', () => {
  assert.equal(gate.decision(Object.assign({}, base, { selftest: true })).needed, false)
  assert.equal(gate.decision(Object.assign({}, base, { launcherVersion: '' })).needed, false)
  assert.equal(gate.decision(Object.assign({}, base, { nodeVersion: '', nodeStatus: 'ok' })).needed, false)
})

test('majorOf：只认带点的版本串，取不到返回 null', () => {
  assert.equal(gate.majorOf('v24.22.3'), 24)
  assert.equal(gate.majorOf('26.13.1'), 26)
  assert.equal(gate.majorOf('24'), null)
  assert.equal(gate.majorOf(''), null)
  assert.equal(gate.majorOf(null), null)
})
