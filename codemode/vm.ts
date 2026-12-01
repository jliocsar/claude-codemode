// The Secure Exec VM the programs run in, side by side: made on the first run,
// made again when it fails or its sidecar grows, and shut down with its sidecar
// when no run came for a while. Its host functions are in host-functions.ts.
//
// Runs evaluate in pooled contexts (context-pool.ts).

import { type Context, createVm, shutdown, type Vm } from 'secure-exec'
import { hostFunctions, type RunLookup } from './host-functions.ts'
import { sidecarProcess } from './sidecar-memory.ts'

export type VmGeneration = { vm: Vm; generation: number; idleContexts: Context[] }

const VM_DISPOSE_WAIT_MS = 5_000
// A sidecar holding more than this is made again once no run is going.
const SIDECAR_RECYCLE_BYTES = Number(Bun.env['CODEMODE_SIDECAR_RECYCLE_MB'] ?? 1024) * 1024 * 1024
// No run for this long shuts the VM and its sidecar down, and the next run
// makes them again; 0 keeps them for the server's life. An idle sidecar held
// ~200 MB for days, most of it swapped out (seen across 9 sessions).
const SIDECAR_IDLE_MS = Number(Bun.env['CODEMODE_SIDECAR_IDLE_MS'] ?? 600_000)

// A day: no limit in practice, and inside every timer's range. A run never
// times out; the plugin moves a long one to the background instead.
export const NO_LIMIT_MS = 86_400_000

// The VM runs use now, made on first use, and after an idle shutdown once
// that shutdown is done. A VM that could not be made is tried again by the
// next run.
export function vmInUse(runs: RunLookup) {
  if (current === undefined) {
    const building = startVmAfter(stopping, runs)
    current = building
    void forgetFailedBuild(building)
  }

  return current
}

async function forgetFailedBuild(building: Promise<VmGeneration>) {
  try {
    await building
  } catch {
    if (current === building) {
      current = undefined
    }
  }
}

// Arms the idle shutdown once no run is going, SIDECAR_IDLE_MS from now. A
// run that starts before it fires keeps the VM; its end arms it again.
export function scheduleIdleShutdown(runs: RunLookup) {
  clearTimeout(idleTimer)

  if (SIDECAR_IDLE_MS > 0 && runs.running().length === 0) {
    idleTimer = setTimeout(() => void shutDownIdleVm(runs), SIDECAR_IDLE_MS)
  }
}

// Disposes the VM, if one was made, when the server stops.
export async function stopVm() {
  clearTimeout(idleTimer)
  const last = current
  current = undefined
  await stopping
  const vmUsed = await last?.catch(() => undefined)

  if (vmUsed !== undefined) {
    await disposeVm(vmUsed)
  }
}

// Replaces a VM that failed, once however many runs saw it fail. A VM that
// cannot be made again ends the server, and the plugin starts a new one.
export async function replaceVm(failed: VmGeneration, runs: RunLookup) {
  if ((await vmInUse(runs)).generation !== failed.generation) {
    return
  }

  await renewVm(failed, runs)
}

// Makes the VM again in a new sidecar when the sidecar holds more than
// SIDECAR_RECYCLE_BYTES, and only while no run is going: a run's evaluate and
// its tool calls' tickets would go with the old one. `keep` and the runs live
// here on the host, so they stay.
export async function recycleLargeSidecar(runs: RunLookup) {
  const checked = current

  if (checked === undefined || runs.running().length > 0) {
    return
  }

  const [vmUsed, sidecar] = await Promise.all([checked, sidecarProcess()])
  const heldBytes = sidecar?.heldBytes

  // Checked again after the wait, with nothing awaited before renewing: a run
  // that started meanwhile keeps the VM, and another recycle already made one.
  if (
    heldBytes === undefined ||
    heldBytes < SIDECAR_RECYCLE_BYTES ||
    runs.running().length > 0 ||
    current !== checked
  ) {
    return
  }

  await renewVm(vmUsed, runs)
}

// The VM and its sidecar shut down the way a recycle does, and nothing made in
// their place: `current` is cleared at once, so a run that starts meanwhile
// waits for the shutdown in vmInUse, then makes a new one. Never while a run is
// going, and checked with nothing awaited before `current` is cleared.
async function shutDownIdleVm(runs: RunLookup) {
  const idle = current

  if (idle === undefined || runs.running().length > 0) {
    return
  }

  current = undefined
  const done = (async () => {
    // A VM that failed to be made has nothing to dispose.
    const vmUsed = await idle.catch(() => undefined)

    if (vmUsed !== undefined) {
      await Promise.race([disposeVm(vmUsed), Bun.sleep(VM_DISPOSE_WAIT_MS)])
    }

    await shutdown().catch(() => undefined)
  })()
  stopping = done
  await done

  if (stopping === done) {
    stopping = undefined
  }
}

async function startVmAfter(shuttingDown: Promise<void> | undefined, runs: RunLookup) {
  await shuttingDown

  return startVm(runs)
}

// The next VM, in a new sidecar. `current` points at it at once, so a run
// that starts meanwhile waits for it rather than taking the old one.
async function renewVm(old: VmGeneration, runs: RunLookup) {
  current = (async () => {
    await Promise.race([disposeVm(old), Bun.sleep(VM_DISPOSE_WAIT_MS)])
    await shutdown().catch(() => undefined)

    return startVm(runs)
  })()

  try {
    await current
  } catch (cause) {
    process.stderr.write(`codemode: the VM could not be made again: ${String(cause)}\n`)
    process.exit(1)
  }
}

// Contexts first: a VM disposed with one still open logs a forced finalize
// (measured).
export async function disposeVm(vmUsed: VmGeneration) {
  const idle = vmUsed.idleContexts.splice(0)
  await Promise.all(idle.map((context) => context.dispose().catch(() => undefined)))
  await vmUsed.vm.dispose().catch(() => undefined)
}

async function startVm(runs: RunLookup): Promise<VmGeneration> {
  generations += 1
  const generation = generations
  const vm = await createVm({
    hostFunctions: hostFunctions(runs),
    limits: {
      hostFunctions: { defaultTimeoutMs: NO_LIMIT_MS, maxTimeoutMs: NO_LIMIT_MS },
      jsRuntime: { cpuTimeLimitMs: NO_LIMIT_MS, wallClockLimitMs: NO_LIMIT_MS },
    },
  })

  return { vm, generation, idleContexts: [] }
}

let current: Promise<VmGeneration> | undefined
// An idle shutdown still going: the next VM is made once it is done.
let stopping: Promise<void> | undefined
let idleTimer: ReturnType<typeof setTimeout> | undefined
// VMs made so far, each one's generation: replaceVm tells them apart by it.
let generations = 0
