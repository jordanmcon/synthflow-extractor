// ============================================================
// FILE: api/webhook/synthflow.js
//
// Vercel Serverless Function — Synthflow → HubSpot Contact Sync
// ============================================================
//
// FOLDER STRUCTURE FOR YOUR VERCEL PROJECT:
//
//   your-repo/
//   ├── api/
//   │   └── webhook/
//   │       └── synthflow.js   ← this file
//   ├── package.json           ← { "name": "synthflow-hubspot", "version": "1.0.0" }
//   └── vercel.json            ← (optional, not required)
//
// SETUP:
//   1. Put this file at api/webhook/synthflow.js in your repo
//   2. Set HUBSPOT_ACCESS_TOKEN in Vercel Environment Variables
//   3. Deploy / redeploy
//   4. Your endpoint will be: https://synthflow-extractor.vercel.app/api/webhook/synthflow
//   5. Paste that URL into Synthflow's Custom Action endpoint
//
// ============================================================

const https = require("https");

const HUBSPOT_TOKEN = process.env.HUBSPOT_ACCESS_TOKEN;

// ---- Synthflow field → HubSpot property mapping ----

const FIELD_MAP = {
  first_name:           "firstname",
  last_name:            "lastname",
  email_address:        "email",
  project_site_address: "location_of_interest",
  business_type:        "business_type",
  budget:               "cpq_test_budget",
  reason_for_charging:  "cpq_test_why_install_ev_charging",
};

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

function normalizePhone(phone) {
  if (!phone) return null;
  return phone.replace(/[^\d+]/g, "").replace(/^1(\d{10})$/, "$1");
}

function matchEnum(value, validValues) {
  if (!value) return null;
  const lower = value.toLowerCase().trim();
  const exact = validValues.find((v) => v.toLowerCase() === lower);
  if (exact) return exact;
  const partial = validValues.find(
    (v) => v.toLowerCase().includes(lower) || lower.includes(v.toLowerCase())
  );
  if (partial) return partial;
  const other = validValues.find((v) => v.toLowerCase() === "other");
  return other || null;
}

function mapToHubSpotProperties(callData) {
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

    if (ENUM_VALUES[hsKey]) {
      const matched = matchEnum(String(value), ENUM_VALUES[hsKey]);
      if (matched) properties[hsKey] = matched;
    } else {
      properties[hsKey] = String(value).trim();
    }
  }
  return properties;
}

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
  return httpsRequest(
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
}

async function createContact(phone, properties) {
  properties.phone = phone;
  return httpsRequest(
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
}

// ---- Vercel Serverless Handler ----

module.exports = async function handler(req, res) {
  // Health check
  if (req.method === "GET") {
    return res.status(200).json({ status: "ok", service: "synthflow-hubspot-sync" });
  }

  // Only accept POST
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  // Check for HubSpot token
  if (!HUBSPOT_TOKEN) {
    console.error("HUBSPOT_ACCESS_TOKEN not set");
    return res.status(500).json({ ok: false, error: "Server misconfigured — missing HUBSPOT_ACCESS_TOKEN" });
  }

  try {
    const callData = req.body;
    console.log("Incoming webhook:", JSON.stringify(callData).slice(0, 300));

    const phone = extractPhone(callData);
    if (!phone) {
      return res.status(422).json({ ok: false, error: "No phone number found in payload" });
    }

    const properties = mapToHubSpotProperties(callData);
    if (Object.keys(properties).length === 0) {
      return res.status(422).json({ ok: false, error: "No mappable properties found in payload" });
    }

    console.log(`Phone: ${phone}`);
    console.log("Properties:", JSON.stringify(properties));

    // Search for existing contact
    const contact = await searchContactByPhone(phone);

    if (contact) {
      console.log(`Found contact ${contact.id} — updating`);
      const result = await updateContact(contact.id, properties);
      if (result.status === 200) {
        console.log(`✅ Contact ${contact.id} updated`);
        return res.status(200).json({ ok: true, action: "updated", contactId: contact.id });
      } else {
        console.error("Update failed:", result.data);
        return res.status(500).json({ ok: false, error: "HubSpot update failed", details: result.data });
      }
    } else {
      console.log("No contact found — creating new");
      const result = await createContact(phone, properties);
      if (result.status === 201) {
        console.log(`✅ Contact created: ${result.data.id}`);
        return res.status(200).json({ ok: true, action: "created", contactId: result.data.id });
      } else {
        console.error("Create failed:", result.data);
        return res.status(500).json({ ok: false, error: "HubSpot create failed", details: result.data });
      }
    }
  } catch (err) {
    console.error("Error:", err.message);
    return res.status(500).json({ ok: false, error: err.message });
  }
};
