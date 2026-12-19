// Deployment settings. Edit this file when you host the client.
//
// Cloudflare Worker (default): the worker serves this page AND proxies Discord,
// so these relative paths work as-is.
//
// GitHub Pages: there is no server, so point at Discord directly (modern browsers),
// or at your deployed worker (needed for old devices):
//   apiBase: "https://discord.com/api/v9"          imgBase: ""
//   apiBase: "https://discord-lite.you.workers.dev/api"   imgBase: "https://discord-lite.you.workers.dev/img?u="
//
// imgBase is a prefix; the image URL is appended URL-encoded. Use "" to load images straight from Discord.
window.DL_CONFIG = {
  apiBase: "https://discord.com/api/v9",
  imgBase: ""
};
