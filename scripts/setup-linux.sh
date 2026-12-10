#!/usr/bin/env bash
set -euo pipefail

# Configures Steam on Linux (SteamOS/Arch/Bazzite/Flatpak Steam) so Steam CEF
# auto-accepts media permissions and enables screen capture for WebRTC.
# Idempotent: safe to run multiple times.
#
# Why a normalization snippet instead of simple flag prepending:
# Steam itself appends --enable-features=PlatformHEVCDecoderSupport to the very
# end of steamwebhelper.sh's "$@", and Chromium only honors the LAST
# --enable-features= flag. Prepending our own flag therefore gets overridden.
# The snippet below merges WebRTCPipeWireCapturer into every existing
# --enable-features= argument and drops
# --auto-select-desktop-capture-source=* on Wayland (where it breaks
# xdg-desktop-portal screen casting).

MARKER='# --- Steam WebRTC Video: flag normalization ---'

# The snippet is defined once and embedded verbatim into both the patched
# steamwebhelper.sh files and the generated ~/.local/bin/steam wrapper (which
# self-heals after Steam updates overwrite the patch).
SNIPPET=$(cat <<'SNIP'
# --- Steam WebRTC Video: flag normalization ---
__swv_wayland=0
if [ "${XDG_SESSION_TYPE:-}" = "wayland" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then
  __swv_wayland=1
fi
__swv_args=()
__swv_have_features=0
__swv_have_capture=0
__swv_have_fakeui=0
__swv_have_usermedia=0
for __swv_a in "$@"; do
  case "$__swv_a" in
    --enable-features=*)
      __swv_feats="${__swv_a#--enable-features=}"
      case ",${__swv_feats}," in
        *,WebRTCPipeWireCapturer,*) ;;
        *) __swv_feats="${__swv_feats:+${__swv_feats},}WebRTCPipeWireCapturer" ;;
      esac
      __swv_args+=("--enable-features=${__swv_feats}")
      __swv_have_features=1
      ;;
    --auto-select-desktop-capture-source=*)
      if [ "$__swv_wayland" -eq 1 ]; then
        continue
      fi
      __swv_have_capture=1
      __swv_args+=("$__swv_a")
      ;;
    --use-fake-ui-for-media-stream)
      __swv_have_fakeui=1
      __swv_args+=("$__swv_a")
      ;;
    --enable-usermedia-screen-capturing)
      __swv_have_usermedia=1
      __swv_args+=("$__swv_a")
      ;;
    *)
      __swv_args+=("$__swv_a")
      ;;
  esac
done
if [ "$__swv_have_features" -eq 0 ]; then
  __swv_args+=("--enable-features=WebRTCPipeWireCapturer")
fi
if [ "$__swv_wayland" -eq 0 ] && [ "$__swv_have_capture" -eq 0 ]; then
  __swv_args+=("--auto-select-desktop-capture-source=Entire screen")
fi
if [ "$__swv_have_fakeui" -eq 0 ]; then
  __swv_args+=("--use-fake-ui-for-media-stream")
fi
if [ "$__swv_have_usermedia" -eq 0 ]; then
  __swv_args+=("--enable-usermedia-screen-capturing")
fi
set -- "${__swv_args[@]}"
# --- End Steam WebRTC Video: flag normalization ---
SNIP
)

# Removes legacy EXTRA_ARGS blocks written by older plugin versions. Those
# blocks prepend flags (and can be duplicated on every run); the unified
# snippet below replaces them and merges/keeps flags in place instead.
cleanup_legacy_patch() {
  local target="$1"
  python3 - "$target" <<'PY'
import pathlib, sys

path = pathlib.Path(sys.argv[1])
try:
    lines = path.read_text().splitlines()
except FileNotFoundError:
    raise SystemExit(0)
out = []
i = 0
removed = 0
while i < len(lines):
    if lines[i].strip() == "EXTRA_ARGS=()":
        j = i + 1
        end = None
        has_case = False
        has_add = False
        while j < len(lines) and j <= i + 40:
            current = lines[j].strip()
            if current.startswith('case " $* " in'):
                has_case = True
            if "EXTRA_ARGS+=(" in current:
                has_add = True
            if current.startswith("if [ ${#EXTRA_ARGS[@]} -gt 0 ]"):
                end = j
                break
            j += 1
        if end is not None and has_case and has_add:
            i = end + 1
            removed += 1
            continue
    out.append(lines[i])
    i += 1
if removed:
    path.write_text("\n".join(out) + "\n")
    print(f"[ok] Removed {removed} legacy flag block(s) from {path}")
PY
}

find_steam_roots() {
  local candidates=(
    "${HOME}/.local/share/Steam"
    "${HOME}/.steam/steam"
    "${HOME}/.steam/debian-installation"
    "${HOME}/.var/app/com.valvesoftware.Steam/.local/share/Steam"
    "${HOME}/.var/app/com.valvesoftware.Steam/data/Steam"
  )
  local seen=""
  for p in "${candidates[@]}"; do
    if [ -d "$p" ]; then
      case " $seen " in
        *" $p "*) ;;
        *) printf '%s\n' "$p"; seen="$seen $p" ;;
      esac
    fi
  done
}

# Inserts the normalization snippet into a steamwebhelper.sh, right before the
# first line starting with "exec " (so it runs on every launch, after Steam has
# assembled its own arguments). Idempotent via the marker comment.
insert_snippet_into_file() {
  local target="$1"
  if grep -Fq -- "$MARKER" "$target"; then
    return 0
  fi
  SWV_SNIPPET="$SNIPPET" python3 - "$target" <<'PY'
import os, pathlib, sys

path = pathlib.Path(sys.argv[1])
snippet = os.environ["SWV_SNIPPET"]
text = path.read_text()
lines = text.splitlines()
out = []
inserted = False
for line in lines:
    if not inserted and line.startswith("exec "):
        out.append(snippet)
        inserted = True
    out.append(line)
if not inserted:
    out.append(snippet)
path.write_text("\n".join(out) + "\n")
print(f"[ok] Inserted flag normalization snippet into {path}")
PY
}

patch_webhelper() {
  local root="$1"
  local target="$root/steamrt64/steamwebhelper.sh"
  if [ ! -f "$target" ]; then
    echo "[skip] No steamwebhelper.sh at $target"
    return 0
  fi

  local backup="${target}.steamwebrtc.bak"
  if [ ! -f "$backup" ]; then
    cp "$target" "$backup"
    echo "[ok] Backup: $backup"
  fi

  cleanup_legacy_patch "$target"

  if grep -Fq -- "$MARKER" "$target"; then
    echo "[ok] Flag normalization snippet already present in $(basename "$target")"
    return 0
  fi

  insert_snippet_into_file "$target"
}

install_wrapper() {
  local wrapper="${HOME}/.local/bin/steam"
  mkdir -p "${HOME}/.local/bin"
  # Split-quoted heredoc trick: the wrapper embeds the snippet verbatim so it
  # can self-heal patched steamwebhelper.sh files after Steam updates.
  {
    cat <<'WRAP'
#!/usr/bin/env bash
# Steam WebRTC Video launcher wrapper (user-local).
# Ensures Steam CEF webhelper has media/screen-capture flags, then launches Steam.
# Self-heals: re-inserts the flag normalization snippet if Steam updates
# overwrite the patched steamwebhelper.sh.
set -euo pipefail

SNIPPET=$(cat <<'SNIP'
WRAP
    printf '%s\n' "$SNIPPET"
    printf 'SNIP\n'
    cat <<'WRAP'
)

MARKER='# --- Steam WebRTC Video: flag normalization ---'

roots=(
  "$HOME/.local/share/Steam"
  "$HOME/.steam/steam"
  "$HOME/.steam/debian-installation"
  "$HOME/.var/app/com.valvesoftware.Steam/.local/share/Steam"
  "$HOME/.var/app/com.valvesoftware.Steam/data/Steam"
)

for root in "${roots[@]}"; do
  target="$root/steamrt64/steamwebhelper.sh"
  [ -f "$target" ] || continue
  # Remove legacy EXTRA_ARGS blocks from older plugin versions, even when the
  # unified snippet is already present.
  python3 - "$target" <<'PY'
import pathlib, sys

path = pathlib.Path(sys.argv[1])
try:
    lines = path.read_text().splitlines()
except FileNotFoundError:
    raise SystemExit(0)
out = []
i = 0
removed = 0
while i < len(lines):
    if lines[i].strip() == "EXTRA_ARGS=()":
        j = i + 1
        end = None
        has_case = False
        has_add = False
        while j < len(lines) and j <= i + 40:
            current = lines[j].strip()
            if current.startswith('case " $* " in'):
                has_case = True
            if "EXTRA_ARGS+=(" in current:
                has_add = True
            if current.startswith("if [ ${#EXTRA_ARGS[@]} -gt 0 ]"):
                end = j
                break
            j += 1
        if end is not None and has_case and has_add:
            i = end + 1
            removed += 1
            continue
    out.append(lines[i])
    i += 1
if removed:
    path.write_text("\n".join(out) + "\n")
    print(f"[SteamWebRTC] Removed {removed} legacy flag block(s) from {path}", file=sys.stderr)
PY
  if grep -Fq -- "$MARKER" "$target"; then
    continue
  fi
  cp -n "$target" "$target.steamwebrtc.bak" 2>/dev/null || true
  SWV_SNIPPET="$SNIPPET" python3 - "$target" <<'PY'
import os, pathlib, sys

path = pathlib.Path(sys.argv[1])
snippet = os.environ["SWV_SNIPPET"]
text = path.read_text()
lines = text.splitlines()
out = []
inserted = False
for line in lines:
    if not inserted and line.startswith("exec "):
        out.append(snippet)
        inserted = True
    out.append(line)
if not inserted:
    out.append(snippet)
path.write_text("\n".join(out) + "\n")
print(f"[SteamWebRTC] Re-inserted flag normalization into {path}", file=sys.stderr)
PY
done

if [ -x /usr/bin/steam ]; then
  exec /usr/bin/steam -noverifyfiles "$@"
elif command -v steam >/dev/null 2>&1; then
  real="$(command -v -a steam | grep -v "^$HOME/.local/bin/steam$" | head -n1 || true)"
  if [ -n "$real" ]; then
    exec "$real" -noverifyfiles "$@"
  fi
fi

echo "[SteamWebRTC] Could not find system Steam binary." >&2
exit 1
WRAP
  } > "$wrapper"
  chmod +x "$wrapper"
  echo "[ok] Installed wrapper: $wrapper"
}

main() {
  echo "Steam WebRTC Video - Linux setup"
  local found=0
  while IFS= read -r root; do
    found=1
    echo "[info] Steam root: $root"
    patch_webhelper "$root"
  done < <(find_steam_roots)

  if [ "$found" -eq 0 ]; then
    echo "[warn] No Steam installation directory found. Wrapper will still be installed."
  fi

  install_wrapper

  case ":$PATH:" in
    *":$HOME/.local/bin:"*) echo "[ok] ~/.local/bin is in PATH" ;;
    *) echo "[warn] Add ~/.local/bin to PATH (e.g. export PATH=\"\$HOME/.local/bin:\$PATH\")" ;;
  esac

  echo "[done] Restart Steam completely for CEF flag changes to take effect."
}

main "$@"