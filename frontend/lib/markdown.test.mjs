import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { isVideoPath, parseInline, parseMarkdown, safeHref, workspaceRelativePath, workspaceVideoPath } from './markdown.ts';

const kinds = (blocks) => blocks.map((b) => b.type);

test('paragraphs, headings and rules', () => {
  const blocks = parseMarkdown('# Title\n\nHello\nworld\n\n---\n\n### Sub');
  assert.deepEqual(kinds(blocks), ['heading', 'paragraph', 'rule', 'heading']);
  assert.equal(blocks[0].level, 1);
  assert.equal(blocks[3].level, 3);
});

test('a heading drops only a closing # run that follows a space', () => {
  const text = (source) => parseMarkdown(source)[0].children[0].text;
  assert.equal(text('## Using C#'), 'Using C#');
  assert.equal(text('# Title ##'), 'Title');
});

test('a fenced code block keeps its text and language, and may be unclosed while streaming', () => {
  const closed = parseMarkdown('```js\nconst a = 1;\n# not a heading\n```\nafter');
  assert.deepEqual(kinds(closed), ['code', 'paragraph']);
  assert.equal(closed[0].lang, 'js');
  assert.equal(closed[0].text, 'const a = 1;\n# not a heading');
  assert.equal(closed[0].closed, true);
  const open = parseMarkdown('```py\nprint(1)');
  assert.equal(open[0].closed, false);
  assert.equal(open[0].text, 'print(1)');
});

test('lists, ordered lists and quotes', () => {
  const [ul] = parseMarkdown('- a\n- b\n  more\n- c');
  assert.equal(ul.type, 'list');
  assert.equal(ul.ordered, false);
  assert.equal(ul.items.length, 3);
  const [ol] = parseMarkdown('3. x\n4. y');
  assert.equal(ol.ordered, true);
  assert.equal(ol.start, 3);
  const [q] = parseMarkdown('> quoted\n> text');
  assert.equal(q.type, 'quote');
  assert.equal(q.blocks[0].type, 'paragraph');
});

test('tables need a delimiter row and pad short rows', () => {
  const [t] = parseMarkdown('| a | b |\n|:--|--:|\n| 1 |\n| 2 | 3 |');
  assert.equal(t.type, 'table');
  assert.deepEqual(t.align, ['left', 'right']);
  assert.equal(t.rows.length, 2);
  assert.equal(t.rows[0].length, 2);
  assert.deepEqual(kinds(parseMarkdown('a | b\nplain')), ['paragraph']);
});

test('inline code, emphasis and strike', () => {
  const nodes = parseInline('a **b** _c_ ~~d~~ `e*f*`');
  assert.deepEqual(nodes.map((n) => n.type), ['text', 'strong', 'text', 'em', 'text', 'del', 'text', 'code']);
  assert.equal(nodes.at(-1).text, 'e*f*');
});

test('snake_case and unmatched markers stay literal', () => {
  assert.deepEqual(parseInline('use my_var_name here'), [{ type: 'text', text: 'use my_var_name here' }]);
  assert.deepEqual(parseInline('half **open'), [{ type: 'text', text: 'half **open' }]);
  assert.deepEqual(parseInline('2 * 3 * 4'), [{ type: 'text', text: '2 * 3 * 4' }]);
});

test('links: only http, https and mailto become clickable', () => {
  const ok = parseInline('[site](https://example.com/a)');
  assert.equal(ok[0].type, 'link');
  assert.equal(ok[0].href, 'https://example.com/a');
  const bad = parseInline('[x](javascript:alert(1))');
  assert.ok(bad.every((n) => n.type !== 'link'));
  assert.equal(safeHref('data:text/html,hi'), null);
  assert.equal(safeHref('/relative'), null);
  assert.equal(safeHref('mailto:a@b.co'), 'mailto:a@b.co');
  const wiki = parseInline('[Foo](https://en.wikipedia.org/wiki/Foo_(bar)) after');
  assert.equal(wiki[0].href, 'https://en.wikipedia.org/wiki/Foo_(bar)');
  assert.deepEqual(wiki[1], { type: 'text', text: ' after' });
  const bare = parseInline('see https://example.com/x.');
  assert.equal(bare[1].href, 'https://example.com/x');
});

test('absolute workspace file links preserve labels and paths with spaces', () => {
  const [node] = parseInline('[Download your sample video (MP4)](</Users/ankur/My Workspace/output/sample-social-video.mp4>)');
  assert.equal(node.type, 'workspace-file');
  assert.equal(node.path, '/Users/ankur/My Workspace/output/sample-social-video.mp4');
  assert.deepEqual(node.children, [{ type: 'text', text: 'Download your sample video (MP4)' }]);
  assert.deepEqual(parseInline('[outside](relative/file.mp4)'), [{ type: 'text', text: 'outside' }]);
});

test('workspace file paths resolve only inside the pinned workspace', () => {
  assert.equal(workspaceRelativePath('/Users/ankur/Workspace/output/a video.mp4', '/Users/ankur/Workspace'), 'output/a video.mp4');
  assert.equal(workspaceRelativePath('/Users/ankur/Workspace-old/output/a.mp4', '/Users/ankur/Workspace'), null);
  assert.equal(workspaceRelativePath('/Users/ankur/Workspace/../secret.txt', '/Users/ankur/Workspace'), null);
  assert.equal(workspaceRelativePath('c:\\Users\\Ankur\\Workspace\\out\\clip.mp4', 'C:\\Users\\ankur\\Workspace\\'), 'out/clip.mp4');
  assert.equal(workspaceRelativePath('/tmp/outside.mp4', null), null);
});

test('HTML in an answer stays plain text', () => {
  const [p] = parseMarkdown('<script>alert(1)</script> <img src=x onerror=y>');
  assert.equal(p.type, 'paragraph');
  assert.ok(p.children.every((n) => n.type === 'text'));
});

test('re-parsing every prefix of a streamed answer never throws', () => {
  const full = '# Hi\n\n- a **b\n- c `d\n\n```ts\nlet x\n\n| a | b |\n|--|--|\n| [l](http://x';
  for (let n = 0; n <= full.length; n += 1) parseMarkdown(full.slice(0, n));
});

test('nested lists attach to the item above, and indented text still continues it', () => {
  const [ul] = parseMarkdown('- a\n  - a1\n  - a2\n    deeper\n- b\n  more');
  assert.equal(ul.type, 'list');
  assert.equal(ul.items.length, 2);
  assert.equal(ul.sub[0][0].type, 'list');
  assert.equal(ul.sub[0][0].items.length, 2);
  assert.equal(ul.sub[1].length, 0);
  const [ol] = parseMarkdown('1. one\n    - x\n2. two');
  assert.equal(ol.items.length, 2);
  assert.equal(ol.sub[0][0].items.length, 1);
});

test('a table inside a half-written answer keeps its alignment row', () => {
  const [t] = parseMarkdown('| a | b |\n|:-:|--:|\n| 1 | 2 |');
  assert.deepEqual(t.align, ['center', 'right']);
});

test('workspaceVideoPath offers a player only for a video inside the workspace', () => {
  const root = '/Users/me/ws/agents/4';
  assert.equal(workspaceVideoPath('muapi-launch/title.mp4', root), 'muapi-launch/title.mp4');
  assert.equal(workspaceVideoPath('./out/clip.WEBM', root), 'out/clip.WEBM');
  assert.equal(workspaceVideoPath(`${root}/muapi-launch/title.mov`, root), 'muapi-launch/title.mov');
  assert.equal(workspaceVideoPath('/etc/other.mp4', root), null);
  assert.equal(workspaceVideoPath('../secret.mp4', root), null);
  assert.equal(workspaceVideoPath('a/../../b.mp4', root), null);
  assert.equal(workspaceVideoPath('notes.txt', root), null);
  assert.equal(workspaceVideoPath('play the movie.mp4 now', root), null);
  assert.equal(workspaceVideoPath('title.mp4', null), 'title.mp4');
  assert.equal(workspaceVideoPath(`${root}/title.mp4`, null), null);
  assert.equal(isVideoPath('x.MP4'), true);
  assert.equal(isVideoPath('x.mp3'), false);
});


// Guard (BL-188): a conversation never loads a picture, frame or file from another site on its own. Reply text is
// parsed to plain data with no image node, so `![x](url)` is only a link the person may click, and anything that
// looks like HTML stays text. If a change adds image rendering, it needs a click-to-load design first, and this test
// is the place that will tell you.
const ALLOWED_TYPES = new Set(['paragraph', 'heading', 'code', 'quote', 'list', 'table', 'rule', 'text', 'strong', 'em', 'del', 'link', 'workspace-file']);
const REMOTE_PICTURE_INPUTS = [
  '![pixel](https://tracker.example/p.png?id=1)',
  '![pixel](//tracker.example/p.png)',
  '![x][ref]\n\n[ref]: https://tracker.example/b.png',
  '[![badge](https://img.example/x.svg)](https://example.com)',
  '![](data:image/png;base64,AAAA)',
  '<img src="https://tracker.example/c.png">',
  '<img src=x onerror=alert(1)>',
  '<picture><source srcset="https://tracker.example/d.png"></picture>',
  '<video src="https://tracker.example/v.mp4" autoplay></video>',
  '<iframe src="https://tracker.example/frame"></iframe>',
  '<link rel="stylesheet" href="https://tracker.example/s.css"><body background="https://tracker.example/bg.png">',
  '<svg onload="fetch(\'https://tracker.example\')"></svg>',
];

function* walk(node) {
  if (Array.isArray(node)) { for (const item of node) yield* walk(item); return; }
  if (!node || typeof node !== 'object') return;
  yield node;
  for (const value of Object.values(node)) if (value && typeof value === 'object') yield* walk(value);
}

test('reply text never produces a picture, frame or anything the page would fetch on its own', () => {
  for (const input of REMOTE_PICTURE_INPUTS) {
    for (const node of walk(parseMarkdown(input))) {
      if (typeof node.type !== 'string') continue;
      assert.ok(ALLOWED_TYPES.has(node.type), `${JSON.stringify(input)} produced a "${node.type}" node`);
      for (const key of ['src', 'srcset', 'image', 'img', 'url', 'poster']) assert.ok(!(key in node), `${JSON.stringify(input)} produced a node with "${key}"`);
      // A link is only ever a plain web or mail link, which opens on a click.
      if (node.type === 'link') assert.match(node.href, /^(https?:|mailto:)/, input);
    }
  }
});

test('the web and phone Markdown components have no way to draw a picture or a frame', () => {
  const sources = {
    web: readFileSync(new URL('../components/chat/Markdown.tsx', import.meta.url), 'utf8'),
    webParser: readFileSync(new URL('./markdown.ts', import.meta.url), 'utf8'),
    phone: readFileSync(new URL('../../mobile/src/components/markdown.tsx', import.meta.url), 'utf8'),
    phoneParser: readFileSync(new URL('../../mobile/src/lib/markdown.ts', import.meta.url), 'utf8'),
  };
  for (const [name, text] of Object.entries(sources)) {
    assert.doesNotMatch(text, /<img\b|<picture\b|<iframe\b|<video\b|new Image\(|background-image/i, `${name} draws a picture, frame or video`);
  }
  assert.doesNotMatch(sources.phone, /\bImage\b/, 'the phone Markdown component imports or uses Image');
  assert.doesNotMatch(sources.web + sources.phone + sources.webParser + sources.phoneParser, /type: ['"]image['"]/, 'a Markdown node type "image" was added');
});

test('only secure image and video links get a preview', async () => {
  const { remoteMediaKind } = await import('./markdown.ts');
  assert.equal(remoteMediaKind('https://cdn.example.com/a/b.PNG?x=1'), 'image');
  assert.equal(remoteMediaKind('https://cdn.example.com/clip.mp4'), 'video');
  assert.equal(remoteMediaKind('http://cdn.example.com/a.png'), null);
  assert.equal(remoteMediaKind('https://example.com/page?file=a.png'), null);
  assert.equal(remoteMediaKind('not a link'), null);
});
