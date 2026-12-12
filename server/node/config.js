function optionalText(value, maxLength = 200) {
  const normalized = String(value || "").trim();
  return normalized ? normalized.slice(0, maxLength) : null;
}

function optionalHttpUrl(value, name) {
  const normalized = optionalText(value, 2_000);
  if (!normalized) return null;

  let url;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error(`${name} must be a valid absolute URL.`);
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error(`${name} must use http or https.`);
  }
  return url.href.replace(/\/$/, "");
}

function optionalPublicOrigin(value) {
  const normalized = optionalHttpUrl(value, "PUBLIC_URL");
  if (!normalized) return null;
  const url = new URL(normalized);
  if (url.pathname !== "/" || url.search || url.hash) {
    throw new Error("PUBLIC_URL must not include a path, query, or fragment.");
  }
  return url.origin;
}

function parsePositiveInteger(value, fallback, name) {
  if (value === undefined || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > 65_535) {
    throw new Error(`${name} must be a positive integer no greater than 65535.`);
  }
  return parsed;
}

function parseBoolean(value, fallback = false, name = "Value") {
  if (value === undefined || value === "") return fallback;
  if (["1", "true", "yes", "on"].includes(String(value).toLowerCase())) return true;
  if (["0", "false", "no", "off"].includes(String(value).toLowerCase())) return false;
  throw new Error(`${name} must be true or false.`);
}

function loadServerConfig(env = typeof process === "undefined" ? {} : process.env) {
  return Object.freeze({
    host: optionalText(env.HOST, 255) || "0.0.0.0",
    port: parsePositiveInteger(env.PORT, 8080, "PORT"),
    publicUrl: optionalPublicOrigin(env.PUBLIC_URL),
    trustProxy: parseBoolean(env.TRUST_PROXY, false, "TRUST_PROXY"),
    credentials: Object.freeze({
      clientId: optionalText(env.TWITCH_CLIENT_ID, 500),
      clientSecret: optionalText(env.TWITCH_CLIENT_SECRET, 1_000)
    })
  });
}

function hasGameDataCredentials(config) {
  return Boolean(config.credentials.clientId && config.credentials.clientSecret);
}

function createPublicConfig() {
  return {
    apiUrl: "/api/igdb"
  };
}

function serializePublicConfig() {
  const json = JSON.stringify(createPublicConfig())
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  return `window.GAME_TRACKER_CONFIG = Object.freeze(${json});\n`;
}

export {
  createPublicConfig,
  hasGameDataCredentials,
  loadServerConfig,
  serializePublicConfig
};
