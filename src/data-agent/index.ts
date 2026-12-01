import pino from 'pino';
import { loadDataAgentEnv } from './env';
import { startDataAgent } from './start';

const env = loadDataAgentEnv();
const log = pino({ level: env.LOG_LEVEL });

startDataAgent(env, log).then(
  (agent) => {
    const stop = () => { agent.close().then(() => process.exit(0), () => process.exit(1)); };
    process.on('SIGTERM', stop);
    process.on('SIGINT', stop);
  },
  (err: unknown) => {
    // A non-zero exit is what lets systemd's Restart=on-failure see the outage.
    log.fatal({ err }, 'data-agent: failed to start');
    process.exit(1);
  },
);
