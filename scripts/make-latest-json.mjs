// Writes the updater manifest the desktop app polls (latest.json) for a Windows build.
// Usage: node scripts/make-latest-json.mjs <tag> <out-dir> [notes]
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [tag, outDir, notes = ''] = process.argv.slice(2);
if (!tag || !outDir) throw new Error('Usage: node scripts/make-latest-json.mjs <tag> <out-dir> [notes]');

const files = readdirSync(outDir);
const entry = (kind, suffix) => {
  const file = files.find((f) => f.endsWith(suffix));
  if (!file) throw new Error(`${kind} installer not found`);
  return {
    signature: readFileSync(join(outDir, `${file}.sig`), 'utf8').trim(),
    url: `https://github.com/Bluetwinklez/noesis/releases/download/${tag}/${encodeURIComponent(file)}`,
  };
};

// The updater looks for `windows-x86_64-<installer the app came from>` first, then `windows-x86_64`.
// Without its own entry an MSI install (Program Files) would download the per-user setup.exe and
// could end up as a second copy next to the old one. All MSI languages share one upgrade code.
const nsis = entry('NSIS', '-setup.exe');
const msi = entry('MSI', '_x64_en-US.msi');
const manifest = {
  version: tag.replace(/^v/, ''),
  notes,
  pub_date: new Date().toISOString(),
  platforms: {
    'windows-x86_64': nsis,
    'windows-x86_64-nsis': nsis,
    'windows-x86_64-msi': msi,
  },
};
writeFileSync(join(outDir, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
console.log(`latest.json → ${manifest.version}`);
