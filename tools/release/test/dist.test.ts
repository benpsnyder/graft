import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error -- plain .mjs tooling module without type declarations
import { buildDist, formatTimestamp, isValidTimestamp } from '../build-dist.mjs';
// @ts-expect-error -- plain .mjs tooling module without type declarations
import { publishDistBranch } from '../publish-branch.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

const tempDirs: string[] = [];
function mktemp(prefix: string) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('branch-based dist builder', () => {
  it('formats and validates compact UTC timestamps', () => {
    const ts = formatTimestamp(new Date('2026-12-03T09:05:07.123Z'));
    expect(ts).toBe('20261203T090507Z');
    expect(isValidTimestamp(ts)).toBe(true);
    expect(isValidTimestamp('2026-12-03')).toBe(false);
    expect(isValidTimestamp('v0.3.7')).toBe(false);
  });

  it('rejects malformed timestamps loudly', async () => {
    const outDir = path.join(mktemp('graft-dist-bad-'), 'dist');
    await expect(buildDist({ root: repoRoot, outDir, timestamp: '0.3.8' })).rejects.toThrow(/invalid timestamp/);
  });

  it('builds a zero-dependency bundled CLI + Action tree that runs standalone', async () => {
    const outDir = path.join(mktemp('graft-dist-build-'), 'dist');
    const ts = '20261203T204500Z';
    const commit = '0123456789abcdef0123456789abcdef01234567';
    const res = await buildDist({ root: repoRoot, outDir, timestamp: ts, commit });

    expect(res.version).toBe(`0.0.0-${ts}`);
    expect(res.sourceCommit).toBe(commit);
    expect(res.bundleBytes).toBeGreaterThan(50_000);

    const pkg = JSON.parse(readFileSync(path.join(outDir, 'package.json'), 'utf8')) as Record<string, unknown>;
    expect(pkg.name).toBe('@graftsync/cli');
    expect(pkg.version).toBe(`0.0.0-${ts}`);
    expect(pkg.dependencies).toBeUndefined();
    expect(pkg.bin).toEqual({ graft: './dist/bin.js' });
    expect(pkg.graftDist).toEqual({ timestamp: ts, sourceCommit: commit });

    const expectedSkill = readFileSync(path.join(repoRoot, 'packages/skill/SKILL.md'), 'utf8');
    expect(readFileSync(path.join(outDir, 'dist/SKILL.md'), 'utf8')).toBe(expectedSkill);
    expect(readFileSync(path.join(outDir, 'packages/skill/SKILL.md'), 'utf8')).toBe(expectedSkill);
    expect(readFileSync(path.join(outDir, 'skills/graft-sync/SKILL.md'), 'utf8')).toBe(expectedSkill);

    expect(existsSync(path.join(outDir, 'packages/action/action.yml'))).toBe(true);
    expect(existsSync(path.join(outDir, 'packages/action/src/run.mjs'))).toBe(true);
    expect(existsSync(path.join(outDir, 'packages/action/src/sync-action.mjs'))).toBe(true);
    expect(existsSync(path.join(outDir, 'packages/action/test'))).toBe(false);
    const actionPkg = JSON.parse(readFileSync(path.join(outDir, 'packages/action/package.json'), 'utf8')) as Record<string, unknown>;
    expect(actionPkg.name).toBe('@graftsync/action');
    expect(actionPkg.version).toBe(`0.0.0-${ts}`);
    expect(actionPkg.graftDist).toEqual({ timestamp: ts, sourceCommit: commit });
    expect(existsSync(path.join(outDir, '.claude-plugin/plugin.json'))).toBe(true);
    expect(existsSync(path.join(outDir, 'LICENSE'))).toBe(true);

    const readme = readFileSync(path.join(outDir, 'README.md'), 'utf8');
    expect(readme).toContain(`https://github.com/brandonroberts/graft/blob/${commit}/docs/spec.md`);
    expect(readme).toContain(`https://raw.githubusercontent.com/brandonroberts/graft/${commit}/docs/workflow.png`);
    expect(readme).not.toMatch(/\]\((?!https?:|#|mailto:)[^)]+\)/);

    const bin = path.join(outDir, 'dist/bin.js');

    // Runs --version cleanly outside any node_modules tree.
    const versionOut = execFileSync(process.execPath, [bin, '--version'], { cwd: outDir, encoding: 'utf8' }).trim();
    expect(versionOut).toBe(`0.0.0-${ts}`);

    // Runs `init --agent` using the bundled SKILL.md with zero node_modules.
    const projectDir = mktemp('graft-dist-init-');
    mkdirSync(path.join(projectDir, '.claude'));
    execFileSync(process.execPath, [bin, 'init', '--agent'], { cwd: projectDir, encoding: 'utf8' });
    expect(readFileSync(path.join(projectDir, '.claude/skills/graft-sync/SKILL.md'), 'utf8')).toBe(expectedSkill);

    // Runs `check` against this repository's real dogfood grafts.
    const checkOut = execFileSync(process.execPath, [bin, 'check', '--root', repoRoot, '--json'], {
      cwd: outDir,
      encoding: 'utf8',
    });
    const reports = JSON.parse(checkOut) as Array<{ ok: boolean }>;
    expect(reports.length).toBeGreaterThanOrEqual(3);
    expect(reports.every((r) => r.ok)).toBe(true);
  });

  it('publishes linear commits on latest with timestamp tags and installs cleanly via pnpm', async () => {
    const tmp = mktemp('graft-dist-git-');
    const remote = path.join(tmp, 'remote.git');
    const work = path.join(tmp, 'work');
    const dist1 = path.join(tmp, 'dist-1');
    const dist2 = path.join(tmp, 'dist-2');

    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
    git(tmp, 'init', '--bare', '-b', 'main', remote);
    git(tmp, 'clone', remote, work);
    writeFileSync(path.join(work, 'README.md'), '# source\n');
    git(work, 'add', '.');
    git(work, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init');
    git(work, 'push', '-u', 'origin', 'main');
    const mainHeadBefore = git(work, 'rev-parse', 'HEAD');

    const ts1 = '20261203T200000Z';
    const ts2 = '20261203T200100Z';
    await buildDist({ root: repoRoot, outDir: dist1, timestamp: ts1, commit: mainHeadBefore });
    await buildDist({ root: repoRoot, outDir: dist2, timestamp: ts2, commit: mainHeadBefore });

    const first = publishDistBranch({
      repoDir: work,
      distDir: dist1,
      branch: 'latest',
      tag: ts1,
      timestamp: ts1,
      sourceCommit: mainHeadBefore,
      remote: 'origin',
      push: true,
    });
    expect(first.parentSha).toBeNull();
    expect(first.tag).toBe(ts1);
    expect(first.pushed).toBe(true);
    // Source repo HEAD and working tree are untouched.
    expect(git(work, 'rev-parse', 'HEAD')).toBe(mainHeadBefore);
    expect(git(work, 'status', '--porcelain')).toBe('');

    // Duplicate tag is refused loudly.
    expect(() =>
      publishDistBranch({
        repoDir: work,
        distDir: dist2,
        branch: 'latest',
        tag: ts1,
        timestamp: ts2,
        sourceCommit: mainHeadBefore,
        remote: 'origin',
        push: false,
      }),
    ).toThrow(/already exists/);

    const second = publishDistBranch({
      repoDir: work,
      distDir: dist2,
      branch: 'latest',
      tag: ts2,
      timestamp: ts2,
      sourceCommit: mainHeadBefore,
      remote: 'origin',
      push: true,
    });
    expect(second.parentSha).toBe(first.commitSha);
    expect(git(remote, 'rev-parse', 'refs/heads/latest')).toBe(second.commitSha);
    expect(git(remote, 'rev-parse', `refs/tags/${ts1}`)).toBe(first.commitSha);
    expect(git(remote, 'rev-parse', `refs/tags/${ts2}`)).toBe(second.commitSha);

    // Real pnpm install from the `latest` branch and running the installed `graft` binary.
    const consumer = path.join(tmp, 'consumer');
    mkdirSync(consumer);
    writeFileSync(path.join(consumer, 'package.json'), JSON.stringify({ name: 'consumer', version: '1.0.0', private: true }));
    execFileSync('pnpm', ['add', '-D', `git+file://${remote}#latest`], { cwd: consumer, stdio: 'pipe' });
    const consumerPkg = JSON.parse(readFileSync(path.join(consumer, 'package.json'), 'utf8')) as {
      devDependencies?: Record<string, string>;
    };
    expect(consumerPkg.devDependencies?.['@graftsync/cli']).toBe(`git+file://${remote}#latest`);
    const binOut = execFileSync(path.join(consumer, 'node_modules/.bin/graft'), ['--version'], {
      cwd: consumer,
      encoding: 'utf8',
    }).trim();
    expect(binOut).toBe(`0.0.0-${ts2}`);

    // Real pnpm dlx pinned to the earlier timestamp tag runs that exact snapshot.
    const dlxOut = execFileSync('pnpm', ['dlx', `git+file://${remote}#${ts1}`, '--version'], {
      cwd: tmp,
      encoding: 'utf8',
    }).trim();
    expect(dlxOut).toBe(`0.0.0-${ts1}`);
  });
});
