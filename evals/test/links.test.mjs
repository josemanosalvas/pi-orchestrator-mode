// Every relative link in the repository's Markdown resolves: the file or
// directory exists and, for a link into a Markdown file, the anchor is one of
// its headings. A Markdown file that is absent has no links to check; a link
// to a file that is absent fails. Not checked as sources (links into them
// are): fixtures, which are stimuli, and the rendered reports
// results/<date>/results.md, which are published data, pinned byte for byte by
// test/render.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { REPO_ROOT } from '../lib/pins.mjs';
import { anchors, links, readDoc } from '../lib/markdown.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', join('evals', 'fixtures')]);

function markdownFiles(dir = REPO_ROOT) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    const rel = relative(REPO_ROOT, p);
    if (d.isDirectory()) return SKIP_DIRS.has(rel) || SKIP_DIRS.has(d.name) ? [] : markdownFiles(p);
    if (/^evals\/results\/[^/]+\/results\.md$/.test(rel.split(sep).join('/'))) return [];
    return d.name.endsWith('.md') ? [p] : [];
  });
}

/** Problems with one link target written in `from`, or []. */
function checkLink(from, target) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('//')) return [];
  const hash = target.indexOf('#');
  const pathPart = decodeURIComponent(hash === -1 ? target : target.slice(0, hash)).replace(/\?.*$/, '');
  const anchor = hash === -1 ? null : decodeURIComponent(target.slice(hash + 1));
  const file = pathPart === '' ? from : pathPart.startsWith('/') ? join(REPO_ROOT, pathPart) : resolve(dirname(from), pathPart);
  if (!existsSync(file)) return [`${relative(REPO_ROOT, file)} does not exist`];
  if (anchor && file.endsWith('.md') && statSync(file).isFile() && !anchors(readDoc(file)).has(anchor.toLowerCase())) {
    return [`${relative(REPO_ROOT, file)} has no heading with anchor #${anchor}`];
  }
  return [];
}

test('markdown links: every relative link and anchor in the repository docs resolves', () => {
  const files = markdownFiles();
  assert.ok(files.length > 0);
  const problems = [];
  for (const f of files) {
    for (const { target, line } of links(readDoc(f))) {
      for (const p of checkLink(f, target)) problems.push(`${relative(REPO_ROOT, f)}:${line}: (${target}) ${p}`);
    }
  }
  assert.deepEqual(problems, [], `broken links (fix the link, or drop it together with the text that relies on it):\n${problems.join('\n')}`);
});

test('markdown links: the checker sees a missing file and a missing anchor, and accepts headings with code and punctuation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pe-links-'));
  try {
    const doc = join(dir, 'a.md');
    writeFileSync(doc, '# Top\n\n## `code` and (punctuation)\n');
    writeFileSync(join(dir, 'b.txt'), '');
    assert.deepEqual(checkLink(doc, 'https://example.com/x'), []);
    assert.deepEqual(checkLink(doc, '#code-and-punctuation'), []);
    assert.deepEqual(checkLink(doc, 'b.txt#anything'), [], 'anchors are checked in Markdown targets only');
    assert.match(checkLink(doc, '#nope')[0], /no heading with anchor #nope/);
    assert.match(checkLink(doc, 'missing.md')[0], /does not exist/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const slug = (t) => [...anchors(`# ${t}\n`)][0];
  assert.equal(slug('`final_state_consistent` on a clean stop'), 'final_state_consistent-on-a-clean-stop');
  assert.equal(slug('Same-thread switch versus separate child (indicative)'), 'same-thread-switch-versus-separate-child-indicative');
  assert.deepEqual([...anchors('# A\n## A\n```\n# B\n```\n')], ['a', 'a-1']);
  assert.deepEqual(links('[x](a.md#b) `[y](c.md)`\n```\n[z](d.md)\n```\n[r]: e.md\n').map((l) => l.target), ['a.md#b', 'e.md']);
});
