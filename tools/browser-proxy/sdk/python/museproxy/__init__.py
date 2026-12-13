"""Send HTTP from Python through the Muse browser proxy (museproxy).

Needs only muser on PATH (or MUSER_BIN). Under `muser proxy run` the values come
from MUSER_PROXY_URL / MUSER_PROXY_CA without starting another process.
CORS rules of the cloud browser still apply.
"""
from __future__ import annotations

import json
import os
import re
import ssl
import subprocess
import urllib.request
from typing import TYPE_CHECKING, Dict, Optional, TypedDict

if TYPE_CHECKING:
    import requests


class ProxyEnv(TypedDict):
    """Where the local proxy listens and the temporary CA it signs with."""

    proxy: str
    caFile: str
    account: Optional[str]
    noProxy: str

__all__ = ["ProxyEnv", "env", "proxies", "session", "opener"]


def env(account: Optional[str] = None) -> ProxyEnv:
    """Return {"proxy", "caFile", "account", "noProxy"}; starts the helper if needed."""
    url, ca = os.environ.get("MUSER_PROXY_URL"), os.environ.get("MUSER_PROXY_CA")
    if url and ca and account is None:
        return {"proxy": url, "caFile": ca, "account": None, "noProxy": "localhost,127.0.0.1,::1"}
    args = ["proxy", "env"]
    if account is not None:
        if not re.fullmatch(r"[A-Za-z0-9_-]+", str(account)):
            raise ValueError("invalid account name")
        args += ["--account", str(account)]
    exe = os.environ.get("MUSER_BIN", "muser")
    # muser is a .cmd shim on Windows; cmd.exe gets only fixed words and a checked account name.
    cmd = ["cmd.exe", "/d", "/c", exe, *args] if os.name == "nt" else [exe, *args]
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", stdin=subprocess.DEVNULL)
    lines = [l for l in r.stdout.splitlines() if l.startswith("{")]
    if r.returncode or not lines:
        raise RuntimeError("muser proxy env failed: " + (r.stderr.strip() or r.stdout.strip() or f"exit {r.returncode}"))
    return json.loads(lines[-1])


def proxies(account: Optional[str] = None) -> Dict[str, str]:
    """{"http": ..., "https": ...} for libraries that take a proxies mapping."""
    e = env(account)
    return {"http": e["proxy"], "https": e["proxy"]}


def session(account: Optional[str] = None) -> "requests.Session":
    """A requests.Session that sends everything through the proxy and trusts its temporary CA."""
    import requests

    e = env(account)
    s = requests.Session()
    # Environment proxies/CA bundles would override Session settings in requests.
    s.trust_env = False
    s.proxies = {"http": e["proxy"], "https": e["proxy"]}
    s.verify = e["caFile"]
    return s


def opener(account: Optional[str] = None) -> urllib.request.OpenerDirector:
    """A urllib opener (standard library only)."""
    e = env(account)
    ctx = ssl.create_default_context(cafile=e["caFile"])
    return urllib.request.build_opener(
        urllib.request.ProxyHandler({"http": e["proxy"], "https": e["proxy"]}),
        urllib.request.HTTPSHandler(context=ctx),
    )
