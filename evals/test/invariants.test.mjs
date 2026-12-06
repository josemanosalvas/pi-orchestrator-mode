// Invariants of the suite itself: plain Node with no npm dependencies, model
// ids only in config, every script's usage error, and one message per task
// whatever the arm.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { CONFIG_DIR, EVALS_ROOT } from '../lib/paths.mjs';
import { composeMessage, loadArms } from '../lib/arms.mjs';

function files(dir, keep) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
    const p = join(dir, d.name);
    if (d.name === 'node_modules' || d.name === '.git') return [];
    return d.isDirectory() ? files(p, keep) : keep(d.name) ? [p] : [];
  });
}

test('no npm dependencies: no package.json under evals/ declares any', () => {
  for (const f of files(EVALS_ROOT, (n) => n === 'package.json')) {
    const pkg = JSON.parse(readFileSync(f, 'utf8'));
    for (const k of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'bundleDependencies']) {
      assert.ok(!pkg[k] || Object.keys(pkg[k]).length === 0, `${relative(EVALS_ROOT, f)}: ${k} (the suite is plain Node with no npm dependencies)`);
    }
  }
});

/** Module specifiers of static imports/exports and literal dynamic imports. */
function importSpecifiers(src) {
  const out = [];
  for (const m of src.matchAll(/^\s*(?:import|export)\s+(?:[^'"`;]*?\s+from\s+)?['"]([^'"]+)['"]/gm)) out.push(m[1]);
  for (const m of src.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push(m[1]);
  return out;
}

test('no external imports: every module imports only node: builtins and relative paths', () => {
  const bad = [];
  for (const f of files(EVALS_ROOT, (n) => /\.(m|c)?js$/.test(n))) {
    for (const s of importSpecifiers(readFileSync(f, 'utf8'))) {
      if (!s.startsWith('node:') && !s.startsWith('./') && !s.startsWith('../')) bad.push(`${relative(EVALS_ROOT, f)}: ${s}`);
    }
  }
  assert.deepEqual(bad, [], 'imports other than node:* and relative paths');
  assert.deepEqual(importSpecifiers("import a from 'x';\nimport {\n  b,\n} from \"node:fs\";\nawait import('../y.mjs');\nconst s = \"\\nimport { z } from '/abs';\";"), ['x', 'node:fs', '../y.mjs']);
});

test('no model id in lib/ or scripts/: model ids live in config/arms.json and config/prices.json', () => {
  const arms = JSON.parse(readFileSync(join(CONFIG_DIR, 'arms.json'), 'utf8'));
  const prices = JSON.parse(readFileSync(join(CONFIG_DIR, 'prices.json'), 'utf8'));
  const ids = new Set([
    ...Object.values(arms.models).map((m) => m.id),
    ...Object.values(arms.t3?.targets ?? {}).map((t) => t.model),
    ...Object.keys(prices.models), ...Object.keys(prices.aliases ?? {}),
  ]);
  assert.ok(ids.size >= 3);
  const hits = [];
  for (const dir of ['lib', 'scripts']) {
    for (const f of files(join(EVALS_ROOT, dir), (n) => n.endsWith('.mjs'))) {
      const text = readFileSync(f, 'utf8');
      for (const id of ids) if (text.includes(id)) hits.push(`${relative(EVALS_ROOT, f)}: ${id}`);
    }
  }
  assert.deepEqual(hits, [], 'read model ids from config instead');
});

test('scripts: every script run without arguments prints its usage and exits 64', () => {
  const home = mkdtempSync(join(tmpdir(), 'pe-usage-'));
  try {
    const scripts = readdirSync(join(EVALS_ROOT, 'scripts')).filter((n) => n.endsWith('.mjs'));
    assert.ok(scripts.length >= 9);
    for (const s of scripts) {
      const r = spawnSync(process.execPath, [join(EVALS_ROOT, 'scripts', s)], { cwd: home, encoding: 'utf8', input: '', env: { ...process.env, PLAN_EXECUTE_EVALS_HOME: home }, timeout: 30000 });
      assert.equal(r.status, 64, `${s}: exit ${r.status}; ${r.stderr}`);
      assert.match(r.stderr, /^usage: /m, s);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('messages: every public arm sends the same message, except the activation line of a prompt-line arm', () => {
  const { arms } = loadArms(undefined, { armsFile: null });
  const prompt = 'Do the thing.\n';
  const base = composeMessage({ arm: null, prompt, runDir: '/r' });
  for (const arm of arms) {
    const msg = composeMessage({ arm, prompt, runDir: '/r' });
    if (arm.activation?.type === 'prompt-line') assert.equal(msg, `${arm.activation.text}\n\n${base}`, arm.id);
    else assert.equal(msg, base, `${arm.id}: activation ${arm.activation?.type ?? 'none'} is not part of the message`);
  }
});
