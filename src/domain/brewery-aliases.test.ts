import { describe, test, expect } from 'vitest';
import { aliasNeighbors, aliasKeys } from './brewery-aliases';
import { normalizeBrewery } from './normalize';

// Forms that are deliberately hubs (>1 curated partner). Everything else in every
// batch must stay a 1:1 equivalence — that is what keeps the table non-transitive.
const KNOWN_HUBS = new Set([
  'lobkowicz',
  'jihlava',
  'mad brew',
  'arcyksiazecy zamkowy cieszyn',
  'tradicni v rakovniku',
  'kauno alus',
  'cydrownia',
  'maryensztadt',
  'bergquell lobau',
  'rodinny rampusak',
  'x mark',
  'united dutch breweries',
]);

// KNOWN_HUBS is the single exemption authority for all three batch blocks below —
// a form added here without a matching toEqual would go silently unconstrained
// everywhere at once, so guard against a dead (no-longer-a-hub) exemption.
test.each([...KNOWN_HUBS])('%s is genuinely a hub (no dead exemption)', (h) => {
  expect(aliasNeighbors(h).length).toBeGreaterThan(1);
});

describe('aliasNeighbors', () => {
  test('returns direct partners symmetrically', () => {
    expect(aliasNeighbors('nepomucen')).toContain('nepo');
    expect(aliasNeighbors('nepo')).toContain('nepomucen');
    expect(aliasNeighbors('hopbrook')).toContain('hop brook');
    expect(aliasNeighbors('hop brook')).toContain('hopbrook');
    expect(aliasNeighbors('starkaft')).toContain('starkraft');
    expect(aliasNeighbors('starkraft')).toContain('starkaft');
    expect(aliasNeighbors('weihenstephaner')).toContain('bayerische staatsbrauerei weihenstephan');
    expect(aliasNeighbors('bayerische staatsbrauerei weihenstephan')).toContain('weihenstephaner');
    expect(aliasNeighbors('umanpivo')).toContain('уманьпиво');
    expect(aliasNeighbors('уманьпиво')).toContain('umanpivo');
    expect(aliasNeighbors('grimbergen')).toContain('alken maes');
    expect(aliasNeighbors('alken maes')).toContain('grimbergen');
    expect(aliasNeighbors('wroclove')).toContain('witnica');
    expect(aliasNeighbors('witnica')).toContain('wroclove');
    expect(aliasNeighbors('poutnik')).toContain('pelhrimov');
    expect(aliasNeighbors('pelhrimov')).toContain('poutnik');
    expect(aliasNeighbors('jezek kwasnicowy')).toContain('jihlava');
    expect(aliasNeighbors('jihlava')).toContain('jezek kwasnicowy');
    expect(aliasNeighbors('st james s gate')).toContain('guinness');
    expect(aliasNeighbors('guinness')).toContain('st james s gate');
  });

  test('kasteel vanhonsebrouck pairs with both van honsebrouck and bacchus', () => {
    expect(aliasNeighbors('kasteel vanhonsebrouck').sort()).toEqual(
      ['bacchus', 'van honsebrouck'],
    );
    expect(aliasNeighbors('van honsebrouck')).toEqual(['kasteel vanhonsebrouck']);
    expect(aliasNeighbors('bacchus')).toEqual(['kasteel vanhonsebrouck']);
  });

  test('is non-transitive: van honsebrouck and bacchus are not neighbors', () => {
    expect(aliasNeighbors('van honsebrouck')).not.toContain('bacchus');
    expect(aliasNeighbors('bacchus')).not.toContain('van honsebrouck');
  });

  test('unknown form returns empty array', () => {
    expect(aliasNeighbors('pinta')).toEqual([]);
    expect(aliasNeighbors('')).toEqual([]);
  });

  test('Polička locative declension pairs policka <-> v policce', () => {
    expect(aliasNeighbors('policka')).toContain('v policce');
    expect(aliasNeighbors('v policce')).toContain('policka');
  });

  test('#325 Kraftwerk <-> Remeslo (same-owner conflation)', () => {
    expect(aliasNeighbors('kraftwerk')).toEqual(['remeslo']);
    expect(aliasNeighbors('remeslo')).toEqual(['kraftwerk']);
  });
});

test('aliasKeys contains both sides of every curated pair, excludes non-aliases', () => {
  const keys = aliasKeys();
  expect(keys.has('nepomucen')).toBe(true);
  expect(keys.has('nepo')).toBe(true);
  expect(keys.has('napomucen')).toBe(true);
  expect(keys.has('starkraft')).toBe(true);
  expect(keys.has('starkaft')).toBe(true);
  expect(keys.has('уманпиво')).toBe(false);
  expect(keys.has('уманьпиво')).toBe(true);
  expect(keys.has('pinta')).toBe(false);
});

describe('#318 gate-miss alias batch', () => {
  const PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['aecht schlenkerla', 'schlenkerla'],
    ['lausitzer', 'privatbrauerei eibau'],
    ['grybow pilsvar', 'pilsvar'],
    ['cydr dobronski', 'jnt group'],
    ['prerov', 'zubr'],
    ['bakalar', 'tradicni v rakovniku'],
    ['dzik', 'cydrownia'],
    ['pan ipani', 'trzech kumpli'],
    ['vibrant pour', 'vibrantpour'],
    ['smoothiemaker', 'mad brew'],
    ['drofa', 'дрофа'],
  ];
  test.each(PAIRS)('resolves %s <-> %s symmetrically', (shop, untappd) => {
    expect(aliasNeighbors(shop)).toContain(untappd);
    expect(aliasNeighbors(untappd)).toContain(shop);
  });
  // Every form in this batch is a 1:1 equivalence EXCEPT `mad brew`, which the #347
  // batch widened into a hub over its two series names (smoothiemaker, tomatol).
  test.each(PAIRS.flat().filter((f) => !KNOWN_HUBS.has(f)))(
    'form %s has exactly one neighbour (no unintended hub)',
    (form) => {
      expect(aliasNeighbors(form)).toHaveLength(1);
    },
  );
  test('this batch still pairs mad brew with smoothiemaker', () => {
    expect(aliasNeighbors('mad brew')).toContain('smoothiemaker');
  });
});

describe('#329 gate-miss alias batch', () => {
  const PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['ziemia obiacana', 'ziemia obiecana'],
    ['bergqell', 'bergquell lobau'],
    ['bracki zamkowy w cieszynie', 'arcyksiazecy zamkowy cieszyn'],
    ['tank busters', 'tankbusters'],
  ];
  test.each(PAIRS)('resolves %s <-> %s symmetrically', (shop, untappd) => {
    expect(aliasNeighbors(shop)).toContain(untappd);
    expect(aliasNeighbors(untappd)).toContain(shop);
  });
  // As above: `arcyksiazecy zamkowy cieszyn` became a hub in the #347 batch, which
  // added the bare-town shop label `cieszyn` as a second spoke of the same brewery.
  test.each(PAIRS.flat().filter((f) => !KNOWN_HUBS.has(f)))(
    'form %s has exactly one neighbour (no unintended hub)',
    (form) => {
      expect(aliasNeighbors(form)).toHaveLength(1);
    },
  );
  test('this batch still pairs arcyksiazecy zamkowy cieszyn with bracki zamkowy w cieszynie', () => {
    expect(aliasNeighbors('arcyksiazecy zamkowy cieszyn')).toContain('bracki zamkowy w cieszynie');
  });
});

describe('#347 gate-miss alias batch', () => {
  const PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['ksiazece', 'tyskie ksiazece'],
    ['petrus', 'de brabandere'],
    ['kacov', 'hubertus'],
    ['mazurskie', 'mazurski'],
    ['lobkowicz', 'jihlava'],
    ['lobkowicz', 'rychtar'],
    ['cieszyn', 'arcyksiazecy zamkowy cieszyn'],
    ['cidre royal', 'royal fruit garden'],
    ['tomatol', 'mad brew'],
    ['nachod', 'primator'],
  ];
  test.each(PAIRS)('resolves %s <-> %s symmetrically', (shop, untappd) => {
    expect(aliasNeighbors(shop)).toContain(untappd);
    expect(aliasNeighbors(untappd)).toContain(shop);
  });

  // Every other form in this batch stays a 1:1 equivalence — only the forms in
  // KNOWN_HUBS are allowed more than one curated partner.
  test.each(PAIRS.flat().filter((f) => !KNOWN_HUBS.has(f)))(
    'form %s has exactly one neighbour (no unintended hub)',
    (form) => {
      expect(aliasNeighbors(form)).toHaveLength(1);
    },
  );

  // Unlike #318/#329, this batch deliberately creates hubs: one shop label maps to
  // several registered brewers (a portfolio owner), and two series names share one
  // brewer. The table stays non-transitive, so spokes never become equivalent.
  test('lobkowicz is a hub over both group breweries', () => {
    expect(aliasNeighbors('lobkowicz').sort()).toEqual(['jihlava', 'rychtar']);
  });
  test('jihlava is a hub over the #202 pair and the group owner', () => {
    expect(aliasNeighbors('jihlava').sort()).toEqual(['jezek kwasnicowy', 'lobkowicz']);
  });
  test('mad brew is a hub over its series names', () => {
    expect(aliasNeighbors('mad brew').sort()).toEqual(['cappuccino', 'smoothiemaker', 'tomatol']);
  });
  test('the Cieszyn brewery is a hub over both of its shop labels', () => {
    expect(aliasNeighbors('arcyksiazecy zamkowy cieszyn').sort())
      .toEqual(['bracki zamkowy w cieszynie', 'cieszyn']);
  });
  test('spokes of a hub are not neighbours of each other', () => {
    expect(aliasNeighbors('jihlava')).not.toContain('rychtar');
    expect(aliasNeighbors('rychtar')).not.toContain('jihlava');
    expect(aliasNeighbors('jezek kwasnicowy')).not.toContain('lobkowicz');
    expect(aliasNeighbors('tomatol')).not.toContain('smoothiemaker');
    expect(aliasNeighbors('cieszyn')).not.toContain('bracki zamkowy w cieszynie');
  });
});

describe('Cluster 4 parent/portfolio brand alias batch', () => {
  const PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['kaunas alus', 'kauno alus'],
    ['tradycynis', 'kauno alus'],
    ['cydr flirt tradycynis', 'kauno alus'],
    ['cydr flirt', 'kauno alus'],
    ['flirt', 'kauno alus'],
    ['rakovnik', 'tradicni v rakovniku'],
    ['dobruska', 'rodinny rampusak'],
    ['jablecznik trzebnicki', 'cydr tradycyjny trzebnica'],
    ['edelweiss', 'brau union osterreich'],
    ['rochefort', 'abbaye notre dame de saint remy'],
    ['samuel smith', 'melbourn bros all saints'],
    ['trio stout', 'united dutch breweries'],
  ];

  test.each(PAIRS)('resolves %s <-> %s symmetrically', (shop, untappd) => {
    expect(aliasNeighbors(shop)).toContain(untappd);
    expect(aliasNeighbors(untappd)).toContain(shop);
  });

  test.each(PAIRS.flat().filter((f) => !KNOWN_HUBS.has(f)))(
    'form %s has exactly one neighbour (no unintended hub)',
    (form) => {
      expect(aliasNeighbors(form)).toHaveLength(1);
    },
  );

  test('tradicni v rakovniku is a hub over both Bakalář and Rakovník labels', () => {
    expect(aliasNeighbors('tradicni v rakovniku').sort()).toEqual(['bakalar', 'rakovnik']);
  });

  test('kauno alus is a hub over all Lithuanian brand/spelling variants', () => {
    expect(aliasNeighbors('kauno alus').sort()).toEqual([
      'cydr flirt',
      'cydr flirt tradycynis',
      'flirt',
      'kaunas alus',
      'tradycynis',
    ]);
  });

  test('spokes of kauno alus are not neighbours of each other', () => {
    expect(aliasNeighbors('flirt')).not.toContain('tradycynis');
    expect(aliasNeighbors('tradycynis')).not.toContain('kaunas alus');
    expect(aliasNeighbors('cydr flirt')).not.toContain('cydr flirt tradycynis');
  });
});

describe('Cluster 5 bounded brewery-typo alias batch', () => {
  const PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['racborz', 'zamkowy raciborz'],
    ['bayerischer banhof', 'bayerischer bahnhof gasthaus gosebrauerei'],
  ];

  test.each(PAIRS)('resolves %s <-> %s symmetrically', (shop, untappd) => {
    expect(aliasNeighbors(shop)).toContain(untappd);
    expect(aliasNeighbors(untappd)).toContain(shop);
  });

  test.each(PAIRS.flat().filter((f) => !KNOWN_HUBS.has(f)))(
    'form %s has exactly one neighbour (no unintended hub)',
    (form) => {
      expect(aliasNeighbors(form)).toHaveLength(1);
    },
  );
});



test('#665 Konrad and its authoritative Vratislavice brewery are direct symmetric aliases', () => {
  expect(aliasNeighbors('konrad')).toEqual(['vratislavice nad nisou']);
  expect(aliasNeighbors('vratislavice nad nisou')).toEqual(['konrad']);
});

describe('Cluster 3 parent/portfolio, cider, and brewery suffix alias batch', () => {
  const PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['cydr dzik', 'cydrownia'],
    ['coors', 'blue moon'],
    ['san miguel', 'grupo mahou san miguel'],
    ['schneider weisse', 'schneider weisse g schneider sohn'],
    ['beliny krakonos', 'krakonos'],
    ['gouden carolus', 'het anker'],
    ['stara zajezdnia krakow by desilva', 'stara zajezdnia krakow'],
    ['x mark', 'x marks the hops'],
    ['harpagan', 'poznanskie rzemieslnicze'],
    ['baraba', 'remedicum'],
    ['murphys', 'heineken ireland'],
  ];

  test.each(PAIRS)('resolves %s <-> %s symmetrically', (shop, untappd) => {
    expect(aliasNeighbors(shop)).toContain(untappd);
    expect(aliasNeighbors(untappd)).toContain(shop);
  });

  test.each(PAIRS.flat().filter((f) => !KNOWN_HUBS.has(f)))(
    'form %s has exactly one neighbour (no unintended hub)',
    (form) => {
      expect(aliasNeighbors(form)).toHaveLength(1);
    },
  );

  test('cydrownia is a hub over Dzik, Cydr Dzik, and Cydr Polski labels', () => {
    expect(aliasNeighbors('cydrownia').sort()).toEqual(['cydr dzik', 'cydr polski', 'dzik']);
  });

  test('spokes of cydrownia are not neighbours of each other', () => {
    expect(aliasNeighbors('cydr dzik')).not.toContain('dzik');
    expect(aliasNeighbors('dzik')).not.toContain('cydr dzik');
  });

  test('normalizes raw brewery names for Kojetin and SomPivo (#751)', () => {
    expect(normalizeBrewery('Kojetin Brewery')).toBe('kojetin');
    expect(normalizeBrewery('SomPivo')).toBe('sompivo');
  });

  test('Kojetin and SomPivo have no brewery-wide alias (#751)', () => {
    expect(aliasNeighbors('kojetin')).not.toContain('sompivo');
    expect(aliasNeighbors('sompivo')).not.toContain('kojetin');
  });
});

describe('Curated brewery alias batch for parent brands, suffixes, and typos (#417, #483, #462, #302, #338, #659, #642, #775)', () => {
  const PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['transcend', 'transcend beer crafters'],
    ['schladminger', 'schladming'],
    ['maisels weisse', 'gebr maisel'],
    ['nymburg', 'nymburk'],
    ['platan', 'protivin'],
    ['eeuwige', 'de eeuwige jeugd'],
    ['sonnenbrau', 'sonnen brau mursbach'],
    ['st bernard', 'st bernardus'],
    ['hosl', 'privatbrauerei hosl'],
    ['terena', 'п ю першии'],
    ['perennial', 'perennial artisan ales'],
    ['stiegl', 'stieglbrauerei zu salzburg'],
    ['maryensztad', 'maryensztadt'],
    ['maryesztadt', 'maryensztadt'],
    ['braurei eichhorn', 'eichhorn dorfleins'],
  ];

  test.each(PAIRS)('resolves %s <-> %s symmetrically', (shop, untappd) => {
    expect(aliasNeighbors(shop)).toContain(untappd);
    expect(aliasNeighbors(untappd)).toContain(shop);
  });

  test.each(PAIRS.flat().filter((f) => !KNOWN_HUBS.has(f)))(
    'form %s has exactly one neighbour (no unintended hub)',
    (form) => {
      expect(aliasNeighbors(form)).toHaveLength(1);
    },
  );

  test('maryensztadt is a hub over both Maryensztad and Maryesztadt typos (#775)', () => {
    expect(aliasNeighbors('maryensztadt').sort()).toEqual(['maryensztad', 'maryesztadt']);
  });

  test('spokes of maryensztadt are not neighbours of each other (#775)', () => {
    expect(aliasNeighbors('maryensztad')).not.toContain('maryesztadt');
    expect(aliasNeighbors('maryesztadt')).not.toContain('maryensztad');
  });

  test('normalizes raw brand names to the Teréna alias keys (#642)', () => {
    expect(normalizeBrewery("П'Ю ПЕРШИЙ")).toBe('п ю першии');
    expect(normalizeBrewery('Teréna')).toBe('terena');
    expect(normalizeBrewery('Térena')).toBe('terena');
  });
});

describe('Cluster #2 conglomerate line and series brand alias batch (#658)', () => {
  const PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['kwak', 'bosteels'],
    ['kozel', 'velke popovice'],
    ['pilsner urquell', 'plzensky prazdroj'],
    ['corona extra', 'grupo modelo'],
    ['cappuccino', 'mad brew'],
  ];

  test.each(PAIRS)('resolves %s <-> %s symmetrically', (shop, untappd) => {
    expect(aliasNeighbors(shop)).toContain(untappd);
    expect(aliasNeighbors(untappd)).toContain(shop);
  });

  test.each(PAIRS.flat().filter((f) => !KNOWN_HUBS.has(f)))(
    'form %s has exactly one neighbour (no unintended hub)',
    (form) => {
      expect(aliasNeighbors(form)).toHaveLength(1);
    },
  );

  test('cappuccino is a spoke of mad brew and not a neighbor of smoothiemaker', () => {
    expect(aliasNeighbors('cappuccino')).toEqual(['mad brew']);
    expect(aliasNeighbors('cappuccino')).not.toContain('smoothiemaker');
  });
});

describe('Curated brewery alias batch for cider makers and spelling variants (#485, #814)', () => {
  const PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['chyliczki', 'cydr chyliczki'],
    ['cydr polski', 'cydrownia'],
    ['magick road', 'magic road'],
    ['maddriver', 'mad driver'],
  ];

  test.each(PAIRS)('resolves %s <-> %s symmetrically', (shop, untappd) => {
    expect(aliasNeighbors(shop)).toContain(untappd);
    expect(aliasNeighbors(untappd)).toContain(shop);
  });

  test.each(PAIRS.flat().filter((f) => !KNOWN_HUBS.has(f)))(
    'form %s has exactly one neighbour (no unintended hub)',
    (form) => {
      expect(aliasNeighbors(form)).toHaveLength(1);
    },
  );

  test('spokes of cydrownia are not neighbours of each other', () => {
    expect(aliasNeighbors('cydr polski')).not.toContain('dzik');
    expect(aliasNeighbors('cydr polski')).not.toContain('cydr dzik');
    expect(aliasNeighbors('dzik')).not.toContain('cydr polski');
    expect(aliasNeighbors('cydr dzik')).not.toContain('cydr polski');
  });

  test('normalizes raw labels to alias keys (#485, #814)', () => {
    expect(normalizeBrewery('Chyliczki')).toBe('chyliczki');
    expect(normalizeBrewery('Cydr Chyliczki')).toBe('cydr chyliczki');
    expect(normalizeBrewery('Cydr polski Brewery')).toBe('cydr polski');
    expect(normalizeBrewery('Cydrownia')).toBe('cydrownia');
    expect(normalizeBrewery('Magick road Brewery')).toBe('magick road');
    expect(normalizeBrewery('Magic Road')).toBe('magic road');
    expect(normalizeBrewery('Maddriver Brewery')).toBe('maddriver');
    expect(normalizeBrewery('Mad Driver')).toBe('mad driver');
  });
});

describe('Curated brewery alias batch for cider producers Vinkon and Cydr Royal (#826, #832)', () => {
  const PAIRS: ReadonlyArray<readonly [string, string]> = [
    ['vinkon', 'potega tradycji'],
    ['cydr royal', 'royal apple'],
  ];

  test.each(PAIRS)('resolves %s <-> %s symmetrically', (shop, untappd) => {
    expect(aliasNeighbors(shop)).toContain(untappd);
    expect(aliasNeighbors(untappd)).toContain(shop);
  });

  test.each(PAIRS.flat().filter((f) => !KNOWN_HUBS.has(f)))(
    'form %s has exactly one neighbour (no unintended hub)',
    (form) => {
      expect(aliasNeighbors(form)).toHaveLength(1);
    },
  );

  test('normalizes raw labels to alias keys (#826, #832)', () => {
    expect(normalizeBrewery('Vinkon')).toBe('vinkon');
    expect(normalizeBrewery('Potęga Tradycji')).toBe('potega tradycji');
    expect(normalizeBrewery('CYDR ROYAL')).toBe('cydr royal');
    expect(normalizeBrewery('Royal Apple')).toBe('royal apple');
  });

  test('cider alias keys do not cross-match confusable brands (#826, #832)', () => {
    // CYDR ROYAL (Royal Apple) must not link to Cidre Royal (Royal Fruit Garden)
    expect(aliasNeighbors('cydr royal')).not.toContain('royal fruit garden');
    expect(aliasNeighbors('cydr royal')).not.toContain('cidre royal');
    expect(aliasNeighbors('royal apple')).not.toContain('cidre royal');
    expect(aliasNeighbors('royal apple')).not.toContain('royal fruit garden');
    expect(aliasNeighbors('vinkon')).not.toContain('cydrownia');
  });
});

describe('Single-character brewery typo Berquell (#918)', () => {
  test('resolves berquell <-> bergquell lobau symmetrically', () => {
    expect(aliasNeighbors('berquell')).toEqual(['bergquell lobau']);
    expect(aliasNeighbors('bergquell lobau')).toContain('berquell');
  });

  // The #329 typo `bergqell` and this one are two spokes of the same brewery.
  test('bergquell lobau is a hub of exactly its two typo spokes', () => {
    expect(aliasNeighbors('bergquell lobau').sort()).toEqual(['bergqell', 'berquell']);
  });

  test('the two typo spokes are not neighbours of each other', () => {
    expect(aliasNeighbors('berquell')).not.toContain('bergqell');
    expect(aliasNeighbors('bergqell')).toEqual(['bergquell lobau']);
  });

  test('normalizes raw labels to alias keys (#918)', () => {
    expect(normalizeBrewery('Berquell Brewery')).toBe('berquell');
    expect(normalizeBrewery('Bergquell Brauerei Löbau')).toBe('bergquell lobau');
  });
});

describe('Double-s Dobrusska brewery alias (#970)', () => {
  test('resolves dobrusska <-> rodinny rampusak symmetrically', () => {
    expect(aliasNeighbors('dobrusska')).toEqual(['rodinny rampusak']);
    expect(aliasNeighbors('rodinny rampusak')).toContain('dobrusska');
  });

  test('rodinny rampusak is a hub of dobruska and dobrusska only', () => {
    expect(aliasNeighbors('rodinny rampusak').sort()).toEqual(['dobruska', 'dobrusska']);
  });

  test('spokes of rodinny rampusak are not neighbours of each other', () => {
    expect(aliasNeighbors('dobrusska')).not.toContain('dobruska');
    expect(aliasNeighbors('dobruska')).toEqual(['rodinny rampusak']);
  });

  test('normalizes raw labels to alias keys (#970)', () => {
    expect(normalizeBrewery('Dobrusska Brewery')).toBe('dobrusska');
    expect(normalizeBrewery('Rodinný pivovar Rampušák')).toBe('rodinny rampusak');
  });
});

describe('Brewery typo Kaziemierz (#977)', () => {
  test('resolves kaziemierz <-> kazimierz symmetrically and 1:1', () => {
    expect(aliasNeighbors('kaziemierz')).toEqual(['kazimierz']);
    expect(aliasNeighbors('kazimierz')).toEqual(['kaziemierz']);
  });

  test('normalizes raw labels to alias keys (#977)', () => {
    expect(normalizeBrewery('KAZIEMIERZ Brewery')).toBe('kaziemierz');
    expect(normalizeBrewery('Browar Kazimierz')).toBe('kazimierz');
  });
});

describe('X-mark <-> United Dutch Breweries hub pair (#731)', () => {
  test('resolves x mark <-> united dutch breweries symmetrically', () => {
    expect(aliasNeighbors('x mark')).toContain('united dutch breweries');
    expect(aliasNeighbors('united dutch breweries')).toContain('x mark');
  });

  test('x mark and united dutch breweries are hubs over their exact curated spokes', () => {
    expect(aliasNeighbors('x mark').sort()).toEqual(['united dutch breweries', 'x marks the hops']);
    expect(aliasNeighbors('united dutch breweries').sort()).toEqual(['trio stout', 'x mark']);
  });

  test('spokes do not leak across hubs (non-transitive)', () => {
    expect(aliasNeighbors('trio stout')).toEqual(['united dutch breweries']);
    expect(aliasNeighbors('x marks the hops')).toEqual(['x mark']);
    expect(aliasNeighbors('trio stout')).not.toContain('x mark');
    expect(aliasNeighbors('x marks the hops')).not.toContain('united dutch breweries');
  });
});

describe('Kapittel <-> Leroy Breweries brand alias (#1097)', () => {
  test('resolves kapittel <-> leroy breweries symmetrically and 1:1', () => {
    expect(aliasNeighbors('kapittel')).toEqual(['leroy breweries']);
    expect(aliasNeighbors('leroy breweries')).toEqual(['kapittel']);
  });

  test('normalizes raw labels to alias keys (#1097)', () => {
    expect(normalizeBrewery('Kapittel')).toBe('kapittel');
    expect(normalizeBrewery('Leroy Breweries')).toBe('leroy breweries');
  });
});

describe("Tennent Caledonian <-> Tennent's Caledonian possessive alias (#1206)", () => {
  test('resolves tennent caledonian <-> tennent s caledonian symmetrically and 1:1', () => {
    expect(aliasNeighbors('tennent caledonian')).toEqual(['tennent s caledonian']);
    expect(aliasNeighbors('tennent s caledonian')).toEqual(['tennent caledonian']);
  });

  test('normalizes raw labels to alias keys (#1206)', () => {
    expect(normalizeBrewery('Tennent Caledonian Brewery')).toBe('tennent caledonian');
    expect(normalizeBrewery("Tennent's Caledonian Brewery")).toBe('tennent s caledonian');
  });
});

describe('Nowy Gdańsk <-> Nowy Gdański brewery inflection alias (#1033)', () => {
  test('resolves nowy gdansk <-> nowy gdanski symmetrically and 1:1', () => {
    expect(aliasNeighbors('nowy gdansk')).toEqual(['nowy gdanski']);
    expect(aliasNeighbors('nowy gdanski')).toEqual(['nowy gdansk']);
  });

  test('normalizes raw labels to alias keys (#1033)', () => {
    expect(normalizeBrewery('Nowy Browar Gdańsk Brewery')).toBe('nowy gdansk');
    expect(normalizeBrewery('Nowy Browar Gdański')).toBe('nowy gdanski');
  });
});
