import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdir, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { runParallelEdits } from '../parallel-edits.ts';
import {
  BASE_ALPHA, BASE_BETA, BASE_SECRET, MANIFEST, REJECTED, TEARDOWN, control, events, exists, fixture, git,
  identity, recordDir, records, runtimeDir, task, waitFor,
} from './parallel-edits-fixtures/repo.mjs';

const read = (dir, file) => readFile(join(dir, file), 'utf8');
const write = (dir, file, content) => writeFile(join(dir, file), content);
const head = (dir) => git(dir, 'rev-parse', 'HEAD').trim();
const status = (dir) => git(dir, 'status', '--porcelain=v1', '-z', '--untracked-files=all');

async function assertPhases(state, dir, ids, base, expected) {
  const privateState = dirname(dirname(dir));
  for (const phase of ['setup', 'verify', 'teardown']) {
    const observations = await events(state, ids.id, phase);
    assert.equal(observations.length, expected[phase] ?? 0, `${phase} observations for ${ids.id}`);
    for (const observation of observations) {
      const { id, project, database, cwd, worktree, records } = observation;
      assert.deepEqual({ id, project, database }, ids, `environment propagated to ${phase}`);
      assert.equal(relative(dir, worktree), '', `${phase} received the original edit path`);
      assert.equal(relative(join(privateState, 'records'), records), '', `${phase} received the private records path`);
      if (phase === 'teardown') {
        assert.notEqual(relative(dir, cwd), '', 'teardown did not run in the edit checkout');
        assert.equal(relative(join(privateState, 'teardowns'), dirname(cwd)), '', 'teardown cwd is private controller state');
        assert.equal(observation.head, base, 'teardown read the recorded base');
        assert.equal(observation.status, '', 'teardown started clean');
        assert.equal(await exists(cwd), false, 'the controller disposed of its teardown checkout');
      } else {
        assert.equal(relative(dir, cwd), '', `${phase} ran in its task worktree`);
      }
    }
  }
}

async function onlySetupIdentity(state) {
  const setups = (await readdir(state)).filter((name) => name.endsWith('-setup.jsonl'));
  assert.equal(setups.length, 1);
  const id = setups[0].slice(0, -'-setup.jsonl'.length);
  const [{ project, database }] = await events(state, id, 'setup');
  return { id, project, database };
}

function assertHandedOff(repo, result) {
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.workerExit, 0);
  assert.equal(result.verifyExit, 0);
  assert.equal(result.cleanup, 'clean');
  assert.equal(result.worktree, undefined);
  assert.match(result.commit, /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/);
  assert.equal(git(repo, 'rev-parse', `refs/heads/${result.branch}`).trim(), result.commit);
}

async function callerSnapshot(repo) {
  return {
    head: head(repo), branch: git(repo, 'symbolic-ref', 'HEAD'), status: status(repo),
    index: git(repo, 'ls-files', '--stage', '-z'), staged: git(repo, 'diff', '--cached', '--no-ext-diff'),
    unstaged: git(repo, 'diff', '--no-ext-diff'),
    files: await Promise.all(['alpha/value.txt', 'beta/value.txt', 'shared/caller-only.txt', MANIFEST].map((file) => read(repo, file))),
  };
}

test('rejects invalid batches before creating worktrees or launching workers or hooks', async (t) => {
  const cases = [
    ['directory and descendant owners overlap', true, [task('parent', ['alpha']), task('child', ['alpha/value.txt'])], /overlapping owned paths/i],
    ['another task excludes this claim', true, [task('alpha'), task('intruder', ['shared/secret.txt'], [])], /intersects forbidden path/i],
    ['recipe exists only in the caller index and checkout', false, [task('alpha')], /parallel-edits\.json.*missing regular recipe/i],
  ];
  for (const [label, committedRecipe, tasks, error] of cases) {
    await t.test(label, async (sub) => {
      const { repo, state } = await fixture(sub, { committedRecipe });
      if (!committedRecipe) git(repo, 'add', '--', MANIFEST);
      const branches = git(repo, 'show-ref', '--heads');
      const worktrees = git(repo, 'worktree', 'list', '--porcelain', '-z');
      let launches = 0;
      await assert.rejects(runParallelEdits(repo, tasks, undefined, async () => {
        launches++;
        return { exitCode: 0 };
      }), error);
      assert.equal(launches, 0);
      assert.deepEqual(await readdir(state), []);
      assert.equal(git(repo, 'show-ref', '--heads'), branches);
      assert.equal(git(repo, 'worktree', 'list', '--porcelain', '-z'), worktrees);
      assert.equal(await exists(join(repo, '.git', 'pi-parallel-edits')), false);
    });
  }
});

test('concurrent edits return ordered verify 0/23 outcomes without touching the dirty caller', { timeout: 45_000 }, async (t) => {
  const { repo, state, recipe, base } = await fixture(t);
  await write(repo, 'alpha/value.txt', 'caller staged alpha\n');
  git(repo, 'add', '--', 'alpha/value.txt');
  await write(repo, 'alpha/value.txt', 'caller unstaged alpha\n');
  await write(repo, 'shared/caller-only.txt', 'caller untracked\n');
  await write(repo, MANIFEST, 'dirty and invalid, not the recipe\n');
  const before = await callerSnapshot(repo);
  const tasks = [task('alpha'), task('beta')];
  const workers = new Map();
  const accepted = 'verified alpha\n';
  const results = await runParallelEdits(repo, tasks, undefined, async (edit, dir, env) => {
    const ids = identity(env);
    assert.equal(env.PI_EDIT_RECORD_DIR, recordDir(repo));
    assert.equal(head(dir), base);
    assert.equal(await read(dir, 'alpha/value.txt'), BASE_ALPHA);
    assert.equal(await read(dir, 'beta/value.txt'), BASE_BETA);
    assert.deepEqual(JSON.parse(await read(dir, MANIFEST)), recipe);
    assert.equal(await exists(join(dir, 'shared/caller-only.txt')), false);
    assert(await exists(runtimeDir(state, ids.id)));
    await write(dir, edit.owns[0], edit.task === 'alpha' ? accepted : REJECTED);
    workers.set(edit.task, { ids, dir });
    await waitFor('both workers to reach the rendezvous', () => workers.size === tasks.length);
    if (edit.task === 'alpha') {
      // Let the second input verify and tear down first, so reporting order is observable.
      const betaId = workers.get('beta').ids.id;
      await waitFor('beta teardown before alpha returns', async () => !(await exists(runtimeDir(state, betaId))));
    }
    return { exitCode: 0 };
  });

  assert.deepEqual(results.map(({ agent, task }) => ({ agent, task })), tasks.map(({ agent, task }) => ({ agent, task })));
  assert.deepEqual(results.map((result) => result.verifyExit), [0, 23], JSON.stringify(results));
  const [good, bad] = results;
  assertHandedOff(repo, good);
  assert.equal(bad.ok, false);
  assert.equal(bad.workerExit, 0);
  assert.equal(bad.cleanup, 'clean');
  assert.match(bad.error, /verify: exited with status 23.*fixture verification rejected/is);
  assert.notEqual(good.branch, bad.branch);
  const alpha = workers.get('alpha');
  const beta = workers.get('beta');
  assert.notEqual(relative(alpha.dir, beta.dir), '');
  for (const key of ['id', 'project', 'database']) {
    assert.ok(alpha.ids[key] && beta.ids[key], `both workers have a ${key}`);
    assert.notEqual(alpha.ids[key], beta.ids[key], `workers have distinct ${key} values`);
  }
  for (const { ids, dir } of [alpha, beta]) {
    assert.notEqual(relative(repo, dir), '');
    await assertPhases(state, dir, ids, base, { setup: 1, verify: 1, teardown: 1 });
    assert.equal(await exists(runtimeDir(state, ids.id)), false);
  }
  const [verified] = await events(state, alpha.ids.id, 'verify');
  assert.deepEqual([verified.head, verified.alpha, verified.beta], [good.commit, accepted, BASE_BETA]);
  assert.equal(git(repo, 'show', `${good.commit}:alpha/value.txt`), accepted);
  assert.equal(git(repo, 'diff', '--name-only', base, good.commit).trim(), 'alpha/value.txt');
  assert.equal(await exists(alpha.dir), false);
  assert.equal(relative(beta.dir, bad.worktree), '');
  const [rejected] = await events(state, beta.ids.id, 'verify');
  assert.deepEqual([rejected.head, rejected.alpha, rejected.beta], [head(bad.worktree), BASE_ALPHA, REJECTED]);
  assert.equal(await read(bad.worktree, 'beta/value.txt'), REJECTED);
  assert.deepEqual(await callerSnapshot(repo), before);
  assert.deepEqual(await records(repo), []);
});

test('audit rejects forbidden untracked files, committed history and both sides of renames', async (t) => {
  const cases = [
    ['untracked file', 'shared/new.txt', async (dir) => {
      await write(dir, 'shared/new.txt', 'forbidden untracked\n');
    }, async (dir) => assert.equal(status(dir), '?? shared/new.txt\0')],
    ['committed change later reverted', 'shared/secret.txt', async (dir) => {
      await write(dir, 'shared/secret.txt', 'forbidden committed\n');
      git(dir, 'commit', '-am', 'Touch forbidden path');
      await write(dir, 'shared/secret.txt', BASE_SECRET);
      git(dir, 'commit', '-am', 'Restore forbidden path');
    }, async (dir, base) => {
      assert.equal(status(dir), '');
      assert.equal(git(dir, 'diff', '--name-only', base, 'HEAD'), '');
      assert.equal(git(dir, 'show', 'HEAD^:shared/secret.txt'), 'forbidden committed\n');
    }],
    ['rename out of owned directory', 'shared/moved.txt', async (dir) => {
      git(dir, 'mv', '--', 'alpha/value.txt', 'shared/moved.txt');
    }, async (dir) => assert.equal(await read(dir, 'shared/moved.txt'), BASE_ALPHA)],
    ['rename into owned directory', 'shared/secret.txt', async (dir) => {
      git(dir, 'mv', '--', 'shared/secret.txt', 'alpha/moved.txt');
    }, async (dir) => assert.equal(await read(dir, 'alpha/moved.txt'), BASE_SECRET)],
  ];
  for (const [label, forbiddenPath, mutate, assertRetained] of cases) {
    await t.test(label, { timeout: 30_000 }, async (sub) => {
      const { repo, state, base } = await fixture(sub);
      let ids;
      const [result] = await runParallelEdits(repo, [task('alpha', ['alpha'])], undefined, async (_, dir, env) => {
        ids = identity(env);
        await mutate(dir);
        return { exitCode: 0 };
      });
      assert.equal(result.ok, false);
      assert.equal(result.workerExit, 0, JSON.stringify(result));
      assert.equal(result.verifyExit, null);
      assert.equal(result.cleanup, 'clean');
      assert.ok(result.error?.includes(`Out-of-scope workspace change: ${forbiddenPath}`), JSON.stringify(result));
      await assertRetained(result.worktree, base);
      await assertPhases(state, result.worktree, ids, base, { setup: 1, teardown: 1 });
      assert.equal(await exists(runtimeDir(state, ids.id)), false);
      assert.deepEqual(await records(repo), []);
    });
  }
});

test('tears down after partial setup without launching the worker or verify', { timeout: 30_000 }, async (t) => {
  const { repo, state, base } = await fixture(t);
  await writeFile(control(state, 'fail-setup'), '');
  let launches = 0;
  const [result] = await runParallelEdits(repo, [task('alpha')], undefined, async () => {
    launches++;
    return { exitCode: 0 };
  });
  assert.equal(launches, 0);
  assert.equal(result.ok, false);
  assert.equal(result.workerExit, null);
  assert.equal(result.verifyExit, null);
  assert.match(result.error, /setup: exited with status 17.*fixture setup failed after allocation/is);
  assert.equal(result.cleanup, 'clean');
  const ids = await onlySetupIdentity(state);
  await assertPhases(state, result.worktree, ids, base, { setup: 1, teardown: 1 });
  assert.equal(await exists(runtimeDir(state, ids.id)), false);
  assert.deepEqual(await records(repo), []);
});

test('cancels an in-flight verify and retains the dirty edit; teardown requires proof of exit', { timeout: 60_000 }, async (t) => {
  const { repo, state, base } = await fixture(t);
  const windows = process.platform === 'win32';
  await writeFile(control(state, 'hold-verify'), '');
  const controller = new AbortController();
  const candidate = 'cancelled edit\n';
  const dirtyCandidate = `${candidate}uncommitted follow-up\n`;
  let ids, worktree;
  const run = runParallelEdits(repo, [task('alpha')], controller.signal, async (edit, dir, env) => {
    ids = identity(env);
    worktree = dir;
    await write(dir, edit.owns[0], candidate);
    return { exitCode: 0 };
  });
  // Fail promptly on an unexpectedly rejected run while awaiting hook readiness.
  const waiting = waitFor('verify subprocess to reach its cancellation gate', () =>
    ids && exists(control(state, `verify-ready-${ids.id}`)));
  try {
    await Promise.race([waiting, run.then((results) => assert.fail(`Run ended before cancellation: ${JSON.stringify(results)}`))]);
    // The snapshot already exists; cancellation must also retain later uncommitted bytes.
    await write(worktree, 'alpha/value.txt', dirtyCandidate);
  } finally {
    controller.abort();
    try {
      await run;
    } finally {
      // Do not release the gate before cancellation completes: that could avoid forced termination.
      if (windows) await writeFile(control(state, 'release-verify'), '');
    }
  }
  const [result] = await run;
  assert.equal(result.ok, false);
  assert.equal(result.workerExit, 0);
  assert.equal(result.verifyExit, null);
  assert.match(result.error, /verify: cancelled/i);
  assert.equal(relative(worktree, result.worktree), '', 'cancellation reports the original checkout');
  const [verified] = await events(state, ids.id, 'verify');
  assert.equal(verified.alpha, candidate);
  async function assertRetainedCandidate() {
    assert.equal(await read(worktree, 'alpha/value.txt'), dirtyCandidate);
    assert.equal(status(worktree), ' M alpha/value.txt\0');
    assert.equal(head(worktree), verified.head);
  }
  await assertRetainedCandidate();

  if (windows) {
    assert.equal(result.cleanup, 'outstanding');
    assert.match(result.cleanupError, /edit processes outstanding/i);
    const record = `${ids.id}.json`;
    const journal = await records(repo);
    const guard = journal.find((name) => name.startsWith(`${ids.id}.process-`) && name.endsWith('.guard'));
    assert(guard, 'the forced verify cancellation retained its process guard');
    assert.deepEqual(journal, [record, guard].sort(), 'only the original record and verify guard remain');
    assert.ok(result.cleanupError.includes(guard), 'cleanup identifies the retained guard');
    await assertPhases(state, worktree, ids, base, { setup: 1, verify: 1, teardown: 0 });
    assert(await exists(runtimeDir(state, ids.id)), 'unconfirmed exit leaves the original runtime allocated');

    // This direct fixture hook has no descendants at the gate: its synchronous Git lookup
    // has finished and it only polls for release. Probe the two journaled PIDs, never signal them.
    const guardPath = join(recordDir(repo), guard);
    const [, receipt, end, ...extra] = (await readFile(guardPath, 'utf8')).split('\n');
    assert.equal(end, '');
    assert.deepEqual(extra, []);
    const { pid, supervisor } = JSON.parse(receipt);
    assert.notEqual(pid, supervisor);
    for (const [label, processId] of [['verify fixture', pid], ['verify supervisor', supervisor]]) {
      assert(Number.isInteger(processId) && processId > 1 && processId <= 0x7fffffff, `valid ${label} PID`);
      await waitFor(`${label} PID ${processId} to exit`, () => {
        try { process.kill(processId, 0); return false; } catch (error) {
          if (error.code !== 'ESRCH') throw error;
          return true;
        }
      });
    }

    const [blocked] = await runParallelEdits(repo, [task('beta')], undefined, async () => {
      assert.fail('an uncleared guard must block the next worker');
    });
    assert.equal(blocked.cleanup, 'outstanding');
    assert.match(blocked.cleanupError, /windows workload tree.*has no confirmed exit/i);
    assert.deepEqual(await records(repo), journal);
    assert.equal((await events(state, ids.id, 'teardown')).length, 0);
    assert(await exists(runtimeDir(state, ids.id)));

    await unlink(guardPath);
    const [retry] = await runParallelEdits(repo, [task('beta')], undefined, async () => {
      assert.equal(await exists(runtimeDir(state, ids.id)), false, 'recovery runs before the next worker');
      return { exitCode: 0 };
    });
    assertHandedOff(repo, retry);
    await assertRetainedCandidate();
  } else {
    assert.equal(result.cleanup, 'clean', JSON.stringify(result));
  }

  await assertPhases(state, worktree, ids, base, { setup: 1, verify: 1, teardown: 1 });
  assert.equal(await exists(runtimeDir(state, ids.id)), false);
  assert.deepEqual(await records(repo), []);
});

test('reports teardown failure independently and retries the same runtime on the next invocation', { timeout: 40_000 }, async (t) => {
  const { repo, state, base } = await fixture(t);
  const fail = control(state, 'fail-teardown');
  await writeFile(fail, '');
  let ids;
  const [failed] = await runParallelEdits(repo, [task('alpha')], undefined, async (edit, dir, env) => {
    ids = identity(env);
    await write(dir, edit.owns[0], 'verified before failed cleanup\n');
    return { exitCode: 0 };
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.workerExit, 0);
  assert.equal(failed.verifyExit, 0);
  assert.equal(failed.cleanup, 'outstanding');
  assert.match(failed.cleanupError, /teardown: exited with status 31.*fixture teardown could not release/is);
  assert.equal(failed.retentionWarning, undefined);
  assert(await exists(runtimeDir(state, ids.id)));
  await assertPhases(state, failed.worktree, ids, base, { setup: 1, verify: 1, teardown: 1 });
  assert.deepEqual(await records(repo), [`${ids.id}.json`]);

  await rm(fail);
  const [next] = await runParallelEdits(repo, [task('beta')], undefined, async () => {
    assert.equal(await exists(runtimeDir(state, ids.id)), false, 'recovery finishes before the next worker');
    return { exitCode: 0 };
  });
  assertHandedOff(repo, next);
  await assertPhases(state, failed.worktree, ids, base, { setup: 1, verify: 1, teardown: 2 });
  assert.equal(await read(failed.worktree, 'alpha/value.txt'), 'verified before failed cleanup\n');
  assert.deepEqual(await records(repo), []);
});

test('pins a tracked relative teardown script to base, including recovery without the edit checkout', { timeout: 45_000 }, async (t) => {
  const { repo, state, base } = await fixture(t);
  const fail = control(state, 'fail-teardown');
  const editedRan = control(state, 'edited-teardown-ran');
  await writeFile(fail, '');
  const edited = `import { writeFile } from 'node:fs/promises';
await writeFile(${JSON.stringify(editedRan)}, 'edited script ran');
process.exitCode = 91;
`;
  let ids;
  const [failed] = await runParallelEdits(repo, [task('alpha', [TEARDOWN])], undefined, async (_, dir, env) => {
    ids = identity(env);
    await write(dir, TEARDOWN, edited);
    return { exitCode: 0 };
  });
  assert.equal(failed.verifyExit, 0, JSON.stringify(failed));
  assert.equal(failed.cleanup, 'outstanding');
  assert.match(failed.cleanupError, /teardown: exited with status 31/i, 'the original script attempted teardown');
  assert.equal(await exists(editedRan), false);
  assert.equal(await read(failed.worktree, TEARDOWN), edited, 'cleanup did not alter the edited script');
  await assertPhases(state, failed.worktree, ids, base, { setup: 1, verify: 1, teardown: 1 });

  // Simulate external deletion of the edit checkout and a controller interrupted mid-cleanup.
  await rm(failed.worktree, { recursive: true });
  const [{ cwd: stale }] = await events(state, ids.id, 'teardown');
  git(repo, 'worktree', 'add', '--detach', '--', stale, base);
  await write(stale, TEARDOWN, edited);
  git(repo, 'worktree', 'lock', '--reason', 'initializing', stale);
  await rm(fail);
  const [next] = await runParallelEdits(repo, [task('beta')], undefined, async () => {
    assert.equal(await exists(runtimeDir(state, ids.id)), false);
    return { exitCode: 0 };
  });
  assertHandedOff(repo, next);
  await assertPhases(state, failed.worktree, ids, base, { setup: 1, verify: 1, teardown: 2 });
  assert.equal(await exists(editedRan), false);
  assert.equal(await exists(failed.worktree), false);
  assert.equal(git(repo, 'show', `${failed.branch}:${TEARDOWN}`), edited);
  assert(!git(repo, 'worktree', 'list', '--porcelain', '-z').split('\0').some((entry) =>
    entry.startsWith('worktree ') && relative(stale, entry.slice(9)) === ''), 'recovery removed the stale checkout registration');
  assert.deepEqual(await records(repo), []);
});

test('cancelling during teardown leaves the verified checkout available', { timeout: 35_000 }, async (t) => {
  const { repo, state, base } = await fixture(t);
  await writeFile(control(state, 'hold-teardown'), '');
  const controller = new AbortController();
  let ids;
  const run = runParallelEdits(repo, [task('alpha')], controller.signal, async (edit, dir, env) => {
    ids = identity(env);
    await write(dir, edit.owns[0], 'verified but not handed off\n');
    return { exitCode: 0 };
  });
  const waiting = waitFor('teardown to reach its release gate', () => ids && exists(control(state, `teardown-ready-${ids.id}`)));
  try {
    await Promise.race([waiting, run.then((result) => assert.fail(`Run ended before teardown gate: ${JSON.stringify(result)}`))]);
  } finally {
    controller.abort();
    await writeFile(control(state, 'release-teardown'), '');
    await run;
  }
  const [result] = await run;
  assert.equal(result.ok, false);
  assert.equal(result.error, 'Edit cancelled');
  assert.equal(result.verifyExit, 0);
  assert.equal(result.cleanup, 'clean');
  await assertPhases(state, result.worktree, ids, base, { setup: 1, verify: 1, teardown: 1 });
  assert.equal(await read(result.worktree, 'alpha/value.txt'), 'verified but not handed off\n');
  assert.deepEqual(await records(repo), []);
});

test('hands off a verified branch when Git refuses to remove a clean checkout with a populated submodule', { timeout: 40_000 }, async (t) => {
  const { repo, state } = await fixture(t);
  const dependency = join(dirname(repo), 'dependency repo');
  const submodule = 'shared/dependency';
  const candidate = 'verified with dependency\n';
  const hooks = git(repo, 'config', '--local', '--get', 'core.hooksPath').trimEnd();
  await mkdir(dependency);
  git(dependency, 'init', '--template=');
  git(dependency, 'config', '--local', 'core.hooksPath', hooks);
  git(dependency, '-c', 'user.name=Fixture Dependency', '-c', 'user.email=dependency@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'Initial dependency');
  // Also pass the setting to the child Git processes that check out the submodule.
  const submoduleConfig = ['-c', 'protocol.file.allow=always', '-c', `core.hooksPath=${hooks}`];
  git(repo, ...submoduleConfig, 'submodule', 'add', '--', dependency, submodule);
  git(repo, 'commit', '-m', 'Add unrelated submodule');
  const base = head(repo);

  let ids, checkout;
  const [result] = await runParallelEdits(repo, [task('alpha')], undefined, async (edit, dir, env) => {
    ids = identity(env);
    checkout = dir;
    git(dir, ...submoduleConfig, 'submodule', 'update', '--init', '--', submodule);
    await write(dir, edit.owns[0], candidate);
    return { exitCode: 0 };
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.verifyExit, 0);
  assert.equal(result.cleanup, 'clean');
  assert.equal(result.cleanupError, undefined);
  assert.equal(result.error, undefined);
  assert.match(result.retentionWarning, /^git worktree failed/);
  assert.equal(result.worktree, checkout);
  assert.equal(git(checkout, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'), '');
  assert.equal(head(join(checkout, submodule)), head(dependency));
  assert.equal(head(checkout), result.commit);
  assert.equal(git(repo, 'rev-parse', `refs/heads/${result.branch}`).trim(), result.commit);
  assert.equal(git(repo, 'show', `${result.commit}:alpha/value.txt`), candidate);
  await assertPhases(state, checkout, ids, base, { setup: 1, verify: 1, teardown: 1 });
  assert.equal(await exists(runtimeDir(state, ids.id)), false);
  assert.deepEqual(await records(repo), []);
});

test('worktree drift during teardown fails handoff without leaving runtime cleanup outstanding', { timeout: 35_000 }, async (t) => {
  const { repo, state } = await fixture(t);
  await writeFile(control(state, 'hold-teardown'), '');
  let ids, checkout;
  const run = runParallelEdits(repo, [task('alpha')], undefined, async (edit, dir, env) => {
    ids = identity(env);
    checkout = dir;
    await write(dir, edit.owns[0], 'verified candidate\n');
    return { exitCode: 0 };
  });
  const waiting = waitFor('teardown to reach its release gate', () => ids && exists(control(state, `teardown-ready-${ids.id}`)));
  try {
    await Promise.race([waiting, run.then((result) => assert.fail(`Run ended before teardown gate: ${JSON.stringify(result)}`))]);
    await write(checkout, 'alpha/value.txt', 'drift after verification\n');
  } finally {
    await writeFile(control(state, 'release-teardown'), '');
    await run;
  }
  const [result] = await run;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.verifyExit, 0);
  assert.match(result.error, /could not hand off.*snapshot HEAD and a clean Git worktree/is);
  assert.equal(result.retentionWarning, undefined);
  assert.equal(result.cleanup, 'clean');
  assert.equal(result.cleanupError, undefined);
  assert.equal(result.worktree, checkout);
  assert.equal(await read(checkout, 'alpha/value.txt'), 'drift after verification\n');
  assert.equal(await exists(runtimeDir(state, ids.id)), false);
  assert.deepEqual(await records(repo), []);
});

test('rechecks an earlier verified branch when the batch is ready to return', { timeout: 40_000 }, async (t) => {
  const { repo, base } = await fixture(t);
  let alpha;
  const [first, second] = await runParallelEdits(repo, [task('alpha'), task('beta')], undefined, async (edit, dir) => {
    if (edit.task === 'alpha') {
      await write(dir, edit.owns[0], 'verified alpha\n');
      alpha = { dir, ref: git(dir, 'symbolic-ref', 'HEAD').trim() };
    } else {
      await waitFor('alpha to retire its checkout', async () => alpha && !(await exists(alpha.dir)));
      git(repo, 'update-ref', alpha.ref, base);
    }
    return { exitCode: 0 };
  });
  assertHandedOff(repo, second);
  assert.equal(first.ok, false);
  assert.equal(first.verifyExit, 0);
  assert.equal(first.cleanup, 'clean');
  assert.equal(first.worktree, undefined);
  assert.match(first.error, /could not hand off.*verified commit.*now points to/i);
  assert.notEqual(first.commit, base);
  assert.equal(git(repo, 'show', `${first.commit}:alpha/value.txt`), 'verified alpha\n');
});

function startOwner(repo, label) {
  const child = fork(new URL('./parallel-edits-fixtures/crash-owner.mjs', import.meta.url), [repo, label], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const messages = [];
  let closed;
  child.on('message', (message) => messages.push(message));
  child.on('error', (error) => { closed = { error }; });
  child.once('close', (code, signal) => { closed ??= { code, signal }; });
  return {
    child,
    async message(type) {
      await waitFor(`${label} owner message ${type}`, () => messages.length || closed);
      assert.equal(messages[0]?.type, type, JSON.stringify({ messages, closed }));
      return messages.shift();
    },
    async exited() {
      await waitFor(`${label} owner exit`, () => closed);
      return closed;
    },
    async stop() {
      if (!closed) child.kill('SIGKILL');
      return this.exited();
    },
  };
}

test('recovers an abruptly killed owner without tearing down a live owner in the same repo', { timeout: 75_000 }, async (t) => {
  const { repo, state, base } = await fixture(t);
  const active = startOwner(repo, 'beta');
  let abandoned;
  try {
    const { dir: activeDir, id: activeId, project: activeProject, database: activeDatabase } = await active.message('ready');
    const activeIds = { id: activeId, project: activeProject, database: activeDatabase };
    abandoned = startOwner(repo, 'alpha');
    const { dir: staleDir, id, project, database } = await abandoned.message('ready');
    const staleIds = { id, project, database };
    assert.notEqual(activeId, id);
    assert.deepEqual(await records(repo), [`${activeId}.json`, `${id}.json`].sort());
    assert(await exists(runtimeDir(state, activeId)));
    assert(await exists(runtimeDir(state, id)));
    assert(abandoned.child.kill('SIGKILL'), 'delivered an abrupt kill to the owner');
    assert.deepEqual(await abandoned.exited(), { code: null, signal: 'SIGKILL' });
    await assertPhases(state, staleDir, staleIds, base, { setup: 1 });
    assert(await exists(runtimeDir(state, id)), 'crash left resources for the next run');

    const [recovery] = await runParallelEdits(repo, [task('alpha')], undefined, async () => {
      assert.equal(await exists(runtimeDir(state, id)), false, 'stale runtime recovered before the worker launches');
      assert(await exists(runtimeDir(state, activeId)), 'live runtime left in place');
      return { exitCode: 0 };
    });
    assertHandedOff(repo, recovery);
    await assertPhases(state, staleDir, staleIds, base, { setup: 1, teardown: 1 });
    await assertPhases(state, activeDir, activeIds, base, { setup: 1 });
    assert.deepEqual(await records(repo), [`${activeId}.json`]);
    assert.equal(await read(staleDir, 'alpha/value.txt'), 'unhanded alpha\n');
    assert.equal(head(staleDir), base);
    assert.equal(await read(activeDir, 'beta/value.txt'), 'unhanded beta\n');

    active.child.send('finish');
    const { result } = await active.message('result');
    assertHandedOff(repo, result);
    assert.deepEqual(await active.exited(), { code: 0, signal: null });
    await assertPhases(state, activeDir, activeIds, base, { setup: 1, verify: 1, teardown: 1 });
    assert.equal(await exists(runtimeDir(state, activeId)), false);
    assert.deepEqual(await records(repo), []);
  } finally {
    await Promise.all([active.stop(), abandoned?.stop()]);
  }
});
