import express from 'express';
import { randomUUID } from 'node:crypto';
import { createReadStream, fstatSync } from 'node:fs';
import type pino from 'pino';
import { AGENT_CARD_PATH, Role, TaskState, type AgentCard } from '@a2a-js/sdk';
import {
  AgentEvent, DefaultRequestHandler,
  type AgentExecutor, type ExecutionEventBus, type RequestContext,
} from '@a2a-js/sdk/server';
import { UserBuilder, agentCardHandler, jsonRpcHandler, restHandler } from '@a2a-js/sdk/server/express';
import { isAuthorized } from './auth';
import type { DeployedRevision } from '../release/deployed-revision';
import { refusalText } from './skills/refusal';
import { createSkillRegistry, type SkillDef } from './skills/registry';
import { snapshotFilePath } from './skills/snapshot-skill';
import { createBoundedTaskStore } from './task-store';

/** How long a finished task stays readable, and how many tasks the service holds at most. */
export const TASK_TTL_MS = 15 * 60 * 1000;
export const MAX_TASKS = 500;

export interface DataAgentDeps {
  token: string;
  publicUrl: string;
  stateDir: string;
  log: pino.Logger;
  /** The commit this process's dist/ was built from, or null. Public, like the repository: /healthz names it. */
  revision: DeployedRevision;
  /** Monotonic milliseconds; `/healthz` reports the whole seconds since the app was created. Test seam: production uses `performance.now`. */
  now?: () => number;
  /** The whole skill set; start.ts assembles the production list. No request can add one. */
  // `any`: see createSkillRegistry — differently typed skills share no narrower type.
  skills: SkillDef<any>[];
  /** Test seam: production keeps TASK_TTL_MS and MAX_TASKS. */
  taskLimits?: { ttlMs: number; maxTasks: number };
}

/** The uptime clock: monotonic, so a wall-clock step (NTP, a manual set) cannot move the uptime. */
export const monotonicNow = (): number => performance.now();

export function createDataAgentApp(deps: DataAgentDeps): express.Express {
  const now = deps.now ?? monotonicNow;
  const startedAt = now();
  const registry = createSkillRegistry(deps.skills, { log: deps.log });

  const card: AgentCard = {
    name: 'wbb-data-agent',
    description: 'Warsaw Beer Bot: deterministic data-side agent (no LLM). Named operations only.',
    version: '1.0.0',
    provider: undefined,
    supportedInterfaces: [
      { url: `${deps.publicUrl}/a2a/jsonrpc`, protocolBinding: 'JSONRPC', protocolVersion: '1.0', tenant: '' },
      { url: `${deps.publicUrl}/a2a/rest`, protocolBinding: 'HTTP+JSON', protocolVersion: '1.0', tenant: '' },
    ],
    capabilities: { streaming: true, pushNotifications: false, extensions: [] },
    securitySchemes: {
      bearer: { scheme: { $case: 'httpAuthSecurityScheme', value: { description: 'static token', scheme: 'Bearer', bearerFormat: '' } } },
    },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
    defaultInputModes: ['application/json'],
    defaultOutputModes: ['application/json', 'application/gzip'],
    skills: registry.ids().map((id) => ({
      id, name: id, description: `{"skill":"${id}"}`, tags: [], examples: [], inputModes: [], outputModes: [],
      securityRequirements: [],
    })),
    signatures: [],
  };

  const status = (ctx: RequestContext, state: TaskState, text: string) =>
    AgentEvent.statusUpdate({
      taskId: ctx.taskId, contextId: ctx.contextId, metadata: undefined,
      status: {
        state, timestamp: new Date().toISOString(),
        message: {
          messageId: randomUUID(), contextId: ctx.contextId, taskId: ctx.taskId, role: Role.ROLE_AGENT,
          parts: [{ content: { $case: 'text', value: text }, metadata: undefined, filename: '', mediaType: 'text/plain' }],
          metadata: undefined, extensions: [], referenceTaskIds: [],
        },
      },
    });

  const executor: AgentExecutor = {
    async execute(ctx: RequestContext, bus: ExecutionEventBus): Promise<void> {
      const part = ctx.userMessage.parts.find((p) => p.content?.$case === 'data');
      const request = (part?.content?.value ?? {}) as Record<string, unknown>;
      bus.publish(AgentEvent.task({
        id: ctx.taskId, contextId: ctx.contextId,
        status: { state: TaskState.TASK_STATE_SUBMITTED, message: undefined, timestamp: new Date().toISOString() },
        artifacts: [], history: [], metadata: undefined,
      }));
      // Texts sent back never echo the caller's input: `skillId` is one of our own keys, and a
      // refusal text is built from the closed reason list.
      let skillId: string | undefined;
      try {
        const outcome = await registry.dispatch(request, { log: deps.log }, {
          onStart: (id) => {
            skillId = id;
            bus.publish(status(ctx, TaskState.TASK_STATE_WORKING, 'started'));
          },
        });
        if (outcome.kind === 'unknown') {
          bus.publish(status(ctx, TaskState.TASK_STATE_REJECTED, 'unknown skill'));
        } else if (outcome.kind === 'refused') {
          bus.publish(status(ctx, TaskState.TASK_STATE_REJECTED, refusalText(outcome.reason)));
        } else {
          bus.publish(AgentEvent.artifactUpdate({
            taskId: ctx.taskId, contextId: ctx.contextId, append: false, lastChunk: true, metadata: undefined,
            artifact: { artifactId: randomUUID(), name: skillId ?? '', description: '', parts: outcome.parts, metadata: undefined, extensions: [] },
          }));
          bus.publish(status(ctx, TaskState.TASK_STATE_COMPLETED, 'done'));
        }
      } catch (err) {
        // The error itself (paths, SQL) stays in the log; the caller gets a fixed text. Only `run`
        // throws, and `onStart` has named the skill by then.
        deps.log.error({ err, skill: skillId }, 'data-agent: skill failed');
        bus.publish(status(ctx, TaskState.TASK_STATE_FAILED, `skill failed: ${skillId ?? 'unknown'}`));
      }
      bus.finished();
    },
    async cancelTask(): Promise<void> {},
  };

  // A caller polling a task that was evicted gets the SDK's own "task not found".
  const taskStore = createBoundedTaskStore(deps.taskLimits ?? { ttlMs: TASK_TTL_MS, maxTasks: MAX_TASKS });
  const handler = new DefaultRequestHandler(card, taskStore, executor);
  const app = express();
  app.disable('x-powered-by');
  const auth: express.RequestHandler = (req, res, next) => {
    if (!isAuthorized(req.headers.authorization, deps.token)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };
  app.get('/healthz', (_req, res) => { res.set('Cache-Control', 'no-store'); res.json({ ok: true, revision: deps.revision, uptimeSeconds: Math.floor((now() - startedAt) / 1000) }); });
  app.use(`/${AGENT_CARD_PATH}`, agentCardHandler({ agentCardProvider: handler }));
  // Everything below this line, known path or not, any method, needs the token: route-param
  // decoding and routing errors must never produce an answer for an unauthenticated caller.
  app.use(auth);
  app.get('/files/snapshots/:id', (req, res) => {
    const path = snapshotFilePath(deps.stateDir, String(req.params.id));
    if (!path) { res.status(404).json({ error: 'not found' }); return; }
    // Streamed by hand, not res.sendFile: `send` refuses any path with a dot-directory segment
    // (dotfiles: 'ignore'), so a state dir under e.g. `.claude/` answered 404. The path is already
    // fully resolved by snapshotFilePath (UUID, fixed directory, fixed suffix).
    const stream = createReadStream(path);
    // The stream lives exactly as long as the response: `pipe` never destroys its source, so a
    // client that disconnects (before or after `open`) would otherwise leak the descriptor.
    res.once('close', () => stream.destroy());
    const fail = (err: unknown) => {
      stream.destroy();
      deps.log.error({ err, id: req.params.id }, 'data-agent: snapshot read failed');
      if (res.headersSent) { res.destroy(); return; }
      res.removeHeader('content-type');
      res.removeHeader('content-length');
      res.status(500).json({ error: 'read failed' });
    };
    stream.once('error', fail);
    stream.once('open', (fd) => {
      let size: number;
      try { size = fstatSync(fd).size; } catch (err) { fail(err); return; }
      res.status(200).set({ 'content-type': 'application/gzip', 'content-length': String(size) });
      stream.pipe(res);
    });
  });
  app.use('/a2a/jsonrpc', jsonRpcHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication }));
  app.use('/a2a/rest', restHandler({ requestHandler: handler, userBuilder: UserBuilder.noAuthentication }));
  app.use((_req, res) => { res.status(404).json({ error: 'not found' }); });
  // Fixed JSON only: Express's default handler prints the stack with absolute install paths.
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    deps.log.error({ err }, 'data-agent: request failed');
    if (res.headersSent) { res.destroy(); return; }
    const e = err as { status?: unknown; statusCode?: unknown } | null;
    const code = [e?.status, e?.statusCode].find((c) => typeof c === 'number' && c >= 400 && c < 500);
    if (code !== undefined) { res.status(400).json({ error: 'bad request' }); return; }
    res.status(500).json({ error: 'internal error' });
  });
  return app;
}
