import { describe, expect, it } from 'vitest';
import { DECISION_ID_RE, decisionPath, parseDecisionFile } from './decision-file';

const ID = '2026-12-05-pin-37895';

// The example of the spec («Файл рішення»), verbatim.
const example = () => ({
  kind: 'pin',
  id: '2026-12-05-pin-37895',
  issue: 203,
  beer: { id: 37895, brewery: 'Brokreacja Brewery', name: 'TEST DRIVE', abv: 0.5 },
  links: [
    { ontapRef: 'TEST DRIVE', breweryRef: 'Brokreacja Brewery' },
    { ontapRef: 'TEST DRIVE ORANGE', breweryRef: 'Brokreacja Brewery' },
  ],
  target: { bid: 5039134, brewery: 'Brokreacja', name: 'Test Drive' },
  outcome: { kind: 'set' },
});

const err = (...problems: string[]) => new Error(problems.map((p) => `decision file: ${p}`).join('; '));

describe('DECISION_ID_RE and decisionPath', () => {
  it.each([ID, '2026-01-31-pin-1', '2026-12-09-remap-511-1061', '2026-12-28-remap-0-1061', '2026-12-28-release-831', '2026-12-28-release-0'])('%s is a decision id with its path', (id) => {
    expect(DECISION_ID_RE.test(id)).toBe(true);
    expect(decisionPath(id)).toBe(`decisions/${id}.json`);
  });

  it.each([
    ['a path traversal', '../2026-12-05-pin-1'],
    ['a trailing extension', '2026-12-05-pin-1.json'],
    ['a different kind', '2026-12-05-unpin-1'],
    ['a remap without its target', '2026-12-05-remap-1'],
    ['a remap with a third number', '2026-12-05-remap-1-2-3'],
    ['a remap to issue 0', '2026-12-05-remap-1061-0'],
    ['a release whose from has a leading zero', '2026-12-05-release-0831'],
    ['a release with a second number', '2026-12-05-release-831-0'],
    ['a remap whose from has a leading zero', '2026-12-05-remap-0511-1061'],
    ['a remap whose to has a leading zero', '2026-12-05-remap-511-01061'],
    ['no beer id', '2026-12-05-pin-'],
    ['a two-digit year', '26-12-05-pin-1'],
    ['a trailing newline', '2026-12-05-pin-1\n'],
    ['an empty id', ''],
  ])('%s is not a decision id, and has no path', (_name, id) => {
    expect(DECISION_ID_RE.test(id)).toBe(false);
    expect(() => decisionPath(id)).toThrow(new Error('decision file: id: invalid'));
  });
});

describe('parseDecisionFile', () => {
  it('the example of the spec passes as it is', () => {
    expect(parseDecisionFile(example(), ID)).toEqual(example());
  });

  it('issue is optional', () => {
    const { issue: _issue, ...withoutIssue } = example();
    expect(parseDecisionFile(withoutIssue, ID)).toEqual(withoutIssue);
  });

  it('abv may be null', () => {
    const file = { ...example(), beer: { ...example().beer, abv: null } };
    expect(parseDecisionFile(file, ID)).toEqual(file);
  });

  it('an empty links list passes the schema (the service decides whether such a pin holds)', () => {
    expect(parseDecisionFile({ ...example(), links: [] }, ID)).toEqual({ ...example(), links: [] });
  });

  it('a link without a brewery (breweryRef "") passes, as match_links stores it', () => {
    const links = [{ ontapRef: 'Pear taste', breweryRef: '' }];
    expect(parseDecisionFile({ ...example(), links }, ID)).toEqual({ ...example(), links });
  });

  it('a merge into another row passes', () => {
    const outcome = { kind: 'merged', canonicalId: 25291 };
    expect(parseDecisionFile({ ...example(), outcome }, ID)).toEqual({ ...example(), outcome });
  });

  // Each required field, taken out of an otherwise valid file.
  it.each([
    ['kind', (f: any) => { delete f.kind; }],
    ['id', (f: any) => { delete f.id; }],
    ['beer', (f: any) => { delete f.beer; }],
    ['beer.id', (f: any) => { delete f.beer.id; }],
    ['beer.brewery', (f: any) => { delete f.beer.brewery; }],
    ['beer.name', (f: any) => { delete f.beer.name; }],
    ['beer.abv', (f: any) => { delete f.beer.abv; }],
    ['links', (f: any) => { delete f.links; }],
    ['links.1.ontapRef', (f: any) => { delete f.links[1].ontapRef; }],
    ['links.0.breweryRef', (f: any) => { delete f.links[0].breweryRef; }],
    ['target', (f: any) => { delete f.target; }],
    ['target.bid', (f: any) => { delete f.target.bid; }],
    ['target.brewery', (f: any) => { delete f.target.brewery; }],
    ['target.name', (f: any) => { delete f.target.name; }],
    ['outcome', (f: any) => { delete f.outcome; }],
    ['outcome.kind', (f: any) => { delete f.outcome.kind; }],
  ])('a missing %s is named', (field, drop) => {
    const file = example();
    drop(file);
    expect(() => parseDecisionFile(file, ID)).toThrow(err(`${field}: missing`));
  });

  it('merged without canonicalId names outcome.canonicalId', () => {
    expect(() => parseDecisionFile({ ...example(), outcome: { kind: 'merged' } }, ID))
      .toThrow(err('outcome.canonicalId: missing'));
  });

  // A field beyond the schema, on every level.
  it.each([
    ['extra', (f: any) => { f.extra = 1; }],
    ['beer.untappdId', (f: any) => { f.beer.untappdId = 1; }],
    ['links.0.confidence', (f: any) => { f.links[0].confidence = 1; }],
    ['target.style', (f: any) => { f.target.style = 'Lager'; }],
    ['outcome.canonicalId', (f: any) => { f.outcome.canonicalId = 1; }],
    ['outcome.redirected', (f: any) => { f.outcome = { kind: 'merged', canonicalId: 25291, redirected: 2 }; }],
  ])('an extra field %s is not allowed', (field, add) => {
    const file = example();
    add(file);
    expect(() => parseDecisionFile(file, ID)).toThrow(err(`${field}: not allowed`));
  });

  it.each([
    ['kind is unknown', (f: any) => { f.kind = 'unpin'; }, 'kind'],
    ['id is not of the decision shape', (f: any) => { f.id = '2026-12-05-pin-37895.json'; }, 'id'],
    ['issue is zero', (f: any) => { f.issue = 0; }, 'issue'],
    ['issue is a string', (f: any) => { f.issue = '203'; }, 'issue'],
    ['beer.abv is a string', (f: any) => { f.beer.abv = '0.5'; }, 'beer.abv'],
    ['beer.name is empty', (f: any) => { f.beer.name = ''; }, 'beer.name'],
    ['links.0.ontapRef is empty', (f: any) => { f.links[0].ontapRef = ''; }, 'links.0.ontapRef'],
    ['links is an object', (f: any) => { f.links = {}; }, 'links'],
    ['target.bid is 0', (f: any) => { f.target.bid = 0; }, 'target.bid'],
    ['target.bid is negative', (f: any) => { f.target.bid = -5039134; }, 'target.bid'],
    ['target.bid is fractional', (f: any) => { f.target.bid = 5039134.5; }, 'target.bid'],
    ['target.bid is beyond a safe integer', (f: any) => { f.target.bid = 2 ** 53; }, 'target.bid'],
    ['target.bid is a string', (f: any) => { f.target.bid = '5039134'; }, 'target.bid'],
    ['target.brewery is empty', (f: any) => { f.target.brewery = ''; }, 'target.brewery'],
    ['outcome.kind is unknown', (f: any) => { f.outcome = { kind: 'remap' }; }, 'outcome.kind'],
    ['canonicalId is 0', (f: any) => { f.outcome = { kind: 'merged', canonicalId: 0 }; }, 'outcome.canonicalId'],
  ])('%s is invalid', (_name, spoil, field) => {
    const file = example();
    spoil(file);
    expect(() => parseDecisionFile(file, ID)).toThrow(err(`${field}: invalid`));
  });

  it.each([
    ['null', null],
    ['an array', []],
    ['a string', 'not json'],
  ])('%s is not a decision file', (_name, raw) => {
    expect(() => parseDecisionFile(raw, ID)).toThrow(err('(file): invalid'));
  });

  it('every problem of one file is named, in one error', () => {
    const file: any = example();
    delete file.beer.name;
    file.target.bid = 0;
    file.note = 'x';
    expect(() => parseDecisionFile(file, ID)).toThrow(err('beer.name: missing', 'target.bid: invalid', 'note: not allowed'));
  });

  it('an id other than the file name is refused', () => {
    expect(() => parseDecisionFile(example(), '2026-12-06-pin-37895')).toThrow(err('id: does not match the file name'));
  });

  it('an id that ends in another beer id is refused', () => {
    const file = { ...example(), id: '2026-12-05-pin-37896' };
    expect(() => parseDecisionFile(file, '2026-12-05-pin-37896')).toThrow(err('beer.id: does not match the id'));
  });

  it('a beer id written with a leading zero in the id is another id', () => {
    const file = { ...example(), id: '2026-12-05-pin-037895' };
    expect(() => parseDecisionFile(file, '2026-12-05-pin-037895')).toThrow(err('beer.id: does not match the id'));
  });

  it('a pair twice in links is refused, naming the repeat', () => {
    const links = [...example().links, { ontapRef: 'TEST DRIVE', breweryRef: 'Brokreacja Brewery' }];
    expect(() => parseDecisionFile({ ...example(), links }, ID)).toThrow(err('links.2: duplicates an earlier pair'));
  });

  it('the same tap name under two breweries is two pairs, not a duplicate', () => {
    const links = [{ ontapRef: 'TEST DRIVE', breweryRef: 'Brokreacja Brewery' }, { ontapRef: 'TEST DRIVE', breweryRef: '' }];
    expect(parseDecisionFile({ ...example(), links }, ID)).toEqual({ ...example(), links });
  });

  it('a merge into the row itself is refused', () => {
    expect(() => parseDecisionFile({ ...example(), outcome: { kind: 'merged', canonicalId: 37895 } }, ID))
      .toThrow(err('outcome.canonicalId: equals beer.id'));
  });

  it('no message repeats a value of the file', () => {
    const file: any = example();
    file.beer.name = 42;
    file.target.brewery = '';
    file.note = 'leak-me';
    expect(() => parseDecisionFile(file, ID))
      .toThrow(new Error('decision file: beer.name: invalid; decision file: target.brewery: invalid; decision file: note: not allowed'));
  });
});

const REMAP_ID = '2026-12-09-remap-511-1061';

// The example of the remap spec («Файл рішення `remap`»), verbatim.
const remap = () => ({
  kind: 'remap',
  id: REMAP_ID,
  from: 511,
  to: 1061,
  rows: [
    { beerId: 37586, brewery: 'Old Nation', name: 'B-43', unrescued: { issue: 334, at: '2026-10-08T07:13:21.796Z' } },
  ],
});
const row = (beerId: number) => ({ beerId, brewery: 'B', name: `N${beerId}`, unrescued: null });

describe('parseDecisionFile: remap', () => {
  it('the example of the spec passes as it is', () => {
    expect(parseDecisionFile(remap(), REMAP_ID)).toEqual(remap());
  });

  it('a row without a marker (unrescued null) passes', () => {
    const file = { ...remap(), rows: [row(1)] };
    expect(parseDecisionFile(file, REMAP_ID)).toEqual(file);
  });

  it('20 rows pass, 21 do not', () => {
    const rows = Array.from({ length: 21 }, (_, i) => row(i + 1));
    expect(parseDecisionFile({ ...remap(), rows: rows.slice(0, 20) }, REMAP_ID)).toEqual({ ...remap(), rows: rows.slice(0, 20) });
    expect(() => parseDecisionFile({ ...remap(), rows }, REMAP_ID)).toThrow(err('rows: invalid'));
  });

  it('no rows is invalid', () => {
    expect(() => parseDecisionFile({ ...remap(), rows: [] }, REMAP_ID)).toThrow(err('rows: invalid'));
  });

  it('from equal to to is refused', () => {
    const id = '2026-12-09-remap-511-511';
    expect(() => parseDecisionFile({ ...remap(), id, to: 511 }, id)).toThrow(err('to: equals from'));
  });

  it.each([
    ['another from', { from: 512 }],
    ['another to', { to: 1062 }],
    ['from and to swapped', { from: 1061, to: 511 }],
  ])('%s than the id names is refused', (_name, change) => {
    expect(() => parseDecisionFile({ ...remap(), ...change }, REMAP_ID)).toThrow(err('from, to: do not match the id'));
  });

  it('an id that writes from with a leading zero is not a decision id at all', () => {
    const id = '2026-12-09-remap-0511-1061';
    expect(() => parseDecisionFile({ ...remap(), id }, id)).toThrow(err('id: invalid'));
  });

  it('a row twice is refused, naming the repeat', () => {
    expect(() => parseDecisionFile({ ...remap(), rows: [row(1), row(2), row(1)] }, REMAP_ID))
      .toThrow(err('rows.2: duplicates an earlier row'));
  });

  it('a pin id on a remap file is refused', () => {
    expect(() => parseDecisionFile({ ...remap(), id: ID }, ID)).toThrow(err('from, to: do not match the id'));
  });

  it('a remap id on a pin file is refused', () => {
    expect(() => parseDecisionFile({ ...example(), id: REMAP_ID }, REMAP_ID)).toThrow(err('id: is not a pin id'));
  });

  it.each([
    ['extra', (f: any) => { f.extra = 1; }],
    ['rows.0.reviewClass', (f: any) => { f.rows[0].reviewClass = 'matcher_bug'; }],
    ['rows.0.unrescued.verdict', (f: any) => { f.rows[0].unrescued.verdict = 'unrescued'; }],
    ['issue', (f: any) => { f.issue = 511; }],
  ])('an extra field %s is not allowed', (field, add) => {
    const file = remap();
    add(file);
    expect(() => parseDecisionFile(file, REMAP_ID)).toThrow(err(`${field}: not allowed`));
  });

  it.each([
    ['from is negative', (f: any) => { f.from = -1; }, 'from'],
    ['to is 0', (f: any) => { f.to = 0; }, 'to'],
    ['to is a string', (f: any) => { f.to = '1061'; }, 'to'],
    ['rows.0.beerId is fractional', (f: any) => { f.rows[0].beerId = 1.5; }, 'rows.0.beerId'],
    ['rows.0.brewery is empty', (f: any) => { f.rows[0].brewery = ''; }, 'rows.0.brewery'],
    ['rows.0.unrescued.issue is 0', (f: any) => { f.rows[0].unrescued.issue = 0; }, 'rows.0.unrescued.issue'],
    ['rows.0.unrescued.at is empty', (f: any) => { f.rows[0].unrescued.at = ''; }, 'rows.0.unrescued.at'],
  ])('%s is invalid', (_name, spoil, field) => {
    const file = remap();
    spoil(file);
    expect(() => parseDecisionFile(file, REMAP_ID)).toThrow(err(`${field}: invalid`));
  });

  it('a marker without its time names unrescued.at as missing', () => {
    const file = remap();
    delete (file.rows[0].unrescued as any).at;
    expect(() => parseDecisionFile(file, REMAP_ID)).toThrow(err('rows.0.unrescued.at: missing'));
  });
});

describe('parseDecisionFile: release', () => {
  const RELEASE_ID = '2026-12-28-release-831';
  // The example of the release spec («Файл `release`»), verbatim.
  const release = (): any => ({
    kind: 'release',
    id: RELEASE_ID,
    from: 831,
    rows: [
      {
        beerId: 34574, brewery: 'Cydrownia Smykan', name: 'Renety 2025',
        reviewClass: 'matcher_bug', unrescued: { issue: 831, at: '2026-12-24T05:05:26.215Z' },
        to: 'not_on_untappd',
      },
    ],
  });
  const free = (change: object) => {
    const file = release();
    return { ...file, id: '2026-12-28-release-0', from: 0, rows: [{ ...file.rows[0], unrescued: null, ...change }] };
  };

  it('accepts the example of the spec', () => {
    expect(parseDecisionFile(release(), RELEASE_ID)).toEqual(release());
  });

  it.each([
    ['a retry', { to: 'retry', rearmCount: 0 }],
    ['a keep', { to: 'keep' }],
    ['a no', { to: 'not_on_untappd' }],
  ])('%s of a row without an issue is accepted', (_name, change) => {
    expect(parseDecisionFile(free(change), '2026-12-28-release-0')).toEqual(free(change));
  });

  it('a retry of a row that has an issue is refused', () => {
    const file = release();
    file.rows[0] = { ...file.rows[0], to: 'retry', rearmCount: 0 };
    expect(() => parseDecisionFile(file, RELEASE_ID)).toThrow(err('rows.0.to: retry is only for rows without an issue'));
  });

  it('a retry without its rearmCount names the field', () => {
    expect(() => parseDecisionFile(free({ to: 'retry' }), '2026-12-28-release-0')).toThrow(err('rows.0.rearmCount: missing'));
  });

  it.each([
    ['rearmCount on a keep', (f: any) => { f.rows[0].to = 'keep'; f.rows[0].rearmCount = 1; }, 'rows.0.rearmCount: not allowed'],
    ['another answer', (f: any) => { f.rows[0].to = 'unidentifiable'; }, 'rows.0.to: invalid'],
    ['a class that is no defect', (f: any) => { f.rows[0].reviewClass = 'not_on_untappd'; }, 'rows.0.reviewClass: invalid'],
    ['no rows', (f: any) => { f.rows = []; }, 'rows: invalid'],
    ['twenty-one rows', (f: any) => { f.rows = Array.from({ length: 21 }, (_, i) => ({ ...f.rows[0], beerId: i + 1 })); }, 'rows: invalid'],
    ['a row twice', (f: any) => { f.rows.push({ ...f.rows[0], to: 'keep' }); }, 'rows.1: duplicates an earlier row'],
    ['another issue than the id', (f: any) => { f.from = 832; }, 'from: does not match the id'],
  ])('%s is refused', (_name, spoil, problem) => {
    const file = release();
    spoil(file);
    expect(() => parseDecisionFile(file, RELEASE_ID)).toThrow(err(problem));
  });
});
