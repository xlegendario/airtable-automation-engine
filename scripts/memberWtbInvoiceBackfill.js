/*
 * Invoices for Member WTBs that were delivered before memberWtbInvoice ran.
 *
 *   node scripts/memberWtbInvoiceBackfill.js
 *       Dry run (the default): every Fulfilled Member WTB, what would happen
 *       to it and why, checked against Rompslomp. Writes nothing, mails
 *       nothing. Also writes member-wtb-invoice-backfill.json.
 *
 *   node scripts/memberWtbInvoiceBackfill.js --live --ids recA,recB
 *       Invoices, books and mails exactly those records, nothing else - and
 *       only those the dry run would invoice. Only with Dario's go.
 *
 * Needs AIRTABLE_TOKEN, AIRTABLE_BASE_ID and ROMPSLOMP_API_TOKEN (and
 * SENDGRID_API_KEY for --live) in the environment or .env.
 *
 * No payment is ever booked and no invoice is set to paid: Dario books the
 * money when it comes in.
 */
import "dotenv/config";
import fs from "node:fs";
import * as airtable from "../src/lib/airtable.js";
import { rompslompApi } from "../src/lib/invoiceServices.js";
import { memberWtbInvoiceSkipReason, prepareMemberWtbInvoice, invoiceMemberWtb } from "../src/automations/memberWtbInvoice.js";

// Dario's own test deals (MWTB-000402, 404, 414): never invoiced, on purpose.
const TEST_RECORDS = new Set(["recFi4950UDThqIib", "recQMw0t4ux5m6j2g", "recT5yYXf6Ubwtk6D"]);

const args = process.argv.slice(2);
const live = args.includes("--live");
const idsArg = args[args.indexOf("--ids") + 1];
const ids = args.includes("--ids") && idsArg ? new Set(idsArg.split(",").map((s) => s.trim()).filter(Boolean)) : null;

if (live && !ids?.size) {
  console.error("--live needs --ids recA,recB: the backfill never invoices everything at once.");
  process.exit(1);
}

const records = await airtable.listRecords("Member WTBs", { filterByFormula: "{Fulfillment Status} = 'Fulfilled'" });
const rows = [];

for (const record of records.sort((a, b) => String(a.fields["Member WTB ID"]).localeCompare(String(b.fields["Member WTB ID"])))) {
  if (ids && !ids.has(record.id)) continue;

  const f = record.fields;
  const row = {
    record: record.id,
    memberWtb: f["Member WTB ID"],
    buyer: [].concat(f["Buyer Name"] || [])[0] || "",
    product: `${f["Product Name"] || ""} ${f["Size"] || ""}`.trim(),
    vatType: [].concat(f["VAT Type"] || [])[0] || "",
    invoicePrice: f["Invoice Price"] ?? null,
    payment: f["Payment Status"] || "",
    action: "",
    detail: ""
  };

  const skip = TEST_RECORDS.has(record.id) ? "Dario's test deal" : memberWtbInvoiceSkipReason(f);

  if (skip) {
    row.action = "skip";
    row.detail = skip;
  } else {
    // In Rompslomp already under this record id: made by hand, not again.
    const existing = await rompslompApi.findInvoiceByReference(record.id);

    if (existing?.invoice_number) {
      row.action = "skip";
      row.detail = `already in Rompslomp as ${existing.invoice_number} (ids not on the record)`;
    } else {
      try {
        const p = await prepareMemberWtbInvoice(record, { airtable });
        row.action = "invoice";
        row.detail =
          `${p.plan.route}, total € ${p.total.toFixed(2)}, Voorraadcorrectie € ${p.cost.toFixed(2)}, ` +
          `contact ${p.contact.id} (${p.contact.company_name || p.contact.name})${p.contactFound ? " found by name" : ""}, mail to ${p.buyer.email}`;
      } catch (err) {
        row.action = "blocked";
        row.detail = err.message;
      }
    }
  }

  rows.push(row);

  if (live && row.action === "invoice") {
    await invoiceMemberWtb(record, { airtable, live: true, log: (m) => console.log(`🧾 ${row.memberWtb}: ${m}`) });
  }
}

for (const r of rows) {
  console.log([r.memberWtb, r.action.padEnd(7), r.buyer, r.vatType, r.invoicePrice, r.detail].join(" | "));
}

const count = (a) => rows.filter((r) => r.action === a).length;
console.log(`\n${rows.length} Fulfilled Member WTBs: ${count("invoice")} to invoice, ${count("blocked")} blocked, ${count("skip")} skipped.${live ? "" : " Dry run - nothing written."}`);

if (!live) fs.writeFileSync("member-wtb-invoice-backfill.json", JSON.stringify(rows, null, 2));
