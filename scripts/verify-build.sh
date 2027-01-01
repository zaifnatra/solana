#!/usr/bin/env bash
# Build the committed engine twice with the same public program ID.
set -euo pipefail

if (( $# < 1 || $# > 2 )); then
  echo "Usage: $0 OUTPUT_DIRECTORY [PUBLIC_PROGRAM_ID]" >&2
  exit 2
fi

root=$(git -C "$(dirname "$0")" rev-parse --show-toplevel)
commit=$(git -C "$root" rev-parse HEAD)
output=$(mkdir -p "$1" && cd "$1" && pwd)
if [[ -n $(ls -A "$output") ]]; then
  echo 'The output directory must be empty.' >&2
  exit 2
fi

# Agave 4.4.2, Linux amd64 image manifest.
image=solanafoundation/solana-verifiable-build@sha256:8b4f6d9f6289f1b75a53b99ef51c69af5af40266365876e6ccdbc371cfe71825
# Current clusters reject new SBPF v0 deployments; Solana CLI 4.4 builds v3 by default.
arch=v3
work=$(mktemp -d "${TMPDIR:-/tmp}/verify-build.XXXXXX")
cleanup() {
  # The container writes build outputs as root, so the host user may be unable to delete them.
  rm -rf "$work" 2>/dev/null ||
    docker run --rm -v "$work:/cleanup" "$image" find /cleanup -mindepth 1 -delete >/dev/null 2>&1 ||
    echo "Could not remove $work" >&2
  rm -rf "$work" 2>/dev/null || true
}
trap cleanup EXIT

# Extracts the committed engine, applies the program ID and prints it.
extract() {
  mkdir "$work/$1"
  git -C "$root" archive "$commit" engine | tar -xf - -C "$work/$1"
  python3 - "$work/$1/engine/programs/sol_proj/src/lib.rs" "$2" <<'PY'
import re
import sys
from pathlib import Path

source = Path(sys.argv[1])
original = source.read_text()
pattern = r'declare_id!\("([1-9A-HJ-NP-Za-km-z]+)"\);'
(declared,) = re.findall(pattern, original)
program_id = sys.argv[2] or declared
alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
if not re.fullmatch(r'[1-9A-HJ-NP-Za-km-z]{32,44}', program_id):
    sys.exit('Expected a base58 public program ID.')
value = 0
for char in program_id:
    value = value * 58 + alphabet.index(char)
leading_zeroes = len(program_id) - len(program_id.lstrip('1'))
if leading_zeroes + (value.bit_length() + 7) // 8 != 32:
    sys.exit('Expected a 32-byte public program ID.')
if program_id != declared:
    source.write_text(re.sub(pattern, f'declare_id!("{program_id}");', original))
print(program_id)
PY
}

for pass in first second; do
  program_id=$(extract "$pass" "${2:-}")
  workspace="$work/$pass/engine"
  (cd "$workspace" && solana-verify build --base-image "$image" --library-name sol_proj --arch "$arch")
  solana-verify get-executable-hash "$workspace/target/deploy/sol_proj.so" > "$work/$pass.hash"
done

if ! cmp -s "$work/first.hash" "$work/second.hash"; then
  echo 'The two clean builds produced different executable hashes.' >&2
  diff -u "$work/first.hash" "$work/second.hash" >&2 || true
  exit 1
fi

# A third tree, because the host user cannot write to the container's target directory.
program_id=$(extract idl "${2:-}")
(cd "$work/idl/engine" && anchor idl build --program-name sol_proj --out "$work/sol_proj.json" -- --locked)
python3 - "$work" "$output" "$commit" "$program_id" "$image" "$arch" "$(solana-verify --version)" "$(anchor --version)" <<'PY'
import hashlib
import json
import re
import shutil
import sys
from pathlib import Path

work, output = map(Path, sys.argv[1:3])
commit, program, image, arch, verify_version, anchor_version = sys.argv[3:]
idl = work / 'sol_proj.json'
binary = work / 'first/engine/target/deploy/sol_proj.so'
executable_hash = (work / 'first.hash').read_text().strip()
if not re.fullmatch(r'[a-f0-9]{64}', executable_hash):
    sys.exit('Solana Verify returned an invalid executable hash.')
if json.loads(idl.read_text())['address'] != program:
    sys.exit('The generated IDL program ID does not match the build.')
metadata = {
    'commit': commit,
    'workspace': 'engine',
    'program_id': program,
    'image': image,
    'architecture': arch,
    'solana_verify': verify_version,
    'anchor': anchor_version,
    'executable_hash': executable_hash,
    'binary_sha256': hashlib.sha256(binary.read_bytes()).hexdigest(),
    'idl_sha256': hashlib.sha256(idl.read_bytes()).hexdigest(),
}
shutil.copyfile(binary, output / 'sol_proj.so')
shutil.copyfile(idl, output / 'sol_proj.json')
(output / 'build.json').write_text(json.dumps(metadata, indent=2) + '\n')
print('Two clean builds matched:', executable_hash)
PY
