import { createServer, type Server } from 'node:http';
import type pino from 'pino';
import { openReadOnlyDb } from './db';
import type { DataAgentEnv } from './env';
import { createDataAgentApp } from './server';
import { snapshotSkill, sweepSnapshotDir } from './skills/snapshot-skill';

export interface DataAgentHandle {
  server: Server;
  close: () => Promise<void>;
}

// Resolves only once the socket is really listening and rejects on a listen error. Express 5's
// `app.listen(cb)` hands a listen error to the same callback as success, which let the service
// log "listening" over an EADDRINUSE and exit 0.
export async function startDataAgent(env: DataAgentEnv, log: pino.Logger): Promise<DataAgentHandle> {
  // Fail at startup, not at the first skill, when the database is missing or unreadable. The
  // service keeps no handle of its own: each long build opens its own connection.
  openReadOnlyDb(env.DATABASE_PATH).close();
  const openSource = () => openReadOnlyDb(env.DATABASE_PATH);
  // A build interrupted by a crash or a kill leaves its raw database and temp files behind.
  const swept = sweepSnapshotDir(env.DATA_AGENT_STATE_DIR);
  if (swept.length > 0) log.warn({ swept }, 'data-agent: removed snapshot leftovers');
  // The production skill list: the only place skills are added.
  const skills = [
    snapshotSkill({ openSource, stateDir: env.DATA_AGENT_STATE_DIR, publicUrl: env.DATA_AGENT_PUBLIC_URL }),
  ];
  const app = createDataAgentApp({
    token: env.DATA_AGENT_TOKEN, publicUrl: env.DATA_AGENT_PUBLIC_URL,
    stateDir: env.DATA_AGENT_STATE_DIR, log, skills,
  });
  const server = createServer(app);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(env.DATA_AGENT_PORT, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  });
  log.info({ port: env.DATA_AGENT_PORT }, 'data-agent listening');
  return {
    server,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((err) => { if (err) reject(err); else resolve(); });
    }),
  };
}
