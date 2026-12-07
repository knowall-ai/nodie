#!/usr/bin/env bash
# Optional: an echo-cancelled microphone for standalone Nodie on a Linux desktop running PipeWire.
#
# Writes one user-level PipeWire drop-in that loads libpipewire-module-echo-cancel (WebRTC):
# the reference is the monitor of the default output, the capture is the default microphone, and
# the result is a source named "echo-cancel-source", described as "Echo-cancelled microphone".
# Nodie's Settings > Microphone marks it (recommended) and turns its own browser processing off on it.
#
# No sudo and no system files: only ~/.config/pipewire/pipewire.conf.d/60-nodie-echo-cancel.conf.
# Not for the TV (Sofa sets its own up) and not for Windows or macOS.
#
#   scripts/setup-echo-cancel.sh                 write the drop-in (asks before restarting PipeWire)
#   scripts/setup-echo-cancel.sh --remove        remove it again
#   --no-noise-suppression, --no-gain-control    turn those parts of the WebRTC processing off
#   --no-restart                                 never restart; print the command instead
set -euo pipefail

NODE_NAME="echo-cancel-source"
DESCRIPTION="Echo-cancelled microphone"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
DROPIN_DIR="$CONFIG_HOME/pipewire/pipewire.conf.d"
DROPIN="$DROPIN_DIR/60-nodie-echo-cancel.conf"
RESTART_COMMAND="systemctl --user restart pipewire pipewire-pulse wireplumber"

remove=false restart=ask noise=true gain=true
usage() { sed -n '2,16p' "$0" | sed 's/^# \{0,1\}//'; }
for arg in "$@"; do
    case "$arg" in
        --remove) remove=true ;;
        --no-restart) restart=never ;;
        --no-noise-suppression) noise=false ;;
        --no-gain-control) gain=false ;;
        -h|--help) usage; exit 0 ;;
        *) echo "Unknown option: $arg" >&2; usage >&2; exit 2 ;;
    esac
done

offer_restart() {
    if [[ "$restart" == never ]] || [[ ! -t 0 ]]; then
        echo "To apply it, restart PipeWire for your user: $RESTART_COMMAND"
        return
    fi
    local answer
    read -r -p "Restart PipeWire for your user now? Sound stops for a moment. [y/N] " answer
    if [[ "$answer" =~ ^[Yy] ]]; then
        $RESTART_COMMAND && echo "PipeWire restarted."
    else
        echo "Not restarted. To apply it later: $RESTART_COMMAND"
    fi
}

if $remove; then
    if [[ -f "$DROPIN" ]]; then
        rm -- "$DROPIN"
        echo "Removed $DROPIN."
        offer_restart
    else
        echo "Nothing to remove: $DROPIN does not exist."
    fi
    exit 0
fi

# PipeWire only (NODIE_ECHO_CANCEL_ASSUME_PIPEWIRE=1 skips the check, for tests).
if [[ "${NODIE_ECHO_CANCEL_ASSUME_PIPEWIRE:-}" != 1 ]]; then
    if ! { pactl info 2>/dev/null | grep -qi '^Server Name:.*PipeWire'; } && ! pw-cli info 0 >/dev/null 2>&1; then
        echo "This computer does not appear to be running PipeWire, so nothing was changed."
        echo "The echo-cancelled microphone needs PipeWire (most current Linux desktops use it)."
        exit 0
    fi
fi

# Another drop-in already creates the source (for example Sofa's 60-echo-cancel.conf): leave it alone.
existing=""
# (NODIE_ECHO_CANCEL_SYSTEM_DIRS replaces the system folders searched, for tests.)
read -r -a system_dirs <<< "${NODIE_ECHO_CANCEL_SYSTEM_DIRS-/etc/pipewire/pipewire.conf.d /usr/share/pipewire/pipewire.conf.d}"
for dir in "$DROPIN_DIR" "${system_dirs[@]}"; do
    [[ -d "$dir" ]] || continue
    for file in "$dir"/*.conf; do
        [[ -f "$file" && "$file" != "$DROPIN" ]] || continue
        if grep -q "$NODE_NAME" "$file"; then existing="$file"; break 2; fi
    done
done
if [[ -n "$existing" ]]; then
    echo "An echo-cancelled microphone is already set up by $existing, so nothing was changed."
    exit 0
fi

mkdir -p "$DROPIN_DIR"
tmp="$(mktemp "$DROPIN_DIR/.60-nodie-echo-cancel.XXXXXX")"
cat > "$tmp" <<EOF
# Written by Nodie's scripts/setup-echo-cancel.sh. Remove with: scripts/setup-echo-cancel.sh --remove
# WebRTC echo cancellation: the reference is the monitor of the default output, the capture is the
# default microphone. Nodie lists the result as "$DESCRIPTION (recommended)".
context.modules = [
    {   name = libpipewire-module-echo-cancel
        args = {
            library.name = aec/libspa-aec-webrtc
            monitor.mode = true
            aec.args = {
                webrtc.noise_suppression = $noise
                webrtc.gain_control = $gain
                webrtc.extended_filter = true
            }
            audio.channels = 1
            audio.position = [ MONO ]
            capture.props = { node.name = "echo-cancel-capture" node.passive = true }
            source.props = { node.name = "$NODE_NAME" node.description = "$DESCRIPTION" }
        }
    }
]
EOF
if [[ -f "$DROPIN" ]] && cmp -s "$tmp" "$DROPIN"; then
    rm -- "$tmp"
    echo "Already set up: $DROPIN is unchanged."
    exit 0
fi
mv -- "$tmp" "$DROPIN"
echo "Wrote $DROPIN."
offer_restart
echo "Then choose \"$DESCRIPTION (recommended)\" in Nodie's Settings > Microphone, or make it the default input."
