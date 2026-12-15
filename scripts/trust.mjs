// Trust server defaults baked into the desktop bundle (docs/relay-server.md): where manifests
// (<version>.json, uploaded by the administrator) are fetched from.
//   RHWP_MANIFEST_URL=<base URL>   override the default ('' = build without a trust server)
//   RHWP_MANIFEST_ALLOW_HTTP=1     accept an http:// base URL (off by default: https only)
// build-exe.sh --manifest-url / build-exe.ps1 -ManifestUrl set RHWP_MANIFEST_URL.

export const DEFAULT_MANIFEST_URL = 'https://otmgt.fss.or.kr/rhwp/manifests/';

export function trustConfig(env = process.env) {
  const manifestUrl = env.RHWP_MANIFEST_URL ?? DEFAULT_MANIFEST_URL;
  const allowHttp = /^(1|true|yes)$/i.test(env.RHWP_MANIFEST_ALLOW_HTTP ?? '');
  if (manifestUrl && !/^https:\/\//i.test(manifestUrl) && !(allowHttp && /^http:\/\//i.test(manifestUrl))) {
    throw new Error(`RHWP_MANIFEST_URL must be an https:// URL (or set RHWP_MANIFEST_ALLOW_HTTP=1): ${manifestUrl}`);
  }
  return { manifestUrl, allowHttp };
}
