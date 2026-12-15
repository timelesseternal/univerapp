import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync(new URL('../../assets/js/background.js', import.meta.url), 'utf8');
function setup({ reduced = false, saveData = false, available = true } = {}) {
  const events = new Map(), pages = new Map(), frames = new Map();
  const colors = [], created = [];
  let paints = 0, frameID = 0, observer, bodyObserver;
  const bodyClasses = new Set();
  const ctx = { fillRect() { paints++; }, beginPath() {}, lineTo() {}, moveTo() {}, stroke() {},
    createRadialGradient() { return { addColorStop(_, color) { colors.push(color); } }; },
    createLinearGradient() { return { addColorStop(_, color) { colors.push(color); } }; } };
  const classList = () => ({ add() {}, contains() { return false; } });
  const canvas = { getContext: () => available ? ctx : null, setAttribute() {} };
  const surface = { children: [], classList: classList(), appendChild(item) { this.children.push(item); } };
  const root = { dark: true, getAttribute() { return this.dark ? 'dark' : null; } };
  const document = { hidden: false, documentElement: root, body: { classList: { add() {}, contains: name => bodyClasses.has(name) } },
    querySelector: () => surface, createElement(tag) { created.push(tag); return canvas; },
    addEventListener(name, fn) { events.set(name, fn); } };
  const motion = { matches: reduced, addEventListener(name, fn) { this.change = fn; } };
  const connection = { saveData, addEventListener(name, fn) { this.change = fn; } };
  let accent = '40, 180, 150';
  const window = { innerWidth: 1920, innerHeight: 1080,
    matchMedia: () => motion, addEventListener(name, fn) { pages.set(name, fn); },
    requestAnimationFrame(fn) { frames.set(++frameID, fn); return frameID; },
    cancelAnimationFrame(id) { frames.delete(id); } };
  vm.runInNewContext(source, { window, document, navigator: { connection, hardwareConcurrency: 8 },
    getComputedStyle: () => ({ getPropertyValue: name => name === '--accent-rgb' ? accent : '#0b1115' }),
    MutationObserver: class { constructor(fn) { this.callback = fn; } observe(target) { if (target === root) observer = this.callback; else bodyObserver = this.callback; } } });
  return { canvas, created, surface, frames, document, root, motion, connection, window, events, pages, colors,
    get paints() { return paints; }, start: () => pages.get('univer-ready')?.(),
    step(timestamp) { const [id, callback] = [...frames][0]; frames.delete(id); callback(timestamp); },
    appearance(rgb) { accent = rgb; observer(); },
    wrapped(open) { if (open) bodyClasses.add('wrapped-open'); else bodyClasses.delete('wrapped-open'); bodyObserver(); },
    keyboard(open) { if (open) bodyClasses.add('chat-keyboard-open'); else bodyClasses.delete('chat-keyboard-open'); bodyObserver(); } };
}

function recordPaths(viewportWidth = 390, viewportHeight = 844) {
  const paths = [];
  // A standalone recorder avoids asserting a particular artistic shape.
  const ctx = { fillRect() {}, beginPath() {}, moveTo(x, y) { paths.push([x, y]); },
    lineTo(x, y) { paths.push([x, y]); }, stroke() {},
    createRadialGradient: () => ({ addColorStop() {} }),
    createLinearGradient: () => ({ addColorStop() {} }) };
  const noop = () => {};
  const canvas = { getContext: () => ctx, setAttribute: noop };
  const window = { innerWidth: viewportWidth, innerHeight: viewportHeight, addEventListener: noop,
    matchMedia: () => ({ matches: true, addEventListener: noop }) };
  vm.runInNewContext(source.replace(/\}\)\(\);\s*$/,
    'window.renderAt = value => { time = value; draw(); };})();'), {
    window, navigator: {}, document: { hidden: false,
      querySelector: () => ({ appendChild: noop, classList: { add: noop } }),
      createElement: () => canvas,
      documentElement: { getAttribute: () => 'dark' }, body: { classList: { add: noop } },
      addEventListener: noop }, getComputedStyle: () => ({ getPropertyValue: () => '' }),
    MutationObserver: class { observe() {} }
  });
  const capture = t => { paths.length = 0; window.renderAt(t); return paths.slice(); };
  return { capture, canvas };
}

test('travelling ribs move over time and remain continuous across successive waves', () => {
  const { capture } = recordPaths();
  const start = capture(0), later = capture(3.5);
  assert.ok(start.some((point, i) => Math.abs(point[0] - later[i][0]) > 5));
  const boundary = .94 / .034;
  const before = capture(boundary - .001), after = capture(boundary + .001);
  assert.ok(before.every((point, i) => Math.abs(point[0] - after[i][0]) < .1));
});

test('wide-screen folds keep their proportions on wider monitors and leave the centre clear', () => {
  const narrow = recordPaths(1920, 1080), wide = recordPaths(2560, 1080);
  const first = narrow.capture(7), second = wide.capture(7);
  assert.equal(first.length, second.length);
  assert.equal(first.length, 19 * 161, 'desktop keeps the same rendering budget');
  assert.ok(first.every(([x]) => x < narrow.canvas.width * .46 || x > narrow.canvas.width * .54));
  // Compare the shape after removing edge placement and uniform scale.
  for (let i = 0; i < first.length; i++) {
    const origin = Math.floor(i / 161) * 161;
    assert.ok(Math.abs((first[i][0] - first[origin][0]) / narrow.canvas.height
      - (second[i][0] - second[origin][0]) / wide.canvas.height) < 1e-12);
    assert.ok(Math.abs((first[i][1] - first[origin][1]) / narrow.canvas.height
      - (second[i][1] - second[origin][1]) / wide.canvas.height) < 1e-12);
  }
  const boundary = .94 / .034;
  const before = wide.capture(boundary - .001), after = wide.capture(boundary + .001);
  assert.ok(before.every((point, i) => Math.abs(point[0] - after[i][0]) < .1));
});

test('closing recap resumes one animation loop only after all restrictions are lifted', () => {
  for (const restriction of ['hidden', 'motion', 'saveData', 'pagehide']) {
    const env = setup(); env.start(); env.wrapped(true);
    if (restriction === 'hidden') { env.document.hidden = true; env.events.get('visibilitychange')(); }
    if (restriction === 'motion') { env.motion.matches = true; env.motion.change(); }
    if (restriction === 'saveData') { env.connection.saveData = true; env.connection.change(); }
    if (restriction === 'pagehide') env.pages.get('pagehide')();
    env.wrapped(false); env.wrapped(false);
    assert.equal(env.frames.size, 0, restriction);
    if (restriction === 'hidden') { env.document.hidden = false; env.events.get('visibilitychange')(); }
    if (restriction === 'motion') { env.motion.matches = false; env.motion.change(); }
    if (restriction === 'saveData') { env.connection.saveData = false; env.connection.change(); }
    if (restriction === 'pagehide') env.pages.get('pageshow')();
    env.wrapped(false); env.wrapped(false); env.appearance('80, 90, 100'); env.pages.get('resize')();
    assert.equal(env.frames.size, 1, restriction);
  }
});
test('code background draws without video and caps its pixel budget before animation starts', () => {
  const env = setup();
  assert.deepEqual(env.created, ['canvas']);
  assert.ok(env.canvas.width * env.canvas.height <= 241000);
  assert.ok(env.paints > 0);
  assert.equal(env.frames.size, 0);
  env.start();
  env.step(0);
  const before = env.paints;
  env.step(16);
  assert.equal(env.paints, before);
  env.step(40);
  assert.ok(env.paints > before);
});
test('hidden and suspended pages stop rendering; resume ignores time spent away', () => {
  const env = setup(); env.start(); env.step(0); env.step(40);
  env.document.hidden = true; env.events.get('visibilitychange')();
  assert.equal(env.frames.size, 0);
  const before = env.paints;
  env.document.hidden = false; env.events.get('visibilitychange')();
  env.step(500000);
  assert.equal(env.paints, before);
  env.step(500040); assert.ok(env.paints > before);
  env.pages.get('pagehide')(); assert.equal(env.frames.size, 0);
  env.pages.get('pageshow')(); assert.equal(env.frames.size, 1);
});
test('reduced motion and saveData keep a static rendered background', () => {
  for (const options of [{ reduced: true }, { saveData: true }]) {
    const env = setup(options); env.start();
    assert.equal(env.frames.size, 0); assert.ok(env.paints > 0);
  }
  const env = setup(); env.start();
  env.motion.matches = true; env.motion.change(); assert.equal(env.frames.size, 0);
  env.motion.matches = false; env.motion.change(); assert.equal(env.frames.size, 1);
});
test('theme and accent repaint the same canvas and resize stays within budget', () => {
  const env = setup(); const before = env.paints;
  env.appearance('40, 180, 150');
  assert.equal(env.paints,before,'an unrelated style mutation must not repaint the background');
  env.root.dark = false; env.appearance('120, 80, 240');
  assert.ok(env.paints > before);
  assert.ok(env.colors.some(color => color.includes('120, 80, 240')));
  assert.equal(env.surface.children.length, 1);
  env.window.innerWidth = 390; env.window.innerHeight = 844;
  env.pages.get('resize')();
  assert.ok(env.canvas.width * env.canvas.height <= 241000);
});
test('slow painting reduces animation frequency without stopping the next frame',()=>{
  const env=setup();let now=0;
  env.window.performance={now(){now+=60;return now;}};
  env.start();env.step(0);env.step(40);
  const paints=env.paints;
  env.step(80);assert.equal(env.paints,paints);
  env.step(120);assert.ok(env.paints>paints);
});
test('unavailable Canvas leaves the CSS fallback intact', () => {
  const env = setup({ available: false });
  assert.equal(env.surface.children.length, 0);
  assert.equal(env.frames.size, 0);
});

test('opaque recap pauses the background and closing it resumes animation', () => {
  const env = setup(); env.start(); env.step(0); env.step(40);
  const before = env.paints;
  env.wrapped(true);
  assert.equal(env.frames.size, 0);
  assert.equal(env.paints, before);
  env.wrapped(false);
  assert.equal(env.frames.size, 1);
  env.step(500000); env.step(500040);
  assert.ok(env.paints > before);
});

test('software keyboard pauses background frames and dismissal resumes them without a time jump',()=>{
  const env=setup();env.start();env.step(0);env.step(40);const before=env.paints;
  env.keyboard(true);assert.equal(env.frames.size,0);assert.equal(env.paints,before);
  env.keyboard(false);assert.equal(env.frames.size,1);
  env.step(900000);assert.equal(env.paints,before);
  env.step(900040);assert.ok(env.paints>before);
});
