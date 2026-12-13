// Package museproxy sends HTTP from Go through the Muse browser proxy (museproxy).
//
// It needs only muser on PATH (or MUSER_BIN). Under `muser proxy run` the values come
// from MUSER_PROXY_URL / MUSER_PROXY_CA without starting another process.
// CORS rules of the cloud browser still apply. Standard library only.
package museproxy

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
)

// Env is where the local proxy listens and the temporary CA it signs with.
type Env struct {
	Proxy   string `json:"proxy"`
	CAFile  string `json:"caFile"`
	Account string `json:"account"`
	NoProxy string `json:"noProxy"`
}

var accountRe = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)

// GetEnv asks muser for the proxy, starting the helper if needed. account "" means the selected one.
func GetEnv(account string) (Env, error) {
	if account == "" {
		if u, c := os.Getenv("MUSER_PROXY_URL"), os.Getenv("MUSER_PROXY_CA"); u != "" && c != "" {
			return Env{Proxy: u, CAFile: c, NoProxy: "localhost,127.0.0.1,::1"}, nil
		}
	}
	args := []string{"proxy", "env"}
	if account != "" {
		if !accountRe.MatchString(account) {
			return Env{}, errors.New("invalid account name")
		}
		args = append(args, "--account", account)
	}
	exe := os.Getenv("MUSER_BIN")
	if exe == "" {
		exe = "muser"
	}
	var cmd *exec.Cmd
	if runtime.GOOS == "windows" {
		// muser is a .cmd shim on Windows; cmd.exe gets only fixed words and a checked account name.
		cmd = exec.Command("cmd.exe", append([]string{"/d", "/c", exe}, args...)...)
	} else {
		cmd = exec.Command(exe, args...)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	var line string
	for _, l := range strings.Split(string(out), "\n") {
		if l = strings.TrimSpace(l); strings.HasPrefix(l, "{") {
			line = l
		}
	}
	if err != nil || line == "" {
		return Env{}, fmt.Errorf("muser proxy env failed: %s %v", strings.TrimSpace(stderr.String()), err)
	}
	var e Env
	if err := json.Unmarshal([]byte(line), &e); err != nil {
		return Env{}, err
	}
	return e, nil
}

// Transport returns an *http.Transport that uses the proxy and also trusts its CA.
func Transport(account string) (*http.Transport, error) {
	e, err := GetEnv(account)
	if err != nil {
		return nil, err
	}
	proxyURL, err := url.Parse(e.Proxy)
	if err != nil {
		return nil, err
	}
	pem, err := os.ReadFile(e.CAFile)
	if err != nil {
		return nil, err
	}
	pool, err := x509.SystemCertPool()
	if err != nil || pool == nil {
		pool = x509.NewCertPool()
	}
	if !pool.AppendCertsFromPEM(pem) {
		return nil, errors.New("temporary CA could not be read")
	}
	t := http.DefaultTransport.(*http.Transport).Clone()
	t.Proxy = http.ProxyURL(proxyURL)
	t.TLSClientConfig = &tls.Config{RootCAs: pool}
	return t, nil
}

// Client returns an *http.Client using Transport.
func Client(account string) (*http.Client, error) {
	t, err := Transport(account)
	if err != nil {
		return nil, err
	}
	return &http.Client{Transport: t}, nil
}
