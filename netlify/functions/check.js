import { getStore } from "@netlify/blobs";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

const STORE_NAME = "emran-tiktok-global-config";

// Short in-memory cache so 1,500–2,000 ID batches stay fast while syncing new keys within 15s
let cachedSettings = null;
let cacheTimestamp = 0;
let lastKeyPoolSnapshot = "";
let serverKeyIndex = 0;
const EXHAUSTED_TTL_MS = 10 * 60 * 1000;
const exhaustedKeys = new Map();

async function getGlobalSettings() {
  const now = Date.now();
  if (cachedSettings && now - cacheTimestamp < 15000) {
    return cachedSettings;
  }
  try {
    const store = getStore(STORE_NAME);
    const saved = await store.get("settings", { type: "json" });
    cachedSettings = saved || {};
    cacheTimestamp = now;
    // Reset cooldowns automatically whenever Admin updates the global key pool
    const poolSnap = String(cachedSettings.keyPool || "");
    if (poolSnap !== lastKeyPoolSnapshot) {
      exhaustedKeys.clear();
      lastKeyPoolSnapshot = poolSnap;
    }
    return cachedSettings;
  } catch {
    return cachedSettings || {};
  }
}

function parseKeyPool(rawText) {
  return String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((line) => {
      const idx = line.indexOf(":");
      if (idx > 0) {
        const prefix = line.slice(0, idx).toLowerCase().trim();
        const apiKey = line.slice(idx + 1).trim();
        if (["webscrapingai", "scrapedo", "scraperapi", "zenrows"].includes(prefix)) {
          return apiKey ? { provider: prefix, apiKey } : null;
        }
      }
      return { provider: "webscrapingai", apiKey: line };
    })
    .filter(Boolean);
}

function pickKeyFromPool(pool) {
  const now = Date.now();
  for (const [k, ts] of exhaustedKeys.entries()) {
    if (now - ts > EXHAUSTED_TTL_MS) exhaustedKeys.delete(k);
  }
  const active = pool.filter((k) => !exhaustedKeys.has(k.apiKey));
  if (!active.length) return null;
  const picked = active[serverKeyIndex % active.length];
  serverKeyIndex++;
  return picked;
}

function extractUsername(input) {
  let clean = (input || "").trim();
  if (!clean) return "";
  clean = clean.replace(/^(?:https?:\/\/)?(?:www\.|m\.)?tiktok\.com\//i, "");
  clean = clean.split("?")[0].split("#")[0].split("/")[0];
  clean = clean.replace(/^(?:@|%40)/i, "").trim();
  return clean;
}

function buildFetchUrl(targetUrl, provider, apiKey, useJs = false) {
  const encoded = encodeURIComponent(targetUrl);
  const encodedKey = encodeURIComponent(apiKey || "");
  switch (provider) {
    case "webscrapingai":
      return `https://api.webscraping.ai/html?api_key=${encodedKey}&url=${encoded}&js=${useJs ? "true" : "false"}&proxy=residential`;
    case "scrapedo":
      return `https://api.scrape.do?token=${encodedKey}&url=${encoded}${useJs ? "&render=true" : ""}`;
    case "scraperapi":
      return `https://api.scraperapi.com?api_key=${encodedKey}&url=${encoded}${useJs ? "&render=true" : ""}`;
    case "zenrows":
      return `https://api.zenrows.com/v1/?apikey=${encodedKey}&url=${encoded}&premium_proxy=true${useJs ? "&js_render=true" : ""}`;
    default:
      return targetUrl;
  }
}

function formatCreateTime(ts) {
  const num = Number(ts);
  if (!num || num <= 0) return "-";
  const d = new Date(num * 1000);
  if (isNaN(d.getTime())) return "-";
  return d.toISOString().split("T")[0];
}

function parseTikTokData(html, username, httpStatus) {
  const suspended = { status: "SUSPENDED", country: "-", followers: "-", following: "-", createdAt: "-" };
  if (httpStatus === 404) return suspended;

  // Match regardless of HTML attribute ordering (e.g. type="application/json" before id="...")
  const match = html.match(
    /<script[^>]*id=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/i
  );

  if (match && match[1]) {
    try {
      const data = JSON.parse(match[1]);
      const userDetail = data?.__DEFAULT_SCOPE__?.["webapp.user-detail"];
      if (userDetail) {
        const code = userDetail.statusCode;
        if (code === 0 || code === 10222) {
          const user = userDetail.userInfo?.user || {};
          const stats = userDetail.userInfo?.stats || {};
          const statsV2 = userDetail.userInfo?.statsV2 || {};
          const rawFollowers = stats.followerCount ?? statsV2.followerCount;
          const rawFollowing = stats.followingCount ?? statsV2.followingCount;
          return {
            status: "LIVE",
            country: (user.region || "").toUpperCase() || "-",
            followers: rawFollowers !== undefined && rawFollowers !== null && rawFollowers !== "" ? Number(rawFollowers) : "-",
            following: rawFollowing !== undefined && rawFollowing !== null && rawFollowing !== "" ? Number(rawFollowing) : "-",
            createdAt: formatCreateTime(user.createTime),
          };
        }
        if (code === 10221 || code === 10223 || code === 10202) {
          return suspended;
        }
      }
    } catch {
      // Fallback below
    }
  }

  const lower = html.toLowerCase();
  if (
    lower.includes('"statuscode":10221') ||
    lower.includes('"statuscode":10223') ||
    lower.includes('"statuscode":10202') ||
    lower.includes("couldn't find this account") ||
    lower.includes("account was banned")
  ) {
    return suspended;
  }

  if (lower.includes(`"uniqueid":"${username.toLowerCase()}"`)) {
    const cMatch = html.match(/"region"\s*:\s*"([A-Za-z]{2})"/);
    const fMatch = html.match(/"followerCount"\s*:\s*"?(\d+)"?/);
    const ingMatch = html.match(/"followingCount"\s*:\s*"?(\d+)"?/);
    const ctMatch = html.match(/"createTime"\s*:\s*"?(\d+)"?/);
    return {
      status: "LIVE",
      country: cMatch ? cMatch[1].toUpperCase() : "-",
      followers: fMatch ? Number(fMatch[1]) : "-",
      following: ingMatch ? Number(ingMatch[1]) : "-",
      createdAt: ctMatch ? formatCreateTime(ctMatch[1]) : "-",
    };
  }

  return { status: "UNKNOWN", country: "-", followers: "-", following: "-", createdAt: "-" };
}

function isApiQuotaError(httpStatus, html) {
  if (httpStatus === 401 || httpStatus === 402 || httpStatus === 403 || httpStatus === 429) {
    return true;
  }
  if (html && html.length < 600) {
    const lower = html.toLowerCase();
    return (
      lower.includes("quota") ||
      lower.includes("credits exhausted") ||
      lower.includes("trial expired") ||
      lower.includes("invalid api key") ||
      lower.includes("unauthorized")
    );
  }
  return false;
}

async function fetchProfile(profileUrl, provider, apiKey, cookies, useJs) {
  const fetchUrl = buildFetchUrl(profileUrl, provider, apiKey, useJs);
  const controller = new AbortController();
  const timeoutMs = useJs ? 12000 : 9000;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  const headers =
    provider === "direct"
      ? {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
          "Accept-Language": "en-US,en;q=0.9",
          Accept:
            "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          ...(cookies ? { Cookie: cookies } : {}),
        }
      : {};

  try {
    const res = await fetch(fetchUrl, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    const html = await res.text();
    return { status: res.status, html, fetchError: "" };
  } catch (err) {
    return {
      status: 0,
      html: "",
      fetchError:
        err.name === "AbortError" ? `Request timeout (${timeoutMs}ms)` : err.message,
    };
  } finally {
    clearTimeout(timeout);
  }
}

export default async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "POST required" }), {
      status: 405,
      headers: CORS_HEADERS,
    });
  }

  try {
    const body = await req.json();
    const username = extractUsername(body.username || body.url);
    if (!username) {
      return new Response(
        JSON.stringify({ username: "", url: "", status: "SUSPENDED", country: "-", followers: "-", following: "-", createdAt: "-" }),
        { status: 400, headers: CORS_HEADERS }
      );
    }

    const profileUrl = `https://www.tiktok.com/@${username}`;

    // Always read global cloud settings saved by Admin (works for EVERY visitor automatically)
    const settings = await getGlobalSettings();
    const engineMode = body.engineMode || settings.engineMode || "auto_smart";
    const pool = parseKeyPool(settings.keyPool);
    const autoFallback = settings.autoFallback !== false;

    // Allow authenticated Admin Health Probe to test an unsaved key securely
    const storedPasscode = String(settings.passcode || "emran").trim();
    const validProviders = ["webscrapingai", "scrapedo", "scraperapi", "zenrows"];
    const isAdminProbe =
      Boolean(body.probeApiKey) &&
      String(body.passcode || "").trim() === storedPasscode;

    // Try up to 2 attempts (rotates exhausted keys or triggers Chrome render fallback in Auto Smart)
    const maxAttempts = isAdminProbe
      ? 1
      : engineMode !== "direct" && (pool.length > 1 || (engineMode === "auto_smart" && autoFallback && pool.length > 0))
      ? 2
      : 1;
    let lastParsed = { status: "UNKNOWN", country: "-", followers: "-", following: "-", createdAt: "-" };
    let lastError = "";

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      let provider = "direct";
      let apiKey = "";
      const useJs = !isAdminProbe && (engineMode === "chrome" || (engineMode === "auto_smart" && autoFallback && attempt > 0));

      if (isAdminProbe) {
        provider = validProviders.includes(body.probeProvider) ? body.probeProvider : "webscrapingai";
        apiKey = String(body.probeApiKey).trim();
      } else if (engineMode !== "direct" && pool.length > 0) {
        const picked = pickKeyFromPool(pool);
        if (picked) {
          provider = picked.provider;
          apiKey = picked.apiKey;
        } else if (engineMode === "residential") {
          lastError = "All API keys are exhausted or on cooldown";
          break;
        }
      } else if (engineMode === "residential") {
        lastError = "No API keys configured for Residential mode";
        break;
      }

      const { status: httpStatus, html, fetchError } = await fetchProfile(
        profileUrl,
        provider,
        apiKey,
        settings.cookies || "",
        useJs
      );

      if (fetchError) {
        lastError = fetchError;
        continue;
      }

      // If scraping API key credits are exhausted or rate-limited, put key on 10m cooldown & rotate
      if (provider !== "direct" && isApiQuotaError(httpStatus, html)) {
        if (!isAdminProbe) exhaustedKeys.set(apiKey, Date.now());
        lastError = `API key invalid or quota exhausted (HTTP ${httpStatus})`;
        continue;
      }

      lastParsed = parseTikTokData(html, username, httpStatus);
      lastError = "";
      if (lastParsed.status !== "UNKNOWN") break;
    }

    return new Response(
      JSON.stringify({
        username,
        url: profileUrl,
        ...lastParsed,
        ...(lastError ? { error: lastError } : {}),
      }),
      { status: 200, headers: CORS_HEADERS }
    );
  } catch {
    return new Response(
      JSON.stringify({ username: "", url: "", status: "UNKNOWN", country: "-", followers: "-", following: "-", createdAt: "-" }),
      { status: 200, headers: CORS_HEADERS }
    );
  }
};
