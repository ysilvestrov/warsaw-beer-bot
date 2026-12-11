import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderPage, renderDocs } from './render-docs';

describe('renderPage', () => {
  const html = renderPage({
    markdown: '# Title\n\nHello **world**.',
    lang: 'en',
    altLang: 'uk',
    altHref: '../install-uk/',
    homeHref: '../',
  });

  it('renders the markdown body to HTML', () => {
    expect(html).toContain('<h1>Title</h1>');
    expect(html).toContain('<strong>world</strong>');
  });

  it('sets the document language', () => {
    expect(html).toContain('<html lang="en">');
  });

  it('includes the language switch to the other guide', () => {
    expect(html).toContain('href="../install-uk/"');
    expect(html.toLowerCase()).toContain('українською');
  });

  it('links back to the landing page', () => {
    expect(html).toContain('href="../"');
  });

  it('is self-contained (no external asset references)', () => {
    expect(html).not.toMatch(/<link[^>]+href="http/);
    expect(html).not.toMatch(/<script[^>]+src=/);
  });

  it('defaults the document title to the setup guide title', () => {
    expect(html).toContain('<title>Warsaw Beer Overlay — Setup</title>');
  });
});

describe('renderPage — single-language page (e.g. changelog)', () => {
  const html = renderPage({
    markdown: '# Changelog\n\n## [0.12.0]\n\n- A change.',
    lang: 'en',
    title: 'Warsaw Beer Overlay — Changelog',
    homeHref: '../',
  });

  it('uses the provided title', () => {
    expect(html).toContain('<title>Warsaw Beer Overlay — Changelog</title>');
  });

  it('links back to the landing page', () => {
    expect(html).toContain('href="../"');
  });

  it('omits the alternate-language nav link when no alt language is given', () => {
    expect(html.toLowerCase()).not.toContain('українською');
    expect(html).not.toContain('Read in English');
    // Only the "← Home" link should be in the nav.
    const nav = html.slice(html.indexOf('<nav>'), html.indexOf('</nav>'));
    expect(nav.match(/<a /g) ?? []).toHaveLength(1);
  });

  it('renders the markdown body to HTML', () => {
    expect(html).toContain('<h1>Changelog</h1>');
  });
});

// Smoke test the real file-reading path against the actual repo sources, so a
// malformed changelog / install guide fails a PR rather than the Pages deploy.
describe('renderDocs (real repo files)', () => {
  const repoRoot = join(__dirname, '..');
  const rendered = renderDocs(repoRoot);
  const supportedShops = [
    'Beer Republic',
    'OneMoreBeer',
    'BeerFreak',
    'Bierloods22',
    'WineTime',
    'Hoptimaal',
    'Flasker',
    'Piwne Mosty',
    'Funkyshop',
    'Beershop',
    'Extra Magazin',
    'Bubbles Beers',
    'La Mundial',
  ];

  it('renders all four targets without throwing', () => {
    expect(rendered.map((r) => r.out).sort()).toEqual([
      'site/changelog/index.html',
      'site/install-uk/index.html',
      'site/install/index.html',
      'site/mcp-uk/index.html',
    ]);
  });

  it('the MCP guide names the exact symptom of a missing token', () => {
    // The live probe (docs/pr-evidence/2026-09-10-mcp-client-probe.md) showed Claude Code
    // reports a forgotten token as an OAuth/DCR failure that never says "token". Without
    // this sentence on the page, every mistyped token sends someone hunting a problem
    // that does not exist.
    const mcp = rendered.find((r) => r.out === 'site/mcp-uk/index.html');
    expect(mcp).toBeDefined();
    expect(mcp!.html).toContain('Dynamic Client Registration');
    expect(mcp!.html).toContain('beer-api.ysilvestrov-ai.uk/mcp');
  });

  it('renders the real changelog with the changelog title and a version entry', () => {
    const changelog = rendered.find((r) => r.out === 'site/changelog/index.html');
    expect(changelog).toBeDefined();
    expect(changelog!.html).toContain('<title>Warsaw Beer Overlay — Changelog</title>');
    // The real CHANGELOG uses "## [x.y.z]" headings -> <h2>[x.y.z]</h2>.
    expect(changelog!.html).toMatch(/<h2[^>]*>\[\d+\.\d+\.\d+\]/);
    expect(changelog!.html).toContain('href="../"'); // ← Home
    expect(changelog!.html.toLowerCase()).not.toContain('українською');
  });

  it('documents the complete shop directory and popup navigation on every install page', () => {
    const installPages = rendered.filter((r) => r.out.startsWith('site/install'));
    const screenshotPaths = [
      'site/assets/popup-supported-shops-collapsed.png',
      'site/assets/popup-supported-shops-expanded.png',
    ];

    for (const page of installPages) {
      for (const shop of supportedShops) expect(page.html).toContain(shop);
      expect(page.html).toContain('../assets/popup-supported-shops-collapsed.png');
      expect(page.html).toContain('../assets/popup-supported-shops-expanded.png');
      expect(page.html).toContain('Supported shops');
    }

    for (const path of screenshotPaths) {
      expect(readFileSync(join(repoRoot, path)).subarray(0, 8)).toEqual(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      );
    }
  });

  it('keeps the homepage supported-shop list complete', () => {
    const homepage = readFileSync(join(repoRoot, 'site/index.html'), 'utf8');

    for (const shop of supportedShops) expect(homepage).toContain(shop);
  });

  it('the Pages workflow rebuilds when the MCP guide changes', () => {
    // A page whose source is outside the paths filter is published once and then never
    // updated again, silently.
    const yml = readFileSync(join(__dirname, '..', '.github/workflows/pages.yml'), 'utf8');
    expect(yml).toContain('docs/mcp-uk.md');
  });
});
