// The host functions a program reaches `tools`, the shorthands and `keep`
// through, and the tickets its tool calls wait on.
//
// Secure Exec fails any one host call past 30 s, whatever its limits say
// (measured), so a tool call hands the program a ticket, and the program waits
// on it in rounds shorter than that.

import { resolve } from 'node:path'
import { z } from 'zod'
import { type CatalogEntry, currentToolInputTypes, searchCatalog } from './catalog.ts'
import { guestApi } from './guest.ts'
import { type JsonValue, type ZoomRegion, zoomRegionSchema } from './image.ts'
import { callTool, type ToolInput, toolInputSchema, zoomFile } from './relay.ts'
import { settledWithin } from './waiting.ts'
import {
  type EditRequest,
  editFile,
  editRequestSchema,
  type ReadRequest,
  readRequestSchema,
  readText,
  runShell,
  type ShellRequest,
  shellRequestSchema,
  type WriteRequest,
  writeFile,
  writeRequestSchema,
} from './shorthands.ts'

// A run still going, as `tools.runs()` lists it.
export type RunningRun = { id: string; seconds: number; code: string }

// What the host functions need of the server's runs.
export type RunLookup = {
  catalogOf: (runId: string) => readonly CatalogEntry[]
  // The session's directory, where the run's relative paths start.
  cwdOf: (runId: string) => string
  stopRun: (runId: string, reason: string) => boolean
  running: () => RunningRun[]
}

// A started tool call or zoom, settled with its value or why it failed.
type Settled = { done: true; value: JsonValue } | { done: true; error: string }

type Ticket = { runId: string; settled: Promise<Settled> }

const HOST_WAIT_MS = Number(Bun.env['CODEMODE_HOST_WAIT_MS'] ?? 20_000)

const tickets = new Map<string, Ticket>()
// `keep`'s values by key, here on the host so they outlive a replaced VM, and
// a VM shut down while idle.
const kept = new Map<string, JsonValue>()
const jsonValueSchema = z.json()

// The program's globals, from guest.ts's source, bound to its run.
export function guestPrelude(runId: string) {
  return `const { tools, $, read, write, edit, keep } = (${guestApi.toString()})(${JSON.stringify(runId)});`
}

// The `codemode` group each VM is made with.
export function hostFunctions(runs: RunLookup) {
  return {
    codemode: {
      call: {
        inputSchema: z
          .object({ runId: z.string(), name: z.string(), input: toolInputSchema })
          .describe('Start one tool call; wait on its ticket.'),
        execute: ({ runId, name, input }: { runId: string; name: string; input: ToolInput }) =>
          issueTicket(runId, () => callTool(runId, name, input)),
      },
      zoom: {
        inputSchema: z
          .object({ runId: z.string(), filePath: z.string(), region: zoomRegionSchema })
          .describe('Start zooming into part of an image file; wait on its ticket.'),
        execute: ({
          runId,
          filePath,
          region,
        }: {
          runId: string
          filePath: string
          region: ZoomRegion
        }) =>
          issueTicket(runId, () => zoomFile(runId, resolve(runs.cwdOf(runId), filePath), region)),
      },
      shell: {
        inputSchema: shellRequestSchema.describe('Start a `$` command; wait on its ticket.'),
        execute: (request: ShellRequest) =>
          issueTicket(request.runId, () => runShell(request, runs.cwdOf(request.runId))),
      },
      read: {
        inputSchema: readRequestSchema.describe("Start reading a file's text; wait on its ticket."),
        execute: (request: ReadRequest) =>
          issueTicket(request.runId, () => readText(request, runs.cwdOf(request.runId))),
      },
      write: {
        inputSchema: writeRequestSchema.describe('Start writing a file; wait on its ticket.'),
        execute: (request: WriteRequest) =>
          issueTicket(request.runId, () => writeFile(request, runs.cwdOf(request.runId))),
      },
      edit: {
        inputSchema: editRequestSchema.describe('Start editing a file; wait on its ticket.'),
        execute: (request: EditRequest) =>
          issueTicket(request.runId, () => editFile(request, runs.cwdOf(request.runId))),
      },
      wait: {
        inputSchema: z
          .object({ ticket: z.string() })
          .describe('Wait a while on a started call: done with its value or error, or not yet.'),
        execute: ({ ticket }: { ticket: string }) => waitOnTicket(ticket),
      },
      search: {
        inputSchema: z
          .object({ runId: z.string(), query: z.string() })
          .describe('Find tools by words in their name or description.'),
        execute: async ({ runId, query }: { runId: string; query: string }) =>
          searchCatalog(runs.catalogOf(runId), await currentToolInputTypes(), query),
      },
      runs: {
        inputSchema: z.object({}).describe('The runs still going.'),
        execute: () => runs.running(),
      },
      stopRun: {
        inputSchema: z.object({ runId: z.string() }).describe('Stop another run.'),
        execute: ({ runId }: { runId: string }) => runs.stopRun(runId, 'another run stopped it'),
      },
      keepGet: {
        inputSchema: z.object({ key: z.string() }).describe('A kept value.'),
        execute: ({ key }: { key: string }) => ({
          found: kept.has(key),
          value: kept.get(key) ?? null,
        }),
      },
      keepSet: {
        inputSchema: z
          .object({ key: z.string(), json: z.string() })
          .describe('Keep a value, sent as JSON text, for later runs.'),
        execute: ({ key, json }: { key: string; json: string }) => {
          kept.set(key, jsonValueSchema.parse(JSON.parse(json)))

          return null
        },
      },
      keepDelete: {
        inputSchema: z.object({ key: z.string() }).describe('Forget a kept value.'),
        execute: ({ key }: { key: string }) => kept.delete(key),
      },
    },
  }
}

export function forgetTickets(runId: string) {
  for (const [ticket, issued] of tickets) {
    if (issued.runId === runId) {
      tickets.delete(ticket)
    }
  }
}

function issueTicket(runId: string, work: () => Promise<JsonValue>) {
  const ticket = crypto.randomUUID()
  const settled = (async (): Promise<Settled> => {
    try {
      return { done: true, value: await work() }
    } catch (cause) {
      return { done: true, error: cause instanceof Error ? cause.message : String(cause) }
    }
  })()
  tickets.set(ticket, { runId, settled })

  return { ticket }
}

async function waitOnTicket(ticket: string) {
  const issued = tickets.get(ticket)

  if (issued === undefined) {
    return { done: true, error: `no tool call ${ticket}` } satisfies Settled
  }

  const round = await settledWithin(issued.settled, HOST_WAIT_MS)

  if (round !== undefined) {
    tickets.delete(ticket)
  }

  return round ?? { done: false }
}
