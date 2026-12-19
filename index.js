/**
 * Host half of the dsh-restart-update bundle.
 *
 * Three jobs, all of them local:
 *   1. hourly npm+GitHub check for a newer `@deepseek-ai/dsh`, with the matching
 *      release notes prefetched for the dialog;
 *   2. restarting dsh web on request, from a transient systemd unit so the
 *      restart survives this process' own cgroup;
 *   3. updating the global npm install and restarting onto it.
 *
 * Every HTTP request goes to the registry or the GitHub API; nothing here calls
 * a model, writes to a session, or opens a turn.
 */
import { spawn } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { get as httpsGet } from 'node:https'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { readStateFile, writeStateFile } from './state-file.js'

const ROUTE = '/api/dsh-restart-update'
const PACKAGE = '@deepseek-ai/dsh'
const REPO = 'deepseek-ai/deepseek-harness'
const USER_AGENT = 'dsh-restart-update'

/** One check per hour, spread over a ten-minute window. */
const CHECK_INTERVAL_MS = 60 * 60 * 1000
const CHECK_JITTER_MS = 10 * 60 * 1000
/** Do not re-ask GitHub for the same missing notes more often than this. */
const NOTES_MIN_GAP_MS = 60 * 1000
/** How long the systemd path gets before the in-place respawn takes over. */
const SYSTEMD_GRACE_MS = 8000
/** A wedged install must not disable both buttons forever. */
const UPDATE_TIMEOUT_MS = 6 * 60 * 1000
/** Unit names come from /proc, but they still end up inside a shell string. */
const UNIT_PATTERN = /^[A-Za-z0-9@._:-]+$/

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
})

/* ------------------------------------------------------------------ semver */

function parseVersion(raw) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
    .exec(String(raw ?? '').trim())
  if (match === null) return undefined
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] === undefined ? [] : match[4].split('.'),
  }
}

function comparePre(a, b) {
  if (a.length === 0 && b.length === 0) return 0
  // A release outranks any prerelease of the same core version.
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const left = a[index]
    const right = b[index]
    if (left === undefined) return -1
    if (right === undefined) return 1
    const leftNumber = /^\d+$/.test(left)
    const rightNumber = /^\d+$/.test(right)
    if (leftNumber && rightNumber) {
      const delta = Number(left) - Number(right)
      if (delta !== 0) return delta < 0 ? -1 : 1
      continue
    }
    if (leftNumber !== rightNumber) return leftNumber ? -1 : 1
    if (left !== right) return left < right ? -1 : 1
  }
  return 0
}

function compareVersion(a, b) {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (left === undefined || right === undefined) return 0
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1
  }
  return comparePre(left.pre, right.pre)
}

/** Highest version in the packument, prereleases included. */
function pickLatest(versions) {
  let best
  for (const candidate of versions) {
    if (parseVersion(candidate) === undefined) continue
    if (best === undefined || compareVersion(candidate, best) > 0) best = candidate
  }
  return best
}

/* ------------------------------------------------------------------- http */

function httpsJson(url, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const request = httpsGet(url, {
      headers: {
        accept: 'application/json',
        'user-agent': USER_AGENT,
        ...extraHeaders,
      },
      timeout: 12000,
    }, (response) => {
      const status = response.statusCode ?? 0
      if (status >= 300 && status < 400 && typeof response.headers.location === 'string') {
        response.resume()
        httpsJson(new URL(response.headers.location, url).toString(), extraHeaders)
          .then(resolve, reject)
        return
      }
      let text = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { text += chunk })
      response.on('end', () => {
        if (status !== 200) {
          const error = new Error(`HTTP ${status}`)
          error.statusCode = status
          reject(error)
          return
        }
        try {
          resolve(JSON.parse(text))
        } catch (error) {
          reject(error)
        }
      })
    })
    request.on('timeout', () => { request.destroy(new Error('timed out')) })
    request.on('error', reject)
  })
}

/* ---------------------------------------------------------------- install */

/** Resolve symlinks; a missing path keeps its own spelling. */
function realPath(path) {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** Last lines of a log file, short enough to sit in a tooltip. */
function logTail(path) {
  try {
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n')
    return lines.slice(-2).join(' | ').slice(0, 300)
  } catch {
    return undefined
  }
}

/**
 * `.../node_modules/@deepseek-ai/dsh`, derived from the running script.
 *
 * Resolved: dsh is often launched through a symlink (`node-current`, `/usr/local/bin`),
 * while `npm prefix -g` reports the real directory. Comparing the two spellings would
 * reject an install that is in fact exactly the one running.
 */
function dshRoot() {
  const entry = process.argv[1]
  if (typeof entry !== 'string' || entry === '') return undefined
  const root = realPath(dirname(dirname(entry)))
  return root.endsWith(PACKAGE) ? root : undefined
}

function readInstalledVersion() {
  const root = dshRoot()
  if (root === undefined) return undefined
  try {
    return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
  } catch {
    return undefined
  }
}

function readPackageEngines(root) {
  try {
    return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).engines?.node
  } catch {
    return undefined
  }
}

/* --------------------------------------------------------------- preserve */

/** The user-slice systemd unit owning this process, when there is one. */
function owningUnit() {
  let text
  try {
    text = readFileSync('/proc/self/cgroup', 'utf8')
  } catch {
    return undefined
  }
  const lines = text.trim().split('\n')
  const line = lines.find(entry => entry.startsWith('0::')) ?? lines[0] ?? ''
  const separator = line.indexOf('::')
  if (separator === -1) return undefined
  const path = line.slice(separator + 2)
  if (!path.startsWith('/user.slice/')) return undefined
  const unit = path.slice(path.lastIndexOf('/') + 1)
  if (!unit.endsWith('.service')) return undefined
  return /^user@\d+\.service$/.test(unit) ? undefined : unit
}

/** Re-exec the current command line once this process has released the port. */
function restartInPlace(log) {
  const script = `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.2; done; sleep 0.6; exec "$0" "$@"`
  try {
    const child = spawn('sh', ['-c', script, process.execPath, ...process.argv.slice(1)], {
      detached: true, cwd: process.cwd(), env: process.env, stdio: 'ignore',
    })
    child.on('error', () => {})
    child.unref()
  } catch {}
  log('restarting this process in place')
  process.kill(process.pid, 'SIGTERM')
  setTimeout(() => { process.exit(0) }, 4000)
}

function scheduleRestart(log) {
  const unit = owningUnit()
  if (unit === undefined || !UNIT_PATTERN.test(unit)) {
    restartInPlace(log)
    return
  }
  let settled = false
  const fallback = () => {
    if (settled) return
    settled = true
    restartInPlace(log)
  }
  const name = `dsh-restart-update-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  try {
    const child = spawn('systemd-run', [
      '--user', '--no-block', '--collect', '--quiet', '--unit', name,
      '--description', 'dsh-restart-update: restart dsh web',
      'systemctl', '--user', 'restart', unit,
    ], { detached: true, env: process.env, stdio: 'ignore' })
    child.on('error', fallback)
    child.unref()
  } catch {
    fallback()
    return
  }
  log(`restart requested through ${unit}`)
  setTimeout(fallback, SYSTEMD_GRACE_MS)
}

/* ------------------------------------------------------------------ shell */

const shellQuote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`

function runOnce(command, args) {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let child
    try {
      child = spawn(command, args, { env: process.env })
    } catch (error) {
      resolve({ code: -1, stdout, stderr: String(error) })
      return
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    child.stderr?.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => { resolve({ code: -1, stdout, stderr: String(error) }) })
    child.on('close', (code) => { resolve({ code: code ?? -1, stdout, stderr }) })
  })
}

/* ------------------------------------------------------------------ state */

function createState(ctx) {
  const log = (message) => {
    try { ctx.logger?.info?.(`[dsh-restart-update] ${message}`) } catch {}
  }
  const root = dshRoot()
  const state = {
    log,
    root,
    installed: readInstalledVersion(),
    installedEngines: readPackageEngines(root),
    latest: undefined,
    latestEngines: undefined,
    versions: [],
    targetVersions: [],
    npmPublishedAt: undefined,
    publishedAt: undefined,
    updateAvailable: false,
    notesByVersion: {},
    notesStatus: 'idle',
    notesError: undefined,
    notesAttemptAt: 0,
    lastCheckAt: undefined,
    lastError: undefined,
    checking: false,
    updating: false,
    updateError: undefined,
    updateTarget: undefined,
    npmPrefix: undefined,
    sim: undefined,
  }
  restoreLastCheck(state)
  return state
}

/**
 * Seed the in-memory state from the last successful check so a restart does
 * not erase a known newer dsh. Only a persisted version that still beats the
 * installed one is restored — after a manual upgrade the row must go back to
 * "check for updates".
 */
function restoreLastCheck(state) {
  const saved = readStateFile()
  if (saved === undefined) return
  const latest = typeof saved.latest === 'string' ? saved.latest : undefined
  if (latest === undefined || parseVersion(latest) === undefined) return
  if (state.installed === undefined) return
  if (compareVersion(latest, state.installed) <= 0) return
  state.latest = latest
  state.npmPublishedAt = typeof saved.npmPublishedAt === 'string' ? saved.npmPublishedAt : undefined
  state.publishedAt = state.npmPublishedAt
  state.lastCheckAt = typeof saved.checkedAt === 'number' ? saved.checkedAt : undefined
  if (Array.isArray(saved.targetVersions)) {
    state.targetVersions = saved.targetVersions
      .filter((version) => typeof version === 'string'
        && parseVersion(version) !== undefined
        && compareVersion(version, state.installed) > 0
        && compareVersion(version, latest) <= 0)
      .sort((a, b) => compareVersion(b, a))
  }
  if (state.targetVersions.length === 0) state.targetVersions = [latest]
  if (Array.isArray(saved.notes)) {
    for (const item of saved.notes) {
      if (item === null || typeof item !== 'object') continue
      const version = typeof item.version === 'string' ? item.version : undefined
      if (version === undefined || parseVersion(version) === undefined) continue
      const body = typeof item.body === 'string' ? item.body : ''
      state.notesByVersion[version] = {
        version,
        body,
        publishedAt: typeof item.publishedAt === 'string' ? item.publishedAt : undefined,
        missing: item.missing === true || body === '',
      }
    }
  } else if (saved.notes !== undefined && typeof saved.notes?.version === 'string'
    && typeof saved.notes?.body === 'string') {
    state.notesByVersion[saved.notes.version] = {
      version: saved.notes.version,
      body: saved.notes.body,
      publishedAt: undefined,
      missing: saved.notes.body === '',
    }
  }
  state.updateAvailable = true
  refreshNotesStatus(state)
  state.log(`restored last check: installed ${state.installed}, latest ${latest}`)
}

/** Remember the current result, so the next process starts where this one left off. */
function rememberLastCheck(state) {
  if (state.sim !== undefined) return
  if (state.latest === undefined) return
  const notes = state.targetVersions
    .map((version) => state.notesByVersion[version])
    .filter((entry) => entry !== undefined)
  writeStateFile({
    latest: state.latest,
    installed: state.installed,
    npmPublishedAt: state.npmPublishedAt,
    checkedAt: state.lastCheckAt,
    targetVersions: state.targetVersions,
    notes,
  })
}

function parseReleaseTag(tag) {
  const raw = typeof tag === 'string' ? tag.trim() : ''
  if (raw === '') return undefined
  const candidate = raw.startsWith('dsh-v') ? raw.slice(5)
    : raw.startsWith('v') ? raw.slice(1) : raw
  return parseVersion(candidate) === undefined ? undefined : candidate
}

/** All versions that are newer than installed and no newer than latest, newest first. */
function computeTargetVersions(state, latest) {
  if (latest === undefined || parseVersion(latest) === undefined) return []
  const installed = state.installed
  if (installed === undefined) return [latest]
  if (compareVersion(latest, installed) <= 0) return []
  const versions = Array.isArray(state.versions) ? state.versions : []
  const targets = versions.filter((version) => version !== latest
    && parseVersion(version) !== undefined
    && compareVersion(version, installed) > 0
    && compareVersion(version, latest) <= 0)
  targets.push(latest)
  return targets.sort((a, b) => compareVersion(b, a))
}

function refreshNotesStatus(state) {
  const targets = state.targetVersions ?? []
  if (targets.length === 0) {
    state.notesStatus = 'idle'
    return
  }
  const entries = targets.map((version) => state.notesByVersion[version])
  if (entries.some((entry) => entry === undefined)) {
    state.notesStatus = 'loading'
    return
  }
  const missing = entries.filter((entry) => entry.missing === true || entry.body === '').length
  state.notesStatus = missing === 0 ? 'ok' : missing === targets.length ? 'missing' : 'partial'
}

async function fetchNotes(ctx, state, version) {
  for (const tag of [`dsh-v${version}`, `v${version}`, version]) {
    const url = `https://api.github.com/repos/${REPO}/releases/tags/${encodeURIComponent(tag)}`
    try {
      const release = await httpsJson(url, {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      })
      const body = typeof release.body === 'string' ? release.body.trim() : ''
      return { body, publishedAt: release.published_at ?? undefined }
    } catch (error) {
      if (error?.statusCode === 404) continue
      return { error: String(error?.message ?? error) }
    }
  }
  return { missing: true }
}

/**
 * One paginated release-list request covers a whole backfill. Asking per tag
 * would burn the unauthenticated GitHub budget once an install is a few
 * versions behind, so the list is shared by every target version.
 */
async function fetchNotesForTargets(targets) {
  const wanted = new Set(targets)
  const map = new Map()
  let page = 1
  while (wanted.size > 0 && page <= 10) {
    let releases
    try {
      releases = await httpsJson(
        `https://api.github.com/repos/${REPO}/releases?per_page=100&page=${page}`,
        {
          accept: 'application/vnd.github+json',
          'x-github-api-version': '2022-11-28',
        },
      )
    } catch (error) {
      return { error: String(error?.message ?? error), map }
    }
    if (!Array.isArray(releases)) return { error: 'unexpected release list response', map }
    for (const release of releases) {
      const version = parseReleaseTag(release?.tag_name)
      if (version === undefined || !wanted.has(version)) continue
      map.set(version, {
        body: typeof release?.body === 'string' ? release.body.trim() : '',
        publishedAt: typeof release?.published_at === 'string' ? release.published_at : undefined,
      })
      wanted.delete(version)
    }
    if (releases.length < 100) break
    page += 1
  }
  return { map }
}

async function ensureNotes(ctx, state) {
  const targets = state.targetVersions ?? []
  if (targets.length === 0) {
    state.notesStatus = 'idle'
    return
  }
  const pending = targets.filter((version) => {
    const entry = state.notesByVersion[version]
    return entry === undefined || entry.missing === true
  })
  if (pending.length === 0) {
    refreshNotesStatus(state)
    const latestEntry = state.notesByVersion[state.latest]
    if (latestEntry?.publishedAt !== undefined) state.publishedAt = latestEntry.publishedAt
    return
  }
  if (Date.now() - state.notesAttemptAt < NOTES_MIN_GAP_MS) return
  state.notesAttemptAt = Date.now()
  const result = await fetchNotesForTargets(pending)
  if (result.error !== undefined) {
    state.notesError = result.error
    state.notesStatus = 'error'
    return
  }
  for (const version of pending) {
    const found = result.map.get(version)
    if (found === undefined) {
      state.notesByVersion[version] = { version, body: '', publishedAt: undefined, missing: true }
    } else {
      state.notesByVersion[version] = {
        version,
        body: found.body,
        publishedAt: found.publishedAt,
        missing: found.body === '',
      }
    }
  }
  state.notesError = undefined
  refreshNotesStatus(state)
  const latestEntry = state.notesByVersion[state.latest]
  if (latestEntry?.publishedAt !== undefined) state.publishedAt = latestEntry.publishedAt
}

async function runCheck(ctx, state) {
  if (state.checking) return
  state.checking = true
  try {
    const packument = await httpsJson(`https://registry.npmjs.org/${PACKAGE}`)
    const versions = Object.keys(packument.versions ?? {}).filter((version) => parseVersion(version) !== undefined)
    const latest = pickLatest(versions)
    if (latest === undefined) throw new Error('registry carried no versions')
    state.versions = versions
    state.latest = latest
    state.latestEngines = packument.versions?.[latest]?.engines?.node
    state.npmPublishedAt = packument.time?.[latest]
    state.publishedAt = state.npmPublishedAt
    state.lastCheckAt = Date.now()
    state.lastError = undefined
    state.updateAvailable = state.installed !== undefined
      && compareVersion(latest, state.installed) > 0
    state.targetVersions = state.updateAvailable ? computeTargetVersions(state, latest) : []
    state.log(`checked: installed ${state.installed ?? '?'}, latest ${latest}`)
  } catch (error) {
    state.lastError = String(error?.message ?? error)
    state.log(`check failed: ${state.lastError}`)
  } finally {
    state.checking = false
  }
  // Runs on every tick, including ticks where the version did not move, so a
  // release published after the npm version is still picked up later.
  try {
    await ensureNotes(ctx, state)
  } catch (error) {
    state.notesError = String(error?.message ?? error)
  }
  rememberLastCheck(state)
}

/* ------------------------------------------------------------------ status */

function statusPayload(state) {
  const simulated = state.sim
  const latest = simulated?.latest ?? state.latest
  const updateAvailable = simulated === undefined ? state.updateAvailable : true
  const targets = simulated !== undefined
    ? (simulated.targetVersions ?? [])
    : (state.targetVersions ?? [])
  const notes = (() => {
    if (simulated !== undefined && state.simNotes !== undefined) return state.simNotes
    if (simulated !== undefined) return []
    return targets.map((version) => {
      const entry = state.notesByVersion[version]
      if (entry === undefined) return { version, missing: true }
      return { version, body: entry.body, publishedAt: entry.publishedAt, missing: entry.missing === true }
    })
  })()
  const notesStatus = simulated !== undefined
    ? (state.simNotesStatus ?? (notes.length === 0 ? 'idle' : 'ok'))
    : state.notesStatus
  const installed = state.installed
  const crossMinor = updateAvailable && installed !== undefined && latest !== undefined
    && (() => {
      const from = parseVersion(installed)
      const to = parseVersion(latest)
      return from !== undefined && to !== undefined
        && (from.major !== to.major || from.minor !== to.minor)
    })()
  const prerelease = (() => {
    const parsed = parseVersion(latest)
    if (parsed === undefined || parsed.pre.length === 0) return undefined
    return parsed.pre[0]
  })()
  const engineWarning = (() => {
    const wanted = state.latestEngines
    if (typeof wanted !== 'string' || wanted === '') return undefined
    const actual = process.versions.node
    const satisfies = wanted.split('||').some((range) => {
      const trimmed = range.trim()
      const minimum = /^\^(\d+)\.(\d+)\.(\d+)/.exec(trimmed)
      if (minimum !== null) {
        const [major, minor, patch] = actual.split('.').map(Number)
        const base = [Number(minimum[1]), Number(minimum[2]), Number(minimum[3])]
        if (major !== base[0]) return major > base[0]
        if (minor !== base[1]) return minor > base[1]
        return patch >= base[2]
      }
      const atLeast = /^>=(\d+)\.(\d+)\.(\d+)/.exec(trimmed)
      if (atLeast !== null) {
        const [major, minor, patch] = actual.split('.').map(Number)
        const base = [Number(atLeast[1]), Number(atLeast[2]), Number(atLeast[3])]
        if (major !== base[0]) return major > base[0]
        if (minor !== base[1]) return minor > base[1]
        return patch >= base[2]
      }
      return true
    })
    return satisfies ? undefined : { wanted, actual }
  })()

  return {
    pid: process.pid,
    installed,
    latest,
    updateAvailable,
    publishedAt: simulated?.publishedAt ?? state.publishedAt,
    notes,
    notesStatus,
    notesError: simulated !== undefined ? state.simNotesError : state.notesError,
    lastCheckAt: state.lastCheckAt,
    lastError: state.lastError,
    checking: state.checking,
    updating: state.updating,
    updateError: state.updateError,
    updateTarget: state.updateTarget,
    crossMinor,
    prerelease,
    engineWarning,
    strategy: owningUnit() === undefined ? 'in-place' : 'systemd',
    installKind: state.root === undefined ? 'unknown' : 'npm-global',
    // Authoritative across every workspace; the client map only knows the
    // sessions its own sidebar has listed.
    busy: state.agents === undefined
      ? undefined
      : state.agents.list().some((agent) => agent.status === 'running'),
    simulated: simulated !== undefined,
  }
}

/* ------------------------------------------------------------------ update */

async function startUpdate(ctx, state, target) {
  if (state.updating) return { ok: false, error: 'updating' }
  if (state.sim !== undefined) return { ok: false, error: 'simulated' }
  if (typeof target !== 'string' || parseVersion(target) === undefined) {
    return { ok: false, error: 'bad-version' }
  }
  const root = state.root
  if (root === undefined) return { ok: false, error: 'unknown-install' }
  if (state.npmPrefix === undefined) {
    const prefix = await runOnce('npm', ['prefix', '-g'])
    if (prefix.code !== 0) return { ok: false, error: 'unknown-install', detail: prefix.stderr.trim() }
    state.npmPrefix = prefix.stdout.trim()
  }
  const expected = realPath(join(state.npmPrefix, 'lib', 'node_modules', PACKAGE))
  if (root !== expected) {
    return {
      ok: false,
      error: 'not-npm-global',
      detail: `dsh runs from ${root}; npm -g resolves to ${expected}`,
      hint: `npm install -g ${PACKAGE}@${target}`,
    }
  }

  state.updating = true
  state.updateTarget = target
  state.updateError = undefined
  if (state.updateTimer !== undefined) clearTimeout(state.updateTimer)
  state.updateTimer = setTimeout(() => {
    if (!state.updating) return
    state.updating = false
    state.updateError = `npm install -g ${PACKAGE}@${target} did not finish in 6 minutes`
    state.log('update watchdog fired')
  }, UPDATE_TIMEOUT_MS)

  const logFile = join(homedir(), '.dsh', 'restart-button-update.log')
  try { mkdirSync(dirname(logFile), { recursive: true }) } catch {}
  const unit = owningUnit()

  if (unit !== undefined && !UNIT_PATTERN.test(unit)) {
    state.log(`refusing to use unit name ${JSON.stringify(unit)}; falling back to in-place`)
  }
  const restartViaUnit = unit !== undefined && UNIT_PATTERN.test(unit)

  // The install runs in a detached shell, not in a transient unit: a systemd unit
  // starts with the manager's environment, which knows nothing about the node and
  // npm that this dsh was started with, and `npm: not found` is the silent result.
  // Inheriting our environment and preferring the prefix we just measured keeps the
  // upgrade in the same installation.
  const prefixBin = join(state.npmPrefix, 'bin')
  const parts = (process.env.PATH ?? '').split(':').filter(Boolean)
  const env = {
    ...process.env,
    PATH: parts.includes(prefixBin) ? parts.join(':') : [prefixBin, ...parts].join(':'),
  }

  const install = `npm install -g ${PACKAGE}@${target} >> ${shellQuote(logFile)} 2>&1`
  const after = restartViaUnit
    ? `systemctl --user restart ${unit}`
    : `while kill -0 ${process.pid} 2>/dev/null; do sleep 0.2; done; sleep 0.6; exec "$0" "$@"`
  const script = `${install}; code=$?; if [ $code -eq 0 ]; then ${after}; fi; exit $code`

  try {
    const child = spawn('/bin/sh', ['-c', script, process.execPath, ...process.argv.slice(1)], {
      detached: true, cwd: process.cwd(), env, stdio: 'ignore',
    })
    child.on('error', (error) => {
      state.updating = false
      state.updateError = String(error)
    })
    child.on('exit', (code) => {
      if (code === 0 || !state.updating) return
      state.updating = false
      if (state.updateTimer !== undefined) clearTimeout(state.updateTimer)
      const tail = logTail(logFile)
      state.updateError = `npm install -g ${PACKAGE}@${target} exited ${code}`
        + (tail === undefined ? '' : `: ${tail}`)
      state.log(`update to ${target} failed with ${code}`)
    })
    child.unref()

    if (!restartViaUnit) {
      setTimeout(() => {
        try { process.kill(process.pid, 'SIGTERM') } catch {}
        setTimeout(() => { process.exit(0) }, 4000)
      }, 300)
    }
    state.log(`update to ${target} started ${restartViaUnit ? `through ${unit}` : 'in place'}`)
    return {
      ok: true,
      strategy: restartViaUnit ? 'systemd' : 'in-place',
      ...(restartViaUnit ? { unit } : {}),
      target,
      log: logFile,
    }
  } catch (error) {
    state.updating = false
    state.updateError = String(error)
    return { ok: false, error: 'spawn-failed', detail: String(error) }
  }
}

/* ------------------------------------------------------------------- mount */

export function apply(ctx) {
  const state = createState(ctx)

  ctx.inject(['connection', 'agents'], (host) => {
    state.agents = host.agents
    host.connection.fetch.register({
      path: ROUTE,
      methods: ['GET', 'POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        if (request.method === 'GET') return json(statusPayload(state))

        let body = {}
        try { body = await request.json() } catch {}
        const action = typeof body?.action === 'string' ? body.action : 'restart'

        if (action === 'check') {
          await runCheck(ctx, state)
          return json(statusPayload(state))
        }

        if (action === 'simulate') {
          if (body?.clear === true) {
            state.sim = undefined
            state.simNotes = undefined
          } else {
            const version = String(body?.latest ?? '')
            if (parseVersion(version) === undefined) return json({ ok: false, error: 'bad-version' }, 400)
            let targets = computeTargetVersions(state, version)
            if (targets.length === 0) targets = [version]
            state.sim = {
              latest: version,
              publishedAt: typeof body?.publishedAt === 'string' ? body.publishedAt : undefined,
              targetVersions: targets,
            }
            state.simNotes = []
            state.simNotesStatus = 'idle'
            state.simNotesError = undefined
            const from = typeof body?.notesFrom === 'string' ? body.notesFrom : undefined
            if (from !== undefined) {
              const result = await fetchNotes(ctx, state, from)
              if (result.body !== undefined) {
                state.simNotes = [{
                  version: from,
                  body: result.body,
                  publishedAt: result.publishedAt,
                  missing: result.body === '',
                }]
                state.simNotesStatus = result.body === '' ? 'missing' : 'ok'
              } else {
                state.simNotesStatus = result.missing === true ? 'missing' : 'error'
                state.simNotesError = result.error
              }
            } else {
              const result = await fetchNotesForTargets(targets)
              if (result.error !== undefined) {
                state.simNotesStatus = 'error'
                state.simNotesError = result.error
              } else {
                state.simNotes = targets.map((versionKey) => {
                  const found = result.map.get(versionKey)
                  return {
                    version: versionKey,
                    body: found?.body ?? '',
                    publishedAt: found?.publishedAt,
                    missing: found === undefined || found.body === '',
                  }
                })
                const missing = state.simNotes.filter((entry) => entry.missing === true).length
                state.simNotesStatus = missing === 0 ? 'ok' : missing === state.simNotes.length ? 'missing' : 'partial'
              }
            }
          }
          return json(statusPayload(state))
        }

        if (action === 'update') {
          const target = String(body?.version ?? state.latest ?? '')
          if (parseVersion(target) === undefined) return json({ ok: false, error: 'bad-version' }, 400)
          const result = await startUpdate(ctx, state, target)
          return json({ ...result, ...statusPayload(state) }, result.ok ? 202 : 409)
        }

        if (action !== 'restart') return json({ ok: false, error: 'unknown-action' }, 400)

        const dryRun = body?.dryRun === true
        const unit = owningUnit()
        if (dryRun) {
          return json({
            ok: true,
            pid: process.pid,
            strategy: unit === undefined ? 'in-place' : 'systemd',
            unit: unit ?? null,
          })
        }
        setTimeout(() => {
          try { scheduleRestart(state.log) } catch (error) { state.log(`restart failed: ${String(error)}`) }
        }, 150)
        return json({ ok: true, pid: process.pid }, 202)
      },
    })
  })

  // First check shortly after boot, then once an hour with jitter.
  ctx.effect(() => {
    let timer
    const tick = () => {
      void runCheck(ctx, state)
      timer = setTimeout(tick, CHECK_INTERVAL_MS + Math.random() * CHECK_JITTER_MS)
    }
    timer = setTimeout(tick, 12_000 + Math.random() * 20_000)
    return () => { clearTimeout(timer) }
  }, 'dsh-restart-update: hourly check')
}
