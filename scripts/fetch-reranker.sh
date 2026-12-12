#!/usr/bin/env bash
# Download the hs-rerank-1 reranker (Hindsight AI, MIT licence) for brain.rerank:
# the int8 ONNX model, its tokenizer, config and model card (licence), pinned to
# one Hugging Face revision and checked against their sha256. About 195 MB.
#
# The directory counts as verified only while it holds the marker file
# `.verified`, written after every file matched; it is removed first, so an
# interrupted or failed run leaves the model unverified (omp-bots then searches
# without it). A file whose hash does not match is moved to `.rejected/`, never
# used. Safe to rerun: files already in place with the right hash are kept.
#
#   scripts/fetch-reranker.sh [DIR]   default: ${XDG_DATA_HOME:-~/.local/share}/omp-bots/models/hs-rerank-1
set -euo pipefail

DIR=${1:-${XDG_DATA_HOME:-$HOME/.local/share}/omp-bots/models/hs-rerank-1}
REPO=hindsight-ai/hs-rerank-1
REV=6bc7caf42bfcd5873ed76309cd0785cb1f550f51
FILES=(
	"onnx/model.onnx c866580692c6bf274b11ca622db4329f4cbfd6f08f96af964badc31d748ef243"
	"tokenizer.json 609d8f4c067cd3950f88594c5a802616cea245823836ef5848ee4fc40aab5b6f"
	"config.json e251098b9dd6498b2086bb1c21934a755cb41459001b80ffc19b9a6d9c030747"
	"README.md 6f3529fb8f72dc3b20e0fe57dd07351e212fcee1c0878eb7d75fc141d8be82b6"
)
command -v curl >/dev/null 2>&1 || { echo "fetch-reranker: needs curl" >&2; exit 1; }
command -v sha256sum >/dev/null 2>&1 || { echo "fetch-reranker: needs sha256sum" >&2; exit 1; }

mkdir -p "$DIR/onnx"
rm -f "$DIR/.verified"
tmp=""
trap '[ -n "$tmp" ] && rm -f "$tmp"' EXIT
trap 'exit 130' INT TERM
for entry in "${FILES[@]}"; do
	read -r file sum <<<"$entry"
	dst=$DIR/$file
	if [ -f "$dst" ]; then
		[ "$(sha256sum "$dst" | cut -d' ' -f1)" = "$sum" ] && continue
		mkdir -p "$DIR/.rejected"
		mv "$dst" "$DIR/.rejected/$(echo "$file" | tr / _).$(date +%Y%m%d-%H%M%S)"
		echo "    $file did not match its pinned hash; moved to $DIR/.rejected/"
	fi
	tmp=$(mktemp "$DIR/.fetch.XXXXXX")
	echo "    downloading $REPO $file"
	# Bounded: fail on a stalled transfer (under 10 kB/s for a minute) instead of hanging.
	if ! curl -fsSL --retry 3 --connect-timeout 20 --speed-limit 10240 --speed-time 60 -o "$tmp" "https://huggingface.co/$REPO/resolve/$REV/$file"; then
		echo "fetch-reranker: could not download $file; the model stays unverified" >&2; exit 1
	fi
	got=$(sha256sum "$tmp" | cut -d' ' -f1)
	if [ "$got" != "$sum" ]; then
		echo "fetch-reranker: $file has sha256 $got, expected $sum; not installed, the model stays unverified" >&2; exit 1
	fi
	chmod 644 "$tmp"
	mv "$tmp" "$dst"
	tmp=""
done
printf '%s@%s\n' "$REPO" "$REV" > "$DIR/.verified"
echo "    reranker model ready in $DIR"
