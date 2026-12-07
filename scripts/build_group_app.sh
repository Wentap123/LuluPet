#!/usr/bin/env bash
# Package the independent macOS multiplayer prototype; never replaces the original LuluPet bundle.
set -euo pipefail

GROUP_CONFIGURATION="release"
GROUP_BIN_OVERRIDE="${LULUPET_BIN:-}"
if [[ -n "$GROUP_BIN_OVERRIDE" && "$GROUP_BIN_OVERRIDE" != /* ]]; then
  GROUP_BIN_OVERRIDE="$PWD/$GROUP_BIN_OVERRIDE"
fi
for arg in "$@"; do
  case "$arg" in
    --debug) GROUP_CONFIGURATION="debug" ;;
    -h|--help)
      cat <<'HELP'
Usage: scripts/build_group_app.sh [--debug]

Builds dist/LuluPet Friends.app and dist/LuluPet Friends.zip.
Default: swift build -c release --product LuluPet.
--debug: use the debug configuration for local testing.
LULUPET_BIN=/path/to/LuluPet: package an existing executable without building.
Requires macOS Command Line Tools and the repository's existing Resources/.
The bundle is ad-hoc signed for local testing; it is not notarized or auto-updated.
HELP
      exit 0 ;;
    *) echo "Unknown argument: $arg (try --help)" >&2; exit 2 ;;
  esac
done

cd "$(dirname "$0")/.."
GROUP_REPO="$PWD"
for tool in codesign ditto plutil; do
  command -v "$tool" >/dev/null || { echo "Required macOS tool is missing: $tool" >&2; exit 1; }
done
[[ -d Resources/Sprites ]] || { echo "Resources/Sprites is missing; restore the repository's pet resources first." >&2; exit 1; }
GROUP_VERSION="$(tr -d '[:space:]' < VERSION)"
[[ "$GROUP_VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "VERSION must look like 1.2.3." >&2; exit 1; }
GROUP_BUILD="$(git rev-list --count HEAD 2>/dev/null || echo 1)"

if [[ -n "$GROUP_BIN_OVERRIDE" ]]; then
  GROUP_BIN="$GROUP_BIN_OVERRIDE"
else
  command -v swift >/dev/null || { echo "Swift Command Line Tools are required." >&2; exit 1; }
  swift build -c "$GROUP_CONFIGURATION" --product LuluPet
  GROUP_BIN="$(swift build -c "$GROUP_CONFIGURATION" --show-bin-path)/LuluPet"
fi
[[ -x "$GROUP_BIN" ]] || { echo "Executable not found: $GROUP_BIN" >&2; exit 1; }

mkdir -p build dist
GROUP_STAGE="$(mktemp -d "$GROUP_REPO/build/friends-package.XXXXXX")"
trap 'rm -rf "$GROUP_STAGE"' EXIT
GROUP_APP="$GROUP_STAGE/LuluPet Friends.app"
mkdir -p "$GROUP_APP/Contents/MacOS" "$GROUP_APP/Contents/Resources"
cp "$GROUP_BIN" "$GROUP_APP/Contents/MacOS/LuluPet"
cp -R Resources/. "$GROUP_APP/Contents/Resources/"
cp LICENSE NOTICE.md "$GROUP_APP/Contents/Resources/"

GROUP_ICON_KEY=""
if [[ -f assets/AppIcon.icns ]]; then
  cp assets/AppIcon.icns "$GROUP_APP/Contents/Resources/AppIcon.icns"
  GROUP_ICON_KEY="    <key>CFBundleIconFile</key><string>AppIcon</string>"
elif [[ -f Resources/AppIcon.icns ]]; then
  GROUP_ICON_KEY="    <key>CFBundleIconFile</key><string>AppIcon</string>"
fi
cat > "$GROUP_APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleName</key><string>LuluPet Friends</string>
    <key>CFBundleDisplayName</key><string>噜噜小伙伴</string>
    <key>CFBundleIdentifier</key><string>com.lulupet.friends.prototype</string>
    <key>CFBundleExecutable</key><string>LuluPet</string>
    <key>CFBundlePackageType</key><string>APPL</string>
    <key>CFBundleShortVersionString</key><string>${GROUP_VERSION}</string>
    <key>CFBundleVersion</key><string>${GROUP_BUILD}</string>
    <key>CFBundleInfoDictionaryVersion</key><string>6.0</string>
    <key>LSMinimumSystemVersion</key><string>14.0</string>
    <key>LSUIElement</key><true/>
    <key>NSHighResolutionCapable</key><true/>
${GROUP_ICON_KEY}
</dict>
</plist>
PLIST
plutil -lint "$GROUP_APP/Contents/Info.plist"
codesign --force --deep --sign - "$GROUP_APP"
codesign --verify --deep --strict "$GROUP_APP"
ditto -c -k --norsrc --noextattr --noacl --keepParent "$GROUP_APP" "$GROUP_STAGE/LuluPet Friends.zip"

# Only the prototype's own outputs are replaced, after assembly and signature verification succeed.
rm -rf "$GROUP_REPO/dist/LuluPet Friends.app"
mv "$GROUP_APP" "$GROUP_REPO/dist/LuluPet Friends.app"
mv -f "$GROUP_STAGE/LuluPet Friends.zip" "$GROUP_REPO/dist/LuluPet Friends.zip"
echo "Created the ad-hoc signed multiplayer prototype:"
du -sh "$GROUP_REPO/dist/LuluPet Friends.app" "$GROUP_REPO/dist/LuluPet Friends.zip"
