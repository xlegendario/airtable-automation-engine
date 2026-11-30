import test from "node:test";
import assert from "node:assert/strict";

// The module reads KICKZ_CAVIAR_PORTAL_BASE_URL when it loads, so set it first and
// import afterwards. fetch is replaced so the label request goes nowhere.
process.env.KICKZ_CAVIAR_PORTAL_BASE_URL = "https://portal.test";

const fetchCalls = [];
globalThis.fetch = async (url, init) => {
  fetchCalls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
  return { ok: true, status: 200, text: async () => "" };
};

const { autoAllocateBestUnit, getDumpAsk, openOrdersOf } = await import(
  "../src/automations/autoAllocateBestUnit.js"
);

const NOW = new Date("2026-11-18T12:00:00Z");

test("getDumpAsk: Custom Selling Price when one is set", () => {
  const base = { "Custom Selling Price": 120 };
  assert.equal(getDumpAsk(base, NOW), 120);
  assert.equal(getDumpAsk({ ...base, "Dump Until": "2026-11-18" }, NOW), 120);
  assert.equal(getDumpAsk({ ...base, "Dump Until": "2026-12-01" }, NOW), 120);
});

test("getDumpAsk: null with no price, or past Dump Until", () => {
  assert.equal(getDumpAsk({}, NOW), null);
  assert.equal(getDumpAsk({ "Custom Selling Price": 0 }, NOW), null);
  assert.equal(
    getDumpAsk({ "Custom Selling Price": 120, "Dump Until": "2026-11-17" }, NOW),
    null
  );
});

test("dump unit is allocated to an order priced from the sale ask", async () => {
  fetchCalls.length = 0;

  const dumpUnit = {
    id: "recDUMP",
    fields: {
      Type: "Inventory",
      "VAT Type": "Margin",
      "Purchase Price": 90,
      "Ideal Selling Price": 200,
      "Minimum Selling Price": 180,
      "Custom Selling Price": 120,
    },
  };

  const updates = [];
  const ctx = {
    airtable: {
      listRecords: async () => [dumpUnit],
      updateRecord: async (table, id, fields) => {
        updates.push({ table, id, fields });
      },
    },
  };

  const order = {
    id: "recORDER",
    fields: {
      SKU: "DD1391-100",
      Size: "42",
      Client: ["recCLIENT"],
      "Target Buying Price": 120,
      "Maximum Buying Price": 130,
      "Auto Offer Accept?": ["Yes"],
    },
  };

  await autoAllocateBestUnit.run(order, ctx);

  const orderUpdate = updates.find((u) => u.table === "Unfulfilled Orders Log");
  assert.ok(orderUpdate, "order was allocated");
  assert.deepEqual(orderUpdate.fields["Linked Inventory Unit"], ["recDUMP"]);
  assert.equal(orderUpdate.fields["Fulfillment Status"], "Allocated");
  assert.equal(orderUpdate.fields["Final Buying Price"], 120);

  const unitUpdate = updates.find((u) => u.table === "Inventory Units");
  assert.equal(unitUpdate.id, "recDUMP");
  assert.equal(unitUpdate.fields["Availability Status"], "Reserved");
  assert.equal(unitUpdate.fields["Selling Price"], 120);
  assert.equal(unitUpdate.fields["Selling Method"], "Plug & Play");

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, "https://portal.test/api/consignment/request-label");
  assert.deepEqual(fetchCalls[0].body, { order_record_id: "recORDER" });
});

/*
 * A consignment unit that is already ours.
 *
 * Allocating a consignment unit IS the purchase from its consignor, which is
 * why a payable is stamped on it here. Once the pair is ours - a buyer sent
 * it back and we kept it - that stamp would buy a pair we already paid for,
 * and the Discord webhook would ask its consignor to post a pair that is on
 * our own shelf. Five of those went out in November 2026.
 */
test("our own consignment pair is allocated without being bought again", async () => {
  fetchCalls.length = 0;

  const ourPair = {
    id: "recOURS",
    fields: {
      "Item ID": "CS-008476",
      Type: "Consignment",
      "Own Stock?": true,
      "Cancel Status": "Return",
      "VAT Type": "Margin",
      "Purchase Price": 110,
      "Payment Status": "Paid",
      "Payment Note": "1100 (MO20261120)",
      "Ideal Selling Price": 125,
      "Minimum Selling Price": 117.5,
      "Seller ID": ["recSELLER"],
    },
  };

  const updates = [];
  const ctx = {
    airtable: {
      listRecords: async () => [ourPair],
      updateRecord: async (table, id, fields) => {
        updates.push({ table, id, fields });
      },
    },
  };

  await autoAllocateBestUnit.run(
    {
      id: "recORDER2",
      fields: {
        SKU: "A01FW702-BLK",
        Size: "43",
        Client: ["recCLIENT"],
        "Target Buying Price": 137,
        "Maximum Buying Price": 140,
        "Auto Offer Accept?": "Yes",
      },
    },
    ctx
  );

  const unitUpdate = updates.find((u) => u.table === "Inventory Units");
  assert.equal(unitUpdate.id, "recOURS");
  assert.equal(unitUpdate.fields["Availability Status"], "Reserved");

  // His payout for the sale that came back stands, untouched.
  assert.equal("Payment Status" in unitUpdate.fields, false);
  assert.equal("Payment Note" in unitUpdate.fields, false);
  assert.equal("Purchase Date" in unitUpdate.fields, false);

  // Only the label request, never the consignment webhook.
  assert.deepEqual(
    fetchCalls.map((call) => call.url),
    ["https://portal.test/api/consignment/request-label"]
  );
});

test("a store that is not on Auto Offer Accept is offered our pair, not handed it", async () => {
  fetchCalls.length = 0;

  const ownUnit = {
    id: "recOWN",
    fields: {
      Type: "Consignment",
      "Own Stock?": true,
      "VAT Type": "Margin",
      "Purchase Price": 90,
      "Ideal Selling Price": 120,
      "Minimum Selling Price": 110,
    },
  };

  const updates = [];
  const ctx = {
    airtable: {
      listRecords: async (table) => (table === "Inventory Units" ? [ownUnit] : []),
      updateRecord: async (table, id, fields) => {
        updates.push({ table, id, fields });
      },
    },
  };

  const order = (extra) => ({
    id: "recORDER",
    fields: {
      SKU: "A01FW702-BLK",
      Size: "43",
      Client: ["recCLIENT"],
      "Target Buying Price": 140,
      "Maximum Buying Price": 150,
      "Order Source": "Shopify",
      ...extra,
    },
  });

  await autoAllocateBestUnit.run(order({ "Auto Offer Accept?": ["No"] }), ctx);

  assert.ok(!updates.some((u) => u.fields["Fulfillment Status"] === "Allocated"), "not allocated");
  assert.ok(!updates.some((u) => u.table === "Inventory Units"), "the unit is not reserved");
  assert.ok(updates.some((u) => u.fields["Fulfillment Status"] === "Outsource"), "goes the offer road");

  // A store on Auto Offer Accept, and a marketplace order, are still allocated.
  for (const extra of [{ "Auto Offer Accept?": ["Yes"] }, { "Order Source": "Woovin Consignment" }]) {
    updates.length = 0;
    await autoAllocateBestUnit.run(order(extra), ctx);
    const allocated = updates.find((u) => u.table === "Unfulfilled Orders Log");
    assert.equal(allocated?.fields["Fulfillment Status"], "Allocated", JSON.stringify(extra));
  }
});

test("a pair still linked to an open order is not handed out again", async () => {
  const busyUnit = {
    id: "recBUSY",
    fields: {
      "Item ID": "CS-1",
      Type: "Consignment",
      "Own Stock?": true,
      "VAT Type": "Margin",
      "Purchase Price": 90,
      "Ideal Selling Price": 120,
      "Minimum Selling Price": 110,
      "Order ID (UOL)": ["ORD-1", "ORD-2"],
      "Fulfillment Status (UOL)": ["Returned", "Allocated"],
    },
  };
  const updates = [];
  const ctx = {
    airtable: {
      listRecords: async (table) => (table === "Inventory Units" ? [busyUnit] : []),
      updateRecord: async (table, id, fields) => {
        updates.push({ table, id, fields });
      },
    },
  };
  await autoAllocateBestUnit.run({
    id: "recORDER2",
    fields: {
      SKU: "A01FW702-BLK", Size: "44", Client: ["recCLIENT"],
      "Target Buying Price": 140, "Maximum Buying Price": 150,
      "Order Source": "Shopify", "Auto Offer Accept?": ["Yes"],
    },
  }, ctx);
  assert.ok(!updates.some((u) => u.fields["Fulfillment Status"] === "Allocated"), "not allocated twice");
  assert.ok(!updates.some((u) => u.table === "Inventory Units"), "unit untouched");

  assert.deepEqual(openOrdersOf({ fields: { "Order ID (UOL)": ["A", "B"], "Fulfillment Status (UOL)": ["Cancelled", "Store Fulfilled"] } }), []);
});
