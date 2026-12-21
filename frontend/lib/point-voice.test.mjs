import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extensionFor, pickRecorderType, tieWords } from './point-voice.ts';

const path = [[10, 10, 0], [50, 50, 500], [90, 90, 1000], [130, 130, 1500]];

test('the recorder type is the first one the browser supports, and Safari ends up with MP4', () => {
  assert.deepEqual(pickRecorderType((m) => m.startsWith('audio/webm')), { mime: 'audio/webm;codecs=opus', ext: 'webm' });
  assert.deepEqual(pickRecorderType((m) => m === 'audio/mp4'), { mime: 'audio/mp4', ext: 'm4a' });
  assert.equal(pickRecorderType(() => false), null);
  assert.equal(pickRecorderType(undefined), null);
  assert.equal(pickRecorderType(() => { throw new Error('no'); }), null);
});

test('a recording is named by the type the recorder reported', () => {
  assert.equal(extensionFor('audio/webm;codecs=opus'), 'webm');
  assert.equal(extensionFor('audio/mp4'), 'm4a');
  assert.equal(extensionFor('audio/ogg'), 'ogg');
  assert.equal(extensionFor(''), 'webm');
});

test('words are tied to the path point drawn when they were said, on the trail\'s clock', () => {
  // The recording began 200 ms before the first point was drawn.
  const said = tieWords('move this here', [
    { word: 'move', start: 0.0, end: 0.15 },
    { word: 'this', start: 0.7, end: 0.9 },
    { word: 'here', start: 1.6, end: 1.9 },
  ], path, 200);
  assert.equal(said.text, 'move this here');
  assert.deepEqual(said.words, [['move', -200, -50, 0], ['this', 500, 700, 1], ['here', 1400, 1700, 2]]);
});

test('"this" before a place is where it comes from; alone it is the target; a place is a destination', () => {
  const both = tieWords('this here', [{ word: 'this', start: 0.1, end: 0.2 }, { word: 'here', start: 1.0, end: 1.2 }], path, 0);
  assert.deepEqual(both.marks.map((m) => [m[0], m[1]]), [['this', 'source'], ['here', 'destination']]);
  const alone = tieWords('what is that', [{ word: 'what', start: 0, end: 0.1 }, { word: 'that', start: 0.6, end: 0.8 }], path, 0);
  assert.deepEqual(alone.marks, [['that', 'target', 1, 1]]);
});

test('a word said after the trail ended is not tied to it, and a spot ties nothing', () => {
  const late = tieWords('and then rename it', [{ word: 'rename', start: 3.0, end: 3.4 }], path, 0);
  assert.deepEqual(late.words, [['rename', 3000, 3400, null]]);
  assert.equal(late.marks, undefined);
  const spot = tieWords('what is this', [{ word: 'this', start: 0.5, end: 0.7 }], undefined, 0);
  assert.deepEqual(spot.words, [['this', 500, 700, null]]);
  assert.equal(spot.marks, undefined);
});

test('nothing said gives nothing, and the limits hold', () => {
  assert.equal(tieWords('   ', [], path, 0), null);
  const many = Array.from({ length: 700 }, (_, i) => ({ word: 'x'.repeat(100), start: i, end: i + 0.1 }));
  const said = tieWords('go', many, path, 0);
  assert.equal(said.words.length, 600);
  assert.equal(said.words[0][0].length, 64);
  const pointing = Array.from({ length: 20 }, (_, i) => ({ word: 'this', start: i * 0.05, end: i * 0.05 + 0.02 }));
  assert.equal(tieWords('this', pointing, path, 0).marks.length, 8);
});
