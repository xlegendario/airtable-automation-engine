/*
 * The invoice for a delivered Member WTB: what storeOrderFulfillmentInvoice
 * does for a store order, without the Shopify part.
 *
 * Until 22-12-2026 no Member WTB was ever invoiced; that day they were caught
 * up by hand (KC202612-3740..3745 and 3749..3761), each with the Member WTB's
 * record id as api_reference. This takes over from there.
 *
 * When: the Member WTB is Fulfilled (shipped or delivered) and has its unit.
 * Paid or not does not matter - a trader like KicksbyMattie pays against the
 * invoice, not before it.
 *
 * Each step is written back as soon as it is done (Rompslomp Invoice ID,
 * Rompslomp Invoice Number, Rompslomp Journal Entry ID, Invoice Sent At) and a
 * step already on the record is skipped. A failure stops the steps after it
 * and is written to Invoice Error; tick Retry Invoice to go on from there.
 *
 * Two kinds of record are left alone, because their invoice was not ours:
 *   - Invoice Sent? ticked without a Rompslomp Invoice ID: the Make era
 *     (Genky, February-April 2026).
 *   - an invoice number without a journal entry and without an error of ours:
 *     the ones made by hand on 22-12-2026, whose Voorraadcorrectie was booked
 *     by hand too. Booking it again would take the pair off stock twice.
 *
 * Switched by MEMBER_WTB_INVOICING on this service: off (default), test (all
 * lookups, logs what it would do, writes nothing) or live.
 */
import { getFirstValue, getLinkedId, getNumber, getSelectName } from "../lib/helpers.js";
import { salesInvoiceBody, journalEntryBody } from "../lib/storeInvoicing.js";
import {
  memberWtbInvoicePlan,
  memberWtbInvoiceTotal,
  memberWtbInvoiceMail,
  memberWtbInvoicingMode,
  pickMemberContact,
  euVatIdOutsideNl
} from "../lib/memberWtbInvoicing.js";
import { rompslompApi, sendMail, viesCheck } from "../lib/invoiceServices.js";

const TABLE_NAME = "Member WTBs";
const SELLERS = "Sellers Database";

export function memberWtbInvoiceSkipReason(f) {
  if (getSelectName(f["Fulfillment Status"]) !== "Fulfilled") return "not Fulfilled";
  if (!getLinkedId(f["Linked Inventory Unit"])) return "no Linked Inventory Unit";
  if (!getLinkedId(f["Buyer Seller ID"])) return "no Buyer Seller ID";
  if (f["Invoice Sent At"]) return "already invoiced and mailed";

  const ours = f["Invoice Error"] || f["Retry Invoice"];

  if (f["Invoice Sent?"] && !f["Rompslomp Invoice ID"] && !ours) return "invoiced before the engine (Invoice Sent? ticked)";
  if (f["Rompslomp Invoice Number"] && !f["Rompslomp Journal Entry ID"] && !ours) return `invoiced by hand (${f["Rompslomp Invoice Number"]})`;

  return null;
}

/*
 * Everything the invoice needs, read and checked; nothing written. The
 * backfill's dry run calls this on its own, the automation before it acts.
 */
export async function prepareMemberWtbInvoice(record, { airtable, checkVies = true }) {
  const f = record.fields;
  const vatType = getFirstValue(f["VAT Type"]);
  const buyerCountry = getFirstValue(f["Buyer Country"]);
  const buyerVatId = getFirstValue(f["Buyer VAT ID"]);

  const plan = memberWtbInvoicePlan({ vatType, buyerCountry, buyerVatId });
  if (plan.error) throw new Error(plan.error);

  // The VAT number on a reverse-charge invoice has to be a registered one.
  if (plan.vatNumber && checkVies) {
    const parts = euVatIdOutsideNl(plan.vatNumber);
    if (!(await viesCheck(parts.countryCode, parts.number))) {
      throw new Error(`VIES does not know ${plan.vatNumber}: not reverse charge - fix the buyer's VAT ID or invoice by hand`);
    }
  }

  const price = getNumber(f["Final Buying Price"]);
  if (!(price > 0)) throw new Error("no Final Buying Price");

  // What the buyer was asked to pay. A different total means our route and
  // the Airtable formula disagree on VAT, and that is for Dario to settle.
  const total = memberWtbInvoiceTotal(plan, price);
  const invoicePrice = getNumber(f["Invoice Price"]);
  if (!(invoicePrice > 0)) throw new Error("no Invoice Price");
  if (Math.abs(total - invoicePrice) > 0.01) {
    throw new Error(`invoice total € ${total.toFixed(2)} (${plan.label}) is not the Invoice Price € ${invoicePrice.toFixed(2)} - check VAT Type, Buyer Country and Buyer VAT ID`);
  }

  const unit = await airtable.getRecord("Inventory Units", getLinkedId(f["Linked Inventory Unit"]));
  const rawCost = getNumber(unit.fields?.[plan.costAmountField]);
  if (!Number.isFinite(rawCost) || rawCost <= 0) throw new Error(`the unit has no ${plan.costAmountField}`);
  const cost = Math.round(rawCost * 100) / 100;

  const sellerId = getLinkedId(f["Buyer Seller ID"]);
  const s = (await airtable.getRecord(SELLERS, sellerId)).fields || {};
  const buyer = {
    id: sellerId,
    sellerId: String(s["Seller ID"] || "").trim(),
    name: String(s["Company Name"] || "").trim() || String(s["Full Name"] || "").trim(),
    names: [s["Company Name"], s["Full Name"]],
    vatId: String(s["VAT ID"] || "").trim(),
    email: String(s["Email"] || "").trim(),
    contactId: String(s["Rompslomp Contact ID"] || "").trim()
  };

  if (!buyer.email) throw new Error(`${buyer.sellerId || sellerId} has no Email in the Sellers Database`);

  let contact = buyer.contactId ? await rompslompApi.getContact(buyer.contactId) : null;
  let contactFound = false;

  if (!contact) {
    const results = [];
    for (const name of new Set(buyer.names.map((n) => String(n || "").trim()).filter(Boolean))) {
      results.push(...(await rompslompApi.searchCustomers(name)));
    }
    const unique = [...new Map(results.map((c) => [String(c.id), c])).values()];
    contact = pickMemberContact(unique, { names: buyer.names, vatId: buyer.vatId });

    if (!contact) {
      throw new Error(
        `no single Rompslomp contact named "${buyer.name}"${buyer.vatId ? ` with VAT ${buyer.vatId}` : ""} - ` +
        `create or pick one and put its id in Rompslomp Contact ID of ${buyer.sellerId || sellerId}`
      );
    }
    contactFound = true;
  }

  return { plan, price, total, cost, buyer, contact, contactFound };
}

export async function invoiceMemberWtb(record, { airtable, live, log }) {
  const f = record.fields;
  const memberWtbId = f["Member WTB ID"] || record.id;

  const save = async (fields) => {
    if (!live) return;
    await airtable.updateRecord(TABLE_NAME, record.id, fields);
    Object.assign(f, fields);
  };

  try {
    const { plan, price, total, cost, buyer, contact, contactFound } = await prepareMemberWtbInvoice(record, { airtable });

    if (contactFound) {
      log(`Rompslomp: contact ${contact.id} (${contact.company_name || contact.name})`);
      if (live) await airtable.updateRecord(SELLERS, buyer.id, { "Rompslomp Contact ID": String(contact.id) });
    }

    log(`Invoice: ${plan.route}, € ${price} (total € ${total}), cost € ${cost} on ${plan.costAccountId}, to ${buyer.email}`);
    if (!live) return;

    let invoiceId = f["Rompslomp Invoice ID"];

    if (!invoiceId) {
      // Made on an earlier attempt, or by hand, under the same record id.
      const existing = await rompslompApi.findInvoiceByReference(record.id);

      /*
        Published, and not by a run of ours that failed: one made by hand
        whose ids never reached the record. Its ids are written on, and from
        then on the record reads as "invoiced by hand" - its stock correction
        is booked by whoever made it, not twice by this. A run of ours that
        stopped between creating and saving the id left a draft (no number).
      */
      if (existing?.invoice_number && !f["Invoice Error"] && !f["Retry Invoice"]) {
        await save({ "Rompslomp Invoice ID": String(existing.id), "Rompslomp Invoice Number": String(existing.invoice_number) });
        log(`Invoice: ${existing.invoice_number} already in Rompslomp (made by hand) - ids written, nothing booked or mailed`);
        return;
      }

      const body = salesInvoiceBody({
        plan,
        contact,
        apiReference: record.id,
        order: { orderId: memberWtbId, productName: f["Product Name"], size: f["Size"], finalBuyingPrice: price }
      });
      // The buyer's own, checked VAT number - not whatever is on the contact.
      body.sales_invoice.vat_number = plan.vatNumber;

      const created = existing || (await rompslompApi.createInvoice(body));
      invoiceId = String(created.id);
      await save({
        "Rompslomp Invoice ID": invoiceId,
        ...(existing?.invoice_number ? { "Rompslomp Invoice Number": String(existing.invoice_number) } : {})
      });
    }

    let invoice = null;

    if (!f["Rompslomp Invoice Number"]) {
      invoice = await rompslompApi.publishInvoice(invoiceId);
      await save({ "Rompslomp Invoice Number": String(invoice.invoice_number) });
    }

    if (!f["Rompslomp Journal Entry ID"]) {
      invoice = invoice || (await rompslompApi.getInvoice(invoiceId));
      const entry = await rompslompApi.createJournalEntry(journalEntryBody({ plan, invoice, amount: cost }));
      await save({ "Rompslomp Journal Entry ID": String(entry.id) });
    }

    if (!f["Invoice Sent At"]) {
      const pdf = await rompslompApi.invoicePdfBase64(invoiceId);
      await sendMail(memberWtbInvoiceMail({
        plan,
        buyerName: buyer.name,
        memberWtbId,
        invoiceNumber: f["Rompslomp Invoice Number"],
        to: buyer.email,
        pdfBase64: pdf
      }));
      await save({ "Invoice Sent At": new Date().toISOString(), "Invoice Sent?": true });
    }

    if (f["Invoice Error"] || f["Retry Invoice"]) {
      await save({ "Invoice Error": "", ...(f["Retry Invoice"] ? { "Retry Invoice": false } : {}) });
    }

    log(`Invoice: ${f["Rompslomp Invoice Number"]} made, booked and mailed`);
  } catch (err) {
    console.error(`❌ ${memberWtbId}${live ? "" : " [test]"}: ${err.message}`);
    // Retry Invoice is only unticked when it was ticked: writing it is a
    // change the engine watches, and would run this again straight away.
    await save({
      "Invoice Error": `${new Date().toISOString().slice(0, 16)} ${err.message}`,
      ...(f["Retry Invoice"] ? { "Retry Invoice": false } : {})
    });
  }
}

export const memberWtbInvoice = {
  name: "memberWtbInvoice",
  tableName: TABLE_NAME,
  eventTypes: ["created", "changed"],
  watchFields: ["Fulfillment Status", "Linked Inventory Unit", "Retry Invoice"],

  async shouldRun(record) {
    if (memberWtbInvoicingMode() === "off") return false;
    return !memberWtbInvoiceSkipReason(record.fields);
  },

  async run(record, ctx) {
    const mode = memberWtbInvoicingMode();
    if (mode === "off") return;

    const live = mode === "live";
    const label = record.fields["Member WTB ID"] || record.id;
    const log = (message) => console.log(`🧾 ${label}${live ? "" : " [test]"}: ${message}`);

    await invoiceMemberWtb(record, { airtable: ctx.airtable, live, log });
  }
};
