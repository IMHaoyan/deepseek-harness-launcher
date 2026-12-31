// fetch-node-dist.mjs — 发布构建前置：下载 Node 官方发行包与固定版本 pnpm 到 assets/node-dist（安装包内置，首装免下载）
// 默认版本 26.13.1 —— 与 env-detect.js 的 DEFAULT_NODE_MAJOR = 26 对齐（测试会校验大版本一致）。
// 26.13.1 是当前最新稳定 LTS（Lithium）；目标跟最新 LTS 走，旧版 Node 由环境页显式提示升级。
// 用法：node tools/fetch-node-dist.mjs [version] [--msi-only | --zip-only] [--skip-pnpm]
//   默认内置三份：
//     · node-v<ver>-x64.msi      —— **官方 MSI，dshl 的默认安装路径**（与官网 .msi 完全一致）
//     · node-v<ver>-win-x64.zip  —— 用户级兜底路径用（策略禁用 MSI / 拒绝或没有管理员授权时，免联网也能装）
//     · pnpm-<ver>.tgz           —— 固定版本 pnpm 离线包（零依赖单包 ~4.4MB，免联网 1~2 秒装完）
//   已存在且哈希与官方清单一致的文件会跳过下载（重复构建不必重下 60+ MB）。
// 校验：Node 校验官方 SHASUMS256.txt；pnpm 校验 registry 官方 integrity(sha512)/shasum(sha1) 并落盘 .sha256 侧车
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync, existsSync, readFileSync, createWriteStream, renameSync, unlinkSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { get } from 'node:https'
import { request } from 'node:http'

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = join(__dirname, '..')
const outDir = join(root, 'assets', 'node-dist')
const args = process.argv.slice(2).filter((a) => !a.startsWith('--'))
const msiOnly = process.argv.includes('--msi-only')
const zipOnly = process.argv.includes('--zip-only')
const skipPnpm = process.argv.includes('--skip-pnpm')
const version = args[0] || '26.13.1'
const pnpmVersion = '11.8.0'
const BASES = ['https://npmmirror.com/dist', 'https://nodejs.org/dist']
const NPM_REGISTRIES = ['https://registry.npmmirror.com', 'https://registry.npmjs.org']

const MSI = `node-v${version}-x64.msi`
const ZIP = `node-v${version}-win-x64.zip`
const files = msiOnly ? [MSI] : zipOnly ? [ZIP] : [MSI, ZIP]

const MAX_REDIRECTS = 5
const REQ_TIMEOUT_MS = 60000
const allowUnverified = process.argv.includes('--allow-unverified')

function downloadTo(url, dest, depth = 0) {
  if (depth > MAX_REDIRECTS) return Promise.reject(new Error('Too many redirects'))
  return new Promise((resolve, reject) => {
    const u = new URL(url)
    const lib = u.protocol === 'https:' ? get : request
    const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`
    const cleanupTmp = () => { try { unlinkSync(tmp) } catch { /* noop */ } }
    let settled = false
    const fail = (e) => {
      if (settled) return
      settled = true
      cleanupTmp()
      reject(e)
    }
    const req = lib(u, { headers: { 'User-Agent': 'DSHL release build' }, timeout: REQ_TIMEOUT_MS }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        settled = true
        return downloadTo(new URL(res.headers.location, u).toString(), dest, depth + 1).then(resolve, reject)
      }
      if (res.statusCode !== 200) { res.resume(); return fail(new Error(`HTTP ${res.statusCode}`)) }
      const ws = createWriteStream(tmp)
      res.on('error', (e) => { ws.destroy(); fail(e) })
      res.pipe(ws)
      ws.on('finish', () => ws.close(() => {
        if (settled) return
        try {
          renameSync(tmp, dest)
          settled = true
          resolve()
        } catch (e) { fail(e) }
      }))
      ws.on('error', fail)
    })
    req.on('timeout', () => req.destroy(new Error(`Request timeout (${REQ_TIMEOUT_MS}ms)`)))
    req.on('error', fail)
    req.end()
  })
}

async function fetchText(url, depth = 0) {
  if (depth > MAX_REDIRECTS) throw new Error('Too many redirects')
  const u = new URL(url)
  const lib = u.protocol === 'https:' ? get : request
  return new Promise((resolve, reject) => {
    const req = lib(u, { headers: { 'User-Agent': 'DSHL release build' }, timeout: REQ_TIMEOUT_MS }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume()
        return fetchText(new URL(res.headers.location, u).toString(), depth + 1).then(resolve, reject)
      }
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)) }
      let body = ''
      res.on('data', (d) => { body += String(d) })
      res.on('error', reject)
      res.on('end', () => resolve(body))
    })
    req.on('timeout', () => req.destroy(new Error(`Request timeout (${REQ_TIMEOUT_MS}ms)`)))
    req.on('error', reject)
    req.end()
  })
}

// 取官方 SHASUMS256.txt（任一源成功即可）；全部失败返回 ''（此时信任下载源并照常记下实际哈希）
async function loadSums() {
  for (const base of BASES) {
    try {
      const sums = await fetchText(`${base}/v${version}/SHASUMS256.txt`)
      if (sums && sums.includes('node-v')) return sums
    } catch { /* 换下一个源 */ }
  }
  return ''
}

async function fetchOne(file, sums) {
  const outPath = join(outDir, file)
  const line = sums ? sums.split(/\r?\n/).find((l) => l.trim().endsWith(`  ${file}`)) : null
  const expected = line ? line.trim().split(/\s+/)[0] : ''
  // 已存在且与官方哈希一致 → 跳过下载（发布构建重复跑不必重下几十 MB）
  if (existsSync(outPath) && expected) {
    const have = createHash('sha256').update(readFileSync(outPath)).digest('hex')
    if (have.toLowerCase() === expected.toLowerCase()) {
      const sidecar = outPath + '.sha256'
      const sidecarOk = existsSync(sidecar) && readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0].toLowerCase() === have.toLowerCase()
      if (!sidecarOk) writeFileSync(sidecar, `${have}  ${file}\n`)
      console.log('已就绪（哈希与官方清单一致，跳过下载）：' + file)
      return true
    }
  }
  for (const base of BASES) {
    const url = `${base}/v${version}/${file}`
    console.log('下载', url)
    try { await downloadTo(url, outPath) } catch (e) { console.error('  下载失败：' + e.message); continue }
    if (!existsSync(outPath)) continue
    const actual = createHash('sha256').update(readFileSync(outPath)).digest('hex')
    if (expected && expected.toLowerCase() !== actual.toLowerCase()) {
      console.error(`  SHA256 不匹配：期望 ${expected}，实际 ${actual}（换源重试）`)
      try { unlinkSync(outPath) } catch { /* noop */ }
      continue
    }
    if (expected) {
      console.log('  SHA256 校验通过（官方 SHASUMS256.txt）')
    } else if (!allowUnverified) {
      console.error('  拒绝写入未校验的安装包（未能获取官方 SHASUMS256.txt；如需强制跳过请传 --allow-unverified）')
      try { unlinkSync(outPath) } catch { /* noop */ }
      return false
    } else {
      console.warn('  警告：未取到官方 SHASUMS256.txt，因 --allow-unverified 仅记录实际哈希')
    }
    writeFileSync(outPath + '.sha256', `${actual}  ${file}\n`)
    console.log('完成：' + outPath + `（${Math.round(readFileSync(outPath).length / 1024 / 1024)} MB）`)
    return true
  }
  return false
}

function verifyPnpmBuffer(buf, meta) {
  if (!meta) return false
  let checked = false
  if (meta.integrity) {
    if (!meta.integrity.startsWith('sha512-')) return false
    const actual = 'sha512-' + createHash('sha512').update(buf).digest('base64')
    if (actual !== meta.integrity) return false
    checked = true
  }
  if (meta.shasum) {
    const actualSha1 = createHash('sha1').update(buf).digest('hex')
    if (actualSha1.toLowerCase() !== String(meta.shasum).toLowerCase()) return false
    checked = true
  }
  return checked
}

async function fetchPnpm(ver) {
  const file = `pnpm-${ver}.tgz`
  const outPath = join(outDir, file)
  const sidecar = outPath + '.sha256'
  let meta = null
  const tarballUrls = []
  for (const reg of NPM_REGISTRIES) {
    try {
      const json = JSON.parse(await fetchText(`${reg}/pnpm/${ver}`))
      if (json && json.version === ver && json.dist && json.dist.tarball) {
        if (!meta) meta = { shasum: json.dist.shasum || '', integrity: json.dist.integrity || '' }
        if (!tarballUrls.includes(json.dist.tarball)) tarballUrls.push(json.dist.tarball)
      }
    } catch { /* 换下一个源 */ }
  }
  if (!tarballUrls.length) {
    for (const reg of NPM_REGISTRIES) tarballUrls.push(`${reg}/pnpm/-/${file}`)
  }
  if (existsSync(outPath) && meta) {
    const buf = readFileSync(outPath)
    if (verifyPnpmBuffer(buf, meta)) {
      const sha256 = createHash('sha256').update(buf).digest('hex')
      const sidecarOk = existsSync(sidecar) && readFileSync(sidecar, 'utf8').trim().split(/\s+/)[0].toLowerCase() === sha256.toLowerCase()
      if (!sidecarOk) writeFileSync(sidecar, `${sha256}  ${file}\n`)
      console.log('已就绪（哈希与官方 registry 一致，跳过下载）：' + file)
      return true
    }
  }
  for (const url of tarballUrls) {
    console.log('下载', url)
    try { await downloadTo(url, outPath) } catch (e) { console.error('  下载失败：' + e.message); continue }
    if (!existsSync(outPath)) continue
    const buf = readFileSync(outPath)
    if (!meta) {
      if (!allowUnverified) {
        console.error('  拒绝写入未校验的 pnpm 包（未能获取 registry 元数据；如需强制跳过请传 --allow-unverified）')
        try { unlinkSync(outPath) } catch { /* noop */ }
        return false
      }
      console.warn('  警告：未能获取 registry 元数据，因 --allow-unverified 跳过哈希校验')
    } else if (!verifyPnpmBuffer(buf, meta)) {
      console.error('  integrity/shasum 校验失败（换源重试）')
      try { unlinkSync(outPath) } catch { /* noop */ }
      continue
    }
    const sha256 = createHash('sha256').update(buf).digest('hex')
    writeFileSync(sidecar, `${sha256}  ${file}\n`)
    console.log('完成：' + outPath + `（${(buf.length / 1024 / 1024).toFixed(2)} MB）`)
    return true
  }
  return false
}

async function main() {
  mkdirSync(outDir, { recursive: true })
  const sums = await loadSums()
  if (!sums) console.warn('警告：未能获取官方 SHASUMS256.txt，将只记录实际哈希')
  for (const file of files) {
    const ok = await fetchOne(file, sums)
    if (!ok) {
      console.error(`所有源下载失败：${file}`)
      process.exit(1)
    }
  }
  if (!skipPnpm) {
    const ok = await fetchPnpm(pnpmVersion)
    if (!ok) {
      console.error(`所有源下载失败：pnpm-${pnpmVersion}.tgz`)
      process.exit(1)
    }
  }
}

main()
