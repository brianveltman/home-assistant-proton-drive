#!/usr/bin/env bash
# Adds release notes to the app's changelog, proton_drive_bridge/CHANGELOG.md,
# which Home Assistant shows with an app update. They become a section for the
# version, above the newest one. Does nothing when the changelog already has a
# section for the version.
#
# The Release workflow (.github/workflows/release.yml) runs this script with
# the notes of a published release, and for a beta with the notes of the draft
# release.
#
# Usage: .github/scripts/add-release-notes.sh <version> <file with the notes in Markdown>
set -euo pipefail

version=${1:-}
notes_file=${2:-}
if [ -z "$version" ] || [ ! -f "$notes_file" ]; then
  echo "Usage: $0 <version> <file with the notes in Markdown>" >&2
  exit 2
fi

changelog=$(git rev-parse --show-toplevel)/proton_drive_bridge/CHANGELOG.md
heading="## $version"

if grep -qxF -- "$heading" "$changelog"; then
  echo "The changelog already has a section for $version"
  exit 0
fi

# Release notes edited on GitHub have Windows line endings. Command
# substitution drops the trailing line breaks.
notes=$(tr -d '\r' < "$notes_file")
if [ -z "${notes//[[:space:]]/}" ]; then
  notes='- No changes'
fi

# awk reads the heading and the notes from the environment: a value passed with
# -v would lose the backslashes that escape Markdown in the notes.
HEADING="$heading" NOTES="$notes" awk '
  !added && /^## / { print ENVIRON["HEADING"]; print ""; print ENVIRON["NOTES"]; print ""; added = 1 }
  { print }
  END { if (!added) { print ""; print ENVIRON["HEADING"]; print ""; print ENVIRON["NOTES"] } }
' "$changelog" > "$changelog.tmp"
cat "$changelog.tmp" > "$changelog"
rm "$changelog.tmp"
echo "Added the release notes for $version to the changelog"
