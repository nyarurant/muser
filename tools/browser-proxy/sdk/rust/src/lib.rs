//! Send HTTP from Rust through the Muse browser proxy (museproxy).
//!
//! Needs only muser on PATH (or `MUSER_BIN`). Under `muser proxy run` the values come
//! from `MUSER_PROXY_URL` / `MUSER_PROXY_CA` without starting another process.
//! CORS rules of the cloud browser still apply.
use std::process::{Command, Stdio};

pub type Error = Box<dyn std::error::Error + Send + Sync>;

/// Where the local proxy listens and the temporary CA it signs with.
#[derive(Debug, Clone)]
pub struct Env {
    pub proxy: String,
    pub ca_file: String,
    pub account: Option<String>,
    pub no_proxy: String,
}

const NO_PROXY: &str = "localhost,127.0.0.1,::1";

/// Ask muser for the proxy (starting the helper if needed).
pub fn env(account: Option<&str>) -> Result<Env, Error> {
    if account.is_none() {
        if let (Ok(proxy), Ok(ca_file)) = (std::env::var("MUSER_PROXY_URL"), std::env::var("MUSER_PROXY_CA")) {
            return Ok(Env { proxy, ca_file, account: None, no_proxy: NO_PROXY.into() });
        }
    }
    let mut args: Vec<String> = vec!["proxy".into(), "env".into()];
    if let Some(a) = account {
        if a.is_empty() || !a.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
            return Err("invalid account name".into());
        }
        args.push("--account".into());
        args.push(a.into());
    }
    let exe = std::env::var("MUSER_BIN").unwrap_or_else(|_| "muser".into());
    // muser is a .cmd shim on Windows; cmd.exe gets only fixed words and a checked account name.
    let mut cmd = if cfg!(windows) {
        let mut c = Command::new("cmd.exe");
        c.args(["/d", "/c", &exe]);
        c
    } else {
        Command::new(&exe)
    };
    let out = cmd.args(&args).stdin(Stdio::null()).output()?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let line = stdout.lines().filter(|l| l.starts_with('{')).last();
    let line = match (out.status.success(), line) {
        (true, Some(l)) => l,
        _ => return Err(format!("muser proxy env failed: {}", String::from_utf8_lossy(&out.stderr).trim()).into()),
    };
    let v: serde_json::Value = serde_json::from_str(line)?;
    let field = |k: &str| v[k].as_str().map(String::from).ok_or_else(|| format!("missing {k}"));
    Ok(Env {
        proxy: field("proxy")?,
        ca_file: field("caFile")?,
        account: v["account"].as_str().map(String::from),
        no_proxy: v["noProxy"].as_str().unwrap_or(NO_PROXY).into(),
    })
}

#[cfg(feature = "reqwest")]
fn parts(e: &Env) -> Result<(reqwest::Proxy, reqwest::Certificate), Error> {
    let proxy = reqwest::Proxy::all(&e.proxy)?.no_proxy(reqwest::NoProxy::from_string(&e.no_proxy));
    let ca = reqwest::Certificate::from_pem(&std::fs::read(&e.ca_file)?)?;
    Ok((proxy, ca))
}

/// An async `reqwest::ClientBuilder` already set to the proxy and its CA; add your own settings, then `build()`.
#[cfg(feature = "reqwest")]
pub fn client_builder(account: Option<&str>) -> Result<reqwest::ClientBuilder, Error> {
    let (proxy, ca) = parts(&env(account)?)?;
    Ok(reqwest::Client::builder().proxy(proxy).add_root_certificate(ca))
}

/// The blocking variant (feature `blocking`).
#[cfg(feature = "blocking")]
pub fn blocking_client_builder(account: Option<&str>) -> Result<reqwest::blocking::ClientBuilder, Error> {
    let (proxy, ca) = parts(&env(account)?)?;
    Ok(reqwest::blocking::Client::builder().proxy(proxy).add_root_certificate(ca))
}
