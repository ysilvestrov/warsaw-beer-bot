import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const extension = join(__dirname, '../..');
const source = join(extension, '../deploy/vendor/domutils-compat');
const installed = join(extension, 'node_modules/domutils');

// The behaviour of the package is tested in the root's scripts/domutils-compat.test.ts. Dependabot
// updates this package on its own, so what can drift here is checked here.
describe('domutils compatibility package (#1168)', () => {
  it.each(['index.js', 'index.d.ts', 'package.json'])('installs %s exactly as in deploy/vendor/domutils-compat', (file) => {
    expect(readFileSync(join(installed, file), 'utf8')).toBe(readFileSync(join(source, file), 'utf8'));
  });

  it('is still needed: cheerio asks for domutils 3', () => {
    const { dependencies } = JSON.parse(readFileSync(join(extension, 'node_modules/cheerio/package.json'), 'utf8'));
    expect(
      dependencies.domutils,
      'cheerio changed its domutils range: review each override separately, see §4 of docs/superpowers/specs/2026-12/2026-12-23-1168-domutils-compat-design.md',
    ).toBe('^3.2.2');
  });
});
