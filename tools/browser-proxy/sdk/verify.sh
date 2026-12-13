#!/usr/bin/env bash
# Runs every SDK example against the real museproxy helper (not a mock).
# A run passes when it prints HTTP 200, an egress IP different from this PC's direct IP,
# and the helper's completed-request count goes up. C/C++ need CURL_DIR (an official curl build) and MSVC.
set -u
cd "$(dirname "$0")"
unset MUSER_PROXY_URL MUSER_PROXY_CA
direct=$(curl -s --max-time 15 https://api.ipify.org)
completed() { muser proxy status --json </dev/null | python -c "import json,sys;print(json.load(sys.stdin)['completed'])"; }
fails=0
check() { # name, command...
  local name=$1; shift
  local before out ip after
  before=$(completed)
  out=$("$@" 2>&1 </dev/null); local rc=$?
  after=$(completed)
  ip=$(printf '%s' "$out" | grep -o '"ip":"[^"]*"' | tail -1 | cut -d'"' -f4)
  if [ $rc -eq 0 ] && printf '%s' "$out" | grep -q '200' && [ -n "$ip" ] && [ "$ip" != "$direct" ] && [ "$after" -gt "$before" ]; then
    echo "PASS $name egress=$ip requests+$((after-before))"
  else
    echo "FAIL $name rc=$rc ip=${ip:-none} direct=$direct requests+$((after-before))"; printf '%s\n' "$out" | tail -5 | sed 's/^/    /'; fails=$((fails+1))
  fi
}
check python env PYTHONPATH=python python python/example.py
check node node node/example.js
check rust cargo run -q --manifest-path rust/Cargo.toml --example ip --features blocking
check go bash -c 'cd go && go run ./example'
check csharp dotnet run --project csharp/Example/Example.csproj
if [ -n "${CURL_DIR:-}" ]; then
  check c env PATH="$CURL_DIR/bin:$PATH" c/build/example.exe
  check cpp env PATH="$CURL_DIR/bin:$PATH" cpp/build/example.exe
fi
# The muser proxy run path: the SDK must take MUSER_PROXY_URL/CA instead of calling muser again.
check python-under-run muser proxy run -- python -c "import sys;sys.path.insert(0,'python');import os,museproxy;assert os.environ['MUSER_PROXY_URL'];print(museproxy.session().get('https://api.ipify.org?format=json',timeout=60).status_code, museproxy.session().get('https://api.ipify.org?format=json',timeout=60).text)"
echo "failures: $fails"
exit $fails
