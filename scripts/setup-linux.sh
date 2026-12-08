#!/usr/bin/env bash
set -euo pipefail

# Configures Steam on Linux (SteamOS/Arch/Bazzite/Flatpak Steam) so Steam CEF
# auto-accepts media permissions and enables screen capture for WebRTC.
# Idempotent: safe to run multiple times.

FLAGS=(
  "--use-fake-ui-for-media-stream"
  "--enable-usermedia-screen-capturing"
  "--auto-select-desktop-capture-source=Entire screen"
  "--enable-features=WebRTCPipeWireCapturer"
)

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

  local changed=0
  for flag in "${FLAGS[@]}"; do
    if grep -Fq -- "$flag" "$target"; then
      echo "[ok] Flag already present in $(basename "$target"): $flag"
    else
      changed=1
    fi
  done

  if [ "$changed" -eq 0 ]; then
    return 0
  fi

  python3 - "$target" "${FLAGS[@]}" <<'PY'
import sys, pathlib, shlex
path = pathlib.Path(sys.argv[1])
flags = sys.argv[2:]
text = path.read_text()
missing = [f for f in flags if f not in text]
if not missing:
    raise SystemExit(0)
lines = text.splitlines()
out = []
inserted = False
for line in lines:
    if not inserted and line.startswith("exec "):
        out.append('# Steam WebRTC Video: auto-media permission / screen capture')
        out.append('EXTRA_ARGS=()')
        for f in missing:
            q = shlex.quote(f)
            if f.startswith("--enable-features="):
                out.append(f'case " $* " in *--enable-features=*WebRTCPipeWireCapturer*) ;; *) EXTRA_ARGS+=({q}) ;; esac')
            elif f == "--auto-select-desktop-capture-source=Entire screen":
                out.append(f'case " $* " in *"--auto-select-desktop-capture-source=Entire screen"*) ;; *) EXTRA_ARGS+=({q}) ;; esac')
            else:
                out.append(f'case " $* " in *" {f} "*) ;; *) EXTRA_ARGS+=({q}) ;; esac')
        out.append('if [ ${#EXTRA_ARGS[@]} -gt 0 ]; then set -- "${EXTRA_ARGS[@]}" "$@"; fi')
        inserted = True
    out.append(line)
if not inserted:
    out.append('EXTRA_ARGS=()')
    for f in missing:
        q = shlex.quote(f)
        if f.startswith("--enable-features="):
            out.append(f'case " $* " in *--enable-features=*WebRTCPipeWireCapturer*) ;; *) EXTRA_ARGS+=({q}) ;; esac')
        elif f == "--auto-select-desktop-capture-source=Entire screen":
            out.append(f'case " $* " in *"--auto-select-desktop-capture-source=Entire screen"*) ;; *) EXTRA_ARGS+=({q}) ;; esac')
        else:
            out.append(f'case " $* " in *" {f} "*) ;; *) EXTRA_ARGS+=({q}) ;; esac')
    out.append('if [ ${#EXTRA_ARGS[@]} -gt 0 ]; then set -- "${EXTRA_ARGS[@]}" "$@"; fi')
path.write_text("\n".join(out) + "\n")
print(f"[ok] Patched {path} with: {' '.join(missing)}")
PY
}

install_wrapper() {
  local wrapper="${HOME}/.local/bin/steam"
  mkdir -p "${HOME}/.local/bin"
  cat > "$wrapper" <<'WRAP'
#!/usr/bin/env bash
# Steam WebRTC Video launcher wrapper (user-local).
# Ensures Steam CEF webhelper has media/screen-capture flags, then launches Steam.
set -euo pipefail

FLAGS=(
  "--use-fake-ui-for-media-stream"
  "--enable-usermedia-screen-capturing"
  "--auto-select-desktop-capture-source=Entire screen"
  "--enable-features=WebRTCPipeWireCapturer"
)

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
  for flag in "${FLAGS[@]}"; do
    if ! grep -Fq -- "$flag" "$target"; then
      cp -n "$target" "$target.steamwebrtc.bak" 2>/dev/null || true
      python3 - "$target" "$flag" <<'PY'
import sys, pathlib, shlex
path = pathlib.Path(sys.argv[1]); flag = sys.argv[2]
text = path.read_text()
if flag in text:
    raise SystemExit(0)
q = shlex.quote(flag)
if flag.startswith('--enable-features='):
    case = f'case " $* " in *--enable-features=*WebRTCPipeWireCapturer*) ;; *) EXTRA_ARGS+=({q}) ;; esac'
elif flag == '--auto-select-desktop-capture-source=Entire screen':
    case = f'case " $* " in *"--auto-select-desktop-capture-source=Entire screen"*) ;; *) EXTRA_ARGS+=({q}) ;; esac'
else:
    case = f'case " $* " in *" {flag} "*) ;; *) EXTRA_ARGS+=({q}) ;; esac'
marker = 'exec ./steamwebhelper'
if marker in text:
    text = text.replace(marker, f'EXTRA_ARGS=()\n{case}\nif [ ${{#EXTRA_ARGS[@]}} -gt 0 ]; then set -- "${{EXTRA_ARGS[@]}}" "$@"; fi\n' + marker, 1)
else:
    text += f'\n{case}\nif [ ${{#EXTRA_ARGS[@]}} -gt 0 ]; then set -- "${{EXTRA_ARGS[@]}}" "$@"; fi\n'
path.write_text(text)
PY
      echo "[SteamWebRTC] Patched missing flag in $target: $flag" >&2
    fi
  done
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
