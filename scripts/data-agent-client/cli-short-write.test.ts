import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';

// A filesystem that takes at most three bytes per call, as a nearly full disk does.
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    writeSync: (fd: number, data: Buffer, offset: number, length: number) =>
      real.writeSync(fd, data, offset, Math.min(length, 3)),
  };
});

const { writeFileAtomic } = await import('./cli');

test('a write the filesystem takes in pieces still lands whole, never as a truncated file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wbb-short-'));
  const out = join(dir, 's.db');
  writeFileAtomic(out, Buffer.from('0123456789abcdef'));
  expect({ text: readFileSync(out, 'utf8'), left: readdirSync(dir) }).toEqual({ text: '0123456789abcdef', left: ['s.db'] });
});
