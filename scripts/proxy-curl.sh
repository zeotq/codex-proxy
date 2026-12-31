#!/usr/bin/env bash
# Keep the bearer token out of curl's command line and process listings.
proxy_curl() {
  local key="${CODEX_PROXY_API_KEY:-}"
  if [[ -z "$key" ]]; then
    key="$(cat "$HOME/.codex-proxy/api-key")" || return 1
  fi
  printf 'Authorization: Bearer %s\n' "$key" | curl -H @- "$@"
}
