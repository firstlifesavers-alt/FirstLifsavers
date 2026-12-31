// First LifeSavers Portal — frontend configuration.
//
// Set API_BASE to the deployed Cloudflare Worker URL (no trailing slash),
// e.g. "https://firstlifesavers-portal-api.<your-account>.workers.dev".
// This is the ONLY place the API address is configured; index.html and
// classes.html both load this file. The Worker must allow this site's
// origin in its ALLOWED_ORIGINS variable (CORS).
window.PORTAL_CONFIG = {
  API_BASE: "https://firstlifesavers-portal-api.firstlifesavers.workers.dev",
};
