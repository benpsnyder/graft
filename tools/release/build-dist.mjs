#!/usr/bin/env node
// Builds the standalone, zero-dependency distribution tree pushed to the `latest` branch
// (and tagged with its UTC timestamp). Everything needed to run the `graft` CLI, install the
// `graft-sync` skill, and invoke the GitHub Action lives in this tree.
//
//   node tools/release/build-dist.mjs [--out .dist-branch] [--timestamp YYYYMMDDTHHMMSSZ] [--commit <sha>]
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';
import { packageReadme } from '../package-readme/package-readme.mjs';

const TIMESTAMP_RE = /^\d{8}T\d{6}Z$/;

/** Format a Date as a compact UTC timestamp suitable for git tags and semver prereleases (YYYYMMDDTHHMMSSZ). */
export function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`
  );
}

/** True when `ts` matches YYYYMMDDTHHMMSSZ. */
export function isValidTimestamp(ts) {
  return typeof ts === 'string' && TIMESTAMP_RE.test(ts);
}

function headCommit(root) {
  try {
    return (
      execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

/**
 * Bundle `@graftsync/cli` and copy the GitHub Action, skill, plugin metadata, LICENSE, and
 * link-rewritten README into `outDir` so the directory can be committed directly to the `latest`
 * distribution branch.
 */
export async function buildDist({ root, outDir, timestamp = formatTimestamp(), commit = headCommit(root) }) {
  if (!isValidTimestamp(timestamp)) {
    throw new Error(`invalid timestamp "${timestamp}": expected YYYYMMDDTHHMMSSZ (UTC)`);
  }
  const entry = path.join(root, 'packages/cli/dist/bin.js');
  if (!existsSync(entry)) {
    throw new Error(`built CLI entrypoint not found at ${entry}; run \`pnpm build\` first`);
  }

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(path.join(outDir, 'dist'), { recursive: true });

  const inlineGraftLazyRequires = {
    name: 'inline-graft-lazy-requires',
    transform(code) {
      if (!code.includes('__graft_lazy')) return null;
      return code.replace(
        /let __graft_lazy(\d+)_value;\s*const __graft_lazy\1\s*=\s*\(\)\s*=>\s*\(__graft_lazy\1_value\s*\?\?=\s*require\((['"])([^'"]+)\2\)\)/g,
        'import __graft_lazy$1_mod from $2$3$2; const __graft_lazy$1 = () => __graft_lazy$1_mod',
      );
    },
  };

  const bundle = await rolldown({
    input: entry,
    platform: 'node',
    // Keep Node built-ins external; jiti is lazily imported only by Project.loadModule (which falls back to native ESM import).
    external: [/^node:/, 'jiti'],
    plugins: [inlineGraftLazyRequires],
  });
  const { output } = await bundle.generate({
    format: 'esm',
    codeSplitting: false,
    minify: true,
  });
  await bundle.close();

  const chunk = output.find((item) => item.type === 'chunk');
  if (!chunk) throw new Error('rolldown produced no output chunk');
  const leaked = chunk.imports.filter((spec) => !isBuiltin(spec));
  if (leaked.length) {
    throw new Error(`dist bundle contains non-builtin static imports: ${leaked.join(', ')}`);
  }
  if (/require\(["']\.\.?\//.test(chunk.code)) {
    throw new Error('dist bundle contains unresolved relative require() calls');
  }

  const binPath = path.join(outDir, 'dist/bin.js');
  writeFileSync(binPath, chunk.code, 'utf8');
  chmodSync(binPath, 0o755);

  // Ship SKILL.md next to dist/bin.js (for `graft init --agent`), under packages/skill/ (for packages/action),
  // and under skills/graft-sync/ (for `npx skills add`).
  const skillSrc = path.join(root, 'packages/skill/SKILL.md');
  const skillContent = readFileSync(skillSrc, 'utf8');
  for (const rel of ['dist/SKILL.md', 'packages/skill/SKILL.md', 'skills/graft-sync/SKILL.md']) {
    const dest = path.join(outDir, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    writeFileSync(dest, skillContent, 'utf8');
  }

  const version = `0.0.0-${timestamp}`;
  const graftDist = {
    timestamp,
    sourceCommit: commit ?? null,
  };

  // Ship the GitHub Action (plain ESM .mjs, no tests), stamped with the same UTC timestamp.
  const actionOut = path.join(outDir, 'packages/action');
  mkdirSync(actionOut, { recursive: true });
  for (const file of ['action.yml', 'README.md']) {
    cpSync(path.join(root, 'packages/action', file), path.join(actionOut, file));
  }
  const actionPkg = JSON.parse(readFileSync(path.join(root, 'packages/action/package.json'), 'utf8'));
  writeFileSync(path.join(actionOut, 'package.json'), `${JSON.stringify({ ...actionPkg, version, graftDist }, null, 2)}\n`, 'utf8');
  cpSync(path.join(root, 'packages/action/src'), path.join(actionOut, 'src'), { recursive: true });

  // Ship Claude Code plugin manifests and LICENSE.
  cpSync(path.join(root, '.claude-plugin'), path.join(outDir, '.claude-plugin'), { recursive: true });
  cpSync(path.join(root, 'LICENSE'), path.join(outDir, 'LICENSE'));

  // Rewrite relative README links to the source commit (or main if git metadata is unavailable).
  const ref = commit ?? 'main';
  writeFileSync(
    path.join(outDir, 'README.md'),
    packageReadme(readFileSync(path.join(root, 'README.md'), 'utf8'), { root, ref, imageRef: ref }),
    'utf8',
  );

  // Root package.json for branch-based installation (`github:brandonroberts/graft#latest` or `#<timestamp>`).
  const cliPkg = JSON.parse(readFileSync(path.join(root, 'packages/cli/package.json'), 'utf8'));
  const distPkg = {
    name: cliPkg.name,
    version,
    description: cliPkg.description,
    type: 'module',
    license: cliPkg.license,
    repository: {
      type: 'git',
      url: 'git+https://github.com/brandonroberts/graft.git',
    },
    homepage: cliPkg.homepage,
    bugs: cliPkg.bugs,
    keywords: cliPkg.keywords,
    engines: cliPkg.engines,
    bin: {
      graft: './dist/bin.js',
    },
    files: ['dist', 'packages/action', 'packages/skill', 'skills', '.claude-plugin', 'LICENSE', 'README.md'],
    graftDist,
  };
  writeFileSync(path.join(outDir, 'package.json'), `${JSON.stringify(distPkg, null, 2)}\n`, 'utf8');

  return {
    outDir,
    version,
    timestamp,
    sourceCommit: commit ?? null,
    bundleBytes: Buffer.byteLength(chunk.code, 'utf8'),
  };
}

function parseCliArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' || arg === '--timestamp' || arg === '--commit') {
      const value = argv[++i];
      if (!value) throw new Error(`missing value for ${arg}`);
      opts[arg.slice(2)] = value;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const args = parseCliArgs(process.argv.slice(2));
  const outDir = path.resolve(root, args.out ?? '.dist-branch');
  const result = await buildDist({ root, outDir, timestamp: args.timestamp, commit: args.commit });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const kb = (result.bundleBytes / 1024).toFixed(1);
    console.log(`built ${result.version} (${kb} KB) in ${path.relative(root, result.outDir) || result.outDir}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
