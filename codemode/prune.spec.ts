import { afterEach, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pruneOldVersions } from './prune.ts'

// The repo's own tmp/, gitignored: fixtures stay off /tmp, which may be
// another filesystem than the cache's.
const fixturesBase = join(import.meta.dir, '..', 'tmp')
const directories: string[] = []
const holders: Bun.Subprocess[] = []

function fixture(...segments: string[]) {
  mkdirSync(fixturesBase, { recursive: true })
  const base = mkdtempSync(join(fixturesBase, 'prune-'))
  directories.push(base)
  const versions = join(base, ...segments)
  mkdirSync(versions, { recursive: true })

  return { base, versions }
}

// A version directory as Claude Code leaves it, with a server file in it.
function version(versions: string, name: string) {
  const root = join(versions, name)
  mkdirSync(join(root, 'codemode', 'node_modules'), { recursive: true })
  writeFileSync(join(root, 'codemode', 'server.ts'), '')

  return root
}

function quiet() {}

// A process that keeps `file` open until the spec ends.
async function holdOpen(file: string) {
  const holder = Bun.spawn(['sh', '-c', 'exec 3<"$1"; echo held; exec sleep 60', 'sh', file], {
    stdout: 'pipe',
  })
  holders.push(holder)
  const reader = holder.stdout.getReader()
  await reader.read()
  reader.releaseLock()

  return holder
}

afterEach(() => {
  for (const holder of holders.splice(0)) {
    holder.kill('SIGKILL')
  }

  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('older versions nothing holds are removed; held, current, newer and linked ones stay', async () => {
  const { base, versions } = fixture('plugins', 'cache', 'claude-codemode', 'codemode')
  const unused = version(versions, '0.3.1')
  const openFile = version(versions, '0.3.2')
  const sessionMarker = version(versions, '0.3.3')
  const goneSession = version(versions, '0.3.4')
  const current = version(versions, '0.3.8')
  const newer = version(versions, '0.4.0')
  // Old versions linking out, and a link standing as a version: what they
  // point at is never touched.
  const outside = join(base, 'outside')
  mkdirSync(outside)
  writeFileSync(join(outside, 'keep.txt'), 'kept')
  symlinkSync(outside, join(unused, 'codemode', 'node_modules', 'linked'))
  symlinkSync(outside, join(versions, '0.2.0'))
  await holdOpen(join(openFile, 'codemode', 'server.ts'))
  mkdirSync(join(sessionMarker, '.in_use'))
  writeFileSync(
    join(sessionMarker, '.in_use', String(process.pid)),
    JSON.stringify({ pid: process.pid }),
  )
  const gone = Bun.spawn(['true'])
  await gone.exited
  mkdirSync(join(goneSession, '.in_use'))
  writeFileSync(join(goneSession, '.in_use', String(gone.pid)), JSON.stringify({ pid: gone.pid }))
  const lines: string[] = []

  const pruned = pruneOldVersions(current, (line) => {
    lines.push(line)
  })

  expect(pruned.removed.toSorted()).toEqual([unused, goneSession])
  expect(pruned.kept.toSorted()).toEqual([openFile, sessionMarker])
  expect(existsSync(unused)).toBe(false)
  expect(existsSync(goneSession)).toBe(false)
  expect([openFile, sessionMarker, current, newer].every((path) => existsSync(path))).toBe(true)
  expect(existsSync(join(versions, '0.2.0'))).toBe(true)
  expect(existsSync(join(outside, 'keep.txt'))).toBe(true)
  expect(lines).toContain(`removed ${unused}`)
  expect(lines.some((line) => line.startsWith(`kept ${openFile}: pid `))).toBe(true)
})

test('a version some process sits in stays', () => {
  const { versions } = fixture('plugins', 'cache', 'claude-codemode', 'codemode')
  const old = version(versions, '0.3.1')
  const current = version(versions, '0.3.2')
  const sitter = Bun.spawn(['sleep', '60'], { cwd: join(old, 'codemode') })
  holders.push(sitter)

  expect(pruneOldVersions(current, quiet)).toEqual({ removed: [], kept: [old] })
  expect(existsSync(old)).toBe(true)
})

test('outside a plugin cache, as in a checkout, nothing is pruned', () => {
  const { versions } = fixture('projects', 'codemode')
  const old = version(versions, '0.3.1')
  const current = version(versions, '0.3.2')

  expect(pruneOldVersions(current, quiet)).toEqual({ removed: [], kept: [] })
  expect(pruneOldVersions(join(import.meta.dir, '..'), quiet)).toEqual({ removed: [], kept: [] })
  expect(existsSync(old)).toBe(true)
})
