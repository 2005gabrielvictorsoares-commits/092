
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const API = "https://api.syncpayments.com.br/api/partner/v1";
const DELIVERY = 1000;

const PRODUCTS = {
  "092 Clássico": 1990,
  "092 Duplo": 2690,
  "092 Bacon": 2590,
  "092 Insano": 3290,
  "Tradicional Salada": 1690,
  "Tradicional Queijo": 1490,
  "Batata frita": 1200,
  "Coca-Cola lata": 500,
  "Coca-Cola 1 litro": 800,
  "Coca-Cola 2 litros": 1000,
};

const COMBOS = {
  1: 3590,
  2: 5590,
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

function digits(value) {
  return String(value || "").replace(/\D/g, "");
}

function priceItems(items) {
  if (!Array.isArray(items) || !items.length || items.length > 30) {
    throw new Error("Carrinho inválido.");
  }

  let subtotal = 0;
  const safeItems = [];

  for (const item of items) {
    const name = String(item.name || "");
    const qty = Number(item.qty);

    if (!Number.isInteger(qty) || qty < 1 || qty > 20) {
      throw new Error("Quantidade inválida.");
    }

    let unitPrice = PRODUCTS[name];

    if (unitPrice === undefined) {
      const combo = name.match(/^Combo ([12]) — /);

      if (!combo) {
        throw new Error("Produto não encontrado: " + name);
      }

      unitPrice = COMBOS[Number(combo[1])];
    }

    subtotal += unitPrice * qty;
    safeItems.push({ name, qty, unitPrice });
  }

  if (subtotal > 2000000) {
    throw new Error("Valor do pedido muito alto.");
  }

  return { subtotal, safeItems };
}

async function getAccessToken(env) {
  const response = await fetch(`${API}/auth-token`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Accept": "application/json",
    },
    body: JSON.stringify({
      client_id: env.SYNCPAY_CLIENT_ID,
      client_secret: env.SYNCPAY_CLIENT_SECRET,
    }),
  });

  const data = await response.json();

  if (!response.ok || !data.access_token) {
    throw new Error("Falha na autenticação da SyncPay.");
  }

  return data.access_token;
}

async function createPix(env, orderId, customer, totalCents) {
  const token = await getAccessToken(env);

  const response = await fetch(`${API}/cash-in`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json",
      "Accept": "application/json",
    },
    body: JSON.stringify({
      amount: Number((totalCents / 100).toFixed(2)),
      description: `Pedido 092 BURGERS ${orderId}`,
      client: {
        name: customer.name,
        cpf: customer.cpf,
        email: customer.email,
        phone: customer.phone,
      },
    }),
  });

  const data = await response.json();

  if (!response.ok || !data.identifier || !data.pix_code) {
    throw new Error("A SyncPay não conseguiu gerar o Pix.");
  }

  return data;
}

async function createOrder(request, env) {
  const body = await request.json();
  const customer = body.customer || {};
  const payment = body.payment;

  const name = String(customer.name || "").trim();
  const address = String(customer.address || "").trim();
  const cpf = digits(customer.cpf);
  const email = String(customer.email || "").trim();
  const phone = digits(customer.phone);

  if (
    !name || name.length > 120 ||
    !address || address.length > 400 ||
    cpf.length !== 11 ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
    email.length > 160 ||
    phone.length < 10 || phone.length > 13
  ) {
    return json({ error: "Confira os dados do cliente." }, 400);
  }

  if (payment !== "PIX" && payment !== "DINHEIRO") {
    return json({ error: "Forma de pagamento inválida." }, 400);
  }

  const { subtotal, safeItems } = priceItems(body.items);
  const total = subtotal + DELIVERY;
  const orderId = crypto.randomUUID();

  await env.DB.prepare(`
    INSERT INTO orders (
      id, customer_name, customer_email, customer_phone,
      delivery_address, items_json, subtotal_cents,
      delivery_cents, total_cents, payment_method, payment_status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
  `).bind(
    orderId,
    name,
    email,
    phone,
    address,
    JSON.stringify(safeItems),
    subtotal,
    DELIVERY,
    total,
    payment
  ).run();

  if (payment === "DINHEIRO") {
    return json({ orderId, payment: "DINHEIRO" });
  }

  try {
    const pix = await createPix(
      env,
      orderId,
      { name, cpf, email, phone },
      total
    );

    await env.DB.prepare(`
      UPDATE orders
      SET provider_payment_id = ?,
          pix_copy_paste = ?,
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).bind(pix.identifier, pix.pix_code, orderId).run();

    return json({
      orderId,
      pixCode: pix.pix_code,
    });
  } catch (error) {
    await env.DB.prepare(`
      UPDATE orders
      SET payment_status = 'failed',
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).bind(orderId).run();

    throw error;
  }
}

async function orderStatus(id, env) {
  const order = await env.DB.prepare(
    "SELECT payment_status FROM orders WHERE id = ?"
  ).bind(id).first();

  if (!order) {
    return json({ error: "Pedido não encontrado." }, 404);
  }

  return json({ status: order.payment_status });
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;

  let result = 0;

  for (let i = 0; i < a.length; i++) {
    result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return result === 0;
}

async function verifyWebhook(rawBody, signature, secret) {
  if (!signature || !secret) return false;

  const parts = Object.fromEntries(
    signature.split(",").map(part => {
      const [key, value] = part.trim().split("=");
      return [key, value];
    })
  );

  const timestamp = Number(parts.t);
  const received = parts.v1 || "";

  if (
    !timestamp ||
    !received ||
    Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 300
  ) {
    return false;
  }

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );

  const signed = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`${timestamp}.${rawBody}`)
  );

  const expected = [...new Uint8Array(signed)]
    .map(byte => byte.toString(16).padStart(2, "0"))
    .join("");

  return safeEqual(expected, received.toLowerCase());
}

async function receiveWebhook(request, env) {
  const rawBody = await request.text();

  const valid = await verifyWebhook(
    rawBody,
    request.headers.get("X-SyncPay-Signature"),
    env.SYNCPAY_WEBHOOK_SECRET
  );

  if (!valid) {
    return json({ error: "Assinatura inválida." }, 401);
  }

  let event;

  try {
    event = JSON.parse(rawBody);
  } catch {
    return json({ error: "Evento inválido." }, 400);
  }

  if (!event.event_id || !event.transaction) {
    return json({ error: "Evento incompleto." }, 400);
  }

  if (
    event.event !== "transaction.updated" &&
    event.event !== "transaction.created"
  ) {
    return json({ received: true, ignored: true });
  }

  const transaction = event.transaction;
  const identifier = transaction.reference_id;

  if (!identifier) {
    return json({ error: "Identificador ausente." }, 400);
  }

  const existing = await env.DB.prepare(`
    SELECT event_id FROM webhook_events WHERE event_id = ?
  `).bind(event.event_id).first();

  if (existing) {
    return json({ received: true, duplicate: true });
  }

  await env.DB.prepare(`
    INSERT INTO webhook_events (event_id) VALUES (?)
  `).bind(event.event_id).run();

  const order = await env.DB.prepare(`
    SELECT id, total_cents, payment_status
    FROM orders
    WHERE provider_payment_id = ?
  `).bind(identifier).first();

  if (!order) {
    return json({ received: true, ignored: true });
  }

  const amountCents = Math.round(Number(transaction.amount) * 100);

  if (amountCents !== order.total_cents) {
    return json({ error: "Valor do pagamento não confere." }, 400);
  }

  if (
    transaction.status === "completed" &&
    order.payment_status === "pending"
  ) {
    await env.DB.prepare(`
      UPDATE orders
      SET payment_status = 'paid',
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND payment_status = 'pending'
    `).bind(order.id).run();
  }

  if (
    ["refunded", "failed", "refused", "chargeback"].includes(
      transaction.status
    )
  ) {
    await env.DB.prepare(`
      UPDATE orders
      SET payment_status = 'failed',
          updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND payment_status = 'pending'
    `).bind(order.id).run();
  }

  return json({ received: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    try {
      if (path === "/api/payments" && request.method === "POST") {
        return await createOrder(request, env);
      }

      if (path.startsWith("/api/orders/") && request.method === "GET") {
        const id = path.split("/").pop();
        return await orderStatus(id, env);
      }

      if (path === "/api/webhooks/syncpay" && request.method === "POST") {
        return await receiveWebhook(request, env);
      }

      if (path.startsWith("/api/")) {
        return json({ error: "Rota não encontrada." }, 404);
      }

      return env.ASSETS.fetch(request);
    } catch (error) {
      console.error("Erro na integração 092:", error.message);
      return json({
        error: error.message || "Erro interno."
      }, 500);
    }
  },
};
