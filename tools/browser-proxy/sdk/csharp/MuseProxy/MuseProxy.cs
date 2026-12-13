// Send HTTP from .NET through the Muse browser proxy (museproxy).
// Needs only muser on PATH (or MUSER_BIN). Under `muser proxy run` the values come from
// MUSER_PROXY_URL / MUSER_PROXY_CA without starting another process. CORS rules still apply.
using System.Diagnostics;
using System.Net;
using System.Net.Security;
using System.Security.Cryptography.X509Certificates;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace MuseProxy;

/// <summary>Where the local proxy listens and the temporary CA it signs with.</summary>
public sealed record ProxyEnv(string Proxy, string CaFile, string? Account, string NoProxy);

public static class Muse
{
    const string LocalBypass = "localhost,127.0.0.1,::1";

    /// <summary>Ask muser for the proxy, starting the helper if needed. null = the selected account.</summary>
    public static ProxyEnv GetEnv(string? account = null)
    {
        var url = Environment.GetEnvironmentVariable("MUSER_PROXY_URL");
        var ca = Environment.GetEnvironmentVariable("MUSER_PROXY_CA");
        if (account is null && !string.IsNullOrEmpty(url) && !string.IsNullOrEmpty(ca))
            return new ProxyEnv(url, ca, null, LocalBypass);
        var args = new List<string> { "proxy", "env" };
        if (account is not null)
        {
            if (!Regex.IsMatch(account, "^[A-Za-z0-9_-]+$")) throw new ArgumentException("invalid account name");
            args.AddRange(new[] { "--account", account });
        }
        var exe = Environment.GetEnvironmentVariable("MUSER_BIN") ?? "muser";
        var psi = new ProcessStartInfo { RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true, UseShellExecute = false, CreateNoWindow = true };
        // muser is a .cmd shim on Windows; cmd.exe gets only fixed words and a checked account name.
        if (OperatingSystem.IsWindows()) { psi.FileName = "cmd.exe"; foreach (var a in new[] { "/d", "/c", exe }) psi.ArgumentList.Add(a); }
        else psi.FileName = exe;
        foreach (var a in args) psi.ArgumentList.Add(a);
        using var p = Process.Start(psi) ?? throw new InvalidOperationException("muser could not be started");
        p.StandardInput.Close();
        var errTask = p.StandardError.ReadToEndAsync();
        var stdout = p.StandardOutput.ReadToEnd();
        p.WaitForExit();
        var line = stdout.Split('\n').Select(l => l.Trim()).LastOrDefault(l => l.StartsWith('{'));
        if (p.ExitCode != 0 || line is null) throw new InvalidOperationException("muser proxy env failed: " + errTask.Result.Trim());
        using var doc = JsonDocument.Parse(line);
        var r = doc.RootElement;
        return new ProxyEnv(r.GetProperty("proxy").GetString()!, r.GetProperty("caFile").GetString()!,
            r.TryGetProperty("account", out var acc) ? acc.GetString() : null,
            r.TryGetProperty("noProxy", out var np) ? np.GetString() ?? LocalBypass : LocalBypass);
    }

    /// <summary>A handler that uses the proxy and trusts its temporary CA (in addition to the system roots).</summary>
    public static SocketsHttpHandler CreateHandler(string? account = null)
    {
        var e = GetEnv(account);
        var ca = X509Certificate2.CreateFromPem(File.ReadAllText(e.CaFile));
        return new SocketsHttpHandler
        {
            UseProxy = true,
            Proxy = new WebProxy(e.Proxy) { BypassProxyOnLocal = true, BypassList = new[] { @"^localhost$", @"^127\.0\.0\.1$", @"^\[::1\]$" } },
            SslOptions = new SslClientAuthenticationOptions
            {
                RemoteCertificateValidationCallback = (_, cert, chain, errors) =>
                {
                    if (errors == SslPolicyErrors.None) return true;
                    if (cert is null || (errors & ~SslPolicyErrors.RemoteCertificateChainErrors) != 0) return false;
                    using var custom = new X509Chain();
                    custom.ChainPolicy.TrustMode = X509ChainTrustMode.CustomRootTrust;
                    custom.ChainPolicy.CustomTrustStore.Add(ca);
                    custom.ChainPolicy.RevocationMode = X509RevocationMode.NoCheck;
                    if (chain is not null) foreach (var el in chain.ChainElements) custom.ChainPolicy.ExtraStore.Add(el.Certificate);
                    return custom.Build(new X509Certificate2(cert));
                },
            },
        };
    }

    /// <summary>An HttpClient through the proxy.</summary>
    public static HttpClient CreateClient(string? account = null) => new(CreateHandler(account), disposeHandler: true);
}
