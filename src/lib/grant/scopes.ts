/**
 * Cloudflare OAuth scopes (ids from Cloudflare's `GET /oauth/scopes` catalog).
 *
 * `REQUESTED_SCOPES` is the one list the Relaybase app requests at install,
 * sign-in and "Reconnect Cloudflare" (same OAuth client, CF_OAUTH_CLIENT_ID);
 * the app keeps the same string. Each feature below names the scopes it needs
 * from the stored grant; a feature whose scopes the grant lacks reports
 * "Reconnect Cloudflare" instead of failing deep in an API call.
 */
export const CLOUDFLARE_FEATURE_SCOPES = {
  /** Replace this Worker's own script (self-update), read its settings and schedules. */
  selfUpdate: ["workers-scripts.write"],
  /** `GET /accounts`, `GET /accounts/{id}`: account lookups and owner sign-in proof. */
  account: ["account-settings.read"],
  /** List zones, add a domain to Cloudflare, read and write DNS for mail domains. */
  domains: ["zone.read", "zone.write", "dns.read", "dns.write"],
  /** Email Routing: rules, enable routing on a zone, routing DNS. */
  emailRouting: ["email-routing-rule.write", "zone-settings.write"],
  /** Email Sending: subdomains and REST send fallback. */
  emailSending: ["email-sending.write"],
  /** D1 database sizes on /health and the console. */
  d1: ["d1.read"],
} as const;

export type CloudflareFeature = keyof typeof CLOUDFLARE_FEATURE_SCOPES;

/** The full scope list the app requests (space-separated in the OAuth URL). */
export const REQUESTED_SCOPES = [
  "offline_access",
  "account-settings.read",
  "workers-scripts.read",
  "workers-scripts.write",
  "d1.read",
  "d1.write",
  "workers-r2.read",
  "workers-r2.write",
  "zone.read",
  "zone.write",
  "dns.read",
  "dns.write",
  "zone-settings.write",
  "email-routing-rule.write",
  "email-sending.write",
] as const;

export const REQUESTED_SCOPE_STRING = REQUESTED_SCOPES.join(" ");

/**
 * Which features the granted scopes cover, and which feature scopes are
 * missing (the app shows "Reconnect Cloudflare" when `missingScopes` is not
 * empty). Not connected → every feature false and every feature scope missing.
 */
export function scopeCoverage(
  connected: boolean,
  granted: readonly string[],
): { features: Record<CloudflareFeature, boolean>; missingScopes: string[] } {
  const have = new Set(connected ? granted : []);
  const features = {} as Record<CloudflareFeature, boolean>;
  const missing = new Set<string>();
  for (const [feature, scopes] of Object.entries(CLOUDFLARE_FEATURE_SCOPES) as [
    CloudflareFeature,
    readonly string[],
  ][]) {
    const lacking = scopes.filter((scope) => !have.has(scope));
    features[feature] = lacking.length === 0;
    for (const scope of lacking) missing.add(scope);
  }
  return { features, missingScopes: [...missing] };
}
