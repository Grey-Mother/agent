#!/usr/bin/env bash
# Prints the tag of the next release as "tag=vX.Y.Z", from the commits since the previous one.
# The release:tag workflow runs it; run it yourself to see what the next release would be.
#
#   a commit message that starts with "feat:" or "feat(scope):"  -> the next minor version
#   anything else ("fix:", "docs:", no prefix at all)            -> the next patch version
#
# The previous release is the highest tag of the form vX.Y.Z. Release candidates
# (vX.Y.Z-rc.N) do not count. Major versions are not raised here: "feat!:" is a minor version.
# It needs the full history and all tags (actions/checkout with fetch-depth: 0).
set -euo pipefail

FIRST_RELEASE=v0.1.0

previous="$(git tag --list 'v*' --sort=-v:refname | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | head -n 1 || true)"

if [ -z "$previous" ]; then
  echo "No release yet: the first one is $FIRST_RELEASE" >&2
  echo "tag=$FIRST_RELEASE"
  exit 0
fi

subjects="$(git log --format=%s "$previous..HEAD")"
if [ -z "$subjects" ]; then
  echo "Nothing to release: there is no commit since $previous" >&2
  exit 1
fi

IFS=. read -r major minor patch <<< "${previous#v}"
if grep -qE '^feat(\([^)]*\))?!?:' <<< "$subjects"; then
  kind=minor
  next="v$major.$((minor + 1)).0"
else
  kind=patch
  next="v$major.$minor.$((patch + 1))"
fi

echo "$(wc -l <<< "$subjects" | tr -d ' ') commit(s) since $previous: a $kind release, $next" >&2
echo "tag=$next"
