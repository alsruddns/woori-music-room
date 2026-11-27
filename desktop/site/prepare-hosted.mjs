import { readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [exe, checkout, version] = process.argv.slice(2);
if (!exe || !checkout || !/^\d+\.\d+\.\d+$/.test(version || '')) {
  throw new Error('Usage: node prepare-hosted.mjs <exe> <Site checkout> <version>');
}

const source = fileURLToPath(new URL('.', import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(checkout, '.openai', 'hosting.json'), 'utf8'));
if (manifest.static?.directory !== 'dist' || !manifest.project_id) throw new Error('Expected a static Sites checkout.');

const binary = readFileSync(exe);
if (binary.toString('ascii', 0, 2) !== 'MZ') throw new Error('Expected a Windows executable.');

const dist = path.join(checkout, 'dist');
const downloads = path.join(dist, 'downloads');
const release = path.join(downloads, version);
const chunkSize = 20 * 1024 * 1024;
const chunks = [];
mkdirSync(release, { recursive: true });
for (let offset = 0; offset < binary.length; offset += chunkSize) {
  const data = binary.subarray(offset, offset + chunkSize);
  const name = `karaoke-${chunks.length + 1}.bin`;
  writeFileSync(path.join(release, name), data);
  chunks.push({ name, size: data.length });
}
const filename = `woori-home-karaoke-${version}.exe`;
writeFileSync(path.join(release, 'package.json'), JSON.stringify({ filename, size: binary.length, chunks }));
const page = readFileSync(path.join(source, 'index.html'), 'utf8');
writeFileSync(path.join(dist, 'index.html'), page
  .replace('id="downloadApp"', `id="downloadApp" data-package="downloads/${version}/package.json"`)
  .replace('</body>', '<script src="download.js"></script>\n</body>'));
copyFileSync(path.join(source, 'download.js'), path.join(dist, 'download.js'));
rmSync(path.join(downloads, 'woori-home-karaoke.exe'), { force: true });
console.log(`Prepared ${filename} as ${chunks.length} assets (${binary.length} bytes)`);
