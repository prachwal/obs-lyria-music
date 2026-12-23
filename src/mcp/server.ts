import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { isAppError } from '../core/errors.js';
import type { MusicService } from '../core/service.js';
import type { PlaybackPort } from '../core/types.js';

export function createMcpServer(deps: { service: MusicService; playback: PlaybackPort }): McpServer {
  const { service, playback } = deps;
  const server = new McpServer({
    name: 'obs-lyria-music',
    version: '0.1.0'
  });

  const jsonResult = (data: unknown, isError = false) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    isError
  });

  const runTool = async (fn: () => Promise<unknown>) => {
    const correlationId = randomUUID().slice(0, 8);
    try {
      const result = await fn();
      return jsonResult({ correlationId, ok: true, data: result });
    } catch (error) {
      const code = isAppError(error) ? error.code : 'PROVIDER_ERROR';
      const message = error instanceof Error ? error.message : String(error);
      return jsonResult({ correlationId, ok: false, errorCode: code, message }, true);
    }
  };

  server.tool('music_health', 'Return service, OBS, overlay, and billing guard health status', {}, async () =>
    runTool(async () => service.getHealth())
  );

  server.tool('music_queue', 'List active and queued music jobs', {}, async () =>
    runTool(async () => ({ items: service.getQueue() }))
  );

  server.tool(
    'music_job',
    'Get detailed status and audit trail events for a job',
    { id: z.string().min(1) },
    async ({ id }) =>
      runTool(async () => {
        const result = service.getJob(id);
        if (!result) throw new Error(`Job not found: ${id}`);
        return result;
      })
  );

  server.tool(
    'music_generate',
    'Enqueue a song or instrumental generation (live=false by default; enforces BillingGuard)',
    {
      prompt: z.string().min(1).max(1000),
      mode: z.enum(['vocal', 'instrumental']).default('vocal'),
      live: z.boolean().default(false)
    },
    async ({ prompt, mode, live }) =>
      runTool(async () => {
        const res = await service.enqueueGeneration({
          source: 'mcp',
          actorId: 'mcp-operator',
          roles: ['broadcaster'],
          prompt,
          mode,
          live
        });
        const generated = res.job ? await service.processNextGeneration(res.job.id) : null;
        return { enqueue: res, job: generated ?? res.job };
      })
  );

  server.tool(
    'music_play',
    'Start playback of a READY job in OBS',
    { jobId: z.string().min(1) },
    async ({ jobId }) => runTool(async () => service.playJob(jobId))
  );

  server.tool('music_skip', 'Skip the currently playing track', {}, async () =>
    runTool(async () => service.skip('mcp-operator'))
  );

  server.tool('music_stop', 'Panic stop playback and pause the queue', {}, async () =>
    runTool(async () => service.stop('mcp-operator'))
  );

  server.tool('music_resume', 'Resume playback after pause/stop', {}, async () =>
    runTool(async () => service.resume('mcp-operator'))
  );

  server.tool('obs_status', 'Inspect local OBS WebSocket 5 and AI Music source status', {}, async () =>
    runTool(async () => playback.getStatus())
  );

  server.tool('music_budget', 'Inspect daily and monthly budget reservations (UTC)', {}, async () =>
    runTool(async () => service.getBudgetSummary())
  );

  server.tool(
    'music_uncertain',
    'List unresolved UNCERTAIN budget reservations blocking live generation',
    {},
    async () =>
      runTool(async () => ({
        probeState: service.getProbeState(),
        liveLockReason: service.getLiveLockReason(),
        items: service.getUncertainReservations()
      }))
  );

  server.tool(
    'music_reconcile',
    'Clear live generation lock and optionally resolve an UNCERTAIN reservation after Cloud Billing check',
    {
      confirmReconciled: z.literal(true),
      nextProbeState: z.enum(['VERIFIED', 'FIRST_PROBE_PENDING']).default('VERIFIED'),
      resolveJobId: z.string().min(1).optional(),
      resolution: z.enum(['SPENT', 'RELEASED']).optional(),
      note: z.string().max(300).optional()
    },
    async ({ nextProbeState, resolveJobId, resolution, note }) =>
      runTool(async () => {
        const resolveJob =
          resolveJobId && resolution ? { jobId: resolveJobId, resolution } : undefined;
        const outcome = service.reconcileLiveLock('mcp-operator', nextProbeState, note, resolveJob);
        const health = await service.getHealth();
        return { outcome, health };
      })
  );

  server.tool(
    'music_workers',
    'Inspect active generation workers, fencing tokens, and OBS playback lease owner/expiry',
    {},
    async () => runTool(async () => service.getActiveWorkers())
  );

  server.tool(
    'music_integrity',
    'Verify READY audio file integrity (existence + SHA-256) and unresolved UNCERTAIN reservations',
    {},
    async () => runTool(async () => service.checkIntegrity())
  );

  server.tool(
    'music_recovery',
    'Inspect recovery diagnostics and optionally execute idempotent recovery',
    { run: z.boolean().default(false) },
    async ({ run }) =>
      runTool(async () => {
        const recovered = run ? service.recoverAfterRestart() : null;
        return { diagnostics: service.getRecoveryDiagnostics(), recovered };
      })
  );

  return server;
}

export async function startMcpStdioServer(deps: {
  service: MusicService;
  playback: PlaybackPort;
}): Promise<void> {
  const server = createMcpServer(deps);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
