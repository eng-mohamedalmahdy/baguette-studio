#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const BAGUETTE_VERSION = '0.2.12';
const BAGUETTE_SHA256 = '32c21cc91c1d3b930bb01e9404139608e6d1ae1d274ef83b4f9dc68d99d8eeac';
const DOWNLOAD_URL = `https://github.com/tddworks/baguette/releases/download/v${BAGUETTE_VERSION}/baguette_v${BAGUETTE_VERSION}_macOS_arm64.tar.gz`;

const scriptDir = dirname(fileURLToPath(import.meta.url));
const vscodeRoot = resolve(scriptDir, '..');
const outDir = join(vscodeRoot, 'resources', 'baguette');
const tgzPath = join(outDir, 'baguette-macos-arm64.tar.gz');
const gradleCachedTgz = resolve(vscodeRoot, '..', 'src', 'main', 'resources', 'baguette', 'baguette-macos-arm64.tar.gz');

function sha256(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

async function main() {
  mkdirSync(outDir, { recursive: true });

  if (!existsSync(tgzPath) || sha256(tgzPath) !== BAGUETTE_SHA256) {
    if (existsSync(gradleCachedTgz) && sha256(gradleCachedTgz) === BAGUETTE_SHA256) {
      copyFileSync(gradleCachedTgz, tgzPath);
      console.log(`Copied verified baguette v${BAGUETTE_VERSION} from Gradle resources.`);
    } else {
      console.log(`Downloading baguette v${BAGUETTE_VERSION} from ${DOWNLOAD_URL}...`);
      const res = await fetch(DOWNLOAD_URL);
      if (!res.ok) {
        throw new Error(`Failed to download baguette: HTTP ${res.status} ${res.statusText}`);
      }
      const buf = Buffer.from(await res.arrayBuffer());
      writeFileSync(tgzPath, buf);
      const actual = sha256(tgzPath);
      if (actual !== BAGUETTE_SHA256) {
        throw new Error(`Baguette checksum mismatch: expected ${BAGUETTE_SHA256}, got ${actual}`);
      }
      console.log(`Downloaded and verified baguette v${BAGUETTE_VERSION}.`);
    }
  } else {
    console.log(`Baguette v${BAGUETTE_VERSION} already present and verified.`);
  }

  writeFileSync(join(outDir, 'VERSION'), `${BAGUETTE_VERSION}\n`, 'utf8');
  const licensePath = join(outDir, 'LICENSE-baguette.txt');
  if (!existsSync(licensePath)) {
    writeFileSync(licensePath, 'Apache-2.0, see https://github.com/tddworks/baguette/blob/main/LICENSE\n', 'utf8');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
