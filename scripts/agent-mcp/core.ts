import { createSign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export interface AgentMcpConfig {
  configDir: string;
  envPath: string;
  defaultRepoDir: string;
  dataAgentUrl: string;
  dataAgentToken: string;
  githubAppId: string;
  githubPemPath: string;
  githubRepo: string;
}

const DEFAULT_GITHUB_REPO = 'ysilvestrov/warsaw-beer-bot';
const AGENT_BRANCH_RE = /^(agy|claude)\/issue-[0-9]+-[a-z0-9-]+$/;
const WSL_PATH_RE = /^\/[a-zA-Z0-9._/-]+$/;

/** Parses KEY=VALUE lines from a dotenv file; returns an empty map when the file is absent. */
export function loadEnvFile(path: string): Record<string, string> {
  if (!existsSync(path)) return {};
  const result: Record<string, string> = {};
  for (const rawLine of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

/** Resolves MCP configuration from env + ~/.config/wbb/.env without hardcoding user paths. */
export function resolveConfig(
  env: Record<string, string | undefined> = process.env,
  homeDir: string = homedir(),
  cwd: string = process.cwd(),
): AgentMcpConfig {
  const configDir = env.WBB_CONFIG_DIR || join(homeDir, '.config', 'wbb');
  const envPath = env.WBB_ENV_FILE || join(configDir, '.env');
  const fileEnv = loadEnvFile(envPath);
  const pick = (key: string): string => fileEnv[key] || env[key] || '';

  return {
    configDir,
    envPath,
    defaultRepoDir: env.WBB_REPO_DIR || cwd,
    dataAgentUrl: pick('DATA_AGENT_PUBLIC_URL') || pick('DATA_AGENT_URL'),
    dataAgentToken: pick('DATA_AGENT_TOKEN'),
    githubAppId: pick('GITHUB_APP_ID'),
    githubPemPath: pick('GITHUB_APP_PRIVATE_KEY_PATH'),
    githubRepo: pick('GITHUB_REPO') || DEFAULT_GITHUB_REPO,
  };
}

/** Replaces any secret of at least 8 characters with [REDACTED]. */
export function redactSecrets(text: string, secrets: ReadonlyArray<string | undefined>): string {
  let out = String(text ?? '');
  for (const secret of secrets) {
    if (secret && secret.length >= 8) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}

export type GitHubMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

/**
 * Restricts GitHub App REST requests to the configured repository:
 * - GET is allowed anywhere under /repos/<owner>/<repo> (excluding traversal);
 * - write methods are allowed only on /issues* and /pulls* (excluding /pulls/<n>/merge and /git/*).
 */
export function isAllowedGitHubRequest(
  method: GitHubMethod,
  path: string,
  repo: string = DEFAULT_GITHUB_REPO,
): boolean {
  if (!path || !path.startsWith('/') || path.includes('\\')) return false;
  const qIndex = path.indexOf('?');
  const rawPathname = qIndex === -1 ? path : path.slice(0, qIndex);
  if (rawPathname.includes('//') || /%2e|%2f|%5c/i.test(rawPathname)) return false;

  let normalizedPath: string;
  try {
    const parsed = new URL(path, 'https://api.github.com');
    if (parsed.origin !== 'https://api.github.com') return false;
    normalizedPath = parsed.pathname;
  } catch {
    return false;
  }

  const segments = rawPathname.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.')) return false;

  const repoPrefix = `/repos/${repo}`;
  if (normalizedPath !== repoPrefix && !normalizedPath.startsWith(`${repoPrefix}/`)) return false;

  if (method === 'GET') return true;

  const rest = normalizedPath.slice(repoPrefix.length);
  if (rest === '/issues' || rest.startsWith('/issues/')) return true;
  if (rest === '/pulls') return true;
  if (rest.startsWith('/pulls/')) {
    return !/^\/pulls\/[^/]+\/merge(?:\/|$)/.test(rest);
  }
  return false;
}

/** Allows only agent branches matching ^(agy|claude)/issue-<N>-<slug>. */
export function isAllowedAgentBranch(branch: string): boolean {
  return AGENT_BRANCH_RE.test(branch);
}

/** Validates a local repo/worktree directory (Windows/POSIX) or a WSL /... path on Windows. */
export function assertSafeCwd(
  cwd: string | undefined,
  defaultRepoDir: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const raw = cwd || defaultRepoDir;
  if (raw.startsWith('/')) {
    if (!WSL_PATH_RE.test(raw) || raw.split('/').some((seg) => seg === '..')) {
      throw new Error(`Invalid WSL working directory: ${raw}`);
    }
    if (platform === 'win32') return raw;
  }
  const target = resolve(raw);
  if (!existsSync(target)) {
    throw new Error(`Working directory does not exist: ${target}`);
  }
  return target;
}

function base64Url(input: string): string {
  return Buffer.from(input).toString('base64url');
}

/** Signs a GitHub App RS256 JWT valid for 9 minutes (with -60s clock-skew margin). */
export function createAppJwt(
  appId: string,
  pem: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const header = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64Url(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: String(appId) }));
  const data = `${header}.${payload}`;
  const signature = createSign('RSA-SHA256').update(data).end().sign(pem, 'base64url');
  return `${data}.${signature}`;
}


/** Builds CLI arguments for `data-agent deployed`, requiring exactly one of `contains` or `sameCode`. */
export function buildDeployedArgs(contains?: string, sameCode?: string): string[] {
  if ((contains === undefined) === (sameCode === undefined)) {
    throw new Error('Provide exactly one of contains or sameCode');
  }
  return contains !== undefined ? ['deployed', '--contains', contains] : ['deployed', '--same-code', sameCode!];
}

/** Builds CLI arguments for `data-agent run-start`, pinning the caller agent to `agy`. */
export function buildRunStartArgs(): string[] {
  return ['run-start', '--agent', 'agy'];
}
