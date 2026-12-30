#!/bin/sh

SEA_JS="src/sea.js"

# Regenerate the asset list so a new plugin or skill can't be left out of the
# binary; the list used to be maintained by hand and dropped memory.js.
node scripts/sea-assets.js || exit 1

npx esbuild src/slopagate.js --bundle \
  --outfile="$SEA_JS" \
  --platform=node \
  --format=cjs \
  --target=node25
  
node --build-sea sea.json && rm "$SEA_JS"