// Send HTTP from C++ through the Muse browser proxy (museproxy). Header-only, C++17.
// Include <curl/curl.h> before this header to get museproxy::setup(). See ../c/museproxy.h.
#pragma once
#include <optional>
#include <stdexcept>
#include <string>

#include "../c/museproxy.h"

namespace museproxy {

struct Env {
  std::string proxy, ca_file, account;
};

// Asks muser for the proxy (starting the helper if needed). Throws std::runtime_error.
inline Env env(const std::optional<std::string>& account = std::nullopt) {
  museproxy_env_t e;
  char err[256] = {0};
  if (museproxy_env(account ? account->c_str() : nullptr, &e, err, sizeof err)) throw std::runtime_error(err);
  return {e.proxy, e.ca_file, e.account};
}

#ifdef CURLINC_CURL_H
inline void setup(CURL* h, const Env& e) {
  museproxy_env_t c{};
  if (e.proxy.size() >= sizeof c.proxy || e.ca_file.size() >= sizeof c.ca_file) throw std::runtime_error("proxy values too long");
  e.proxy.copy(c.proxy, sizeof c.proxy - 1);
  e.ca_file.copy(c.ca_file, sizeof c.ca_file - 1);
  if (CURLcode r = museproxy_curl_setup(h, &c)) throw std::runtime_error(curl_easy_strerror(r));
}
#endif

}  // namespace museproxy
