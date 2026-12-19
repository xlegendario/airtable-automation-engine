import test from "node:test";
import assert from "node:assert/strict";

import { calculateLinkedUnitPrice } from "../src/automations/calculateLinkedUnitPrice.js";

function fakeCtx(unitFields) {
  const writes = [];

  return {
    writes,
    airtable: {
      async getRecord(table, id) {
        return { id, fields: unitFields };
      },
      async updateRecord(table, id, fields) {
        writes.push({ table, id, fields });
      }
    }
  };
}

function woovinOrder(extra = {}) {
  return {
    id: "recORDER",
    fields: {
      "Linked Inventory Unit": ["recUNIT"],
      "Fulfillment Status": "Confirmed",
      "Store Name": ["Woovin"],
      "Client Country": ["Netherlands"],
      "Offer To Store": 219,
      ...extra
    }
  };
}

const unitPrice = (ctx) =>
  ctx.writes.find((w) => w.table === "Inventory Units").fields["Selling Price"];

test("a claimed VAT0 pair on Woovin is sold without VAT, though the order has no Offer VAT Type", async () => {
  const ctx = fakeCtx({ "VAT Type": "VAT0" });

  await calculateLinkedUnitPrice.run(woovinOrder(), ctx);

  assert.equal(unitPrice(ctx), 180.99);
});

test("a margin pair keeps the price as it is", async () => {
  const ctx = fakeCtx({ "VAT Type": "Margin" });

  await calculateLinkedUnitPrice.run(woovinOrder({ "Offer VAT Type": "VAT21" }), ctx);

  assert.equal(unitPrice(ctx), 219);
});

test("an accepted VAT0 offer still comes out the same as before", async () => {
  const ctx = fakeCtx({ "VAT Type": "VAT0" });

  await calculateLinkedUnitPrice.run(
    woovinOrder({ "Offer VAT Type": "VAT21", "Offer Accepted?": true, "Offer To Store": 212 }),
    ctx
  );

  assert.equal(unitPrice(ctx), 175.21);
});

test("a unit without VAT Type falls back on Offer VAT Type", async () => {
  const ctx = fakeCtx({});

  await calculateLinkedUnitPrice.run(woovinOrder({ "Offer VAT Type": "VAT21" }), ctx);

  assert.equal(unitPrice(ctx), 180.99);
});

test("a pair we bought keeps at least 10 incl. VAT, up to the store's maximum", async () => {
  const { withMinimumMargin } = await import("../src/automations/calculateLinkedUnitPrice.js");
  const own = { boughtByUs: true, vatType: "VAT0" };

  // ORD-038206: 81.25 left 7.02
  assert.equal(withMinimumMargin(81.25, { ...own, cost: 74.23, maxPrice: 95 }).toFixed(2), "82.49");
  // ORD-038688: already at the maximum
  assert.equal(withMinimumMargin(100, { ...own, cost: 92.35, maxPrice: 100 }), 100);
  assert.equal(withMinimumMargin(90, { ...own, cost: 70, maxPrice: 95 }), 90);
  assert.equal(withMinimumMargin(81.25, { cost: 74.23, maxPrice: 95, vatType: "VAT0", boughtByUs: false }), 81.25);
});

test("the older the order, the more of the room up to the maximum", async () => {
  const { withExtraMargin } = await import("../src/automations/calculateLinkedUnitPrice.js");
  const now = Date.parse("2026-12-19T12:00:00Z");
  const price = (orderDate, extra = {}) =>
    withExtraMargin(165, { maxPrice: 177.5, orderDate, boughtByUs: true, now, ...extra });

  assert.equal(price("2026-12-19T00:00:00Z"), 168.125);
  assert.equal(price("2026-12-17T12:00:00Z"), 171.25);
  assert.equal(price("2026-12-15T12:00:00Z"), 174.375);
  assert.equal(price("2026-12-15T12:00:00Z", { boughtByUs: false }), 165);
  assert.equal(withExtraMargin(180, { maxPrice: 177.5, orderDate: "2026-12-15", boughtByUs: true, now }), 180);
});
