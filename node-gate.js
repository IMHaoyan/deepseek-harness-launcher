'use strict'
// Node.js 强制迁移闸门（纯函数）：启动器升到 GATE_VERSION 后，Node.js < 26 的机器必须先升级才能启动服务。
// 这里只回答"要不要拦"；安装、记账、启停服务都在 main.js。
const semver = require('semver')

const GATE_VERSION = '1.4.20-alpha.2'
const TARGET_MAJOR = 26

function cleanVersion(v) {
  return String(v == null ? '' : v).trim().replace(/^v/i, '')
}

function majorOf(version) {
  const m = /^(\d+)\./.exec(cleanVersion(version))
  return m ? Number(m[1]) : null
}

/**
 * 是否需要拦下服务启动。
 * 只在"环境本来能用、但 Node 大版本落后"时拦：Node 缺失/太旧本来就走一键安装（装的就是 26），
 * 没必要拦两次；用户显式指定 nodePath 属于自己接管，不强制。
 * @param {{launcherVersion?:string, gateVersion?:string, nodeVersion?:string, nodeStatus?:string, doneVersion?:string, nodePath?:string, selftest?:boolean, targetMajor?:number}} input
 * @returns {{needed:boolean, reason:string, current?:string, targetMajor?:number, gateVersion?:string}}
 */
function decision(input) {
  const o = input || {}
  if (o.selftest === true) return { needed: false, reason: 'selftest' }
  const gateVersion = cleanVersion(o.gateVersion || GATE_VERSION)
  const launcherVersion = cleanVersion(o.launcherVersion)
  if (!semver.valid(launcherVersion)) return { needed: false, reason: 'launcher-version-unknown' }
  if (semver.lt(launcherVersion, gateVersion)) return { needed: false, reason: 'below-gate' }
  if (cleanVersion(o.doneVersion) === gateVersion) return { needed: false, reason: 'done' }
  if (o.nodePath) return { needed: false, reason: 'pinned-node-path' }
  const status = String(o.nodeStatus || '')
  if (status !== 'ok') return { needed: false, reason: status === 'missing' ? 'node-missing' : 'node-not-ok' }
  const major = majorOf(o.nodeVersion)
  if (major === null) return { needed: false, reason: 'node-version-unknown' }
  const targetMajor = Number(o.targetMajor) || TARGET_MAJOR
  if (major >= targetMajor) return { needed: false, reason: 'node-ok' }
  return { needed: true, reason: 'node-below-target', current: cleanVersion(o.nodeVersion), targetMajor, gateVersion }
}

module.exports = { GATE_VERSION, TARGET_MAJOR, cleanVersion, majorOf, decision }
