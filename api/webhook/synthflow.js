var https = require("https");

var HUBSPOT_TOKEN = process.env.HUBSPOT_ACCESS_TOKEN;

var FIELD_MAP = {
  first_name: "firstname",
  last_name: "lastname",
  email_address: "email",
  email: "email",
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
  var cleaned = phone.replace(/[^\d+]/g, "");
  cleaned = cleaned.replace(/^\+1/, "").replace(/^1(\d{10})$/, "$1");
  return cleaned || null;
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

function extractAllData(payload) {
  var flat = {};
  var i, keys, entry, action, rvKeys, val;

  var cv = payload.collected_variables;
  if (cv && typeof cv === "object") {
    keys = Object.keys(cv);
    for (i = 0; i < keys.length; i++) {
      entry = cv[keys[i]];
      if (entry && entry.collected && entry.value !== null && entry.value !== "") {
        flat[keys[i]] = String(entry.value);
      }
    }
  }

  var ea = payload.executed_actions;
  if (ea && typeof ea === "object") {
    keys = Object.keys(ea);
    for (i = 0; i < keys.length; i++) {
      action = ea[keys[i]];
      if (action && action.return_value && typeof action.return_value === "object") {
        rvKeys = Object.keys(action.return_value);
        for (var k = 0; k < rvKeys.length; k++) {
          val = action.return_value[rvKeys[k]];
          if (val !== null && val !== "" && val !== undefined) {
            flat[rvKeys[k]] = String(val);
          }
        }
      }
    }
  }

  var topKeys = Object.keys(FIELD_MAP);
  for (i = 0; i < topKeys.length; i++) {
    if (!flat[topKeys[i]] && payload[topKeys[i]]) {
      flat[topKeys[i]] = String(payload[topKeys[i]]);
    }
  }

  if (payload.lead) {
    if (payload.lead.name && !flat.first_name) flat.first_name = payload.lead.name;
    if (payload.lead.email && !flat.email_address) flat.email_address = payload.lead.email;
  }

  if (payload.metadata && typeof payload.metadata === "object") {
    keys = Object.keys(payload.metadata);
    for (i = 0; i < keys.length; i++) {
      if (!flat[keys[i]] && payload.metadata[keys[i]]) {
        flat[keys[i]] = String(payload.metadata[keys[i]]);
      }
    }
  }

  return flat;
}

function extractPhone(payload) {
  if (payload.lead && payload.lead.phone_number) {
    return normalizePhone(String(payload.lead.phone_number));
  }
  var phoneKeys = [
    "phone_number", "caller_phone_number", "caller", "from",
    "phone", "customer_number"
  ];
  var i;
  for (i = 0; i < phoneKeys.length; i++) {
    if (payload[phoneKeys[i]]) return normalizePhone(String(payload[phoneKeys[i]]));
  }
  var cv = payload.collected_variables;
  if (cv) {
    var cvKeys = Object.keys(cv);
    for (i = 0; i < cvKeys.length; i++) {
      var key = cvKeys[i].toLowerCase();
      if (key.indexOf("phone") !== -1 || key.indexOf("number") !== -1) {
        if (cv[cvKeys[i]].collected && cv[cvKeys[i]].value) {
          return normalizePhone(String(cv[cvKeys[i]].value));
        }
      }
    }
  }
  return null;
}

function extractEmail(data) {
  return data.email_address || data.email || null;
}

function extractCallDetails(payload) {
  var details = {};

  // Call summary from analysis
  if (payload.analysis && payload.analysis.call_summary_feedback) {
    details.synthflow_call_summary = payload.analysis.call_summary_feedback;
  }

  // Call duration in seconds
  if (payload.call && payload.call.duration) {
    details.synthflow_call_duration = String(payload.call.duration);
  }

  // Recording URL
  if (payload.call && payload.call.recording_url) {
    details.synthflow_recording_url = payload.call.recording_url;
  }

  // Call date — HubSpot date type needs midnight UTC timestamp in ms
  if (payload.call && payload.call.start_time) {
    try {
      var d = new Date(payload.call.start_time);
      var midnightUTC = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
      details.synthflow_call_date = String(midnightUTC.getTime());
    } catch (e) {
      details.synthflow_call_date = payload.call.start_time;
    }
  }

  return details;
}

function mapToHubSpotProperties(data) {
  var properties = {};
  var synthKeys = Object.keys(FIELD_MAP);
  for (var i = 0; i < synthKeys.length; i++) {
    var synthKey = synthKeys[i];
    var hsKey = FIELD_MAP[synthKey];
    var value = data[synthKey];
    if (!value) continue;
    if (properties[hsKey]) continue;
    if (ENUM_VALUES[hsKey]) {
      var matched = matchEnum(String(value), ENUM_VALUES[hsKey]);
      if (matched) properties[hsKey] = matched;
    } else {
      properties[hsKey] = String(value).trim();
    }
  }
  return properties;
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

  var payload = req.body;
  console.log("FULL PAYLOAD:", JSON.stringify(payload, null, 2));

  var allData = extractAllData(payload);
  console.log("EXTRACTED DATA:", JSON.stringify(allData, null, 2));

  var phone = extractPhone(payload);
  var email = extractEmail(allData);
  var properties = mapToHubSpotProperties(allData);

  // Merge in call details (summary, duration, recording, date)
  var callDetails = extractCallDetails(payload);
  var cdKeys = Object.keys(callDetails);
  for (var c = 0; c < cdKeys.length; c++) {
    properties[cdKeys[c]] = callDetails[cdKeys[c]];
  }

  console.log("Phone:", phone);
  console.log("Email:", email);
  console.log("HubSpot properties:", JSON.stringify(properties));

  if (Object.keys(properties).length === 0 && !phone) {
    return res.status(200).json({
      ok: false,
      warning: "No usable data found in payload",
      extracted: allData
    });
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
          return res.status(200).json({ ok: true, action: "updated_by_phone", contactId: contact.id, properties: properties });
        } else {
          return res.status(200).json({ ok: false, error: "Update failed", details: result.data });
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
              return res.status(200).json({ ok: true, action: "updated_by_email", contactId: contact.id, properties: properties });
            } else {
              return res.status(200).json({ ok: false, error: "Update failed", details: result.data });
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
          return res.status(200).json({ ok: true, action: "created", contactId: result.data.id, properties: properties });
        } else {
          console.error("Create failed:", JSON.stringify(result.data));
          return res.status(200).json({ ok: false, error: "Create failed", details: result.data });
        }
      });
    }
  }).catch(function(err) {
    console.error("Error:", err.message);
    return res.status(200).json({ ok: false, error: err.message });
  });
};
