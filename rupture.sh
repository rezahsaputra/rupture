#!/usr/bin/env bash
# Rupture launcher for Linux and macOS. Mirrors rupture.ps1.
# Run from any target repository. All switches after the script are passed to Rupture.
# Usage: bash rupture.sh [args]   (or chmod +x rupture.sh once, then ./rupture.sh)
set -euo pipefail

die() {
	printf 'rupture: %s\n' "$*" >&2
	exit 1
}

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
rand="$(od -An -N6 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"
if [ -z "$rand" ]; then rand="$(date +%s)$$000000"; fi
project="rupture-${rand:0:12}"
compose=(compose --project-name "$project" --file "$script_dir/compose.yaml")

open_url() {
	case "$(uname -s)" in
	Darwin) open "$1" >/dev/null 2>&1 || printf 'Open the link above manually.\n' >&2 ;;
	*)
		if command -v xdg-open >/dev/null 2>&1; then
			xdg-open "$1" >/dev/null 2>&1 || printf 'Open the link above manually.\n' >&2
		else
			printf 'Open the link above manually.\n' >&2
		fi
		;;
	esac
}

# Claude sign-in and use stay in the user's unmodified Claude Code installation.
run_claude() {
	command -v claude >/dev/null 2>&1 || die 'Install Claude Code to use this command.'
	command claude "$@"
}

if [ "${1-}" = 'claude' ]; then
	shift
	run_claude "$@"
	exit $?
fi
if [ "${1-}" = 'login' ] && [ "${2-}" = 'claude' ]; then
	printf 'Signing in to Claude Code. After login, run rupture claude in your repository.\n'
	run_claude auth login --claudeai
	exit $?
fi
if [ "${1-}" = 'logout' ] && [ "${2-}" = 'claude' ]; then
	printf 'Claude sessions are shared with Claude Code. To sign out there, run claude auth logout.\n'
	exit 0
fi

run_account() {
	account_action="$1"
	account_new="${2-false}"
	account_run=(run --rm --init --cap-drop=ALL --security-opt=no-new-privileges
		--mount 'type=volume,src=rupture-chatgpt-v1,dst=/home/bun/.rupture-auth')
	if [ "$account_action" = 'login' ]; then
		printf 'Continue with ChatGPT. Approve ChatGPT plan usage in the browser. This does not change Codex login.\n'
		account_run+=(--publish 127.0.0.1:1455:1455 --env RUPTURE_LOOPBACK_BIND=docker)
	fi
	account_run+=(--entrypoint bun rupture:local /app/src/account.ts "$account_action")
	if [ "$account_new" = 'true' ]; then account_run+=(--new); fi
	if ! docker "${account_run[@]}" | while IFS= read -r line || [ -n "$line" ]; do
		if [ "$account_action" = 'login' ]; then
			case "$line" in
			'https://auth.openai.com/api/accounts/authorize?'*)
				printf 'If the browser did not open, follow this link:\n%s\n' "$line"
				open_url "$line"
				continue
				;;
			esac
		fi
		printf '%s\n' "$line"
	done; then
		die 'Account operation failed. Check Docker and port 1455.'
	fi
}

claude_status() {
	command -v claude >/dev/null 2>&1 || return 0
	status_json="$(claude auth status --json 2>/dev/null || true)"
	if printf '%s' "$status_json" | grep -q '"loggedIn"[[:space:]]*:[[:space:]]*true'; then
		auth_method="$(printf '%s' "$status_json" | sed -n 's/.*"authMethod"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
		printf 'Claude Code · %s (rupture claude)\n' "${auth_method:-unknown}"
	elif printf '%s' "$status_json" | grep -q '"loggedIn"[[:space:]]*:[[:space:]]*false'; then
		printf 'Claude Code · signed-out\n'
	else
		printf 'Claude Code · status unavailable\n'
	fi
}

build_image() {
	docker "${compose[@]}" build rupture || die 'Failed to build Rupture.'
}

package_version() {
	sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$script_dir/package.json" | head -n 1
}

# Updates the Rupture installation itself, so it always runs in the script's own directory.
if [ "${1-}" = 'update' ]; then
	[ $# -eq 1 ] || die 'Use rupture update with no extra arguments.'
	git -C "$script_dir" rev-parse --is-inside-work-tree >/dev/null 2>&1 \
		|| die "The install directory $script_dir is not a git clone. Update manually."
	if [ -n "$(git -C "$script_dir" status --porcelain)" ]; then
		die "The install directory $script_dir has local changes. Update manually."
	fi
	printf 'Current: Rupture %s (%s)\n' "$(package_version)" "$(git -C "$script_dir" rev-parse --short HEAD)"
	git -C "$script_dir" pull --ff-only || die 'git pull --ff-only failed. Resolve manually in the install directory.'
	printf 'Updated: Rupture %s (%s)\n' "$(package_version)" "$(git -C "$script_dir" rev-parse --short HEAD)"
	docker info --format '{{.ServerVersion}}' >/dev/null 2>&1 || die 'Start Docker with Linux containers first.'
	build_image
	exit 0
fi

if [ $# -eq 1 ] && { [ "$1" = '--help' ] || [ "$1" = '-h' ]; }; then
	cat <<'EOF'
rupture [--resume] [--model provider/id] [--print] [prompt]
rupture doctor
rupture update                     Pull the latest Rupture and rebuild the image
rupture login [chatgpt] [--new]    Continue with ChatGPT for Rupture
rupture login status               Check Rupture and Claude Code
rupture logout                     Sign out of ChatGPT in Rupture
rupture login claude               Sign in with the official Claude Code CLI
rupture claude [args]              Open Claude Code using its own account
EOF
	exit 0
fi

export RUPTURE_PROJECT="$(pwd)"
export RUPTURE_DATA="${RUPTURE_DATA:-$HOME/.rupture}"

started=false
cleanup() {
	if [ "$started" = 'true' ]; then
		docker "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
	fi
}
trap cleanup EXIT

mkdir -p "$RUPTURE_DATA"
docker info --format '{{.ServerVersion}}' >/dev/null 2>&1 || die 'Start Docker with Linux containers first.'
if ! docker image inspect rupture:local --format '{{.Id}}' >/dev/null 2>&1 || [ "${RUPTURE_REBUILD-}" = '1' ]; then
	build_image
fi
docker volume create rupture-chatgpt-v1 >/dev/null || die 'Cannot open the Rupture account store.'

case "${1-}" in
login | logout | auth)
	action="$1"
	second_ok=false
	case "${2-}" in chatgpt | openai | codex | --new) second_ok=true ;; esac
	if { [ "$action" = 'login' ] || [ "$action" = 'auth' ]; } && [ "${2-}" = 'status' ]; then
		run_account status
		claude_status
	elif { [ "$action" = 'login' ] || [ "$action" = 'logout' ]; } && { [ $# -eq 1 ] || [ "$second_ok" = 'true' ]; }; then
		new_account=false
		if [ "$action" = 'login' ]; then
			for arg in "$@"; do
				if [ "$arg" = '--new' ]; then new_account=true; fi
			done
		fi
		run_account "$action" "$new_account"
	else
		die 'Use rupture login [chatgpt|claude|--new], rupture login status, or rupture logout.'
	fi
	exit 0
	;;
esac

started=true
docker "${compose[@]}" up -d --wait account worker1 worker2 worker3 || die 'Failed to start isolated workers.'
options=(run --rm --no-deps --env "RUPTURE_INSTANCE=$project")
no_tty=false
if [ ! -t 0 ] || [ ! -t 1 ]; then no_tty=true; fi
for arg in "$@"; do
	if [ "$arg" = '--print' ] || [ "$arg" = 'doctor' ]; then no_tty=true; fi
done
if [ "$no_tty" = 'true' ]; then options+=(-T); fi

next=("$@")
exit_code=1
while :; do
	exit_code=0
	docker "${compose[@]}" "${options[@]}" rupture ${next[@]+"${next[@]}"} || exit_code=$?
	if [ "$exit_code" -eq 42 ]; then
		marker="$RUPTURE_DATA/.login-$project"
		session_id="$(cat "$marker")"
		if ! printf '%s' "$session_id" | grep -Eq '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'; then
			die 'Invalid login session.'
		fi
		rm -f -- "$marker"
		run_account login
		next=(--session "$session_id" --model chatgpt/auto)
		continue
	elif [ "$exit_code" -eq 43 ]; then
		printf 'Continue in Claude Code with rupture claude after login.\n'
		exit_code=0
		run_claude auth login --claudeai || exit_code=$?
	fi
	break
done
exit "$exit_code"
