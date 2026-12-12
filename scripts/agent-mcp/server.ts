import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { DECISION_ID_RE } from '../../src/domain/decision-file';
import {
  assertSafeCwd,
  buildDeployedArgs,
  buildRunStartArgs,
  createAppJwt,
  isAllowedAgentBranch,
  isAllowedGitHubRequest,
  redactSecrets,
  resolveConfig,
  type AgentMcpConfig,
  type GitHubMethod,
} from './core';

const execFileAsync = promisify(execFile);

let cachedInstallId: number | null = null;
let cachedToken: { token: string; expiresAtMs: number } | null = null;

function redact(text: unknown, config: AgentMcpConfig, extraSecrets: ReadonlyArray<string | undefined> = []): string {
  const token = cachedToken?.token;
  const basic = token ? Buffer.from(`x-access-token:${token}`).toString('base64') : undefined;
  return redactSecrets(String(text ?? ''), [config.dataAgentToken, token, basic, ...extraSecrets]);
}

async function getInstallationToken(config: AgentMcpConfig): Promise<string> {
  if (cachedToken && Date.now() < cachedToken.expiresAtMs - 5 * 60 * 1000) {
    return cachedToken.token;
  }
  if (!config.githubAppId || !config.githubPemPath) {
    throw new Error(`Missing GITHUB_APP_ID or GITHUB_APP_PRIVATE_KEY_PATH (checked ${config.envPath})`);
  }
  if (!existsSync(config.githubPemPath)) {
    throw new Error(`GitHub App private key not found at ${config.githubPemPath}`);
  }
  const pem = readFileSync(config.githubPemPath, 'utf8');
  const jwt = createAppJwt(config.githubAppId, pem);
  const commonHeaders = {
    Authorization: `Bearer ${jwt}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'wbb-triage-fixer-mcp',
  };

  if (!cachedInstallId) {
    const instRes = await fetch(`https://api.github.com/repos/${config.githubRepo}/installation`, {
      headers: commonHeaders,
    });
    if (!instRes.ok) {
      throw new Error(`Failed to resolve GitHub App installation: ${instRes.status} ${await instRes.text()}`);
    }
    const instData = (await instRes.json()) as { id: number };
    cachedInstallId = instData.id;
  }

  const tokRes = await fetch(`https://api.github.com/app/installations/${cachedInstallId}/access_tokens`, {
    method: 'POST',
    headers: commonHeaders,
  });
  if (!tokRes.ok) {
    throw new Error(`Failed to create GitHub installation token: ${tokRes.status} ${await tokRes.text()}`);
  }
  const tokData = (await tokRes.json()) as { token: string; expires_at: string };
  cachedToken = {
    token: tokData.token,
    expiresAtMs: Date.parse(tokData.expires_at),
  };
  return cachedToken.token;
}

async function runTsxScript(
  entryArgs: string[],
  cwd: string | undefined,
  extraEnv: Record<string, string> = {},
  timeoutMs = 15 * 60 * 1000,
) {
  const config = resolveConfig();
  const workDir = assertSafeCwd(cwd, config.defaultRepoDir);
  const isWsl = process.platform === 'win32' && workDir.startsWith('/');
  if (isWsl) {
    const wslEnvNames = ['NODE_USE_ENV_PROXY/u', ...Object.keys(extraEnv).map((k) => `${k}/u`)].join(':');
    try {
      const { stdout, stderr } = await execFileAsync(
        'wsl.exe',
        ['--cd', workDir, 'node', 'node_modules/tsx/dist/cli.mjs', ...entryArgs],
        {
          env: { ...process.env, NODE_USE_ENV_PROXY: '1', ...extraEnv, WSLENV: wslEnvNames },
          timeout: timeoutMs,
          maxBuffer: 10 * 1024 * 1024,
          windowsHide: true,
        },
      );
      return { exitCode: 0, stdout: redact(stdout, config), stderr: redact(stderr, config) };
    } catch (err: unknown) {
      const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
      return {
        exitCode: typeof e.code === 'number' ? e.code : 1,
        stdout: redact(e.stdout || '', config),
        stderr: redact(e.stderr || e.message || '', config),
      };
    }
  }

  const tsxCli = resolve(workDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
  if (!existsSync(tsxCli)) {
    throw new Error(`tsx not found at ${tsxCli} (run npm ci in ${workDir})`);
  }
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [tsxCli, ...entryArgs], {
      cwd: workDir,
      env: { ...process.env, NODE_USE_ENV_PROXY: '1', ...extraEnv },
      timeout: timeoutMs,
      maxBuffer: 10 * 1024 * 1024,
      windowsHide: true,
    });
    return { exitCode: 0, stdout: redact(stdout, config), stderr: redact(stderr, config) };
  } catch (err: unknown) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    return {
      exitCode: typeof e.code === 'number' ? e.code : 1,
      stdout: redact(e.stdout || '', config),
      stderr: redact(e.stderr || e.message || '', config),
    };
  }
}

async function runDataAgent(args: string[], cwd?: string) {
  const config = resolveConfig();
  if (!config.dataAgentUrl || !config.dataAgentToken) {
    throw new Error(`Missing DATA_AGENT_PUBLIC_URL or DATA_AGENT_TOKEN in ${config.envPath}`);
  }
  return runTsxScript(['scripts/data-agent-client/cli.ts', ...args], cwd, {
    DATA_AGENT_URL: config.dataAgentUrl,
    DATA_AGENT_TOKEN: config.dataAgentToken,
  });
}

function textResult(payload: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2) }],
    isError,
  };
}

const server = new McpServer({
  name: 'wbb-agent',
  version: '1.0.0',
});

server.tool(
  'data_agent_snapshot',
  'Download a sanitized SQLite snapshot from wbb-data-agent via A2A',
  {
    out: z.string().describe('Output path for the unpacked SQLite snapshot'),
    cwd: z.string().optional().describe('Repo or worktree path (defaults to WBB_REPO_DIR or cwd)'),
  },
  async ({ out, cwd }) => {
    const res = await runDataAgent(['snapshot', '--out', out], cwd);
    return textResult(res, res.exitCode !== 0);
  },
);

server.tool(
  'data_agent_search',
  'Run Untappd beer search via wbb-data-agent A2A',
  {
    query: z.string().min(1).max(200),
    cwd: z.string().optional(),
  },
  async ({ query, cwd }) => {
    const res = await runDataAgent(['search', '--query', query], cwd);
    return textResult(res, res.exitCode !== 0);
  },
);

server.tool(
  'data_agent_hydrate',
  'Hydrate 1..50 Untappd beer IDs via wbb-data-agent A2A',
  {
    bids: z.array(z.number().int().positive()).min(1).max(50),
    cwd: z.string().optional(),
  },
  async ({ bids, cwd }) => {
    const res = await runDataAgent(['hydrate', '--bids', bids.join(',')], cwd);
    return textResult(res, res.exitCode !== 0);
  },
);

server.tool(
  'data_agent_adjudicate',
  'Probe orphan issue rows on production data via wbb-data-agent A2A',
  {
    issue: z.number().int().positive(),
    limit: z.number().int().positive().max(200).optional(),
    afterBeerId: z.number().int().nonnegative().optional(),
    cwd: z.string().optional(),
  },
  async ({ issue, limit, afterBeerId, cwd }) => {
    const args = ['adjudicate', '--issue', String(issue)];
    if (limit !== undefined) args.push('--limit', String(limit));
    if (afterBeerId !== undefined) args.push('--after-beer-id', String(afterBeerId));
    const res = await runDataAgent(args, cwd);
    return textResult(res, res.exitCode !== 0);
  },
);

server.tool(
  'data_agent_closeout',
  'Read-only closeout check for an orphan-triage issue via wbb-data-agent A2A',
  {
    issue: z.number().int().positive(),
    cwd: z.string().optional(),
  },
  async ({ issue, cwd }) => {
    const res = await runDataAgent(['closeout', '--issue', String(issue)], cwd);
    return textResult(res, res.exitCode !== 0);
  },
);

server.tool(
  'data_agent_apply',
  'Apply stored adjudication verdicts on wbb-data-agent via A2A',
  {
    verdictId: z.string().min(1),
    cwd: z.string().optional(),
  },
  async ({ verdictId, cwd }) => {
    const res = await runDataAgent(['apply', '--verdict', verdictId], cwd);
    return textResult(res, res.exitCode !== 0);
  },
);

server.tool(
  'data_agent_decide',
  'Execute a merged decision file on wbb-data-agent via A2A',
  {
    id: z.string().regex(DECISION_ID_RE),
    cwd: z.string().optional(),
  },
  async ({ id, cwd }) => {
    const res = await runDataAgent(['decide', '--id', id], cwd);
    return textResult(res, res.exitCode !== 0);
  },
);

server.tool(
  'data_agent_deployed',
  'Check whether wbb-data-agent is running a settled revision containing or matching commit sha',
  {
    contains: z.string().regex(/^[0-9a-f]{40}$/).optional(),
    sameCode: z.string().regex(/^[0-9a-f]{40}$/).optional(),
    cwd: z.string().optional(),
  },
  async ({ contains, sameCode, cwd }) => {
    let args: string[];
    try {
      args = buildDeployedArgs(contains, sameCode);
    } catch (err: unknown) {
      return textResult(err instanceof Error ? err.message : String(err), true);
    }
    const res = await runDataAgent(args, cwd);
    return textResult(res, res.exitCode !== 0);
  },
);

server.tool(
  'run_start',
  'Mark the start of an AGY run in agent_runs via wbb-data-agent A2A',
  {
    cwd: z.string().optional().describe('Repo or worktree path (defaults to WBB_REPO_DIR or cwd)'),
  },
  async ({ cwd }) => {
    const res = await runDataAgent(buildRunStartArgs(), cwd);
    return textResult(res, res.exitCode !== 0);
  },
);

server.tool(
  'wbb_replay_issue',
  'Run replay:issue in a repo/worktree with DATA_AGENT_URL and DATA_AGENT_TOKEN injected only into the child process',
  {
    args: z.array(z.string()).describe('Arguments passed to replay:issue'),
    cwd: z.string().optional(),
  },
  async ({ args, cwd }) => {
    const config = resolveConfig();
    if (!config.dataAgentUrl || !config.dataAgentToken) {
      throw new Error(`Missing DATA_AGENT_PUBLIC_URL or DATA_AGENT_TOKEN in ${config.envPath}`);
    }
    const res = await runTsxScript(['scripts/replay/cli.ts', 'issue', ...args], cwd, {
      DATA_AGENT_URL: config.dataAgentUrl,
      DATA_AGENT_TOKEN: config.dataAgentToken,
    });
    return textResult(res, res.exitCode !== 0);
  },
);

server.tool(
  'github_app_request',
  'Make an authenticated GitHub REST API request as the configured GitHub App (scoped to issues/pulls)',
  {
    method: z.enum(['GET', 'POST', 'PATCH', 'PUT', 'DELETE']),
    path: z.string().describe('API path under /repos/<owner>/<repo>'),
    body: z.unknown().optional(),
  },
  async ({ method, path, body }) => {
    const config = resolveConfig();
    if (!isAllowedGitHubRequest(method as GitHubMethod, path, config.githubRepo)) {
      return textResult(`Refusing disallowed GitHub request: ${method} ${path}`, true);
    }
    const token = await getInstallationToken(config);
    const res = await fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'wbb-triage-fixer-mcp',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* plain text */
    }
    return textResult({ status: res.status, data: parsed }, !res.ok);
  },
);

server.tool(
  'github_app_git_push',
  'Push a local agent branch to origin using a short-lived GitHub App installation token',
  {
    cwd: z.string().describe('Repo or worktree path'),
    branch: z.string().regex(/^(agy|claude)\/issue-[0-9]+-[a-z0-9-]+$/),
    forceWithLease: z.boolean().optional(),
  },
  async ({ cwd, branch, forceWithLease }) => {
    if (!isAllowedAgentBranch(branch)) {
      return textResult(`Refusing disallowed branch: ${branch}`, true);
    }
    const config = resolveConfig();
    const workDir = assertSafeCwd(cwd, config.defaultRepoDir);
    const token = await getInstallationToken(config);
    const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
    const gitArgs = ['push', ...(forceWithLease ? ['--force-with-lease'] : []), 'origin', branch];
    const gitEnv = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'http.https://github.com/.extraHeader',
      GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
    };
    const isWsl = process.platform === 'win32' && workDir.startsWith('/');
    try {
      const { stdout, stderr } = isWsl
        ? await execFileAsync('wsl.exe', ['--cd', workDir, 'git', ...gitArgs], {
            env: {
              ...process.env,
              ...gitEnv,
              WSLENV: 'GIT_CONFIG_COUNT/u:GIT_CONFIG_KEY_0/u:GIT_CONFIG_VALUE_0/u',
            },
            timeout: 120 * 1000,
            windowsHide: true,
          })
        : await execFileAsync('git', gitArgs, {
            cwd: workDir,
            env: { ...process.env, ...gitEnv },
            timeout: 120 * 1000,
            windowsHide: true,
          });
      return textResult({
        exitCode: 0,
        stdout: redact(stdout, config, [token, basic]),
        stderr: redact(stderr, config, [token, basic]),
      });
    } catch (err: unknown) {
      const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
      return textResult(
        {
          exitCode: typeof e.code === 'number' ? e.code : 1,
          stdout: redact(e.stdout || '', config, [token, basic]),
          stderr: redact(e.stderr || e.message || '', config, [token, basic]),
        },
        true,
      );
    }
  },
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

