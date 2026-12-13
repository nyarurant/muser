#include <curl/curl.h>
#include "museproxy.h"

int main(void) {
  museproxy_env_t e;
  char err[256];
  CURL *h;
  CURLcode r;
  long status = 0;
  if (museproxy_env(NULL, &e, err, sizeof err)) { fprintf(stderr, "%s\n", err); return 1; }
  curl_global_init(CURL_GLOBAL_DEFAULT);
  h = curl_easy_init();
  curl_easy_setopt(h, CURLOPT_URL, "https://api.ipify.org?format=json");
  museproxy_curl_setup(h, &e);
  printf("libcurl(C) ");
  fflush(stdout);
  r = curl_easy_perform(h);
  curl_easy_getinfo(h, CURLINFO_RESPONSE_CODE, &status);
  printf(" %ld\n", status);
  if (r) fprintf(stderr, "curl: %s\n", curl_easy_strerror(r));
  curl_easy_cleanup(h);
  curl_global_cleanup();
  return r ? 1 : 0;
}
