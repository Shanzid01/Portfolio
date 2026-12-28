import { execSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

const REPO_URL = 'https://github.com/Shanzid01/Portfolio';
const GIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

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

function readBuildColophon() {
  let fullSha = readValidSha(process.env.CF_PAGES_COMMIT_SHA ?? '');
  if (!fullSha) {
    try {
      fullSha = readValidSha(execSync('git rev-parse HEAD', { encoding: 'utf8' }));
    } catch {
      fullSha = '';
    }
  }
  const shortSha = fullSha ? fullSha.slice(0, 7) : 'dev';
  const commitHref = fullSha ? `${REPO_URL}/commit/${fullSha}` : REPO_URL;

  let isoDate = '';
  try {
    isoDate = execSync('git log -1 --format=%cI', { encoding: 'utf8' }).trim();
  } catch {
    isoDate = new Date().toISOString();
  }
  const parsed = new Date(isoDate);
  const buildDate = Number.isNaN(parsed.getTime())
    ? 'Dec 2026'
    : new Intl.DateTimeFormat('en-US', {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'America/Toronto',
      }).format(parsed);

  return {
    shortSha,
    commitHref,
    buildDate,
    htmlShortSha: escapeHtml(shortSha),
    htmlCommitHref: escapeHtml(commitHref),
    htmlBuildDate: escapeHtml(buildDate),
  };
}

function injectColophonPlugin(): Plugin {
  const c = readBuildColophon();
  const stampText = (text: string) =>
    text
      .replaceAll('__BUILD_DATE__', () => c.buildDate)
      .replaceAll('__COMMIT_SHA__', () => c.shortSha)
      .replaceAll('__COMMIT_HREF__', () => c.commitHref);
  let outDir = 'dist';

  return {
    name: 'inject-build-colophon',
    configResolved(config) {
      outDir = config.build.outDir;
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
          const src = join(process.cwd(), 'public', 'llms.txt');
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
      const target = join(process.cwd(), outDir, 'llms.txt');
      if (existsSync(target)) {
        writeFileSync(target, stampText(readFileSync(target, 'utf8')));
      }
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
