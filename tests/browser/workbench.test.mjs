import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { analyze, expandCertificate } from '../../src/frontier.mjs';
import { rankProbes } from '../../src/probes.mjs';
import { createAnalysisService, loadSeed, startServer } from '../../src/service.mjs';
import { chromium, until } from './chromium.mjs';

const sha = char => char.repeat(40);
const control = id => 'document.getElementById(' + JSON.stringify(id) + ')';
const value = (id, expression) => '(' + control(id) + '.value = ' + JSON.stringify(expression) +
  ', ' + control(id) + '.dispatchEvent(new Event("input", { bubbles: true })))';
const activate = id => control(id) + '.click()';
const outcome = id => control(id) + '.textContent';
const ready = 'document.querySelectorAll(".commit").length === 5';
const seed = await loadSeed();
const seedSHA = source => seed.reports.find(report => report.source === source).sha;
const root = seedSHA('base.xml');
const main = seedSHA('main.xml');
const merge = seedSHA('merge.xml');
const tip = seedSHA('followup.xml');
const branch = seed.refs.find(({ name }) => name.endsWith('/checkout')).sha;
const short = sha => sha.slice(0, 8);

async function assertInvestigation(page, sha, state, evidence, failing = [], edges = []) {
  if (failing.length) await page.wait('/Witness assigns/.test(' + outcome('certificate') + ')', 'selected witness');
  const actual = await page.evaluate(`({
    selected: document.querySelector('.commit[aria-pressed="true"]')?.dataset.sha,
    inspector: document.querySelector('#inspector-body code.sha')?.textContent,
    state: document.getElementById('inspect-state').textContent,
    commits: [...document.querySelectorAll('.commit.witness')].map(node => node.dataset.sha).sort(),
    edges: [...document.querySelectorAll('.edge.witness')].map(node => [node.dataset.parent, node.dataset.child]).sort()
  })`);
  assert.deepEqual(actual, { selected: sha, inspector: sha, state, commits: failing.sort(), edges: edges.sort() });
  assert.match(await page.evaluate(outcome('inspector-body')), evidence);
}

async function assertNoHorizontalOverflow(page, viewport) {
  const dimensions = await page.evaluate(`({
    width: window.innerWidth,
    height: window.innerHeight,
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.scrollingElement.scrollWidth
  })`);
  assert.deepEqual([dimensions.width, dimensions.height], [viewport.width, viewport.height]);
  // A classic vertical scrollbar reduces the root's available layout width.
  assert.equal(dimensions.scrollWidth, dimensions.clientWidth, 'page-level horizontal overflow');
}

async function fixture(t, { override, layout } = {}) {
  const real = createAnalysisService({ analyze, expandCertificate, rankProbes });
  let assetRoot;
  if (layout) {
    const directory = await mkdtemp(join(tmpdir(), 'frontier-' + layout + '-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const ui = new URL('../../src/ui/', import.meta.url);
    await Promise.all(['styles.css', 'app.mjs'].map(file => cp(new URL(file, ui), join(directory, file))));
    const html = await readFile(new URL('index.html', ui), 'utf8');
    await writeFile(join(directory, 'index.html'), html.replace('<html ', '<html data-layout="' + layout + '" '));
    assetRoot = new URL('./', pathToFileURL(join(directory, 'index.html')));
  }
  const server = await startServer({ service: override ? override(real) : real, seed: await loadSeed(), open: false, assetRoot });
  t.after(server.close);
  return server.url;
}

async function capture(page, layout, viewport, suffix = '') {
  if (!process.env.CAPTURE_UI_REVIEW) return;
  const png = await page.screenshot();
  assert.equal(png.readUInt32BE(16), viewport.width);
  assert.equal(png.readUInt32BE(20), viewport.height);
  const filename = layout + '-' + viewport.width + 'x' + viewport.height + suffix + '.png';
  await writeFile(new URL('../../docs/ui-review/' + filename, import.meta.url), png);
}

const viewports = [
  { width: 1440, height: 900 },
  { width: 390, height: 844, mobile: true },
];

test('isolated candidates serve the same incident through the loopback fixture', async t => {
  const [lanes, timeline] = await Promise.all(['lanes', 'timeline'].map(layout => fixture(t, { layout })));
  const read = async (base, path) => {
    const response = await fetch(base + path);
    assert.equal(response.status, 200, path);
    return response;
  };
  const [lanePage, timelinePage, laneSeed, timelineSeed] = await Promise.all([
    read(lanes, '/').then(response => response.text()),
    read(timeline, '/').then(response => response.text()),
    read(lanes, '/api/seed').then(response => response.json()),
    read(timeline, '/api/seed').then(response => response.json()),
  ]);
  assert.match(lanePage, /<html data-layout="lanes"/);
  assert.equal(timelinePage, lanePage.replace('data-layout="lanes"', 'data-layout="timeline"'));
  assert.deepEqual(laneSeed, timelineSeed);
  await Promise.all([read(lanes, '/app.mjs'), read(timeline, '/styles.css')]);
});

for (const layout of ['lanes', 'timeline']) {
  for (const viewport of viewports) {
    test(layout + ' renders at ' + viewport.width + '×' + viewport.height, { timeout: 45000 }, async t => {
      const url = await fixture(t, { layout });
      const page = await chromium(t, viewport);
      await page.navigate(url);
      await page.wait(ready, 'sample commits');
      assert.equal(await page.evaluate(outcome('inspect-title')), short(merge));
      assert.equal(await page.evaluate(outcome('candidate-count')), '3');
      await assertInvestigation(page, merge, 'Mixed', new RegExp(`Merge parents.*${short(main)}.*${short(branch)}.*merge.xml`, 's'),
        [merge, tip], [[merge, tip]]);
      assert.equal(await page.evaluate('document.querySelectorAll("path.edge").length'), 5);
      assert.match(await page.evaluate(outcome('graph')), /feature\/checkout/);
      await assertNoHorizontalOverflow(page, viewport);
      await page.wait('/Witness assigns/.test(' + outcome('certificate') + ')', 'initial witness');
      await capture(page, layout, viewport);

      const focus = 'document.activeElement';
      for (let index = 0; index < 16; index++) {
        await page.key('Tab', 'Tab', 9);
        if (await page.evaluate(focus + '.classList.contains("commit")')) break;
      }
      assert.equal(await page.evaluate(focus + '.dataset.sha'), merge);
      assert.ok(await page.evaluate(focus + '.matches(":focus-visible")'));
      assert.equal(await page.evaluate('getComputedStyle(' + focus + ').outlineStyle'), 'solid');
      await page.key('ArrowUp', 'ArrowUp', 38);
      assert.equal(await page.evaluate(focus + '.dataset.sha'), branch);
      await assertInvestigation(page, branch, 'Unknown', /No result.*Witness assigns/s,
        [branch, merge, tip], [[branch, merge], [merge, tip]]);
      await capture(page, layout, viewport, '-keyboard');
      assert.equal(await page.evaluate(outcome('inspect-title')), short(branch));
      await assertNoHorizontalOverflow(page, viewport);

      if (viewport.mobile) {
        assert.equal(await page.evaluate('navigator.maxTouchPoints'), 1);
        const targets = await page.evaluate('[...document.querySelectorAll("button:not(:disabled), select:not(:disabled), input[type=search]")].filter(node => node.getBoundingClientRect().height < 44 || node.getBoundingClientRect().width < 44).map(node => node.outerHTML)');
        assert.deepEqual(targets, []);
        const point = await page.evaluate('(() => { const button = document.getElementById("zoom-in"); button.scrollIntoView({block:"center"}); const r = button.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()');
        await page.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
        await page.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await page.wait(outcome('zoom-label') + ' === "115%"', 'touch zoom');
        await assertNoHorizontalOverflow(page, viewport);
      }

      await page.evaluate(value('search', short(root).toUpperCase()));
      assert.equal(await page.evaluate('document.querySelectorAll(".commit:not(:disabled)").length'), 1);
      await assertInvestigation(page, root, 'Pass', /base.xml/);
      await page.evaluate(control('search') + '.focus()');
      await page.key('Enter', 'Enter', 13);
      assert.equal(await page.evaluate(focus + '.dataset.sha'), root);
      await page.evaluate(value('search', ''));
      await page.evaluate(control('filter') + '.value = "candidate"; ' + control('filter') + '.dispatchEvent(new Event("change"))');
      assert.equal(await page.evaluate('document.querySelectorAll(".commit:not(:disabled)").length'), 3);
      await assertInvestigation(page, branch, 'Unknown', /No result.*Witness assigns/s,
        [branch, merge, tip], [[branch, merge], [merge, tip]]);
      await page.evaluate(control('filter') + '.value = "confirmed"; ' + control('filter') + '.dispatchEvent(new Event("change"))');
      assert.match(await page.evaluate(outcome('graph-message')), /No commits match/);
      assert.equal(await page.evaluate('document.querySelectorAll(".commit[aria-pressed=true], .edge.witness").length'), 0);
      assert.equal(await page.evaluate(outcome('inspect-title')), 'Select a commit');
      await page.evaluate(activate('theme'));
      assert.equal(await page.evaluate('document.documentElement.dataset.theme'), 'light');
      await assertNoHorizontalOverflow(page, viewport);
    });
  }
}

test('touch pans the 390×844 ancestry map to the tip and opens its evidence', { timeout: 45000 }, async t => {
  const page = await chromium(t, viewports[1]);
  await page.navigate(await fixture(t));
  await page.wait(ready, 'sample graph');
  await page.wait('/Witness assigns/.test(' + outcome('certificate') + ')', 'initial witness');
  const previous = await page.evaluate(`(() => {
    const map = document.getElementById('viewport');
    map.scrollIntoView({ block: 'center' });
    const bounds = map.getBoundingClientRect();
    return { x: bounds.right - 30, y: bounds.top + 250, scroll: map.scrollTop, fits: map.scrollWidth === map.clientWidth };
  })()`);
  assert.ok(previous.fits, 'both lanes fit at default zoom');
  const touch = (type, point) => page.send('Input.dispatchTouchEvent', { type, touchPoints: point ? [point] : [] });
  await touch('touchStart', { x: previous.x, y: previous.y });
  for (const offset of [25, 55, 90, 125]) await touch('touchMove', { x: previous.x, y: previous.y - offset });
  await touch('touchEnd');
  await page.wait(`document.getElementById('viewport').scrollTop > ${previous.scroll}`, 'touch pans inside map');
  const tipPoint = await page.evaluate(`(() => {
    const node = document.querySelector('[data-sha="${tip}"]');
    const rect = node.getBoundingClientRect();
    const map = node.closest('.viewport').getBoundingClientRect();
    const x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
    return { x, y, visible: rect.bottom <= map.bottom && node.contains(document.elementFromPoint(x, y)) };
  })()`);
  assert.ok(tipPoint.visible, 'tip is tappable after panning');
  await touch('touchStart', { x: tipPoint.x, y: tipPoint.y });
  await touch('touchEnd');
  await assertInvestigation(page, tip, 'Fail', /Fail · followup.xml/, [tip]);
  const linkPoint = await page.evaluate(`(() => {
    const link = document.getElementById('inspect-link');
    link.scrollIntoView({ block: 'nearest' });
    const rect = link.getBoundingClientRect();
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
  })()`);
  await touch('touchStart', linkPoint);
  await touch('touchEnd');
  await page.wait('location.hash === "#inspect-title"', 'evidence link opens inspector');
  assert.ok(await page.evaluate(`(() => {
    const rect = document.querySelector('.attempts').getBoundingClientRect();
    return rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth;
  })()`));
  await assertNoHorizontalOverflow(page, viewports[1]);
});

test('paste, drop, bind and review against fixture endpoints, ignoring stale responses', { timeout: 45000 }, async t => {
  let held = false;
  let released = false;
  let completed = false;
  const url = await fixture(t, { override: real => ({
    ...real,
    async analyze(input) {
      if (input.log.trim() === sha('f')) {
        held = true;
        await until(() => released, 'release stale fixture');
        completed = true;
      }
      return real.analyze(input);
    },
  }) });
  const page = await chromium(t, viewports[0]);
  await page.navigate(url);
  await page.wait(ready, 'sample analysis');

  await page.evaluate(control('review') + '.value = "fail"; ' + control('review') + '.dispatchEvent(new Event("change"))');
  await page.wait(outcome('mixed-count') + ' === "0"', 'review applied');
  assert.match(await page.evaluate(outcome('inspector-body')), /mixed evidence/);
  await page.evaluate('document.querySelector(".commit[data-sha=' + root + ']").click()');
  await page.evaluate(control('review') + '.value = "fail"; ' + control('review') + '.dispatchEvent(new Event("change"))');
  await page.wait(outcome('model-status') + ' === "Contradiction"', 'review contradiction');
  assert.equal(await page.evaluate('document.querySelectorAll("path.contradiction").length'), 1);
  await page.evaluate(activate('reset'));
  await page.wait(outcome('model-status') + ' === "Consistent"', 'sample restored');

  await page.evaluate(value('history', 'invalid') + ';' + activate('recompute'));
  await page.wait('/INVALID_SHA/.test(' + outcome('activity') + ')', 'Git parse error');
  for (let index = 0; index < 4; index++) await page.evaluate(activate('remove'));
  const drop = (id, name, content) => '(() => { const dataTransfer = new DataTransfer(); dataTransfer.items.add(new File([' +
    JSON.stringify(content) + '], ' + JSON.stringify(name) + ')); const event = new DragEvent("drop", { bubbles: true, dataTransfer }); ' +
    control(id) + '.dispatchEvent(event); })()';
  await page.evaluate(drop('history', 'history.log', sha('f')));
  await page.wait(control('history') + '.value === "' + sha('f') + '"', 'dropped history');
  await page.evaluate(activate('recompute'));
  await until(() => held, 'first recompute received');

  await page.evaluate(value('history', sha('a')) + ';' + drop('xml-file', 'checkout.xml', '<testsuite>'));
  await page.wait(control('xml') + '.value === "<testsuite>"', 'dropped report');
  await page.evaluate(value('binding', sha('a')) + ';' + activate('recompute'));
  await page.wait('!document.getElementById("error").hidden && /checkout.xml/.test(' + outcome('activity') + ')', 'JUnit parse error');
  await page.evaluate(value('xml', '<testsuite><testcase classname="Checkout" name="authorizes"/></testsuite>') + ';' + activate('recompute'));
  await page.wait(outcome('commit-count') + ' === "1"', 'new analysis');
  assert.equal(await page.evaluate(outcome('inspect-title')), 'aaaaaaaa');
  assert.equal(await page.evaluate(outcome('inspect-state')), 'Pass');
  await assertInvestigation(page, sha('a'), 'Pass', /checkout.xml/);
  released = true;
  await until(() => completed, 'older request finished');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(await page.evaluate(outcome('inspect-title')), 'aaaaaaaa');
  assert.equal(await page.evaluate(outcome('activity')), 'Analysis up to date.');
});

test('light and dark text tokens meet WCAG AA and focus indicators meet 3:1', async t => {
  const css = await readFile(new URL('../../src/ui/styles.css', import.meta.url), 'utf8');
  const parse = text => Object.fromEntries([...text.matchAll(/--([\w-]+):\s*(#[a-f0-9]{6})/gi)].map(([, key, value]) => [key, value]));
  function luminance(hex) {
    const values = hex.slice(1).match(/../g).map(channel => {
      const rgb = Number.parseInt(channel, 16) / 255;
      return rgb <= .04045 ? rgb / 12.92 : ((rgb + .055) / 1.055) ** 2.4;
    });
    return .2126 * values[0] + .7152 * values[1] + .0722 * values[2];
  }
  function ratio(first, second) {
    const a = luminance(first), b = luminance(second);
    return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
  }
  const palettes = [...css.matchAll(/:root[^\{]*\{([^}]+)\}/g)].map(([, tokens]) => parse(tokens));
  assert.equal(palettes.length, 2);
  for (const [index, palette] of palettes.entries()) {
    let textMinimum = ratio(palette['primary-ink'], palette.cyan);
    let focusMinimum = Infinity;
    for (const surface of ['page', 'panel', 'inset', 'raised', 'hero-wash']) {
      for (const ink of ['text', 'muted', 'cyan', 'mint', 'red', 'amber', 'violet', 'focus']) {
        const contrast = ratio(palette[ink], palette[surface]);
        assert.ok(contrast >= (ink === 'focus' ? 3 : 4.5), ink + ' on ' + surface);
        if (ink === 'focus') focusMinimum = Math.min(focusMinimum, contrast);
        else textMinimum = Math.min(textMinimum, contrast);
      }
    }
    assert.ok(textMinimum >= 4.5);
    t.diagnostic(`${index === 0 ? 'Dark' : 'Light'} theme minimums: text ${textMinimum.toFixed(2)}:1, focus ${focusMinimum.toFixed(2)}:1`);
  }
});
