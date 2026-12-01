import pino from 'pino';
import { loadDataAgentEnv } from './env';
import { openReadOnlyDb } from './db';
import { createDataAgentApp } from './server';

const env = loadDataAgentEnv();
const log = pino({ level: env.LOG_LEVEL });
const db = openReadOnlyDb(env.DATABASE_PATH);
const app = createDataAgentApp({
  db, token: env.DATA_AGENT_TOKEN, publicUrl: env.DATA_AGENT_PUBLIC_URL,
  stateDir: env.DATA_AGENT_STATE_DIR, log,
});
const server = app.listen(env.DATA_AGENT_PORT, '127.0.0.1', () => {
  log.info({ port: env.DATA_AGENT_PORT }, 'data-agent listening');
});
const stop = () => { server.close(() => { db.close(); process.exit(0); }); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
