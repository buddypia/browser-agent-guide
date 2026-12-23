#!/bin/bash
# package-extension.sh — Creates a clean ZIP for Chrome Web Store submission
#
# Lists what goes IN rather than what stays out: the repo root also holds sibling worktrees,
# captured screenshots (ai-inbox/) and local .env files, and an exclude-list ships every
# new one of those until someone remembers to add a line.
set -euo pipefail
cd "$(dirname "$0")"

SOURCES=(manifest.json background content icons lib offscreen options sidepanel)

EXTENSION_NAME="browser-agent-guide"
VERSION=$(node -p "JSON.parse(require('fs').readFileSync('manifest.json', 'utf8')).version")
OUTPUT="${EXTENSION_NAME}-v${VERSION}.zip"

# Remove old package
rm -f "$OUTPUT"

# Dotfiles, source maps and nested archives are never part of the extension, even inside these folders
zip -q -r "$OUTPUT" "${SOURCES[@]}" -x ".*" -x "*/.*" -x "*.map" -x "*.zip" -x "*/Thumbs.db"

echo "--------------------------------------------------"
unzip -l "$OUTPUT"
echo "Packaged: $OUTPUT ($(du -h "$OUTPUT" | cut -f1))"
echo "--------------------------------------------------"
