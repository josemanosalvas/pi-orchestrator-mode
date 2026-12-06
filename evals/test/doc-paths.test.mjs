// Every Markdown doc that code points a reader to exists: a repository path
// (with a directory part) ending in `.md`, named in a comment, a message or
// `--help` text. A bare file name is data (a prompt file, an output file),
// and a path owned by another project ("Pi's docs/x.md") is not ours. Read from
// code comments in every JS/TS file, string literals in every code file but
// the *.test.* files (whose strings are test data), strings in the
// JSON config files and comments in YAML. A path is looked up from the
// directory of the file that names it and from each directory above it up to
// the repository root. Not read: node_modules and evals/fixtures (stimuli,
// pinned byte for byte).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { REPO_ROOT } from '../lib/pins.mjs';
import { jsTokens } from '../lib/js-literals.mjs';

const SKIP = new Set(['.git', 'node_modules', join('evals', 'fixtures')]);
const CODE = /\.(mjs|cjs|js|ts)$/;

function files(dir = REPO_ROOT) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    const rel = relative(REPO_ROOT, p);
    if (d.isDirectory()) return SKIP.has(rel) || SKIP.has(d.name) ? [] : files(p);
    return /\.(mjs|cjs|js|ts|json|ya?ml)$/.test(d.name) ? [p] : [];
  });
}

/** Test files: their strings are test data (helpers next to them, such as require-node.mjs, print messages). */
const isTest = (rel) => /\.test\.[cm]?[jt]s$/.test(rel);

/** Pieces of text in a file that speak to a reader: comments, and messages where they can be told from data. */
export function readerText(rel, src) {
  if (CODE.test(rel)) {
    const tokens = jsTokens(src).filter((t) => t.type === 'comment' || (!isTest(rel) && (t.type === 'string' || t.type === 'template')));
    // Consecutive line comments are one text, so a sentence carries over a line break.
    return [tokens.filter((t) => t.type === 'comment').map((t) => t.value).join('\n'), ...tokens.filter((t) => t.type !== 'comment').map((t) => t.value)];
  }
  if (rel.endsWith('.json')) {
    if (!rel.startsWith(join('evals', 'config')) && rel !== 'package.json') return [];
    const out = [];
    const walk = (v) => { if (typeof v === 'string') out.push(v); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
    walk(JSON.parse(src));
    return out;
  }
  return src.split('\n').map((l) => /(?:^|\s)#(.*)$/.exec(l)?.[1]).filter(Boolean);
}

/** Relative `.md` paths with a directory part in a text; not absolute paths, URLs or another project's ("Pi's docs/x.md"). */
export function mdPaths(text) {
  return [...text.matchAll(/(?<![\w./:-])(?<!'s[\s/*]*)((?:(?:\.{1,2}|[\w-][\w.-]*)\/)+[\w-][\w.-]*\.md)(?![\w/-])/g)].map((m) => m[1]);
}

/** Whether `path`, named in file `rel`, exists from that file's directory or a directory above it. */
export function resolves(rel, path) {
  for (let dir = dirname(join(REPO_ROOT, rel)); ; dir = dirname(dir)) {
    if (existsSync(join(dir, path))) return true;
    if (dir === REPO_ROOT || !dir.startsWith(REPO_ROOT)) return false;
  }
}

test('doc paths: every .md doc named in a comment, message or --help text exists', () => {
  const problems = [];
  const seen = new Set();
  for (const f of files()) {
    const rel = relative(REPO_ROOT, f).split(sep).join('/');
    for (const text of readerText(rel, readFileSync(f, 'utf8'))) {
      for (const p of mdPaths(text)) {
        seen.add(`${rel} -> ${p}`);
        if (!resolves(rel, p)) problems.push(`${rel}: names ${p}, which does not exist`);
      }
    }
  }
  for (const known of ['extensions/plan-execute/index.ts -> docs/pi-extension.md', 'extensions/plan-execute/test/require-node.mjs -> docs/pi-extension.md', 'evals/scripts/t3-cell.mjs -> docs/t3-runbook.md']) {
    assert.ok(seen.has(known), `the scan no longer sees ${known}; it is broken`);
  }
  assert.deepEqual([...new Set(problems)], [], `doc paths that do not exist (point to where the information now lives, or drop the pointer):\n${[...new Set(problems)].join('\n')}`);
});

test('doc paths: the scan reads comments and messages, resolves upwards, and ignores test data and absolute paths', () => {
  assert.deepEqual(mdPaths("see docs/a.md, ../b.md and `x/c.md`; not d.md, /abs/d.md, https://x.io/e.md or Pi's docs/f.md"), ['docs/a.md', '../b.md', 'x/c.md']);
  const src = "// See docs/x.md.\nconst m = 'run --help, or read evals/y.md';\nconst cmd = `cat w/z.md`;\n";
  assert.deepEqual(readerText(join('evals', 'lib', 'a.mjs'), src).flatMap(mdPaths), ['docs/x.md', 'evals/y.md', 'w/z.md']);
  assert.deepEqual(readerText(join('evals', 'test', 'a.test.mjs'), src).flatMap(mdPaths), ['docs/x.md'], 'test strings are data');
  assert.ok(resolves(join('evals', 'scripts', 't3-cell.mjs'), 'docs/t3-runbook.md'), 'evals/docs/ from evals/scripts/');
  assert.ok(resolves(join('extensions', 'plan-execute', 'index.ts'), 'docs/pi-extension.md'), 'docs/ at the root');
  assert.ok(!resolves(join('evals', 'lib', 'pi-runner.mjs'), 'docs/pi-runner.md'));
});
