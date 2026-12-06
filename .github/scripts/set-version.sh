#!/usr/bin/env bash
# Writes a version into every file that holds it:
#
#   proton_drive_bridge/config.yaml               version, which Supervisor offers
#   proton_drive_bridge/app/package.json          version
#   proton_drive_bridge/app/src/config.ts         BRIDGE_VERSION
#   custom_components/proton_drive/manifest.json  version of the integration
#
# A beta version (1.2.3-beta.4) also adds "beta" to the names of the app and of
# the app repository, so that Home Assistant tells the beta app apart from the
# stable one.
#
# The Release workflow (.github/workflows/release.yml) runs this script. Do not
# change the version in a pull request.
#
# Usage: .github/scripts/set-version.sh <1.2.3 | 1.2.3-beta.4>
set -euo pipefail

version=${1:-}
if [[ ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+)?$ ]]; then
  echo "Usage: $0 <major.minor.patch, optionally followed by -beta.<number>>, got '$version'" >&2
  exit 2
fi

cd "$(git rev-parse --show-toplevel)"

# substitute <file> <line> <sed expression>: applies the expression to the one
# line that matches the extended regular expression <line>, and fails if not
# exactly one line matches. Writes through a temporary file, because GNU and
# BSD sed take different arguments for editing in place.
substitute() {
  local file=$1 line=$2 expression=$3 count
  count=$(grep -cE "$line" "$file" || true)
  if [ "$count" != 1 ]; then
    echo "$file: expected one line matching '$line', found $count" >&2
    exit 1
  fi
  sed -E "/$line/$expression" "$file" > "$file.tmp"
  cat "$file.tmp" > "$file"
  rm "$file.tmp"
}

substitute proton_drive_bridge/config.yaml '^version: ' "s/^version: .*/version: $version/"
substitute proton_drive_bridge/app/package.json '^    "version": ' "s/\"[^\"]*\",\$/\"$version\",/"
substitute proton_drive_bridge/app/src/config.ts '^export const BRIDGE_VERSION = ' "s/'[^']*';\$/'$version';/"
substitute custom_components/proton_drive/manifest.json '^  "version": ' "s/: \"[^\"]*\"/: \"$version\"/"

if [[ $version == *-beta.* ]]; then
  substitute proton_drive_bridge/config.yaml '^name: .* \(unofficial\)$' 's/ \(unofficial\)$/ beta (unofficial)/'
  substitute repository.yaml '^name: .* \(unofficial\)$' 's/ \(unofficial\)$/ beta (unofficial)/'
fi

# Each file has to hold the version now: a pattern above may have matched the
# line but not the value.
for file in proton_drive_bridge/config.yaml proton_drive_bridge/app/package.json \
  proton_drive_bridge/app/src/config.ts custom_components/proton_drive/manifest.json; do
  if ! grep -qF -- "$version" "$file"; then
    echo "$file: the version was not written" >&2
    exit 1
  fi
done
echo "Set the version to $version"
