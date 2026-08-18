/**
 * dsh-check-version host half.
 *
 * Adds two small local HTTP endpoints used by the browser half:
 *   GET  /api/dsh-check-version
 *   POST /api/dsh-check-version/update
 *
 * GET reads the installed dsh version from local package.json files (no
 * network), fetches the latest version from GitHub (default branch
 * package.json by default; also supports latest-release lookup), and compares
 * the two locally with a small semver comparison implementation.
 *
 * POST performs a full self-update of a source installation: downloads the
 * repository archive for the configured branch, extracts it with tar,
 * overlays it onto the harness root with robocopy (preserving node_modules,
 * .git and the local directories listed in `keep`), runs `pnpm install` and
 * `pnpm run build`, and finally restarts the running dsh server through a
 * detached bootstrap script that waits for this process to exit and then
 * relaunches `pnpm dsh web`. Progress is streamed back as newline-delimited
 * JSON. When `restart` is false the update stops after the build and asks the
 * user to restart manually.
 */

import { spawn } from 'node:child_process'
import { readFileSync, constants as fsConstants } from 'node:fs'
import {
  access,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'dsh-check-version'
export const inject = ['webServer']

const DEFAULT_TIMEOUT_MS = 15000

/** Default ghproxy-style mirrors for GitHub file/archive downloads (China-friendly). */
const DEFAULT_PROXY_MIRRORS = ['https://ghfast.top', 'https://gh-proxy.com']
/** Default jsDelivr CDN mirrors for raw file reads. */
const DEFAULT_CDN_RAW_MIRRORS = ['https://fastly.jsdelivr.net', 'https://cdn.jsdelivr.net']

/** Normalized mirror configuration: proxy mirrors, CDN mirrors, and per-mirror timeout. */
function mirrorConfig(config) {
  return {
    proxy: Array.isArray(config.proxyMirrors)
      ? config.proxyMirrors.filter(Boolean)
      : DEFAULT_PROXY_MIRRORS,
    cdn: Array.isArray(config.cdnRawMirrors)
      ? config.cdnRawMirrors.filter(Boolean)
      : DEFAULT_CDN_RAW_MIRRORS,
    timeoutMs: config.mirrorTimeoutMs ?? Math.min(config.timeoutMs ?? DEFAULT_TIMEOUT_MS, 8000),
  }
}

/**
 * Directories that are never part of the upstream source and must survive an
 * overlay. `node_modules` and `.git` always qualify; users who keep local
 * plugin directories inside the harness checkout add them via the `keep`
 * config option.
 */
const DEFAULT_KEEP = [
  'node_modules',
  '.git',
]

/** How many trailing output lines are kept for error messages. */
const MAX_KEPT_LINES = 200

/**
 * Parse a semver string into comparable parts. Returns null for invalid input.
 * The leading "v" used by GitHub tags is accepted.
 */
function parseSemver(input) {
  const value = String(input).trim().replace(/^v/i, '')
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value)
  if (!match) return null
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  }
}

function compareIdentifier(a, b) {
  const aNumeric = /^\d+$/.test(a)
  const bNumeric = /^\d+$/.test(b)
  if (aNumeric && bNumeric) return Number(a) - Number(b)
  if (aNumeric) return -1
  if (bNumeric) return 1
  return a < b ? -1 : a > b ? 1 : 0
}

function comparePrerelease(a, b) {
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  const length = Math.min(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const result = compareIdentifier(a[index], b[index])
    if (result !== 0) return result
  }
  return a.length - b.length
}

/**
 * Compare two semver strings. Returns -1/0/1 like typical compare functions.
 */
function compareSemver(left, right) {
  const a = parseSemver(left)
  const b = parseSemver(right)
  if (!a || !b) return String(left).localeCompare(String(right))
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index] - b.core[index]
  }
  return comparePrerelease(a.prerelease, b.prerelease)
}

/** Normalize ctx.baseUrl (which may be a file URL string or URL object) to a filesystem path. */
function baseUrlToPath(baseUrl) {
  if (baseUrl instanceof URL) return fileURLToPath(baseUrl)
  if (typeof baseUrl === 'string' && baseUrl.startsWith('file:')) return fileURLToPath(baseUrl)
  return baseUrl
}

/** Find the installed dsh version using only local package.json files. */
function findInstalledVersion(ctx) {
  const candidates = []
  const seen = new Set()

  const add = (file, via) => {
    if (!file || seen.has(file)) return
    seen.add(file)
    candidates.push({ file, via })
  }

  // When running from an installed profile, these packages carry the same
  // version as the dsh installation itself.
  const base = ctx.baseUrl ? join(baseUrlToPath(ctx.baseUrl), 'package.json') : undefined
  if (base) {
    const requireFromTree = createRequire(base)
    for (const spec of ['@deepseek-ai/dsh', '@deepseek-ai/dsh-base']) {
      try {
        add(requireFromTree.resolve(`${spec}/package.json`), spec)
      } catch {
        // The profile may not expose every package; keep looking.
      }
    }
    add(base, 'ctx.baseUrl')
  }

  add(join(process.cwd(), 'package.json'), 'cwd')

  for (const candidate of candidates) {
    try {
      const pkg = JSON.parse(readFileSync(candidate.file, 'utf8'))
      if (typeof pkg.version === 'string' && pkg.version.length > 0) {
        return { version: pkg.version, source: candidate.file, via: candidate.via }
      }
    } catch {
      // Try the next local manifest.
    }
  }

  throw new Error('无法从本地 package.json 判断当前安装的 dsh 版本')
}

/** Shared fetch helper with a timeout and a friendly abort message. */
async function fetchWithTimeout(url, options = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...options, signal: controller.signal })
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error('连接超时，请检查网络后重试')
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

function githubHeaders(config) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': config.userAgent ?? 'dsh-check-version',
  }
  if (config.githubToken) headers.Authorization = `Bearer ${config.githubToken}`
  return headers
}

/** Try one GitHub latest-release endpoint URL. */
async function fetchLatestReleaseFromUrl(url, config, timeoutMs) {
  const response = await fetchWithTimeout(url, { headers: githubHeaders(config) }, timeoutMs)
  if (!response.ok) {
    throw new Error(`GitHub API 请求失败：HTTP ${response.status}`)
  }
  const data = await response.json()
  if (!data || typeof data.tag_name !== 'string') {
    throw new Error('GitHub API 响应缺少 tag_name')
  }
  return {
    version: data.tag_name.replace(/^v/i, ''),
    tag: data.tag_name,
    name: typeof data.name === 'string' ? data.name : null,
    url: typeof data.html_url === 'string' ? data.html_url : null,
    publishedAt: typeof data.published_at === 'string' ? data.published_at : null,
  }
}

/**
 * Fetch and parse the root package.json version from one raw URL.
 * @param url - raw package.json URL (GitHub raw or a mirror).
 * @param config - user configuration (User-Agent).
 * @param timeoutMs - per-attempt timeout.
 * @param label - human-readable source name for diagnostics.
 * @returns the parsed version record.
 */
async function fetchRawPackageVersion(url, config, timeoutMs, label) {
  const response = await fetchWithTimeout(
    url,
    { headers: { 'User-Agent': config.userAgent ?? 'dsh-check-version' } },
    timeoutMs,
  )
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`)
  }
  const packageData = await response.json()
  if (!packageData || typeof packageData.version !== 'string') {
    throw new Error('package.json 缺少 version')
  }
  return {
    version: packageData.version,
    tag: null,
    name: label,
    url,
    publishedAt: null,
  }
}

/** Raw package.json candidates: GitHub raw first, then CDN and proxy mirrors. */
function rawVersionCandidates(repo, branch, config, mirrors) {
  const branchEncoded = encodeURIComponent(branch)
  const candidates = [{
    url: `https://raw.githubusercontent.com/${repo}/${branchEncoded}/package.json`,
    timeoutMs: config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    label: 'GitHub raw',
  }]
  for (const cdn of mirrors.cdn) {
    candidates.push({
      url: `${cdn}/gh/${repo}@${branchEncoded}/package.json`,
      timeoutMs: mirrors.timeoutMs,
      label: cdn,
    })
  }
  for (const proxy of mirrors.proxy) {
    candidates.push({
      url: `${proxy}/https://raw.githubusercontent.com/${repo}/${branchEncoded}/package.json`,
      timeoutMs: mirrors.timeoutMs,
      label: proxy,
    })
  }
  return candidates
}

/** Try every raw candidate and return the first that succeeds. */
async function fetchRawVersionFromCandidates(repo, branch, config, mirrors, failures, namePrefix) {
  for (const candidate of rawVersionCandidates(repo, branch, config, mirrors)) {
    try {
      const data = await fetchRawPackageVersion(
        candidate.url,
        config,
        candidate.timeoutMs,
        candidate.label,
      )
      data.name = `${namePrefix} (${branch}) via ${candidate.label}`
      return data
    } catch (error) {
      failures.push(`${candidate.label}: ${errorMessage(error)}`)
    }
  }
  return null
}

/**
 * Discover the repository's default branch through the GitHub API.
 * ghproxy-style mirrors cannot proxy api.github.com, so this stays GitHub-only.
 */
async function fetchDefaultBranchName(config) {
  const repo = config.repo ?? 'deepseek-ai/deepseek-harness'
  const response = await fetchWithTimeout(
    `https://api.github.com/repos/${repo}`,
    { headers: githubHeaders(config) },
    config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  )
  if (!response.ok) {
    throw new Error(`GitHub API 请求失败：HTTP ${response.status}`)
  }
  const data = await response.json()
  const branch = data.default_branch
  if (typeof branch !== 'string' || branch.length === 0) {
    throw new Error('GitHub API 响应缺少 default_branch')
  }
  return branch
}

/** Extract the failure message from a caught error. */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Fetch the latest version, cascading over sources and mirrors.
 *
 * Order:
 * 1. `apiUrl` when explicitly configured (GitHub Releases/latest).
 * 2. Raw branch package.json: GitHub raw, then jsDelivr CDN mirrors, then
 *    ghproxy-style proxy mirrors — any failure moves to the next source.
 * 3. GitHub Releases/latest API (mirrors cannot proxy api.github.com).
 * 4. Default-branch discovery via the GitHub API, then raw candidates for the
 *    discovered branch (GitHub + mirrors).
 *
 * Timeouts and HTTP errors are treated alike: every candidate is tried, so a
 * blocked GitHub connection falls through to mirrors. The error thrown when
 * every source fails carries the last three failures for diagnosis.
 */
async function fetchLatestVersion(config) {
  const repo = config.repo ?? 'deepseek-ai/deepseek-harness'
  const branch = config.branch ?? 'master'
  const mirrors = mirrorConfig(config)
  const failures = []

  if (config.apiUrl) {
    try {
      return await fetchLatestReleaseFromUrl(config.apiUrl, config, config.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    } catch (error) {
      failures.push(`release API: ${errorMessage(error)}`)
    }
  }

  const branchResult = await fetchRawVersionFromCandidates(repo, branch, config, mirrors, failures, 'branch')
  if (branchResult) return branchResult

  try {
    return await fetchLatestReleaseFromUrl(
      `https://api.github.com/repos/${repo}/releases/latest`,
      config,
      config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    )
  } catch (error) {
    failures.push(`release API: ${errorMessage(error)}`)
  }

  try {
    const defaultBranch = await fetchDefaultBranchName(config)
    const discoveryResult = await fetchRawVersionFromCandidates(
      repo,
      defaultBranch,
      config,
      mirrors,
      failures,
      'default branch',
    )
    if (discoveryResult) return discoveryResult
  } catch (error) {
    failures.push(`default-branch discovery: ${errorMessage(error)}`)
  }

  throw new Error(`所有版本源均不可用：${failures.slice(-3).join('；')}`)
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(payload))
}

async function handleCheckVersion(ctx, config, req, res) {
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }

  let current = null
  let latest = null
  let error = null
  try {
    current = findInstalledVersion(ctx)
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause)
  }

  if (!error) {
    try {
      latest = await fetchLatestVersion(config)
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause)
    }
  }

  const outdated = Boolean(
    current && latest && !error && compareSemver(current.version, latest.version) < 0,
  )

  sendJson(res, 200, {
    current,
    latest,
    outdated,
    error,
    checkedAt: new Date().toISOString(),
  })
}

// --- self-update machinery -------------------------------------------------

/** True when a package.json declares the harness source root marker. */
async function isHarnessRoot(dir) {
  try {
    const pkg = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'))
    return pkg.name === '@deepseek-ai/dsh-root'
  } catch {
    return false
  }
}

/**
 * Locate the harness source root. Uses config.installDir when set, otherwise
 * walks up from the current working directory, and finally walks up from the
 * plugin's own location (the plugin normally lives inside the harness tree).
 */
async function findHarnessRoot(config) {
  if (config.installDir) {
    const dir = resolve(config.installDir)
    if (!(await isHarnessRoot(dir))) {
      throw new Error(`installDir 不是 dsh 源码根目录：${dir}（缺少 @deepseek-ai/dsh-root package.json）`)
    }
    return dir
  }

  let dir = process.cwd()
  for (;;) {
    if (await isHarnessRoot(dir)) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  const moduleDir = dirname(fileURLToPath(import.meta.url))
  let current = await realpath(moduleDir)
  for (;;) {
    if (await isHarnessRoot(current)) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }

  throw new Error('无法定位 dsh 源码根目录（未找到 @deepseek-ai/dsh-root package.json）；请在插件配置中设置 installDir')
}

/**
 * Run a non-shell process and resolve with its exit code and trailing output
 * lines. `onLine` receives each output line as it arrives. When `timeoutMs`
 * is set the child is killed and the promise rejects with a timeout error.
 */
function runProcess(file, args, options = {}, onLine, timeoutMs) {
  return new Promise((resolvePromise, rejectPromise) => {
    const lines = []
    let buffer = ''
    let child
    try {
      child = spawn(file, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...options,
      })
    } catch (error) {
      rejectPromise(error)
      return
    }
    let timer
    if (timeoutMs) {
      timer = setTimeout(() => {
        try {
          child.kill()
        } catch {
          // Already gone.
        }
      }, timeoutMs)
    }
    const feed = (chunk) => {
      buffer += chunk.toString()
      let newline
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '')
        buffer = buffer.slice(newline + 1)
        if (line.length > 0) {
          lines.push(line)
          if (lines.length > MAX_KEPT_LINES) lines.shift()
          try {
            onLine?.(line)
          } catch {
            // Progress listeners must never break the pipeline.
          }
        }
      }
    }
    child.stdout?.on('data', feed)
    child.stderr?.on('data', feed)
    child.on('error', rejectPromise)
    child.on('close', (code, signal) => {
      clearTimeout(timer)
      if (timeoutMs && code === null && signal === 'SIGTERM') {
        rejectPromise(new Error(`命令超时：${file}`))
        return
      }
      if (buffer.length > 0) {
        lines.push(buffer)
        try {
          onLine?.(buffer)
        } catch {
          // Ignore listener failures on the final line.
        }
      }
      resolvePromise({ code, signal, lines })
    })
  })
}

/** Wrap a command line for the platform shell (cmd.exe on Windows, sh elsewhere). */
function shellInvocation(command) {
  if (process.platform === 'win32') {
    return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', command] }
  }
  return { file: '/bin/sh', args: ['-c', command] }
}

/** Run one shell command line in `cwd`, streaming output lines to `onLine`. */
function runShell(command, cwd, onLine) {
  const { file, args } = shellInvocation(command)
  return runProcess(file, args, { cwd }, onLine)
}

/** Quote a value for embedding in a cmd.exe command line when it contains spaces. */
function quoteForCmd(value) {
  return /\s/.test(value) && !/^"/.test(value) ? `"${value}"` : value
}

/**
 * Resolve the pnpm executable. A configured value containing a path separator
 * is used as-is; on Windows a bare name is resolved through `where pnpm` so
 * the detached restart script gets an absolute .cmd path.
 */
async function resolvePnpmCommand(config) {
  const configured = (config.pnpmCommand || 'pnpm').trim()
  if (/[\\/]/.test(configured)) return configured
  if (process.platform === 'win32') {
    try {
      const result = await runProcess('where', ['pnpm'], {}, undefined)
      const cmdLine = (result.lines || []).find((line) => line.trim().toLowerCase().endsWith('.cmd'))
      if (result.code === 0 && cmdLine) return cmdLine.trim()
    } catch {
      // Fall through to the configured default.
    }
  }
  return configured
}

/** Resolve the keep list to absolute directory paths that exist under installDir. */
async function resolveKeepPaths(installDir, config) {
  const candidates = [...DEFAULT_KEEP, ...(config.keep ?? [])]
  const kept = []
  for (const name of candidates) {
    const abs = resolve(installDir, name)
    try {
      if ((await stat(abs)).isDirectory()) kept.push(abs)
    } catch {
      // A keep path that does not exist has nothing to protect.
    }
  }
  return kept
}

/** Normalize a proxy value into a curl --proxy argument (scheme-less values get http://). */
function normalizeProxy(value) {
  const trimmed = String(value).trim()
  if (!trimmed) return null
  return /^[a-z]+:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
}

/**
 * Resolve the system proxy to use for the source download. Prefers the
 * HTTPS_PROXY / HTTP_PROXY environment variables, then the Windows WinINET
 * proxy from the current-user registry (Clash and similar tools configure
 * this). Returns null when no proxy is configured.
 */
async function resolveDownloadProxy() {
  const envProxy =
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.HTTP_PROXY ||
    process.env.http_proxy
  if (envProxy) return normalizeProxy(envProxy)
  if (process.platform !== 'win32') return null
  try {
    const result = await runProcess(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      {},
      undefined,
      5000,
    )
    if (result.code !== 0) return null
    const output = result.lines.join('\n')
    const enabled = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(output)
    if (!enabled || Number.parseInt(enabled[1], 16) === 0) return null
    const server = /ProxyServer\s+REG_SZ\s+(.+)/i.exec(output)
    if (!server) return null
    const raw = server[1].trim()
    if (raw.includes(';')) {
      const parts = raw.split(';').map((part) => part.trim())
      const https = parts.find((part) => part.startsWith('https='))
      const http = parts.find((part) => part.startsWith('http='))
      return normalizeProxy((https ?? http ?? '').replace(/^https?=/, ''))
    }
    return normalizeProxy(raw)
  } catch {
    return null
  }
}

/** True when the file at `path` starts with a zip local-file header (PK). */
async function isZipFile(path) {
  try {
    const handle = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(4)
      const { bytesRead } = await handle.read(buffer, 0, 4, 0)
      return bytesRead >= 2 && buffer[0] === 0x50 && buffer[1] === 0x4b
    } finally {
      await handle.close()
    }
  } catch {
    return false
  }
}

/**
 * Download `url` to `destPath`, reporting (receivedBytes, totalBytes) progress.
 *
 * curl is used for every attempt (proxy and direct alike): node's fetch can
 * stall on large bodies on some Chinese networks, while curl completes. The
 * total size is unknown up front, so the client shows an indeterminate
 * "下载中…" until the step completes.
 *
 * `proxyModes` lists the connection attempts in order; each entry is a boolean
 * meaning "use the system proxy for this attempt". GitHub often needs the
 * proxy on Chinese networks while China-friendly mirrors work directly, so the
 * caller picks the order per candidate (defaults: proxy then direct when a
 * system proxy exists, direct otherwise).
 */
async function downloadFile(url, destPath, onProgress, proxyModes = null) {
  const proxy = await resolveDownloadProxy()
  const modes = proxy ? (proxyModes ?? [true, false]) : [false]
  let lastError = null
  for (const useProxy of modes) {
    try {
      onProgress?.(0, 0)
      const args = ['-fsSL']
      if (useProxy && proxy) args.push('--proxy', proxy)
      args.push('-o', destPath, url)
      const result = await runProcess('curl', args, {}, undefined, 300_000)
      if (result.code !== 0) {
        throw new Error(`下载源码失败（curl 退出码 ${result.code}）：${lastLines(result.lines)}`)
      }
      const info = await stat(destPath)
      if (!(await isZipFile(destPath))) {
        throw new Error(`下载内容不是有效的 zip（${info.size} 字节），将重试`)
      }
      onProgress?.(1, 1)
      return { size: info.size }
    } catch (error) {
      lastError = error
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/** Archive download candidates: GitHub first, then ghproxy-style mirrors. */
function archiveDownloadCandidates(repo, branch, mirrors) {
  const githubUrl = `https://github.com/${repo}/archive/refs/heads/${encodeURIComponent(branch)}.zip`
  const candidates = [{ url: githubUrl, modes: null }]
  for (const proxy of mirrors.proxy) {
    candidates.push({ url: `${proxy}/${githubUrl}`, modes: [false, true] })
  }
  return candidates
}

/** Download the latest source archive, cascading GitHub → proxy mirrors. */
async function downloadLatestSource(repo, branch, config, destPath, onProgress) {
  const mirrors = mirrorConfig(config)
  const failures = []
  for (const candidate of archiveDownloadCandidates(repo, branch, mirrors)) {
    try {
      return await downloadFile(candidate.url, destPath, onProgress, candidate.modes)
    } catch (error) {
      failures.push(`${candidate.url}: ${errorMessage(error)}`)
    }
  }
  throw new Error(`所有下载源均不可用：${failures.slice(-3).join('；')}`)
}

/** Extract a zip archive into `destDir` and return the single top-level directory inside it. */
async function extractZip(zipPath, destDir) {
  await mkdir(destDir, { recursive: true })
  const result = await runProcess('tar', ['-xf', zipPath, '-C', destDir], {}, undefined)
  if (result.code !== 0) {
    throw new Error(`解压失败（tar 退出码 ${result.code}）：${lastLines(result.lines)}`)
  }
  const entries = await readdir(destDir, { withFileTypes: true })
  const dirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(destDir, entry.name))
  if (dirs.length !== 1) {
    throw new Error(`解压结果异常：预期单个顶层目录，实际 ${dirs.length} 个`)
  }
  return dirs[0]
}

/**
 * Replace every symbolic link under `root` with a real copy of its target.
 * tar preserves the repo's symlinks (CLAUDE.md → AGENTS.md, .claude/skills →
 * ../.agents/skills), and robocopy cannot copy them; dereferencing turns the
 * fresh source into plain files/directories first. Returns the number of
 * links expanded. Throws when a link cannot be resolved so a broken source
 * tree fails loudly before the overlay starts.
 */
async function dereferenceSymlinks(root) {
  const links = []
  const walk = async (dir) => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const abs = join(dir, entry.name)
      if (entry.isSymbolicLink()) {
        links.push(abs)
      } else if (entry.isDirectory()) {
        await walk(abs)
      }
    }
  }
  await walk(root)

  let expanded = 0
  for (const link of links) {
    const target = resolve(dirname(link), await readlink(link))
    await lstat(target)
    await rm(link, { recursive: true, force: true })
    await cp(target, link, { recursive: true, force: true })
    expanded += 1
  }

  if (expanded !== links.length) {
    throw new Error('解压后的源码中存在无法展开的符号链接，更新已中止')
  }
  return expanded
}

/** Overlay `sourceRoot` onto `installDir`, skipping every directory in `keepPaths`. */
async function overlayFiles(sourceRoot, installDir, keepPaths) {
  const args = [
    sourceRoot,
    installDir,
    '/E',
    '/MT:16',
    '/R:1',
    '/W:1',
    '/NFL',
    '/NDL',
    '/NJH',
    '/NJS',
    '/NP',
  ]
  for (const keep of keepPaths) args.push('/XD', keep)
  const result = await runProcess('robocopy', args, {}, undefined)
  if (result.code >= 8) {
    throw new Error(`覆盖文件失败（robocopy 退出码 ${result.code}）：${lastLines(result.lines)}`)
  }
  return result
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`
  return `${bytes} B`
}

/** Join the trailing output lines into one error string. */
function lastLines(lines, count = 6) {
  const tail = lines.slice(-count)
  return tail.length > 0 ? tail.join(' | ') : '无输出'
}

/**
 * Restart bootstrap: waits for the current dsh process to exit, then relaunches
 * `pnpm dsh web` from the harness root with output appended to the log file.
 */
function restartScriptSource() {
  if (process.platform === 'win32') {
    return [
      '@echo off',
      'setlocal',
      'set "TARGET_PID=%~1"',
      'set "INSTALL_DIR=%~2"',
      'set "PNPM=%~3"',
      'set "LOG=%~4"',
      ':wait',
      'tasklist /FI "PID eq %TARGET_PID%" 2>nul | findstr /i "%TARGET_PID%" >nul',
      'if not errorlevel 1 (',
      '  timeout /t 1 /nobreak >nul',
      '  goto wait',
      ')',
      'cd /d "%INSTALL_DIR%"',
      'echo [dsh-check-version] relaunch dsh web >> "%LOG%"',
      'call "%PNPM%" dsh web >> "%LOG%" 2>&1',
      '',
    ].join('\r\n')
  }
  return [
    '#!/bin/sh',
    'TARGET_PID="$1"',
    'INSTALL_DIR="$2"',
    'PNPM="$3"',
    'LOG="$4"',
    'while kill -0 "$TARGET_PID" 2>/dev/null; do sleep 1; done',
    'cd "$INSTALL_DIR" || exit 1',
    '{',
    '  echo "[dsh-check-version] relaunch dsh web"',
    '  "$PNPM" dsh web',
    '} >> "$LOG" 2>&1',
    '',
  ].join('\n')
}

/** Spawn a fully detached process that keeps running after this process exits. */
function spawnDetached(file, args) {
  const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true })
  child.unref()
  return child
}

/** Write one NDJSON event to the response, ignoring a closed socket. */
function sendEvent(res, payload) {
  if (res.destroyed || res.writableEnded) return
  try {
    res.write(JSON.stringify(payload) + '\n')
  } catch {
    // The client disconnected; the pipeline continues server-side.
  }
}

let updateRunning = false

/**
 * POST /api/dsh-check-version/update
 * Streams NDJSON events: step/progress for pipeline position, log for command
 * output, error for failures, done when restart is disabled, and restart just
 * before the process exits to relaunch the server.
 */
async function handleUpdate(ctx, config, req, res) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' })
    return
  }
  if (updateRunning) {
    sendJson(res, 409, { error: '已有更新任务在进行中，请等待完成' })
    return
  }
  updateRunning = true
  res.on('error', () => {})
  res.writeHead(200, {
    'content-type': 'application/x-ndjson; charset=utf-8',
    'cache-control': 'no-store',
  })
  const send = (payload) => sendEvent(res, payload)
  const fail = (message) => {
    send({ type: 'error', message })
    updateRunning = false
    try {
      res.end()
    } catch {
      // Already closed.
    }
  }

  let tempDir
  try {
    send({ type: 'step', id: 'preflight', message: '准备更新环境…', percent: 0 })
    const installDir = await findHarnessRoot(config)
    await access(installDir, fsConstants.W_OK)
    const keepPaths = await resolveKeepPaths(installDir, config)
    const pnpmCommand = await resolvePnpmCommand(config)
    const repo = config.repo ?? 'deepseek-ai/deepseek-harness'
    const branch = config.branch ?? 'master'

    tempDir = await mkdtemp(join(tmpdir(), 'dsh-update-'))
    const zipPath = join(tempDir, 'source.zip')
    const extractDir = join(tempDir, 'extract')
    await writeFile(
      join(tempDir, 'meta.json'),
      JSON.stringify({ installDir, keepPaths, pnpmCommand, startedAt: new Date().toISOString() }, null, 2),
    )

    send({ type: 'step', id: 'download', message: `下载 ${repo}@${branch} 源码…`, percent: 5 })
    let lastPercent = 0
    await downloadLatestSource(repo, branch, config, zipPath, (received, total) => {
      const percent = 5 + Math.round((received / total) * 55)
      if (percent !== lastPercent) {
        lastPercent = percent
        send({
          type: 'progress',
          id: 'download',
          percent,
          message: `下载中 ${formatBytes(received)} / ${formatBytes(total)}`,
        })
      }
    })
    send({ type: 'progress', id: 'download', percent: 60, message: '下载完成' })

    send({ type: 'step', id: 'extract', message: '解压源码…', percent: 62 })
    const sourceRoot = await extractZip(zipPath, extractDir)
    const expandedLinks = await dereferenceSymlinks(sourceRoot)
    send({
      type: 'progress',
      id: 'extract',
      percent: 68,
      message: `解压完成${expandedLinks > 0 ? `（展开 ${expandedLinks} 个符号链接）` : ''}`,
    })

    send({ type: 'step', id: 'overlay', message: '覆盖安装（保留本地目录）…', percent: 70 })
    await overlayFiles(sourceRoot, installDir, keepPaths)
    send({ type: 'progress', id: 'overlay', percent: 76, message: '文件已更新' })

    send({ type: 'step', id: 'install', message: '安装依赖（pnpm install）…', percent: 78 })
    const installResult = await runShell(
      `${quoteForCmd(pnpmCommand)} install`,
      installDir,
      (line) => send({ type: 'log', stream: 'install', line }),
    )
    if (installResult.code !== 0) {
      throw new Error(`pnpm install 失败（退出码 ${installResult.code}）：${lastLines(installResult.lines)}`)
    }
    send({ type: 'progress', id: 'install', percent: 88, message: '依赖安装完成' })

    send({ type: 'step', id: 'build', message: '构建（pnpm run build，可能需要几分钟）…', percent: 89 })
    const buildResult = await runShell(
      `${quoteForCmd(pnpmCommand)} run build`,
      installDir,
      (line) => send({ type: 'log', stream: 'build', line }),
    )
    if (buildResult.code !== 0) {
      throw new Error(`pnpm run build 失败（退出码 ${buildResult.code}）：${lastLines(buildResult.lines)}`)
    }
    send({ type: 'progress', id: 'build', percent: 97, message: '构建完成' })

    if (config.restart === false) {
      send({ type: 'done', message: '更新完成（未自动重启），请手动重启 dsh 服务' })
      updateRunning = false
      try {
        res.end()
      } catch {
        // Already closed.
      }
      return
    }

    send({ type: 'step', id: 'restart', message: '更新完成，正在重启服务…', percent: 99 })
    const logPath = join(tempDir, 'restart.log')
    const scriptPath = join(tempDir, process.platform === 'win32' ? 'restart.cmd' : 'restart.sh')
    await writeFile(scriptPath, restartScriptSource())
    const args = [scriptPath, String(process.pid), installDir, pnpmCommand, logPath]
    if (process.platform === 'win32') {
      spawnDetached('cmd.exe', ['/c', ...args])
    } else {
      spawnDetached('/bin/sh', args)
    }
    send({ type: 'restart', message: '服务即将重启，请稍候…', logPath })
    updateRunning = false
    setTimeout(() => process.exit(0), 800)
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error))
  }
}

/**
 * Plugin entry.
 * @param ctx - Cordis context.
 * @param config - optional user configuration from cordis.yml.
 */
export function apply(ctx, config = {}) {
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/dsh-check-version',
    handler: (req, res) => handleCheckVersion(ctx, config, req, res),
  }), 'dsh-check-version: route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/dsh-check-version/update',
    handler: (req, res) => handleUpdate(ctx, config, req, res),
  }), 'dsh-check-version: update route')
}

// Test seam: internals exported for the sandbox pipeline test only.
export {
  findHarnessRoot,
  resolveKeepPaths,
  downloadFile,
  downloadLatestSource,
  extractZip,
  dereferenceSymlinks,
  overlayFiles,
  resolvePnpmCommand,
  handleUpdate,
  fetchLatestVersion,
  fetchRawPackageVersion,
  mirrorConfig,
}
