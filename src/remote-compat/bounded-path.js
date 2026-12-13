const path = require("path");
const { execFileSync } = require("child_process");

const DEFAULT_TIMEOUT_MS = 1500;
const TIMEOUT_RETRY_MULTIPLIER = 3;
const DEFAULT_CACHE_TTL_MS = 2000;
const DEFAULT_CACHE_MAX_ENTRIES = 256;
const REALPATH_PROBE = "require('fs').realpathSync(process.argv[1])";

function createBoundedPathProbe({
  run = execFileSync,
  now = Date.now,
  cacheTtlMs = DEFAULT_CACHE_TTL_MS,
  cacheMaxEntries = DEFAULT_CACHE_MAX_ENTRIES,
} = {}) {
  const cache = new Map();
  return function pathReachableSync(targetPath, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (typeof targetPath !== "string" || !targetPath || /^\\\\/.test(targetPath)) return false;
    const normalized = path.resolve(targetPath);
    const key = process.platform === "win32" ? normalized.toLowerCase() : normalized;
    const currentTime = now();
    const cached = cache.get(key);
    if (cached && cached.expiresAt > currentTime) return cached.reachable;
    if (cached) cache.delete(key);

    let reachable = false;
    try {
      run(process.execPath, ["-e", REALPATH_PROBE, targetPath], {
        timeout: timeoutMs,
        stdio: "ignore",
        windowsHide: true,
      });
      reachable = true;
    } catch (error) {
      if (error?.code === "ETIMEDOUT") {
        try {
          run(process.execPath, ["-e", REALPATH_PROBE, targetPath], {
            timeout: timeoutMs * TIMEOUT_RETRY_MULTIPLIER,
            stdio: "ignore",
            windowsHide: true,
          });
          reachable = true;
        } catch {}
      }
    }

    cache.set(key, { reachable, expiresAt: now() + cacheTtlMs });
    while (cache.size > cacheMaxEntries) cache.delete(cache.keys().next().value);
    return reachable;
  };
}

const pathReachableSync = createBoundedPathProbe();

module.exports = {
  createBoundedPathProbe,
  pathReachableSync,
};
