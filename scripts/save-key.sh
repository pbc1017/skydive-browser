#!/usr/bin/env bash
set +x
set -euo pipefail
umask 077
name=OPENAI_API_KEY
clipboard=false
for arg in "$@"; do
  case "$arg" in
    --clipboard) clipboard=true ;;
    OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|OPENAI_COMPATIBLE_API_KEY) name=$arg ;;
    *) echo 'Usage: save-key.sh [--clipboard] [OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|OPENAI_COMPATIBLE_API_KEY]' >&2; exit 2 ;;
  esac
done

if $clipboard; then
  if command -v pbpaste >/dev/null && command -v pbcopy >/dev/null && key=$(pbpaste); then
    clear_clipboard=(pbcopy)
  elif command -v wl-paste >/dev/null && command -v wl-copy >/dev/null && key=$(wl-paste --no-newline); then
    clear_clipboard=(wl-copy --clear)
  elif command -v xclip >/dev/null && key=$(xclip -selection clipboard -o); then
    clear_clipboard=(xclip -selection clipboard -i)
  elif command -v xsel >/dev/null && key=$(xsel --clipboard --output); then
    clear_clipboard=(xsel --clipboard --clear)
  else
    echo 'Cannot read clipboard. Use pbpaste, wl-paste, xclip or xsel, or supply the key on stdin.' >&2
    exit 1
  fi
else
  IFS= read -rs -p "$name: " key || [[ -n $key ]]
fi
[[ $key =~ ^[A-Za-z0-9._~+/=-]+$ ]] || { echo 'Invalid API key' >&2; exit 1; }
file=${SKYDIVE_BROWSER_ENV_FILE:-"$HOME/.config/skydive-browser/env"}
[[ $file == /* ]] || file="$PWD/$file"
dir=$(dirname "$file")
[[ ! -L $dir && ! -L $file && ( ! -e $file || -f $file ) ]] || exit 1
mkdir -p "$dir"
# A custom file may live in a shared or project directory.
if [[ -z ${SKYDIVE_BROWSER_ENV_FILE:-} ]]; then chmod 700 "$dir"; fi
tmp=$(mktemp "$dir/.env.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
if [[ -f $file ]]; then
  awk -v name="$name" '$0 !~ "^[[:space:]]*(export[[:space:]]+)?" name "[[:space:]]*="' "$file" > "$tmp"
fi
printf '%s=%s\n' "$name" "$key" >> "$tmp"
chmod 600 "$tmp"
mv -f "$tmp" "$file"
if $clipboard; then "${clear_clipboard[@]}" < /dev/null; fi
printf 'Saved %s to %s\n' "$name" "$file"
