import { readCodeRevision } from './revision';

const COMMIT = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

const git = (answers: Record<string, string>) => (args: string[]): string => {
  const key = args.join(' ');
  if (!Object.hasOwn(answers, key)) throw new Error(`unexpected git ${key}`);
  return answers[key];
};

const HEAD = 'rev-parse HEAD';
const STATUS = 'status --porcelain --untracked-files=no';

test('a clean tree is the trimmed HEAD commit, not dirty', () => {
  expect(readCodeRevision(git({ [HEAD]: `${COMMIT}\n`, [STATUS]: '' }))).toEqual({ commit: COMMIT, dirty: false });
});

test('a modified tracked file makes the tree dirty', () => {
  expect(readCodeRevision(git({ [HEAD]: COMMIT, [STATUS]: ' M scripts/replay/links.ts\n' })))
    .toEqual({ commit: COMMIT, dirty: true });
});

test('asks git to ignore untracked files', () => {
  const seen: string[] = [];
  readCodeRevision((args) => { seen.push(args.join(' ')); return args[0] === 'rev-parse' ? COMMIT : ''; });
  expect(seen).toEqual([HEAD, STATUS]);
});

test('a failing git is the one error text', () => {
  expect(() => readCodeRevision(() => { throw new Error('fatal: not a git repository'); }))
    .toThrow(new Error('replay: cannot read the code revision'));
});

test.each([
  ['an empty answer', ''],
  ['a short sha', 'a1b2c3d'],
  ['non-hex text', 'z'.repeat(40)],
  ['an uppercase sha', COMMIT.toUpperCase()],
])('%s for HEAD is not a revision', (_name, head) => {
  expect(() => readCodeRevision(git({ [HEAD]: head, [STATUS]: '' })))
    .toThrow(new Error('replay: cannot read the code revision'));
});
