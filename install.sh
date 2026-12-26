#!/bin/sh
set -eu

REPO="LioEinaudi/Sitrepd"
VERSION="${SITREPD_VERSION:-}"
INSTALL_DIR="${SITREPD_INSTALL_DIR:-${HOME}/.local/bin}"
BASE_URL="${SITREPD_BASE_URL:-}"
VERIFY_ATTESTATION=0

usage() {
  cat <<'EOF'
Install Sitrepd from verified GitHub Release binaries.

Usage examples
  sh install.sh --version v0.7.0
  sh install.sh --dir /usr/local/bin
  sh install.sh --version "$TAG" --verify-attestation

Options
  --version <tag>        Install a pinned release tag (defaults to latest)
  --dir <path>           Install binary into a custom directory
  --verify-attestation   Verify GitHub build provenance with gh before extraction (attested releases only)

Environment overrides:
  SITREPD_VERSION      Release tag to install (defaults to latest release)
  SITREPD_INSTALL_DIR  Destination directory (defaults to ~/.local/bin)
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --version)
      [ "$#" -ge 2 ] || { echo "Missing value for --version" >&2; exit 2; }
      VERSION="$2"
      shift 2
      ;;
    --verify-attestation)
      VERIFY_ATTESTATION=1
      shift
      ;;
    --dir)
      [ "$#" -ge 2 ] || { echo "Missing value for --dir" >&2; exit 2; }
      INSTALL_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

need_cmd() {
  command -v "$1" >/dev/null 2>&1 || {
    echo "Error: required command '$1' not found." >&2
    exit 1
  }
}

if [ "$VERIFY_ATTESTATION" = 1 ]; then
  need_cmd gh
fi
need_cmd curl
need_cmd tar
need_cmd awk

if command -v sha256sum >/dev/null 2>&1; then
  HASH_MODE="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  HASH_MODE="shasum"
else
  echo "Error: neither 'sha256sum' nor 'shasum' is available to verify downloads." >&2
  exit 1
fi

OS="$(uname -s)"
ARCH="$(uname -m)"

if [ "$OS" = "Linux" ]; then
  if ! LIBC="$(LC_ALL=C getconf GNU_LIBC_VERSION 2>/dev/null)" ||
     ! printf '%s\n' "$LIBC" | LC_ALL=C awk -F '[ .]' '
       /^glibc [0-9]+\.[0-9]+$/ { ok = ($2 > 2 || ($2 == 2 && $3 >= 39)) }
       END { exit !(NR == 1 && ok) }
     '; then
    printf 'Error: detected %s.\n' "${LIBC:-unknown libc (getconf GNU_LIBC_VERSION unavailable)}" >&2
    echo "Prebuilt Linux GNU binaries require glibc >= 2.39 (e.g. Ubuntu 24.04+, Debian 13+, Fedora 40+)." >&2
    echo "Build from a clean checkout with a compatible toolchain:" >&2
    echo "npm ci && npm run build:web && cargo build --release --locked --manifest-path rust/Cargo.toml" >&2
    exit 1
  fi
fi

case "${OS}:${ARCH}" in
  Linux:x86_64|Linux:amd64)
    TARGET="x86_64-unknown-linux-gnu"
    ;;
  Linux:aarch64|Linux:arm64)
    TARGET="aarch64-unknown-linux-gnu"
    ;;
  Darwin:arm64|Darwin:aarch64)
    TARGET="aarch64-apple-darwin"
    ;;
  Darwin:x86_64)
    TARGET="x86_64-apple-darwin"
    ;;
  *)
    echo "Error: unsupported platform ${OS}/${ARCH}." >&2
    echo "Build from source instead: https://github.com/${REPO}#build-from-source" >&2
    exit 1
    ;;
esac

if [ -z "$VERSION" ]; then
  if [ -n "$BASE_URL" ]; then
    echo "Error: SITREPD_VERSION must be set when using SITREPD_BASE_URL." >&2
    exit 1
  fi
  LATEST_URL="$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/${REPO}/releases/latest")"
  case "$LATEST_URL" in
    *"/releases/tag/"*)
      VERSION="${LATEST_URL##*/releases/tag/}"
      VERSION="${VERSION%%[?#/]*}"
      ;;
    *)
      echo "Error: could not resolve latest release tag from ${LATEST_URL}" >&2
      exit 1
      ;;
  esac
fi

case "$VERSION" in
  v*[!0-9A-Za-z._+-]*|""|*[!0-9A-Za-z._+-]*)
    echo "Error: invalid release tag '${VERSION}'." >&2
    exit 1
    ;;
  v*) ;;
  *)
    echo "Error: release tag '${VERSION}' must start with 'v'." >&2
    exit 1
    ;;
esac

if [ -z "$BASE_URL" ]; then
  BASE_URL="https://github.com/${REPO}/releases/download/${VERSION}"
fi

PREFIX="sitrepd-${VERSION}-${TARGET}"
ARCHIVE="${PREFIX}.tar.gz"

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/sitrepd-install.XXXXXX")"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT INT TERM

fetch_file() {
  url="$1"
  out="$2"
  case "$url" in
    http://127.0.0.1:*|http://localhost:*)
      curl -fsSL "$url" -o "$out"
      ;;
    *)
      curl -fsSL --proto '=https' --tlsv1.2 "$url" -o "$out"
      ;;
  esac
}

echo "Downloading ${ARCHIVE} (${VERSION})..."
fetch_file "${BASE_URL}/${ARCHIVE}" "${TMP_DIR}/${ARCHIVE}"
fetch_file "${BASE_URL}/SHA256SUMS.txt" "${TMP_DIR}/SHA256SUMS.txt"

EXPECTED_SHA="$(awk -v file="$ARCHIVE" '{
  gsub(/\r$/, "");
  name = $2;
  sub(/^\*/, "", name);
  if (name == file) {
    print tolower($1);
    exit;
  }
}' "${TMP_DIR}/SHA256SUMS.txt")"

if [ -z "$EXPECTED_SHA" ] || [ "${#EXPECTED_SHA}" -ne 64 ]; then
  echo "Error: SHA-256 entry for ${ARCHIVE} not found in SHA256SUMS.txt." >&2
  exit 1
fi

if [ "$HASH_MODE" = "sha256sum" ]; then
  ACTUAL_SHA="$(sha256sum "${TMP_DIR}/${ARCHIVE}" | awk '{print tolower($1)}')"
else
  ACTUAL_SHA="$(shasum -a 256 "${TMP_DIR}/${ARCHIVE}" | awk '{print tolower($1)}')"
fi

if [ "$ACTUAL_SHA" != "$EXPECTED_SHA" ]; then
  echo "Error: SHA-256 checksum mismatch for ${ARCHIVE}." >&2
  echo "  expected: ${EXPECTED_SHA}" >&2
  echo "  actual:   ${ACTUAL_SHA}" >&2
  exit 1
fi

if [ "$VERIFY_ATTESTATION" = 1 ]; then
  gh attestation verify "${TMP_DIR}/${ARCHIVE}" --repo "$REPO" || {
    echo "Error: attestation verification failed for ${ARCHIVE}." >&2
    exit 1
  }
fi

mkdir -p "${TMP_DIR}/extract"
tar -xzf "${TMP_DIR}/${ARCHIVE}" -C "${TMP_DIR}/extract" "${PREFIX}/sitrepd"
EXTRACTED="${TMP_DIR}/extract/${PREFIX}/sitrepd"

if [ ! -f "$EXTRACTED" ] || [ -L "$EXTRACTED" ]; then
  echo "Error: extracted binary missing or invalid." >&2
  exit 1
fi

chmod 0755 "$EXTRACTED"
if ! "$EXTRACTED" --help >/dev/null 2>"$TMP_DIR/help.stderr" || [ -s "$TMP_DIR/help.stderr" ]; then
  cat "$TMP_DIR/help.stderr" >&2
  echo "Error: extracted binary did not pass a clean --help check." >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
STAGE="${INSTALL_DIR}/.sitrepd.tmp.$$"
cp "$EXTRACTED" "$STAGE"
chmod 0755 "$STAGE"
mv -f "$STAGE" "${INSTALL_DIR}/sitrepd"

echo "Installed Sitrepd ${VERSION} to ${INSTALL_DIR}/sitrepd (SHA-256 verified)."
case ":${PATH}:" in
  *":${INSTALL_DIR}:"*)
    echo "Try the interactive demo: sitrepd serve --temp --demo --seed --lang en"
    ;;
  *)
    echo "Add ${INSTALL_DIR} to your PATH to run 'sitrepd' directly:"
    echo "  export PATH=\"${INSTALL_DIR}:\$PATH\""
    echo "Or run directly: ${INSTALL_DIR}/sitrepd serve --temp --demo --seed --lang en"
    ;;
esac
