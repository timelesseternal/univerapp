import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// Only the disposable deployment copy is rewritten. Classic scripts share
// globals, so keep top-level names and don't bundle or reorder the files.
export function minifyAssets(root) {
  // Release metadata tools also import this file without build dependencies.
  const { transformSync } = createRequire(import.meta.url)('esbuild');
  for (const loader of ['js', 'css']) {
    const dir = resolve(root, 'assets', loader);
    for (const file of readdirSync(dir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith('.' + loader)) continue;
      if (file.name === 'sw.js' || file.name === 'updates.js') continue;
      const path = resolve(dir, file.name);
      const { code, warnings } = transformSync(readFileSync(path, 'utf8'), {
        sourcefile: file.name, loader, charset: 'utf8', legalComments: 'inline',
        minifyWhitespace: true, minifyIdentifiers: loader === 'js'
      });
      for (const warning of warnings) console.warn(file.name, warning.text);
      writeFileSync(path, code);
    }
  }
  // One request in the same directory preserves both cascade order and
  // relative font URLs. Only combine adjacent plain stylesheet links.
  const index = resolve(root, 'index.html');
  const html = readFileSync(index, 'utf8');
  const links = [...html.matchAll(/<link rel="stylesheet" href="\.\/(assets\/css\/[\w.-]+\.css)">/g)];
  if (links.length < 2) return;
  const start = links[0].index, end = links.at(-1).index + links.at(-1)[0].length;
  const group = html.slice(start, end);
  if (group.replace(/\s/g, '') !== links.map(link => link[0]).join('').replace(/\s/g, '')) return;
  const styles = links.map(link => readFileSync(resolve(root, link[1]), 'utf8'));
  if (styles.some(css => /@(import|charset)\b/i.test(css))) return;
  writeFileSync(resolve(root, 'assets/css/release.css'), styles.join('\n'));
  writeFileSync(index, html.slice(0, start) + '<link rel="stylesheet" href="./assets/css/release.css">' + html.slice(end));
}

const versionTag = /<meta name="unilink-version" content="[^"]*">/g;
const cacheName = /const CACHE_NAME = '[^']+';/g;
const runtimeVersion = /const CURRENT_VERSION = '[^']+';/g;
const shellIntegrity = /const SHELL_INTEGRITY = [^\r\n]+;/g;

// Content IDs remain stable on an unchanged redeploy. Normalize generated
// markers before hashing so repeated builds produce exactly the same release.
export function buildRelease(root) {
  const files = ['index.html', 'manifest.webmanifest', 'package.json', 'vercel.json'].filter(path => existsSync(resolve(root, path)));
  function collect(directory) {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) collect(path);
      else if (entry.isFile()) files.push(relative(root, path).replaceAll('\\', '/'));
    }
  }
  collect(resolve(root, 'assets'));
  collect(resolve(root, 'api'));
  const indexPath = resolve(root, 'index.html'), workerPath = resolve(root, 'assets/js/sw.js');
  const updatesPath = resolve(root, 'assets/js/updates.js');
  const html = readFileSync(indexPath, 'utf8'), worker = readFileSync(workerPath, 'utf8'), updates = readFileSync(updatesPath, 'utf8');
  if ([...html.matchAll(versionTag)].length !== 1 || [...worker.matchAll(cacheName)].length !== 1
    || [...worker.matchAll(shellIntegrity)].length !== 1
    || [...updates.matchAll(runtimeVersion)].length !== 1) throw new Error('Release markers are missing or ambiguous');
  const hash = createHash('sha256');
  for (const path of files.sort()) {
    let bytes = readFileSync(resolve(root, path));
    if (path === 'index.html') bytes = Buffer.from(html.replace(versionTag, '<meta name="unilink-version" content="RELEASE">'));
    if (path === 'assets/js/sw.js') bytes = Buffer.from(worker.replace(cacheName, "const CACHE_NAME = 'RELEASE';").replace(shellIntegrity, 'const SHELL_INTEGRITY = {};'));
    if (path === 'assets/js/updates.js') bytes = Buffer.from(updates.replace(runtimeVersion, "const CURRENT_VERSION = 'RELEASE';"));
    hash.update(path).update('\0').update(String(bytes.length)).update('\0').update(bytes);
  }
  const version = hash.digest('hex');
  writeFileSync(indexPath, html.replace(versionTag, `<meta name="unilink-version" content="${version}">`));
  writeFileSync(updatesPath, updates.replace(runtimeVersion, `const CURRENT_VERSION = '${version}';`));
  const integrity = {};
  for (const path of files.filter(path => path === 'index.html' || path === 'manifest.webmanifest' || path.startsWith('assets/') && path !== 'assets/js/sw.js')) {
    integrity['/' + path] = 'sha256-' + createHash('sha256').update(readFileSync(resolve(root, path))).digest('base64');
  }
  integrity['/'] = integrity['/index.html'];
  writeFileSync(workerPath, worker.replace(cacheName, `const CACHE_NAME = 'univer-shell-${version}';`)
    .replace(shellIntegrity, `const SHELL_INTEGRITY = ${JSON.stringify(integrity)};`));
  writeFileSync(resolve(root, 'version.json'), JSON.stringify({ version }) + '\n');
  return version;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
  if (process.argv.includes('--minify')) minifyAssets(root);
  console.log(`uniq. release: ${buildRelease(root)}`);
}
