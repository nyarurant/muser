/* Send HTTP from C through the Muse browser proxy (museproxy). Header-only, C89/C++ compatible.
 *
 * museproxy_env() asks muser (on PATH, or MUSER_BIN) for the local proxy and its temporary CA,
 * starting the helper if needed. Under `muser proxy run` it reads MUSER_PROXY_URL / MUSER_PROXY_CA.
 * Include <curl/curl.h> before this header to get museproxy_curl_setup(). CORS rules still apply.
 */
#ifndef MUSEPROXY_H
#define MUSEPROXY_H

#include <ctype.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _MSC_VER
#pragma warning(push)
#pragma warning(disable : 4996) /* sprintf/strncpy/strtok/getenv: every length is checked here */
#endif

#ifdef _WIN32
#define MUSEPROXY_POPEN _popen
#define MUSEPROXY_PCLOSE _pclose
#else
#define MUSEPROXY_POPEN popen
#define MUSEPROXY_PCLOSE pclose
#endif

typedef struct museproxy_env_t {
  char proxy[256];
  char ca_file[1024];
  char account[64];
} museproxy_env_t;

static int museproxy__copy(char *out, size_t cap, const char *src) {
  size_t n = strlen(src);
  if (n + 1 > cap) return -1;
  memcpy(out, src, n + 1);
  return 0;
}

static void museproxy__err(char *err, size_t errlen, const char *msg) {
  if (err && errlen) { strncpy(err, msg, errlen - 1); err[errlen - 1] = '\0'; }
}

/* Reads "key":"value" from muser's one-line JSON (ASCII escapes only; UTF-8 bytes are copied). */
static int museproxy__json_str(const char *json, const char *key, char *out, size_t cap) {
  char pat[64];
  const char *p;
  size_t n = 0;
  sprintf(pat, "\"%.40s\":", key);
  p = strstr(json, pat);
  if (!p) return -1;
  p += strlen(pat);
  while (*p == ' ') p++;
  if (*p++ != '"') return -1;
  while (*p && *p != '"') {
    char c = *p++;
    if (c == '\\') {
      c = *p++;
      if (c == 'n') c = '\n'; else if (c == 't') c = '\t'; else if (c == 'r') c = '\r';
      else if (c == 'b') c = '\b'; else if (c == 'f') c = '\f';
      else if (c == 'u') {
        unsigned v = 0; int i;
        for (i = 0; i < 4; i++) {
          int h = (unsigned char)*p++;
          if (!isxdigit(h)) return -1;
          v = v * 16 + (unsigned)(isdigit(h) ? h - '0' : tolower(h) - 'a' + 10);
        }
        if (v == 0 || v > 0x7f) return -1;
        c = (char)v;
      } else if (c == '\0') return -1; /* \\ \" \/ stay as the character */
    }
    if (n + 1 >= cap) return -1;
    out[n++] = c;
  }
  if (*p != '"') return -1;
  out[n] = '\0';
  return 0;
}

/* account: NULL for the selected one. Returns 0 on success; on failure writes a message to err. */
static int museproxy_env(const char *account, museproxy_env_t *out, char *err, size_t errlen) {
  char cmd[1400], buf[8192], *line = NULL, *s;
  const char *exe = getenv("MUSER_BIN"), *url = getenv("MUSER_PROXY_URL"), *ca = getenv("MUSER_PROXY_CA");
  size_t len = 0, k;
  FILE *f;
  int rc;
  memset(out, 0, sizeof *out);
  if (!account && url && *url && ca && *ca) {
    if (museproxy__copy(out->proxy, sizeof out->proxy, url) || museproxy__copy(out->ca_file, sizeof out->ca_file, ca)) {
      museproxy__err(err, errlen, "MUSER_PROXY_URL / MUSER_PROXY_CA too long"); return -1;
    }
    return 0;
  }
  if (account) {
    if (!*account || strlen(account) >= sizeof out->account) { museproxy__err(err, errlen, "invalid account name"); return -1; }
    for (k = 0; account[k]; k++) {
      if (!isalnum((unsigned char)account[k]) && account[k] != '_' && account[k] != '-') { museproxy__err(err, errlen, "invalid account name"); return -1; }
    }
  }
  if (!exe || !*exe) exe = "muser";
  if (strchr(exe, '"') || strlen(exe) > 1024) { museproxy__err(err, errlen, "invalid MUSER_BIN"); return -1; }
#ifdef _WIN32
  /* _popen runs cmd.exe /c; the outer quotes keep a quoted path with spaces intact. */
  sprintf(cmd, "\"\"%s\" proxy env%s%s\"", exe, account ? " --account " : "", account ? account : "");
#else
  sprintf(cmd, "'%s' proxy env%s%s", exe, account ? " --account " : "", account ? account : "");
  if (strchr(exe, '\'')) { museproxy__err(err, errlen, "invalid MUSER_BIN"); return -1; }
#endif
  f = MUSEPROXY_POPEN(cmd, "r");
  if (!f) { museproxy__err(err, errlen, "muser could not be started"); return -1; }
  while (len + 1 < sizeof buf && (k = fread(buf + len, 1, sizeof buf - 1 - len, f)) > 0) len += k;
  buf[len] = '\0';
  rc = MUSEPROXY_PCLOSE(f);
  for (s = strtok(buf, "\r\n"); s; s = strtok(NULL, "\r\n")) if (*s == '{') line = s;
  if (rc != 0 || !line) { museproxy__err(err, errlen, "muser proxy env failed (see its message above)"); return -1; }
  if (museproxy__json_str(line, "proxy", out->proxy, sizeof out->proxy) ||
      museproxy__json_str(line, "caFile", out->ca_file, sizeof out->ca_file)) {
    museproxy__err(err, errlen, "unexpected muser proxy env output"); return -1;
  }
  museproxy__json_str(line, "account", out->account, sizeof out->account);
  return 0;
}

#ifdef CURLINC_CURL_H
/* Points one easy handle at the proxy and its CA. libcurl copies the strings. */
static CURLcode museproxy_curl_setup(CURL *h, const museproxy_env_t *e) {
  CURLcode r = curl_easy_setopt(h, CURLOPT_PROXY, e->proxy);
  if (!r) r = curl_easy_setopt(h, CURLOPT_CAINFO, e->ca_file);
  if (!r) r = curl_easy_setopt(h, CURLOPT_NOPROXY, "localhost,127.0.0.1,::1");
#ifdef CURLSSLOPT_REVOKE_BEST_EFFORT
  /* Schannel would otherwise fail on the temporary CA, which has no revocation endpoint. */
  if (!r) r = curl_easy_setopt(h, CURLOPT_SSL_OPTIONS, (long)CURLSSLOPT_REVOKE_BEST_EFFORT);
#endif
  return r;
}
#endif

#ifdef _MSC_VER
#pragma warning(pop)
#endif

#endif /* MUSEPROXY_H */
