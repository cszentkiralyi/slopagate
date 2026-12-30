// Generate the SEA asset list from what is on disk, so adding a plugin or a
// skill cannot leave it out of the binary. The hand-maintained list dropped
// assets/plugins/memory/memory.js, which the memory plugin requires at load.
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..', 'assets');

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

// Asset keys are paths relative to assets/, which is how the runtime matches
// them: skills/<name>/... and plugins/<name>/...
const assets = {};
for (const file of walk(ROOT)) {
  const key = path.relative(ROOT, file).split(path.sep).join('/');
  assets[key] = path.join('assets', ...key.split('/'));
}

const file = path.join(__dirname, '..', 'sea.json');
const sea = JSON.parse(fs.readFileSync(file, 'utf8'));
sea.assets = assets;
fs.writeFileSync(file, JSON.stringify(sea, null, 2) + '\n');
console.log(`sea.json: ${Object.keys(assets).length} assets`);