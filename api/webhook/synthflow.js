var https = require("https");

var HUBSPOT_TOKEN = process.env.HUBSPOT_ACCESS_TOKEN;

var FIELD_MAP = {
  first_name: "firstname",
  last_name: "lastname",
  email_address: "email",
  project_site_address: "location_of_interest",
  business_type: "business_type",
  budget: "cpq_test_budget",
  reason_for_charging: "cpq_test_why_install_ev_charging"
};

var ENUM_VALUES = {
  business_type: [
    "Business owner",
    "Charge point operator",
    "Distributor",
    "Vendor",
    "Other"
  ],
  cpq_test_budget: [
    "I have allocated capital for EV charging",
    "I need a financed option or subscription"
  ],
  cpq_test_why_install_ev_charging: [
    "Losing revenue from EV traffic charging elsewhere",
    "Brand modernization",
    "Competitive pressure",
    "Compliance (e.g., EV mandates)",
    "Other"
  ]
};

function httpsRequest(options, body) {
  return new Promise(function(resolve, reject) {
    var req = https.request(options, function(res) {
      var data = "";
      res.on("data", function(chunk) { data += chunk; });
      res.on("end", function() {
        try {
          resolve({ status: res.statusCode, data: JSON.parse(data) });
        } catch (e) {
          resolve({ status: res.statusCode, data: data });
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
  return phone.replace(/[^\d]/g, "").replace(/^1(\d{10})$/, "$1");
}

function matchEnum(value, validValues) {
  if (!value) return null;
  var lower = value.toLowerCase().trim();
  var i;
  for (i = 0; i < validValues.length; i++) {
    if (validValues[i].toLowerCase() === lower) return validValues[i];
  }
  for (i = 0; i < validValues.length; i++) {
    if (validValues[i].toLowerCase().indexOf(lower) !== -1 || lower.indexOf(validValues[i].toLowerCase()) !== -1) {
      return validValues[i];
    }
  }
  for (i = 0; i < validValues.length; i++) {
    if (validValues[i].toLowerCase() === "other") return validValues[i];
  }
  return null;
}

function mapToHubSpotProperties(callData) {
  var properties = {};
  var synthKeys = Object.keys(FIELD_MAP);
  for (var i = 0; i < synthKeys.length; i++) {
    var synthKey = synthKeys[i];
    var hsKey = FIELD_MAP[synthKey];
    var value = callData[synthKey];
    if (!value) continue;
    if (ENUM_VALUES[hsKey]) {
      var matched = matchEnum(String(value), ENUM_VALUES[hsKey]);
      if (matched) properties[hsKey] = matched;
    } else {
      properties[hsKey] = String(value).trim();
    }
  }
  return properties;
}

function extractPhone(callData) {
  var sources = [
    callData.phone_number,
    callData.caller_phone_number,
    callData.caller,
    callData.from,
    callData.phone,
    callData.customer_number
  ];
  for (var i = 0; i < sources.length; i++) {
    if (sources[i]) return normalizePhone(String(sources[i]));
  }
  return null;
}

function extractEmail(callData) {
  return callData.email_address || callData.email || null;
}

function searchContacts(filterGroups) {
  return httpsRequest(
    {
      hostname: "api.hubapi.com",
      path: "/crm/v3/objects/contacts/search",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + HUBSPOT_TOKEN
      }
    },
    JSON.stringify({
      filterGroups: filterGroups,
      properties: ["firstname", "lastname", "email", "phone"],
      limit: 1
    })
  ).then(function(res) {
    if (res.status === 200 && res.data.total > 0) {
      return res.data.results[0];
    }
    return null;
  });
}

function searchByPhone(phone) {
  return searchContacts([
    { filters: [{ propertyName: "phone", operator: "EQ", value: phone }] },
    { filters: [{ propertyName: "phone", operator: "EQ", value: "+1" + phone }] },
    { filters: [{ propertyName: "phone", operator: "EQ", value: "1" + phone }] },
    { filters: [{ propertyName: "phone", operator: "EQ", value: "+" + phone }] }
  ]);
}

function searchByEmail(email) {
  return searchContacts([
    { filters: [{ propertyName: "email", operator: "EQ", value: email }] }
  ]);
}

function updateContact(contactId, properties) {
  return httpsRequest(
    {
      hostname: "api.hubapi.com",
      path: "/crm/v3/objects/contacts/" + contactId,
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + HUBSPOT_TOKEN
      }
    },
    JSON.stringify({ properties: properties })
  );
}

function createContact(properties) {
  return httpsRequest(
    {
      hostname: "api.hubapi.com",
      path: "/crm/v3/objects/contacts",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + HUBSPOT_TOKEN
      }
    },
    JSON.stringify({ properties: properties })
  );
}

module.exports = function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({ status: "ok", service: "synthflow-hubspot-sync" });
  }

  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  if (!HUBSPOT_TOKEN) {
    return res.status(500).json({ ok: false, error: "HUBSPOT_ACCESS_TOKEN not set" });
  }

  var body = req.body;
  console.log("Incoming:", JSON.stringify(body).slice(0, 500));

  var phone = extractPhone(body);
  var email = extractEmail(body);
  var properties = mapToHubSpotProperties(body);

  console.log("Phone:", phone, "Email:", email);
  console.log("Mapped properties:", JSON.stringify(properties));

  if (Object.keys(properties).length === 0 && !phone) {
    return res.status(422).json({ ok: false, error: "No usable data in payload" });
  }

  var phonePromise;
  if (phone) {
    phonePromise = searchByPhone(phone);
  } else {
    phonePromise = Promise.resolve(null);
  }

  phonePromise.then(function(contact) {
    if (contact) {
      console.log("Found contact " + contact.id + " by phone — updating");
      return updateContact(contact.id, properties).then(function(result) {
        if (result.status === 200) {
          return res.status(200).json({ ok: true, action: "updated_by_phone", contactId: contact.id });
        } else {
          return res.status(500).json({ ok: false, error: "Update failed", details: result.data });
        }
      });
    }

    if (email) {
      return searchByEmail(email).then(function(contact) {
        if (contact) {
          console.log("Found contact " + contact.id + " by email — updating");
          if (phone) properties.phone = phone;
          return updateContact(contact.id, properties).then(function(result) {
            if (result.status === 200) {
              return res.status(200).json({ ok: true, action: "updated_by_email", contactId: contact.id });
            } else {
              return res.status(500).json({ ok: false, error: "Update failed", details: result.data });
            }
          });
        }

        return createNew();
      });
    }

    return createNew();

    function createNew() {
      console.log("No contact found — creating new");
      if (phone) properties.phone = phone;
      return createContact(properties).then(function(result) {
        if (result.status === 201) {
          return res.status(200).json({ ok: true, action: "created", contactId: result.data.id });
        } else {
          console.error("Create failed:", JSON.stringify(result.data));
          return res.status(500).json({ ok: false, error: "Create failed", details: result.data });
        }
      });
    }
  }).catch(function(err) {
    console.error("Error:", err.message);
    return res.status(500).json({ ok: false, error: err.message });
  });
};
