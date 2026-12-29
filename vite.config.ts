import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

const REPO_URL = 'https://github.com/Shanzid01/Portfolio';
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;
const PLACEHOLDER_RE = /__(?:BUILD_DATE|COMMIT_SHA|COMMIT_HREF)__/;
const DATE_FMT = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'America/Toronto',
});

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function readValidSha(raw: string): string {
  const trimmed = raw.trim();
  return GIT_SHA_RE.test(trimmed) ? trimmed : '';
}

function runGit(cmd: string): string {
  try {
    return execSync(cmd, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function readBuildColophon() {
  const fullSha =
    readValidSha(process.env.CF_PAGES_COMMIT_SHA ?? '') ||
    readValidSha(process.env.GITHUB_SHA ?? '') ||
    readValidSha(runGit('git rev-parse HEAD'));
  const shortSha = fullSha ? fullSha.slice(0, 7) : 'dev';
  const commitHref = fullSha ? `${REPO_URL}/commit/${fullSha}` : REPO_URL;

  const isoDate = (fullSha ? runGit(`git show -s --format=%cI ${fullSha}`) : '') || runGit('git log -1 --format=%cI');
  const parsed = isoDate ? new Date(isoDate) : new Date();
  const buildDate = DATE_FMT.format(Number.isNaN(parsed.getTime()) ? new Date() : parsed);

  return {
    shortSha,
    commitHref,
    buildDate,
    htmlShortSha: escapeHtml(shortSha),
    htmlCommitHref: escapeHtml(commitHref),
    htmlBuildDate: escapeHtml(buildDate),
  };
}

function verifyBuiltArtifacts(outRoot: string, publicRoot: string): void {
  const indexPath = join(outRoot, 'index.html');
  const headersPath = join(publicRoot, '_headers');
  const html = readFileSync(indexPath, 'utf8');
  if (PLACEHOLDER_RE.test(html)) {
    throw new Error('Unreplaced build colophon placeholder found in dist/index.html');
  }

  const headers = readFileSync(headersPath, 'utf8');
  for (const match of html.matchAll(/<script(?:\s+([^>]*))?>([\s\S]*?)<\/script>/g)) {
    const attrs = match[1] ?? '';
    const body = match[2] ?? '';
    if (/\bsrc=/.test(attrs) || /type=["']application\/ld\+json["']/i.test(attrs)) continue;
    const hash = `sha256-${createHash('sha256').update(body).digest('base64')}`;
    if (!headers.includes(`'${hash}'`)) {
      throw new Error(`Inline script hash ${hash} is missing from public/_headers CSP`);
    }
  }
}

function injectColophonPlugin(): Plugin {
  const c = readBuildColophon();
  const stampText = (text: string) =>
    text
      .replaceAll('__BUILD_DATE__', () => c.buildDate)
      .replaceAll('__COMMIT_SHA__', () => c.shortSha)
      .replaceAll('__COMMIT_HREF__', () => c.commitHref);
  let outRoot = resolve('dist');
  let publicRoot = resolve('public');

  return {
    name: 'inject-build-colophon',
    configResolved(config) {
      outRoot = resolve(config.root, config.build.outDir);
      publicRoot = config.publicDir ? resolve(config.publicDir) : resolve(config.root, 'public');
    },
    transformIndexHtml(html) {
      return html
        .replaceAll('__BUILD_DATE__', () => c.htmlBuildDate)
        .replaceAll('__COMMIT_SHA__', () => c.htmlShortSha)
        .replaceAll('__COMMIT_HREF__', () => c.htmlCommitHref);
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if ((req.url ?? '').split('?')[0] === '/llms.txt') {
          const src = join(publicRoot, 'llms.txt');
          if (existsSync(src)) {
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');
            res.end(stampText(readFileSync(src, 'utf8')));
            return;
          }
        }
        next();
      });
    },
    closeBundle() {
      const llmsPath = join(outRoot, 'llms.txt');
      if (existsSync(llmsPath)) {
        const stamped = stampText(readFileSync(llmsPath, 'utf8'));
        if (PLACEHOLDER_RE.test(stamped)) {
          throw new Error('Unreplaced build colophon placeholder found in dist/llms.txt');
        }
        writeFileSync(llmsPath, stamped);
      }
      verifyBuiltArtifacts(outRoot, publicRoot);
    },
  };
}

export default defineConfig({
  appType: 'mpa',
  plugins: [injectColophonPlugin()],
  build: {
    target: 'es2022',
    sourcemap: false,
  },
});
