import { generateKeyPairSync, createVerify } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  assertSafeCwd,
  buildDeployedArgs,
  buildRunStartArgs,
  createAppJwt,
  isAllowedAgentBranch,
  isAllowedGitHubRequest,
  loadEnvFile,
  redactSecrets,
  resolveConfig,
} from './core';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-agent-mcp-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('loadEnvFile', () => {
  test('returns empty object when file does not exist', () => {
    expect(loadEnvFile(join(tmpdir(), 'nonexistent-wbb-env-file'))).toEqual({});
  });

  test('parses KEY=VALUE, strips quotes, skips comments and blank lines', () => {
    const dir = makeTempDir();
    const file = join(dir, '.env');
    writeFileSync(
      file,
      [
        '# comment',
        '',
        'DATA_AGENT_PUBLIC_URL="https://example.test"',
        "DATA_AGENT_TOKEN='secret-token-12345'",
        'GITHUB_APP_ID=6045812',
      ].join('\n'),
    );
    expect(loadEnvFile(file)).toEqual({
      DATA_AGENT_PUBLIC_URL: 'https://example.test',
      DATA_AGENT_TOKEN: 'secret-token-12345',
      GITHUB_APP_ID: '6045812',
    });
  });
});

describe('resolveConfig', () => {
  test('uses WBB_CONFIG_DIR and DATA_AGENT_PUBLIC_URL with DATA_AGENT_URL fallback', () => {
    const dir = makeTempDir();
    writeFileSync(
      join(dir, '.env'),
      'DATA_AGENT_PUBLIC_URL=https://agent.example\nDATA_AGENT_TOKEN=tok-12345678\n',
    );
    const cfg = resolveConfig({ WBB_CONFIG_DIR: dir, WBB_REPO_DIR: '/repo' }, '/home/alice', '/fallback');
    expect(cfg.configDir).toBe(dir);
    expect(cfg.defaultRepoDir).toBe('/repo');
    expect(cfg.dataAgentUrl).toBe('https://agent.example');
    expect(cfg.dataAgentToken).toBe('tok-12345678');
    expect(cfg.githubRepo).toBe('ysilvestrov/warsaw-beer-bot');
  });

  test('falls back to home/.config/wbb when WBB_CONFIG_DIR is unset', () => {
    const cfg = resolveConfig({}, '/home/alice', '/work');
    expect(cfg.configDir).toBe(join('/home/alice', '.config', 'wbb'));
    expect(cfg.envPath).toBe(join('/home/alice', '.config', 'wbb', '.env'));
    expect(cfg.defaultRepoDir).toBe('/work');
  });
});

describe('redactSecrets', () => {
  test('masks secrets of length >= 8 and ignores short or undefined values', () => {
    const text = 'Bearer supersecret123 failed; short=abc; again=supersecret123';
    expect(redactSecrets(text, ['supersecret123', 'abc', undefined])).toBe(
      'Bearer [REDACTED] failed; short=abc; again=[REDACTED]',
    );
  });
});

describe('isAllowedGitHubRequest', () => {
  const repo = 'ysilvestrov/warsaw-beer-bot';

  test('allows GET within repo and rejects other repos or traversal', () => {
    expect(isAllowedGitHubRequest('GET', `/repos/${repo}/issues?state=open`, repo)).toBe(true);
    expect(isAllowedGitHubRequest('GET', `/repos/${repo}/commits/abc123/check-runs`, repo)).toBe(true);
    expect(isAllowedGitHubRequest('GET', '/repos/other/repo/issues', repo)).toBe(false);
    expect(isAllowedGitHubRequest('GET', `/repos/${repo}/../other/issues`, repo)).toBe(false);
    expect(isAllowedGitHubRequest('GET', `/repos/${repo}//issues`, repo)).toBe(false);
  });

  test('allows writes only on /issues* and /pulls* excluding /pulls/*/merge and /git/*', () => {
    expect(isAllowedGitHubRequest('POST', `/repos/${repo}/issues/919/labels`, repo)).toBe(true);
    expect(isAllowedGitHubRequest('POST', `/repos/${repo}/pulls`, repo)).toBe(true);
    expect(isAllowedGitHubRequest('PATCH', `/repos/${repo}/pulls/1027`, repo)).toBe(true);

    expect(isAllowedGitHubRequest('PATCH', `/repos/${repo}/git/refs/heads/main`, repo)).toBe(false);
    expect(isAllowedGitHubRequest('POST', `/repos/${repo}/git/refs`, repo)).toBe(false);
    expect(isAllowedGitHubRequest('PUT', `/repos/${repo}/pulls/1027/merge`, repo)).toBe(false);
    expect(isAllowedGitHubRequest('PUT', `/repos/${repo}/pulls/1/%2e%2e/2/merge`, repo)).toBe(false);
    expect(isAllowedGitHubRequest('GET', `/repos/${repo}/%2e%2e/other/issues`, repo)).toBe(false);
    expect(isAllowedGitHubRequest('DELETE', `/repos/${repo}/releases/1`, repo)).toBe(false);
  });
});

describe('isAllowedAgentBranch', () => {
  test('accepts agy/issue-* and claude/issue-* branches only', () => {
    expect(isAllowedAgentBranch('agy/issue-919-restauracja')).toBe(true);
    expect(isAllowedAgentBranch('claude/issue-732-spec')).toBe(true);
    expect(isAllowedAgentBranch('main')).toBe(false);
    expect(isAllowedAgentBranch('feature/foo')).toBe(false);
  });
});

describe('assertSafeCwd', () => {
  test('accepts existing directory and safe WSL paths on Windows; rejects traversal and missing dirs', () => {
    const dir = makeTempDir();
    expect(assertSafeCwd(dir, dir)).toBe(dir);
    expect(assertSafeCwd('/home/yuriy/projects/wbb', dir, 'win32')).toBe('/home/yuriy/projects/wbb');
    expect(() => assertSafeCwd('/home/yuriy/../etc', dir, 'win32')).toThrow();
    expect(() => assertSafeCwd(join(dir, 'missing'), dir)).toThrow();
  });
});

describe('createAppJwt', () => {
  test('signs an RS256 JWT verifiable with the matching public key', () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs1', format: 'pem' }).toString();
    const jwt = createAppJwt('6045812', pem, 1700000000);
    const [headerB64, payloadB64, sigB64] = jwt.split('.');
    expect(JSON.parse(Buffer.from(payloadB64, 'base64url').toString())).toEqual({
      iat: 1699999940,
      exp: 1700000540,
      iss: '6045812',
    });
    const verifier = createVerify('RSA-SHA256').update(`${headerB64}.${payloadB64}`).end();
    expect(verifier.verify(publicKey, sigB64, 'base64url')).toBe(true);
  });
});


describe('buildDeployedArgs', () => {
  const sha = 'a'.repeat(40);

  test('selects --contains or --same-code when exactly one is provided', () => {
    expect(buildDeployedArgs(sha, undefined)).toEqual(['deployed', '--contains', sha]);
    expect(buildDeployedArgs(undefined, sha)).toEqual(['deployed', '--same-code', sha]);
  });

  test('throws when neither or both are provided', () => {
    expect(() => buildDeployedArgs(undefined, undefined)).toThrow();
    expect(() => buildDeployedArgs(sha, sha)).toThrow();
  });
});

describe('buildRunStartArgs', () => {
  test('always pins --agent agy', () => {
    expect(buildRunStartArgs()).toEqual(['run-start', '--agent', 'agy']);
  });
});
