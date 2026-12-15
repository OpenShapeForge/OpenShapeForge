#!/usr/bin/env bash
# SPDX-License-Identifier: BUSL-1.1
# The attested build is staged by digest. Promote that exact index (including
# its SBOM/provenance) only if its runtime layers match the local scan.
set -euo pipefail
: "${IMAGE:?}" "${DIGEST:?}" "${SCANNED_IMAGE:?}" "${TAGS:?}"
[[ "$DIGEST" =~ ^sha256:[0-9a-f]{64}$ ]] || { echo 'Invalid staged digest' >&2; exit 1; }
source_ref="$IMAGE@$DIGEST"
expected=$(docker image inspect --format '{{json .RootFS.Layers}}' "$SCANNED_IMAGE")
docker pull --platform linux/amd64 "$source_ref"
actual=$(docker image inspect --format '{{json .RootFS.Layers}}' "$source_ref")
if [[ "$expected" != '["sha256:'* || "$actual" != "$expected" ]]; then
  echo 'Staged runtime layers differ from the scanned image; refusing to tag' >&2
  exit 1
fi
tags=()
while IFS= read -r tag; do
  [[ -n "$tag" ]] || continue
  [[ "$tag" == "$IMAGE:"* ]] || { echo 'Unexpected tag repository' >&2; exit 1; }
  tags+=(--tag "$tag")
done <<< "$TAGS"
(( ${#tags[@]} > 0 )) || exit 1
docker buildx imagetools create "${tags[@]}" "$source_ref"
