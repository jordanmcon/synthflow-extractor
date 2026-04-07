// ============================================================
// Synthflow → HubSpot Contact Updater (Webhook Server)
// Deploys to Railway, Render, or any Node.js host
// ============================================================
//
// SETUP STEPS:
//
// 1. SET ENVIRONMENT VARIABLES:
//    HUBSPOT_ACCESS_TOKEN = your HubSpot private app access token
//      (Create one at Settings → Integrations → Private Apps
//       with "crm.objects.contacts.read" and "crm.objects.contacts.write" scopes)
//
// 2. DEPLOY THIS SERVER:
//    - Push to a GitHub repo with a package.json: { "scripts": { "start": "node server.js" } }
//    - Connect to Railway or Render
//    - Set the env var above
//    - Server starts on the PORT provided by the host (default 3000)
//
// 3. CONFIGURE SYNTHFLOW WEBHOOK:
//    - In Synthflow dashboard → Settings → Webhooks
//    - Set URL to: https://<your-deployed-url>/webhook/synthflow
//    - Select "Call Completed" events
//
// FLOW:
//   Synthflow call completes → webhook fires →
//   extract phone + fields from call data →
//   search HubSpot for contact by phone →
//   update contact properties (or create if not found)
// ============================================================

const http = require("http");
const https = require("https");

const PORT = process.env.PORT || 3000;
const HUBSPOT_TOKEN = process.env.HUBSPOT_ACCESS_TOKEN;

// ---- Synthflow field → HubSpot property mapping ----
// Synthflow sends extracted call data; these map to your custom HS properties.

const FIELD_MAP = {
  first_name:           "firstname",
  last_name:            "lastname",
  email_address:        "email",
  project_site_address: "location_of_interest",
  business_type:        "business_type",
  budget:               "cpq_test_budget",
  reason_for_charging:  "cpq_test_why_install_ev_charging",
};

// Valid enum values for dropdown properties (HubSpot rejects invalid values)
const ENUM_VALUES = {
  business_type: [
    "Business owner",
    "Charge point operator",
    "Distributor",
    "Vendor",
    "Other",
  ],
  cpq_test_budget: [
    "I have allocated capital for EV charging",
    "I need a financed option or subscription",
  ],
  cpq_test_why_install_ev_charging: [
    "Losing revenue from EV traffic charging elsewhere",
    "Brand modernization",
    "Competitive pressure",
    "Compliance (e.g., EV mandates)",
    "Other",
  ],
};

// ---- Helpers ----

function httpsRequest(options, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(data) });
        } catch {
          resolve({ status: res.statusCode, data });
        }
      });
    });
    req.on("error", reject);
    if (body) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      try { resolve(JSON.parse(body)); }
      catch { reject(new Error("Invalid JSON")); }
    });
    req.on("error", reject);
  });
}

// Normalize phone to digits-only for matching
function normalizePhone(phone) {
  if (!phone) return null;
  return phone.replace(/[^\d+]/g, "").replace(/^1(\d{10})$/, "$1");
}

// Fuzzy-match enum values (Synthflow may return slightly different wording)
function matchEnum(value, validValues) {
  if (!value) return null;
  const lower = value.toLowerCase().trim();

  // Exact match first
  const exact = validValues.find((v) => v.toLowerCase() === lower);
  if (exact) return exact;

  // Partial / contains match
  const partial = validValues.find(
    (v) => v.toLowerCase().includes(lower) || lower.includes(v.toLowerCase())
  );
  if (partial) return partial;

  // Default to "Other" if available
  const other = validValues.find((v) => v.toLowerCase() === "other");
  return other || null;
}

// Extract Synthflow fields and map to HubSpot properties
function mapToHubSpotProperties(callData) {
  // Synthflow may nest extracted data in different places
  const extracted =
    callData.extracted_data ||
    callData.call_data ||
    callData.variables ||
    callData.data ||
    callData;

  const properties = {};

  for (const [synthKey, hsKey] of Object.entries(FIELD_MAP)) {
    let value = extracted[synthKey];
    if (!value && callData[synthKey]) value = callData[synthKey];
    if (!value) continue;

    // Validate enum fields
    if (ENUM_VALUES[hsKey]) {
      const matched = matchEnum(String(value), ENUM_VALUES[hsKey]);
      if (matched) properties[hsKey] = matched;
    } else {
      properties[hsKey] = String(value).trim();
    }
  }

  return properties;
}

// Extract phone number from call data
function extractPhone(callData) {
  const sources = [
    callData.caller,
    callData.from,
    callData.phone_number,
    callData.customer_number,
    callData.phone,
    callData?.extracted_data?.phone,
    callData?.call_data?.phone,
    callData?.data?.phone,
  ];
  for (const p of sources) {
    if (p) return normalizePhone(String(p));
  }
  return null;
}

// ---- HubSpot API calls ----

async function searchContactByPhone(phone) {
  const body = JSON.stringify({
    filterGroups: [
      { filters: [{ propertyName: "phone", operator: "EQ", value: phone }] },
      { filters: [{ propertyName: "phone", operator: "EQ", value: `+1${phone}` }] },
      { filters: [{ propertyName: "phone", operator: "EQ", value: `1${phone}` }] },
    ],
    properties: [
      "firstname", "lastname", "email", "phone",
      "business_type", "cpq_test_budget",
      "cpq_test_why_install_ev_charging", "location_of_interest",
    ],
    limit: 1,
  });

  const res = await httpsRequest(
    {
      hostname: "api.hubapi.com",
      path: "/crm/v3/objects/contacts/search",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${HUBSPOT_TOKEN}`,
      },
    },
    body
  );

  if (res.status === 200 && res.data.total > 0) {
    return res.data.results[0];
  }
  return null;
}

async function updateContact(contactId, properties) {
  const res = await httpsRequest(
    {
      hostname: "api.hubapi.com",
      path: `/crm/v3/objects/contacts/${contactId}`,
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${HUBSPOT_TOKEN}`,
      },
    },
    JSON.stringify({ properties })
  );
  return res;
}

async function createContact(phone, properties) {
  properties.phone = phone;
  const res = await httpsRequest(
    {
      hostname: "api.hubapi.com",
      path: "/crm/v3/objects/contacts",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${HUBSPOT_TOKEN}`,
      },
    },
    JSON.stringify({ properties })
  );
  return res;
}

// ---- Main webhook handler ----

async function handleSynthflowWebhook(callData) {
  const phone = extractPhone(callData);
  if (!phone) {
    return { ok: false, error: "No phone number found in webhook payload" };
  }

  const properties = mapToHubSpotProperties(callData);
  if (Object.keys(properties).length === 0) {
    return { ok: false, error: "No mappable properties found in webhook payload" };
  }

  console.log(`[${ts()}] Phone: ${phone}`);
  console.log(`[${ts()}] Properties to set:`, JSON.stringify(properties, null, 2));

  // Search for existing contact
  const contact = await searchContactByPhone(phone);

  if (contact) {
    console.log(`[${ts()}] Found contact ${contact.id} — updating`);
    const res = await updateContact(contact.id, properties);
    if (res.status === 200) {
      console.log(`[${ts()}] ✅ Contact ${contact.id} updated`);
      return { ok: true, action: "updated", contactId: contact.id };
    } else {
      console.error(`[${ts()}] ❌ Update failed:`, res.data);
      return { ok: false, error: "Update failed", details: res.data };
    }
  } else {
    console.log(`[${ts()}] No contact found — creating new`);
    const res = await createContact(phone, properties);
    if (res.status === 201) {
      console.log(`[${ts()}] ✅ Contact created: ${res.data.id}`);
      return { ok: true, action: "created", contactId: res.data.id };
    } else {
      console.error(`[${ts()}] ❌ Create failed:`, res.data);
      return { ok: false, error: "Create failed", details: res.data };
    }
  }
}

function ts() {
  return new Date().toISOString();
}

// ---- HTTP Server ----

const server = http.createServer(async (req, res) => {
  // Health check
  if (req.method === "GET" && (req.url === "/" || req.url === "/health")) {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", service: "synthflow-hubspot-sync" }));
    return;
  }

  // Synthflow webhook endpoint
  if (req.method === "POST" && req.url === "/webhook/synthflow") {
    try {
      const data = await parseBody(req);
      console.log(`\n[${ts()}] ===== Incoming Synthflow Webhook =====`);
      console.log(`[${ts()}] Payload preview:`, JSON.stringify(data).slice(0, 300));

      const result = await handleSynthflowWebhook(data);

      const statusCode = result.ok ? 200 : 422;
      res.writeHead(statusCode, { "Content-Type": "application/json" });
      res.end(JSON.stringify(result));
    } catch (err) {
      console.error(`[${ts()}] ❌ Error:`, err.message);
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: err.message }));
    }
    return;
  }

  // 404
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Not found" }));
});

server.listen(PORT, () => {
  console.log(`
╔══════════════════════════════════════════════════════╗
║   Synthflow → HubSpot Contact Sync                   ║
║   Listening on port ${PORT}                              ║
║   Webhook: POST /webhook/synthflow                    ║
║   Health:  GET  /health                               ║
╠══════════════════════════════════════════════════════════╣
║   Field Mapping:                                      ║
║   first_name          → firstname                     ║
║   last_name           → lastname                      ║
║   email_address       → email                         ║
║   project_site_address→ location_of_interest          ║
║   business_type       → business_type                 ║
║   budget              → cpq_test_budget               ║
║   reason_for_charging → cpq_test_why_install_ev_charging ║
║                                                       ║
║   Contact matched by: phone number                    ║
╚══════════════════════════════════════════════════════════╝
  `);

  if (!HUBSPOT_TOKEN) {
    console.warn("⚠️  HUBSPOT_ACCESS_TOKEN is not set! API calls will fail.");
    console.warn("   Create a private app in HubSpot with contacts read/write scopes.");
  }
});
