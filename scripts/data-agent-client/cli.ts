import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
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

export interface SnapshotDeps {
  runSkill: (payload: Record<string, unknown>) => Promise<SkillResult>;
  downloadFile: (url: string) => Promise<Buffer>;
  writeFile: (path: string, data: Buffer) => void;
}

export async function fetchSnapshot(deps: SnapshotDeps, out: string): Promise<{ bytes: number; sha256: string }> {
  const result = await deps.runSkill({ skill: 'snapshot' });
  if (result.state !== 'TASK_STATE_COMPLETED') {
    throw new Error(`data-agent: snapshot task ended as ${result.state}`);
  }
  if (result.files.length !== 1) {
    throw new Error(`data-agent: snapshot task returned ${result.files.length} files, expected 1`);
  }
  const [file] = result.files;
  const packed = await deps.downloadFile(file.url);
  if (createHash('sha256').update(packed).digest('hex') !== file.sha256) {
    throw new Error('data-agent: snapshot checksum mismatch');
  }
  const plain = gunzipSync(packed);
  deps.writeFile(out, plain);
  return { bytes: plain.length, sha256: file.sha256 };
}

async function main(argv: string[]): Promise<number> {
  const args = parseCliArgs(argv);
  if (args.command === 'usage') { console.error(args.reason); return 2; }
  const baseUrl = process.env.DATA_AGENT_URL;
  if (!baseUrl) { console.error('DATA_AGENT_URL is not set'); return 2; }
  // In the cloud the proxy attaches the real bearer and overrides this header (spec probe П5),
  // so the placeholder is enough there; on the owner's host the real token comes from the env.
  const token = process.env.DATA_AGENT_TOKEN ?? 'proxy-injected';
  const report = await fetchSnapshot({
    runSkill: (payload) => runSkill(baseUrl, token, payload),
    downloadFile: (url) => downloadFile(baseUrl, url, token),
    writeFile: (path, data) => writeFileSync(path, data),
  }, args.out);
  console.log(JSON.stringify(report));
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => { console.error(String(err)); process.exit(1); });
}
