#include <curl/curl.h>
#include <iostream>
#include "museproxy.hpp"

int main() {
  try {
    auto e = museproxy::env();
    curl_global_init(CURL_GLOBAL_DEFAULT);
    CURL* h = curl_easy_init();
    curl_easy_setopt(h, CURLOPT_URL, "https://api.ipify.org?format=json");
    museproxy::setup(h, e);
    std::cout << "libcurl(C++) " << std::flush;
    CURLcode r = curl_easy_perform(h);
    long status = 0;
    curl_easy_getinfo(h, CURLINFO_RESPONSE_CODE, &status);
    std::cout << " " << status << std::endl;
    if (r) std::cerr << "curl: " << curl_easy_strerror(r) << std::endl;
    curl_easy_cleanup(h);
    curl_global_cleanup();
    return r ? 1 : 0;
  } catch (const std::exception& ex) {
    std::cerr << ex.what() << std::endl;
    return 1;
  }
}
