import assert from 'node:assert/strict';
import { test } from 'node:test';
import { POINT, classifyGesture, frameSize, pointSupport, simplifyPath, toScreenPick, withPicture } from './point.ts';
import { paintGesture, strokeFor, trailColor } from './point-draw.ts';
import { POINT_ENABLED_KEY, readPointEnabled, savePointEnabled } from './point-preferences.ts';

const s = (x, y, t = 0) => ({ x, y, t });

test('a wide screen is scaled down to 1600 and a small one is left alone', () => {
  assert.deepEqual(frameSize(1920, 1080), { width: 1600, height: 900 });
  assert.deepEqual(frameSize(3840, 2160), { width: 1600, height: 900 });
  assert.deepEqual(frameSize(1280, 720), { width: 1280, height: 720 });
  assert.deepEqual(frameSize(0, 720), { width: 0, height: 0 });
  assert.deepEqual(frameSize(NaN, 10), { width: 0, height: 0 });
});

test('a click that wobbles a little is a spot, a real drag is a trail', () => {
  assert.equal(classifyGesture([]), 'spot');
  assert.equal(classifyGesture([s(10, 10)]), 'spot');
  assert.equal(classifyGesture([s(10, 10), s(14, 13), s(11, 9)]), 'spot');
  assert.equal(classifyGesture([s(10, 10), s(40, 10)]), 'trail');
  // A drag that comes back to where it began is still a trail.
  assert.equal(classifyGesture([s(0, 0), s(100, 0), s(1, 1)]), 'trail');
});

test('a straight drag becomes two points and keeps its times from zero', () => {
  const line = Array.from({ length: 50 }, (_, i) => s(i * 10, i * 5, 1000 + i * 16));
  const path = simplifyPath(line);
  assert.deepEqual(path, [[0, 0, 0], [490, 245, 784]]);
});

test('a long wiggly drag is cut to the limit and keeps its first and last points', () => {
  const wiggle = Array.from({ length: 800 }, (_, i) => s(i, Math.sin(i / 7) * 80 + (i % 5), i * 8));
  const path = simplifyPath(wiggle);
  assert.ok(path.length <= POINT.maxPathPoints && path.length > 10, `kept ${path.length}`);
  assert.deepEqual(path[0].slice(0, 2), [0, wiggle[0].y]);
  assert.deepEqual(path.at(-1).slice(0, 2), [799, Math.round(wiggle[799].y * 10) / 10]);
  // Times only go forward.
  for (let i = 1; i < path.length; i += 1) assert.ok(path[i][2] >= path[i - 1][2]);
});

test('a still pointer and a single sample still make a valid two point path', () => {
  assert.equal(simplifyPath([]).length, 0);
  assert.equal(simplifyPath([s(5, 5)]).length, 2);
  assert.equal(simplifyPath([s(5, 5, 0), s(5, 5, 100), s(5, 5, 200)]).length, 2);
});

test('a spot pick has the click place and no path', () => {
  const pick = toScreenPick({ samples: [s(400.44, 300.66)], display: { width: 1600, height: 900 }, surface: 'monitor', label: 'screen:0:0' });
  assert.deepEqual(pick, { kind: 'screen', what: 'spot', display: { width: 1600, height: 900 }, point: { x: 400.4, y: 300.7 }, surface: 'monitor' });
});

test('a trail pick ends where the pointer was let go and stays inside the picture', () => {
  const pick = toScreenPick({ samples: [s(10, 10, 5), s(300, 200, 400), s(1700, -20, 900)], display: { width: 1600, height: 900 }, surface: 'window', label: '  Q3   plan.xlsx  ' });
  assert.equal(pick.what, 'trail');
  assert.deepEqual(pick.point, { x: 1600, y: 0 });
  assert.deepEqual(pick.path.at(-1), [1600, 0, 895]);
  assert.equal(pick.window_title, 'Q3 plan.xlsx');
  assert.ok(pick.path.length >= 2);
});

test('only a window or a tab has a name worth sending', () => {
  const base = { samples: [s(1, 1)], display: { width: 100, height: 100 } };
  assert.equal('window_title' in toScreenPick({ ...base, surface: 'monitor', label: 'screen:0:0' }), false);
  assert.equal('window_title' in toScreenPick({ ...base, surface: null, label: 'whatever' }), false);
  assert.equal(toScreenPick({ ...base, surface: 'browser', label: 'Docs' }).window_title, 'Docs');
  assert.equal(toScreenPick({ ...base, surface: 'window', label: 'x'.repeat(500) }).window_title.length, POINT.windowTitleMax);
});

test('the picture id is added from the upload, and a missing upload gives nothing', () => {
  const draft = toScreenPick({ samples: [s(1, 1)], display: { width: 10, height: 10 } });
  assert.equal(withPicture(draft, ['a', 'b'], 1).picture, 'b');
  assert.equal(withPicture(draft, ['a'], 3), null);
  assert.equal(withPicture(draft, [''], 0), null);
  assert.equal('picture' in draft, false);
});

test('sharing needs a secure page, a browser that can, and not a phone', () => {
  const ok = { isSecureContext: true, mediaDevices: { getDisplayMedia() {} }, userAgent: 'Mozilla/5.0 (Windows NT 10.0) Chrome/150' };
  assert.deepEqual(pointSupport(ok), { ok: true });
  assert.deepEqual(pointSupport({ ...ok, isSecureContext: false }), { ok: false, reason: 'insecure' });
  assert.deepEqual(pointSupport({ ...ok, mediaDevices: {} }), { ok: false, reason: 'unsupported' });
  assert.deepEqual(pointSupport({ ...ok, mediaDevices: null }), { ok: false, reason: 'unsupported' });
  assert.deepEqual(pointSupport({ ...ok, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17)' }), { ok: false, reason: 'mobile' });
});

test('the trail goes from red to amber and gets thicker with the picture', () => {
  assert.equal(trailColor(0), 'rgb(229,50,45)');
  assert.equal(trailColor(1), 'rgb(235,170,45)');
  assert.equal(trailColor(-5), trailColor(0));
  assert.equal(trailColor(9), trailColor(1));
  assert.deepEqual(strokeFor(1600), { line: 4, ring: 16 });
  assert.ok(strokeFor(400).line >= 3 && strokeFor(400).ring >= 10);
  assert.ok(strokeFor(3200).line > strokeFor(1600).line);
});

function fakeContext() {
  const calls = [];
  const ctx = {
    lineCap: '', lineJoin: '', lineWidth: 0, strokeStyle: '', fillStyle: '',
    save: () => calls.push(['save']), restore: () => calls.push(['restore']),
    beginPath: () => calls.push(['beginPath']), moveTo: (x, y) => calls.push(['moveTo', x, y]), lineTo: (x, y) => calls.push(['lineTo', x, y]),
    arc: (x, y, r) => calls.push(['arc', x, y, r]), fill: () => calls.push(['fill']),
    stroke: () => calls.push(['stroke', ctx.strokeStyle, ctx.lineWidth]),
  };
  return { ctx, calls };
}

test('a trail is outlined in white under its colour and ends in a ring', () => {
  const { ctx, calls } = fakeContext();
  paintGesture(ctx, 'trail', [[10, 10], [50, 40], [90, 60]], 1600);
  const strokes = calls.filter((c) => c[0] === 'stroke');
  // The first stroke is the white outline, wider than the coloured segments drawn after it.
  assert.match(strokes[0][1], /255,255,255/);
  assert.ok(strokes[0][2] > strokes[1][2]);
  assert.equal(strokes[1][1], trailColor(0.5));
  assert.equal(strokes[2][1], trailColor(1));
  // The ring sits on the last point.
  assert.deepEqual(calls.filter((c) => c[0] === 'arc').at(-1).slice(1, 3), [90, 60]);
  assert.deepEqual([calls[0][0], calls.at(-1)[0]], ['save', 'restore']);
});

test('a click is a ring with a dot, and an empty gesture draws nothing', () => {
  const click = fakeContext();
  paintGesture(click.ctx, 'spot', [[200, 100]], 1600);
  assert.ok(click.calls.some((c) => c[0] === 'fill'));
  assert.deepEqual(click.calls.find((c) => c[0] === 'arc').slice(1, 3), [200, 100]);
  const none = fakeContext();
  paintGesture(none.ctx, 'trail', [], 1600);
  assert.deepEqual(none.calls, []);
});

test('Point and ask is off until it is switched on, and a broken store leaves it off', () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
  assert.equal(readPointEnabled(storage), false);
  savePointEnabled(true, storage);
  assert.equal(store.get(POINT_ENABLED_KEY), '1');
  assert.equal(readPointEnabled(storage), true);
  savePointEnabled(false, storage);
  assert.equal(readPointEnabled(storage), false);
  const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('denied'); } };
  assert.equal(readPointEnabled(broken), false);
  assert.doesNotThrow(() => savePointEnabled(true, broken));
  assert.equal(readPointEnabled(null), false);
});
