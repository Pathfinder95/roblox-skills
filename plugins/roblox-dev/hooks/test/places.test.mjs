// The verify gate's luau-lsp check in a repo with a project per place: each place's sourcemap is
// built for the run, and each file is checked against the places that mount it. Tools are faked
// through runChecks's `run`, so this runs on every platform. Run with: npm test

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, test } from 'node:test';
import { filesByPlace, placesOf } from '../lib/places.mjs';
import { runChecks } from '../lib/verify.mjs';

const DIR = mkdtempSync(join(tmpdir(), 'roblox-dev-places-test-'));
after(() => rmSync(DIR, { recursive: true, force: true }));

const REPO = join(DIR, 'repo');
const file = (relativePath, text = '') => {
  const path = join(REPO, ...relativePath.split('/'));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
};
const placeProject = (name) =>
  JSON.stringify({
    name,
    tree: {
      $className: 'DataModel',
      ServerScriptService: { $path: 'src' },
      ReplicatedStorage: { Shared: { $path: '../../shared' } },
    },
  });
file('places/main/default.project.json', placeProject('main'));
file('places/run/default.project.json', placeProject('run'));
file('globalTypes.d.luau');
const SHOP = 'places/main/src/Shop.luau';
const ROOM = 'places/run/src/Room.luau';
const UTIL = 'shared/Util.luau';
const TOOL = 'tools/build.luau';
const LOOSE = 'places/run/Loose.luau';
for (const path of [SHOP, ROOM, UTIL, TOOL, LOOSE]) {
  file(path, 'return {}\n');
}

const SINGLE = join(DIR, 'single');
mkdirSync(join(SINGLE, 'places', 'main'), { recursive: true });
writeFileSync(join(SINGLE, 'default.project.json'), JSON.stringify({ name: 'game', tree: { $path: 'src' } }));
writeFileSync(join(SINGLE, 'places', 'main', 'default.project.json'), placeProject('main'));

// A fake rojo and luau-lsp. rojo writes a sourcemap naming its place (unless that place is in
// failing), and luau-lsp reports an unknown require for each target in another place's folder,
// plus one error in shared code that every place gives.
function fakeTools({ failing = [] } = {}) {
  const calls = [];
  const run = (command, args) => {
    calls.push({ command, args });
    if (command === 'rojo') {
      const place = args[1].split('/')[1];
      if (failing.includes(place)) {
        return { status: 1, output: 'error: project is broken\n' };
      }
      writeFileSync(args[3], JSON.stringify({ place }));
      return { status: 0, output: '' };
    }
    const sourcemap = args.find((arg) => arg.startsWith('--sourcemap=')).slice('--sourcemap='.length);
    const place = sourcemap === 'sourcemap.json' ? 'main' : JSON.parse(readFileSync(sourcemap, 'utf8')).place;
    const lines = [];
    for (const target of args.filter((arg) => arg.endsWith('.luau') && !arg.startsWith('--'))) {
      const folder = target.match(/^places\/([^/]+)\//)?.[1];
      if (folder && folder !== place) {
        lines.push(`${target}(1,8): TypeError: Unknown require: game/ServerScriptService/X`);
      } else if (target === UTIL) {
        lines.push(`${target}(1,1): TypeError: Type 'number' could not be converted into 'string'`);
      }
    }
    return { status: lines.length > 0 ? 1 : 0, output: lines.join('\n') };
  };
  return { calls, run };
}

const luauLspCalls = (calls) => calls.filter((call) => call.command === 'luau-lsp');
const targetsOf = (call) => call.args.filter((arg) => !arg.startsWith('--') && arg !== 'analyze');

describe('per-place sourcemaps', () => {
  test('finds the places of a repo with a project per place, and none for a root project', () => {
    assert.deepEqual(placesOf(REPO).map((place) => place.name), ['main', 'run']);
    assert.deepEqual(placesOf(SINGLE), []);
    assert.deepEqual(placesOf(join(REPO, 'places', 'main')), []);
  });

  test('gives each file to every place that mounts it, and an unmounted one to its place folder or the first', () => {
    const places = placesOf(REPO);
    assert.deepEqual(filesByPlace(REPO, places, [SHOP, ROOM, UTIL, TOOL, LOOSE]), [
      { name: 'main', files: [SHOP, UTIL, TOOL] },
      { name: 'run', files: [ROOM, UTIL, LOOSE] },
    ]);
    assert.deepEqual(filesByPlace(REPO, places, [ROOM]), [{ name: 'run', files: [ROOM] }]);
  });

  test('checks each place\'s files against its own sourcemap, built in a temp folder it removes', () => {
    const { calls, run } = fakeTools();
    const tools = { 'luau-lsp': 'luau-lsp', rojo: 'rojo' };
    const { findings, notes } = runChecks({ root: REPO, files: [SHOP, ROOM, UTIL], tools, run });

    const builds = calls.filter((call) => call.command === 'rojo');
    assert.deepEqual(builds.map((call) => call.args[1]), ['places/main/default.project.json', 'places/run/default.project.json']);
    for (const build of builds) {
      assert.equal(build.args[0], 'sourcemap');
      assert.ok(build.args.includes('--absolute'));
      assert.ok(!existsSync(dirname(build.args[3])), 'the temp folder is removed');
    }
    const analyses = luauLspCalls(calls);
    assert.deepEqual(analyses.map(targetsOf), [[SHOP, UTIL], [ROOM, UTIL]]);
    assert.deepEqual(analyses.map((call) => call.args.find((arg) => arg.startsWith('--sourcemap='))), builds.map((call) => `--sourcemap=${call.args[3]}`));

    // No unknown require, and shared code's error shows once, under the first place.
    assert.deepEqual(findings, [
      { tool: 'luau-lsp analyze (place main)', lines: [`${UTIL}(1,1): TypeError: Type 'number' could not be converted into 'string'`] },
    ]);
    assert.ok(!notes.some((note) => /luau-lsp|rojo/.test(note)), notes.join('\n'));
  });

  test('a place whose sourcemap fails to build falls back to sourcemap.json, with a note', () => {
    const { calls, run } = fakeTools({ failing: ['run'] });
    const tools = { 'luau-lsp': 'luau-lsp', rojo: 'rojo' };

    const withoutRootSourcemap = runChecks({ root: REPO, files: [ROOM], tools, run });
    assert.deepEqual(withoutRootSourcemap.findings, []);
    assert.ok(withoutRootSourcemap.notes.includes(
      'luau-lsp analyze (place run) skipped: rojo sourcemap failed for place run (error: project is broken), and there is no sourcemap.json.',
    ));
    assert.equal(luauLspCalls(calls).length, 0);

    const sourcemap = file('sourcemap.json', '{}');
    try {
      const { findings, notes } = runChecks({ root: REPO, files: [ROOM], tools, run });
      assert.deepEqual(findings.map((finding) => finding.tool), ['luau-lsp analyze (place run)']);
      assert.ok(notes.includes(
        'rojo sourcemap failed for place run (error: project is broken), so luau-lsp analyze (place run) used sourcemap.json, which may map another place.',
      ));
    } finally {
      rmSync(sourcemap);
    }
  });

  test('without rojo it checks against sourcemap.json, and says so when there is more than one place', () => {
    const { calls, run } = fakeTools();
    const sourcemap = file('sourcemap.json', '{}');
    try {
      const { findings, notes } = runChecks({ root: REPO, files: [SHOP, ROOM], tools: { 'luau-lsp': 'luau-lsp' }, run });
      assert.deepEqual(luauLspCalls(calls).map(targetsOf), [[SHOP, ROOM]]);
      assert.deepEqual(findings.map((finding) => finding.tool), ['luau-lsp analyze']);
      assert.ok(notes.some((note) => /^rojo was not found .*, so luau-lsp analyze used sourcemap\.json, which maps one place\.$/.test(note)), notes.join('\n'));
    } finally {
      rmSync(sourcemap);
    }
  });
});
