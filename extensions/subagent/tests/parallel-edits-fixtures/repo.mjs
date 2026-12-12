import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

export const READY_TIMEOUT = 15_000;
export const BASE_ALPHA = 'base alpha\n';
export const BASE_BETA = 'base beta\n';
export const BASE_SECRET = 'base shared\n';
export const REJECTED = 'reject this change\n';
export const MANIFEST = '.pi/parallel-edits.json';
export const TEARDOWN = '.pi/teardown.mjs';
export const HOOK_ARG = 'literal ; & | $ % ^ (argument)';

export function git(cwd, ...argv) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return execFileSync('git', ['--no-optional-locks', ...argv], {
    cwd, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, encoding: 'utf8', timeout: READY_TIMEOUT, windowsHide: true,
  });
}

export function task(label, owns = [`${label}/value.txt`], forbidden = ['shared']) {
  return { agent: `agent-${label}`, task: label, owns, forbidden };
}

export function identity(env) {
  return {
    id: env.PI_EDIT_RUN_ID,
    project: env.COMPOSE_PROJECT_NAME,
    database: env.PI_EDIT_DB_NAME,
  };
}

export async function exists(file) {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
}

export function runtimeDir(state, id) {
  return join(state, `runtime-${id}`);
}

export function control(state, name) {
  return join(state, name);
}

export async function events(state, id, phase) {
  let text;
  try {
    text = await readFile(join(state, `${id}-${phase}.jsonl`), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }
  return text.trimEnd().split('\n').map((line) => JSON.parse(line));
}

// Poll observable signals, not elapsed time. A broken rendezvous fails with its own label.
export async function waitFor(label, predicate, timeout = READY_TIMEOUT) {
  const deadline = performance.now() + timeout;
  while (!(await predicate())) {
    if (performance.now() >= deadline) assert.fail(`Timed out waiting for ${label}`);
    await delay(20);
  }
}

export const recordDir = (repo) => join(repo, '.git', 'pi-parallel-edits', 'records');

export async function records(repo) {
  const dir = recordDir(repo);
  return (await exists(dir)) ? (await readdir(dir)).sort() : [];
}

export async function fixture(t, { committedRecipe = true } = {}) {
  const temporary = await mkdtemp(join(tmpdir(), 'pi edit tests '));
  t.after(() => rm(temporary, { recursive: true, force: true, maxRetries: 5 }));
  const root = await realpath(temporary);
  const repo = join(root, 'repo');
  const state = join(root, 'observations');
  const hooks = join(root, 'empty git hooks');
  await Promise.all([repo, state, hooks].map((dir) => mkdir(dir)));
  git(repo, 'init', '--template=', '--initial-branch=caller');
  for (const [key, value] of Object.entries({
    'user.name': 'Parallel Edits Test', 'user.email': 'tests@example.invalid', 'commit.gpgSign': 'false',
    'core.autocrlf': 'false', 'core.hooksPath': hooks, 'core.fsmonitor': 'false', 'core.sparseCheckout': 'false',
  })) git(repo, 'config', '--local', key, value);

  const hook = fileURLToPath(new URL('./hook.mjs', import.meta.url));
  const recipe = Object.fromEntries(['setup', 'verify', 'teardown'].map((phase) => [
    phase, phase === 'teardown'
      ? [process.execPath, TEARDOWN, hook, state, phase, HOOK_ARG]
      : [process.execPath, hook, state, phase, HOOK_ARG],
  ]));
  await Promise.all(['.pi', 'alpha', 'beta', 'shared'].map((dir) => mkdir(join(repo, dir))));
  await Promise.all([
    writeFile(join(repo, 'alpha/value.txt'), BASE_ALPHA),
    writeFile(join(repo, 'beta/value.txt'), BASE_BETA),
    writeFile(join(repo, 'shared/secret.txt'), BASE_SECRET),
    writeFile(join(repo, TEARDOWN), `import { pathToFileURL } from 'node:url';
const [node, , hook, ...args] = process.argv;
process.argv = [node, hook, ...args];
await import(pathToFileURL(hook).href);
`),
  ]);
  if (committedRecipe) await writeFile(join(repo, MANIFEST), JSON.stringify(recipe));
  git(repo, 'add', '--all');
  git(repo, 'commit', '-m', 'Fixture base');
  if (!committedRecipe) await writeFile(join(repo, MANIFEST), JSON.stringify(recipe));
  return { repo, state, recipe, base: git(repo, 'rev-parse', 'HEAD').trim() };
}
