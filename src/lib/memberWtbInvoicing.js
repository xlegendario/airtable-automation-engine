/*
 * Invoicing a Member WTB, the parts that are decisions.
 *
 * A Member WTB is a sale to another trader, so it gets the same invoice as a
 * store order (storeInvoicing.js): the same Rompslomp ids, the same journal
 * entry, the same three VAT outcomes. What differs is who the buyer is and how
 * we know whether he pays Dutch VAT.
 *
 * A store is invoiced on its own country. A member is invoiced on what he was
 * asked to pay: Member WTBs."Invoice Price" adds 21% to a VAT0/VAT21 pair
 * unless the buyer has a VAT ID and is outside the Netherlands. The invoice
 * must say the same, so the route is taken from those two fields - with one
 * thing more: reverse charge only for a VAT number that looks like an EU one
 * and is not Dutch. Whatever the route, the total is checked against Invoice
 * Price before anything is made, so a member is never invoiced another amount
 * than the one he paid or was asked to pay.
 *
 * Kept free of any API call so every rule can be tested on its own.
 */
import { invoicePlan, invoiceRecipients } from "./storeInvoicing.js";

// EU member states as Rompslomp/VIES write them (Greece is EL), NL left out:
// a Dutch VAT number never makes an invoice reverse charge.
const EU_VAT_PREFIXES = [
  "AT", "BE", "BG", "CY", "CZ", "DE", "DK", "EE", "EL", "ES", "FI", "FR", "HR", "HU",
  "IE", "IT", "LT", "LU", "LV", "MT", "PL", "PT", "RO", "SE", "SI", "SK"
];

// The Sellers Database countries in the EU, the Netherlands included.
const EU_COUNTRIES = [
  "Netherlands", "Nederland", "Poland", "France", "Germany", "Spain", "Belgium", "Portugal", "Italy",
  "Slovenia", "Hungary", "Greece", "Czech Republic", "Austria", "Slovakia", "Bulgaria", "Romania",
  "Sweden", "Denmark", "Luxembourg", "Latvia", "Croatia", "Cyprus", "Estonia", "Finland",
  "Ireland", "Lithuania", "Malta"
];

const isDutch = (country) => ["Netherlands", "Nederland"].includes(String(country || "").trim());

export const normalizeVatId = (value) => String(value || "").toUpperCase().replace(/[\s.\-]/g, "");

/*
 * A VAT number that can carry a reverse-charge invoice: an EU prefix other
 * than NL and 2-12 letters or digits after it. A format check, not proof the
 * number is registered - VIES says that (invoiceServices.viesCheck).
 */
export function euVatIdOutsideNl(value) {
  const id = normalizeVatId(value);
  const m = id.match(/^([A-Z]{2})([0-9A-Z]{2,12})$/);
  if (!m || !EU_VAT_PREFIXES.includes(m[1])) return null;
  return { id, countryCode: m[1], number: m[2] };
}

/*
 * Which invoice a Member WTB gets.
 *
 *   Margin pair                             margin invoice
 *   VAT0/VAT21 pair, buyer reverse charge   VAT0 (verlegd), his VAT number on it
 *   VAT0/VAT21 pair, anyone else            VAT21
 *
 * "Reverse charge" is a buyer in an EU country other than the Netherlands with
 * an EU VAT number other than a Dutch one. A buyer outside the EU is not
 * invoiced at all here: that is an export, which no route of ours covers yet.
 *
 * invoicePlan() is reused with the buyer's country in both places, so the
 * Rompslomp ids, the template and the journal entry are those of a store order.
 */
export function memberWtbInvoicePlan({ vatType, buyerCountry, buyerVatId }) {
  const vat = String(vatType || "").trim();
  const country = String(buyerCountry || "").trim();

  if (vat !== "Margin" && country && !EU_COUNTRIES.includes(country)) {
    return { error: `the buyer is in ${country}, outside the EU - an export invoice, make it by hand` };
  }

  const reverseVat = !isDutch(country) && country ? euVatIdOutsideNl(buyerVatId) : null;

  // invoicePlan() picks reverse charge for VAT0 on the store's country and
  // for VAT21 on the client's; both are the buyer here, NL when he pays VAT.
  const asCountry = reverseVat ? country : "Netherlands";
  const plan = invoicePlan({ vatType: vat, storeCountry: asCountry, clientCountry: asCountry });

  if (!plan) return { error: `no invoice route for VAT Type "${vat}"` };

  return { ...plan, vatNumber: plan.withVatNumber ? reverseVat.id : null };
}

// What Rompslomp will put at the bottom of the invoice for one pair.
export function memberWtbInvoiceTotal(plan, price) {
  const net = Number(price);
  return plan.label === "VAT21" ? Math.round(net * 121) / 100 : Math.round(net * 100) / 100;
}

/*
 * The buyer's contact in Rompslomp, from a search on his name.
 *
 * Only an exact name, and only one: a store's search took the first result,
 * but a member's name is a person's or a small company's, and two traders with
 * one name is not rare (SamSupplyWest has two contacts, with different VAT
 * numbers). When the seller has a VAT ID, a contact with another VAT number is
 * not his. Anything unclear returns null and the invoice waits for Dario to
 * put the right id on the seller.
 */
export function pickMemberContact(contacts, { names, vatId }) {
  const wanted = (names || []).map((n) => String(n || "").trim().toLowerCase()).filter(Boolean);
  const vat = normalizeVatId(vatId);
  const name = (c) => [c?.company_name, c?.name].map((n) => String(n || "").trim().toLowerCase());

  const matches = (Array.isArray(contacts) ? contacts : []).filter((c) => {
    if (!name(c).some((n) => wanted.includes(n))) return false;
    const theirs = normalizeVatId(c?.vat_number);
    return !vat || !theirs || theirs === vat;
  });

  return matches.length === 1 ? matches[0] : null;
}

export function memberWtbInvoiceMail({ plan, buyerName, memberWtbId, invoiceNumber, to, pdfBase64 }) {
  return {
    personalizations: [{ to: invoiceRecipients(to), subject: `Your ${plan.label} Invoice For ${memberWtbId}` }],
    from: { email: "info@kickzcaviar.nl", name: "Kickz Caviar" },
    content: [
      {
        type: "text/plain",
        value:
          `Dear ${buyerName},\n\nPlease find attached the invoice for your Member WTB ${memberWtbId}.\n` +
          "If you have any questions, feel free to contact us.\n\nThank you for your business.\n\nKind regards,\nKickz Caviar"
      }
    ],
    attachments: [
      {
        content: pdfBase64,
        type: "application/pdf",
        filename: `Invoice ${invoiceNumber || memberWtbId} ${memberWtbId}.pdf`,
        disposition: "attachment"
      }
    ]
  };
}

/*
 * Off unless Dario turns it on: MEMBER_WTB_INVOICING on Render.
 *   off (or unset)  nothing happens
 *   test            every lookup is done and what would happen is logged
 *   live            invoices are made, booked and mailed
 */
export function memberWtbInvoicingMode(value = process.env.MEMBER_WTB_INVOICING) {
  const mode = String(value || "").trim().toLowerCase();
  return ["test", "live"].includes(mode) ? mode : "off";
}
