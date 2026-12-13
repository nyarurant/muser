package main

import (
	"fmt"
	"io"
	"os"

	"museproxy.local/museproxy"
)

func main() {
	c, err := museproxy.Client("")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	r, err := c.Get("https://api.ipify.org?format=json")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	defer r.Body.Close()
	b, _ := io.ReadAll(r.Body)
	fmt.Println("net/http", r.StatusCode, string(b))
}
