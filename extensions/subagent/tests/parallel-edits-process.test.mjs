import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { assertEditProcessesStopped, cancelEditProcess, managedEditSpawn } from '../edit-process.ts';
import { runParallelEdits } from '../parallel-edits.ts';
import { MANIFEST, events, exists, fixture, git, recordDir, records, task, waitFor } from './parallel-edits-fixtures/repo.mjs';

const windows = process.platform === 'win32';
const guardError = /edit processes outstanding.*\.guard/i;

async function writeForegroundFixture(state) {
  const file = join(state, 'foreground.mjs');
  await writeFile(file, `import { spawn } from 'node:child_process';
import { closeSync, existsSync, fsyncSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [, self, state, rootPid] = process.argv;
if (!rootPid) {
  // The foreground root reaps its leaf even when the group is cancelled.
  process.on('SIGTERM', () => {});
  const leaf = spawn(process.execPath, [self, state, String(process.pid)], { stdio: 'inherit', shell: false });
  leaf.on('error', (error) => { throw error; });
  leaf.once('close', (code) => {
    writeFileSync(join(state, 'reaped'), '');
    process.exitCode = code ?? 1;
  });
} else {
  const ready = join(state, 'foreground-ready');
  process.on('SIGTERM', () => {
    writeFileSync(join(state, 'leaf-terminated'), '');
    process.exit(0);
  });
  const fd = openSync(ready + '.tmp', 'wx');
  writeFileSync(fd, JSON.stringify({
    id: process.env.PI_EDIT_RUN_ID, worktree: process.env.PI_EDIT_WORKTREE,
    root: Number(rootPid), leaf: process.pid,
  }));
  fsyncSync(fd);
  closeSync(fd);
  renameSync(ready + '.tmp', ready);
  const deadline = Date.now() + 20_000;
  const timer = setInterval(() => {
    if (existsSync(join(state, 'release-leaf')) || Date.now() >= deadline) clearInterval(timer);
  }, 20);
}
`);
  return file;
}

function pidLive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

async function foregroundMilestone(repo, state) {
  const ready = join(state, 'foreground-ready');
  await waitFor('nested foreground process to publish its durable milestone', () => exists(ready));
  const milestone = JSON.parse(await readFile(ready, 'utf8'));
  assert(pidLive(milestone.leaf), 'the nested process is live, not just a stale marker');
  assert(await exists(milestone.worktree), 'the controller supplied the worktree path');
  const guard = (await records(repo)).find((name) => name.startsWith(`${milestone.id}.process-`));
  assert(guard, 'an edit process guard was journaled before launch');
  let active;
  await waitFor('journal receipt for actual workload PID', async () => {
    const lines = (await readFile(join(recordDir(repo), guard), 'utf8')).split('\n');
    if (!lines[1] || lines[2] !== '') return false;
    active = JSON.parse(lines[1]);
    return true;
  });
  assert.equal(active.pid, milestone.root);
  assert.notEqual(active.supervisor, active.pid);
  return { ...milestone, supervisor: active.supervisor, guard };
}

test('the managed handle observes fast exit and can cancel before dispatch', { timeout: 20_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pi process test '));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const id = 'fast-edit';
  const options = { cwd: dir, env: { ...process.env, PI_EDIT_RECORD_DIR: dir, PI_EDIT_RUN_ID: id } };
  const literal = 'argument ; & | $ % ^';
  const fast = await managedEditSpawn(process.execPath, ['-e', 'console.log(process.argv[1]); process.exitCode = 23', literal], options);
  let output = '';
  fast.stdout.setEncoding('utf8').on('data', (chunk) => { output += chunk; });
  fast.stderr.resume();
  assert.deepEqual(await once(fast, 'close'), [23, null]);
  assert.equal(output.trimEnd(), literal);
  await assertEditProcessesStopped(dir, id);

  const marker = join(dir, 'should-not-launch');
  const cancelled = await managedEditSpawn(process.execPath,
    ['-e', 'require("node:fs").writeFileSync(process.argv[1], "launched")', marker], options);
  const closed = once(cancelled, 'close');
  cancelled.stdout.resume();
  cancelled.stderr.resume();
  cancelEditProcess(cancelled);
  assert.deepEqual(await closed, [1, null]);
  assert.equal(await exists(marker), false);
  await assertEditProcessesStopped(dir, id);
});

test('a hard-killed controller does not let recovery tear down a live or unconfirmed worker tree', { timeout: 60_000 }, async (t) => {
  const { repo, state } = await fixture(t);
  const foreground = await writeForegroundFixture(state);
  const controllerFile = join(state, 'controller.mjs');
  await writeFile(controllerFile, `import { once } from 'node:events';
import { runParallelEdits } from ${JSON.stringify(new URL('../parallel-edits.ts', import.meta.url).href)};
import { managedEditSpawn } from ${JSON.stringify(new URL('../edit-process.ts', import.meta.url).href)};
const [repo, foreground, state] = process.argv.slice(2);
await runParallelEdits(repo, [{ agent: 'worker', task: 'alpha', owns: ['alpha'], forbidden: [] }], undefined,
  async (_task, cwd, env) => {
    const child = await managedEditSpawn(process.execPath, [foreground, state], { cwd, env });
    child.stdout.resume();
    child.stderr.pipe(process.stderr);
    const [exitCode] = await once(child, 'close');
    return { exitCode };
  });
`);
  const controller = fork(controllerFile, [repo, foreground, state], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const exited = once(controller, 'close');
  let milestone;
  let paused = false;
  try {
    milestone = await foregroundMilestone(repo, state);
    await assert.rejects(assertEditProcessesStopped(recordDir(repo), milestone.id), guardError);
    if (!windows) {
      // Hold the supervisor so the leaf is still live when recovery reaches the
      // guard, independent of how quickly Git and the cancellation timer run.
      process.kill(milestone.supervisor, 'SIGSTOP');
      paused = true;
    }
    assert(controller.kill('SIGKILL'));
    assert.deepEqual(await exited, [null, 'SIGKILL']);
    if (!windows) assert(pidLive(milestone.leaf));

    const [blocked] = await runParallelEdits(repo, [task('beta')], undefined, async () => {
      assert.fail('recovery must not launch a new worker while the old tree is live or uncertain');
    });
    assert.equal(blocked.cleanup, 'outstanding');
    assert.match(blocked.cleanupError, guardError);
    assert.equal((await events(state, milestone.id, 'teardown')).length, 0);
    assert(await exists(join(recordDir(repo), `${milestone.id}.json`)));
    assert(await exists(milestone.worktree));

    if (!windows) {
      await writeFile(join(state, 'release-leaf'), '');
      await waitFor('foreground root to reap its leaf', () => exists(join(state, 'reaped')));
      process.kill(milestone.supervisor, 'SIGCONT');
      paused = false;
      await waitFor('supervisor to confirm tree exit', async () => !(await exists(join(recordDir(repo), milestone.guard))));
      const [retry] = await runParallelEdits(repo, [task('beta')], undefined, async () => ({ exitCode: 0 }));
      assert.equal(retry.ok, true, JSON.stringify(retry));
      assert.equal((await events(state, milestone.id, 'teardown')).length, 1);
    }
  } finally {
    await writeFile(join(state, 'release-leaf'), '');
    if (paused) process.kill(milestone.supervisor, 'SIGCONT');
    if (controller.exitCode === null && controller.signalCode === null) controller.kill('SIGKILL');
    await exited;
    if (milestone) await waitFor('foreground leaf exit', () => !pidLive(milestone.leaf));
  }
});

test('cancelling a nested verify-only hook proves foreground exit or preserves the recovery guard', { timeout: 60_000 }, async (t) => {
  const { repo, state } = await fixture(t);
  const foreground = await writeForegroundFixture(state);
  await writeFile(join(repo, MANIFEST), JSON.stringify({ verify: [process.execPath, foreground, state] }));
  git(repo, 'add', '--', MANIFEST);
  git(repo, 'commit', '-m', 'Use foreground verify-only recipe');
  const controller = new AbortController();
  const run = runParallelEdits(repo, [task('alpha')], controller.signal, async () => ({ exitCode: 0 }));
  let milestone;
  try {
    milestone = await foregroundMilestone(repo, state);
    controller.abort();
    const [result] = await run;
    assert.equal(result.ok, false);
    assert.match(result.error, /verify: cancelled/i);
    assert(await exists(result.worktree), 'cancelled worktree is retained');
    if (windows) {
      assert.equal(result.cleanup, 'outstanding');
      assert.match(result.cleanupError, guardError);
      assert(await exists(join(recordDir(repo), `${milestone.id}.json`)));
      const [blocked] = await runParallelEdits(repo, [task('beta')], undefined, async () => {
        assert.fail('verify-only recovery must check the previous process guard');
      });
      assert.match(blocked.cleanupError, guardError);
    } else {
      assert.equal(result.cleanup, 'clean', JSON.stringify(result));
      assert(await exists(join(state, 'leaf-terminated')), 'the nested leaf received the group signal');
      assert(await exists(join(state, 'reaped')), 'the root reaped the leaf before cleanup');
      assert.equal(pidLive(milestone.leaf), false);
      assert.deepEqual(await records(repo), []);
    }
  } finally {
    controller.abort();
    await writeFile(join(state, 'release-leaf'), '');
    await run;
    if (milestone) await waitFor('foreground leaf exit', () => !pidLive(milestone.leaf));
  }
});
