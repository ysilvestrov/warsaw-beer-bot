import { describe, expect, test } from 'vitest';
import { familiesContradict, nameStyleFamilies, styleCompatibleRows, styleFamiliesContradict, styleGateFor } from './style-veto';

describe('nameStyleFamilies', () => {
  test('a brand plus style word yields that family', () => {
    expect([...nameStyleFamilies('WRCLW Pils 12,5°', 'Stu Mostów Brewery')]).toEqual(['Lager']);
  });

  test('every family present is collected, not only the first', () => {
    expect([...nameStyleFamilies('Black IPA Stout', 'X')].sort()).toEqual(['IPA', 'Stout']);
  });

  test('a name without a style word yields the empty set', () => {
    expect([...nameStyleFamilies('WRCLW Schöps', 'WRCLW')]).toEqual([]);
  });

  test('a family word that belongs to the brewery is not a style of the beer', () => {
    expect([...nameStyleFamilies('Porter Brewing Hazy Thing', 'Porter Brewing')]).toEqual([]);
  });

  test('pale + ale is Pale Ale', () => {
    expect([...nameStyleFamilies('Brand Pale Ale', 'X')]).toEqual(['Pale Ale']);
  });

  test('india + pale + ale is IPA, not Pale Ale', () => {
    expect([...nameStyleFamilies('Chmieleniec India Pale Ale', 'X')]).toEqual(['IPA']);
  });

  test('pastry does not add Sour next to a loud family', () => {
    expect([...nameStyleFamilies('Brand Pastry Stout', 'X')]).toEqual(['Stout']);
  });

  test('pastry alone still means Sour', () => {
    expect([...nameStyleFamilies('Brand Pastry Mango', 'X')]).toEqual(['Sour']);
  });

  test('pastry next to an explicit sour keeps Sour', () => {
    expect([...nameStyleFamilies('Brand Pastry Sour Stout', 'X')].sort()).toEqual(['Sour', 'Stout']);
  });

  test('empty name yields the empty set', () => {
    expect([...nameStyleFamilies('', 'X')]).toEqual([]);
  });
});

describe('styleFamiliesContradict', () => {
  test('Pils against Baltic Porter contradicts', () => {
    expect(styleFamiliesContradict('WRCLW Pils 12,5°', 'Stu Mostów Brewery', 'WRCLW Baltic Porter Nitro', 'Stu Mostów Brewery')).toBe(true);
  });

  test('a shared family does not contradict', () => {
    expect(styleFamiliesContradict('Black IPA Stout', 'X', 'Imperial Stout', 'X')).toBe(false);
  });

  test('a side without a style word is no evidence', () => {
    expect(styleFamiliesContradict('WRCLW Pils', 'WRCLW', 'WRCLW Schöps', 'WRCLW')).toBe(false);
    expect(styleFamiliesContradict('WRCLW Schöps', 'WRCLW', 'WRCLW Pils', 'WRCLW')).toBe(false);
  });

  test('India Pale Ale against IPA does not contradict', () => {
    expect(styleFamiliesContradict('Chmieleniec India Pale Ale', 'X', 'Chmieleniec IPA', 'X')).toBe(false);
  });

  test('APA against IPA contradicts', () => {
    expect(styleFamiliesContradict('Uwaga APA', 'Uwaga Piwo Brewery', 'Uwaga IPA', 'UWAGA PIWO Brewery')).toBe(true);
  });

  test('Pastry Stout against Pastry Sour contradicts', () => {
    expect(styleFamiliesContradict('Brand Pastry Stout', 'X', 'Brand Pastry Sour', 'X')).toBe(true);
  });

  test('Pastry Stout against Imperial Stout does not contradict', () => {
    expect(styleFamiliesContradict('Brand Pastry Stout', 'X', 'Brand Imperial Stout', 'X')).toBe(false);
  });

  test('Pils against Lager is one family and does not contradict (#1068)', () => {
    expect(styleFamiliesContradict('Uwaga Pils', 'X', 'Uwaga Lager', 'X')).toBe(false);
  });

  test('a style-only name contradicts another style-only name', () => {
    expect(styleFamiliesContradict('Stout', 'X', 'Pils 12°', 'X')).toBe(true);
  });
});

describe('familiesContradict', () => {
  test('disjoint non-empty sets contradict', () => {
    expect(familiesContradict(new Set(['Lager']), new Set(['Porter']))).toBe(true);
  });
  test('an empty side never contradicts', () => {
    expect(familiesContradict(new Set(), new Set(['Porter']))).toBe(false);
    expect(familiesContradict(new Set(['Lager']), new Set())).toBe(false);
  });
});

describe('styleGateFor', () => {
  test('keeps everything and never vetoes for an input without a style word', () => {
    const gate = styleGateFor('WRCLW Schöps', 'WRCLW');
    expect(gate.keep('WRCLW Baltic Porter Nitro', 'WRCLW')).toBe(true);
    expect(gate.vetoed).toBe(false);
  });

  test('drops a contradicting candidate and remembers it', () => {
    const gate = styleGateFor('Bałtycki Basior Weizen 12°', 'ALEBROWAR Brewery');
    expect(gate.vetoed).toBe(false);
    expect(gate.keep('Bałtycki Basior Pils', 'AleBrowar')).toBe(false);
    expect(gate.vetoed).toBe(true);
  });

  test('a style-less candidate does not confirm, a same-family one does', () => {
    const gate = styleGateFor('Bałtycki Basior Weizen 12°', 'ALEBROWAR Brewery');
    expect(gate.confirms('Bałtycki Basior Bezalkoholowe', 'AleBrowar')).toBe(false);
    expect(gate.confirms('Bałtycki Basior Hefeweizen', 'AleBrowar')).toBe(true);
  });
});

describe('styleCompatibleRows', () => {
  const rows = ['Uwaga IPA', 'Uwaga', 'UWAGA APA'];
  const pick = (name: string) => styleCompatibleRows(name, 'X', rows, (r) => r, () => 'X');

  test('without a veto every row stays', () => {
    expect(pick('Uwaga')).toEqual(rows);
  });

  test('after a veto only rows confirming the family stay', () => {
    expect(pick('Uwaga APA')).toEqual(['UWAGA APA']);
  });

  test('an empty pool stays empty', () => {
    expect(styleCompatibleRows('Uwaga APA', 'X', [], (r: string) => r, () => 'X')).toEqual([]);
  });
});
