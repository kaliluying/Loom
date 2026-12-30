#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_NAME="Loom Computer Use.app"
APP_DIR="${SCRIPT_DIR}/${APP_NAME}"
CONTENTS_DIR="${APP_DIR}/Contents"
MACOS_DIR="${CONTENTS_DIR}/MacOS"
BINARY_PATH="${MACOS_DIR}/LoomComputerUse"
INFO_PLIST="${SCRIPT_DIR}/Info.plist"
SRC_DIR="${SCRIPT_DIR}/src"
BUNDLE_ID="com.loom.computer-use"
MIN_MACOS="14.0"

UNIVERSAL=0
for arg in "$@"; do
  case "$arg" in
    --universal)
      UNIVERSAL=1
      ;;
    --help|-h)
      echo "Usage: $0 [--universal]"
      exit 0
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 1
      ;;
  esac
done

OS_NAME="$(uname -s)"
if [[ "$OS_NAME" != "Darwin" ]]; then
  echo "[build:computer-use] Skipping macOS Swift helper build on ${OS_NAME}."
  exit 0
fi

if ! command -v swiftc >/dev/null 2>&1; then
  echo "[build:computer-use] Error: swiftc not found. Install Xcode Command Line Tools." >&2
  exit 1
fi

shopt -s nullglob
SOURCES=("${SRC_DIR}"/*.swift)
shopt -u nullglob

if [[ ${#SOURCES[@]} -eq 0 ]]; then
  echo "[build:computer-use] Error: No Swift sources found in ${SRC_DIR}" >&2
  exit 1
fi

SDK_PATH=""
if command -v xcrun >/dev/null 2>&1; then
  SDK_PATH="$(xcrun --show-sdk-path 2>/dev/null || true)"
fi

FRAMEWORKS=(
  -framework Foundation
  -framework AppKit
  -framework ApplicationServices
  -framework CoreGraphics
  -framework ScreenCaptureKit
  -framework Vision
  -framework ImageIO
  -framework UniformTypeIdentifiers
)

COMMON_FLAGS=(
  -swift-version 5
  -O
  "${FRAMEWORKS[@]}"
)

if [[ -n "$SDK_PATH" ]]; then
  COMMON_FLAGS+=(-sdk "$SDK_PATH")
fi

mkdir -p "$MACOS_DIR"
cp "$INFO_PLIST" "${CONTENTS_DIR}/Info.plist"

TMP_BUILD_DIR="$(mktemp -d "${TMPDIR:-/tmp}/loom-cu-build.XXXXXX")"
trap 'rm -rf "$TMP_BUILD_DIR"' EXIT

if [[ "$UNIVERSAL" -eq 1 ]]; then
  echo "[build:computer-use] Building universal binary (arm64 + x86_64)..."
  ARM_BIN="${TMP_BUILD_DIR}/LoomComputerUse-arm64"
  X86_BIN="${TMP_BUILD_DIR}/LoomComputerUse-x86_64"
  swiftc "${COMMON_FLAGS[@]}" -target "arm64-apple-macosx${MIN_MACOS}" -o "$ARM_BIN" "${SOURCES[@]}"
  swiftc "${COMMON_FLAGS[@]}" -target "x86_64-apple-macosx${MIN_MACOS}" -o "$X86_BIN" "${SOURCES[@]}"
  lipo -create -output "$BINARY_PATH" "$ARM_BIN" "$X86_BIN"
else
  HOST_ARCH="$(uname -m)"
  echo "[build:computer-use] Building ${HOST_ARCH} binary..."
  swiftc "${COMMON_FLAGS[@]}" -target "${HOST_ARCH}-apple-macosx${MIN_MACOS}" -o "$BINARY_PATH" "${SOURCES[@]}"
fi

chmod +x "$BINARY_PATH"

echo "[build:computer-use] Ad-hoc signing ${APP_DIR} with identifier ${BUNDLE_ID}..."
codesign --force --sign - --identifier "$BUNDLE_ID" "$APP_DIR"

echo "[build:computer-use] Built successfully: ${BINARY_PATH}"
