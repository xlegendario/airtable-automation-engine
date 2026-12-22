import test from "node:test";
import assert from "node:assert/strict";

import {
  memberWtbInvoicePlan,
  memberWtbInvoiceTotal,
  memberWtbInvoiceMail,
  memberWtbInvoicingMode,
  pickMemberContact,
  euVatIdOutsideNl
} from "../src/lib/memberWtbInvoicing.js";
import { memberWtbInvoiceSkipReason } from "../src/automations/memberWtbInvoice.js";

test("Margin pair: margin invoice whoever buys it", () => {
  for (const buyer of [
    { buyerCountry: "Netherlands", buyerVatId: "NL868143649B01" },
    { buyerCountry: "Hungary", buyerVatId: "" },
    { buyerCountry: "Denmark", buyerVatId: "DK43628704" }
  ]) {
    const plan = memberWtbInvoicePlan({ vatType: "Margin", ...buyer });
    assert.equal(plan.label, "Margin");
    assert.equal(plan.vatTypeId, 688369464);
    assert.equal(plan.costAccountId, 1537847149);
    assert.equal(plan.vatNumber, null);
  }
});

test("VAT0 pair to a Dutch trader: VAT21, as KC202612-3743 (MWTB-000598)", () => {
  const plan = memberWtbInvoicePlan({ vatType: "VAT0", buyerCountry: "Netherlands", buyerVatId: "NL868143649B01" });
  assert.equal(plan.label, "VAT21");
  assert.equal(plan.vatTypeId, 701184043);
  assert.equal(plan.vatNumber, null);
  assert.equal(memberWtbInvoiceTotal(plan, 67.5), 81.68);
});

test("VAT0 and VAT21 pairs to an EU trader outside NL: reverse charge with his number", () => {
  const vat0 = memberWtbInvoicePlan({ vatType: "VAT0", buyerCountry: "Italy", buyerVatId: "IT 361938198" });
  assert.equal(vat0.label, "VAT0");
  assert.equal(vat0.vatTypeId, 775036437);
  assert.equal(vat0.vatNumber, "IT361938198");
  assert.equal(vat0.costAmountField, "Final Purchase Price");
  assert.equal(memberWtbInvoiceTotal(vat0, 130.66), 130.66);

  const vat21 = memberWtbInvoicePlan({ vatType: "VAT21", buyerCountry: "Denmark", buyerVatId: "DK43628704" });
  assert.equal(vat21.label, "VAT0");
  assert.equal(vat21.costAmountField, "Final Purchase Price (ex. VAT)");
});

test("No VAT number, or not an EU one: Dutch VAT", () => {
  assert.equal(memberWtbInvoicePlan({ vatType: "VAT21", buyerCountry: "Italy", buyerVatId: "" }).label, "VAT21");
  assert.equal(memberWtbInvoicePlan({ vatType: "VAT0", buyerCountry: "Italy", buyerVatId: "12345" }).label, "VAT21");
  assert.equal(memberWtbInvoicePlan({ vatType: "VAT0", buyerCountry: "Germany", buyerVatId: "NL868143649B01" }).label, "VAT21");
});

test("Outside the EU: no route, an export is made by hand", () => {
  assert.match(memberWtbInvoicePlan({ vatType: "VAT0", buyerCountry: "Switzerland", buyerVatId: "CHE123" }).error, /outside the EU/);
  assert.equal(memberWtbInvoicePlan({ vatType: "Margin", buyerCountry: "Switzerland" }).label, "Margin");
  assert.match(memberWtbInvoicePlan({ vatType: "" , buyerCountry: "Italy" }).error, /no invoice route/);
});

test("EU VAT format: prefix, NL excluded, Greece as EL", () => {
  assert.deepEqual(euVatIdOutsideNl("el 123.456.789"), { id: "EL123456789", countryCode: "EL", number: "123456789" });
  assert.equal(euVatIdOutsideNl("NL868143649B01"), null);
  assert.equal(euVatIdOutsideNl("GB123456789"), null);
  assert.equal(euVatIdOutsideNl(""), null);
});

test("Contact: one exact name, and not one with another VAT number", () => {
  const contacts = [
    { id: 1551222880, company_name: "SamSupplyWest", vat_number: "NL866742268B01" },
    { id: 1285299435, company_name: "SamSupplyWest", vat_number: "NL863908421B01" },
    { id: 5, company_name: "SamSupplyWest Two" }
  ];
  assert.equal(pickMemberContact(contacts, { names: ["SamSupplyWest"], vatId: "NL863908421B01" }).id, 1285299435);
  assert.equal(pickMemberContact(contacts, { names: ["SamSupplyWest"], vatId: "" }), null);
  assert.equal(pickMemberContact(contacts, { names: ["Sam"], vatId: "" }), null);
  assert.equal(pickMemberContact([{ id: 7, name: "Aron Csutortoki" }], { names: ["", "aron csutortoki"] }).id, 7);
});

test("Mail: to the buyer, Member WTB in the subject", () => {
  const plan = memberWtbInvoicePlan({ vatType: "Margin", buyerCountry: "Netherlands" });
  const mail = memberWtbInvoiceMail({ plan, buyerName: "KicksbyMattie B.V.", memberWtbId: "MWTB-000601", invoiceNumber: "KC202612-3744", to: "a@b.nl", pdfBase64: "x" });
  assert.equal(mail.personalizations[0].subject, "Your Margin Invoice For MWTB-000601");
  assert.deepEqual(mail.personalizations[0].to, [{ email: "a@b.nl" }]);
  assert.equal(mail.attachments[0].filename, "Invoice KC202612-3744 MWTB-000601.pdf");
});

test("Switch: off unless test or live", () => {
  assert.equal(memberWtbInvoicingMode(undefined), "off");
  assert.equal(memberWtbInvoicingMode("yes"), "off");
  assert.equal(memberWtbInvoicingMode("Test"), "test");
  assert.equal(memberWtbInvoicingMode(" live "), "live");
});

const fulfilled = {
  "Fulfillment Status": "Fulfilled",
  "Linked Inventory Unit": ["recUnit"],
  "Buyer Seller ID": ["recSeller"]
};

test("Skip: only a Fulfilled pair with unit and buyer, not yet invoiced", () => {
  assert.equal(memberWtbInvoiceSkipReason(fulfilled), null);
  assert.equal(memberWtbInvoiceSkipReason({ ...fulfilled, "Fulfillment Status": "Allocated" }), "not Fulfilled");
  assert.equal(memberWtbInvoiceSkipReason({ ...fulfilled, "Linked Inventory Unit": [] }), "no Linked Inventory Unit");
  assert.equal(memberWtbInvoiceSkipReason({ ...fulfilled, "Invoice Sent At": "2026-12-22T10:00:00Z" }), "already invoiced and mailed");
});

test("Skip: invoiced by hand (no journal of ours) and the Make era", () => {
  assert.match(memberWtbInvoiceSkipReason({ ...fulfilled, "Rompslomp Invoice ID": "1", "Rompslomp Invoice Number": "KC202612-3744" }), /by hand/);
  assert.match(memberWtbInvoiceSkipReason({ ...fulfilled, "Invoice Sent?": true }), /before the engine/);

  // A run of ours that stopped after the number goes on when retried.
  assert.equal(memberWtbInvoiceSkipReason({ ...fulfilled, "Rompslomp Invoice ID": "1", "Rompslomp Invoice Number": "KC1", "Invoice Error": "x" }), null);
  assert.equal(memberWtbInvoiceSkipReason({ ...fulfilled, "Rompslomp Invoice ID": "1", "Rompslomp Invoice Number": "KC1", "Retry Invoice": true }), null);
});
