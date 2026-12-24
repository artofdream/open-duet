import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserUploadError, buttonName, canDrive, formatAddressDisplay, framePoint, historyMessage, keyMessage, letterbox, mapToPage, modifiers, mouseMessage, navMessage, nextZoom, parseServerText, reloadMessage, retryDelayMs, shouldStream, tabActionMessage, tabLabel, textMessage, viewNote, viewState, wheelMessage } from './browser-view.ts';
import { passkeyWallAt, resolveAddressBarInput } from './browser-address.ts';

const rect = { left: 10, top: 20, width: 640, height: 400 };
const size = { w: 1280, h: 800 };

test('the pointer is mapped from the canvas on screen to the page pixels', () => {
  assert.deepEqual(framePoint(rect, size, 330, 220), { x: 640, y: 400 });
  assert.deepEqual(framePoint(rect, size, 10, 20), { x: 0, y: 0 });
  assert.equal(framePoint(rect, size, 9, 100), null);
  assert.equal(framePoint(rect, size, 700, 100), null);
  assert.equal(framePoint({ ...rect, width: 0 }, size, 20, 30), null);
  assert.equal(framePoint(rect, { w: 0, h: 0 }, 20, 30), null);
});

test('mouse, wheel, text and address messages', () => {
  assert.deepEqual(mouseMessage('down', { x: 1, y: 2 }, 2), { t: 'mouse', a: 'down', x: 1, y: 2, b: 'right' });
  assert.equal(buttonName(1), 'middle');
  assert.equal(buttonName(0), 'left');
  assert.deepEqual(wheelMessage({ x: 1, y: 2 }, 0.4, 99.6), { t: 'wheel', x: 1, y: 2, dx: 0, dy: 100 });
  assert.equal(textMessage(''), null);
  assert.equal(textMessage('x'.repeat(3000)).text.length, 2000);
  assert.deepEqual(navMessage(' example.com/a '), { t: 'nav', url: 'https://example.com/a' });
  assert.deepEqual(navMessage('http://example.com'), { t: 'nav', url: 'http://example.com' });
  assert.equal(navMessage('   '), null);
});

test('keys: named and printable are relayed with modifier bits, others are not', () => {
  assert.deepEqual(keyMessage({ key: 'Enter' }, 'down'), { t: 'key', a: 'down', key: 'Enter', mods: 0 });
  assert.deepEqual(keyMessage({ key: 'A', shiftKey: true }, 'up'), { t: 'key', a: 'up', key: 'A', mods: 8 });
  assert.equal(modifiers({ key: 'a', altKey: true, ctrlKey: true, metaKey: true, shiftKey: true }), 15);
  assert.equal(keyMessage({ key: 'F5' }, 'down'), null);
  assert.equal(keyMessage({ key: 'Dead' }, 'down'), null);
  assert.equal(keyMessage({ key: 'Shift' }, 'down'), null);
});

test('server text messages', () => {
  assert.deepEqual(parseServerText('{"t":"size","w":1000,"h":600}'), { kind: 'size', size: { w: 1000, h: 600 } });
  assert.deepEqual(parseServerText('{"t":"refused","text":"No."}'), { kind: 'refused', text: 'No.' });
  assert.deepEqual(parseServerText('{"t":"nav","url":"https://example.com","title":"Ex","loading":true,"canGoBack":true,"canGoForward":false}'), {
    kind: 'nav',
    nav: { url: 'https://example.com', title: 'Ex', loading: true, canGoBack: true, canGoForward: false },
  });
  assert.deepEqual(parseServerText('{"t":"tabs","tabs":[{"id":"1","title":"One","url":"https://example.com","active":true},{"id":"","title":"bad"}]}'), {
    kind: 'tabs',
    tabs: [{ id: '1', title: 'One', url: 'https://example.com', active: true }],
  });
  assert.equal(parseServerText('{"t":"size","w":0,"h":600}'), null);
  assert.equal(parseServerText('nonsense'), null);
});

test('reload, history, tab messages and display helpers', () => {
  assert.deepEqual(reloadMessage(), { t: 'reload' });
  assert.deepEqual(historyMessage(-1), { t: 'history', delta: -1 });
  assert.deepEqual(tabActionMessage('activate', 'abc'), { t: 'tab', action: 'activate', id: 'abc' });
  assert.deepEqual(tabActionMessage('new'), { t: 'tab', action: 'new' });
  assert.equal(formatAddressDisplay('https://example.com/'), 'example.com');
  assert.equal(formatAddressDisplay('about:blank'), '');
  assert.equal(tabLabel({ title: '', url: 'https://docs.example.com/path' }), 'docs.example.com');
  assert.equal(tabLabel({ title: 'Docs', url: 'https://docs.example.com/path' }), 'Docs');
});

test('watching starts view-only and only taking control makes the session drive', () => {
  assert.equal(viewState('starting', 'frame'), 'watching');
  assert.equal(viewState('watching', 'take'), 'taking');
  assert.equal(viewState('taking', 'frame'), 'driving');
  assert.equal(canDrive('watching'), false);
  assert.equal(canDrive('taking'), false);
  assert.equal(canDrive('driving'), true);
  assert.equal(viewState('starting', 'take'), 'starting'); // not before there is a picture
  assert.equal(viewState('waiting', 'take'), 'waiting');
});

test('handing control back returns to watching, and a failed take falls back to watching', () => {
  for (const from of ['driving', 'lost', 'taking']) assert.equal(viewState(from, 'release'), 'starting');
  assert.equal(viewState('taking', 'failed'), 'watching');
  assert.equal(viewState('watching', 'failed'), 'watching');
  assert.equal(viewState('lost', 'take'), 'taking'); // reconnect with the same lease
});

test('takeover recovers even if the socket drops before its first frame', () => {
  for (const initial of ['watching', 'driving', 'lost']) {
    const taking = viewState(initial, 'take');
    assert.equal(taking, 'taking');
    assert.equal(viewState(taking, 'drop'), 'lost');
    assert.equal(viewState(taking, 'frame'), 'driving');
  }
});

test('a dropped watch reconnects quietly; only a held session shows lost', () => {
  assert.equal(viewState('watching', 'drop'), 'starting');
  assert.equal(viewState('driving', 'drop'), 'lost');
  assert.equal(viewState('lost', 'drop'), 'lost');
  assert.equal(viewState('watching', 'notrunning'), 'waiting');
  assert.equal(viewState('driving', 'notrunning'), 'driving'); // a held session keeps its own warning
  assert.equal(viewState('waiting', 'frame'), 'watching');
});

test('retries back off, and a browser that is not running is polled gently', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 9].map(n => retryDelayMs(n)), [1000, 2000, 4000, 8000, 15000, 15000]);
  assert.equal(retryDelayMs(7, true), 5000);
});

test('the plain notes name the state and only the held session warns about the 20 seconds', () => {
  assert.match(viewNote('waiting'), /not running right now/);
  assert.match(viewNote('watching'), /keeps working/);
  assert.match(viewNote('lost'), /20 seconds/);
  for (const state of ['waiting', 'starting', 'watching', 'taking', 'driving']) assert.doesNotMatch(viewNote(state), /Connection lost|20 seconds/);
});

test('watching pauses when the panel or page is hidden; a held session never pauses', () => {
  assert.equal(shouldStream(true, true, 'watching'), true);
  assert.equal(shouldStream(false, true, 'watching'), false);
  assert.equal(shouldStream(true, false, 'starting'), false);
  assert.equal(shouldStream(false, false, 'waiting'), false);
  assert.equal(shouldStream(false, false, 'driving'), true);
  assert.equal(shouldStream(false, true, 'taking'), true);
});

test('letterbox and mapToPage handle aspect-ratio padding and drag clamping', () => {
  const box = { left: 0, top: 0, width: 800, height: 600 };
  const pad = letterbox(box, { width: 1280, height: 800 });
  assert.equal(pad.width, 800);
  assert.equal(pad.height, 500);
  assert.equal(pad.top, 50);
  assert.deepEqual(mapToPage(box, { w: 1280, h: 800 }, 400, 300), { x: 640, y: 400 });
  assert.equal(mapToPage(box, { w: 1280, h: 800 }, 400, 10, false), null);
  assert.deepEqual(mapToPage(box, { w: 1280, h: 800 }, 400, 10, true), { x: 640, y: 0 });
});

test('omnibox resolution, zoom stepping, and extended server events', () => {
  assert.equal(resolveAddressBarInput('example.com'), 'https://example.com/');
  assert.equal(resolveAddressBarInput('localhost:3000'), 'http://localhost:3000/');
  assert.equal(resolveAddressBarInput('weather in delhi'), 'https://duckduckgo.com/?q=weather%20in%20delhi');
  assert.equal(passkeyWallAt('https://accounts.google.com/signin'), 'google');
  assert.equal(passkeyWallAt('https://example.com'), null);
  assert.equal(nextZoom(1, 1), 1.1);
  assert.equal(nextZoom(1, -1), 0.9);
  assert.deepEqual(parseServerText('{"t":"viewport","setting":{"mode":"preset","preset":"phone"},"zoom":1.25}'), {
    kind: 'viewport',
    setting: { mode: 'preset', preset: 'phone' },
    zoom: 1.25,
  });
  assert.deepEqual(parseServerText('{"t":"dialog","dialogType":"confirm","message":"Continue?","defaultPrompt":""}'), {
    kind: 'dialog',
    dialog: { dialogType: 'confirm', message: 'Continue?', defaultPrompt: '' },
  });
  assert.deepEqual(parseServerText('{"t":"download","guid":"g1","fileName":"report.pdf"}'), {
    kind: 'download',
    guid: 'g1',
    fileName: 'report.pdf',
  });
});

test('browser uploads validate metadata and padded base64 length before reading files', () => {
  const mib = 1024 * 1024;
  const file = { name: 'report.csv', size: 25 * mib };
  assert.equal(browserUploadError([file]), null);
  assert.match(browserUploadError([{ ...file, size: file.size + 1 }]), /25 MiB/);
  assert.match(browserUploadError(Array(21).fill(file)), /20 files/);
  assert.match(browserUploadError([{ ...file, name: 'x'.repeat(256) }]), /255/);
  const names = ['"'.repeat(255), '📁'.repeat(255)];
  const overhead = Buffer.byteLength(JSON.stringify({ files: names.map(name => ({ name, data_base64: '' })) }));
  const availableGroups = Math.floor((60 * mib - overhead) / 4);
  const size = 24 * mib;
  const files = [{ name: names[0], size }, { name: names[1], size: (availableGroups - size / 3) * 3 }];
  assert.equal(browserUploadError(files), null);
  files[1].size++;
  assert.match(browserUploadError(files), /60 MiB/);
});
