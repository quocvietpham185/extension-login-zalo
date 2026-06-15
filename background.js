/**
 * Zalo QR Login Extension — Background Service Worker
 *
 * Responsibilities:
 * 1. Listen for messages from content script (QR captured, login detected)
 * 2. Extract cookies from Zalo domains via chrome.cookies API
 * 3. Send session data to backend API
 * 4. Manage extension state (tab tracking, polling)
 */

// ─── State ───────────────────────────────────────────────────────────
let zaloTabId = null;
let loginStatus = "idle"; // idle | opening | waiting_scan | confirmed | error
let lastQrDataUrl = "";
let pollIntervalId = null;
let syncInProgress = false;
// ─── Helpers ─────────────────────────────────────────────────────────
// ─── SW State Persistence ─────────────────────────────────────────
async function loadState() {
  const s = await chrome.storage.session.get(['loginStatus', 'lastQrDataUrl', 'zaloTabId']);
  loginStatus = s.loginStatus || 'idle';
  lastQrDataUrl = s.lastQrDataUrl || '';
  zaloTabId = s.zaloTabId ? Number(s.zaloTabId) : null;
}

async function persistState() {
  await chrome.storage.session.set({ loginStatus, lastQrDataUrl, zaloTabId });
}

// Khởi động SW → load lại state
loadState();

async function getSettings() {
  const result = await chrome.storage.local.get([
    "backendUrl",
    "apiKey",
    "userId",
  ]);
  return {
    backendUrl: (result.backendUrl || "http://localhost:8000").replace(
      /\/+$/,
      ""
    ),
    apiKey: result.apiKey || "",
    userId: result.userId || "default",
  };
}

function broadcastState(extra = {}) {
  const msg = { type: 'STATE_UPDATE', loginStatus, qrDataUrl: lastQrDataUrl, zaloTabId, ...extra };
  chrome.runtime.sendMessage(msg).catch(() => {});
  persistState(); // đồng bộ mỗi lần state đổi
}

// ─── Cookie Extraction ──────────────────────────────────────────────

async function extractZaloCookies() {
  const domains = [".zalo.me", "zalo.me", "chat.zalo.me", ".zaloapp.com", "zaloapp.com"];
  const allCookies = [];
  const seen = new Set();

  for (const domain of domains) {
    try {
      const cookies = await chrome.cookies.getAll({ domain });
      for (const c of cookies) {
        const key = `${c.name}||${c.domain}||${c.path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        allCookies.push({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path || "/",
          httpOnly: c.httpOnly || false,
          secure: c.secure || false,
          sameSite: c.sameSite || "unspecified",
          expirationDate: c.expirationDate || null,
        });
      }
    } catch (e) {
      console.warn(`Cookie extraction error for ${domain}:`, e);
    }
  }

  return allCookies;
}

function cookiesToZcaFormat(cookies) {
  // Convert to zca-js style cookie format for backend compatibility
  const zcaCookies = cookies.map((c) => ({
    key: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    httpOnly: c.httpOnly,
    secure: c.secure,
    sameSite: c.sameSite === "unspecified" ? "none" : c.sameSite,
    ...(c.expirationDate ? { expires: c.expirationDate } : {}),
  }));

  return JSON.stringify({ cookies: zcaCookies });
}

async function waitForCookies(maxRetries = 6, interval = 800) {
  for (let i = 0; i < maxRetries; i++) {
    const cookies = await waitForCookies(3, 500);
    const hasAuthCookie = cookies.some(c =>
      ['zpw_sek', 'zpsid', 'app.zalo.me', '_zlang'].includes(c.name)
    );
    if (hasAuthCookie && cookies.length > 3) return cookies;
    await new Promise(r => setTimeout(r, interval));
  }
  // fallback: trả về bất cứ gì có
  const fallback = await extractZaloCookies();
  if (fallback.length === 0) throw new Error('No Zalo cookies found after login');
  return fallback;
}
// ─── Backend Communication ───────────────────────────────────────────

async function sendSessionToBackend(cookies) {
  const { backendUrl, apiKey, userId } = await getSettings();

  const cookieStr = cookiesToZcaFormat(cookies);

  // Try the import-session endpoint first
  const url = `${backendUrl}/api/zalo/auth/import-session`;
  const body = {
    user_id: userId,
    cookies: cookieStr,
    source: "extension",
    user_agent: navigator.userAgent,
  };

  console.log(`[Zalo Ext] Sending session to ${url} for user=${userId}`);

  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-API-Key": apiKey,
      "X-User-ID": userId,
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`Backend responded ${resp.status}: ${text}`);
  }

  return await resp.json();
}

// ─── Tab / Content Script Management ─────────────────────────────────

async function openZaloTab() {
  loginStatus = "opening";
  lastQrDataUrl = "";
  broadcastState();

  // Check if there's an existing Zalo tab (either chat.zalo.me or the id.zalo.me login page)
  const tabs = await chrome.tabs.query({
    url: ["https://chat.zalo.me/*", "https://*.zalo.me/*"]
  });

  if (tabs.length > 0) {
    zaloTabId = tabs[0].id;
    await chrome.tabs.update(zaloTabId, { active: true });
    // Reload to guarantee content script injection
    await chrome.tabs.reload(zaloTabId);
    console.log("[Zalo Ext] Found and reloaded existing Zalo tab:", zaloTabId);
  } else {
    const tab = await chrome.tabs.create({
      url: "https://chat.zalo.me/",
      active: true,
    });
    zaloTabId = tab.id;
    console.log("[Zalo Ext] Created new Zalo tab:", zaloTabId);
  }

  loginStatus = "waiting_scan";
  broadcastState();
  startPolling();
}

function startPolling() {
  stopPolling();
  pollIntervalId = setInterval(async () => {
    if (!zaloTabId) return;
    try {
      // Ask content script for status
      const response = await chrome.tabs.sendMessage(zaloTabId, {
        type: "CHECK_STATUS",
      });
      if (response) {
        handleContentResponse(response);
      }
    } catch (e) {
      // Tab might have navigated away or content script not ready
      console.debug("[Zalo Ext] Poll error:", e.message);
    }
  }, 2000);
}

function stopPolling() {
  if (pollIntervalId) {
    clearInterval(pollIntervalId);
    pollIntervalId = null;
  }
}

async function handleContentResponse(response) {
  if (loginStatus === 'confirmed' || syncInProgress) return;

  if (response.qrDataUrl && response.qrDataUrl !== lastQrDataUrl) {
    lastQrDataUrl = response.qrDataUrl;
    loginStatus = 'waiting_scan';
    broadcastState();
  }

  if (response.loginStatus === 'confirmed') {
    syncInProgress = true;
    loginStatus = 'confirmed';
    lastQrDataUrl = '';
    stopPolling();
    broadcastState({ message: 'Login detected! Extracting cookies...' });

    try {
      const cookies = await waitForCookies();
      console.log(`[Zalo Ext] Extracted ${cookies.length} cookies`);
      const result = await sendSessionToBackend(cookies);
      broadcastState({ message: `✅ Session synced! ${result.message || 'OK'}`, backendResult: result });
    } catch (e) {
      console.error('[Zalo Ext] Session sync error:', e);
      loginStatus = 'error';
      syncInProgress = false;
      broadcastState({ message: `❌ Sync error: ${e.message}`, error: e.message });
    }
  }

  if (response.loginStatus === 'qr_expired') {
    loginStatus = 'qr_expired';
    lastQrDataUrl = '';
    broadcastState({ message: 'QR đã hết hạn, đang refresh...' });
  }
}

// ─── Message Listener ────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      switch (msg.type) {
        case "OPEN_ZALO": {
          await openZaloTab();
          sendResponse({ ok: true });
          break;
        }

        case "GET_STATE": {
          sendResponse({
            loginStatus,
            qrDataUrl: lastQrDataUrl,
            zaloTabId,
          });
          break;
        }

        case "QR_CAPTURED": {
          // From content script
          if (loginStatus === "confirmed") {
            sendResponse({ ok: true });
            break;
          }
          if (msg.qrDataUrl) {
            lastQrDataUrl = msg.qrDataUrl;
            loginStatus = "waiting_scan";
            broadcastState();
          }
          sendResponse({ ok: true });
          break;
        }

        case "LOGIN_DETECTED": {
          // From content script
          if (loginStatus === "confirmed") {
            sendResponse({ ok: true });
            break;
          }
          await handleContentResponse({
            loginStatus: "confirmed",
          });
          sendResponse({ ok: true });
          break;
        }

        case "QR_EXPIRED": {
          if (loginStatus === "confirmed") {
            sendResponse({ ok: true });
            break;
          }
          loginStatus = "qr_expired";
          lastQrDataUrl = "";
          broadcastState({ message: "QR hết hạn" });
          sendResponse({ ok: true });
          break;
        }

        case "MANUAL_SYNC": {
          // Manual cookie extraction and sync
          loginStatus = "confirmed";
          stopPolling();
          broadcastState({ message: "Extracting cookies..." });
          try {
            const cookies = await extractZaloCookies();
            if (cookies.length === 0) {
              throw new Error("No Zalo cookies found");
            }
            const result = await sendSessionToBackend(cookies);
            broadcastState({
              message: `✅ Synced ${cookies.length} cookies!`,
              backendResult: result,
            });
            sendResponse({ ok: true, result });
          } catch (e) {
            broadcastState({
              message: `❌ Error: ${e.message}`,
              error: e.message,
            });
            sendResponse({ ok: false, error: e.message });
          }
          break;
        }

        case "SAVE_SETTINGS": {
          await chrome.storage.local.set({
            backendUrl: msg.backendUrl,
            apiKey: msg.apiKey,
            userId: msg.userId,
          });
          sendResponse({ ok: true });
          break;
        }

        case 'RESET': {
          loginStatus = 'idle';
          lastQrDataUrl = '';
          zaloTabId = null;
          syncInProgress = false;
          stopPolling();
          broadcastState();
          sendResponse({ ok: true });
          break;
        }

        default:
          sendResponse({ ok: false, error: "Unknown message type" });
      }
    } catch (e) {
      console.error("[Zalo Ext] Message handler error:", e);
      sendResponse({ ok: false, error: e.message });
    }
  })();
  return true; // keep message channel open for async response
});

// ─── Tab Close Listener ──────────────────────────────────────────────

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === zaloTabId) {
    zaloTabId = null;
    if (loginStatus !== "confirmed") {
      loginStatus = "idle";
      lastQrDataUrl = "";
      stopPolling();
      broadcastState({ message: "Zalo tab closed" });
    }
  }
});

console.log("[Zalo QR Login Extension] Service worker started");
