import { createGithubGet } from './github-get';

const cfg = { token: 't', repo: 'o/r' };
const answer = async () => new Response('[]', { status: 200 });

test('all requests share one deadline; past it no request is made', async () => {
  let t = 0;
  const fetchImpl = vi.fn(async () => { t += 70_000; return answer(); });
  const get = createGithubGet({ ...cfg, fetchImpl: fetchImpl as typeof fetch, now: () => t });
  expect([await get('a'), await get('b')]).toEqual([[], []]);
  await expect(get('c')).rejects.toThrow('GitHub: понад 120 с');
  expect(fetchImpl).toHaveBeenCalledTimes(2);
});

test('no request starts at the very deadline', async () => {
  let t = 0;
  const fetchImpl = vi.fn(answer);
  const get = createGithubGet({ ...cfg, fetchImpl: fetchImpl as typeof fetch, deadlineMs: 5_000, now: () => t });
  t = 5_000;
  await expect(get('a')).rejects.toThrow('GitHub: понад 5 с');
  expect(fetchImpl).not.toHaveBeenCalled();
});

test.each([[0, 30_000], [100_000.25, 20_000]])('at %d ms a request may take %d ms: a whole number, within the time left', async (at, expected) => {
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  let t = 0;
  const get = createGithubGet({ ...cfg, fetchImpl: answer as typeof fetch, now: () => t });
  t = at;
  await get('a');
  expect(timeout.mock.calls).toEqual([[expected]]);
  timeout.mockRestore();
});

test('a status that is not a success is an error with its number', async () => {
  const get = createGithubGet({ ...cfg, fetchImpl: (async () => new Response('', { status: 502 })) as typeof fetch });
  await expect(get('a')).rejects.toThrow('HTTP 502');
});
