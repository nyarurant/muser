import museproxy

# The SDK's urllib opener needs no optional packages.
with museproxy.opener().open("https://api.ipify.org?format=json", timeout=60) as response:
    print("urllib", response.status, response.read().decode("utf-8"))
