/**
 * Balenrista Customer Adapter
 * Public storefront data is served only by the dedicated customer-api Edge Function.
 * Admin AI remains the source of truth; this adapter contains no menu/modifier master data.
 */
(function (global) {
  "use strict";

  const config = { apiUrl: "", anonKey: "" };

  function configure(options) {
    options = options || {};
    config.apiUrl = String(options.apiUrl || "").replace(/\/+$/, "");
    config.anonKey = String(options.anonKey || "").trim();
    if (!config.apiUrl || !config.anonKey) {
      throw new Error("กรุณาตั้งค่า Supabase URL และ Public Publishable Key");
    }
    return true;
  }

  function encodeStoragePath(path) {
    return String(path || "")
      .split("/")
      .filter(Boolean)
      .map((part) => encodeURIComponent(part))
      .join("/");
  }

  function appendCacheBust(url, cacheKey) {
    const value = String(url || "").trim();
    if (!value) return "";
    const separator = value.includes("?") ? "&" : "?";
    return `${value}${separator}v=${encodeURIComponent(String(cacheKey || Date.now()))}`;
  }

  function resolveMenuImage(row, catalogGeneratedAt) {
    const images = Array.isArray(row.menu_images) ? row.menu_images.slice() : [];
    images.sort((a, b) => {
      const aTime = Date.parse(a?.updated_at || a?.created_at || "") || 0;
      const bTime = Date.parse(b?.updated_at || b?.created_at || "") || 0;
      return bTime - aTime;
    });

    const latest = images.find((item) =>
      item && (item.public_url || item.publicUrl || item.image_url || item.url || item.storage_path)
    );

    if (latest) {
      const directUrl = String(
        latest.public_url || latest.publicUrl || latest.image_url || latest.url || ""
      ).trim();

      const storageUrl = latest.storage_path
        ? `${config.apiUrl}/storage/v1/object/public/balenrista-menu-images/${encodeStoragePath(latest.storage_path)}`
        : "";

      const resolved = directUrl || storageUrl;
      if (resolved) {
        // The Admin overwrites the same Storage path. A fresh version query
        // prevents browsers/CDNs from continuing to show the previous image.
        const cacheKey = latest.updated_at || latest.created_at || catalogGeneratedAt || Date.now();
        return appendCacheBust(resolved, cacheKey);
      }
    }

    // Keep compatibility with older catalog rows that only have row.image.
    return String(row.image || "");
  }

  async function request(path, options = {}) {
    if (!config.apiUrl || !config.anonKey) {
      throw new Error("Customer API ยังไม่ได้ตั้งค่า");
    }
    const response = await fetch(
      `${config.apiUrl}/functions/v1/customer-api/${path.replace(/^\/+/, "")}`,
      {
        method: options.method || "GET",
        headers: {
          apikey: config.anonKey,
          Authorization: `Bearer ${config.anonKey}`,
          Accept: "application/json",
          ...(options.headers || {}),
        },
        cache: "no-store",
        body: options.body,
      }
    );
    const raw = await response.text();
    let data = {};
    try { data = raw ? JSON.parse(raw) : {}; }
    catch { throw new Error(`Customer API ส่งข้อมูลไม่ใช่ JSON (HTTP ${response.status})`); }
    if (!response.ok || data.success === false) {
      throw new Error(data.message || data.error || `Customer API HTTP ${response.status}`);
    }
    return data;
  }

  const adapter = {
    configure,
    configureMenuRead: configure,

    async loadMenuCatalog() {
      const data = await request("/catalog");
      if (!Array.isArray(data.menus) || !data.modifiers) {
        throw new Error("รูปแบบ Catalog จาก Customer API ไม่ครบ");
      }
      const menus = data.menus.map((row) => ({
        id: row.id,
        name: row.name,
        loyverseName: row.name,
        thaiName: row.name,
        price: Number(row.sale_price || 0),
        sale_price: Number(row.sale_price || 0),
        category: String(row.category || "อื่นๆ").trim(),
        ingredients: String(row.ingredients || ""),
        image: resolveMenuImage(row, data.generated_at),
        menu_images: Array.isArray(row.menu_images) ? row.menu_images : [],
        is_active: row.is_active === true,
      }));
      return {
        source: "customer-api",
        updated: true,
        generated_at: data.generated_at,
        menus,
        categories: Array.isArray(data.categories) ? data.categories : [],
        modifiers: data.modifiers,
      };
    },

    async loadStoreStatus() {
      return request("/store-status");
    },

    async loadPublishedBanner() {
      const url = `${config.apiUrl}/storage/v1/object/public/balenrista-menu-images/branding/publication/banner.json?v=${Date.now()}`;
      const response = await fetch(url, { cache: "no-store" });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`Banner config HTTP ${response.status}`);
      const cfg = await response.json();
      if (!cfg || cfg.enabled !== true || !cfg.image_url) return null;
      const now = Date.now();
      const start = cfg.start_at ? Date.parse(cfg.start_at) : 0;
      const end = cfg.end_at ? Date.parse(cfg.end_at) : Infinity;
      if ((Number.isFinite(start) && now < start) || (Number.isFinite(end) && now > end)) return null;
      return {
        title: String(cfg.title || "Balenrista"),
        image_url: appendCacheBust(cfg.image_url, cfg.updated_at || Date.now()),
        placement: String(cfg.placement || "banner"),
      };
    },

    // Order history is private: the Customer API verifies this LINE ID Token
    // and returns only orders belonging to the authenticated LINE customer.
    async loadOrderHistory(idToken) {
      const token = String(idToken || "").trim();
      if (!token) {
        throw new Error("ไม่พบ LINE ID Token กรุณาเข้าสู่ระบบ LINE ใหม่");
      }
      return request("/history", {
        method: "GET",
        headers: {
          "X-Line-ID-Token": token
        }
      });
    },

    // Submit uses a dedicated server function. Identity and phone are loaded from the verified LINE member record.
    async submitOrder(input) {
      input = input || {};
      const liff = input.liff;
      if (!liff || typeof liff.isLoggedIn !== "function" || !liff.isLoggedIn()) {
        throw new Error("กรุณาเข้าสู่ระบบ LINE ก่อนสั่งซื้อ");
      }
      const idToken = typeof liff.getIDToken === "function" ? liff.getIDToken() : "";
      if (!idToken) throw new Error("ไม่พบ LINE ID Token กรุณาเข้าสู่ระบบ LINE ใหม่");
      const idempotencyKey = String(input.idempotencyKey || "").trim();
      if (!idempotencyKey) throw new Error("ไม่พบรหัสคำสั่งซื้อ กรุณากดสั่งซื้ออีกครั้ง");
      const customerPhone = String(input.customerPhone || "").trim();
      const response = await fetch(`${config.apiUrl}/functions/v1/customer-order-submit`, {
        method: "POST",
        headers: {
          apikey: config.anonKey,
          Authorization: `Bearer ${config.anonKey}`,
          "Content-Type": "application/json",
          "X-Line-ID-Token": idToken,
          "X-Idempotency-Key": idempotencyKey
        },
        body: JSON.stringify({
          order_type: input.orderType,
          delivery_address: input.orderType === "delivery" ? String(input.address || "").trim() : null,
          pickup_at: input.pickupAt || null,
          cart: Array.isArray(input.cart) ? input.cart : [],
          customer_note: String(input.customerNote || ""),
          customer_phone: customerPhone,
          // LINE display name shown by the LIFF profile in Order.html.
          // The server still verifies the LINE ID Token before accepting the order.
          customer_name: String(input.customer?.name || input.customerName || "").trim()
        })
      });
      const raw = await response.text();
      let body = {};
      try { body = raw ? JSON.parse(raw) : {}; } catch { body = { error: raw }; }
      if (body.code === "PHONE_REQUIRED") return { needs_phone: true, message: body.error };
      if (!response.ok || body.success === false) {
        throw new Error(body.error || body.message || `Order API HTTP ${response.status}`);
      }
      return body;
    },

    // Confirm Cash or upload a QR-transfer slip after the Loyverse receipt exists.
    async confirmPayment(input) {
      input = input || {};
      const liff = input.liff;
      if (!liff || typeof liff.isLoggedIn !== "function" || !liff.isLoggedIn()) throw new Error("กรุณาเข้าสู่ระบบ LINE ก่อนชำระเงิน");
      const idToken = typeof liff.getIDToken === "function" ? liff.getIDToken() : "";
      if (!idToken) throw new Error("ไม่พบ LINE ID Token กรุณาเข้าสู่ระบบ LINE ใหม่");
      if (!input.orderId || !["cash", "qr"].includes(input.paymentMethod)) throw new Error("ข้อมูลการชำระเงินไม่ครบ");
      if (input.paymentMethod === "qr" && !(input.file instanceof Blob)) throw new Error("กรุณาเลือกรูปสลิป");
      const form = new FormData();
      form.append("order_id", String(input.orderId));
      form.append("payment_method", input.paymentMethod);
      if (input.paymentMethod === "qr") form.append("file", input.file, input.file.name || "slip.jpg");
      const response = await fetch(`${config.apiUrl}/functions/v1/customer-payment-verify`, {
        method: "POST",
        headers: { apikey: config.anonKey, Authorization: `Bearer ${config.anonKey}`, "X-Line-ID-Token": idToken },
        body: form,
      });
      const raw = await response.text();
      let body = {}; try { body = raw ? JSON.parse(raw) : {}; } catch { body = { error: raw }; }
      if (!response.ok || body.success === false) throw new Error(body.error || body.message || `Payment API HTTP ${response.status}`);
      return body;
    },
  };

  global.BalenristaCustomerAdapter = adapter;
})(window);
