// Old plugin versions, removed once nothing has them open. Claude Code keeps
// every version it installs in its plugin cache and removes none, and each one
// held ~2.2 GB once the server's packages were in: the laptop's disk ran down to
// 1.8 GB free (seen). install.ts runs this after a version's first install.
//
// Only in a version directory of Claude Code's plugin cache, never in a
// checkout, and only versions older than this one: a newer one may be being
// installed. A version stays while any process has a file under it open, maps
// one, runs from it or sits in it (a server and its sidecar map the version they
// started from), or while a live session's marker in its `.in_use` says so.
//
// install.ts imports this before the install, so it imports nothing the
// install brings.

import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'

export type Pruned = { removed: string[]; kept: string[] }

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:[-+][\w.-]+)?$/u
const CACHE_SEGMENT = `${sep}plugins${sep}cache${sep}`
// Claude Code's own markers: a file per session using the version, `{"pid":…}`.
const IN_USE = '.in_use'
const MARKER_PROCESS = /"pid"\s*:\s*(\d+)/u
// /proc/<pid>/maps: address, perms, offset, device, inode, then the path.
const MAPS_PATH = /^\S+\s+\S+\s+\S+\s+\S+\s+\S+\s+(\/.*)$/u
const DELETED = ' (deleted)'

function versionParts(name: string) {
  const match = VERSION.exec(name)

  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined
}

function isOlder(name: string, current: readonly number[]) {
  const parts = versionParts(name)

  if (!parts) {
    return false
  }

  for (const [index, part] of parts.entries()) {
    const other = current[index] ?? 0

    if (part !== other) {
      return part < other
    }
  }

  return false
}

function attempt<Value>(read: () => Value, fallback: Value) {
  try {
    return read()
  } catch {
    return fallback
  }
}

// What a process has open, maps, runs or sits in. Another user's processes,
// and ones that ended meanwhile, read as nothing.
function openPaths(processId: string) {
  const base = join('/proc', processId)
  const links = [
    'cwd',
    'exe',
    ...attempt(() => readdirSync(join(base, 'fd')).map((fd) => join('fd', fd)), []),
  ]
  const linked = links.map((link) => attempt(() => readlinkSync(join(base, link)), ''))
  const mapped = attempt(() => readFileSync(join(base, 'maps'), 'utf8'), '')
    .split('\n')
    .map((line) => MAPS_PATH.exec(line)?.[1] ?? '')

  return [...linked, ...mapped]
    .filter((path) => path.startsWith('/'))
    .map((path) => (path.endsWith(DELETED) ? path.slice(0, -DELETED.length) : path))
}

function isRunning(processId: number) {
  return attempt(() => lstatSync(join('/proc', String(processId))).isDirectory(), false)
}

function liveMarker(directory: string) {
  const markers = attempt(() => readdirSync(join(directory, IN_USE)), [])

  return markers.find((marker) => {
    const owner = MARKER_PROCESS.exec(
      attempt(() => readFileSync(join(directory, IN_USE, marker), 'utf8'), ''),
    )?.[1]

    return owner !== undefined && isRunning(Number(owner))
  })
}

function isUnder(path: string, directory: string) {
  return path === directory || path.startsWith(`${directory}${sep}`)
}

// Which of `directories` some process holds, and one that holds each.
function holders(directories: readonly string[]) {
  const held = new Map<string, string>()
  const processIds = readdirSync('/proc').filter((entry) => /^\d+$/u.test(entry))

  for (const processId of processIds) {
    if (held.size === directories.length) {
      break
    }

    for (const path of openPaths(processId)) {
      const directory = directories.find((candidate) => isUnder(path, candidate))

      if (directory !== undefined && !held.has(directory)) {
        held.set(directory, `pid ${processId} has ${path} open`)
      }
    }
  }

  return held
}

// The directory holding the plugin's versions and this one's number, when
// `pluginRoot` is a version directory in Claude Code's plugin cache.
export function cachedVersion(pluginRoot: string) {
  const root = attempt(() => realpathSync(pluginRoot), '')
  const current = versionParts(basename(root))

  if (!root.includes(CACHE_SEGMENT) || !current) {
    return undefined
  }

  return { versions: dirname(root), current }
}

// Removes the versions older than `pluginRoot`'s that nothing holds. Never
// throws: a prune that fails leaves the versions where they are.
export function pruneOldVersions(
  pluginRoot: string,
  log: (line: string) => void = (line) => process.stderr.write(`codemode: ${line}\n`),
): Pruned {
  const pruned: Pruned = { removed: [], kept: [] }

  try {
    const cached = cachedVersion(pluginRoot)

    if (!cached) {
      return pruned
    }

    const { versions, current } = cached
    // lstat: a link is never a version directory, so nothing outside is reached.
    const older = readdirSync(versions)
      .filter((name) => isOlder(name, current))
      .map((name) => join(versions, name))
      .filter((path) => attempt(() => lstatSync(path).isDirectory(), false))
    const held = holders(older)

    for (const directory of older) {
      const marker = liveMarker(directory)
      const holder =
        held.get(directory) ?? (marker === undefined ? undefined : `session ${marker} uses it`)

      if (holder !== undefined) {
        pruned.kept.push(directory)
        log(`kept ${directory}: ${holder}`)
        continue
      }

      try {
        rmSync(directory, { recursive: true, force: true })
        pruned.removed.push(directory)
        log(`removed ${directory}`)
      } catch (cause) {
        pruned.kept.push(directory)
        log(`could not remove ${directory}: ${String(cause)}`)
      }
    }
  } catch (cause) {
    log(`pruning old versions failed: ${String(cause)}`)
  }

  return pruned
}
