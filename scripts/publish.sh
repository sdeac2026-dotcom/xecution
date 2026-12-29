#!/usr/bin/env bash
# Publish Xecution to your GitHub account and turn on GitHub Pages.
#
# 1. Create an empty public repository named "xecution" at https://github.com/new
#    (no README, no .gitignore, no license — this repo already has them).
# 2. Run this script from the project directory. It pushes main and tells you
#    how to enable Pages. GitHub Actions then builds and deploys on every push.
set -euo pipefail
cd "$(dirname "$0")/.."
REMOTE="${1:-https://github.com/sdeac2026-dotcom/xecution.git}"
git remote get-url origin >/dev/null 2>&1 || git remote add origin "$REMOTE"
echo "Pushing main to $REMOTE …"
git push -u origin main
echo
echo "Done. Next, in the repository on GitHub:"
echo "  Settings → Pages → Build and deployment → Source: GitHub Actions"
echo "  (the deploy workflow requests this automatically; confirm it if prompted)"
echo
echo "Your app:   ${REMOTE%.git}" | sed 's|github.com/|github.io/|; s|/xecution$|/xecution/|'
echo "  → the Pages URL will be  https://<your-username>.github.io/xecution/"
echo "  → Actions → 'Nightly calibration' → Run workflow  publishes the first calibration and candle history."
