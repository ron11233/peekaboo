// The selector builder of ticket #25 (Seam 2 of the spec): for a clicked element, one selector
// that matches exactly that element, plus up to 4 alternatives. Nothing is started but a local
// headless Chromium (`npx playwright install chromium`); no Docker.
//
// R1  The chosen selector, and every alternative, matches exactly the clicked element, in
//     Chromium and in cheerio (it parses there and matches one element of the page's HTML).
// R2  A stable ID or data attribute is preferred over position; a generated ID loses to a data
//     attribute; data-testid, data-test, data-qa and data-cy come before other data attributes;
//     data attribute values longer than 100 characters are skipped.
// R3  IDs and class names that look generated are ranked low, by each of the 4 rules of the
//     agreed plan; price, main-content, item_title, h1 and col-2 are not generated.
// R4  The other candidates are returned as alternatives: at most 4, best first, no duplicates,
//     the chosen selector not repeated.
// R5  Repeated items under a stable ancestor get a selector anchored to it; repeated items with
//     nothing stable, and deep nesting with nothing stable, get the position path.
// R6  An ID with special characters is escaped and still matches.
// R7  An element in a shadow root, or not attached to the document, gives null.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { load } from 'cheerio';
import { chromium } from 'playwright';
import { path } from './helpers.mjs';

const page = (body) =>
  `<!DOCTYPE html><html><head><title>Sample</title></head><body>${body}</body></html>`;

let browser;
before(async () => {
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
});

// Loads `html` in Chromium, finds the clicked element with the expression `find`, and returns
// what buildSelectors gives for it. Each returned selector is checked in Chromium and in cheerio
// (R1), so every test also checks R1.
async function build(html, find, { cheerio = true } = {}) {
  const source = readFileSync(path('extension', 'selector.js'), 'utf8');
  const tab = await browser.newPage();
  try {
    await tab.setContent(html);
    await tab.addScriptTag({
      type: 'module',
      content: `${source}\nwindow.buildSelectors = buildSelectors;`,
    });
    await tab.waitForFunction(() => typeof window.buildSelectors === 'function', null, {
      timeout: 5_000,
    });
    // The page must be the same tree as cheerio's, without the script tag added above.
    await tab.evaluate(() => document.querySelectorAll('script').forEach((s) => s.remove()));
    const seen = await tab.evaluate(`(() => {
      const element = ${find};
      const all = [...document.querySelectorAll('*')];
      const result = window.buildSelectors(element);
      const matches = result
        ? [result.selector, ...result.alternatives].map((s) =>
            [...document.querySelectorAll(s)].map((e) => all.indexOf(e)))
        : null;
      return { result, index: all.indexOf(element), matches };
    })()`);
    const { result } = seen;
    if (result === null) return null;

    assert.equal(typeof result.selector, 'string');
    assert.ok(Array.isArray(result.alternatives), 'alternatives is not an array');
    const selectors = [result.selector, ...result.alternatives];
    assert.ok(result.alternatives.length <= 4, `more than 4 alternatives: ${selectors}`);
    assert.equal(new Set(selectors).size, selectors.length, `duplicates: ${selectors}`);

    selectors.forEach((s, i) => {
      assert.deepEqual(seen.matches[i], [seen.index], `Chromium: ${s} does not match exactly the element`);
    });
    if (cheerio) {
      const $ = load(html);
      const all = $('*').toArray();
      for (const s of selectors) {
        let found;
        assert.doesNotThrow(() => (found = $(s).toArray()), `cheerio cannot parse ${s}`);
        assert.deepEqual(found.map((e) => all.indexOf(e)), [seen.index], `cheerio: ${s} does not match exactly the element`);
      }
    }
    return result;
  } finally {
    await tab.close();
  }
}

test('[R1][R2] a stable ID is chosen', async () => {
  const html = page('<main><p id="intro" class="lead">Hello</p><p class="lead">Bye</p></main>');
  const result = await build(html, "document.querySelector('p')");
  assert.equal(result.selector, '#intro');
});

test('[R1][R2][R3] a generated ID with a data-testid: the data attribute is chosen', async () => {
  const html = page('<main><button id=":r7:" data-testid="buy">Buy</button></main>');
  const result = await build(html, "document.querySelector('button')");
  assert.equal(result.selector, '[data-testid="buy"]');
  // The generated ID is still offered, after the data attribute.
  assert.ok(result.alternatives.includes('#\\:r7\\:'), `alternatives: ${result.alternatives}`);
});

test('[R1][R2] data-testid, data-test, data-qa and data-cy come before other data attributes', async () => {
  const html = page('<main><a data-role="nav" data-cy="home" href="/">Home</a><a href="/x">X</a></main>');
  const result = await build(html, "document.querySelector('a')");
  assert.equal(result.selector, '[data-cy="home"]');
  assert.deepEqual(result.alternatives.slice(0, 1), ['[data-role="nav"]']);
});

test('[R1][R2] a data attribute value longer than 100 characters is skipped', async () => {
  const long = 'x'.repeat(101);
  const html = page(`<main><div data-testid="${long}" data-qa="box">A</div><div>B</div></main>`);
  const result = await build(html, "document.querySelector('div')");
  assert.equal(result.selector, '[data-qa="box"]');
  const all = [result.selector, ...result.alternatives];
  assert.ok(!all.some((s) => s.includes('data-testid')), `a long value was used: ${all}`);
});

test('[R1][R3] a generated ID with a stable class: the class candidate is chosen', async () => {
  // One example of each rule: (1) known prefix, (2) React ID, (3) mixed segment of 6+
  // characters, (3) segment ending in 5+ digits, (4) longer than 40 characters.
  const generated = [
    'css-123',
    ':r5:',
    '«r9»',
    'btn-a1b2c3',
    'item-123456',
    'this-is-a-very-long-but-human-written-name-for-a-box',
  ];
  for (const id of generated) {
    const html = page(`<main><span id="${id}" class="price">10</span><span>20</span></main>`);
    const result = await build(html, "document.querySelector('span')");
    assert.equal(result.selector, 'span.price', `for the ID ${id}`);
    // Ranked low, not dropped: still offered as an alternative.
    assert.ok(
      result.alternatives.some((s) => s.startsWith('#')),
      `for the ID ${id}, alternatives: ${result.alternatives}`,
    );
  }
});

test('[R1][R3] a generated class is ranked after a stable one', async () => {
  for (const generated of ['jsx-42', 'sc-bdVaJa', 'css-1a2b3c']) {
    const html = page(`<main><p class="${generated} intro">A</p><p>B</p></main>`);
    const result = await build(html, "document.querySelector('p')");
    assert.equal(result.selector, 'p.intro', `for the class ${generated}`);
  }
});

test('[R1][R3] price, main-content, item_title, h1 and col-2 are not treated as generated', async () => {
  for (const id of ['price', 'main-content', 'item_title', 'h1', 'col-2']) {
    const html = page(`<main><span id="${id}" class="label">10</span><span>20</span></main>`);
    const result = await build(html, "document.querySelector('span')");
    assert.equal(result.selector, `#${id}`, `for the ID ${id}`);
  }
  const html = page('<main><span class="item_title">A</span><span>B</span></main>');
  const result = await build(html, "document.querySelector('span')");
  assert.equal(result.selector, 'span.item_title');
});

test('[R1][R4] other candidates are alternatives: at most 4, best first, no duplicates', async () => {
  const html = page(
    '<main><div id="product"><button id="buy" data-testid="buy-btn" data-qa="buy" ' +
      'data-track="cta" class="btn primary">Buy</button></div></main>',
  );
  const result = await build(html, "document.querySelector('button')");
  assert.equal(result.selector, '#buy');
  assert.deepEqual(result.alternatives, [
    '[data-testid="buy-btn"]',
    '[data-qa="buy"]',
    '[data-track="cta"]',
    'button.btn.primary',
  ]);
});

test('[R1][R5] repeated items under a stable ancestor get an anchored selector', async () => {
  const html = page(
    '<ul>' +
      '<li class="item" id="product-1"><span class="price">10</span></li>' +
      '<li class="item" id="product-2"><span class="price">20</span></li>' +
      '<li class="item" id="product-3"><span class="price">30</span></li>' +
      '</ul>',
  );
  const result = await build(html, "document.querySelectorAll('span')[1]");
  assert.equal(result.selector, '#product-2 > span.price');
});

test('[R1][R5] repeated items with nothing stable get the position path', async () => {
  const html = page(
    '<ul><li class="item">A</li><li class="item">B</li><li class="item">C</li></ul>',
  );
  const result = await build(html, "document.querySelectorAll('li')[1]");
  assert.equal(result.selector, 'body > ul > li:nth-of-type(2)');
});

test('[R1][R5] deep nesting with nothing stable gets the position path', async () => {
  const html = page(
    '<main><div><span>A</span></div><div><section><div><p>x</p><p>y</p></div></section>' +
      '<span>B</span></div></main>',
  );
  const result = await build(html, "document.querySelectorAll('p')[1]");
  assert.equal(result.selector, 'body > main > div:nth-of-type(2) > section > div > p:nth-of-type(2)');
  assert.deepEqual(result.alternatives, []);

  const second = await build(html, "document.querySelectorAll('span')[1]");
  assert.equal(second.selector, 'body > main > div:nth-of-type(2) > span');
});

test('[R1][R6] an ID with special characters is escaped and still matches', async () => {
  const html = page('<main><div id="a.b:c">A</div><div>B</div></main>');
  const result = await build(html, "document.querySelector('div')");
  assert.equal(result.selector, '#a\\.b\\:c');
});

test('[R1][R6] a data attribute value with a quote still matches', async () => {
  const html = page(`<main><div data-testid='say "hi"'>A</div><div>B</div></main>`);
  const result = await build(html, "document.querySelector('div')");
  assert.ok(result.selector.startsWith('[data-testid='), `selector: ${result.selector}`);
});

test('[R7] an element inside a shadow root gives null', async () => {
  const html = page('<main><div id="host"></div></main>');
  const setup = `(() => {
    const host = document.querySelector('#host');
    host.attachShadow({ mode: 'open' }).innerHTML = '<span id="inside">x</span>';
    return host.shadowRoot.querySelector('span');
  })()`;
  assert.equal(await build(html, setup, { cheerio: false }), null);
  // The host itself, in the document, still gets a selector.
  const host = await build(html, "document.querySelector('#host')");
  assert.equal(host.selector, '#host');
});

test('[R7] an element not attached to the document gives null', async () => {
  const html = page('<main><div id="here">A</div></main>');
  const detached = `(() => {
    const el = document.createElement('div');
    el.id = 'here';
    return el;
  })()`;
  assert.equal(await build(html, detached, { cheerio: false }), null);
  const attached = await build(html, "document.querySelector('#here')");
  assert.equal(attached.selector, '#here');
});

// Added in round 2, after the freeze.
test('[R1][R6] a data attribute name with . or : is escaped and still matches', async () => {
  const html = page('<main><div data-a.b="x">A</div><div data-v:on="y">B</div><div>C</div></main>');
  const first = await build(html, "document.querySelectorAll('div')[0]");
  assert.equal(first.selector, '[data-a\\.b="x"]');
  const second = await build(html, "document.querySelectorAll('div')[1]");
  assert.equal(second.selector, '[data-v\\:on="y"]');
  // On an ancestor too.
  const nested = page('<main><section data-x.y="z"><p>A</p><p>B</p></section><p>C</p></main>');
  const inner = await build(nested, "document.querySelectorAll('p')[1]");
  assert.equal(inner.selector, '[data-x\\.y="z"] > p:nth-of-type(2)');
});

test('[R1][R5] the anchor is the nearest stable ancestor that matches one element alone', async () => {
  const html = page(
    '<div id="products"><ul>' +
      '<li data-kind="row"><span class="price">10</span></li>' +
      '<li data-kind="row"><span class="price">20</span></li>' +
      '</ul></div>' +
      '<div><ul><li data-kind="row"><span class="price">30</span></li></ul></div>',
  );
  const result = await build(html, "document.querySelectorAll('span')[1]");
  assert.equal(result.selector, '#products > ul > li:nth-of-type(2) > span.price');
});
