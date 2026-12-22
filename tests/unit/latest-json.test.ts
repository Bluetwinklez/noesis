import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

describe('make-latest-json', () => {
  let dir: string;
  const run = () => execFileSync(process.execPath, ['scripts/make-latest-json.mjs', 'v1.2.3', dir, 'Notes'], { stdio: 'pipe' });
  const add = (name: string, signature?: string) => {
    writeFileSync(join(dir, name), 'x');
    if (signature) writeFileSync(join(dir, `${name}.sig`), `${signature}\n`);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'noesis-latest-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('gives each installer kind its own signed update', () => {
    add('noesis-1.2.3-windows-x64.msi');
    add('Noesis_1.2.3_x64_tr-TR.msi', 'sig-tr');
    add('Noesis_1.2.3_x64_en-US.msi', 'sig-msi');
    add('Noesis_1.2.3_x64-setup.exe', 'sig-nsis');
    run();
    const manifest = JSON.parse(readFileSync(join(dir, 'latest.json'), 'utf8'));
    const base = 'https://github.com/Bluetwinklez/noesis/releases/download/v1.2.3';
    const nsis = { signature: 'sig-nsis', url: `${base}/Noesis_1.2.3_x64-setup.exe` };
    expect(manifest).toMatchObject({ version: '1.2.3', notes: 'Notes' });
    expect(manifest.platforms).toEqual({
      'windows-x86_64': nsis,
      'windows-x86_64-nsis': nsis,
      'windows-x86_64-msi': { signature: 'sig-msi', url: `${base}/Noesis_1.2.3_x64_en-US.msi` },
    });
  });

  it('fails instead of publishing an update without the MSI or its signature', () => {
    add('Noesis_1.2.3_x64-setup.exe', 'sig-nsis');
    expect(run).toThrow(/MSI installer not found/);
    add('Noesis_1.2.3_x64_en-US.msi');
    expect(run).toThrow(/ENOENT/);
  });
});
