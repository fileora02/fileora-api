// ============================================================
// FILEORA API — COMPLETE UPDATED WORKER
// USD + KES checkout, separate wallets, individual withdrawals,
// treasurer bulk payouts, Paystack M-PESA/bank recipients.
// Review eligibility requires a completed download of the
// exact product by the authenticated buyer.
// ============================================================

const CONFIG = {
  APP_NAME: "FILEORA",
  ADMIN_EMAIL: "brianyt945@gmail.com",
  COMMISSION_PERCENT: 15,
  SELLER_PERCENT: 85,
  MIN_WITHDRAWAL_CENTS: 200,
  MAX_BODY_SIZE: 1024 * 1024,
  MAX_SELLER_FILE_SIZE: 5 * 1024 * 1024,
  DOWNLOAD_LINK_SECONDS: 600,
  FIREBASE_PROJECT_ID: "fileora-7bf62",
  CLOUDINARY_CLOUD: "gantywfj",
  CLOUDINARY_FOLDER: "fileora/downloads",
  PAYSTACK_CALLBACK: "https://fileora-api.brianyt945.workers.dev/payment/callback",
  FX_URL: "https://open.er-api.com/v6/latest/USD",
  FX_MAX_AGE_MS: 24 * 60 * 60 * 1000
};

let cachedFirebaseToken = null;
let firebaseTokenExpiry = 0;
let cachedKesRate = null;
let cachedKesRateAt = 0;

class HttpError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status || 400;
  }
}

function requirePaystack(env) {
  if (!env.PAYSTACK_SECRET_KEY || !String(env.PAYSTACK_SECRET_KEY).trim()) {
    throw new HttpError("Paystack is not configured.", 503);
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

    if (method === "OPTIONS") return new Response(null, { status: 204, headers });

    try {
      if (!env.FIREBASE_SERVICE_ACCOUNT || !env.FIREBASE_DATABASE_URL || !env.FIREBASE_WEB_API_KEY) {
        throw new HttpError("Firebase backend configuration incomplete. Check Cloudflare variables.", 503);
      }

      if (url.pathname === "/" && method === "GET") {
        return response({
          success: true,
          app: "FILEORA API",
          status: "online",
          currencies: ["USD", "KES"],
          withdrawalMinimum: { USD: 2, KES: "USD 2 equivalent at current exchange rate" }
        }, 200, headers);
      }

      if (url.pathname === "/health" && method === "GET") {
        await firebaseGet(env, "products");
        return response({ success: true, firebase: "connected", backend: "online" }, 200, headers);
      }

      // Paystack webhook: payment and transfer events.
      if (url.pathname === "/paystack/webhook" && method === "POST") {
        requirePaystack(env);
        const raw = await request.text();
        const signature = request.headers.get("x-paystack-signature");

        if (!await verifyPaystackSignature(raw, signature, env.PAYSTACK_SECRET_KEY)) {
          throw new HttpError("Invalid Paystack signature.", 401);
        }

        let event;
        try {
          event = JSON.parse(raw);
        } catch (e) {
          throw new HttpError("Invalid webhook JSON.", 400);
        }

        if (event.event === "charge.success" && event.data && event.data.reference) {
          await completePayment(env, event.data.reference);
        }

        if (event.data && event.data.reference &&
            ["transfer.success", "transfer.failed", "transfer.reversed"].includes(event.event)) {
          await handleTransferWebhook(env, event.event, event.data);
        }

        return response({ received: true }, 200, headers);
      }

      if (url.pathname === "/payment/callback" && method === "GET") {
        requirePaystack(env);
        const reference = cleanId(url.searchParams.get("reference"));
        if (!reference) throw new HttpError("Missing payment reference.", 400);
        const paid = await completePayment(env, reference);

        return response({
          success: paid,
          message: paid ? "Payment verified. Return to FILEORA." : "Payment has not yet been confirmed."
        }, 200, headers);
      }

      const user = await authenticate(request, env);

      if (url.pathname === "/api/me" && method === "GET") {
        return response({ success: true, uid: user.uid, email: user.email }, 200, headers);
      }

      // Seller's confirmed paid orders.
      if (url.pathname === "/api/seller/orders" && method === "GET") {
        const allPayments = await firebaseGet(env, "payments");
        const orders = [];

        if (allPayments && typeof allPayments === "object") {
          for (const reference of Object.keys(allPayments)) {
            const p = allPayments[reference];
            if (!p || p.sellerUid !== user.uid || p.status !== "paid") continue;

            orders.push({
              reference,
              productId: p.productId || "",
              buyerUid: p.buyerUid || "",
              amountCents: Number(p.amountCents || 0),
              currency: p.currency || "USD",
              status: p.status,
              paidAt: Number(p.verifiedAt || p.createdAt || 0)
            });
          }
        }

        orders.sort(function(a, b) {
          return b.paidAt - a.paidAt;
        });

        const latest = orders.slice(0, 100);

        const detailed = await Promise.all(latest.map(async function(order) {
          let productTitle = "Product unavailable";
          let buyerName = "Buyer";

          try {
            const p = await firebaseGet(env, "products/" + order.productId);
            if (p && p.title) productTitle = String(p.title).slice(0, 150);
          } catch (e) {}

          try {
            const b = await firebaseGet(env, "users/" + order.buyerUid);
            if (b && b.name) buyerName = String(b.name).slice(0, 80);
          } catch (e) {}

          return {
            reference: order.reference,
            productId: order.productId,
            productTitle,
            buyerUid: order.buyerUid,
            buyerName,
            amount: order.amountCents / 100,
            currency: order.currency,
            status: order.status,
            paidAt: order.paidAt
          };
        }));

        return response({
          success: true,
          count: detailed.length,
          totalOrders: orders.length,
          orders: detailed
        }, 200, headers);
      }

      // Secure authenticated Cloudinary raw upload.
      if (url.pathname === "/api/files/upload" && method === "POST") {
        if (!env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
          throw new HttpError("Cloudinary credentials are missing.", 503);
        }

        let form;
        try {
          form = await request.formData();
        } catch (e) {
          throw new HttpError("Invalid multipart upload.", 400);
        }

        const file = form.get("file");
        const displayName = String(form.get("displayName") || "fileora-download").trim();

        if (!file || typeof file.size !== "number" || typeof file.stream !== "function") {
          throw new HttpError("Please select a downloadable file.", 400);
        }

        if (file.size <= 0) {
          throw new HttpError("The selected file is empty.", 400);
        }

        const admin = user.email === CONFIG.ADMIN_EMAIL.toLowerCase();

        if (!admin && file.size > CONFIG.MAX_SELLER_FILE_SIZE) {
          throw new HttpError("Ordinary sellers can upload files up to 5 MB each.", 413);
        }

        const safeName = safeFileName(displayName);
        const publicId = CONFIG.CLOUDINARY_FOLDER + "/" + crypto.randomUUID() + "_" + safeName;
        const timestamp = Math.floor(Date.now() / 1000);

        const parameters = {
          public_id: publicId,
          timestamp: String(timestamp),
          type: "authenticated"
        };

        const signature = await cloudinarySignature(parameters, env.CLOUDINARY_API_SECRET);

        const uploadForm = new FormData();
        uploadForm.append("file", file, safeName);
        uploadForm.append("public_id", publicId);
        uploadForm.append("timestamp", String(timestamp));
        uploadForm.append("type", "authenticated");
        uploadForm.append("api_key", env.CLOUDINARY_API_KEY);
        uploadForm.append("signature", signature);

        const cr = await fetch(
          "https://api.cloudinary.com/v1_1/" + CONFIG.CLOUDINARY_CLOUD + "/raw/upload",
          { method: "POST", body: uploadForm }
        );

        const uploaded = await cr.json();

        if (!cr.ok || !uploaded.asset_id || !uploaded.public_id ||
            uploaded.resource_type !== "raw" || uploaded.type !== "authenticated") {
          throw new HttpError(
            uploaded.error && uploaded.error.message
              ? uploaded.error.message
              : "Secure Cloudinary upload failed.",
            502
          );
        }

        return response({
          success: true,
          file: {
            fileName: safeName,
            assetId: uploaded.asset_id,
            publicId: uploaded.public_id,
            resourceType: "raw",
            deliveryType: "authenticated",
            format: uploaded.format || "",
            version: uploaded.version || 0,
            bytes: uploaded.bytes || file.size,
            ownerUid: user.uid
          }
        }, 200, headers);
      }

      // Current exchange rate for display and checkout.
      if (url.pathname === "/api/exchange-rate" && method === "GET") {
        const rate = await getUsdKesRate();

        return response({
          success: true,
          base: "USD",
          quote: "KES",
          rate,
          source: "ExchangeRate-API",
          fetchedAt: cachedKesRateAt
        }, 200, headers);
      }

      // Initialize USD hosted checkout or KES M-PESA STK push.
      if (url.pathname === "/api/payments/initialize" && method === "POST") {
        requirePaystack(env);

        const body = await readBody(request);
        const productId = cleanId(body.productId);
        const currency = String(body.currency || "USD").toUpperCase();

        if (!productId) throw new HttpError("Product ID required.", 400);

        if (currency !== "USD" && currency !== "KES") {
          throw new HttpError("Choose USD or KES.", 400);
        }

        const product = await firebaseGet(env, "products/" + productId);

        if (!product || !product.title) {
          throw new HttpError("Product not found.", 404);
        }

        const price = Number(product.price);

        if (!Number.isFinite(price) || price <= 0) {
          throw new HttpError("Invalid product price.", 400);
        }

        if (!product.sellerUid || product.sellerUid === user.uid) {
          throw new HttpError("Invalid seller or you cannot purchase your own product.", 400);
        }

        const usdCents = Math.round(price * 100);

        if (!Number.isSafeInteger(usdCents) || usdCents < 1) {
          throw new HttpError("Invalid product price.", 400);
        }

        const reference = "FILEORA_" + crypto.randomUUID().replace(/-/g, "");
        let amountCents = usdCents;
        let exchangeRate = null;

        if (currency === "KES") {
          exchangeRate = await getUsdKesRate();
          amountCents = Math.round((usdCents / 100) * exchangeRate * 100);

          if (!Number.isSafeInteger(amountCents) || amountCents < 1) {
            throw new HttpError("KES amount could not be calculated.", 503);
          }
        }

        const pending = {
          reference,
          productId,
          buyerUid: user.uid,
          buyerEmail: user.email,
          sellerUid: product.sellerUid,
          amountCents,
          originalUsdCents: usdCents,
          currency,
          exchangeRate,
          status: "pending",
          createdAt: Date.now()
        };

        await firebasePut(env, "payments/" + reference, pending);
                    },
            async cancel() {
              try {
                await reader.cancel();
              } catch (e) {}

              try {
                await restoreDownloadStatus(
                  env,
                  filePath,
                  user.uid,
                  productId,
                  wasCompleted,
                  previous
                );
              } catch (e) {}
            }
          }
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "Content-Type": cr.headers.get("Content-Type") || "application/octet-stream",
            "Content-Disposition": "attachment; filename=\"" + fileName + "\"",
            "Content-Length": cr.headers.get("Content-Length") || "",
            "Cache-Control": "no-store",
            "Access-Control-Allow-Origin": "*"
          }
        });
      }

      // ========================================================
      // PRODUCT REVIEWS
      // ========================================================

      if (url.pathname === "/api/reviews" && method === "GET") {
        const productId = cleanId(url.searchParams.get("productId"));
        if (!productId) throw new HttpError("Product ID required.", 400);

        const product = await firebaseGet(env, "products/" + productId);
        if (!product) throw new HttpError("Product not found.", 404);

        const reviews = await firebaseGet(env, "reviews/" + productId);
        const eligibility = await getReviewEligibility(
          env,
          user,
          product,
          productId
        );

        const list = [];

        if (reviews && typeof reviews === "object") {
          for (const uid of Object.keys(reviews)) {
            const r = reviews[uid];
            if (!r || typeof r !== "object") continue;

            list.push({
              userUid: uid,
              name: String(r.name || "Buyer").slice(0, 80),
              rating: Number(r.rating || 0),
              comment: String(r.comment || "").slice(0, 1000),
              createdAt: Number(r.createdAt || 0)
            });
          }
        }

        list.sort(function(a, b) {
          return b.createdAt - a.createdAt;
        });

        return response({
          success: true,
          reviews: list,
          count: list.length,
          eligibility
        }, 200, headers);
      }

      if (url.pathname === "/api/reviews" && method === "POST") {
        const body = await readBody(request);
        const productId = cleanId(body.productId);
        const rating = Number(body.rating);
        const comment = String(body.comment || "").trim().slice(0, 1000);

        if (!productId) throw new HttpError("Product ID required.", 400);

        if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
          throw new HttpError("Rating must be between 1 and 5.", 400);
        }

        if (!comment) throw new HttpError("Please write a review.", 400);

        const product = await firebaseGet(env, "products/" + productId);
        if (!product) throw new HttpError("Product not found.", 404);

        const eligibility = await getReviewEligibility(
          env,
          user,
          product,
          productId
        );

        if (!eligibility.canReview) {
          throw new HttpError(eligibility.canReviewReason, 403);
        }

        const profile = await firebaseGet(env, "users/" + user.uid);
        const review = {
          userUid: user.uid,
          name: String(profile && (profile.name || profile.username) || "Buyer").slice(0, 80),
          rating,
          comment,
          createdAt: Date.now()
        };

        await firebasePut(
          env,
          "reviews/" + productId + "/" + user.uid,
          review
        );

        return response({
          success: true,
          message: "Review submitted successfully.",
          review
        }, 200, headers);
      }

      // ========================================================
      // SELLER EARNINGS
      // ========================================================

      if (url.pathname === "/api/seller/earnings" && method === "GET") {
        const wallet = await firebaseGet(
          env,
          "sellerWallets/" + user.uid
        );

        const earnings = await firebaseGet(
          env,
          "sellerEarnings/" + user.uid
        );

        const withdrawalData = await firebaseGet(
          env,
          "withdrawals/" + user.uid
        );

        const records = [];

        if (earnings && typeof earnings === "object") {
          for (const reference of Object.keys(earnings)) {
            const item = earnings[reference];
            if (!item) continue;

            records.push({
              reference,
              productId: item.productId || "",
              gross: Number(item.grossCents || 0) / 100,
              commission: Number(item.commissionCents || 0) / 100,
              sellerAmount: Number(item.sellerCents || 0) / 100,
              currency: item.currency || "USD",
              createdAt: Number(item.createdAt || 0)
            });
          }
        }

        records.sort(function(a, b) {
          return b.createdAt - a.createdAt;
        });

        const withdrawals = [];

        if (withdrawalData && typeof withdrawalData === "object") {
          for (const requestId of Object.keys(withdrawalData)) {
            const w = withdrawalData[requestId];
            if (!w) continue;

            withdrawals.push({
              requestId,
              amount: Number(w.amountCents || 0) / 100,
              currency: w.currency || "USD",
              status: w.status || "pending",
              method: w.method || "",
              createdAt: Number(w.createdAt || 0),
              updatedAt: Number(w.updatedAt || 0)
            });
          }
        }

        withdrawals.sort(function(a, b) {
          return b.createdAt - a.createdAt;
        });

        return response({
          success: true,
          wallet: {
            availableUSD: Number(wallet && wallet.availableCents || 0) / 100,
            reservedUSD: Number(wallet && wallet.reservedCents || 0) / 100,
            availableKES: Number(wallet && wallet.availableKesCents || 0) / 100,
            reservedKES: Number(wallet && wallet.reservedKesCents || 0) / 100
          },
          earnings: records,
          withdrawals
        }, 200, headers);
      }

      // ========================================================
      // SELLER WITHDRAWALS
      // ========================================================

      if (url.pathname === "/api/withdrawals" && method === "POST") {
        const body = await readBody(request);

        const currency = String(body.currency || "USD").toUpperCase();
        const amount = Number(body.amount);

        if (currency !== "USD" && currency !== "KES") {
          throw new HttpError("Choose USD or KES withdrawal.", 400);
        }

        if (!Number.isFinite(amount) || amount <= 0) {
          throw new HttpError("Enter a valid withdrawal amount.", 400);
        }

        const amountCents = Math.round(amount * 100);

        if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
          throw new HttpError("Invalid withdrawal amount.", 400);
        }

        let minimumCents = CONFIG.MIN_WITHDRAWAL_CENTS;
        let exchangeRate = null;

        if (currency === "KES") {
          exchangeRate = await getUsdKesRate();
          minimumCents = Math.ceil(2 * exchangeRate * 100);
        }

        if (amountCents < minimumCents) {
          throw new HttpError(
            currency === "USD"
              ? "Minimum USD withdrawal is $2."
              : "Minimum KES withdrawal is the equivalent of $2 at the current exchange rate.",
            400
          );
        }

        const recipientType = String(body.type || "").toLowerCase();

        if (
          recipientType !== "mobile_money" &&
          recipientType !== "kepss"
        ) {
          throw new HttpError("Choose a valid payout method.", 400);
        }

        if (currency === "USD" && recipientType !== "kepss") {
          throw new HttpError("USD withdrawals require a supported bank payout destination.", 400);
        }

        const recipientKey = currency + "_" + recipientType;

        const recipient = await firebaseGet(
          env,
          "sellerPayoutRecipients/" + user.uid + "/" + recipientKey
        );

        if (!recipient || !recipient.recipientCode) {
          throw new HttpError(
            "Save your payout destination before requesting a withdrawal.",
            400
          );
        }

        if (recipient.currency !== currency || recipient.type !== recipientType) {
          throw new HttpError("Payout destination currency does not match.", 400);
        }

        const requestId = "WD_" + crypto.randomUUID().replace(/-/g, "");
        const fields = walletFields(currency);

        await updateWalletOnce(
          env,
          user.uid,
          "withdraw_reserve_" + requestId,
          currency,
          function(wallet) {
            if (wallet[fields.available] < amountCents) {
              throw new HttpError("Insufficient available wallet balance.", 400);
            }

            wallet[fields.available] -= amountCents;
            wallet[fields.reserved] += amountCents;
          }
        );

        const withdrawal = {
          requestId,
          sellerUid: user.uid,
          amountCents,
          currency,
          exchangeRate,
          recipientCode: recipient.recipientCode,
          recipientType,
          recipientName: recipient.name || "",
          recipientAccountMasked: maskAccount(recipient.accountNumber || ""),
          status: "pending",
          createdAt: Date.now(),
          updatedAt: Date.now()
        };

        try {
          await firebasePut(
            env,
            "withdrawals/" + user.uid + "/" + requestId,
            withdrawal
          );
        } catch (e) {
          await releaseReservedWithdrawal(
            env,
            user.uid,
            requestId,
            currency,
            amountCents,
            "creation_failure"
          );
          throw e;
        }

        return response({
          success: true,
          message: "Withdrawal request submitted successfully.",
          withdrawal: {
            requestId,
            amount: amountCents / 100,
            currency,
            status: "pending",
            createdAt: withdrawal.createdAt
          }
        }, 200, headers);
      }

      // ========================================================
      // ADMIN WITHDRAWAL MANAGEMENT
      // ========================================================

      if (url.pathname === "/api/admin/withdrawals" && method === "GET") {
        await requireAdmin(user);

        const all = await firebaseGet(env, "withdrawals");
        const list = [];

        if (all && typeof all === "object") {
          for (const sellerUid of Object.keys(all)) {
            const sellerItems = all[sellerUid];
            if (!sellerItems || typeof sellerItems !== "object") continue;

            for (const requestId of Object.keys(sellerItems)) {
              const w = sellerItems[requestId];
              if (!w) continue;

              list.push({
                sellerUid,
                requestId,
                amount: Number(w.amountCents || 0) / 100,
                currency: w.currency || "USD",
                status: w.status || "pending",
                recipientType: w.recipientType || "",
                recipientName: w.recipientName || "",
                recipientAccountMasked: w.recipientAccountMasked || "",
                createdAt: Number(w.createdAt || 0),
                updatedAt: Number(w.updatedAt || 0),
                transferReference: w.transferReference || ""
              });
            }
          }
        }

        list.sort(function(a, b) {
          return b.createdAt - a.createdAt;
        });

        return response({
          success: true,
          count: list.length,
          withdrawals: list
        }, 200, headers);
      }
                if (action === "approve") {
            if (withdrawal.status !== "pending") {
              throw new HttpError("Request is not pending.", 409);
            }

            withdrawal.status = "approved";
            withdrawal.approvedAt = Date.now();
          }

          if (action === "reject") {
            if (withdrawal.status !== "pending" && withdrawal.status !== "approved") {
              throw new HttpError("Only pending or approved requests can be rejected.", 409);
            }

            withdrawal.status = "rejected";
            withdrawal.rejectedAt = Date.now();
            withdrawal.rejectedBy = user.email || CONFIG.ADMIN_EMAIL;

            await releaseReservedWithdrawal(
              env,
              sellerUid,
              requestId,
              currency,
              amountCents
            );
          }

          if (action === "mark_paid") {
            if (withdrawal.status !== "approved" && withdrawal.status !== "processing") {
              throw new HttpError("Only approved or processing requests can be marked paid.", 409);
            }

            withdrawal.status = "paid";
            withdrawal.paidAt = Date.now();
            withdrawal.paidBy = user.email || CONFIG.ADMIN_EMAIL;

            await consumeReservedWithdrawal(
              env,
              sellerUid,
              requestId,
              currency,
              amountCents
            );
          }

          withdrawal.updatedAt = Date.now();

          const saved = await firebaseConditionalPut(
            env,
            path,
            withdrawal,
            current.etag
          );

          if (!saved) {
            throw new HttpError("Withdrawal changed. Refresh and try again.", 409);
          }

          return response({
            success: true,
            message: "Withdrawal updated successfully.",
            withdrawal
          }, 200, headers);
        }

        // Treasurer bulk payout: individual requests remain separate.
        if (url.pathname === "/api/admin/withdrawals/bulk" && method === "POST") {
          await requireAdmin(user);

          const body = await readBody(request);
          const currency = String(body.currency || "USD").toUpperCase();

          if (currency !== "USD" && currency !== "KES") {
            throw new HttpError("Choose USD or KES.", 400);
          }

          const selectedIds = Array.isArray(body.requestIds)
            ? body.requestIds.map(cleanId).filter(Boolean)
            : [];

          const approved = await collectApprovedWithdrawals(env, currency);
          let selected = approved;

          if (selectedIds.length) {
            const selectedSet = new Set(selectedIds);
            selected = approved.filter(function(item) {
              return selectedSet.has(item.requestId);
            });
          }

          if (!selected.length) {
            throw new HttpError("No approved withdrawal requests found.", 400);
          }

          if (selected.length > 100) {
            throw new HttpError("A bulk payout can contain a maximum of 100 requests.", 400);
          }

          const claimed = [];

          for (const item of selected) {
            const claim = await claimWithdrawalForTransfer(
              env,
              item.sellerUid,
              item.requestId,
              currency
            );

            if (claim) {
              claimed.push(claim);
            }
          }

          if (!claimed.length) {
            throw new HttpError("No approved requests could be claimed for payout.", 409);
          }

          const transfers = claimed.map(function(item) {
            return {
              amount: item.amountCents,
              recipient: item.recipientCode,
              reference: item.transferReference,
              reason: "FILEORA seller withdrawal"
            };
          });

          let paystackResult;

          try {
            const paystackResponse = await fetch(
              "https://api.paystack.co/transfer/bulk",
              {
                method: "POST",
                headers: {
                  Authorization: "Bearer " + requirePaystack(env),
                  "Content-Type": "application/json"
                },
                body: JSON.stringify({
                  currency,
                  source: "balance",
                  transfers
                })
              }
            );

            paystackResult = await paystackResponse.json();

            if (!paystackResponse.ok || paystackResult.status !== true) {
              throw new Error(
                paystackResult.message || "Paystack rejected the bulk transfer."
              );
            }
          } catch (e) {
            await resetClaimAfterRejectedBatch(env, claimed);

            throw new HttpError(
              e.message || "Bulk payout failed. Requests were returned to approved status.",
              502
            );
          }

          const results = [];

          for (const item of claimed) {
            const transfer = (paystackResult.data || []).find(function(t) {
              return t.reference === item.transferReference;
            });

            const updated = Object.assign({}, item, {
              status: "processing",
              transferCode: transfer ? transfer.transfer_code || "" : "",
              transferStatus: transfer ? transfer.status || "pending" : "pending",
              submittedAt: Date.now()
            });

            await firebasePut(
              env,
              "withdrawals/" + item.sellerUid + "/" + item.requestId,
              updated
            );

            results.push({
              requestId: item.requestId,
              sellerUid: item.sellerUid,
              amount: item.amountCents / 100,
              currency,
              reference: item.transferReference,
              status: updated.status
            });
          }

          return response({
            success: true,
            currency,
            count: results.length,
            message: "Bulk payout submitted. Each withdrawal remains an individual request.",
            results
          }, 200, headers);
        }

        throw new HttpError("Route not found.", 404);
      } catch (error) {
        const status = error instanceof HttpError ? error.status : 500;

        return response({
          success: false,
          error: error.message || "Internal server error."
        }, status, headers);
      }
    }
  };
          if (action === "reject") {
          if (withdrawal.status !== "pending" && withdrawal.status !== "approved") {
            throw new HttpError("Cannot reject this request.", 409);
          }

          await releaseReservedWithdrawal(
            env,
            sellerUid,
            requestId,
            currency,
            amountCents,
            "reject"
          );

          withdrawal.status = "rejected";
          withdrawal.rejectedAt = Date.now();
          withdrawal.adminNote = String(body.note || "").slice(0, 500);
        }

        if (action === "mark_paid") {
          if (withdrawal.status !== "approved") {
            throw new HttpError("Approve the request before marking it paid.", 409);
          }

          await consumeReservedWithdrawal(
            env,
            sellerUid,
            requestId,
            currency,
            amountCents,
            "manual_paid"
          );

          withdrawal.status = "paid";
          withdrawal.paidAt = Date.now();
          withdrawal.adminNote = String(body.note || "").slice(0, 500);
        }

        withdrawal.updatedAt = Date.now();

        const saved = await firebaseConditionalPut(
          env,
          path,
          withdrawal,
          current.etag
        );

        if (!saved) {
          throw new HttpError(
            "Withdrawal changed at the same time. Refresh and try again.",
            409
          );
        }

        return response({ success: true, withdrawal }, 200, headers);
      }

      // Treasurer bulk payout. Approved requests can be sent individually
      // or in batches. Paystack accepts up to 100 transfers per bulk call.
      if (url.pathname === "/api/admin/withdrawals/bulk" && method === "POST") {
        await requireAdmin(user);
        requirePaystack(env);

        const body = await readBody(request);

        const requestedIds = Array.isArray(body.requestIds)
          ? body.requestIds.map(cleanId).filter(Boolean)
          : [];

        const selected = await collectApprovedWithdrawals(env, requestedIds);

        if (!selected.length) {
          throw new HttpError("There are no approved withdrawals ready for payout.", 400);
        }

        if (selected.length > 100) {
          throw new HttpError("Process up to 100 approved withdrawals per bulk request.", 400);
        }

        const byCurrency = {};

        selected.forEach(function(item) {
          if (!byCurrency[item.currency]) {
            byCurrency[item.currency] = [];
          }

          byCurrency[item.currency].push(item);
        });

        const results = [];
        const currencies = Object.keys(byCurrency);

        for (let c = 0; c < currencies.length; c++) {
          const currency = currencies[c];
          const group = byCurrency[currency];

          // Paystack bulk transfers are one currency per API request.
          const claimed = [];

          for (let i = 0; i < group.length; i++) {
            const item = group[i];
            const claim = await claimWithdrawalForTransfer(env, item);

            if (claim) {
              claimed.push(claim);
            }
          }

          if (!claimed.length) continue;

          const transfers = claimed.map(function(item) {
            return {
              amount: item.withdrawal.amountCents,
              reference: item.transferReference,
              recipient: item.withdrawal.recipientCode,
              reason: "FILEORA seller withdrawal " + item.requestId
            };
          });

          const transferResponse = await fetch(
            "https://api.paystack.co/transfer/bulk",
            {
              method: "POST",
              headers: {
                "Authorization": "Bearer " + env.PAYSTACK_SECRET_KEY,
                "Content-Type": "application/json"
              },
              body: JSON.stringify({
                source: "balance",
                currency,
                transfers
              })
            }
          );

          const transferResult = await transferResponse.json();

          if (!transferResponse.ok || !transferResult.status) {
            // The provider rejected the batch. Restore records to approved
            // only when Paystack explicitly rejected the request.
            for (let i = 0; i < claimed.length; i++) {
              await resetClaimAfterRejectedBatch(
                env,
                claimed[i],
                transferResult.message || "Paystack rejected bulk transfer."
              );
            }

            throw new HttpError(
              transferResult.message || "Paystack bulk payout failed.",
              502
            );
          }

          const returned = Array.isArray(transferResult.data)
            ? transferResult.data
            : [];

          for (let i = 0; i < claimed.length; i++) {
            const item = claimed[i];

            const matching = returned.find(function(x) {
              return x && x.reference === item.transferReference;
            });

            const path = "withdrawals/" + item.sellerUid + "/" + item.requestId;
            const w = await firebaseGet(env, path);

            if (w) {
              w.status = "processing";
              w.transferCode = matching && matching.transfer_code
                ? matching.transfer_code
                : "";
              w.transferReference = item.transferReference;
              w.transferSubmittedAt = Date.now();

              await firebasePut(env, path, w);
            }

            results.push({
              sellerUid: item.sellerUid,
              requestId: item.requestId,
              currency,
              amount: item.withdrawal.amountCents / 100,
              status: "processing",
              transferReference: item.transferReference
            });
          }

          // Avoid sending a second currency batch immediately after the first.
          if (c < currencies.length - 1) {
            await new Promise(function(resolve) {
              setTimeout(resolve, 5200);
            });
          }
        }

        return response({
          success: true,
          count: results.length,
          message: "Payout batch submitted. Final paid/failed status will be updated by Paystack webhooks.",
          results
        }, 200, headers);
      }

      return response({
        success: false,
        error: "Endpoint not found."
      }, 404, headers);

    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;

      return response({
        success: false,
        error: error.message || "Server error."
      }, status, headers);
    }
  }
};

// ============================================================
// GENERAL HELPERS
// ============================================================

function response(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers
  });
}

async function readBody(request) {
  const raw = await request.text();

  if (raw.length > CONFIG.MAX_BODY_SIZE) {
    throw new HttpError("Request too large.", 413);
  }

  try {
    const value = JSON.parse(raw || "{}");

    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Invalid object.");
    }

    return value;
  } catch (e) {
    throw new HttpError("Invalid JSON request.", 400);
  }
}

function cleanId(value) {
  const id = String(value || "").trim();

  return /^[a-zA-Z0-9_-]{1,180}$/.test(id) ? id : "";
}

function safeFileName(value) {
  let name = String(value || "fileora-download")
    .split(/[\/\\]/).pop()
    .replace(/[\r\n"]/g, "_")
    .replace(/[^\w.\- ()]/g, "_")
    .trim();

  if (!name) name = "fileora-download";

  return name.slice(0, 150);
}

function normalizeKenyanPhone(value) {
  let phone = String(value || "").replace(/[\s()-]/g, "");

  if (phone.indexOf("0") === 0) {
    phone = "+254" + phone.substring(1);
  }

  if (phone.indexOf("254") === 0) {
    phone = "+" + phone;
  }

  if (!/^\+254[17]\d{8}$/.test(phone)) {
    throw new HttpError(
      "Enter a valid Kenyan M-PESA number, for example +2547XXXXXXXX.",
      400
    );
  }

  return phone;
}

function maskAccount(value) {
  const s = String(value || "");

  if (s.length <= 4) return "****";

  return "****" + s.slice(-4);
}

async function getUsdKesRate() {
  if (cachedKesRate && Date.now() - cachedKesRateAt < CONFIG.FX_MAX_AGE_MS) {
    return cachedKesRate;
  }

  const r = await fetch(CONFIG.FX_URL, {
    headers: {
      "Accept": "application/json"
    }
  });

  if (!r.ok) {
    throw new HttpError(
      "Live USD/KES exchange rate is temporarily unavailable. Try again later.",
      503
    );
  }

  const data = await r.json();
  const rate = Number(data && data.rates ? data.rates.KES : 0);

  if (
    data.result !== "success" ||
    data.base_code !== "USD" ||
    !Number.isFinite(rate) ||
    rate <= 0
  ) {
    throw new HttpError(
      "A valid USD/KES exchange rate could not be obtained.",
      503
    );
  }

  cachedKesRate = rate;
  cachedKesRateAt = Date.now();

  return rate;
}

// ============================================================
// REVIEW ELIGIBILITY
// ============================================================

async function getReviewEligibility(env, user, product, productId) {
  const isSeller = !!product.sellerUid && product.sellerUid === user.uid;

  const rawPrice = product.price === undefined ||
    product.price === null ||
    product.price === ""
    ? 0
    : product.price;

  const price = Number(rawPrice);

  if (!Number.isFinite(price) || price < 0) {
    throw new HttpError("Invalid product price.", 400);
  }

  let hasPaidPurchase = price === 0;

  if (price > 0) {
    const purchase = await firebaseGet(
      env,
      "purchases/" + user.uid + "/" + productId
    );

    hasPaidPurchase = !!purchase && purchase.status === "paid";
  }

  let hasCompletedDownload = false;

  const files = Array.isArray(product.files) ? product.files : [];

  for (let i = 0; i < files.length; i++) {
    const record = await firebaseGet(
      env,
      "downloads/" + user.uid + "/" + productId + "/files/" + i
    );

    if (
      record &&
      record.status === "completed" &&
      record.buyerUid === user.uid &&
      record.productId === productId &&
      Number(record.fileIndex) === i
    ) {
      hasCompletedDownload = true;
      break;
    }
  }

  const myReview = await firebaseGet(
    env,
    "reviews/" + productId + "/" + user.uid
  );

  const hasReviewed = !!myReview && typeof myReview === "object";

  let canReview = true;
  let canReviewReason = "";

  if (isSeller) {
    canReview = false;
    canReviewReason = "You cannot review your own product.";
  } else if (hasReviewed) {
    canReview = false;
    canReviewReason = "You have already reviewed this product.";
  } else if (!hasPaidPurchase) {
    canReview = false;
    canReviewReason = "Purchase this product before reviewing.";
  } else if (!hasCompletedDownload) {
    canReview = false;
    canReviewReason = "Download this product before reviewing.";
  }

  return {
    isSeller,
    hasPaidPurchase,
    hasCompletedDownload,
    hasReviewed,
    myReview: hasReviewed ? myReview : null,
    canReview,
    canReviewReason
  };
}

async function restoreDownloadStatus(
  env,
  filePath,
  uid,
  productId,
  wasCompleted,
  previous
) {
  const status = wasCompleted ? "completed" : "interrupted";

  const update = {
    status,
    interruptedAt: Date.now()
  };

  if (wasCompleted && previous && previous.completedAt) {
    update.completedAt = previous.completedAt;
  }

  await firebasePatch(env, filePath, update);

  await firebasePatch(
    env,
    "downloads/" + uid + "/" + productId,
    {
      status,
      updatedAt: Date.now()
    }
  );
}

// ============================================================
// FIREBASE AUTHENTICATION
// ============================================================

async function authenticate(request, env) {
  const authorization = request.headers.get("Authorization") || "";

  if (!authorization.startsWith("Bearer ")) {
    throw new HttpError("Authentication required.", 401);
  }

  const idToken = authorization.substring(7).trim();

  if (!idToken || idToken.length > 10000) {
    throw new HttpError("Invalid Firebase login.", 401);
  }

  const lookupUrl =
    "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" +
    encodeURIComponent(env.FIREBASE_WEB_API_KEY);

  const result = await fetch(lookupUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ idToken })
  });

  if (!result.ok) {
    throw new HttpError("Invalid or expired Firebase login.", 401);
  }

  const data = await result.json();

  if (!data.users || !data.users.length || !data.users[0].localId) {
    throw new HttpError("Firebase user not found.", 401);
  }

  return {
    uid: data.users[0].localId,
    email: String(data.users[0].email || "").toLowerCase()
  };
}

async function requireAdmin(user) {
  if (user.email !== CONFIG.ADMIN_EMAIL.toLowerCase()) {
    throw new HttpError("Administrator access required.", 403);
  }
}
// ============================================================
// CLOUDINARY SIGNATURE AND DOWNLOAD
// ============================================================

async function sha1Hex(value) {
  const digest = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(value)
  );

  return Array.from(new Uint8Array(digest)).map(function(b) {
    return b.toString(16).padStart(2, "0");
  }).join("");
}

async function cloudinarySignature(parameters, secret) {
  const signingString = Object.keys(parameters)
    .filter(function(key) {
      return parameters[key] !== undefined &&
        parameters[key] !== null &&
        parameters[key] !== "";
    })
    .sort()
    .map(function(key) {
      return key + "=" + parameters[key];
    })
    .join("&") + secret;

  return await sha1Hex(signingString);
}

async function cloudinaryAssetDownloadUrl(env, file, expiresAt) {
  const timestamp = Math.floor(Date.now() / 1000);

  const parameters = {
    asset_id: String(file.assetId),
    attachment: "true",
    expires_at: String(expiresAt),
    timestamp: String(timestamp)
  };

  const signature = await cloudinarySignature(
    parameters,
    env.CLOUDINARY_API_SECRET
  );

  const query = new URLSearchParams({
    asset_id: String(file.assetId),
    attachment: "true",
    expires_at: String(expiresAt),
    timestamp: String(timestamp),
    api_key: env.CLOUDINARY_API_KEY,
    signature
  });

  return "https://api.cloudinary.com/v1_1/" +
    CONFIG.CLOUDINARY_CLOUD +
    "/asset/download?" +
    query.toString();
}

// ============================================================
// FIREBASE ADMIN TOKEN AND DATABASE
// ============================================================

async function getFirebaseAccessToken(env) {
  if (cachedFirebaseToken && Date.now() < firebaseTokenExpiry) {
    return cachedFirebaseToken;
  }

  let service;

  try {
    service = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  } catch (e) {
    throw new Error("Invalid Firebase service account JSON.");
  }

  if (
    service.project_id !== CONFIG.FIREBASE_PROJECT_ID ||
    !service.client_email ||
    !service.private_key
  ) {
    throw new Error("Firebase service account does not match FILEORA.");
  }

  const now = Math.floor(Date.now() / 1000);

  const header = base64url(JSON.stringify({
    alg: "RS256",
    typ: "JWT"
  }));

  const claim = base64url(JSON.stringify({
    iss: service.client_email,
    scope: "https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  }));

  const unsigned = header + "." + claim;

  const pem = service.private_key
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "")
    .replace(/\s/g, "");

  const binary = Uint8Array.from(atob(pem), function(c) {
    return c.charCodeAt(0);
  });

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

  const jwt = unsigned + "." +
    base64urlBytes(new Uint8Array(signature));

  const tokenResponse = await fetch(
    "https://oauth2.googleapis.com/token",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: jwt
      })
    }
  );

  const tokenData = await tokenResponse.json();

  if (!tokenResponse.ok || !tokenData.access_token) {
    throw new Error("Firebase service authentication failed.");
  }

  cachedFirebaseToken = tokenData.access_token;

  firebaseTokenExpiry = Date.now() +
    (Number(tokenData.expires_in || 3600) - 120) * 1000;

  return cachedFirebaseToken;
}

function firebaseUrl(env, path) {
  const base = env.FIREBASE_DATABASE_URL.replace(/\/$/, "");

  const cleanPath = String(path)
    .split("/")
    .map(encodeURIComponent)
    .join("/");

  return base + "/" + cleanPath + ".json";
}

async function firebaseRequest(env, path, method, body, extraHeaders) {
  const token = await getFirebaseAccessToken(env);

  const headers = {
    "Authorization": "Bearer " + token,
    "Content-Type": "application/json"
  };

  if (extraHeaders) {
    Object.keys(extraHeaders).forEach(function(k) {
      headers[k] = extraHeaders[k];
    });
  }

  const result = await fetch(firebaseUrl(env, path), {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });

  if (!result.ok) {
    const detail = await result.text();

    throw new Error(
      "Firebase database request failed: HTTP " +
      result.status + ". " + detail.slice(0, 300)
    );
  }

  if (result.status === 204) return null;

  const text = await result.text();

  return text ? JSON.parse(text) : null;
}

async function firebaseGet(env, path) {
  return await firebaseRequest(env, path, "GET");
}

async function firebasePut(env, path, value) {
  return await firebaseRequest(env, path, "PUT", value);
}

async function firebasePatch(env, path, value) {
  return await firebaseRequest(env, path, "PATCH", value);
}

async function firebaseGetWithEtag(env, path) {
  const token = await getFirebaseAccessToken(env);

  const result = await fetch(firebaseUrl(env, path), {
    method: "GET",
    headers: {
      "Authorization": "Bearer " + token,
      "X-Firebase-ETag": "true"
    }
  });

  if (!result.ok) {
    throw new Error("Could not read Firebase transaction data.");
  }

  return {
    value: await result.json(),
    etag: result.headers.get("ETag")
  };
}

async function firebaseConditionalPut(env, path, value, etag) {
  const token = await getFirebaseAccessToken(env);

  const result = await fetch(firebaseUrl(env, path), {
    method: "PUT",
    headers: {
      "Authorization": "Bearer " + token,
      "Content-Type": "application/json",
      "If-Match": etag
    },
    body: JSON.stringify(value)
  });

  if (result.status === 412) return false;

  if (!result.ok) {
    throw new Error("Firebase conditional update failed.");
  }

  return true;
}

// ============================================================
// SEPARATE, IDEMPOTENT USD AND KES WALLETS
// ============================================================

function walletFields(currency) {
  return currency === "KES"
    ? {
        available: "availableKesCents",
        reserved: "reservedKesCents"
      }
    : {
        available: "availableCents",
        reserved: "reservedCents"
      };
}

async function updateWalletOnce(env, uid, operationId, currency, change) {
  const path = "sellerWallets/" + uid;
  const fields = walletFields(currency);

  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await firebaseGetWithEtag(env, path);

    const wallet = current.value || {
      availableCents: 0,
      reservedCents: 0,
      availableKesCents: 0,
      reservedKesCents: 0,
      processedOperations: {}
    };

    [
      "availableCents",
      "reservedCents",
      "availableKesCents",
      "reservedKesCents"
    ].forEach(function(k) {
      wallet[k] = Number(wallet[k] || 0);

      if (!Number.isSafeInteger(wallet[k]) || wallet[k] < 0) {
        throw new Error("Invalid seller wallet balance.");
      }
    });

    if (
      !wallet.processedOperations ||
      typeof wallet.processedOperations !== "object"
    ) {
      wallet.processedOperations = {};
    }

    if (wallet.processedOperations[operationId]) {
      return false;
    }

    change(wallet);

    [
      "availableCents",
      "reservedCents",
      "availableKesCents",
      "reservedKesCents"
    ].forEach(function(k) {
      if (!Number.isSafeInteger(wallet[k]) || wallet[k] < 0) {
        throw new Error("Wallet update would create an invalid balance.");
      }
    });

    wallet.processedOperations[operationId] = Date.now();

    if (
      await firebaseConditionalPut(
        env,
        path,
        wallet,
        current.etag
      )
    ) {
      return true;
    }
  }

  throw new Error("Wallet is busy. Please retry the request.");
}

async function releaseReservedWithdrawal(
  env,
  uid,
  requestId,
  currency,
  amountCents,
  suffix
) {
  await updateWalletOnce(
    env,
    uid,
    "withdraw_release_" + suffix + "_" + requestId,
    currency,
    function(wallet) {
      const f = walletFields(currency);

      if (wallet[f.reserved] < amountCents) {
        throw new HttpError("Reserved balance is inconsistent.", 409);
      }

      wallet[f.reserved] -= amountCents;
      wallet[f.available] += amountCents;
    }
  );
}

async function consumeReservedWithdrawal(
  env,
  uid,
  requestId,
  currency,
  amountCents,
  suffix
) {
  await updateWalletOnce(
    env,
    uid,
    "withdraw_consume_" + suffix + "_" + requestId,
    currency,
    function(wallet) {
      const f = walletFields(currency);

      if (wallet[f.reserved] < amountCents) {
        throw new HttpError("Reserved balance is inconsistent.", 409);
      }

      wallet[f.reserved] -= amountCents;
    }
  );
}

// ============================================================
// PAYSTACK SIGNATURE AND PAYMENT COMPLETION
// ============================================================

async function verifyPaystackSignature(raw, signature, secret) {
  if (!signature) return false;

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

  return timingSafeEqual(
    toHex(new Uint8Array(signed)).toLowerCase(),
    String(signature).toLowerCase()
  );
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;

  let diff = 0;

  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return diff === 0;
}

async function completePayment(env, reference) {
  requirePaystack(env);

  reference = cleanId(reference);

  if (!reference) {
    throw new HttpError("Invalid payment reference.", 400);
  }

  const payment = await firebaseGet(env, "payments/" + reference);

  if (!payment) {
    throw new HttpError("Payment reference not found.", 404);
  }

  if (payment.status === "paid") return true;

  if (
    payment.status !== "pending" &&
    payment.status !== "processing"
  ) {
    return false;
  }

  const vr = await fetch(
    "https://api.paystack.co/transaction/verify/" +
    encodeURIComponent(reference),
    {
      headers: {
        "Authorization": "Bearer " + env.PAYSTACK_SECRET_KEY
      }
    }
  );

  const verification = await vr.json();

  if (
    !vr.ok ||
    !verification.status ||
    !verification.data ||
    verification.data.status !== "success"
  ) {
    return false;
  }

  const transaction = verification.data;
  const expectedCurrency = payment.currency || "USD";

  if (
    transaction.reference !== reference ||
    Number(transaction.amount) !== Number(payment.amountCents) ||
    transaction.currency !== expectedCurrency
  ) {
    throw new Error("Payment reference, amount or currency mismatch.");
  }

  if (
    !payment.buyerUid ||
    !payment.sellerUid ||
    !payment.productId ||
    payment.buyerUid === payment.sellerUid
  ) {
    throw new Error("Invalid payment ownership information.");
  }

  const amountCents = Number(payment.amountCents);

  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    throw new Error("Invalid payment amount.");
  }

  const commissionCents = Math.round(
    amountCents * CONFIG.COMMISSION_PERCENT / 100
  );

  const sellerCents = amountCents - commissionCents;
  const currency = expectedCurrency;
  const fields = walletFields(currency);
  const now = Date.now();

  await updateWalletOnce(
    env,
    payment.sellerUid,
    "payment_" + reference,
    currency,
    function(wallet) {
      wallet[fields.available] += sellerCents;
    }
  );

  const purchase = {
    productId: payment.productId,
    buyerUid: payment.buyerUid,
    sellerUid: payment.sellerUid,
    amountCents,
    currency,
    status: "paid",
    reference,
    paidAt: now
  };

  await firebasePut(
    env,
    "purchases/" + payment.buyerUid + "/" + payment.productId,
    purchase
  );
    await firebasePut(
    env,
    "sellerEarnings/" + payment.sellerUid + "/" + reference,
    {
      reference,
      productId: payment.productId,
      grossCents: amountCents,
      commissionCents,
      sellerCents,
      currency,
      createdAt: now
    }
  );

  await firebasePut(
    env,
    "sellerWalletCredits/" + payment.sellerUid + "/" + reference,
    {
      amountCents: sellerCents,
      currency,
      reference,
      createdAt: now
    }
  );

  await firebasePatch(
    env,
    "payments/" + reference,
    {
      status: "paid",
      verifiedAt: now,
      commissionCents,
      sellerCents,
      currency
    }
  );

  return true;
}

// ============================================================
// TREASURER BULK PAYOUT HELPERS
// ============================================================

async function collectApprovedWithdrawals(env, requestedIds) {
  const all = await firebaseGet(env, "withdrawals");
  const list = [];

  if (!all || typeof all !== "object") {
    return list;
  }

  for (const sellerUid of Object.keys(all)) {
    const sellerItems = all[sellerUid];

    if (!sellerItems || typeof sellerItems !== "object") {
      continue;
    }

    for (const requestId of Object.keys(sellerItems)) {
      if (
        requestedIds.length &&
        requestedIds.indexOf(requestId) < 0
      ) {
        continue;
      }

      const w = sellerItems[requestId];

      if (!w || w.status !== "approved") {
        continue;
      }

      const currency = w.currency === "KES" ? "KES" : "USD";

      if (!w.recipientCode) {
        throw new HttpError(
          "A payout recipient is missing for request " +
          requestId + ".",
          409
        );
      }

      const amount = Number(w.amountCents);

      if (!Number.isSafeInteger(amount) || amount <= 0) {
        throw new HttpError(
          "Invalid withdrawal amount for request " +
          requestId + ".",
          409
        );
      }

      list.push({
        sellerUid,
        requestId,
        currency,
        withdrawal: w
      });
    }
  }

  return list;
}

async function claimWithdrawalForTransfer(env, item) {
  const path =
    "withdrawals/" + item.sellerUid + "/" + item.requestId;

  const current = await firebaseGetWithEtag(env, path);
  const w = current.value;

  if (!w || w.status !== "approved") {
    return null;
  }

  const transferReference =
    "FOWD_" + crypto.randomUUID().replace(/-/g, "");

  w.status = "processing";
  w.transferReference = transferReference;
  w.transferSubmittedAt = Date.now();
  w.updatedAt = Date.now();

  const saved = await firebaseConditionalPut(
    env,
    path,
    w,
    current.etag
  );

  if (!saved) {
    return null;
  }

  await firebasePut(
    env,
    "paystackTransfers/" + transferReference,
    {
      sellerUid: item.sellerUid,
      requestId: item.requestId,
      currency: item.currency,
      amountCents: Number(w.amountCents),
      status: "processing",
      createdAt: Date.now()
    }
  );

  return {
    sellerUid: item.sellerUid,
    requestId: item.requestId,
    withdrawal: w,
    transferReference
  };
}

async function resetClaimAfterRejectedBatch(env, item, message) {
  const path =
    "withdrawals/" + item.sellerUid + "/" + item.requestId;

  const w = await firebaseGet(env, path);

  if (
    w &&
    w.status === "processing" &&
    w.transferReference === item.transferReference
  ) {
    w.status = "approved";
    w.transferError = String(
      message || "Transfer request rejected."
    ).slice(0, 300);

    w.updatedAt = Date.now();

    await firebasePut(env, path, w);
  }

  await firebasePatch(
    env,
    "paystackTransfers/" + item.transferReference,
    {
      status: "rejected",
      error: String(message || "").slice(0, 300)
    }
  );
}

async function handleTransferWebhook(env, eventName, data) {
  const reference = cleanId(data.reference);

  if (!reference) {
    return;
  }

  const index = await firebaseGet(
    env,
    "paystackTransfers/" + reference
  );

  if (!index) {
    return;
  }

  const currency = index.currency === "KES" ? "KES" : "USD";
  const amountCents = Number(index.amountCents);

  if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
    return;
  }

  if (data.currency && data.currency !== currency) {
    throw new Error("Transfer webhook currency mismatch.");
  }

  if (
    data.amount !== undefined &&
    Number(data.amount) !== amountCents
  ) {
    throw new Error("Transfer webhook amount mismatch.");
  }

  const path =
    "withdrawals/" + index.sellerUid + "/" + index.requestId;

  const current = await firebaseGetWithEtag(env, path);
  const w = current.value;

  if (!w || w.transferReference !== reference) {
    return;
  }

  if (eventName === "transfer.success") {
    if (w.status === "paid") {
      return;
    }

    await consumeReservedWithdrawal(
      env,
      index.sellerUid,
      index.requestId,
      currency,
      amountCents,
      "paystack_success"
    );

    w.status = "paid";
    w.paidAt = Date.now();

    w.paystackTransferCode =
      data.transfer_code || w.transferCode || "";

  } else if (
    eventName === "transfer.failed" ||
    eventName === "transfer.reversed"
  ) {
    if (w.status === "failed" || w.status === "reversed") {
      return;
    }

    await releaseReservedWithdrawal(
      env,
      index.sellerUid,
      index.requestId,
      currency,
      amountCents,
      "paystack_" + eventName.replace(".", "_")
    );

    w.status =
      eventName === "transfer.reversed"
        ? "reversed"
        : "failed";

    w.failedAt = Date.now();

    w.transferFailureReason = String(
      data.reason || data.message || eventName
    ).slice(0, 300);
  }

  w.updatedAt = Date.now();

  await firebaseConditionalPut(
    env,
    path,
    w,
    current.etag
  );

  await firebasePatch(
    env,
    "paystackTransfers/" + reference,
    {
      status: eventName,
      eventAt: Date.now(),
      transferCode: data.transfer_code || ""
    }
  );
}

// ============================================================
// ENCODING
// ============================================================

function base64url(value) {
  return btoa(unescape(encodeURIComponent(value)))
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
  return Array.from(bytes).map(function(b) {
    return b.toString(16).padStart(2, "0");
  }).join("");
}
