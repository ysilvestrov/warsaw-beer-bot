import pino from 'pino';
import { loadDataAgentEnv } from './env';
import { distDirOf, readDeployedRevision } from '../release/deployed-revision';
import { startDataAgent } from './start';

const env = loadDataAgentEnv();
const log = pino({ level: env.LOG_LEVEL });

// dist/data-agent/index.js -> dist/REVISION, written by deploy.sh. Read once: a process that was not
// restarted keeps naming the code it actually runs.
const revision = readDeployedRevision(distDirOf(__dirname));
log.info({ revision }, 'data-agent: code revision');

startDataAgent(env, log, revision).then(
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
