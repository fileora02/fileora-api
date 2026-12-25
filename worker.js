
// ====================================================
// FILEORA API — COMPLETE UPDATED WORKER
// ====================================================

const CONFIG = {
  APP_NAME: "FILEORA",
  ADMIN_EMAIL: "brianyt945@gmail.com",
  CURRENCY: "USD",
  COMMISSION_PERCENT: 15,
  SELLER_PERCENT: 85,
  MIN_WITHDRAWAL_CENTS: 200,
  MAX_BODY_SIZE: 1024 * 1024,
  MAX_SELLER_FILE_SIZE: 5 * 1024 * 1024,
  DOWNLOAD_LINK_SECONDS: 600,
  FIREBASE_PROJECT_ID: "fileora-7bf62",
  CLOUDINARY_CLOUD: "gantywfj",
  CLOUDINARY_FOLDER: "fileora/downloads",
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

// ====================================================
// PAYSTACK CONFIGURATION
// ====================================================

function requirePaystack(env) {
  if (
    !env.PAYSTACK_SECRET_KEY ||
    !String(env.PAYSTACK_SECRET_KEY).trim()
  ) {
    throw new HttpError(
      "Paystack is not configured. Free products and uploads can still work.",
      503
    );
  }
}

// ====================================================
// MAIN WORKER
// ====================================================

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
      return new Response(null, {
        status: 204,
        headers: headers
      });
    }

    try {
      if (
        !env.FIREBASE_SERVICE_ACCOUNT ||
        !env.FIREBASE_DATABASE_URL ||
        !env.FIREBASE_WEB_API_KEY
      ) {
        throw new HttpError(
          "Firebase backend configuration incomplete. Check Cloudflare variables.",
          503
        );
      }

      // PUBLIC HEALTH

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

      // PAYSTACK WEBHOOK

      if (
        url.pathname === "/paystack/webhook" &&
        method === "POST"
      ) {
        requirePaystack(env);

        const raw = await request.text();
        const signature =
          request.headers.get("x-paystack-signature");

        const valid = await verifyPaystackSignature(
          raw,
          signature,
          env.PAYSTACK_SECRET_KEY
        );

        if (!valid) {
          throw new HttpError(
            "Invalid Paystack signature.",
            401
          );
        }

        let event;

        try {
          event = JSON.parse(raw);
        } catch (e) {
          throw new HttpError(
            "Invalid webhook JSON.",
            400
          );
        }

        if (
          event.event === "charge.success" &&
          event.data &&
          event.data.reference
        ) {
          await completePayment(
            env,
            event.data.reference
          );
        }

        return response({
          received: true
        }, 200, headers);
      }

      // PAYSTACK CALLBACK

      if (
        url.pathname === "/payment/callback" &&
        method === "GET"
      ) {
        requirePaystack(env);

        const reference = cleanId(
          url.searchParams.get("reference")
        );

        if (!reference) {
          throw new HttpError(
            "Missing payment reference.",
            400
          );
        }

        const paid = await completePayment(
          env,
          reference
        );

        return response({
          success: paid,
          message: paid
            ? "Payment verified. Return to FILEORA."
            : "Payment has not yet been confirmed."
        }, 200, headers);
      }

      // FIREBASE AUTHENTICATION

      const user = await authenticate(request, env);

      // CURRENT USER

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

      // SECURE CLOUDINARY FILE UPLOAD

      if (
        url.pathname === "/api/files/upload" &&
        method === "POST"
      ) {
        if (
          !env.CLOUDINARY_API_KEY ||
          !env.CLOUDINARY_API_SECRET
        ) {
          throw new HttpError(
            "Cloudinary credentials are missing.",
            503
          );
        }

        let form;

        try {
          form = await request.formData();
        } catch (e) {
          throw new HttpError(
            "Invalid multipart upload.",
            400
          );
        }

        const file = form.get("file");

        const displayName = String(
          form.get("displayName") ||
          "fileora-download"
        ).trim();

        if (
          !file ||
          typeof file.size !== "number" ||
          typeof file.stream !== "function"
        ) {
          throw new HttpError(
            "Please select a downloadable file.",
            400
          );
        }

        if (file.size <= 0) {
          throw new HttpError(
            "The selected file is empty.",
            400
          );
        }

        const admin =
          user.email === CONFIG.ADMIN_EMAIL.toLowerCase();

        if (
          !admin &&
          file.size > CONFIG.MAX_SELLER_FILE_SIZE
        ) {
          throw new HttpError(
            "Ordinary sellers can upload files up to 5 MB each.",
            413
          );
        }

        const safeName = safeFileName(displayName);

        const publicId =
          CONFIG.CLOUDINARY_FOLDER + "/" +
          crypto.randomUUID() + "_" + safeName;

        const timestamp = Math.floor(
          Date.now() / 1000
        );

        const uploadParameters = {
          public_id: publicId,
          timestamp: String(timestamp),
          type: "authenticated"
        };

        const signature = await cloudinarySignature(
          uploadParameters,
          env.CLOUDINARY_API_SECRET
        );

        const uploadForm = new FormData();

        uploadForm.append("file", file, safeName);
        uploadForm.append("public_id", publicId);
        uploadForm.append("timestamp", String(timestamp));
        uploadForm.append("type", "authenticated");
        uploadForm.append("api_key", env.CLOUDINARY_API_KEY);
        uploadForm.append("signature", signature);

        const cloudinaryResponse = await fetch(
          "https://api.cloudinary.com/v1_1/" +
          CONFIG.CLOUDINARY_CLOUD +
          "/raw/upload",
          {
            method: "POST",
            body: uploadForm
          }
        );

        const uploaded = await cloudinaryResponse.json();

        if (
          !cloudinaryResponse.ok ||
          !uploaded.asset_id ||
          !uploaded.public_id ||
          uploaded.resource_type !== "raw" ||
          uploaded.type !== "authenticated"
        ) {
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

      // INITIALIZE PAYMENT

      if (
        url.pathname === "/api/payments/initialize" &&
        method === "POST"
      ) {
        requirePaystack(env);

        const body = await readBody(request);
        const productId = cleanId(body.productId);

        if (!productId) {
          throw new HttpError(
            "Product ID required.",
            400
          );
        }

        const product = await firebaseGet(
          env,
          "products/" + productId
        );

        if (!product || !product.title) {
          throw new HttpError(
            "Product not found.",
            404
          );
        }

        const price = Number(product.price);

        if (
          !Number.isFinite(price) ||
          price <= 0
        ) {
          throw new HttpError(
            "Invalid product price.",
            400
          );
        }

        if (price < 2) {
          throw new HttpError(
            "This product is below the configured $2 minimum. Confirm the current Paystack minimum before changing this limit.",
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
            {
              status: "initialization_failed"
            }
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

      // VERIFY PAYMENT

      if (
        url.pathname === "/api/payments/verify" &&
        method === "POST"
      ) {
        requirePaystack(env);

        const body = await readBody(request);
        const reference = cleanId(body.reference);

        if (!reference) {
          throw new HttpError(
            "Reference required.",
            400
          );
        }

        const payment = await firebaseGet(
          env,
          "payments/" + reference
        );

        if (
          !payment ||
          payment.buyerUid !== user.uid
        ) {
          throw new HttpError(
            "Payment not found.",
            404
          );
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

      // SECURE FILE DOWNLOAD

      if (
        url.pathname === "/api/downloads/file" &&
        method === "GET"
      ) {
        const productId = cleanId(
          url.searchParams.get("productId")
        );

        const indexText =
          url.searchParams.get("fileIndex");

        if (
          !productId ||
          !/^\d{1,4}$/.test(String(indexText || ""))
        ) {
          throw new HttpError(
            "Product ID and valid file index are required.",
            400
          );
        }

        const fileIndex = Number(indexText);

        const product = await firebaseGet(
          env,
          "products/" + productId
        );

        if (!product) {
          throw new HttpError(
            "Product not found.",
            404
          );
        }

        if (
          !product.sellerUid ||
          product.sellerUid === user.uid
        ) {
          throw new HttpError(
            "You cannot download your own product.",
            403
          );
        }

        const price = Number(product.price);

        if (
          !Number.isFinite(price) ||
          price < 0
        ) {
          throw new HttpError(
            "Invalid product price.",
            400
          );
        }

        let purchase = null;

        if (price > 0) {
          purchase = await firebaseGet(
            env,
            "purchases/" +
            user.uid + "/" +
            productId
          );

          if (
            !purchase ||
            purchase.status !== "paid"
          ) {
            throw new HttpError(
              "Payment is required before downloading.",
              403
            );
          }
        }

        if (
          !Array.isArray(product.files) ||
          !product.files.length ||
          fileIndex >= product.files.length
        ) {
          throw new HttpError(
            "This product has no available downloadable file.",
            404
          );
        }

        const selectedFile = product.files[fileIndex];

        if (
          !selectedFile ||
          !selectedFile.assetId ||
          selectedFile.resourceType !== "raw" ||
          selectedFile.deliveryType !== "authenticated" ||
          selectedFile.ownerUid !== product.sellerUid
        ) {
          throw new HttpError(
            "This file is unavailable or has not been securely uploaded.",
            404
          );
        }

        if (
          !env.CLOUDINARY_API_KEY ||
          !env.CLOUDINARY_API_SECRET
        ) {
          throw new HttpError(
            "Cloudinary credentials are missing.",
            503
          );
        }

        const fileName = safeFileName(
          selectedFile.fileName ||
          "fileora-download"
        );

        const filePath =
          "downloads/" +
          user.uid + "/" +
          productId +
          "/files/" +
          fileIndex;

        const previous = await firebaseGet(
          env,
          filePath
        );

        const wasPreviouslyCompleted =
          previous &&
          previous.status === "completed";

        const startedAt = Date.now();

        await firebasePut(env, filePath, {
          buyerUid: user.uid,
          productId: productId,
          fileIndex: fileIndex,
          fileName: fileName,
          status: "streaming",
          startedAt: startedAt,
          previousCompletedAt:
            wasPreviouslyCompleted
              ? previous.completedAt || null
              : null,
          purchaseReference:
            purchase
              ? purchase.reference || null
              : null
        });

        await firebasePatch(
          env,
          "downloads/" +
          user.uid + "/" +
          productId,
          {
            buyerUid: user.uid,
            productId: productId,
            status: "streaming",
            startedAt: startedAt
          }
        );

        const expiresAt =
          Math.floor(Date.now() / 1000) +
          CONFIG.DOWNLOAD_LINK_SECONDS;

        const downloadUrl =
          await cloudinaryAssetDownloadUrl(
            env,
            selectedFile,
            expiresAt
          );

        let cloudinaryResponse;

        try {
          cloudinaryResponse = await fetch(
            downloadUrl,
            {
              method: "GET",
              redirect: "follow"
            }
          );
        } catch (error) {
          await restoreDownloadStatus(
            env,
            filePath,
            user.uid,
            productId,
            wasPreviouslyCompleted,
            previous
          );

          throw new HttpError(
            "Could not connect to secure file storage.",
            502
          );
        }

        if (
          !cloudinaryResponse.ok ||
          !cloudinaryResponse.body
        ) {
          let detail = "";

          try {
            detail = await cloudinaryResponse.text();
          } catch (e) {}

          await restoreDownloadStatus(
            env,
            filePath,
            user.uid,
            productId,
            wasPreviouslyCompleted,
            previous
          );

          throw new HttpError(
            "Secure file delivery failed. " +
            detail.slice(0, 180),
            502
          );
        }

        const reader =
          cloudinaryResponse.body.getReader();

        const stream = new ReadableStream({
          async pull(controller) {
            try {
              const result = await reader.read();

              if (result.done) {
                const completedAt = Date.now();

                await firebasePatch(
                  env,
                  filePath,
                  {
                    status: "completed",
                    completedAt: completedAt
                  }
                );

                await firebasePatch(
                  env,
                  "downloads/" +
                  user.uid + "/" +
                  productId,
                  {
                    status: "completed",
                    completedAt: completedAt
                  }
                );

                controller.close();
                return;
              }

              controller.enqueue(result.value);

            } catch (error) {
              try {
                await restoreDownloadStatus(
                  env,
                  filePath,
                  user.uid,
                  productId,
                  wasPreviouslyCompleted,
                  previous
                );
              } catch (e) {}

              controller.error(error);
            }
          },

          async cancel(reason) {
            try {
              await reader.cancel(reason);
            } catch (e) {}

            try {
              await restoreDownloadStatus(
                env,
                filePath,
                user.uid,
                productId,
                wasPreviouslyCompleted,
                previous
              );
            } catch (e) {}
          }
        });

        const downloadHeaders = new Headers();

        downloadHeaders.set(
          "Content-Type",
          "application/octet-stream"
        );

        downloadHeaders.set(
          "Content-Disposition",
          'attachment; filename="' + fileName + '"'
        );

        downloadHeaders.set(
          "Cache-Control",
          "no-store, no-cache, must-revalidate"
        );

        downloadHeaders.set("Pragma", "no-cache");
        downloadHeaders.set("X-Content-Type-Options", "nosniff");
        downloadHeaders.set("Access-Control-Allow-Origin", "*");
        downloadHeaders.set(
          "Access-Control-Allow-Headers",
          "Authorization, Content-Type"
        );

        const contentLength =
          cloudinaryResponse.headers.get("Content-Length");

        if (contentLength) {
          downloadHeaders.set(
            "Content-Length",
            contentLength
          );
        }

        return new Response(stream, {
          status: 200,
          headers: downloadHeaders
        });
      }


      // ==================================================
      // GET REVIEWS AND REVIEW ELIGIBILITY
      // GET /api/reviews?productId=PRODUCT_ID
      // ==================================================

      if (
        url.pathname === "/api/reviews" &&
        method === "GET"
      ) {
        const productId = cleanId(
          url.searchParams.get("productId")
        );

        if (!productId) {
          throw new HttpError(
            "Product ID is required.",
            400
          );
        }

        const product = await firebaseGet(
          env,
          "products/" + productId
        );

        if (!product) {
          throw new HttpError(
            "Product not found.",
            404
          );
        }

        const storedReviews = await firebaseGet(
          env,
          "reviews/" + productId
        );

        const reviews = [];
        let totalRating = 0;
        let reviewCount = 0;
        let myReview = null;

        if (
          storedReviews &&
          typeof storedReviews === "object"
        ) {
          Object.keys(storedReviews).forEach(
            function(uid) {
              const item = storedReviews[uid];

              if (
                !item ||
                typeof item !== "object"
              ) {
                return;
              }

              const rating = Number(item.rating);

              if (
                !Number.isInteger(rating) ||
                rating < 1 ||
                rating > 5
              ) {
                return;
              }

              const review = {
                buyerUid: uid,
                name: String(
                  item.name || "Buyer"
                ).slice(0, 80),
                rating: rating,
                comment: String(
                  item.comment || ""
                ).slice(0, 2000),
                createdAt: Number(
                  item.createdAt || 0
                ),
                verifiedPurchase:
                  item.verifiedPurchase === true
              };

              reviews.push(review);
              totalRating += rating;
              reviewCount++;

              if (uid === user.uid) {
                myReview = review;
              }
            }
          );
        }

        reviews.sort(function(a, b) {
          return b.createdAt - a.createdAt;
        });

        const averageRating =
          reviewCount > 0
            ? Math.round(
                (totalRating / reviewCount) * 100
              ) / 100
            : 0;

        // A seller cannot review their own product.

        const isSeller =
          product.sellerUid === user.uid;

        // Paid products require a confirmed purchase.
        // Free products do not require a purchase.

        const price = Number(product.price || 0);

        let hasPaidPurchase = price <= 0;

        if (price > 0) {
          const purchase = await firebaseGet(
            env,
            "purchases/" +
            user.uid + "/" +
            productId
          );

          hasPaidPurchase =
            !!purchase &&
            purchase.status === "paid";
        }

        // Check the actual download records.
        // The download endpoint stores each file at:
        // downloads/{uid}/{productId}/files/{index}

        let hasCompletedDownload = false;

        const productFiles = Array.isArray(product.files)
          ? product.files
          : [];

        for (
          let i = 0;
          i < productFiles.length;
          i++
        ) {
          const fileRecord = await firebaseGet(
            env,
            "downloads/" +
            user.uid + "/" +
            productId +
            "/files/" +
            i
          );

          if (
            fileRecord &&
            fileRecord.status === "completed"
          ) {
            hasCompletedDownload = true;
            break;
          }
        }

        const hasReviewed =
          myReview !== null;

        let canReview = true;
        let canReviewReason = "";

        if (isSeller) {
          canReview = false;
          canReviewReason =
            "You cannot review your own product.";
        } else if (hasReviewed) {
          canReview = false;
          canReviewReason =
            "You have already reviewed this product.";
        } else if (!hasPaidPurchase) {
          canReview = false;
          canReviewReason =
            "Purchase this product before reviewing.";
        } else if (!hasCompletedDownload) {
          canReview = false;
          canReviewReason =
            "Download this product before reviewing.";
        }

        return response({
          success: true,
          productId: productId,
          reviews: reviews,
          reviewCount: reviewCount,
          averageRating: averageRating,
          hasReviewed: hasReviewed,
          myReview: myReview,
          isSeller: isSeller,
          hasPaidPurchase: hasPaidPurchase,
          hasCompletedDownload: hasCompletedDownload,
          canReview: canReview,
          canReviewReason: canReviewReason
        }, 200, headers);
      }



      // ==================================================
      // SUBMIT REVIEW
      // POST /api/reviews
      // ==================================================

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
          throw new HttpError(
            "Product not found.",
            404
          );
        }

        // Never allow sellers to review their own products.

        if (product.sellerUid === user.uid) {
          throw new HttpError(
            "You cannot review your own product.",
            403
          );
        }

        if (!product.sellerUid) {
          throw new HttpError(
            "This product has no valid seller.",
            400
          );
        }

        // Paid products require a confirmed purchase.
        // Free products can be reviewed after downloading.

        const price = Number(product.price || 0);

        if (
          !Number.isFinite(price) ||
          price < 0
        ) {
          throw new HttpError(
            "Invalid product price.",
            400
          );
        }

        const isPaid = price > 0;

        if (isPaid) {
          const purchase = await firebaseGet(
            env,
            "purchases/" +
            user.uid + "/" +
            productId
          );

          if (
            !purchase ||
            purchase.status !== "paid"
          ) {
            throw new HttpError(
              "A completed purchase is required before reviewing this product.",
              403
            );
          }
        }

        // Check the real download records.
        // A completed download of at least one file is enough.

        const productFiles = Array.isArray(product.files)
          ? product.files
          : [];

        let hasCompletedDownload = false;

        for (
          let i = 0;
          i < productFiles.length;
          i++
        ) {
          const fileRecord = await firebaseGet(
            env,
            "downloads/" +
            user.uid + "/" +
            productId +
            "/files/" +
            i
          );

          if (
            fileRecord &&
            fileRecord.status === "completed"
          ) {
            hasCompletedDownload = true;
            break;
          }
        }

        if (!hasCompletedDownload) {
          throw new HttpError(
            "Complete at least one product download before reviewing.",
            403
          );
        }

        // One review per buyer per product.

        const reviewPath =
          "reviews/" +
          productId + "/" +
          user.uid;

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

        // Get buyer profile.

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
          verifiedPurchase: isPaid
        };

        await firebasePut(
          env,
          reviewPath,
          review
        );

        return response({
          success: true,
          message: "Review submitted successfully.",
          review: review
        }, 201, headers);
      }


      // SELLER EARNINGS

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

      // REQUEST WITHDRAWAL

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

        await updateWalletOnce(
          env,
          user.uid,
          "withdraw_reserve_" + requestId,
          function(wallet) {
            if (
              wallet.availableCents < amountCents
            ) {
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
            "withdrawals/" +
            user.uid + "/" +
            requestId,
            withdrawal
          );
        } catch (error) {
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
          message:
            "Withdrawal request submitted for review."
        }, 201, headers);
      }

      // ADMIN WITHDRAWAL MANAGEMENT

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
          "withdrawals/" +
          sellerUid + "/" +
          requestId;

        const withdrawal = await firebaseGet(
          env,
          path
        );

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

          await updateWalletOnce(
            env,
            sellerUid,
            "withdraw_reject_" + requestId,
            function(wallet) {
              if (
                wallet.reservedCents < amountCents
              ) {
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

          await updateWalletOnce(
            env,
            sellerUid,
            "withdraw_paid_" + requestId,
            function(wallet) {
              if (
                wallet.reservedCents < amountCents
              ) {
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

        await firebasePut(
          env,
          path,
          withdrawal
        );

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
    throw new HttpError(
      "Request too large.",
      413
    );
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
    throw new HttpError(
      "Invalid JSON request.",
      400
    );
  }
}

function cleanId(value) {
  const id = String(value || "").trim();

  if (!/^[a-zA-Z0-9_-]{1,180}$/.test(id)) {
    return "";
  }

  return id;
}

function safeFileName(value) {
  let name = String(
    value || "fileora-download"
  )
    .split(/[\/\\]/)
    .pop()
    .replace(/[\r\n"]/g, "_")
    .replace(/[^\w.\- ()]/g, "_")
    .trim();

  if (!name) {
    name = "fileora-download";
  }

  return name.slice(0, 150);
}

// ====================================================
// RESTORE DOWNLOAD STATUS
// ====================================================

async function restoreDownloadStatus(
  env,
  filePath,
  uid,
  productId,
  wasPreviouslyCompleted,
  previous
) {
  const status = wasPreviouslyCompleted
    ? "completed"
    : "interrupted";

  const update = {
    status: status,
    interruptedAt: Date.now()
  };

  if (
    wasPreviouslyCompleted &&
    previous &&
    previous.completedAt
  ) {
    update.completedAt = previous.completedAt;
  }

  await firebasePatch(env, filePath, update);

  await firebasePatch(
    env,
    "downloads/" + uid + "/" + productId,
    {
      status: status,
      updatedAt: Date.now()
    }
  );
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

  if (
    !idToken ||
    idToken.length > 10000
  ) {
    throw new HttpError(
      "Invalid Firebase login.",
      401
    );
  }

  const lookupUrl =
    "https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" +
    encodeURIComponent(env.FIREBASE_WEB_API_KEY);

  const result = await fetch(
    lookupUrl,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        idToken: idToken
      })
    }
  );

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
// CLOUDINARY SIGNATURE
// ====================================================

async function sha1Hex(value) {
  const digest = await crypto.subtle.digest(
    "SHA-1",
    new TextEncoder().encode(value)
  );

  return Array.from(
    new Uint8Array(digest)
  ).map(function(b) {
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

// ====================================================
// CLOUDINARY SECURE DOWNLOAD URL
// ====================================================

async function cloudinaryAssetDownloadUrl(
  env,
  file,
  expiresAt
) {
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
    signature: signature
  });

  return (
    "https://api.cloudinary.com/v1_1/" +
    CONFIG.CLOUDINARY_CLOUD +
    "/asset/download?" +
    query.toString()
  );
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
    service = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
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
      result.status + ". " +
      detail.slice(0, 300)
    );
  }

  if (result.status === 204) {
    return null;
  }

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

// ====================================================
// FIREBASE ETAG / CONDITIONAL PUT
// ====================================================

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
      throw new Error(
        "Invalid seller wallet balance."
      );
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

  const expected = toHex(new Uint8Array(signed));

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
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return difference === 0;
}

// ====================================================
// COMPLETE AND RECORD A PAYMENT
// ====================================================

async function completePayment(env, reference) {
  requirePaystack(env);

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
    throw new Error(
      "Invalid payment amount."
    );
  }

  const commissionCents = Math.round(
    amountCents * CONFIG.COMMISSION_PERCENT / 100
  );

  const sellerCents =
    amountCents - commissionCents;

  const now = Date.now();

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

  await firebasePut(
    env,
    "purchases/" +
    payment.buyerUid + "/" +
    payment.productId,
    purchase
  );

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
  return Array.from(bytes)
    .map(function(b) {
      return b.toString(16).padStart(2, "0");
    })
    .join("");
}
