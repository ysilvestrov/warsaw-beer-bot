import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as cheerio from 'cheerio';
import * as domutils from 'domutils';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..');
const source = join(root, 'deploy/vendor/domutils-compat');
const installed = join(root, 'node_modules/domutils');

describe('domutils compatibility package (#1168)', () => {
  it.each(['index.js', 'index.d.ts', 'package.json'])('installs %s exactly as in deploy/vendor/domutils-compat', (file) => {
    expect(readFileSync(join(installed, file), 'utf8')).toBe(readFileSync(join(source, file), 'utf8'));
  });

  it('is still needed: cheerio asks for domutils 3', () => {
    const { dependencies } = JSON.parse(readFileSync(join(root, 'node_modules/cheerio/package.json'), 'utf8'));
    expect(
      dependencies.domutils,
      'cheerio changed its domutils range: review each override separately, see §4 of docs/superpowers/specs/2026-12/2026-12-23-1168-domutils-compat-design.md',
    ).toBe('^3.2.2');
  });

  it('puts back the six node checks domutils 4 dropped', () => {
    const $ = cheerio.load('<a>text<!--comment--><![CDATA[data]]><b/></a>', { xml: true });
    const document = $.root()[0];
    const a = $('a')[0];
    const [text, comment, cdata, b] = a.children;
    const nodes = [document, a, text, comment, cdata, b];

    expect(nodes.map((n) => domutils.isDocument(n))).toEqual([true, false, false, false, false, false]);
    expect(nodes.map((n) => domutils.isTag(n))).toEqual([false, true, false, false, false, true]);
    expect(nodes.map((n) => domutils.isText(n))).toEqual([false, false, true, false, false, false]);
    expect(nodes.map((n) => domutils.isComment(n))).toEqual([false, false, false, true, false, false]);
    expect(nodes.map((n) => domutils.isCDATA(n))).toEqual([false, false, false, false, true, false]);
    // domhandler asks whether a node can have children, so an empty element counts.
    expect(nodes.map((n) => domutils.hasChildren(n))).toEqual([true, true, false, false, true, true]);
  });

  it('serves cheerio selectors', () => {
    const $ = cheerio.load(
      '<ul><li class="tap">Pils <b>5%</b></li><li>Porter <b>8%</b></li><li class="tap">IPA <b>6%</b></li></ul>',
    );

    expect($('.tap').map((_, el) => $(el).text()).get()).toEqual(['Pils 5%', 'IPA 6%']);
    expect($('li:contains("Porter")').text()).toBe('Porter 8%');
    expect($('li:nth-child(3)').text()).toBe('IPA 6%');
    expect($('ul').find('li.tap').find('b').map((_, el) => $(el).text()).get()).toEqual(['5%', '6%']);
  });
});
