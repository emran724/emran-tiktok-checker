import { getStore } from "@netlify/blobs";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Content-Type": "application/json",
};

const STORE_NAME = "emran-tiktok-global-config";

const DEFAULT_CONFIG = {
  passcode: "emran",
  engineMode: "auto_smart",
  endpoint: "/.netlify/functions/check",
  keyPool: "",
  autoFallback: true,
  proxyPool: "",
  cookies: "",
  maxBatch: 2500,
  defaultSpeed: 1,
  defaultDelay: 800,
  theme: "crimson",
  showNotice: false,
  noticeText: "",
};

function countActiveKeys(keyPoolText) {
  const validPrefixes = ["webscrapingai", "scrapedo", "scraperapi", "zenrows"];
  return String(keyPoolText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .filter((line) => {
      const idx = line.indexOf(":");
      if (idx > 0) {
        const prefix = line.slice(0, idx).toLowerCase().trim();
        const apiKey = line.slice(idx + 1).trim();
        if (validPrefixes.includes(prefix)) return Boolean(apiKey);
      }
      return true;
    }).length;
}

export default async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  try {
    const store = getStore(STORE_NAME);
    const saved = (await store.get("settings", { type: "json" })) || {};
    const current = { ...DEFAULT_CONFIG, ...saved };

    // Public GET: returns ONLY safe site settings (NEVER exposes API keys or passcode to visitors)
    if (req.method === "GET") {
      return new Response(
        JSON.stringify({
          engineMode: current.engineMode,
          endpoint: current.endpoint,
          maxBatch: current.maxBatch,
          defaultSpeed: current.defaultSpeed,
          defaultDelay: current.defaultDelay,
          theme: current.theme,
          showNotice: current.showNotice,
          noticeText: current.noticeText,
          activeKeyCount: countActiveKeys(current.keyPool),
        }),
        { status: 200, headers: CORS_HEADERS }
      );
    }

    // Authenticated POST: requires admin passcode to unlock or save global settings
    if (req.method === "POST") {
      const body = await req.json();
      const enteredPasscode = String(body.passcode || "").trim();
      const storedPasscode = String(current.passcode || "emran").trim();

      if (enteredPasscode !== storedPasscode) {
        return new Response(
          JSON.stringify({ ok: false, error: "Invalid admin passcode" }),
          { status: 401, headers: CORS_HEADERS }
        );
      }

      // Action 1: Unlock Admin Panel from any PC and load full cloud config
      if (body.action === "unlock") {
        const safeAdminConfig = { ...current };
        delete safeAdminConfig.passcode;
        return new Response(
          JSON.stringify({
            ok: true,
            config: safeAdminConfig,
            activeKeyCount: countActiveKeys(current.keyPool),
          }),
          { status: 200, headers: CORS_HEADERS }
        );
      }

      // Action 2: Save global settings & API key pool to Netlify Blobs for ALL users
      if (body.action === "save") {
        const incoming = body.config || {};
        const trimmedNewPass = typeof body.newPasscode === "string" ? body.newPasscode.trim() : "";
        const rawSpeed = Number(incoming.defaultSpeed);
        const rawDelay = Number(incoming.defaultDelay);
        const updated = {
          passcode: trimmedNewPass.length >= 3 ? trimmedNewPass : storedPasscode,
          engineMode: incoming.engineMode || current.engineMode,
          endpoint: incoming.endpoint || "/.netlify/functions/check",
          keyPool: typeof incoming.keyPool === "string" ? incoming.keyPool.trim() : current.keyPool,
          autoFallback: incoming.autoFallback !== undefined ? Boolean(incoming.autoFallback) : current.autoFallback,
          proxyPool: typeof incoming.proxyPool === "string" ? incoming.proxyPool.trim() : current.proxyPool,
          cookies: typeof incoming.cookies === "string" ? incoming.cookies.trim() : current.cookies,
          maxBatch: Math.min(10000, Math.max(100, Number(incoming.maxBatch) || 2500)),
          defaultSpeed: Number.isFinite(rawSpeed) && rawSpeed > 0 ? rawSpeed : current.defaultSpeed,
          defaultDelay: Number.isFinite(rawDelay) && rawDelay >= 0 ? rawDelay : current.defaultDelay,
          theme: incoming.theme || current.theme,
          showNotice: Boolean(incoming.showNotice),
          noticeText: String(incoming.noticeText || "").trim(),
        };

        await store.setJSON("settings", updated);
        return new Response(
          JSON.stringify({
            ok: true,
            activeKeyCount: countActiveKeys(updated.keyPool),
          }),
          { status: 200, headers: CORS_HEADERS }
        );
      }

      return new Response(JSON.stringify({ error: "Unknown action" }), {
        status: 400,
        headers: CORS_HEADERS,
      });
    }

    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405,
      headers: CORS_HEADERS,
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ error: "Global config sync failed", details: err.message }),
      { status: 500, headers: CORS_HEADERS }
    );
  }
};
