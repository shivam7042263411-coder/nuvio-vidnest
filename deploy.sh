#!/usr/bin/env bash
# deploy.sh — bump patch version, update core.js MANIFEST + package.json, deploy wrangler worker.
set -euo pipefail

cd "$(dirname "$0")/reanime-subs"

# --- read current version from package.json ---
CURRENT=$(node -e "console.log(require('./package.json').version)")
MAJOR=$(echo "$CURRENT" | cut -d. -f1)
MINOR=$(echo "$CURRENT" | cut -d. -f2)
PATCH=$(echo "$CURRENT" | cut -d. -f3)
NEW_VERSION="$MAJOR.$MINOR.$((PATCH + 1))"

# --- write new version to VERSION file, package.json, and core.js MANIFEST ---
echo "$NEW_VERSION" > ../VERSION
node -e "
const fs = require('fs');
const p = './package.json';
const d = JSON.parse(fs.readFileSync(p, 'utf8'));
d.version = '$NEW_VERSION';
fs.writeFileSync(p, JSON.stringify(d, null, 2) + '\n');
"
sed -i '' "s/version: \"$CURRENT\"/version: \"$NEW_VERSION\"/" core.js

echo "Bumping version $CURRENT -> $NEW_VERSION"

# --- deploy ---
npx wrangler deploy
