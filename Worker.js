// FILEORA API
const CONFIG = {
  APP_NAME: "FILEORA",
  ADMIN_EMAIL: "brianyt945@gmail.com",
  CURRENCY: "USD",
  COMMISSION_PERCENT: 15,
  SELLER_PERCENT: 85,
  MIN_WITHDRAWAL_CENTS: 200,
  MAX_BODY_SIZE: 1024 * 1024,
  FIREBASE_PROJECT_ID: "fileora-7bf62",
  PAYSTACK_CALLBACK:
    "https://fileora-api.brianyt945.workers.dev/payment/callback"
};

let cachedFirebaseToken = null;
let firebaseTokenExpiry = 0;

class HttpError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status || 400;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const method = request.method;

    const headers = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Content-Type": "application/json"
    };

    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }

    try {
      if (
        !env.FIREBASE_SERVICE_ACCOUNT ||
        !env.FIREBASE_DATABASE_URL ||
        !env.FIREBASE_WEB_API_KEY ||
        !env.PAYSTACK_SECRET_KEY
      ) {
        throw new HttpError(
          "Backend configuration incomplete. Check Cloudflare variables.",
          503
        );
      }

      // Public health endpoint
      if (url.pathname === "/" && method === "GET") {
        return response({
          success: true,
          app: "FILEORA API",
          status: "online",
          currency: CONFIG.CURRENCY
        }, 200, headers);
      }

      if (url.pathname === "/health" && method === "GET") {
        await firebaseGet(env, "products");

        return response({
          success: true,
          firebase: "connected",
          backend: "online"
        }, 200, headers);
      }

      // Paystack webhook
      if (
        url.pathname === "/paystack/webhook" &&
        method === "POST"
      ) {
        const raw = await request.text();

        const signature =
          request.headers.get("x-paystack-signature");

        const valid = await verifyPaystackSignature(
          raw,
          signature,
          env.PAYSTACK_SECRET_KEY
        );

        if (!valid) {
          throw new HttpError("Invalid Paystack signature.", 401);
        }

        let event;

        try {
          event = JSON.parse(raw);
        } catch (e) {
          throw new HttpError("Invalid webhook JSON.", 400);
        }

        if (
          event.event === "charge.success" &&
          event.data &&
          event.data.reference
        ) {
          await completePayment(env, event.data.reference);
        }

        return response({ received: true }, 200, headers);
      }

      // Paystack callback
      if (
        url.pathname === "/payment/callback" &&
        method === "GET"
      ) {
        const reference = cleanId(
          url.searchParams.get("reference")
        );

        if (!reference) {
          throw new HttpError("Missing payment reference.", 400);
        }

        const paid = await completePayment(env, reference);

        return response({
          success: paid,
          message: paid
            ? "Payment verified. Return to FILEORA."
            : "Payment has not yet been confirmed."
        }, 200, headers);
      }

      // All remaining routes require Firebase authentication.
      const user = await authenticate(request, env);

      if (
        url.pathname === "/api/me" &&
        method === "GET"
      ) {
        return response({
          success: true,
          uid: user.uid,
          email: user.email
        }, 200, headers);
      }

      // ------------------------------------------------
      // INITIALIZE PAYMENT
      // ------------------------------------------------

      if (
        url.pathname === "/api/payments/initialize" &&
        method === "POST"
      ) {
        const body = await readBody(request);
        const productId = cleanId(body.productId);

        if (!productId) {
          throw new HttpError("Product ID required.", 400);
        }

        const product = await firebaseGet(
          env,
          "products/" + productId
        );

        if (!product || !product.title) {
          throw new HttpError("Product not found.", 404);
        }

        const price = Number(product.price);

        if (!Number.isFinite(price) || price <= 0) {
          throw new HttpError("Invalid product price.", 400);
        }

        if (price < 2) {
          throw new HttpError(
            "This product is below the configured $2 minimum. Confirm the current Paystack minimum for your account before changing this limit.",
            400
          );
        }

        if (
          !product.sellerUid ||
          product.sellerUid === user.uid
        ) {
          throw new HttpError(
            "Invalid seller or you cannot purchase your own product.",
            400
          );
        }

        const amountCents = Math.round(price * 100);
        const reference =
          "FILEORA_" +
          crypto.randomUUID().replace(/-/g, "");

        const pending = {
          reference: reference,
          productId: productId,
          buyerUid: user.uid,
          buyerEmail: user.email,
          sellerUid: product.sellerUid,
          amountCents: amountCents,
          currency: CONFIG.CURRENCY,
          status: "pending",
          createdAt: Date.now()
        };

        await firebasePut(
          env,
          "payments/" + reference,
          pending
        );

        const paystackResponse = await fetch(
          "https://api.paystack.co/transaction/initialize",
          {
            method: "POST",
            headers: {
              "Authorization":
                "Bearer " + env.PAYSTACK_SECRET_KEY,
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              email: user.email,
              amount: amountCents,
              currency: CONFIG.CURRENCY,
              reference: reference,
              callback_url: CONFIG.PAYSTACK_CALLBACK,
              metadata: {
                app: CONFIG.APP_NAME,
                productId: productId,
                buyerUid: user.uid,
                sellerUid: product.sellerUid
              }
            })
          }
        );

        const result = await paystackResponse.json();

        if (
          !paystackResponse.ok ||
          !result.status ||
          !result.data ||
          !result.data.authorization_url
        ) {
          await firebasePatch(
            env,
            "payments/" + reference,
            { status: "initialization_failed" }
          );

          throw new HttpError(
            result.message ||
            "Paystack could not initialize payment.",
            502
          );
        }

        await firebasePatch(
          env,
          "payments/" + reference,
          {
            accessCode: result.data.access_code
          }
        );

        return response({
          success: true,
          reference: reference,
          authorizationUrl:
            result.data.authorization_url
        }, 200, headers);
      }

      // ------------------------------------------------
      // VERIFY PAYMENT
      // ------------------------------------------------

      if (
        url.pathname === "/api/payments/verify" &&
        method === "POST"
      ) {
        const body = await readBody(request);
        const reference = cleanId(body.reference);

        if (!reference) {
          throw new HttpError("Reference required.", 400);
        }

        const payment = await firebaseGet(
          env,
          "payments/" + reference
        );

        if (
          !payment ||
          payment.buyerUid !== user.uid
        ) {
          throw new HttpError("Payment not found.", 404);
        }

        const result = await completePayment(
          env,
          reference
        );

        return response({
          success: result,
          message: result
            ? "Payment verified."
            : "Payment not yet confirmed."
        }, 200, headers);
      }

      // ------------------------------------------------
      // AUTHORIZE DOWNLOAD
      // ------------------------------------------------

      if (
        url.pathname === "/api/downloads/authorize" &&
        method === "POST"
      ) {
        const body = await readBody(request);
        const productId = cleanId(body.productId);

        if (!productId) {
          throw new HttpError("Product ID required.", 400);
        }

        const product = await firebaseGet(
          env,
          "products/" + productId
        );

        if (!product) {
          throw new HttpError("Product not found.", 404);
        }

        const price = Number(product.price);

        if (!Number.isFinite(price) || price < 0) {
          throw new HttpError("Invalid product price.", 400);
        }

        let purchase = null;

        if (price > 0) {
          purchase = await firebaseGet(
            env,
            "purchases/" + user.uid + "/" + productId
          );

          if (!purchase || purchase.status !== "paid") {
            throw new HttpError(
              "Purchase required before downloading.",
              403
            );
          }
        }

        if (!product.fileUrl) {
          throw new HttpError(
            "Download file unavailable.",
            404
          );
        }

        const downloadRecord = {
          buyerUid: user.uid,
          productId: productId,
          status: "authorized",
          authorizedAt: Date.now(),
          purchaseReference:
            purchase ? purchase.reference : null
        };

        await firebasePut(
          env,
          "downloads/" + user.uid + "/" + productId,
          downloadRecord
        );

        return response({
          success: true,
          downloadUrl: product.fileUrl,
          message: "Download authorized."
        }, 200, headers);
      }

      // ------------------------------------------------
      // SUBMIT REVIEW
      // ------------------------------------------------

      if (
        url.pathname === "/api/reviews" &&
        method === "POST"
      ) {
        const body = await readBody(request);
        const productId = cleanId(body.productId);
        const rating = Number(body.rating);
        const comment = String(
          body.comment || ""
        ).trim();

        if (
          !productId ||
          !Number.isInteger(rating) ||
          rating < 1 ||
          rating > 5 ||
          !comment ||
          comment.length > 2000
        ) {
          throw new HttpError(
            "Invalid review details.",
            400
          );
        }

        const product = await firebaseGet(
          env,
          "products/" + productId
        );

        if (!product) {
          throw new HttpError("Product not found.", 404);
        }

        const purchase = await firebaseGet(
          env,
          "purchases/" + user.uid + "/" + productId
        );

        const download = await firebaseGet(
          env,
          "downloads/" + user.uid + "/" + productId
        );

        const eligible =
          (purchase && purchase.status === "paid") ||
          (
            Number(product.price) === 0 &&
            download &&
            download.status === "authorized"
          );

        if (!eligible) {
          throw new HttpError(
            "Download or purchase this product before reviewing.",
            403
          );
        }

        const reviewPath =
          "reviews/" + productId + "/" + user.uid;

        const existing = await firebaseGet(
          env,
          reviewPath
        );

        if (existing) {
          throw new HttpError(
            "You have already reviewed this product.",
            409
          );
        }

        const profile = await firebaseGet(
          env,
          "users/" + user.uid
        );

        const review = {
          buyerUid: user.uid,
          name:
            profile && profile.name
              ? String(profile.name).slice(0, 80)
              : "Buyer",
          rating: rating,
          comment: comment,
          createdAt: Date.now(),
          verifiedPurchase:
            !!(purchase && purchase.status === "paid")
        };

        await firebasePut(
          env,
          reviewPath,
          review
        );

        return response({
          success: true,
          message: "Review submitted."
        }, 201, headers);
      }

      // ------------------------------------------------
      // SELLER EARNINGS
      // ------------------------------------------------

      if (
        url.pathname === "/api/seller/earnings" &&
        method === "GET"
      ) {
        const wallet = await firebaseGet(
          env,
          "sellerWallets/" + user.uid
        );

        const available = wallet
          ? Number(wallet.availableCents || 0)
          : 0;

        const reserved = wallet
          ? Number(wallet.reservedCents || 0)
          : 0;

        return response({
          success: true,
          currency: CONFIG.CURRENCY,
          available: available / 100,
          reserved: reserved / 100,
          minimumWithdrawal:
            CONFIG.MIN_WITHDRAWAL_CENTS / 100
        }, 200, headers);
      }

      // ------------------------------------------------
      // REQUEST WITHDRAWAL
      // ------------------------------------------------

      if (
        url.pathname === "/api/withdrawals" &&
        method === "POST"
      ) {
        const body = await readBody(request);
        const amount = Number(body.amount);

        if (
          !Number.isFinite(amount) ||
          amount <= 0
        ) {
          throw new HttpError(
            "Enter a valid withdrawal amount.",
            400
          );
        }

        const amountCents = Math.round(amount * 100);

        if (
          amountCents <
          CONFIG.MIN_WITHDRAWAL_CENTS
        ) {
          throw new HttpError(
            "Minimum withdrawal is $2 USD.",
            400
          );
        }

        const payoutMethod = String(
          body.payoutMethod || ""
        ).trim();

        if (
          !payoutMethod ||
          payoutMethod.length > 80
        ) {
          throw new HttpError(
            "Enter a valid payout method.",
            400
          );
        }

        const requestId = crypto.randomUUID();

        // Reserve the balance atomically.
        const reserved = await updateWalletOnce(
          env,
          user.uid,
          "withdraw_reserve_" + requestId,
          function(wallet) {
            if (wallet.availableCents < amountCents) {
              throw new HttpError(
                "Insufficient available balance.",
                400
              );
            }

            wallet.availableCents -= amountCents;
            wallet.reservedCents += amountCents;
          }
        );

        const withdrawal = {
          requestId: requestId,
          sellerUid: user.uid,
          amountCents: amountCents,
          currency: CONFIG.CURRENCY,
          payoutMethod: payoutMethod,
          status: "pending",
          createdAt: Date.now()
        };

        try {
          await firebasePut(
            env,
            "withdrawals/" + user.uid + "/" + requestId,
            withdrawal
          );
        } catch (error) {
          // Release reserved money if record creation fails.
          await updateWalletOnce(
            env,
            user.uid,
            "withdraw_rollback_" + requestId,
            function(wallet) {
              wallet.reservedCents = Math.max(
                0,
                wallet.reservedCents - amountCents
              );
              wallet.availableCents += amountCents;
            }
          );

          throw error;
        }

        return response({
          success: true,
          requestId: requestId,
          status: "pending",
          message: "Withdrawal request submitted for review."
        }, 201, headers);
      }

      // ------------------------------------------------
      // ADMIN WITHDRAWAL MANAGEMENT
      // ------------------------------------------------

      if (
        url.pathname === "/api/admin/withdrawal" &&
        method === "POST"
      ) {
        await requireAdmin(user);

        const body = await readBody(request);
        const sellerUid = cleanId(body.sellerUid);
        const requestId = cleanId(body.requestId);
        const action = String(body.action || "");

        if (
          !sellerUid ||
          !requestId ||
          !["approve", "reject", "mark_paid"].includes(action)
        ) {
          throw new HttpError(
            "Invalid admin request.",
            400
          );
        }

        const path =
          "withdrawals/" + sellerUid + "/" + requestId;

        const withdrawal = await firebaseGet(env, path);

        if (!withdrawal) {
          throw new HttpError(
            "Withdrawal not found.",
            404
          );
        }

        const amountCents =
          Number(withdrawal.amountCents || 0);

        if (
          !Number.isSafeInteger(amountCents) ||
          amountCents <= 0
        ) {
          throw new HttpError(
            "Invalid withdrawal amount.",
            400
          );
        }

        if (action === "approve") {
          if (withdrawal.status !== "pending") {
            throw new HttpError(
              "Request is not pending.",
              409
            );
          }

          withdrawal.status = "approved";
          withdrawal.approvedAt = Date.now();
        }

        if (action === "reject") {
          if (
            withdrawal.status !== "pending" &&
            withdrawal.status !== "approved"
          ) {
            throw new HttpError(
              "Cannot reject this request.",
              409
            );
          }

          // Return reserved funds exactly once.
          await updateWalletOnce(
            env,
            sellerUid,
            "withdraw_reject_" + requestId,
            function(wallet) {
              if (wallet.reservedCents < amountCents) {
                throw new HttpError(
                  "Reserved balance is inconsistent.",
                  409
                );
              }

              wallet.reservedCents -= amountCents;
              wallet.availableCents += amountCents;
            }
          );

          withdrawal.status = "rejected";
          withdrawal.rejectedAt = Date.now();
          withdrawal.adminNote =
            String(body.note || "").slice(0, 500);
        }

        if (action === "mark_paid") {
          if (withdrawal.status !== "approved") {
            throw new HttpError(
              "Approve the request before marking it paid.",
              409
            );
          }

          // Deduct reserved funds exactly once.
          await updateWalletOnce(
            env,
            sellerUid,
            "withdraw_paid_" + requestId,
            function(wallet) {
              if (wallet.reservedCents < amountCents) {
                throw new HttpError(
                  "Reserved balance is inconsistent.",
                  409
                );
              }

              wallet.reservedCents -= amountCents;
            }
          );

          withdrawal.status = "paid";
          withdrawal.paidAt = Date.now();
          withdrawal.adminNote =
            String(body.note || "").slice(0, 500);
        }

        withdrawal.updatedAt = Date.now();

        await firebasePut(env, path, withdrawal);

        return response({
          success: true,
          withdrawal: withdrawal
        }, 200, headers);
      }

      return response({
        success: false,
        error: "Endpoint not found."
      }, 404, headers);

    } catch (error) {
      const status =
        error instanceof HttpError
          ? error.status
          : 500;

      return response({
        success: false,
        error: error.message || "Server error."
      }, status, headers);
    }
  }
};

// ====================================================
// RESPONSE
// ====================================================

function response(data, status, headers) {
  return new Response(
    JSON.stringify(data),
    {
      status: status,
      headers: headers
    }
  );
}

// ====================================================
// INPUT VALIDATION
// ====================================================

async function readBody(request) {
  const text = await request.text();

  if (text.length > CONFIG.MAX_BODY_SIZE) {
    throw new HttpError("Request too large.", 413);
  }

  try {
    const value = JSON.parse(text || "{}");

    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value)
    ) {
      throw new Error("Invalid object.");
    }

    return value;
  } catch (error) {
    throw new HttpError("Invalid JSON request.", 400);
  }
}

function cleanId(value) {
  const id = String(value || "").trim();

  if (!/^[a-zA-Z0-9_-]{1,180}$/.test(id)) {
    return "";
  }

  return id;
}

// ====================================================
// FIREBASE AUTHENTICATION
// ====================================================

async function authenticate(request, env) {
  const authorization =
    request.headers.get("Authorization") || "";

  if (!authorization.startsWith("Bearer ")) {
    throw new HttpError(
      "Authentication required.",
      401
    );
  }

  const idToken = authorization.substring(7).trim();

  if (!idToken || idToken.length > 10000) {
    throw new HttpError(
      "Invalid Firebase login.",
      401
    );
  }

  const lookupUrl =
    "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" +
    encodeURIComponent(env.FIREBASE_WEB_API_KEY);

  const result = await fetch(lookupUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      idToken: idToken
    })
  });

  if (!result.ok) {
    throw new HttpError(
      "Invalid or expired Firebase login.",
      401
    );
  }

  const data = await result.json();

  if (
    !data.users ||
    !data.users.length ||
    !data.users[0].localId
  ) {
    throw new HttpError(
      "Firebase user not found.",
      401
    );
  }

  const account = data.users[0];

  return {
    uid: account.localId,
    email: String(
      account.email || ""
    ).toLowerCase()
  };
}

async function requireAdmin(user) {
  if (
    user.email !== CONFIG.ADMIN_EMAIL.toLowerCase()
  ) {
    throw new HttpError(
      "Administrator access required.",
      403
    );
  }
}

// ====================================================
// FIREBASE ADMIN ACCESS TOKEN
// ====================================================

async function getFirebaseAccessToken(env) {
  if (
    cachedFirebaseToken &&
    Date.now() < firebaseTokenExpiry
  ) {
    return cachedFirebaseToken;
  }

  let service;

  try {
    service = JSON.parse(
      env.FIREBASE_SERVICE_ACCOUNT
    );
  } catch (error) {
    throw new Error(
      "Invalid Firebase service account JSON."
    );
  }

  if (
    service.project_id !== CONFIG.FIREBASE_PROJECT_ID ||
    !service.client_email ||
    !service.private_key
  ) {
    throw new Error(
      "Firebase service account does not match FILEORA."
    );
  }

  const now = Math.floor(Date.now() / 1000);

  const header = base64url(
    JSON.stringify({
      alg: "RS256",
      typ: "JWT"
    })
  );

  const claim = base64url(
    JSON.stringify({
      iss: service.client_email,
      scope:
        "https://www.googleapis.com/auth/firebase.database " +
        "https://www.googleapis.com/auth/userinfo.email",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 3600
    })
  );

  const unsigned = header + "." + claim;

  const pem = service.private_key
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "")
    .replace(/\s/g, "");

  const binary = Uint8Array.from(
    atob(pem),
    function(c) {
      return c.charCodeAt(0);
    }
  );

  const key = await crypto.subtle.importKey(
    "pkcs8",
    binary,
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256"
    },
    false,
    ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(unsigned)
  );

  const jwt =
    unsigned + "." +
    base64urlBytes(new Uint8Array(signature));

  const tokenResponse = await fetch(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: {
        "Content-Type":
          "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        grant_type:
          "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt
      })
    }
  );

  const tokenData = await tokenResponse.json();

  if (
    !tokenResponse.ok ||
    !tokenData.access_token
  ) {
    throw new Error(
      "Firebase service authentication failed."
    );
  }

  cachedFirebaseToken = tokenData.access_token;

  firebaseTokenExpiry =
    Date.now() +
    (
      Number(tokenData.expires_in || 3600) - 120
    ) * 1000;

  return cachedFirebaseToken;
}

// ====================================================
// FIREBASE DATABASE REQUESTS
// ====================================================

function firebaseUrl(env, path) {
  const base = env.FIREBASE_DATABASE_URL
    .replace(/\/$/, "");

  const cleanPath = String(path)
    .split("/")
    .map(encodeURIComponent)
    .join("/");

  return base + "/" + cleanPath + ".json";
}

async function firebaseRequest(
  env,
  path,
  method,
  body,
  extraHeaders
) {
  const token = await getFirebaseAccessToken(env);

  const headers = {
    "Authorization": "Bearer " + token,
    "Content-Type": "application/json"
  };

  if (extraHeaders) {
    Object.keys(extraHeaders).forEach(function(key) {
      headers[key] = extraHeaders[key];
    });
  }

  const result = await fetch(
    firebaseUrl(env, path),
    {
      method: method,
      headers: headers,
      body:
        body === undefined
          ? undefined
          : JSON.stringify(body)
    }
  );

  if (!result.ok) {
    const detail = await result.text();

    throw new Error(
      "Firebase database request failed: HTTP " +
      result.status + ". " + detail.slice(0, 300)
    );
  }

  if (result.status === 204) {
    return null;
  }

  const text = await result.text();

  return text ? JSON.parse(text) : null;
}

async function firebaseGet(env, path) {
  return await firebaseRequest(
    env,
    path,
    "GET"
  );
}

async function firebasePut(env, path, value) {
  return await firebaseRequest(
    env,
    path,
    "PUT",
    value
  );
}

async function firebasePatch(env, path, value) {
  return await firebaseRequest(
    env,
    path,
    "PATCH",
    value
  );
}

// Get a Firebase value and its ETag for safe updates.
async function firebaseGetWithEtag(env, path) {
  const token = await getFirebaseAccessToken(env);

  const result = await fetch(
    firebaseUrl(env, path),
    {
      method: "GET",
      headers: {
        "Authorization": "Bearer " + token,
        "X-Firebase-ETag": "true"
      }
    }
  );

  if (!result.ok) {
    throw new Error(
      "Could not read Firebase transaction data."
    );
  }

  return {
    value: await result.json(),
    etag: result.headers.get("ETag")
  };
}

// Conditional PUT: returns false if another update won.
async function firebaseConditionalPut(
  env,
  path,
  value,
  etag
) {
  const token = await getFirebaseAccessToken(env);

  const result = await fetch(
    firebaseUrl(env, path),
    {
      method: "PUT",
      headers: {
        "Authorization": "Bearer " + token,
        "Content-Type": "application/json",
        "If-Match": etag
      },
      body: JSON.stringify(value)
    }
  );

  if (result.status === 412) {
    return false;
  }

  if (!result.ok) {
    throw new Error(
      "Firebase conditional update failed."
    );
  }

  return true;
}

// ====================================================
// SAFE WALLET UPDATES
// ====================================================

async function updateWalletOnce(
  env,
  uid,
  operationId,
  change
) {
  const path = "sellerWallets/" + uid;

  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await firebaseGetWithEtag(
      env,
      path
    );

    const wallet = current.value || {
      availableCents: 0,
      reservedCents: 0,
      processedOperations: {}
    };

    wallet.availableCents =
      Number(wallet.availableCents || 0);

    wallet.reservedCents =
      Number(wallet.reservedCents || 0);

    if (
      !Number.isSafeInteger(wallet.availableCents) ||
      !Number.isSafeInteger(wallet.reservedCents) ||
      wallet.availableCents < 0 ||
      wallet.reservedCents < 0
    ) {
      throw new Error("Invalid seller wallet balance.");
    }

    if (!wallet.processedOperations) {
      wallet.processedOperations = {};
    }

    if (wallet.processedOperations[operationId]) {
      return false;
    }

    change(wallet);

    if (
      !Number.isSafeInteger(wallet.availableCents) ||
      !Number.isSafeInteger(wallet.reservedCents) ||
      wallet.availableCents < 0 ||
      wallet.reservedCents < 0
    ) {
      throw new Error(
        "Wallet update would create an invalid balance."
      );
    }

    wallet.processedOperations[operationId] = Date.now();

    const saved = await firebaseConditionalPut(
      env,
      path,
      wallet,
      current.etag
    );

    if (saved) {
      return true;
    }
  }

  throw new Error(
    "Wallet is busy. Please retry the request."
  );
}

// ====================================================
// PAYSTACK SIGNATURE
// ====================================================

async function verifyPaystackSignature(
  raw,
  signature,
  secret
) {
  if (!signature) {
    return false;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    {
      name: "HMAC",
      hash: "SHA-512"
    },
    false,
    ["sign"]
  );

  const signed = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(raw)
  );

  const expected = toHex(
    new Uint8Array(signed)
  );

  return timingSafeEqual(
    expected.toLowerCase(),
    String(signature).toLowerCase()
  );
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) {
    return false;
  }

  let difference = 0;

  for (let i = 0; i < a.length; i++) {
    difference |=
      a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return difference === 0;
}

// ====================================================
// COMPLETE AND RECORD A PAYMENT
// ====================================================

async function completePayment(env, reference) {
  reference = cleanId(reference);

  if (!reference) {
    throw new HttpError(
      "Invalid payment reference.",
      400
    );
  }

  const payment = await firebaseGet(
    env,
    "payments/" + reference
  );

  if (!payment) {
    throw new HttpError(
      "Payment reference not found.",
      404
    );
  }

  if (payment.status === "paid") {
    return true;
  }

  if (
    payment.status !== "pending" &&
    payment.status !== "processing"
  ) {
    return false;
  }

  const result = await fetch(
    "https://api.paystack.co/transaction/verify/" +
    encodeURIComponent(reference),
    {
      headers: {
        "Authorization":
          "Bearer " + env.PAYSTACK_SECRET_KEY
      }
    }
  );

  const verification = await result.json();

  if (
    !result.ok ||
    !verification.status ||
    !verification.data ||
    verification.data.status !== "success"
  ) {
    return false;
  }

  const transaction = verification.data;

  if (
    transaction.reference !== reference ||
    Number(transaction.amount) !==
      Number(payment.amountCents) ||
    transaction.currency !== CONFIG.CURRENCY
  ) {
    throw new Error(
      "Payment reference, amount or currency mismatch."
    );
  }

  if (
    !payment.buyerUid ||
    !payment.sellerUid ||
    !payment.productId ||
    payment.buyerUid === payment.sellerUid
  ) {
    throw new Error(
      "Invalid payment ownership information."
    );
  }

  const amountCents = Number(payment.amountCents);

  if (
    !Number.isSafeInteger(amountCents) ||
    amountCents <= 0
  ) {
    throw new Error("Invalid payment amount.");
  }

  const commissionCents = Math.round(
    amountCents *
    CONFIG.COMMISSION_PERCENT / 100
  );

  const sellerCents =
    amountCents - commissionCents;

  const now = Date.now();

  // Credit the seller wallet exactly once.
  await updateWalletOnce(
    env,
    payment.sellerUid,
    "payment_" + reference,
    function(wallet) {
      wallet.availableCents += sellerCents;
    }
  );

  const purchase = {
    productId: payment.productId,
    buyerUid: payment.buyerUid,
    sellerUid: payment.sellerUid,
    amountCents: amountCents,
    currency: CONFIG.CURRENCY,
    status: "paid",
    reference: reference,
    paidAt: now
  };

  // Record purchase.
  await firebasePut(
    env,
    "purchases/" +
      payment.buyerUid + "/" +
      payment.productId,
    purchase
  );

  // Record seller earnings.
  await firebasePut(
    env,
    "sellerEarnings/" +
      payment.sellerUid + "/" +
      reference,
    {
      reference: reference,
      productId: payment.productId,
      grossCents: amountCents,
      commissionCents: commissionCents,
      sellerCents: sellerCents,
      currency: CONFIG.CURRENCY,
      createdAt: now
    }
  );

  // Keep a separate credit ledger entry.
  await firebasePut(
    env,
    "sellerWalletCredits/" +
      payment.sellerUid + "/" +
      reference,
    {
      amountCents: sellerCents,
      reference: reference,
      createdAt: now
    }
  );

  await firebasePatch(
    env,
    "payments/" + reference,
    {
      status: "paid",
      verifiedAt: now,
      commissionCents: commissionCents,
      sellerCents: sellerCents
    }
  );

  return true;
}

// ====================================================
// ENCODING
// ====================================================

function base64url(value) {
  return btoa(
    unescape(encodeURIComponent(value))
  )
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function base64urlBytes(bytes) {
  let binary = "";

  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }

  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function toHex(bytes) {
  return Array.from(bytes)
    .map(function(b) {
      return b.toString(16).padStart(2, "0");
    })
    .join("");
}
