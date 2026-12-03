#!/usr/bin/env node
// Commits a built dist directory onto a distribution branch (default: `latest`) using git plumbing
// so the current working tree and index are never touched. Optionally tags the commit with its
// UTC timestamp and pushes both refs to a remote.
//
//   node tools/release/publish-branch.mjs --dist .dist-branch --timestamp YYYYMMDDTHHMMSSZ [--branch latest] [--tag YYYYMMDDTHHMMSSZ] [--commit <sha>] [--remote origin] [--push]
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidTimestamp } from './build-dist.mjs';

const DEFAULT_AUTHOR_NAME = 'github-actions[bot]';
const DEFAULT_AUTHOR_EMAIL = '41898282+github-actions[bot]@users.noreply.github.com';

function git(repoDir, args, extraEnv = {}) {
  return execFileSync('git', args, {
    cwd: repoDir,
    encoding: 'utf8',
    env: { ...process.env, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function tryResolveRef(repoDir, ref) {
  try {
    return git(repoDir, ['rev-parse', '--verify', '--quiet', ref]) || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Create a commit whose tree is the exact contents of `distDir`, update `refs/heads/<branch>`,
 * and optionally create `refs/tags/<tag>` pointing at that commit.
 * If `parentRef` resolves to a commit, the new commit extends it (linear history, fast-forward);
 * otherwise it creates an orphan root commit.
 */
export function commitDistTree({
  repoDir,
  distDir,
  branch = 'latest',
  parentRef,
  tag,
  timestamp,
  sourceCommit,
  authorName = DEFAULT_AUTHOR_NAME,
  authorEmail = DEFAULT_AUTHOR_EMAIL,
}) {
  if (!existsSync(distDir)) throw new Error(`dist directory does not exist: ${distDir}`);
  if (!isValidTimestamp(timestamp)) throw new Error(`invalid timestamp "${timestamp}": expected YYYYMMDDTHHMMSSZ (UTC)`);

  const gitDir = path.resolve(repoDir, git(repoDir, ['rev-parse', '--git-dir']));
  const parentSha = parentRef ? tryResolveRef(repoDir, parentRef) : undefined;

  const tmp = mkdtempSync(path.join(os.tmpdir(), 'graft-dist-index-'));
  const indexFile = path.join(tmp, 'index');
  try {
    const indexEnv = { GIT_INDEX_FILE: indexFile };
    git(repoDir, ['--git-dir', gitDir, '--work-tree', path.resolve(distDir), 'add', '-A'], indexEnv);
    const treeSha = git(repoDir, ['--git-dir', gitDir, 'write-tree'], indexEnv);

    const shortSha = sourceCommit ? sourceCommit.slice(0, 12) : undefined;
    const subject = shortSha ? `dist: ${timestamp} (${shortSha})` : `dist: ${timestamp}`;
    const message = sourceCommit ? `${subject}\n\nBuilt from ${sourceCommit}\n` : `${subject}\n`;

    const commitArgs = ['--git-dir', gitDir, 'commit-tree', treeSha];
    if (parentSha) commitArgs.push('-p', parentSha);
    commitArgs.push('-m', message);

    const commitSha = git(repoDir, commitArgs, {
      GIT_AUTHOR_NAME: authorName,
      GIT_AUTHOR_EMAIL: authorEmail,
      GIT_COMMITTER_NAME: authorName,
      GIT_COMMITTER_EMAIL: authorEmail,
    });

    git(repoDir, ['--git-dir', gitDir, 'update-ref', `refs/heads/${branch}`, commitSha]);
    if (tag) {
      if (tryResolveRef(repoDir, `refs/tags/${tag}`)) {
        throw new Error(`tag "${tag}" already exists`);
      }
      git(repoDir, ['--git-dir', gitDir, 'tag', tag, commitSha]);
    }

    return { branch, commitSha, treeSha, parentSha: parentSha ?? null, tag: tag ?? null };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Fetch `<remote>/<branch>` if present, commit `distDir` onto `<branch>` (extending the remote
 * branch when it exists), optionally tag it, and push when `push` is true.
 */
export function publishDistBranch({
  repoDir,
  distDir,
  branch = 'latest',
  tag,
  timestamp,
  sourceCommit,
  remote = 'origin',
  push = false,
  authorName,
  authorEmail,
}) {
  let parentRef;
  if (remote) {
    try {
      git(repoDir, ['fetch', remote, `refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
      parentRef = `refs/remotes/${remote}/${branch}`;
    } catch {
      // First publish: remote branch does not exist yet.
      parentRef = tryResolveRef(repoDir, `refs/heads/${branch}`) ? `refs/heads/${branch}` : undefined;
    }
  } else {
    parentRef = tryResolveRef(repoDir, `refs/heads/${branch}`) ? `refs/heads/${branch}` : undefined;
  }

  const committed = commitDistTree({
    repoDir,
    distDir,
    branch,
    parentRef,
    tag,
    timestamp,
    sourceCommit,
    authorName,
    authorEmail,
  });

  if (push) {
    if (!remote) throw new Error('--push requires --remote');
    const refspecs = [`refs/heads/${branch}:refs/heads/${branch}`];
    if (tag) refspecs.push(`refs/tags/${tag}:refs/tags/${tag}`);
    git(repoDir, ['push', remote, ...refspecs]);
  }

  return { ...committed, pushed: push };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (['--dist', '--timestamp', '--branch', '--tag', '--commit', '--remote', '--author-name', '--author-email'].includes(arg)) {
      const value = argv[++i];
      if (!value) throw new Error(`missing value for ${arg}`);
      opts[arg.slice(2)] = value;
    } else if (arg === '--push') {
      opts.push = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const args = parseCliArgs(process.argv.slice(2));
  if (!args.dist) throw new Error('missing required --dist <dir>');
  if (!args.timestamp) throw new Error('missing required --timestamp <YYYYMMDDTHHMMSSZ>');
  const result = publishDistBranch({
    repoDir: root,
    distDir: path.resolve(root, args.dist),
    branch: args.branch ?? 'latest',
    tag: args.tag,
    timestamp: args.timestamp,
    sourceCommit: args.commit,
    remote: args.remote ?? 'origin',
    push: !!args.push,
    authorName: args['author-name'],
    authorEmail: args['author-email'],
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `${result.pushed ? 'pushed' : 'committed'} ${result.branch} (${result.commitSha.slice(0, 12)})${result.tag ? ` tag ${result.tag}` : ''}`,
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
