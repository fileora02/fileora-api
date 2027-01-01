// ============================================================
// FILEORA WORKER — UPDATED SECURE UPLOAD + DOWNLOAD
// Based on the latest FILEORA_WORKER_PRIVATE_OFFER_CURRENCY_FIXED.js
// Preserves existing payments, private-offer checkout, wallets,
// withdrawals, admin transfers, and other existing API routes.
// ============================================================

// ============================================================
// FILEORA API — REPLACEMENT CLOUDFLARE WORKER
// Firebase REST + Cloudinary + Paystack
//
// Core features:
// - Firebase-authenticated API
// - USD/KES Paystack checkout
// - 15% platform commission / 85% seller earnings
// - One USD-denominated seller wallet; platform wallet retains separate USD/KES balances
// - Idempotent commission credits and historical reconciliation
// - Seller withdrawals, seller cancellation, guarded admin transitions and audit history
// - Seller payout recipient currency/active-state verification
// - Seller withdrawals and admin platform payouts
// - Paystack webhook settlement, failure and reversal handling
// - Product download and verified review endpoints
// - Admin Paystack transfer verification/reconciliation endpoints
// - Safe Paystack transfer error diagnostics (HTTP status + provider message)
//
// Admin transfer recovery:
// GET  /api/admin/transfers/checking
// POST /api/admin/transfers/reconcile  body: {} or {"references":[...]}
//
// Required Worker secrets:
// FIREBASE_SERVICE_ACCOUNT       Full Firebase service-account JSON
// FIREBASE_DATABASE_URL          https://fileora-7bf62-default-rtdb.europe-west1.firebasedatabase.app
// FIREBASE_WEB_API_KEY           Firebase Web API key
// PAYSTACK_SECRET_KEY            Paystack secret key
// CLOUDINARY_API_KEY             Cloudinary API key
// CLOUDINARY_API_SECRET          Cloudinary API secret
// PLATFORM_PAYOUT_RECIPIENT_USD  Paystack recipient code for USD payouts
// PLATFORM_PAYOUT_RECIPIENT_KES  Paystack recipient code for KES payouts
//
// Cloudinary cloud name is configured below.
// ============================================================

const CONFIG = {
  APP_NAME: "FILEORA",
  ADMIN_EMAIL: "fileorasupprt@gmail.com",
  COMMISSION_PERCENT: 15,
  SELLER_PERCENT: 85,
  MIN_WITHDRAWAL_CENTS: 200,
  MAX_BODY_SIZE: 1024 * 1024,
  MAX_UPLOAD_BODY_SIZE: 100 * 1024 * 1024,
  MAX_SELLER_FILE_SIZE: 5 * 1024 * 1024,
  DOWNLOAD_LINK_SECONDS: 600,
  FIREBASE_PROJECT_ID: "fileora-7bf62",
  CLOUDINARY_CLOUD: "gantywfj",
  CLOUDINARY_FOLDER: "fileora/downloads",
  PAYSTACK_CALLBACK: "https://fileora-api.brianyt945.workers.dev/payment/callback",
  FX_URL: "https://open.er-api.com/v6/latest/USD",
  FX_MAX_AGE_MS: 24 * 60 * 60 * 1000
};

let fxCache = { rate: 0, at: 0 };
let firebaseTokenCache = { token: "", exp: 0 };

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details || null;
  }
}

export default {
  async fetch(request, env) {
    const cors = corsHeaders(request);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      validateEnvironment(env);
      const url = new URL(request.url);
      const path = url.pathname;
      const method = request.method.toUpperCase();

      if (method === "GET" && (path === "/" || path === "/health")) {
        return response({ ok: true, app: CONFIG.APP_NAME, status: "healthy" }, 200, cors);
      }

      if (method === "POST" && path === "/paystack/webhook") {
        requirePaystack(env);
        const raw = await request.text();
        const signature = request.headers.get("x-paystack-signature") || "";
        if (!await verifyPaystackSignature(env.PAYSTACK_SECRET_KEY, raw, signature)) {
          throw new HttpError(401, "Invalid Paystack webhook signature.");
        }
        const event = JSON.parse(raw || "{}");
        await handlePaystackWebhook(env, event);
        return response({ received: true }, 200, cors);
      }

      if (method === "GET" && path === "/payment/callback") {
        const reference = url.searchParams.get("reference") || url.searchParams.get("trxref");
        if (!reference) throw new HttpError(400, "Missing payment reference.");
        const result = await verifyAndCompletePayment(env, reference, null);
        return response({ ok: true, payment: result }, 200, cors);
      }

      const user = await authenticate(request, env);

      if (method === "GET" && path === "/api/me") {
        return response({ uid: user.uid, email: user.email }, 200, cors);
      }

      if (method === "GET" && path === "/api/exchange-rate") {
        return response({ base: "USD", quote: "KES", rate: await getUsdKesRate(), cachedAt: fxCache.at }, 200, cors);
      }

      if (method === "POST" && path === "/api/payments/initialize") {
        const body = await readBody(request);
        const result = await initializePayment(env, user, body);
        return response(result, 200, cors);
      }

      if (method === "POST" && path === "/api/payments/verify") {
        const body = await readBody(request);
        if (!body.reference) throw new HttpError(400, "Payment reference is required.");
        const payment = await firebaseGet(env, "payments/" + cleanId(body.reference));
        if (!payment || payment.buyerUid !== user.uid) throw new HttpError(404, "Payment not found.");
        return response(await verifyAndCompletePayment(env, body.reference, user), 200, cors);
      }

      // Private custom-offer checkout. Amount and currency are read from the
      // saved offer, never trusted from the Android client.
      if (method === "POST" && path === "/api/private-offers/payments/initialize") {
        const body = await readBody(request);
        return response(await initializePrivateOfferPayment(env, user, body), 200, cors);
      }

      if (method === "POST" && path === "/api/private-offers/payments/verify") {
        const body = await readBody(request);
        const reference = cleanId(body.reference);
        if (!reference) throw new HttpError(400, "Payment reference is required.");
        const payment = await firebaseGet(env, "payments/" + reference);
        if (!payment || payment.buyerUid !== user.uid || payment.type !== "private_offer") {
          throw new HttpError(404, "Private-offer payment not found.");
        }
        return response(await verifyAndCompletePrivateOfferPayment(env, reference, user), 200, cors);
      }

      if (method === "POST" && path === "/api/files/upload") {
        const body = await readUploadBody(request, CONFIG.MAX_UPLOAD_BODY_SIZE);
        const uploaded = await uploadFile(env, user, body);
        return response({ success: true, file: uploaded }, 200, cors);
      }

      if (method === "GET" && path === "/api/seller/orders") {
        return response(await getSellerOrders(env, user.uid), 200, cors);
      }

      if (path === "/api/seller/payout-recipient" && method === "GET") {
        return response(await firebaseGet(env, "payoutRecipients/" + user.uid) || {}, 200, cors);
      }

      if (path === "/api/seller/payout-recipient" && method === "POST") {
        const body = await readBody(request);
        return response(await saveSellerRecipient(env, user, body), 200, cors);
      }

      if (path === "/api/seller/earnings" && method === "GET") {
        return response(await getSellerEarnings(env, user.uid), 200, cors);
      }

      if (path === "/api/withdrawals" && method === "POST") {
        const body = await readBody(request);
        return response(await requestSellerWithdrawal(env, user, body), 200, cors);
      }

      if (path === "/api/withdrawals/cancel" && method === "POST") {
        const body = await readBody(request);
        return response(await cancelSellerWithdrawal(env, user, body), 200, cors);
      }

      if (path === "/api/downloads/file" && method === "GET") {
        const productId = cleanId(url.searchParams.get("productId"));
        const fileIndex = Number(url.searchParams.get("fileIndex") || 0);
        if (!productId || !Number.isInteger(fileIndex) || fileIndex < 0) {
          throw new HttpError(400, "Invalid product or file index.");
        }
        return await downloadProductFile(request, env, user, productId, fileIndex, cors);
      }

      if (path === "/api/reviews" && method === "GET") {
        const productId = cleanId(url.searchParams.get("productId"));
        if (!productId) throw new HttpError(400, "Product ID is required.");
        return response(await getReviews(env, user, productId), 200, cors);
      }

      if (path === "/api/reviews" && method === "POST") {
        const body = await readBody(request);
        return response(await submitReview(env, user, body), 200, cors);
      }

      if (path === "/api/reviews" && method === "PUT") {
        const body = await readBody(request);
        return response(await editReview(env, user, body), 200, cors);
      }

      if (path === "/api/reviews" && method === "DELETE") {
        const productId = cleanId(url.searchParams.get("productId"));
        if (!productId) throw new HttpError(400, "Product ID is required.");
        return response(await deleteReview(env, user, productId), 200, cors);
      }

      if (path === "/api/admin/withdrawals" && method === "GET") {
        await requireAdmin(user);
        return response(await listAdminWithdrawals(env), 200, cors);
      }

      if (path === "/api/admin/sellers" && method === "GET") {
        await requireAdmin(user);
        return response(await listAdminSellers(env), 200, cors);
      }

      if (path === "/api/admin/activity" && method === "GET") {
        await requireAdmin(user);
        return response(await listAdminActivity(env, url.searchParams.get("limit")), 200, cors);
      }

      if (path === "/api/admin/withdrawal" && method === "POST") {
        await requireAdmin(user);
        const body = await readBody(request);
        return response(await adminUpdateWithdrawal(env, body), 200, cors);
      }

      if (path === "/api/admin/withdrawals/bulk" && method === "POST") {
        await requireAdmin(user);
        const body = await readBody(request);
        return response(await processBulkSellerWithdrawals(env, body), 200, cors);
      }

      if (path === "/api/admin/transfers/checking" && method === "GET") {
        await requireAdmin(user);
        return response(await listCheckingTransfers(env), 200, cors);
      }

      if (path === "/api/admin/transfers/reconcile" && method === "POST") {
        await requireAdmin(user);
        const body = await readBody(request);
        return response(await reconcileCheckingTransfers(env, body), 200, cors);
      }

      if (path === "/api/admin/platform/earnings" && method === "GET") {
        await requireAdmin(user);
        return response(await getPlatformEarnings(env), 200, cors);
      }

      if (path === "/api/admin/platform/reconcile" && method === "POST") {
        await requireAdmin(user);
        const body = await readBody(request);
        return response(await reconcilePlatformCommissions(env, body), 200, cors);
      }

      if (path === "/api/admin/platform/payout" && method === "POST") {
        await requireAdmin(user);
        const body = await readBody(request);
        return response(await createPlatformPayout(env, body), 200, cors);
      }

      if (path === "/api/admin/platform/payouts" && method === "GET") {
        await requireAdmin(user);
        return response(await listPlatformPayouts(env), 200, cors);
      }

      throw new HttpError(404, "Endpoint not found.");
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      return response({
        ok: false,
        error: error.message || "Internal server error.",
        details: error instanceof HttpError ? error.details : null
      }, status, cors);
    }
  }
};

// ------------------------- HTTP / CORS -------------------------

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "*";
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Authorization,Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function response(data, status, cors) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store"
    }, cors || {})
  });
}

function validateEnvironment(env) {
  const required = ["FIREBASE_SERVICE_ACCOUNT", "FIREBASE_DATABASE_URL", "FIREBASE_WEB_API_KEY"];
  for (const key of required) {
    if (!env[key]) throw new HttpError(500, "Worker configuration missing: " + key);
  }
}

function requirePaystack(env) {
  if (!env.PAYSTACK_SECRET_KEY || !String(env.PAYSTACK_SECRET_KEY).trim()) {
    throw new HttpError(503, "Paystack is not configured. Free products, uploads, downloads and reviews can still work.");
  }
}

async function readUploadBody(request, maxSize) {
  const limit = Number(maxSize) > 0 ? Number(maxSize) : CONFIG.MAX_UPLOAD_BODY_SIZE;
  const contentType = String(request.headers.get("Content-Type") || "").toLowerCase();

  if (contentType.indexOf("multipart/form-data") >= 0) {
    let form;
    try {
      form = await request.formData();
    } catch (_) {
      throw new HttpError(400, "Invalid multipart upload body.");
    }

    const file = form.get("file") || form.get("upload") || form.get("data");
    if (!file || typeof file.arrayBuffer !== "function") {
      throw new HttpError(400, "Upload file is missing.");
    }
    if (Number(file.size || 0) <= 0) {
      throw new HttpError(400, "The selected file is empty.");
    }
    if (Number(file.size || 0) > limit) {
      throw new HttpError(413, "Upload request is too large.");
    }

    return {
      productId: String(form.get("productId") || form.get("requestId") || ""),
      fileName: String(form.get("displayName") || form.get("fileName") || file.name || "file"),
      bytes: new Uint8Array(await file.arrayBuffer())
    };
  }

  // Backward compatibility for older clients that send JSON dataUrl uploads.
  const raw = await request.text();
  if (raw.length > limit * 1.5) {
    throw new HttpError(413, "Upload request is too large.");
  }
  let body;
  try {
    body = raw ? JSON.parse(raw) : {};
  } catch (_) {
    throw new HttpError(400, "Invalid upload body. Send multipart/form-data with a file.");
  }
  const dataUrl = String(body.dataUrl || "");
  if (dataUrl.startsWith("data:")) {
    body.bytes = dataUrlToBytes(dataUrl);
  }
  if (!body.productId && body.requestId) body.productId = body.requestId;
  return body;
}

async function readBody(request, maxSize) {
  const textBody = await request.text();
  const limit = Number(maxSize) > 0 ? Number(maxSize) : CONFIG.MAX_BODY_SIZE;
  if (textBody.length > limit) throw new HttpError(413, "Request body is too large.");
  try { return textBody ? JSON.parse(textBody) : {}; }
  catch (_) { throw new HttpError(400, "Invalid JSON request body."); }
}

function cleanId(value) {
  const s = String(value || "").trim();
  if (!s || s.length > 180 || /[.#$[\]\/]/.test(s)) return "";
  return s;
}

function safeInteger(value, name) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 0) throw new HttpError(400, "Invalid " + name + ".");
  return n;
}

function currencyCode(value) {
  const c = String(value || "").toUpperCase();
  if (c !== "USD" && c !== "KES") throw new HttpError(400, "Currency must be USD or KES.");
  return c;
}

function now() { return Date.now(); }
function centsFromAmount(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new HttpError(400, "Amount must be greater than zero.");
  return Math.round(n * 100);
}

// ------------------------- Firebase auth / REST -------------------------

async function authenticate(request, env) {
  const header = request.headers.get("Authorization") || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) throw new HttpError(401, "Firebase ID token is required.");

  const token = match[1];
  const verifyUrl = "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + encodeURIComponent(env.FIREBASE_WEB_API_KEY);
  const result = await fetch(verifyUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ idToken: token })
  });
  const data = await result.json().catch(() => ({}));
  const account = data.users && data.users[0];
  if (!result.ok || !account || !account.localId) throw new HttpError(401, "Invalid or expired Firebase session.");
  return { uid: account.localId, email: String(account.email || "").toLowerCase(), token };
}

async function requireAdmin(user) {
  if (String(user.email || "").toLowerCase() !== CONFIG.ADMIN_EMAIL.toLowerCase()) {
    throw new HttpError(403, "Administrator access required.");
  }
}

async function getFirebaseAccessToken(env) {
  if (firebaseTokenCache.token && firebaseTokenCache.exp > now() + 60000) return firebaseTokenCache.token;
  let sa;
  try { sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT); }
  catch (_) { throw new HttpError(500, "FIREBASE_SERVICE_ACCOUNT is not valid JSON."); }
  const issued = Math.floor(now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64Url(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email",
    aud: "https://oauth2.googleapis.com/token",
    iat: issued,
    exp: issued + 3600
  }));
  const unsigned = header + "." + claim;
  const key = await importPrivateKey(sa.private_key);
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const assertion = unsigned + "." + bytesToBase64Url(new Uint8Array(signature));
  const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + encodeURIComponent(assertion)
  });
  const tokenData = await tokenResponse.json().catch(() => ({}));
  if (!tokenResponse.ok || !tokenData.access_token) throw new HttpError(502, "Could not authenticate with Firebase.");
  firebaseTokenCache = { token: tokenData.access_token, exp: now() + Number(tokenData.expires_in || 3600) * 1000 };
  return firebaseTokenCache.token;
}

async function importPrivateKey(pem) {
  const clean = String(pem || "").replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "");
  const binary = Uint8Array.from(atob(clean), c => c.charCodeAt(0));
  return crypto.subtle.importKey("pkcs8", binary, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

function firebaseUrl(env, path) {
  const base = String(env.FIREBASE_DATABASE_URL).replace(/\/+$/, "");
  return base + "/" + path.replace(/^\/+/, "") + ".json";
}

async function firebaseRequest(env, path, method, body, extraHeaders) {
  const token = await getFirebaseAccessToken(env);
  const headers = Object.assign({ "Authorization": "Bearer " + token, "Content-Type": "application/json" }, extraHeaders || {});
  const res = await fetch(firebaseUrl(env, path), {
    method: method || "GET",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const textBody = await res.text();
  let data = null;
  try { data = textBody ? JSON.parse(textBody) : null; } catch (_) { data = textBody; }
  if (!res.ok) throw new HttpError(502, "Firebase request failed.", { status: res.status, response: data });
  return { data, headers: res.headers };
}

async function firebaseGet(env, path) {
  return (await firebaseRequest(env, path, "GET")).data;
}
async function firebasePut(env, path, value) {
  return (await firebaseRequest(env, path, "PUT", value)).data;
}
async function firebasePatch(env, path, value) {
  return (await firebaseRequest(env, path, "PATCH", value)).data;
}
async function firebaseDelete(env, path) {
  return (await firebaseRequest(env, path, "DELETE")).data;
}
async function firebaseGetWithEtag(env, path) {
  const result = await firebaseRequest(env, path, "GET", undefined, { "X-Firebase-ETag": "true" });
  return { value: result.data, etag: result.headers.get("ETag") || "null_etag" };
}
async function firebaseConditionalPut(env, path, value, etag) {
  const result = await firebaseRequest(env, path, "PUT", value, { "if-match": etag });
  return result.data;
}

async function updateWalletOnce(env, uid, operationId, currency, change) {
  const path = "sellerWallets/" + uid;
  for (let attempt = 0; attempt < 8; attempt++) {
    const snap = await firebaseGetWithEtag(env, path);
    const wallet = snap.value || {};
    const processed = wallet.processedOperations || {};
    if (processed[operationId]) return wallet;

    // Seller wallet is always USD. Convert any legacy KES balances once.
    const rate = await getUsdKesRate();
    const legacyAvailable = Math.round(Number(wallet.availableKesCents || 0) / rate);
    const legacyReserved = Math.round(Number(wallet.reservedKesCents || 0) / rate);
    const legacyPaid = Math.round(Number(wallet.paidKesCents || 0) / rate);
    const next = Object.assign({}, wallet, {
      availableUsdCents: Number(wallet.availableUsdCents || 0) + legacyAvailable,
      reservedUsdCents: Number(wallet.reservedUsdCents || 0) + legacyReserved,
      paidUsdCents: Number(wallet.paidUsdCents || 0) + legacyPaid,
      availableKesCents: 0, reservedKesCents: 0, paidKesCents: 0,
      walletCurrency: "USD",
      processedOperations: Object.assign({}, processed),
      updatedAt: now()
    });
    for (const key of ["availableUsdCents", "reservedUsdCents", "paidUsdCents"]) {
      next[key] += Number(change[key] || 0);
      if (!Number.isSafeInteger(next[key]) || next[key] < 0) throw new HttpError(409, "Seller wallet balance conflict.");
    }
    next.processedOperations[operationId] = now();
    try {
      await firebaseConditionalPut(env, path, next, snap.etag);
      return next;
    } catch (e) {
      if (!(e instanceof HttpError) || !e.details || e.details.status !== 412) throw e;
    }
  }
  throw new HttpError(409, "Seller wallet is busy. Please retry.");
}

async function updatePlatformWalletOnce(env, operationId, currency, change) {
  const path = "platformWallet";
  const suffix = currency === "USD" ? "UsdCents" : "KesCents";
  for (let attempt = 0; attempt < 10; attempt++) {
    const snap = await firebaseGetWithEtag(env, path);
    const wallet = snap.value || {};
    const processed = wallet.processedOperations || {};
    if (processed[operationId]) return wallet;
    const next = {
      availableUsdCents: Number(wallet.availableUsdCents || 0),
      reservedUsdCents: Number(wallet.reservedUsdCents || 0),
      paidUsdCents: Number(wallet.paidUsdCents || 0),
      availableKesCents: Number(wallet.availableKesCents || 0),
      reservedKesCents: Number(wallet.reservedKesCents || 0),
      paidKesCents: Number(wallet.paidKesCents || 0),
      processedOperations: Object.assign({}, processed),
      updatedAt: now()
    };
    for (const key of ["available" + suffix, "reserved" + suffix, "paid" + suffix]) {
      next[key] += Number(change[key] || 0);
      if (!Number.isSafeInteger(next[key]) || next[key] < 0) throw new HttpError(409, "Platform wallet balance conflict.");
    }
    next.processedOperations[operationId] = now();
    try {
      await firebaseConditionalPut(env, path, next, snap.etag);
      return next;
    } catch (e) {
      if (!(e instanceof HttpError) || !e.details || e.details.status !== 412) throw e;
    }
  }
  throw new HttpError(409, "Platform wallet is busy. Please retry.");
}

// ------------------------- Exchange rate / Paystack -------------------------

async function getUsdKesRate() {
  if (fxCache.rate > 0 && now() - fxCache.at < CONFIG.FX_MAX_AGE_MS) return fxCache.rate;
  const res = await fetch(CONFIG.FX_URL);
  const data = await res.json().catch(() => ({}));
  const rate = Number(data && data.rates && data.rates.KES);
  if (!res.ok || !Number.isFinite(rate) || rate <= 0) {
    if (fxCache.rate > 0) return fxCache.rate;
    throw new HttpError(502, "Exchange rate is temporarily unavailable.");
  }
  fxCache = { rate, at: now() };
  return rate;
}

async function paystackRequest(env, endpoint, method, body) {
  requirePaystack(env);
  const res = await fetch("https://api.paystack.co" + endpoint, {
    method: method || "GET",
    headers: {
      "Authorization": "Bearer " + env.PAYSTACK_SECRET_KEY,
      "Content-Type": "application/json"
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.status === false) {
    throw new HttpError(502, "Paystack request failed.", { status: res.status, message: data.message || "" });
  }
  return data.data || data;
}

async function verifyPaystackSignature(secret, raw, signature) {
  if (!signature) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-512" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(raw)));
  return bytesToHex(digest).toLowerCase() === signature.toLowerCase();
}

async function initializePayment(env, user, body) {
  const productId = cleanId(body.productId);
  if (!productId) throw new HttpError(400, "Product ID is required.");
  const product = await firebaseGet(env, "products/" + productId);
  if (!product || product.status === "deleted") throw new HttpError(404, "Product not found.");
  const sellerUid = cleanId(product.sellerUid);
  if (!sellerUid || sellerUid === user.uid) throw new HttpError(400, "You cannot purchase your own product.");
  const currency = currencyCode(body.currency || "USD");
  const mode = String(body.paymentMode || "card");
  const amount = Number(product.price || product.priceAmount || 0);
  if (!Number.isFinite(amount) || amount < 0) throw new HttpError(400, "Product price is invalid.");
  if (amount === 0) throw new HttpError(400, "This product is free; use the free download endpoint.");
  let amountCents = Math.round(amount * 100);
  let exchangeRate = null;
  if (currency === "KES") {
    exchangeRate = await getUsdKesRate();
    amountCents = Math.round(amount * exchangeRate * 100);
  }
  const reference = "FILEORA_" + user.uid.slice(0, 8) + "_" + now() + "_" + randomId(8);
  const payment = {
    reference, productId, buyerUid: user.uid, buyerEmail: user.email,
    sellerUid, sellerName: product.sellerName || "",
    productTitle: product.title || product.name || "",
    currency, amountCents, amount: amountCents / 100,
    baseCurrency: "USD", baseAmount: amount,
    exchangeRate, paymentMode: mode,
    commissionPercent: CONFIG.COMMISSION_PERCENT,
    sellerPercent: CONFIG.SELLER_PERCENT,
    status: "pending", createdAt: now()
  };
  await firebasePut(env, "payments/" + reference, payment);
  const init = await paystackRequest(env, "/transaction/initialize", "POST", {
    email: user.email,
    amount: amountCents,
    currency,
    reference,
    callback_url: CONFIG.PAYSTACK_CALLBACK,
    metadata: { productId, buyerUid: user.uid, sellerUid, app: CONFIG.APP_NAME, paymentMode: mode }
  });
  await firebasePatch(env, "payments/" + reference, {
    authorizationUrl: init.authorization_url,
    accessCode: init.access_code,
    paystackId: init.id || null
  });
  return { reference, authorizationUrl: init.authorization_url, accessCode: init.access_code, amount: amountCents / 100, currency };
}

async function initializePrivateOfferPayment(env, user, body) {
  const offerId = cleanId(body.offerId);
  if (!offerId) throw new HttpError(400, "Private offer ID is required.");

  const offer = await firebaseGet(env, "privateOffers/" + offerId);
  if (!offer) throw new HttpError(404, "Private offer not found.");
  if (String(offer.buyerUid || "") !== user.uid) throw new HttpError(403, "This offer does not belong to your account.");
  const sellerUid = cleanId(offer.sellerUid);
  if (!sellerUid || sellerUid === user.uid) throw new HttpError(400, "Invalid private-offer seller.");

  const status = String(offer.status || "").toLowerCase();
  if (status === "paid" || status === "accepted" || status === "completed") {
    const existingOrder = await firebaseGet(env, "privateOrders/" + offerId);
    if (existingOrder && existingOrder.status === "paid") {
      return { success: true, alreadyPaid: true, offerId, order: existingOrder };
    }
    throw new HttpError(409, "This private offer is no longer awaiting payment.");
  }
  if (status !== "pending_payment") throw new HttpError(409, "This private offer is not available for payment.");

  // Honour the currency explicitly selected in CheckoutActivity. The saved
  // offer currency is only the fallback when no valid selection was supplied.
  const savedCurrency = currencyCode(offer.currency || "USD");
  const requestedCurrency = String(body.currency || "").trim().toUpperCase();
  const currency = requestedCurrency === "KES" || requestedCurrency === "USD"
    ? requestedCurrency : savedCurrency;

  const savedAmount = Number(offer.amount);
  if (!Number.isFinite(savedAmount) || savedAmount <= 0 || savedAmount > 100000000) {
    throw new HttpError(400, "The saved private-offer amount is invalid.");
  }

  // Convert only when the buyer selects a currency different from the one
  // used when the offer was created. Keep the exchange rate on the payment
  // record so settlement and verification use the same rate.
  const exchangeRate = (savedCurrency === "KES" || currency === "KES")
    ? await getUsdKesRate() : 1;
  let selectedAmount = savedAmount;
  if (savedCurrency === "USD" && currency === "KES") {
    selectedAmount = savedAmount * exchangeRate;
  } else if (savedCurrency === "KES" && currency === "USD") {
    selectedAmount = savedAmount / exchangeRate;
  }

  const amountCents = Math.round(selectedAmount * 100);
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new HttpError(400, "Invalid private-offer amount.");
  }

  const reference = "FILEORA_PO_" + user.uid.slice(0, 8) + "_" + now() + "_" + randomId(8);
  const payment = {
    type: "private_offer", reference, offerId,
    buyerUid: user.uid, buyerEmail: user.email, sellerUid,
    offerTitle: String(offer.title || "Private order").slice(0, 180),
    currency, amountCents, amount: amountCents / 100,
    exchangeRate: currency === "KES" ? exchangeRate : (savedCurrency === "KES" ? exchangeRate : 1),
    originalCurrency: savedCurrency,
    originalAmount: savedAmount,
    commissionPercent: CONFIG.COMMISSION_PERCENT,
    sellerPercent: CONFIG.SELLER_PERCENT,
    status: "pending", createdAt: now()
  };
  await firebasePut(env, "payments/" + reference, payment);

  // Both options use Paystack's hosted checkout. KES is restricted to the
  // mobile-money channel so the buyer can choose M-PESA there; USD uses card.
  const channels = currency === "KES" ? ["mobile_money"] : ["card"];
  const init = await paystackRequest(env, "/transaction/initialize", "POST", {
    email: user.email,
    amount: amountCents,
    currency,
    reference,
    callback_url: CONFIG.PAYSTACK_CALLBACK,
    channels,
    metadata: {
      app: CONFIG.APP_NAME,
      type: "private_offer",
      offerId,
      buyerUid: user.uid,
      sellerUid,
      selectedCurrency: currency
    }
  });
  if (!init.authorization_url) throw new HttpError(502, "Paystack did not return a checkout URL.");
  await firebasePatch(env, "payments/" + reference, {
    authorizationUrl: init.authorization_url,
    accessCode: init.access_code || null,
    paystackId: init.id || null
  });
  return {
    success: true,
    reference,
    offerId,
    authorizationUrl: init.authorization_url,
    accessCode: init.access_code || "",
    amount: amountCents / 100,
    currency,
    paymentType: currency === "KES" ? "mobile_money" : "card"
  };
}

function normalizePrivateOfferPhone(value) {
  let phone = String(value || "").replace(/[\\s()+-]/g, "");
  if (/^0[17][0-9]{8}$/.test(phone)) phone = "254" + phone.substring(1);
  if (!/^254[17][0-9]{8}$/.test(phone)) throw new HttpError(400, "Enter a valid Kenyan M-PESA number, for example 0712345678.");
  return "+" + phone;
}

async function verifyAndCompletePrivateOfferPayment(env, reference, user) {
  reference = cleanId(reference);
  if (!reference) throw new HttpError(400, "Invalid payment reference.");
  const payment = await firebaseGet(env, "payments/" + reference);
  if (!payment || payment.type !== "private_offer") throw new HttpError(404, "Private-offer payment not found.");
  if (user && payment.buyerUid !== user.uid) throw new HttpError(403, "This payment does not belong to you.");
  if (payment.status === "paid") return payment;

  const offerId = cleanId(payment.offerId);
  if (!offerId) throw new HttpError(409, "Payment is missing its offer reference.");
  const offer = await firebaseGet(env, "privateOffers/" + offerId);
  if (!offer || offer.buyerUid !== payment.buyerUid || offer.sellerUid !== payment.sellerUid) {
    throw new HttpError(409, "The saved private offer no longer matches this payment.");
  }

  const verified = await paystackRequest(env, "/transaction/verify/" + encodeURIComponent(reference), "GET");
  if (!verified || verified.status !== "success") throw new HttpError(402, "Payment has not been completed.");
  if (Number(verified.amount) !== Number(payment.amountCents) || String(verified.currency || "").toUpperCase() !== payment.currency) {
    throw new HttpError(409, "Paystack amount or currency does not match the private offer.");
  }
  if (String(verified.reference || "") !== reference) throw new HttpError(409, "Payment reference mismatch.");

  const gross = Number(payment.amountCents);
  const commission = Math.round(gross * CONFIG.COMMISSION_PERCENT / 100);
  const sellerNet = gross - commission;
  const paymentRate = payment.currency === "KES" ? Number(payment.exchangeRate || await getUsdKesRate()) : 1;
  if (!Number.isFinite(paymentRate) || paymentRate <= 0) throw new HttpError(502, "A valid exchange rate is unavailable for wallet settlement.");
  const grossUsdCents = payment.currency === "USD" ? gross : Math.round(gross / paymentRate);
  const commissionUsdCents = Math.round(grossUsdCents * CONFIG.COMMISSION_PERCENT / 100);
  const sellerNetUsdCents = grossUsdCents - commissionUsdCents;

  await updateWalletOnce(env, payment.sellerUid, "private_offer_sale_" + reference, "USD", {
    availableUsdCents: sellerNetUsdCents
  });
  await updatePlatformWalletOnce(env, "private_offer_commission_" + reference, payment.currency, {
    ["available" + (payment.currency === "USD" ? "UsdCents" : "KesCents")]: commission
  });

  const paidAt = now();
  const order = {
    orderId: offerId, offerId, requestId: offer.requestId || "",
    paymentReference: reference, buyerUid: payment.buyerUid, sellerUid: payment.sellerUid,
    title: offer.title || payment.offerTitle || "Private order",
    description: offer.description || "", amount: Number(payment.amountCents) / 100,
    amountCents: gross, currency: payment.currency,
    commissionCents: commission, sellerNetCents: sellerNet,
    grossUsdCents, commissionUsdCents, sellerNetUsdCents,
    deliveryTime: offer.deliveryTime || "", status: "paid",
    createdAt: offer.createdAt || payment.createdAt || paidAt, paidAt
  };

  // Idempotent wallet operations above prevent double credits on retries.
  await firebasePut(env, "privateOrders/" + offerId, order);
  await firebasePatch(env, "privateOffers/" + offerId, {
    status: "paid", paymentReference: reference, paidAt, orderId: offerId
  });
  await firebasePatch(env, "privateOffersByBuyer/" + payment.buyerUid + "/" + offerId, {
    status: "paid", paymentReference: reference, paidAt, orderId: offerId
  });
  await firebasePut(env, "platformEarnings/" + reference, {
    reference, type: "private_offer", offerId, buyerUid: payment.buyerUid,
    sellerUid: payment.sellerUid, currency: payment.currency,
    grossCents: gross, commissionCents: commission, sellerNetCents: sellerNet,
    grossUsdCents, commissionUsdCents, sellerNetUsdCents,
    walletExchangeRate: paymentRate, createdAt: payment.createdAt || paidAt, creditedAt: paidAt
  });
  await firebasePatch(env, "payments/" + reference, {
    status: "paid", paidAt, commissionCents: commission, sellerNetCents: sellerNet,
    grossUsdCents, commissionUsdCents, sellerNetUsdCents,
    walletExchangeRate: paymentRate, paystackTransactionId: verified.id || null
  });
  return Object.assign({}, payment, { status: "paid", paidAt, orderId: offerId,
    commissionCents: commission, sellerNetCents: sellerNet, grossUsdCents,
    commissionUsdCents, sellerNetUsdCents });
}

async function verifyAndCompletePayment(env, reference, user) {
  reference = cleanId(reference);
  if (!reference) throw new HttpError(400, "Invalid reference.");
  const payment = await firebaseGet(env, "payments/" + reference);
  if (!payment) throw new HttpError(404, "Payment not found.");
  if (user && payment.buyerUid !== user.uid) throw new HttpError(403, "This payment does not belong to you.");
  if (payment.type === "private_offer") return await verifyAndCompletePrivateOfferPayment(env, reference, user);
  if (payment.status === "paid") return payment;
  const verified = await paystackRequest(env, "/transaction/verify/" + encodeURIComponent(reference), "GET");
  if (!verified || verified.status !== "success") throw new HttpError(402, "Payment has not been completed.");
  if (Number(verified.amount) !== Number(payment.amountCents) || String(verified.currency).toUpperCase() !== payment.currency) {
    throw new HttpError(409, "Paystack amount or currency does not match the payment record.");
  }
  if (verified.reference !== reference) throw new HttpError(409, "Payment reference mismatch.");
  const gross = Number(payment.amountCents);
  const commission = Math.round(gross * CONFIG.COMMISSION_PERCENT / 100);
  const sellerNet = gross - commission;
  const paymentRate = payment.currency === "KES"
    ? Number(payment.exchangeRate || await getUsdKesRate()) : 1;
  if (!Number.isFinite(paymentRate) || paymentRate <= 0) {
    throw new HttpError(502, "A valid exchange rate is unavailable for wallet settlement.");
  }
  const grossUsdCents = payment.currency === "USD" ? gross : Math.round(gross / paymentRate);
  const commissionUsdCents = Math.round(grossUsdCents * CONFIG.COMMISSION_PERCENT / 100);
  const sellerNetUsdCents = grossUsdCents - commissionUsdCents;
  await updateWalletOnce(env, payment.sellerUid, "seller_sale_" + reference, "USD", {
    availableUsdCents: sellerNetUsdCents
  });
  await updatePlatformWalletOnce(env, "commission_" + reference, payment.currency, {
    ["available" + (payment.currency === "USD" ? "UsdCents" : "KesCents")]: commission
  });
  const purchase = {
    status: "paid", paymentReference: reference, productId: payment.productId,
    buyerUid: payment.buyerUid, sellerUid: payment.sellerUid,
    currency: payment.currency, amountCents: gross,
    commissionCents: commission, sellerNetCents: sellerNet, paidAt: now()
  };
  await firebasePut(env, "purchases/" + payment.buyerUid + "/" + payment.productId, purchase);
  await firebasePut(env, "platformEarnings/" + reference, {
    reference, productId: payment.productId, buyerUid: payment.buyerUid,
    sellerUid: payment.sellerUid, currency: payment.currency,
    grossCents: gross, commissionCents: commission, sellerNetCents: sellerNet,
    grossUsdCents, commissionUsdCents, sellerNetUsdCents,
    walletExchangeRate: paymentRate,
    createdAt: payment.createdAt || now(), creditedAt: now()
  });
  await firebasePatch(env, "payments/" + reference, {
    status: "paid", paidAt: now(), commissionCents: commission,
    sellerNetCents: sellerNet, grossUsdCents, commissionUsdCents,
    sellerNetUsdCents, walletExchangeRate: paymentRate,
    paystackTransactionId: verified.id || null
  });
  return Object.assign({}, payment, { status: "paid", commissionCents: commission,
    sellerNetCents: sellerNet, grossUsdCents, commissionUsdCents, sellerNetUsdCents });
}

async function handlePaystackWebhook(env, event) {
  const data = event.data || {};
  if (event.event === "charge.success" && data.reference) {
    try { await verifyAndCompletePayment(env, data.reference, null); } catch (_) {}
    return;
  }
  if (["transfer.success", "transfer.failed", "transfer.reversed"].includes(event.event) && data.reference) {
    await handleTransferWebhook(env, event.event, data);
  }
}

// ------------------------- Cloudinary uploads -------------------------

async function uploadFile(env, user, body) {
  if (!env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
    throw new HttpError(500, "Cloudinary secrets are not configured.");
  }

  const productId = cleanId(body.productId || body.requestId);
  const fileName = String(body.fileName || "file")
    .replace(/[\r\n"]/g, "_")
    .slice(0, 180);
  const bytes = body.bytes instanceof Uint8Array
    ? body.bytes
    : (body.bytes ? new Uint8Array(body.bytes) : null);

  if (!productId || !bytes || bytes.byteLength <= 0) {
    throw new HttpError(400, "Product/request ID and file data are required.");
  }

  // Product uploads happen before products/{id} is published. If the product
  // already exists, only its owner may upload more files.
  const product = await firebaseGet(env, "products/" + productId);
  if (product) {
    const owner = String(product.sellerUid || product.sellerId || product.ownerUid || "");
    if (owner !== user.uid) {
      throw new HttpError(403, "You do not own this product.");
    }
  } else {
    // Private custom-order attachments are also uploaded through this route.
    const orderRequest = await firebaseGet(env, "customOrderRequests/" + user.uid + "/" + productId);
    if (orderRequest && String(orderRequest.sellerUid || user.uid) !== user.uid) {
      throw new HttpError(403, "You do not own this order request.");
    }
    // If no request exists, this may be a new marketplace product ID.
    // Authentication is required and the file is stored under this user's UID.
  }

  const admin = String(user.email || "").toLowerCase() === CONFIG.ADMIN_EMAIL.toLowerCase();
  if (!admin && bytes.byteLength > CONFIG.MAX_SELLER_FILE_SIZE) {
    throw new HttpError(413, "Seller files are limited to 5 MB.");
  }
  if (bytes.byteLength > CONFIG.MAX_UPLOAD_BODY_SIZE) {
    throw new HttpError(413, "Upload request is too large.");
  }

  const timestamp = Math.floor(now() / 1000);
  const folder = CONFIG.CLOUDINARY_FOLDER + "/" + user.uid + "/" + productId;
  const params = "folder=" + folder + "&timestamp=" + timestamp + "&type=authenticated";
  const signature = await sha1Hex(params + env.CLOUDINARY_API_SECRET);

  const cloudinaryForm = new FormData();
  cloudinaryForm.append("file", new Blob([bytes], { type: "application/octet-stream" }), fileName);
  cloudinaryForm.append("api_key", env.CLOUDINARY_API_KEY);
  cloudinaryForm.append("timestamp", String(timestamp));
  cloudinaryForm.append("folder", folder);
  cloudinaryForm.append("type", "authenticated");
  cloudinaryForm.append("signature", signature);

  const res = await fetch(
    "https://api.cloudinary.com/v1_1/" + CONFIG.CLOUDINARY_CLOUD + "/raw/upload",
    { method: "POST", body: cloudinaryForm }
  );
  const result = await res.json().catch(() => ({}));

  if (!res.ok || !result.public_id || !result.asset_id) {
    throw new HttpError(502, "Cloudinary upload failed.", {
      status: res.status,
      message: result.error && result.error.message
        ? result.error.message
        : "Cloudinary did not return the required asset metadata."
    });
  }

  return {
    assetId: String(result.asset_id),
    publicId: String(result.public_id),
    resourceType: String(result.resource_type || "raw"),
    deliveryType: String(result.type || "authenticated"),
    ownerUid: user.uid,
    format: String(result.format || ""),
    bytes: Number(result.bytes || bytes.byteLength),
    fileName,
    version: Number(result.version || 0),
    secure: true,
    uploadedAt: now()
  };
}

// ------------------------- Downloads / reviews -------------------------

async function downloadProductFile(request, env, user, productId, fileIndex, cors) {
  const product = await firebaseGet(env, "products/" + productId);
  if (!product) throw new HttpError(404, "Product not found.");

  const files = Array.isArray(product.files) ? product.files : [];
  if (fileIndex < 0 || fileIndex >= files.length) {
    throw new HttpError(404, "File not found.");
  }

  const file = files[fileIndex];
  if (!file || typeof file !== "object") {
    throw new HttpError(400, "Product file information is invalid.");
  }

  const sellerUid = String(product.sellerUid || product.sellerId || "");
  const isFree = Number(product.price || product.priceAmount || 0) <= 0;
  const paidPurchase = isFree
    ? null
    : await firebaseGet(env, "purchases/" + user.uid + "/" + productId);

  if (!isFree && (!paidPurchase || String(paidPurchase.status || "").toLowerCase() !== "paid")) {
    throw new HttpError(403, "Purchase required before downloading this product.");
  }

  const publicId = String(file.publicId || file.public_id || "");
  const assetId = String(file.assetId || file.asset_id || "");
  const ownerUid = String(file.ownerUid || sellerUid);
  const resourceType = String(file.resourceType || "raw");
  const deliveryType = String(file.deliveryType || file.type || "");

  if (!sellerUid || ownerUid !== sellerUid ||
      !publicId ||
      !publicId.startsWith(CONFIG.CLOUDINARY_FOLDER + "/" + sellerUid + "/" + productId + "/")) {
    throw new HttpError(400, "Product file reference is invalid.");
  }
  if (!assetId) {
    throw new HttpError(400, "This uploaded file is missing its Cloudinary asset ID. The seller must re-upload it.");
  }
  if (resourceType !== "raw" || deliveryType !== "authenticated") {
    throw new HttpError(400, "This file is not stored as a private authenticated raw file. The seller must re-upload it.");
  }

  const fileName = String(file.fileName || file.name || "download")
    .replace(/[\r\n"]/g, "_")
    .slice(0, 180);
  const downloadId = randomId(20);
  const recordPath = "downloads/" + user.uid + "/" + productId + "/files/" + fileIndex;
  const startRecord = {
    buyerUid: user.uid,
    productId,
    fileIndex,
    status: "started",
    downloadId,
    startedAt: now(),
    paymentReference: paidPurchase && paidPurchase.paymentReference || "free"
  };

  // Download delivery must not depend on a non-essential analytics/status write.
  // A temporary Firebase write outage should not prevent a valid buyer receiving the file.
  try {
    await firebasePut(env, recordPath, startRecord);
  } catch (recordError) {
    console.error("Could not write download-start record:", recordError);
  }

  let upstreamResult;
  try {
    upstreamResult = await fetchCloudinaryDownloadWithRetry(
      env, assetId, publicId, fileName
    );
  } catch (downloadError) {
    try {
      await firebasePatch(env, recordPath, {
        status: "failed",
        failedAt: now(),
        failureMessage: String(downloadError && downloadError.message || "Cloudinary request failed").slice(0, 500)
      });
    } catch (recordError) {
      console.error("Could not write download-failed record:", recordError);
    }
    throw downloadError;
  }
  const upstream = upstreamResult.response;
  if (!upstream.ok || !upstream.body) {
    const providerText = await upstream.text().catch(() => "");
    try {
      await firebasePatch(env, recordPath, {
        status: "failed",
        failedAt: now(),
        providerStatus: upstream.status,
        attempts: upstreamResult.attempts
      });
    } catch (recordError) {
      console.error("Could not write download-failed record:", recordError);
    }
    throw new HttpError(502, "Cloudinary download failed after " + upstreamResult.attempts + " attempt(s).", {
      providerStatus: upstream.status,
      providerMessage: String(providerText || upstream.statusText || "No response body").slice(0, 500),
      attempts: upstreamResult.attempts
    });
  }

  const reader = upstream.body.getReader();
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const part = await reader.read();
        if (part.done) {
          const completedAt = now();
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              await firebasePatch(env, recordPath, {
                status: "completed",
                completedAt,
                attempts: upstreamResult.attempts
              });
              break;
            } catch (writeError) {
              if (attempt === 2) {
                console.error("Download completion record failed:", writeError);
              }
            }
          }
          controller.close();
        } else {
          controller.enqueue(part.value);
        }
      } catch (e) {
        controller.error(e);
        try {
          await firebasePatch(env, recordPath, {
            status: "interrupted",
            interruptedAt: now()
          });
        } catch (_) {}
      }
    },
    async cancel() {
      try { await reader.cancel(); } catch (_) {}
      try {
        await firebasePatch(env, recordPath, {
          status: "interrupted",
          interruptedAt: now()
        });
      } catch (_) {}
    }
  });

  const headers = new Headers(cors || {});
  headers.set("Content-Type", upstream.headers.get("Content-Type") || "application/octet-stream");
  headers.set("Content-Disposition", "attachment; filename=\"" + fileName + "\"");
  const length = upstream.headers.get("Content-Length");
  if (length) headers.set("Content-Length", length);
  return new Response(stream, { status: 200, headers });
}

async function fetchCloudinaryDownloadWithRetry(env, assetId, publicId, fileName) {
  const maxAttempts = 3;
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      // Re-sign on each attempt so every retry has a fresh timestamp and expiry.
      const downloadUrl = await cloudinarySignedDownload(
        env, assetId, publicId, fileName
      );
      const response = await fetch(downloadUrl, {
        method: "GET",
        redirect: "follow"
      });

      if (response.ok && response.body) {
        return { response, attempts: attempt };
      }

      const retryableStatus = response.status === 408 ||
        response.status === 425 || response.status === 429 ||
        response.status >= 500;

      if (!retryableStatus || attempt === maxAttempts) {
        return { response, attempts: attempt };
      }

      // Release an unsuccessful response before retrying.
      try { await response.body?.cancel(); } catch (_) {}
    } catch (error) {
      lastError = error;
      if (attempt === maxAttempts) break;
    }

    // Short bounded backoff for temporary Cloudinary/network failures.
    await new Promise(resolve => setTimeout(resolve, attempt * 350));
  }

  throw new HttpError(502, "Could not reach Cloudinary after " + maxAttempts + " attempts.", {
    providerMessage: String(lastError && lastError.message || "Network request failed").slice(0, 500),
    attempts: maxAttempts
  });
}

async function cloudinarySignedDownload(env, assetId, publicId, fileName) {
  if (!env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
    throw new HttpError(500, "Cloudinary secrets are not configured.");
  }
  if (!assetId) {
    throw new HttpError(400, "The uploaded file is missing its Cloudinary asset ID.");
  }

  const timestamp = Math.floor(now() / 1000);
  const expiresAt = timestamp + CONFIG.DOWNLOAD_LINK_SECONDS;
  const safeName = String(fileName || "download")
    .replace(/[\r\n"]/g, "_")
    .slice(0, 180);
  const params = "asset_id=" + assetId +
    "&attachment=true&expires_at=" + expiresAt +
    "&target_filename=" + safeName +
    "&timestamp=" + timestamp;
  const signature = await sha1Hex(params + env.CLOUDINARY_API_SECRET);
  const query = new URLSearchParams({
    asset_id: assetId,
    attachment: "true",
    target_filename: safeName,
    expires_at: String(expiresAt),
    timestamp: String(timestamp),
    api_key: env.CLOUDINARY_API_KEY,
    signature
  });
  return "https://api.cloudinary.com/v1_1/" + CONFIG.CLOUDINARY_CLOUD +
    "/asset/download?" + query.toString();
}

async function getReviews(env, user, productId) {
  const product = await firebaseGet(env, "products/" + productId);
  if (!product) throw new HttpError(404, "Product not found.");
  const eligible = await reviewEligibility(env, user.uid, productId, product);
  const reviews = await firebaseGet(env, "reviews/" + productId) || {};
  const list = Object.keys(reviews).map(uid =>
    Object.assign({ uid, isMine: uid === user.uid }, reviews[uid])
  ).sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
  const total = list.reduce((sum, r) => sum + Number(r.rating || 0), 0);
  return {
    reviews: list,
    reviewCount: list.length,
    averageRating: list.length ? Math.round(total / list.length * 10) / 10 : 0,
    canReview: eligible.canReview,
    hasCompletedDownload: eligible.hasCompletedDownload,
    hasPaidPurchase: eligible.hasPaidPurchase,
    alreadyReviewed: !!reviews[user.uid],
    hasReviewed: !!reviews[user.uid],
    isSeller: String(product.sellerUid || product.sellerId || "") === user.uid
  };
}

async function reviewEligibility(env, uid, productId, product) {
  const sellerUid = String(product.sellerUid || product.sellerId || "");
  if (sellerUid === uid) return { canReview: false, hasCompletedDownload: false, hasPaidPurchase: false };
  const free = Number(product.price || 0) <= 0;
  const purchase = await firebaseGet(env, "purchases/" + uid + "/" + productId);
  const hasPaidPurchase = free || !!(purchase && purchase.status === "paid");
  const files = Array.isArray(product.files) ? product.files : [];
  let hasCompletedDownload = false;
  for (let i = 0; i < files.length; i++) {
    const record = await firebaseGet(env, "downloads/" + uid + "/" + productId + "/files/" + i);
    if (record && record.status === "completed" && record.buyerUid === uid && record.productId === productId && Number(record.fileIndex) === i) {
      hasCompletedDownload = true;
      break;
    }
  }
  const existing = await firebaseGet(env, "reviews/" + productId + "/" + uid);
  return {
    canReview: hasCompletedDownload && !existing,
    hasCompletedDownload, hasPaidPurchase
  };
}

async function submitReview(env, user, body) {
  const productId = cleanId(body.productId);
  const rating = Number(body.rating);
  const comment = String(body.comment || "").trim().slice(0, 2000);
  if (!productId || !Number.isInteger(rating) || rating < 1 || rating > 5) throw new HttpError(400, "Product ID and a 1–5 rating are required.");
  const product = await firebaseGet(env, "products/" + productId);
  if (!product) throw new HttpError(404, "Product not found.");
  const eligible = await reviewEligibility(env, user.uid, productId, product);
  if (!eligible.canReview) throw new HttpError(403, "A review is available only after you successfully download this exact product. Each buyer can review once.");
  const profile = await firebaseGet(env, "users/" + user.uid) || {};
  const review = {
    buyerUid: user.uid, buyerName: profile.name || profile.displayName || user.email,
    rating, comment, verifiedPurchase: true, verifiedDownload: true, createdAt: now()
  };
  const path = "reviews/" + productId + "/" + user.uid;
  const snap = await firebaseGetWithEtag(env, path);
  if (snap.value) throw new HttpError(409, "You have already reviewed this product.");
  try { await firebaseConditionalPut(env, path, review, snap.etag); }
  catch (_) { throw new HttpError(409, "You have already reviewed this product."); }
  const all = await firebaseGet(env, "reviews/" + productId) || {};
  const list = Object.values(all);
  const average = list.reduce((s, r) => s + Number(r.rating || 0), 0) / Math.max(1, list.length);
  await firebasePatch(env, "products/" + productId, { rating: Math.round(average * 10) / 10, reviewCount: list.length });
  return { success: true, review, averageRating: Math.round(average * 10) / 10, reviewCount: list.length };
}

async function editReview(env, user, body) {
  const productId = cleanId(body.productId);
  const rating = Number(body.rating);
  const comment = String(body.comment || "").trim().slice(0, 2000);

  if (!productId || !Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new HttpError(400, "Product ID and a 1–5 rating are required.");
  }

  const product = await firebaseGet(env, "products/" + productId);
  if (!product) throw new HttpError(404, "Product not found.");

  const reviewPath = "reviews/" + productId + "/" + user.uid;
  const existing = await firebaseGet(env, reviewPath);
  if (!existing) throw new HttpError(404, "Your review was not found.");

  const review = Object.assign({}, existing, {
    buyerUid: user.uid,
    rating,
    comment,
    updatedAt: now()
  });

  await firebasePut(env, reviewPath, review);
  const stats = await refreshProductReviewStats(env, productId);
  return {
    success: true,
    message: "Review updated.",
    review: Object.assign({ uid: user.uid, isMine: true }, review),
    averageRating: stats.averageRating,
    reviewCount: stats.reviewCount
  };
}

async function deleteReview(env, user, productId) {
  const product = await firebaseGet(env, "products/" + productId);
  if (!product) throw new HttpError(404, "Product not found.");

  const reviewPath = "reviews/" + productId + "/" + user.uid;
  const existing = await firebaseGet(env, reviewPath);
  if (!existing) throw new HttpError(404, "Your review was not found.");

  // The Firebase path is keyed by the authenticated user's UID, so a user
  // cannot delete another buyer's review by changing a request parameter.
  await firebaseDelete(env, reviewPath);
  const stats = await refreshProductReviewStats(env, productId);
  return {
    success: true,
    message: "Review deleted.",
    averageRating: stats.averageRating,
    reviewCount: stats.reviewCount
  };
}

async function refreshProductReviewStats(env, productId) {
  const all = await firebaseGet(env, "reviews/" + productId) || {};
  const list = Object.values(all).filter(r => r && typeof r === "object");
  const total = list.reduce((sum, review) => sum + Number(review.rating || 0), 0);
  const averageRating = list.length
    ? Math.round(total / list.length * 10) / 10
    : 0;

  await firebasePatch(env, "products/" + productId, {
    rating: averageRating,
    reviewCount: list.length
  });

  return { averageRating, reviewCount: list.length };
}

// ------------------------- Seller wallets / withdrawals -------------------------

async function getSellerEarnings(env, uid) {
  const wallet = await firebaseGet(env, "sellerWallets/" + uid) || {};
  const rate = await getUsdKesRate();
  const availableUsdCents = Number(wallet.availableUsdCents || 0) + Math.round(Number(wallet.availableKesCents || 0) / rate);
  const reservedUsdCents = Number(wallet.reservedUsdCents || 0) + Math.round(Number(wallet.reservedKesCents || 0) / rate);
  const paidUsdCents = Number(wallet.paidUsdCents || 0) + Math.round(Number(wallet.paidKesCents || 0) / rate);
  return {
    currency: "USD", walletCurrency: "USD",
    availableUsdCents, reservedUsdCents, paidUsdCents,
    totalEarnedUsdCents: availableUsdCents + reservedUsdCents + paidUsdCents,
    exchangeRateUsdKes: rate,
    legacyKesBalancePendingMigration: Number(wallet.availableKesCents || 0) + Number(wallet.reservedKesCents || 0) + Number(wallet.paidKesCents || 0) > 0
  };
}

async function saveSellerRecipient(env, user, body) {
  const currency = currencyCode(body.currency);
  const method = String(body.method || "").toLowerCase();
  const accountName = String(body.accountName || "").trim().replace(/\s+/g, " ").slice(0, 120);
  const accountNumber = String(body.accountNumber || "").trim().replace(/[\s-]/g, "");
  const bankCode = String(body.bankCode || "").trim().toUpperCase();

  if (accountName.length < 2) throw new HttpError(400, "Enter the account holder's full name.");
  if (!/^[-+0-9]{6,30}$/.test(accountNumber)) throw new HttpError(400, "Enter a valid account number or mobile number.");
  if (currency === "KES" && method !== "mpesa" && method !== "bank") throw new HttpError(400, "Choose M-Pesa or bank account.");
  if (currency === "USD" && method !== "bank") throw new HttpError(400, "USD withdrawals require a bank recipient.");
  if (method === "mpesa" && currency !== "KES") throw new HttpError(400, "M-Pesa recipients must use KES.");
  if (method === "mpesa" && !/^0[17][0-9]{8}$|^254[17][0-9]{8}$/.test(accountNumber)) {
    throw new HttpError(400, "Enter a Kenyan M-Pesa number, for example 0712345678.");
  }
  if (method === "bank" && !bankCode) throw new HttpError(400, "Enter the Paystack bank code for this account.");

  // Recipient creation happens on the Worker so the Paystack secret never reaches Android.
  // Kenya bank recipients use KE-PSS; individual M-Pesa recipients use mobile_money.
  const payload = {
    type: method === "mpesa" ? "mobile_money" : "kepss",
    name: accountName,
    account_number: accountNumber,
    bank_code: method === "mpesa" ? "MPESA" : bankCode,
    currency
  };
  const created = await paystackRequest(env, "/transferrecipient", "POST", payload);
  const recipientCode = String(created.recipient_code || "").trim();
  const createdCurrency = String(created.currency || currency).toUpperCase();
  if (!recipientCode || createdCurrency !== currency || created.active === false) {
    throw new HttpError(502, "Paystack did not return an active recipient for the selected currency.");
  }

  const maskedAccount = accountNumber.length <= 4
    ? accountNumber
    : "••••" + accountNumber.slice(-4);
  const record = {
    currency, method, recipientCode,
    accountName: String(created.name || accountName).slice(0, 120),
    maskedAccount,
    bankCode: payload.bank_code,
    paystackType: payload.type,
    active: true,
    updatedAt: now()
  };
  await firebasePut(env, "payoutRecipients/" + user.uid + "/" + currency, record);
  return { saved: true, currency, method, accountName: record.accountName,
    maskedAccount: record.maskedAccount, recipientCode };
}

async function requestSellerWithdrawal(env, user, body) {
  const currency = currencyCode(body.currency);
  const amountCents = safeInteger(body.amountCents, "withdrawal amount");
  const rate = await getUsdKesRate();
  const minimumPayoutCents = currency === "USD" ? CONFIG.MIN_WITHDRAWAL_CENTS : Math.ceil(CONFIG.MIN_WITHDRAWAL_CENTS * rate);
  if (amountCents < minimumPayoutCents) throw new HttpError(400, "Minimum withdrawal is USD 2.00 or the equivalent in KES.");
  const walletAmountUsdCents = currency === "USD" ? amountCents : Math.round(amountCents / rate);
  if (!Number.isSafeInteger(walletAmountUsdCents) || walletAmountUsdCents <= 0) throw new HttpError(400, "Withdrawal amount is too small after conversion.");
  const recipient = await firebaseGet(env, "payoutRecipients/" + user.uid + "/" + currency);
  if (!recipient || !recipient.recipientCode) throw new HttpError(400, "Save a Paystack payout recipient for " + currency + " first.");
  if (String(recipient.currency || "").toUpperCase() !== currency) throw new HttpError(409, "Saved payout recipient currency does not match the withdrawal currency.");
  const verifiedRecipient = await paystackRequest(env, "/transferrecipient/" + encodeURIComponent(recipient.recipientCode), "GET");
  const verifiedCurrency = String(verifiedRecipient.currency || "").toUpperCase();
  if (verifiedCurrency !== currency) throw new HttpError(409, "Paystack recipient currency does not match the requested withdrawal currency.");
  if (verifiedRecipient.active === false) throw new HttpError(409, "This Paystack payout recipient is inactive.");
  const requestId = "SW_" + now() + "_" + randomId(8);
  await reserveSellerFunds(env, user.uid, requestId, walletAmountUsdCents);
  const record = {
    requestId, sellerUid: user.uid, sellerEmail: user.email,
    currency, amountCents, walletCurrency: "USD", walletAmountUsdCents,
    exchangeRateUsdKes: rate, recipientCode: recipient.recipientCode,
    status: "pending", createdAt: now()
  };
  try {
    await firebasePut(env, "sellerWithdrawals/" + requestId, record);
  } catch (error) {
    await updateWalletOnce(env, user.uid, "seller_withdrawal_create_rollback_" + requestId, "USD", {
      reservedUsdCents: -walletAmountUsdCents, availableUsdCents: walletAmountUsdCents
    });
    throw error;
  }
  return { success: true, requestId, currency, amountCents, walletAmountUsdCents, exchangeRateUsdKes: rate, status: "pending" };
}

async function reserveSellerFunds(env, uid, operationId, amountUsdCents) {
  const path = "sellerWallets/" + uid;
  for (let i = 0; i < 8; i++) {
    const snap = await firebaseGetWithEtag(env, path);
    const wallet = snap.value || {};
    const processed = Object.assign({}, wallet.processedOperations || {});
    if (processed[operationId]) return;
    const rate = await getUsdKesRate();
    const legacyAvailable = Math.round(Number(wallet.availableKesCents || 0) / rate);
    const legacyReserved = Math.round(Number(wallet.reservedKesCents || 0) / rate);
    const legacyPaid = Math.round(Number(wallet.paidKesCents || 0) / rate);
    const available = Number(wallet.availableUsdCents || 0) + legacyAvailable;
    if (available < amountUsdCents) throw new HttpError(400, "Insufficient available seller balance.");
    const next = Object.assign({}, wallet, {
      availableUsdCents: available - amountUsdCents,
      reservedUsdCents: Number(wallet.reservedUsdCents || 0) + legacyReserved + amountUsdCents,
      paidUsdCents: Number(wallet.paidUsdCents || 0) + legacyPaid,
      availableKesCents: 0, reservedKesCents: 0, paidKesCents: 0,
      walletCurrency: "USD", processedOperations: processed, updatedAt: now()
    });
    next.processedOperations[operationId] = now();
    try { await firebaseConditionalPut(env, path, next, snap.etag); return; }
    catch (e) { if (!(e instanceof HttpError) || !e.details || e.details.status !== 412) throw e; }
  }
  throw new HttpError(409, "Seller wallet is busy.");
}

async function listAdminWithdrawals(env) {
  const all = await firebaseGet(env, "sellerWithdrawals") || {};
  return Object.keys(all).map(id => all[id]).sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
}

// Admin-only overview of sellers and their unified USD wallets.
async function listAdminSellers(env) {
  const users = await firebaseGet(env, "users") || {};
  const wallets = await firebaseGet(env, "sellerWallets") || {};
  const payments = await firebaseGet(env, "payments") || {};
  const withdrawals = await firebaseGet(env, "sellerWithdrawals") || {};
  const salesBySeller = {};
  const withdrawalsBySeller = {};

  for (const reference of Object.keys(payments)) {
    const p = payments[reference] || {};
    if (!p.sellerUid || p.status !== "paid") continue;
    const uid = String(p.sellerUid);
    if (!salesBySeller[uid]) salesBySeller[uid] = {
      paidOrders: 0, grossUsdCents: 0, sellerNetUsdCents: 0
    };
    const sales = salesBySeller[uid];
    sales.paidOrders++;
    const currency = String(p.currency || "USD").toUpperCase();
    const fx = Number(p.walletExchangeRate || p.exchangeRate || 0);
    const grossUsd = p.grossUsdCents !== undefined
      ? Number(p.grossUsdCents)
      : (currency === "USD" ? Number(p.amountCents || 0)
        : (fx > 0 ? Math.round(Number(p.amountCents || 0) / fx) : 0));
    const sellerNetUsd = p.sellerNetUsdCents !== undefined
      ? Number(p.sellerNetUsdCents)
      : (currency === "USD" ? Number(p.sellerNetCents || 0)
        : (fx > 0 ? Math.round(Number(p.sellerNetCents || 0) / fx) : 0));
    sales.grossUsdCents += grossUsd;
    sales.sellerNetUsdCents += sellerNetUsd;
  }

  for (const requestId of Object.keys(withdrawals)) {
    const w = withdrawals[requestId] || {};
    const uid = String(w.sellerUid || "");
    if (!uid) continue;
    if (!withdrawalsBySeller[uid]) withdrawalsBySeller[uid] = {
      pendingWithdrawals: 0, completedWithdrawals: 0, withdrawalCount: 0
    };
    const stats = withdrawalsBySeller[uid];
    stats.withdrawalCount++;
    const status = String(w.status || "").toLowerCase();
    if (["pending", "approved", "processing", "checking"].includes(status)) stats.pendingWithdrawals++;
    if (["paid", "success", "completed"].includes(status)) stats.completedWithdrawals++;
  }

  const ids = new Set([
    ...Object.keys(wallets), ...Object.keys(salesBySeller), ...Object.keys(withdrawalsBySeller)
  ]);
  const sellers = [];
  for (const uid of ids) {
    const user = users[uid] || {};
    const wallet = wallets[uid] || {};
    const sales = salesBySeller[uid] || { paidOrders: 0, grossUsdCents: 0, sellerNetUsdCents: 0 };
    const withdrawalStats = withdrawalsBySeller[uid] || {
      pendingWithdrawals: 0, completedWithdrawals: 0, withdrawalCount: 0
    };
    const availableUsdCents = Number(wallet.availableUsdCents || 0);
    const reservedUsdCents = Number(wallet.reservedUsdCents || 0);
    const paidUsdCents = Number(wallet.paidUsdCents || 0);
    const legacyKesBalancePendingMigration =
      Number(wallet.availableKesCents || 0) + Number(wallet.reservedKesCents || 0) +
      Number(wallet.paidKesCents || 0) > 0;

    sellers.push({
      uid,
      name: String(user.name || user.fullName || user.displayName || ""),
      email: String(user.email || ""),
      availableUsdCents, reservedUsdCents, paidUsdCents,
      totalEarnedUsdCents: availableUsdCents + reservedUsdCents + paidUsdCents,
      paidOrders: sales.paidOrders,
      totalSales: sales.paidOrders,
      grossUsdCents: sales.grossUsdCents,
      sellerNetUsdCents: sales.sellerNetUsdCents,
      pendingWithdrawals: withdrawalStats.pendingWithdrawals,
      completedWithdrawals: withdrawalStats.completedWithdrawals,
      withdrawalCount: withdrawalStats.withdrawalCount,
      legacyKesBalancePendingMigration
    });
  }
  sellers.sort((a, b) => b.totalEarnedUsdCents - a.totalEarnedUsdCents);
  return { count: sellers.length, sellers };
}

async function adminUpdateWithdrawal(env, body) {
  const id = cleanId(body.requestId);
  const action = String(body.action || "").toLowerCase();
  if (!id || !["approve", "reject", "paid"].includes(action)) throw new HttpError(400, "Invalid withdrawal action.");
  const path = "sellerWithdrawals/" + id;
  const snap = await firebaseGetWithEtag(env, path);
  const record = snap.value;
  if (!record) throw new HttpError(404, "Withdrawal not found.");
  const before = String(record.status || "").toLowerCase();
  const actor = CONFIG.ADMIN_EMAIL;

  if (action === "approve") {
    if (before !== "pending") throw new HttpError(409, "Only pending withdrawals can be approved.");
    const next = Object.assign({}, record, { status: "approved", approvedAt: now(), updatedAt: now() });
    try { await firebaseConditionalPut(env, path, next, snap.etag); }
    catch (_) { throw new HttpError(409, "Withdrawal changed while you were approving it. Refresh and try again."); }
  } else if (action === "reject") {
    if (before === "rejected") throw new HttpError(409, "This withdrawal has already been rejected.");
    if (!["pending", "approved", "rejecting"].includes(before)) throw new HttpError(409, "Only pending or approved withdrawals can be rejected.");
    if (before !== "rejecting") {
      const claim = Object.assign({}, record, { status: "rejecting", rejectionStartedAt: now(), updatedAt: now() });
      try { await firebaseConditionalPut(env, path, claim, snap.etag); }
      catch (_) { throw new HttpError(409, "Withdrawal changed while you were rejecting it. Refresh and try again."); }
    }
    const amount = await getWithdrawalWalletAmountUsdCents(record);
    await releaseSellerFunds(env, record, "seller_reject_" + id, false);
    await firebasePatch(env, path, {
      status: "rejected", rejectedAt: now(), updatedAt: now(),
      adminNote: String(body.note || "").slice(0, 500),
      walletRefundedUsdCents: amount
    });
  } else {
    if (before === "paid") throw new HttpError(409, "This withdrawal is already marked as paid.");
    if (!["approved", "paying"].includes(before)) throw new HttpError(409, "Only approved withdrawals can be marked as manually paid.");
    if (before !== "paying") {
      const claim = Object.assign({}, record, { status: "paying", paymentStartedAt: now(), updatedAt: now() });
      try { await firebaseConditionalPut(env, path, claim, snap.etag); }
      catch (_) { throw new HttpError(409, "Withdrawal changed while you were marking it paid. Refresh and try again."); }
    }
    await releaseSellerFunds(env, record, "seller_manual_paid_" + id, true);
    await firebasePatch(env, path, { status: "paid", paidAt: now(), updatedAt: now(), paymentMethod: "manual" });
  }

  await writeAdminActivity(env, {
    action: "seller_withdrawal_" + action, requestId: id,
    sellerUid: record.sellerUid || "", previousStatus: before,
    finalStatus: action === "approve" ? "approved" : (action === "reject" ? "rejected" : "paid"),
    note: String(body.note || "").slice(0, 500), actorEmail: actor
  });
  return { success: true, requestId: id, action };
}

async function cancelSellerWithdrawal(env, user, body) {
  const id = cleanId(body.requestId);
  if (!id) throw new HttpError(400, "Withdrawal request ID is required.");
  const path = "sellerWithdrawals/" + id;
  const snap = await firebaseGetWithEtag(env, path);
  const record = snap.value;
  if (!record || record.sellerUid !== user.uid) throw new HttpError(404, "Withdrawal not found.");
  const status = String(record.status || "").toLowerCase();
  if (status === "cancelled") throw new HttpError(409, "This withdrawal is already cancelled.");
  if (!["pending", "cancelling"].includes(status)) throw new HttpError(409, "Only pending withdrawals can be cancelled.");
  if (status !== "cancelling") {
    const claim = Object.assign({}, record, { status: "cancelling", cancellationStartedAt: now(), updatedAt: now() });
    try { await firebaseConditionalPut(env, path, claim, snap.etag); }
    catch (_) { throw new HttpError(409, "Withdrawal status changed. Refresh and try again."); }
  }
  const amount = await getWithdrawalWalletAmountUsdCents(record);
  await releaseSellerFunds(env, record, "seller_cancel_" + id, false);
  await firebasePatch(env, path, { status: "cancelled", cancelledAt: now(), updatedAt: now(), walletRefundedUsdCents: amount });
  return { success: true, requestId: id, status: "cancelled", walletRefundedUsdCents: amount };
}

async function writeAdminActivity(env, item) {
  const id = "ADM_" + now() + "_" + randomId(6);
  await firebasePut(env, "adminActivity/" + id, Object.assign({ id, createdAt: now() }, item));
}

async function listAdminActivity(env, requestedLimit) {
  const all = await firebaseGet(env, "adminActivity") || {};
  const limit = Math.max(1, Math.min(200, Number(requestedLimit) || 50));
  const items = Object.keys(all).map(id => all[id]).filter(Boolean)
    .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)).slice(0, limit);
  return { count: items.length, activity: items };
}

async function getWithdrawalWalletAmountUsdCents(record) {
  let value;
  if (record.walletAmountUsdCents !== undefined) {
    value = Number(record.walletAmountUsdCents);
  } else if (String(record.currency || "USD").toUpperCase() === "USD") {
    value = Number(record.amountCents);
  } else {
    const rate = Number(record.exchangeRateUsdKes || await getUsdKesRate());
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new HttpError(409, "Withdrawal exchange rate is invalid.");
    }
    value = Math.round(Number(record.amountCents) / rate);
  }
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new HttpError(409, "Withdrawal's USD wallet amount is invalid.");
  }
  return value;
}

async function releaseSellerFunds(env, record, operationId, paid) {
  const walletAmountUsdCents = await getWithdrawalWalletAmountUsdCents(record);
  return await updateWalletOnce(env, record.sellerUid, operationId, "USD", {
    reservedUsdCents: -walletAmountUsdCents,
    [paid ? "paidUsdCents" : "availableUsdCents"]: walletAmountUsdCents
  });
}

async function processBulkSellerWithdrawals(env, body) {
  const ids = Array.isArray(body.requestIds) ? body.requestIds.map(cleanId).filter(Boolean) : [];
  if (!ids.length || ids.length > 100) throw new HttpError(400, "Provide 1–100 withdrawal request IDs.");
  const groups = { USD: [], KES: [] };
  for (const id of ids) {
    const record = await firebaseGet(env, "sellerWithdrawals/" + id);
    if (!record || record.status !== "approved") continue;
    groups[record.currency].push(record);
  }
  const results = [];
  for (const currency of ["USD", "KES"]) {
    const list = groups[currency];
    if (!list.length) continue;
    const transfers = [];
    for (const r of list) {
      const reference = makeTransferReference("fileora_seller_", r.requestId);
      transfers.push({
        amount: Number(r.amountCents), recipient: r.recipientCode,
        reference, reason: "FILEORA seller withdrawal"
      });
      await firebasePut(env, "paystackTransfers/" + reference, {
        type: "seller", requestId: r.requestId, sellerUid: r.sellerUid,
        currency, amountCents: Number(r.amountCents), reference,
        walletCurrency: "USD",
        walletAmountUsdCents: Number(r.walletAmountUsdCents || (currency === "USD" ? r.amountCents : 0)),
        status: "initiating", createdAt: now()
      });
      await firebasePatch(env, "sellerWithdrawals/" + r.requestId, {
        status: "processing", transferReference: reference, updatedAt: now()
      });
    }
    try {
      const batch = await paystackRequest(env, "/transfer/bulk", "POST", { currency, source: "balance", transfers });
      results.push({ currency, accepted: true, data: batch });
    } catch (e) {
      // A timeout or network error does not prove Paystack rejected the bulk transfer.
      // Keep each withdrawal reserved and mark it for verification; never retry by
      // creating another transfer until the existing reference is reconciled.
      // Preserve Paystack's safe diagnostic fields so an admin can see the actual
      // rejection reason instead of only the generic wrapper message.
      const details = e && e.details && typeof e.details === "object" ? e.details : {};
      const httpStatusValue = Number(details.status || 0);
      const paystackHttpStatus = Number.isFinite(httpStatusValue) && httpStatusValue > 0
        ? httpStatusValue
        : null;
      let paystackMessage = String(details.message || "").replace(/\s+/g, " ").trim();
      paystackMessage = paystackMessage.slice(0, 300);
      const transferError = String(e && e.message ? e.message : "Transfer request failed.")
        .replace(/\s+/g, " ").slice(0, 200);
      // Never persist request headers, secret keys, or the full error object.
      for (const r of list) {
        const ref = makeTransferReference("fileora_seller_", r.requestId);
        await firebasePatch(env, "sellerWithdrawals/" + r.requestId, {
          status: "checking", transferReference: ref,
          transferError,
          paystackHttpStatus,
          paystackMessage: paystackMessage || null,
          updatedAt: now()
        });
        await firebasePatch(env, "paystackTransfers/" + ref, {
          status: "checking",
          error: transferError,
          paystackHttpStatus,
          paystackMessage: paystackMessage || null,
          updatedAt: now()
        });
      }
      results.push({
        currency,
        accepted: false,
        status: "checking",
        error: transferError,
        paystackHttpStatus,
        paystackMessage: paystackMessage || null
      });
    }
  }
  return { results };
}

// ------------------------- Platform commission / payout -------------------------

async function getPlatformEarnings(env) {
  const wallet = await firebaseGet(env, "platformWallet") || {};
  const payouts = await firebaseGet(env, "platformPayouts") || {};
  const recent = Object.keys(payouts).map(id => payouts[id]).sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0)).slice(0, 30);
  return {
    availableUsdCents: Number(wallet.availableUsdCents || 0),
    reservedUsdCents: Number(wallet.reservedUsdCents || 0),
    paidUsdCents: Number(wallet.paidUsdCents || 0),
    availableKesCents: Number(wallet.availableKesCents || 0),
    reservedKesCents: Number(wallet.reservedKesCents || 0),
    paidKesCents: Number(wallet.paidKesCents || 0),
    recentPayouts: recent
  };
}

async function reconcilePlatformCommissions(env, body) {
  const all = await firebaseGet(env, "payments") || {};
  const refs = Object.keys(all).sort();
  const cursor = String(body.cursor || "");
  const limit = Math.max(1, Math.min(500, Number(body.limit) || 200));
  const candidates = refs.filter(ref => ref > cursor).slice(0, limit);
  let credited = 0, skipped = 0;
  let nextCursor = null;
  for (const ref of candidates) {
    const p = all[ref];
    if (!p || p.status !== "paid" || !p.sellerUid || !p.buyerUid || !p.amountCents || !p.currency) {
      skipped++;
      continue;
    }
    const currency = currencyCode(p.currency);
    const gross = Number(p.amountCents);
    if (!Number.isSafeInteger(gross) || gross <= 0) {
      skipped++;
      continue;
    }
    const commission = Number.isSafeInteger(Number(p.commissionCents))
      ? Number(p.commissionCents)
      : Math.round(gross * CONFIG.COMMISSION_PERCENT / 100);
    const sellerNet = Number.isSafeInteger(Number(p.sellerNetCents))
      ? Number(p.sellerNetCents)
      : gross - commission;
    if (!Number.isSafeInteger(commission) || commission < 0 || commission > gross ||
        !Number.isSafeInteger(sellerNet) || sellerNet !== gross - commission) {
      skipped++;
      continue;
    }
    const suffix = currency === "USD" ? "UsdCents" : "KesCents";
    const before = await firebaseGet(env, "platformWallet/processedOperations/commission_" + ref);
    await updatePlatformWalletOnce(env, "commission_" + ref, currency, {
      ["available" + suffix]: commission
    });
    await firebasePut(env, "platformEarnings/" + ref, {
      reference: ref, productId: p.productId || "",
      buyerUid: p.buyerUid, sellerUid: p.sellerUid, currency,
      grossCents: gross, commissionCents: commission,
      sellerNetCents: sellerNet,
      createdAt: p.createdAt || p.paidAt || now(),
      creditedAt: now(), reconciled: true
    });
    if (!before) credited++;
    else skipped++;
  }
  const last = candidates.length ? candidates[candidates.length - 1] : cursor;
  if (refs.some(ref => ref > last)) nextCursor = last;
  return { scanned: candidates.length, credited, skipped, nextCursor, complete: !nextCursor };
}

async function createPlatformPayout(env, body) {
  const currency = currencyCode(body.currency);
  const amountCents = safeInteger(body.amountCents, "payout amount");
  if (amountCents <= 0) throw new HttpError(400, "Payout amount must be greater than zero.");
  const recipientCode = currency === "USD" ? env.PLATFORM_PAYOUT_RECIPIENT_USD : env.PLATFORM_PAYOUT_RECIPIENT_KES;
  if (!recipientCode) throw new HttpError(500, "Platform Paystack recipient secret is not configured for " + currency + ".");
  const id = "PP_" + now() + "_" + randomId(8);
  const suffix = currency === "USD" ? "UsdCents" : "KesCents";
  await reservePlatformFunds(env, "platform_reserve_" + id, currency, amountCents);
  const record = {
    requestId: id, currency, amountCents, recipientCode,
    status: "initiating", createdAt: now()
  };
  await firebasePut(env, "platformPayouts/" + id, record);
  const reference = makeTransferReference("fileora_platform_", id);
  await firebasePut(env, "platformPayoutTransfers/" + reference, {
    requestId: id, currency, amountCents, status: "initiating", createdAt: now()
  });
  try {
    const transfer = await paystackRequest(env, "/transfer", "POST", {
      source: "balance", amount: amountCents, recipient: recipientCode,
      reference, reason: "FILEORA platform commission payout", currency
    });
    await firebasePatch(env, "platformPayouts/" + id, {
      status: "processing", transferCode: transfer.transfer_code || null,
      paystackId: transfer.id || null, transferReference: reference, updatedAt: now()
    });
    await firebasePatch(env, "platformPayoutTransfers/" + reference, {
      status: "processing", transferCode: transfer.transfer_code || null
    });
    return { success: true, requestId: id, reference, status: "processing" };
  } catch (e) {
    // A failed/ambiguous network response is not proof that Paystack rejected it.
    // Keep the funds reserved to prevent accidental double payout.
    await firebasePatch(env, "platformPayouts/" + id, {
      status: "checking", transferReference: reference,
      error: e.message, updatedAt: now()
    });
    await firebasePatch(env, "platformPayoutTransfers/" + reference, { status: "checking", error: e.message });
    return { success: false, requestId: id, reference, status: "checking", message: "Paystack response is uncertain. Funds remain reserved; verify the transfer before retrying." };
  }
}

async function reservePlatformFunds(env, operationId, currency, amountCents) {
  const suffix = currency === "USD" ? "UsdCents" : "KesCents";
  const path = "platformWallet";
  for (let i = 0; i < 10; i++) {
    const snap = await firebaseGetWithEtag(env, path);
    const wallet = snap.value || {};
    const available = Number(wallet["available" + suffix] || 0);
    if (available < amountCents) throw new HttpError(400, "Insufficient available platform commission balance.");
    const next = Object.assign({}, wallet);
    next["available" + suffix] = available - amountCents;
    next["reserved" + suffix] = Number(wallet["reserved" + suffix] || 0) + amountCents;
    next.processedOperations = Object.assign({}, wallet.processedOperations || {});
    if (next.processedOperations[operationId]) return;
    next.processedOperations[operationId] = now();
    try { await firebaseConditionalPut(env, path, next, snap.etag); return; }
    catch (e) { if (!(e.details && e.details.status === 412)) throw e; }
  }
  throw new HttpError(409, "Platform wallet is busy.");
}

async function listPlatformPayouts(env) {
  const all = await firebaseGet(env, "platformPayouts") || {};
  return Object.keys(all).map(id => all[id]).sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
}

async function handleTransferWebhook(env, eventName, data) {
  const reference = cleanId(data && data.reference);
  if (!reference) return;
  const platform = await firebaseGet(env, "platformPayoutTransfers/" + reference);
  if (platform) {
    await handlePlatformTransferWebhook(env, eventName, data, reference, platform);
    return;
  }
  const seller = await firebaseGet(env, "paystackTransfers/" + reference);
  if (!seller) return;
  const record = await firebaseGet(env, "sellerWithdrawals/" + seller.requestId);
  if (!record) return;
  if (data.amount !== undefined && Number(data.amount) !== Number(record.amountCents)) return;
  if (data.currency && String(data.currency).toUpperCase() !== String(record.currency).toUpperCase()) return;
  const status = String(record.status || "").toLowerCase();
  const walletAmountUsdCents = Number(record.walletAmountUsdCents !== undefined
    ? record.walletAmountUsdCents
    : (record.currency === "USD" ? record.amountCents
      : Math.round(Number(record.amountCents) / Number(record.exchangeRateUsdKes || await getUsdKesRate()))));
  if (!Number.isSafeInteger(walletAmountUsdCents) || walletAmountUsdCents <= 0) return;
  if (eventName === "transfer.success") {
    if (["reversed", "failed", "rejected", "paid"].includes(status)) return;
    await releaseSellerFunds(env, record, "seller_transfer_paid_" + reference, true);
    await firebasePatch(env, "sellerWithdrawals/" + seller.requestId, { status: "paid", paidAt: now() });
    await firebasePatch(env, "paystackTransfers/" + reference, { status: "success", completedAt: now() });
  } else if (eventName === "transfer.failed") {
    if (["paid", "reversed", "failed", "rejected"].includes(status)) return;
    await releaseSellerFunds(env, record, "seller_transfer_failed_" + reference, false);
    await firebasePatch(env, "sellerWithdrawals/" + seller.requestId, { status: "failed", failedAt: now() });
    await firebasePatch(env, "paystackTransfers/" + reference, { status: "failed", completedAt: now() });
  } else if (eventName === "transfer.reversed") {
    if (["reversed", "failed", "rejected"].includes(status)) return;
    if (status === "paid") {
      await updateWalletOnce(env, record.sellerUid, "seller_transfer_reversed_paid_" + reference, "USD", {
        paidUsdCents: -walletAmountUsdCents, availableUsdCents: walletAmountUsdCents
      });
    } else {
      await updateWalletOnce(env, record.sellerUid, "seller_transfer_reversed_reserved_" + reference, "USD", {
        reservedUsdCents: -walletAmountUsdCents, availableUsdCents: walletAmountUsdCents
      });
    }
    await firebasePatch(env, "sellerWithdrawals/" + seller.requestId, { status: "reversed", reversedAt: now() });
    await firebasePatch(env, "paystackTransfers/" + reference, { status: "reversed", completedAt: now() });
  }
}
async function handlePlatformTransferWebhook(env, eventName, data, reference, transfer) {
  const payout = await firebaseGet(env, "platformPayouts/" + transfer.requestId);
  if (!payout) return;
  if (data.amount !== undefined && Number(data.amount) !== Number(payout.amountCents)) return;
  if (data.currency && String(data.currency).toUpperCase() !== String(payout.currency).toUpperCase()) return;
  const suffix = payout.currency === "USD" ? "UsdCents" : "KesCents";
  const amount = Number(payout.amountCents);
  const status = String(payout.status || "").toLowerCase();

  if (eventName === "transfer.success") {
    if (["reversed", "failed", "rejected"].includes(status)) return;
    await updatePlatformWalletOnce(env, "platform_payout_success_" + reference, payout.currency, {
      ["reserved" + suffix]: -amount,
      ["paid" + suffix]: amount
    });
    await firebasePatch(env, "platformPayouts/" + payout.requestId, { status: "paid", paidAt: now() });
    await firebasePatch(env, "platformPayoutTransfers/" + reference, { status: "success", completedAt: now() });
  } else if (eventName === "transfer.failed") {
    if (["paid", "reversed", "failed", "rejected"].includes(status)) return;
    await updatePlatformWalletOnce(env, "platform_payout_failed_" + reference, payout.currency, {
      ["reserved" + suffix]: -amount,
      ["available" + suffix]: amount
    });
    await firebasePatch(env, "platformPayouts/" + payout.requestId, { status: "failed", failedAt: now() });
    await firebasePatch(env, "platformPayoutTransfers/" + reference, { status: "failed", completedAt: now() });
  } else if (eventName === "transfer.reversed") {
    if (["reversed", "failed", "rejected"].includes(status)) return;
    if (status === "paid") {
      await updatePlatformWalletOnce(env, "platform_payout_reversed_paid_" + reference, payout.currency, {
        ["paid" + suffix]: -amount,
        ["available" + suffix]: amount
      });
    } else {
      await updatePlatformWalletOnce(env, "platform_payout_reversed_reserved_" + reference, payout.currency, {
        ["reserved" + suffix]: -amount,
        ["available" + suffix]: amount
      });
    }
    await firebasePatch(env, "platformPayouts/" + payout.requestId, { status: "reversed", reversedAt: now() });
    await firebasePatch(env, "platformPayoutTransfers/" + reference, { status: "reversed", completedAt: now() });
  }
}

// ------------------------- Transfer reconciliation -------------------------

function makeTransferReference(prefix, id) {
  const safe = String(id || "").toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  const reference = (String(prefix || "fileora_").toLowerCase() + safe).slice(0, 50);
  if (reference.length < 16 || !/^[a-z0-9_-]+$/.test(reference)) {
    throw new HttpError(400, "Could not create a valid Paystack transfer reference.");
  }
  return reference;
}

async function listCheckingTransfers(env) {
  const sellers = await firebaseGet(env, "sellerWithdrawals") || {};
  const platforms = await firebaseGet(env, "platformPayouts") || {};
  const transfers = [];

  for (const id of Object.keys(sellers)) {
    const r = sellers[id] || {};
    if (r.status !== "checking") continue;
    transfers.push({
      type: "seller", requestId: id,
      reference: r.transferReference || "",
      sellerUid: r.sellerUid || "",
      currency: r.currency || "",
      amountCents: Number(r.amountCents || 0),
      status: r.status, createdAt: Number(r.createdAt || 0)
    });
  }
  for (const id of Object.keys(platforms)) {
    const r = platforms[id] || {};
    if (r.status !== "checking") continue;
    transfers.push({
      type: "platform", requestId: id,
      reference: r.transferReference || "",
      currency: r.currency || "",
      amountCents: Number(r.amountCents || 0),
      status: r.status, createdAt: Number(r.createdAt || 0)
    });
  }
  transfers.sort((a, b) => a.createdAt - b.createdAt);
  return { count: transfers.length, transfers };
}

async function reconcileCheckingTransfers(env, body) {
  let references;
  if (Array.isArray(body.references) && body.references.length) {
    if (body.references.length > 100) throw new HttpError(400, "Maximum 100 transfer references per request.");
    references = body.references.map(cleanId).filter(Boolean);
  } else {
    const pending = await listCheckingTransfers(env);
    references = pending.transfers.map(x => x.reference).filter(Boolean);
  }
  references = Array.from(new Set(references));
  const results = [];
  for (const reference of references) {
    try {
      results.push(await reconcileOneTransfer(env, reference));
    } catch (error) {
      results.push({
        reference, status: "checking", resolved: false,
        message: error.message || "Transfer verification failed."
      });
    }
  }
  return {
    success: true,
    checked: results.length,
    resolved: results.filter(x => x.resolved).length,
    unresolved: results.filter(x => !x.resolved).length,
    results
  };
}

async function reconcileOneTransfer(env, reference) {
  reference = cleanId(reference);
  if (!reference) throw new HttpError(400, "Invalid transfer reference.");
  const seller = await firebaseGet(env, "paystackTransfers/" + reference);
  const platform = await firebaseGet(env, "platformPayoutTransfers/" + reference);
  const transfer = seller || platform;
  if (!transfer) return { reference, status: "not_found", resolved: false };

  let verified;
  try {
    verified = await paystackRequest(env, "/transfer/verify/" + encodeURIComponent(reference), "GET");
  } catch (error) {
    return {
      reference, status: "checking", resolved: false,
      message: "Paystack could not confirm the transfer. Funds remain reserved."
    };
  }
  if (!verified || String(verified.reference || "") !== reference) {
    return { reference, status: "checking", resolved: false, message: "Paystack reference mismatch." };
  }
  if (Number(verified.amount) !== Number(transfer.amountCents) ||
      String(verified.currency || "").toUpperCase() !== String(transfer.currency || "").toUpperCase()) {
    return { reference, status: "checking", resolved: false, message: "Paystack amount or currency mismatch." };
  }
  const status = String(verified.status || "").toLowerCase();
  if (!["success", "failed", "reversed"].includes(status)) {
    return { reference, status: "checking", resolved: false, message: "Transfer is pending; no wallet changes were made." };
  }
  const eventName = status === "success" ? "transfer.success" :
    status === "failed" ? "transfer.failed" : "transfer.reversed";
  await handleTransferWebhook(env, eventName, verified);
  return { reference, status, resolved: true };
}

// ------------------------- Seller order view -------------------------

async function getSellerOrders(env, uid) {
  const payments = await firebaseGet(env, "payments") || {};
  const orders = Object.keys(payments).map(ref => Object.assign({ reference: ref }, payments[ref]))
    .filter(p => p.sellerUid === uid && p.status === "paid")
    .sort((a, b) => Number(b.paidAt || b.createdAt || 0) - Number(a.paidAt || a.createdAt || 0));
  return { orders };
}

// ------------------------- Crypto / encoding helpers -------------------------

function randomId(length) {
  const bytes = new Uint8Array(Math.ceil(length));
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map(b => (b % 36).toString(36)).join("").slice(0, length);
}

function base64Url(value) {
  return btoa(unescape(encodeURIComponent(value))).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function bytesToBase64Url(bytes) {
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}
function bytesToHex(bytes) {
  return Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
}
async function sha1Hex(value) {
  const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(value));
  return bytesToHex(new Uint8Array(digest));
}
function dataUrlToBytes(dataUrl) {
  const match = dataUrl.match(/^data:([^;,]+)?(;base64)?,([\s\S]*)$/);
  if (!match) throw new HttpError(400, "Invalid file data URL.");
  const payload = match[3];
  if (match[2]) {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  return new TextEncoder().encode(decodeURIComponent(payload));
}
