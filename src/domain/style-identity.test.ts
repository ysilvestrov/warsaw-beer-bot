import { describe, expect, it } from 'vitest';
import { styleNameIdentity, styleTranslationGroup, qualifiedNameIdentity, survivingRawNameTokens } from './style-identity';

describe('styleNameIdentity', () => {
  it('strips extract grades and specs while keeping the style word', () => {
    expect(styleNameIdentity('Pils 12°', 'zakladowy')).toBe('pils');
    expect(styleNameIdentity('Pils 12,0°', 'remeslo')).toBe('pils');
    expect(styleNameIdentity('WEIZEN 12°', 'kraftwerk remeslo')).toBe('weizen');
    expect(styleNameIdentity('Weizen 12,5°', 'trzech kumpli')).toBe('weizen');
    expect(styleNameIdentity('LAGER 10.5°', 'funky fluid')).toBe('lager');
    expect(styleNameIdentity('Session IPA 12°', 'nieczajna')).toBe('session ipa');
    expect(styleNameIdentity('Dry Stout 16°', 'maryensztadt')).toBe('dry stout');
    expect(styleNameIdentity('Saison 12,5°', 'palatum')).toBe('saison');
  });

  it('keeps style word from unadorned names', () => {
    expect(styleNameIdentity('Pils', 'zakladowy')).toBe('pils');
    expect(styleNameIdentity('WEIZEN', 'kraftwerk remeslo')).toBe('weizen');
    expect(styleNameIdentity('Stout', 'magic road')).toBe('stout');
    expect(styleNameIdentity('LAGER', 'magic road')).toBe('lager');
  });

  it('preserves numeric names when raw name is purely numeric', () => {
    expect(styleNameIdentity('21', 'funky fluid')).toBe('21');
    expect(styleNameIdentity('10', 'kamenice')).toBe('10');
  });

  it('strips brewery brand echo from candidate name', () => {
    expect(styleNameIdentity('Lager Trzech Kumpli', 'trzech kumpli')).toBe('lager');
    expect(styleNameIdentity('Browar Zakładowy Pils', 'zakladowy')).toBe('pils');
    expect(styleNameIdentity('Saison (MBC)', 'palatum')).toBe('saison');
  });

  it('distinguishes distinct styles and numbers', () => {
    expect(styleNameIdentity('Stout', 'magic road')).not.toBe(styleNameIdentity('LAGER', 'magic road'));
    expect(styleNameIdentity('Pils 12°', 'remeslo')).not.toBe(styleNameIdentity('WEIZEN', 'remeslo'));
    expect(styleNameIdentity('LAGER 10.5°', 'funky fluid')).not.toBe(styleNameIdentity('21', 'funky fluid'));
  });
});

describe('styleTranslationGroup (#843)', () => {
  it('classifies pure single-language and bilingual style names into hefeweizen or witbier', () => {
    expect(styleTranslationGroup('Psenicne 12°', 'primator')).toBe('hefeweizen');
    expect(styleTranslationGroup('Weizen', 'primator')).toBe('hefeweizen');
    expect(styleTranslationGroup('Weissbier', 'kaiserdom')).toBe('hefeweizen');
    expect(styleTranslationGroup('HOEGAARDEN WHITE 11,7°', 'hoegaarden')).toBe('witbier');
    expect(styleTranslationGroup('Hoegaarden Wit / Blanche', 'hoegaarden')).toBe('witbier');
    expect(styleTranslationGroup('Blanche', 'd achouffe')).toBe('witbier');
  });

  it('returns null for qualified, non-style, mixed-group, and symbolic-marker names', () => {
    expect(styleTranslationGroup('Hoegaarden White IPA', 'hoegaarden')).toBeNull();
    expect(styleTranslationGroup('CHONK: White Chocolate', 'drekker')).toBeNull();
    expect(styleTranslationGroup('Friedenfelser Hefeweizen Leicht', 'friedenfelser')).toBeNull();
    expect(styleTranslationGroup('Weizen (2024)', 'primator')).toBeNull();
    expect(styleTranslationGroup('Classic: Weizen', 'primator')).toBeNull();
    expect(styleTranslationGroup('White beer', 'hoegaarden')).toBeNull();
    expect(styleTranslationGroup('Wheat Wine', 'primator')).toBeNull();
    expect(styleTranslationGroup('Marcowe', 'primator')).toBeNull();
    expect(styleTranslationGroup('Weizen Blanche', 'primator')).toBeNull();
    expect(styleTranslationGroup('White+', 'hoegaarden')).toBeNull();
    expect(styleTranslationGroup('White +', 'hoegaarden')).toBeNull();
    expect(styleTranslationGroup('Wit+', 'hoegaarden')).toBeNull();
    expect(styleTranslationGroup('White#2', 'hoegaarden')).toBeNull();
    expect(styleTranslationGroup('White Hoegaarden+', 'hoegaarden')).toBeNull();
    expect(styleTranslationGroup('White/Hoegaarden+', 'hoegaarden')).toBeNull();
    expect(styleTranslationGroup('White Brewery+', 'hoegaarden')).toBeNull();
    expect(styleTranslationGroup('The+ Wit Blanche', 'hoegaarden')).toBeNull();
  });

  it('exposes qualifiedNameIdentity and survivingRawNameTokens consistently', () => {
    expect(qualifiedNameIdentity('Weizen (2024) 12°', 'primator')).toBe('weizen 2024');
    expect(survivingRawNameTokens('Hoegaarden Wit / Blanche', 'hoegaarden')).toEqual(['Wit', 'Blanche']);
    expect(survivingRawNameTokens('White+', 'hoegaarden')).toEqual(['White+']);
    expect(survivingRawNameTokens('Moczybroda: LSD', 'moczybroda')).toEqual(['LSD']);
  });
});

describe('styleTranslationGroup hyphenated and two-token Hefe-Weizen (#1216)', () => {
  it('accepts Hefe-Weizen and Weißbier / Hefe-Weizen in hefeweizen group', () => {
    expect(styleTranslationGroup('Hefe-Weizen', 'erdinger')).toBe('hefeweizen');
    expect(styleTranslationGroup('Hefe\u2011Weizen', 'erdinger')).toBe('hefeweizen');
    expect(styleTranslationGroup('Weißbier / Hefe-Weizen', 'erdinger')).toBe('hefeweizen');
    expect(styleTranslationGroup('Erdinger Hefe-Weizen', 'erdinger')).toBe('hefeweizen');
    expect(styleTranslationGroup('Erdinger Weißbier / Hefe-Weizen', 'erdinger')).toBe('hefeweizen');
  });

  it('rejects symbolic markers, standalone hefe, multi-word descriptors, and qualifiers', () => {
    expect(styleTranslationGroup('White+', 'hoegaarden')).toBeNull();
    expect(styleTranslationGroup('White +', 'hoegaarden')).toBeNull();
    expect(styleTranslationGroup('Wit+', 'hoegaarden')).toBeNull();
    expect(styleTranslationGroup('White#2', 'hoegaarden')).toBeNull();
    expect(styleTranslationGroup('White beer', 'hoegaarden')).toBeNull();
    expect(styleTranslationGroup('Hefe', 'erdinger')).toBeNull();
    expect(styleTranslationGroup('Hefe Dunkel', 'erdinger')).toBeNull();
    expect(styleTranslationGroup('Hefe-Weizen Leicht', 'erdinger')).toBeNull();
    expect(styleTranslationGroup('Hefe-Weizen (2024)', 'erdinger')).toBeNull();
    expect(styleTranslationGroup('Hefe-', 'erdinger')).toBeNull();
  });
});
