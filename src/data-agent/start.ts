import { createServer, type Server } from 'node:http';
import type pino from 'pino';
import { openReadOnlyDb } from './db';
import type { DataAgentEnv } from './env';
import { createDataAgentApp } from './server';
import { snapshotSkill } from './skills/snapshot-skill';

export interface DataAgentHandle {
  server: Server;
  close: () => Promise<void>;
}

// Resolves only once the socket is really listening and rejects on a listen error (closing the
// DB it opened). Express 5's `app.listen(cb)` hands a listen error to the same callback as
// success, which let the service log "listening" over an EADDRINUSE and exit 0.
export async function startDataAgent(env: DataAgentEnv, log: pino.Logger): Promise<DataAgentHandle> {
  const db = openReadOnlyDb(env.DATABASE_PATH);
  // The production skill list: the only place skills are added.
  const skills = [
    snapshotSkill({ db, stateDir: env.DATA_AGENT_STATE_DIR, publicUrl: env.DATA_AGENT_PUBLIC_URL }),
  ];
  const app = createDataAgentApp({
    token: env.DATA_AGENT_TOKEN, publicUrl: env.DATA_AGENT_PUBLIC_URL,
    stateDir: env.DATA_AGENT_STATE_DIR, log, skills,
  });
  const server = createServer(app);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(env.DATA_AGENT_PORT, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
  } catch (err) {
    db.close();
    throw err;
  }
  log.info({ port: env.DATA_AGENT_PORT }, 'data-agent listening');
  return {
    server,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((err) => {
        db.close();
        if (err) reject(err); else resolve();
      });
    }),
  };
}
