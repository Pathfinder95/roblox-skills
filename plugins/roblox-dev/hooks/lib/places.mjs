// Sourcemaps for a repo with a project per place (`places/<name>/default.project.json`). A root
// sourcemap.json there maps only the place it was last written for, so luau-lsp reads every
// require in another place's files as unknown. Each place gets its own sourcemap, built into a
// temp folder, and each edited file is checked against the sourcemap of every place whose project
// mounts it: a place's own files against that place's, and shared code against each place's.

import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { findRojoProject, forwardSlashes, instancePathOfFile } from './rojo.mjs';

function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// The places of the multi-place repo rooted at root, as { name, mounts } in name order, or an
// empty list when root is any other kind of project.
export function placesOf(root) {
  const project = findRojoProject(root);
  return project?.places && resolve(project.root) === resolve(root) ? project.places : [];
}

// The files (paths relative to root) each place checks, as { name, files }, leaving out places
// with none. A file goes to every place whose project mounts it. A file no place mounts goes to
// the place whose folder holds it, else to the first place (a Lune tool), since every sourcemap
// leaves it out alike.
export function filesByPlace(root, places, files) {
  const groups = places.map((place) => ({ name: place.name, files: [] }));
  for (const file of files) {
    const absolute = resolve(root, file);
    let owners = groups.filter((_, index) => instancePathOfFile({ root, mounts: places[index].mounts }, absolute) !== undefined);
    if (owners.length === 0) {
      const folder = forwardSlashes(relative(root, absolute)).match(/^places\/([^/]+)\//)?.[1];
      owners = groups.filter((group) => group.name === folder);
    }
    for (const group of owners.length > 0 ? owners : groups.slice(0, 1)) {
      group.files.push(file);
    }
  }
  return groups.filter((group) => group.files.length > 0);
}

// Runs `rojo sourcemap places/<name>/default.project.json --absolute` for each named place into
// a new temp folder, then calls use with a map from name to { path } for a built sourcemap or
// { result } for a failed run (as `run` returns it). The folder is removed once use returns.
export function withPlaceSourcemaps({ root, names, rojo, run }, use) {
  const dir = mkdtempSync(join(tmpdir(), 'roblox-dev-sourcemaps-'));
  try {
    const built = new Map();
    for (const name of names) {
      const path = join(dir, `${name}.json`);
      const result = run(rojo, ['sourcemap', `places/${name}/default.project.json`, '-o', path, '--absolute'], root);
      built.set(name, result.status === 0 && !result.errorCode && isFile(path) ? { path } : { result });
    }
    return use(built);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
