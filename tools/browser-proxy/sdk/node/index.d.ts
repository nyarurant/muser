import type {Agent as HttpAgent} from 'node:http';
import type {Agent as HttpsAgent} from 'node:https';

/** Where the local Muse browser proxy listens and the temporary CA it signs with. */
export interface MuseProxyEnv {
  /** e.g. `http://127.0.0.1:18891` */
  proxy: string;
  /** Path of the temporary CA (PEM) that signs every proxied HTTPS site. */
  caFile: string;
  /** Muse account the helper serves; `null` when read from `muser proxy run`'s environment. */
  account: string | null;
  /** Hosts that bypass the proxy: `localhost,127.0.0.1,::1`. */
  noProxy: string;
}

/**
 * Ask muser for the proxy (`muser proxy env`), starting the helper if needed.
 * Under `muser proxy run` it reads `MUSER_PROXY_URL` / `MUSER_PROXY_CA` instead.
 * @param account Muse account (letters, digits, `_`, `-`); omit for the selected one.
 */
export function env(account?: string): MuseProxyEnv;

/**
 * Agents for `http.request` / `https.request` (and libraries that take one, such as axios)
 * that send through the proxy and trust its CA. Only requests given these agents are affected.
 */
export function agents(account?: string): {http: HttpAgent; https: HttpsAgent};

/**
 * Process-wide: from now on global `fetch`, `http` and `https` go through the proxy and trust its CA.
 * Use {@link agents} to limit it to chosen requests.
 */
export function install(account?: string): MuseProxyEnv;
