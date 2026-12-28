#!/bin/sh
# Single-container run: app + Caddy (auto-HTTPS) in one image.
#   DOMAIN set   -> Caddy fronts the app with a Let's Encrypt cert on 80/443.
#   DOMAIN unset -> just the app on 3030 (local / no-TLS).
#   OWNER_2FA_RESET=1 -> offline maintenance only, no Caddy.
set -e

# Explicit recovery and malformed nonzero flags use the server's own
# validation/exit path before Caddy can listen. Empty/0 are inert.
if [ -z "${DOMAIN:-}" ] || { [ -n "${OWNER_2FA_RESET:-}" ] && [ "$OWNER_2FA_RESET" != 0 ]; }; then
	# Linux ignores default TERM/INT for a namespace's first process. Keep
	# the server an ordinary child so docker stop need not fall back to KILL.
	# With --init or another supervisor, the server can still be exec'd directly.
	if [ "$$" -eq 1 ]; then
		exec tini -- ./rustpad-server
	fi
	exec ./rustpad-server
fi

export COOKIE_SECURE="${COOKIE_SECURE:-1}"   # HTTPS -> secure session cookie

# Embedded Caddy shares the backend's network namespace. Resolve its default
# target from the same PORT the server reads, unless an upstream was supplied.
if [ -z "${CORTEX_UPSTREAM:-}" ]; then
	port=${PORT-3030}
	port=${port#+}
	# Only interpolate decimal digits into Caddy's configuration. An ephemeral
	# port (zero) is not a usable fixed reverse-proxy target.
	case "$port" in ''|*[!0-9]*) port=0 ;; esac
	if ! { [ "$port" -ge 1 ] && [ "$port" -le 65535 ]; } 2>/dev/null; then
		printf '%s\n' 'embedded HTTPS: PORT must be a decimal port from 1 to 65535.' >&2
		exit 2
	fi
	export CORTEX_UPSTREAM="127.0.0.1:$port"
fi

# The shell is PID 1 in embedded HTTPS mode. Keep both foreground servers as
# direct children; either one stopping unexpectedly must fail the container.
# POSIX sh polling avoids requiring a shell-specific wait -n implementation.
backend_pid=
proxy_pid=
stopping_signal=
failed_child=
failed_status=

# Record an early signal even if a child has not yet been started/assigned.
# The main path forwards it to every child that actually got started.
trap '[ -n "$stopping_signal" ] || stopping_signal=TERM' TERM
trap '[ -n "$stopping_signal" ] || stopping_signal=INT' INT

reap_finished() {
	if [ -n "$backend_pid" ] && ! kill -0 "$backend_pid" 2>/dev/null; then
		status=0
		wait "$backend_pid" || status=$?
		backend_pid=
		if [ -z "$failed_child" ]; then
			failed_child=backend
			failed_status=$status
		fi
	fi
	if [ -n "$proxy_pid" ] && ! kill -0 "$proxy_pid" 2>/dev/null; then
		status=0
		wait "$proxy_pid" || status=$?
		proxy_pid=
		if [ -z "$failed_child" ]; then
			failed_child=proxy
			failed_status=$status
		fi
	fi
}

signal_children() {
	# Only the direct processes we started, never a process group or unrelated PID.
	[ -z "$backend_pid" ] || kill -s "$1" "$backend_pid" 2>/dev/null || :
	[ -z "$proxy_pid" ] || kill -s "$1" "$proxy_pid" 2>/dev/null || :
}

wait_for_children() {
	# Waiting on the known-live PID directly could block indefinitely. Only
	# reap once it has exited, and keep even the post-KILL observation bounded.
	ticks=0
	reap_finished
	while [ -n "$backend_pid$proxy_pid" ] && [ "$ticks" -lt "$1" ]; do
		sleep 1 || :
		reap_finished
		ticks=$((ticks + 1))
	done
}

if [ -z "$stopping_signal" ]; then
	./rustpad-server &
	backend_pid=$!
fi
if [ -z "$stopping_signal" ]; then
	caddy run --config /etc/caddy/Caddyfile --adapter caddyfile &
	proxy_pid=$!
fi

while [ -z "$stopping_signal" ] && [ -z "$failed_child" ]; do
	reap_finished
	if [ -z "$failed_child" ] && [ -z "$stopping_signal" ]; then
		sleep 1 || :
	fi
done

if [ -n "$stopping_signal" ]; then
	termination_signal=$stopping_signal
	case "$stopping_signal" in
		TERM) exit_status=143 ;;
		INT) exit_status=130 ;;
	esac
else
	# A daemon exiting successfully on its own is still an unexpected loss of
	# the service. Do not return zero and leave a broken deployment unnoticed.
	termination_signal=TERM
	exit_status=$failed_status
	[ "$exit_status" -ne 0 ] || exit_status=1
	printf 'embedded HTTPS: %s exited (status %s); stopping the other child\n' "$failed_child" "$failed_status" >&2
fi

# A signal may have arrived while a child was exiting during the poll sleep.
# Clear the exited PIDs before forwarding to the still-running children.
reap_finished
signal_children "$termination_signal"
wait_for_children 5
if [ -n "$backend_pid$proxy_pid" ]; then
	printf 'embedded HTTPS: child did not stop in time; forcing termination\n' >&2
	signal_children KILL
	wait_for_children 2
fi
if [ -n "$backend_pid$proxy_pid" ]; then
	# An OS-level uninterruptible task may remain despite SIGKILL. Never block
	# container exit indefinitely; the runtime owns final container cleanup.
	printf 'embedded HTTPS: child exit could not be confirmed\n' >&2
fi
exit "$exit_status"
