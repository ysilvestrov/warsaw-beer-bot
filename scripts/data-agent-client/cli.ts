import { createHash } from 'node:crypto';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { downloadFile, runSkill, type SkillResult } from './client';

const USAGE = 'usage: npm run data-agent -- snapshot --out <file>';

export type CliArgs = { command: 'snapshot'; out: string } | { command: 'usage'; reason: string };

export function parseCliArgs(argv: string[]): CliArgs {
  if (argv.length === 3 && argv[0] === 'snapshot' && argv[1] === '--out' && argv[2].length > 0) {
    return { command: 'snapshot', out: argv[2] };
  }
  return { command: 'usage', reason: USAGE };
}

export function writeFileAtomic(path: string, data: Buffer): void {
  const tmp = `${path}.tmp`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* the temporary file was never created */ }
    throw err;
  }
}

/** In the cloud the proxy overrides the header, so an unset or empty token only needs a placeholder. */
export const pickToken = (env: string | undefined): string => env || 'proxy-injected';

export function formatError(err: unknown): string {
  const lines = [String(err)];
  const seen = new Set<unknown>([err]);
  let cause = err instanceof Error ? err.cause : undefined;
  while (cause !== undefined && !seen.has(cause)) {
    seen.add(cause);
    lines.push(`caused by: ${String(cause)}`);
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return lines.join('\n');
}

export interface SnapshotDeps {
  runSkill: (payload: Record<string, unknown>) => Promise<SkillResult>;
  downloadFile: (url: string) => Promise<Buffer>;
  /** Must be atomic: a failure leaves any file already at `path` as it was. */
  writeAtomic: (path: string, data: Buffer) => void;
}

export async function fetchSnapshot(
  deps: SnapshotDeps, out: string,
): Promise<{ bytes: number; sha256: string; schemaVersion: number }> {
  const result = await deps.runSkill({ skill: 'snapshot' });
  if (result.state !== 'TASK_STATE_COMPLETED') {
    throw new Error(`data-agent: snapshot task ended as ${result.state}`);
  }
  if (result.files.length !== 1) {
    throw new Error(`data-agent: snapshot task returned ${result.files.length} files, expected 1`);
  }
  const [file] = result.files;
  // The caller needs to know which schema the copy speaks; without it the file is not usable.
  const { schemaVersion } = file;
  if (schemaVersion === undefined) throw new Error('data-agent: snapshot without a schema version');
  const packed = await deps.downloadFile(file.url);
  if (createHash('sha256').update(packed).digest('hex') !== file.sha256) {
    throw new Error('data-agent: snapshot checksum mismatch');
  }
  let plain: Buffer;
  try { plain = gunzipSync(packed); } catch (err) {
    throw new Error('data-agent: snapshot is not a valid gzip', { cause: err });
  }
  deps.writeAtomic(out, plain);
  return { bytes: plain.length, sha256: file.sha256, schemaVersion };
}

async function main(argv: string[]): Promise<number> {
  const args = parseCliArgs(argv);
  if (args.command === 'usage') { console.error(args.reason); return 2; }
  const baseUrl = process.env.DATA_AGENT_URL;
  if (!baseUrl) { console.error('DATA_AGENT_URL is not set'); return 2; }
  // In the cloud the proxy attaches the real bearer and overrides this header (spec probe П5),
  // so the placeholder is enough there; on the owner's host the real token comes from the env.
  const token = pickToken(process.env.DATA_AGENT_TOKEN);
  const report = await fetchSnapshot({
    runSkill: (payload) => runSkill(baseUrl, token, payload),
    downloadFile: (url) => downloadFile(baseUrl, url, token),
    writeAtomic: writeFileAtomic,
  }, args.out);
  console.log(JSON.stringify(report));
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => { console.error(formatError(err)); process.exit(1); });
}
