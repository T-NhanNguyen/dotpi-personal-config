import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { runParallelEdits } from '../parallel-edits.ts';
import { events, exists, fixture, git, identity, task } from './parallel-edits-fixtures/repo.mjs';

const linkModes = [['symlink', '120000'], ['gitlink', '160000']];
const alpha = task('alpha', ['alpha']);
const ownedLink = 'alpha/nested/link';

async function linkFixture(t) {
  const setup = await fixture(t);
  // Check out Git symlinks as plain files; Windows may require symlink privileges.
  git(setup.repo, 'config', '--local', 'core.symlinks', 'false');
  return setup;
}

async function stageLink(dir, path, mode, commit) {
  const file = join(dir, path);
  let oid = commit;
  if (mode === '120000') {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '../value.txt');
    oid = git(dir, 'hash-object', '-w', '--no-filters', '--', path).trim();
  } else {
    // Mirror Git's checkout of an uninitialized submodule.
    await mkdir(file, { recursive: true });
  }
  git(dir, 'update-index', '--add', '--cacheinfo', `${mode},${oid},${path}`);
}

function assertTreeEntry(dir, tree, path, mode) {
  const [metadata, entry] = git(dir, '--literal-pathspecs', 'ls-tree', '-rz', tree, '--', path).split('\t');
  assert.equal(metadata.split(' ')[0], mode, `Git mode of ${tree}:${path}`);
  assert.equal(entry, `${path}\0`);
}

function checkoutState(repo) {
  return {
    branches: git(repo, 'show-ref', '--heads'),
    worktrees: git(repo, 'worktree', 'list', '--porcelain', '-z'),
    index: git(repo, 'ls-files', '--stage', '-z'),
    status: git(repo, 'status', '--porcelain=v1', '-z', '--untracked-files=all'),
  };
}

test('admission rejects committed link descendants without acquiring any batch resources', async (t) => {
  for (const [kind, mode] of linkModes) {
    await t.test(kind, async (sub) => {
      const { repo, state, base } = await linkFixture(sub);
      await stageLink(repo, ownedLink, mode, base);
      git(repo, 'commit', '-m', `Commit ${kind} under alpha`);
      assertTreeEntry(repo, 'HEAD', ownedLink, mode);
      const before = checkoutState(repo);
      const index = await readFile(join(repo, '.git', 'index'));
      let launches = 0;

      await assert.rejects(runParallelEdits(repo, [task('beta'), alpha], undefined, async () => {
        launches++;
        return { exitCode: 0 };
      }), /Owned path contains a symlink or submodule: alpha\/nested\/link/);

      assert.equal(launches, 0);
      assert.deepEqual(await readdir(state), []);
      assert.equal(await exists(join(repo, '.git', 'pi-parallel-edits')), false);
      assert.deepEqual(checkoutState(repo), before);
      assert.deepEqual(await readFile(join(repo, '.git', 'index')), index);
    });
  }
});

test('admission and snapshots allow links outside the owned tree', { timeout: 30_000 }, async (t) => {
  const { repo, base } = await linkFixture(t);
  await stageLink(repo, 'alpha-extra/link', '120000', base);
  await stageLink(repo, 'shared/module', '160000', base);
  git(repo, 'commit', '-m', 'Commit links outside alpha');
  assertTreeEntry(repo, 'HEAD', 'alpha-extra/link', '120000');
  assertTreeEntry(repo, 'HEAD', 'shared/module', '160000');

  const [result] = await runParallelEdits(repo, [alpha], undefined, async (_, dir) => {
    await writeFile(join(dir, 'alpha/value.txt'), 'regular owned edit\n');
    return { exitCode: 0 };
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.verifyExit, 0);
  assert.equal(git(repo, 'show', `${result.commit}:alpha/value.txt`), 'regular owned edit\n');
  assertTreeEntry(repo, result.commit, 'alpha-extra/link', '120000');
  assertTreeEntry(repo, result.commit, 'shared/module', '160000');
});

test('audits and snapshots bracket and Unicode paths below a portable claim', { timeout: 30_000 }, async (t) => {
  const { repo } = await fixture(t);
  const files = [
    ['src/routes/[id]/page.ts', 'bracket route\n'],
    ['src/routes/café.ts', 'Unicode route\n'],
  ];
  const [result] = await runParallelEdits(repo, [task('routes', ['src/routes'])], undefined, async (_, dir) => {
    for (const [path, content] of files) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), content);
    }
    // Leave the bracket path untracked and put the Unicode path in the index.
    git(dir, '--literal-pathspecs', 'add', '--', files[1][0]);
    return { exitCode: 0 };
  });

  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.verifyExit, 0);
  for (const [path, content] of files) {
    assertTreeEntry(repo, result.commit, path, '100644');
    assert.equal(git(repo, 'show', `${result.commit}:${path}`), content);
  }
});

test('rejects bracket and Unicode paths outside the claimed directory', { timeout: 30_000 }, async (t) => {
  const { repo } = await fixture(t);
  const path = 'src/routes-extra/[id]/café.ts';
  const [result] = await runParallelEdits(repo, [task('routes', ['src/routes'])], undefined, async (_, dir) => {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), 'outside claim\n');
    return { exitCode: 0 };
  });

  assert.equal(result.workerExit, 0, JSON.stringify(result));
  assert.equal(result.ok, false);
  assert.equal(result.verifyExit, null);
  assert.equal(result.commit, undefined);
  assert.ok(result.error?.includes(`Out-of-scope workspace change: ${path}`), JSON.stringify(result));
});

test('acceptance rejects staged and committed link descendants before verification', async (t) => {
  for (const [kind, mode] of linkModes) {
    for (const committed of [false, true]) {
      await t.test(`${committed ? 'committed' : 'staged'} ${kind}`, { timeout: 30_000 }, async (sub) => {
        const { repo, state, base } = await linkFixture(sub);
        let ids;
        const [result] = await runParallelEdits(repo, [alpha], undefined, async (_, dir, env) => {
          ids = identity(env);
          await stageLink(dir, ownedLink, mode, base);
          if (committed) git(dir, 'commit', '-m', `Add owned ${kind}`);
          assertTreeEntry(dir, committed ? 'HEAD' : git(dir, 'write-tree').trim(), ownedLink, mode);
          return { exitCode: 0 };
        });

        assert.equal(result.workerExit, 0, JSON.stringify(result));
        assert.equal(result.ok, false);
        assert.equal(result.verifyExit, null);
        assert.equal(result.commit, undefined);
        assert.equal(result.cleanup, 'clean');
        assert.match(result.error, !committed && kind === 'gitlink'
          ? /Workspace changes submodule alpha\/nested\/link/
          : /Owned path contains a symlink or submodule: alpha\/nested\/link/);
        assert.deepEqual(await events(state, ids.id, 'verify'), []);
        const head = git(result.worktree, 'rev-parse', 'HEAD').trim();
        if (committed) {
          assert.equal(git(result.worktree, 'rev-parse', 'HEAD^').trim(), base);
          assertTreeEntry(result.worktree, head, ownedLink, mode);
        } else {
          assert.equal(head, base, 'rejection did not advance the branch');
          assertTreeEntry(result.worktree, git(result.worktree, 'write-tree').trim(), ownedLink, mode);
        }
      });
    }
  }
});
