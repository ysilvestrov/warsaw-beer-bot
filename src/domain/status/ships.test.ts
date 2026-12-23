import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { SHIPPED_DIRS, SHIPPED_FILES, shipsToProduction } from './ships';

test('the list is exactly deploy/rsync-filter', () => {
  const rules = readFileSync(join(__dirname, '../../../deploy/rsync-filter'), 'utf8')
    .split('\n').filter((l) => l !== '' && !l.startsWith('#'));
  expect(rules).toEqual([
    ...SHIPPED_FILES.map((f) => `+ /${f}`), ...SHIPPED_DIRS.map((d) => `+ /${d}/***`), '- *',
  ]);
});

test.each([
  ['package.json', true], ['src/index.ts', true], ['deploy/image/Dockerfile', true],
  ['extension/package.json', false], ['docs/src/a.md', false], ['srcs/a.ts', false], ['spec.md', false],
])('%s ships: %s', (path, expected) => {
  expect(shipsToProduction(path)).toBe(expected);
});
