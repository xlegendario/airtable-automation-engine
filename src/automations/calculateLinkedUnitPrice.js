import {
  getFirstValue,
  getSelectName,
  getNumber,
  getLinkedId,
  hasLinkedRecord,
} from "../lib/helpers.js";

const EPS = 0.01;

// What we keep at least on a pair we bought ourselves on StockX or GOAT: 10
// including VAT, so 8.26 net on a pair sold with VAT.
const OWN_PURCHASE_MIN_MARGIN = 10;
const OWN_PURCHASE_MIN_MARGIN_NET = 8.26;

/*
 * The price halfway between ours and the store's can leave less than that
 * while the store's maximum has room for it (ORD-038206: 7.02 kept, 13.75
 * under the maximum). It goes up to the minimum margin, never over the maximum.
 */
export function withMinimumMargin(candidate, { cost, maxPrice, vatType, boughtByUs }) {
  if (candidate == null || !boughtByUs) return candidate;

  return Math.max(candidate, Math.min(ownPurchaseFloor(cost, vatType), maxPrice));
}

function ownPurchaseFloor(cost, vatType) {
  const net = ["VAT0", "VAT21"].includes(normVatType(vatType));
  const unitCost = normVatType(vatType) === "VAT21" ? cost / 1.21 : cost;
  return unitCost + (net ? OWN_PURCHASE_MIN_MARGIN_NET : OWN_PURCHASE_MIN_MARGIN);
}

/*
 * The least a pair may be sold for. Offers on GOAT go up to 10 under the
 * store's maximum, while the unit's own minimum asks 10% plus 5. An accepted
 * offer then had no valid price and stayed on "GOAT Processing" (ORD-040074).
 * When the unit's minimum does not fit under the maximum, our minimum margin
 * is enough for a pair we bought ourselves. GOAT's exchange rate can leave a
 * few cents less: then it is sold at the maximum. A pair that cost more than
 * the maximum still stops here, for somebody to look at.
 */
export function lowestPrice(min, { cost, maxPrice, vatType, boughtByUs }) {
  if (!boughtByUs || min <= maxPrice) return min;

  const unitCost = normVatType(vatType) === "VAT21" ? cost / 1.21 : cost;
  if (unitCost >= maxPrice) return min;
  return Math.min(min, ownPurchaseFloor(cost, vatType), maxPrice);
}

/*
 * Part of the room up to the store's maximum goes to us, and more of it the
 * older the order is: a pair that could not be found for days will not turn
 * up elsewhere for less either. Set here, before the order is Allocated,
 * because the invoice follows right after and is not changed later.
 */
export function extraMarginShare(orderDate, now = Date.now()) {
  const placed = Date.parse(orderDate || "");
  if (!Number.isFinite(placed)) return 0.25;

  const days = (now - placed) / (24 * 60 * 60 * 1000);
  if (days < 1) return 0.25;
  if (days < 3) return 0.5;
  return 0.75;
}

export function withExtraMargin(candidate, { maxPrice, orderDate, boughtByUs, now }) {
  if (candidate == null || !boughtByUs || candidate >= maxPrice) return candidate;
  return candidate + (maxPrice - candidate) * extraMarginShare(orderDate, now);
}

// Bought on our main account for this order, and that pair is the one linked:
// after a cancelled purchase a consignor's pair can take its place.
function boughtOnMainAccount(order, unit) {
  const ours = getFirstValue(order["Lojiq StockX Margin?"]);
  return (
    (ours === true || String(ours) === "true" || String(ours) === "1") &&
    getSelectName(unit["Source"]) === "Outsourced" &&
    !!(order["StockX Order Number"] || order["GOAT Order Number"])
  );
}

export const calculateLinkedUnitPrice = {
  name: "calculateLinkedUnitPrice",
  tableName: "Unfulfilled Orders Log",
  eventTypes: ["changed"],
  watchFields: [
    "Linked Inventory Unit",
    "Fulfillment Status",
    "Offer Accepted?",
    "Offer To Store",
    "Custom Offer",
    "Offer VAT Type",
    "Client Country",
    "Lowest Offer",
    "Final Outsource Buying Price",
    "Final Outsource Buying Price (VAT 0%)",
    "Target Buying Price",
    "Maximum Buying Price",
  ],

  async shouldRun(record) {
    const f = record.fields;

    const linkedInventoryUnit = f["Linked Inventory Unit"];
    const fulfillmentStatus = getSelectName(f["Fulfillment Status"]);

    console.log("calculateLinkedUnitPrice debug", {
      recordId: record.id,
      linkedInventoryUnit,
      hasLinked: hasLinkedRecord(linkedInventoryUnit),
      fulfillmentStatus,
      calculatedAt: f["linked_unit_price_calculated_at"],
    });

    /*
      CHANGED - "Requested Label" was missing, and that was a race a seller
      could win.

      Confirm Deal or Process Deal sets the status, this automation is queued
      on that change, and the seller presses Request Label in Discord a second
      later. That moves the order to "Requested Label", which was not on this
      list, so the run bailed out and Final Buying Price was never written.
      Rompslomp then could not send an invoice, because there was no price on
      it. Seen on the Quick Deals and want-to-buy channels, where the seller
      is already sitting in the channel watching for the button.

      Adding it turns the change that used to kill this into the change that
      triggers it: "Fulfillment Status" is a watched field, so the move to
      "Requested Label" is itself an event, and this then runs on it.

      Nothing runs twice. linked_unit_price_calculated_at is written with the
      price and is checked right here.
    */
    /*
      CHANGED - the same race, one step further, on a marketplace order.

      Woovin, SneakerAsk and bol already have the label, so Request Label
      does not wait for a store: the label lands in seconds and the order is
      on "Ready to Ship" before this automation reads it. ORD-028347: Confirmed
      at 07:59:01, Ready to Ship at 07:59:17, no Final Buying Price and a unit
      without Selling Method, so none of its profit formulas computed.

      The later statuses only count while nothing is priced yet. An old order
      sitting there without the stamp may carry a price set by hand, and that
      one must not be overwritten. updateAllocated already leaves the status
      alone once it is past Allocated.
    */
    const pricedYet = !!f["linked_unit_price_calculated_at"];
    const lateStatus =
      ["Awaiting Label", "Ready to Ship"].includes(fulfillmentStatus) &&
      !(Number(f["Final Buying Price"]) > 0);

    /*
      Every marketplace parks a fresh sale on its own "<name> Processing"
      while the consignors are asked, and a pair we dropship has no consignor
      to wait for - so the deal is made right there, on that status.

      Claim Processing, StockX Processing and GOAT Processing were named here
      one at a time, and Woovin, bol, SneakerAsk, Hypeneedz, Nordic Sneakers,
      Shade Studios and OBLIO were never added. On those the unit was linked
      and this bailed out, so Final Buying Price stayed empty - no Rompslomp
      invoice and no profit on the unit, the same damage the two races above
      describe.

      Matched on the shape of the name rather than listed, because the list
      grows with every marketplace and was already four behind.
    */
    const beingSourced = /\sProcessing$/.test(fulfillmentStatus);

    return (
      hasLinkedRecord(linkedInventoryUnit) &&
      ([
        // Pending: an admin New Order made with its deal right away. The
        // unit is linked before the order ever reaches Outsource, and without
        // this it stayed on Pending for good (ORD-032839).
        "Pending",
        "Outsource",
        "Confirmed",
        "Requested Label",
      ].includes(fulfillmentStatus) || beingSourced || lateStatus) &&
      !pricedYet
    );
  },

  async run(order, ctx) {
    const f = order.fields;

    const unitId = getLinkedId(f["Linked Inventory Unit"]);

    if (!unitId) {
      console.log("❌ No linked Inventory Unit found.");
      return;
    }

    const unit = await ctx.airtable.getRecord("Inventory Units", unitId);

    if (!unit) {
      console.log("❌ Linked Inventory Unit could not be found.");
      return;
    }

    const offerAccepted = !!f["Offer Accepted?"];

    const storeName = getFirstValue(f["Store Name"]).toUpperCase();
    /*
     * Stores whose price is already settled before a consignor is asked.
     *
     * CHANGED - Woovin joins the list. A marketplace buyer has paid before
     * we go looking for the pair, so the price on the order is the price,
     * and deriving one from whichever consignor accepts would quote a
     * number we were never paid.
     *
     * Hypeneedz for the same reason: the order carries the purchase price
     * they pay us, set when the pair was listed.
     *
     * And bol, which was missing: a claimed bol deal fell through to the
     * Target/Max sum a marketplace order never has. ORD-027675 shipped and
     * was delivered with no Final Buying Price and a unit without a price.
     */
    const isForcedOfferToStoreStore =
      storeName === "SNEAKERASK" ||
      storeName === "WOOVIN" ||
      storeName === "HYPENEEDZ" ||
      storeName === "SHADE STUDIOS" ||
      storeName === "NORDIC SNEAKERS" ||
      storeName === "OBLIO SRLS" ||
      storeName === "SNEAKER LANE SL" ||
      storeName === "BOL" ||
      storeName === "APLUG.PL";

    const offerToStore = toNumber(f["Offer To Store"]);
    const customOffer = toNumber(f["Custom Offer"]);

    const offerVatTypeName = getSelectName(f["Offer VAT Type"]);
    const offerVatTypeNorm = normVatType(offerVatTypeName);

    const clientCountry = getFirstValue(f["Client Country"]);
    const clientCountryNorm = normCountry(clientCountry);

    const applyVatConversionIfNeeded = (price) => {
      let netPrice = price;

      if (
        clientCountryNorm.includes("netherland") &&
        offerVatTypeNorm === "VAT21"
      ) {
        netPrice = price / 1.21;
      }

      return round2(netPrice);
    };

    /*
     * A) A marketplace order carries its own price, accepted offer or not.
     *
     * CHANGED - this sat inside "Offer Accepted?" and so only ever ran for a
     * negotiated deal. A Claim Deal has no offer to accept: somebody takes
     * the payout as it stands, Confirm Deal makes the unit, and this dropped
     * through to the ordinary sum below - which needs Target and Maximum
     * Buying Price, and a marketplace order has neither, because nothing was
     * ever negotiated. Three attempts later it wrote "Missing Target/Max"
     * into Notes and stopped, leaving the order on "Claim Processing" with no
     * Final Buying Price and no invoice behind it. ORD-026465 (Woovin) sat
     * there until it was moved by hand.
     *
     * The price was on the order the whole time. Offer To Store first and
     * Custom Offer behind it, the order of preference this branch always had
     * for these stores.
     */
    if (isForcedOfferToStoreStore) {
      const settledPrice = offerToStore ?? customOffer;

      if (settledPrice != null) {
        /*
         * CHANGED - the VAT of the pair is read off the unit, not the order.
         *
         * "Offer VAT Type" is written when a seller offer is accepted, so a
         * claimed deal never has one: a consignment deal that flaked and was
         * claimed as a quick deal reached here with the field empty, the
         * price was not taken out of VAT, and the unit was sold at the price
         * the buyer paid including VAT. ORD-034481: €219 on the unit instead
         * of €180.99, and €26 profit instead of €10.
         *
         * The unit belongs to whoever actually supplies the pair, so its VAT
         * Type is right for a claim, a counter and an accepted offer alike.
         * VAT0 or VAT21 to a Dutch client is sold with VAT - the same rule
         * computeAndPushLowestOffer applies when it writes "Offer VAT Type".
         */
        const unitVatType = normVatType(getSelectName(unit.fields?.["VAT Type"]));
        const pairVatType =
          unitVatType === "VAT0" || unitVatType === "VAT21"
            ? clientCountryNorm.includes("netherland")
              ? "VAT21"
              : "VAT0"
            : unitVatType === "MARGIN"
              ? "MARGIN"
              : offerVatTypeNorm;

        const finalPrice =
          pairVatType === "VAT21" && clientCountryNorm.includes("netherland")
            ? round2(settledPrice / 1.21)
            : round2(settledPrice);

        await updateAllocated(order, unitId, finalPrice, ctx, {
          notes: `Forced: ${storeName} sets its own price → used ${
            offerToStore != null ? "Offer To Store" : "Custom Offer"
          }.`,
        });

        return;
      }
    }

    if (offerAccepted) {
      // B) Custom Offer wins
      // FIXED — this used to prefer offerToStore (the "Offer To Store"
      // FORMULA field, which rounds to the nearest €2.50) over the
      // literally-agreed customOffer whenever both existed. The
      // negotiation system only ever guarantees whole-euro prices, not
      // ones that land on a €2.50 grid, so a genuinely agreed price
      // like €384 could silently become €385 here — the actual money
      // moved didn't match what was negotiated. Now uses the literal
      // agreed price first; Offer To Store is still the fallback when
      // there's no Custom Offer at all (a still-fresh, never-
      // negotiated offer). Branch A (SneakerAsk/APLUG.PL forced
      // stores) and Branch C (Lowest Offer comparison) are deliberately
      // untouched — this only affects how an already-accepted,
      // negotiated deal's final price is chosen.
      if (customOffer != null) {
        const basePrice = customOffer;
        const finalPrice = applyVatConversionIfNeeded(basePrice);

        await updateAllocated(order, unitId, finalPrice, ctx, {
          notes:
            "Final price set from accepted Custom Offer (literal agreed price, not the rounded Offer To Store).",
        });

        return;
      }

      // C) Lowest Offer comparison
      const lowestOffer = toNumber(f["Lowest Offer"]);

      let comparisonPrice = null;

      if (offerVatTypeNorm === "VAT0") {
        comparisonPrice = toNumber(f["Final Outsource Buying Price (VAT 0%)"]);
      } else if (
        offerVatTypeNorm === "VAT21" ||
        offerVatTypeNorm === "MARGIN"
      ) {
        comparisonPrice = toNumber(f["Final Outsource Buying Price"]);
      }

      const shouldOverrideWithOffer =
        lowestOffer != null &&
        comparisonPrice != null &&
        lowestOffer > comparisonPrice + EPS;

      if (shouldOverrideWithOffer && offerToStore != null) {
        const finalPrice = applyVatConversionIfNeeded(offerToStore);

        await updateAllocated(order, unitId, finalPrice, ctx, {
          notes:
            "Final price set from accepted offer (Offer To Store) after Lowest Offer vs Outsource comparison.",
        });

        return;
      }
    }

    // Normal calculation with retry/refetch
    let success = false;
    
    for (let attempt = 1; attempt <= 3; attempt++) {
      console.log(`🔄 Pricing attempt ${attempt}`);
    
      const freshOrder = await ctx.airtable.getRecord(
        "Unfulfilled Orders Log",
        order.id
      );
    
      const freshFields = freshOrder.fields;
    
      const targetPrice = getNumber(freshFields["Target Buying Price"]);
      const maxPrice = getNumber(freshFields["Maximum Buying Price"]);
    
      const freshUnit = await ctx.airtable.getRecord(
        "Inventory Units",
        unitId
      );
    
      const uf = freshUnit.fields;
    
      const ideal = getNumber(uf["Ideal Selling Price"]);
      const unitMin = getNumber(uf["Minimum Selling Price"]);
      const cost = getNumber(uf["Purchase Price"]);
    
      if (
        ideal == null ||
        unitMin == null ||
        cost == null ||
        targetPrice == null ||
        maxPrice == null
      ) {
        if (attempt < 3) {
          console.log("⚠️ Missing price fields, retrying...");
          await new Promise((r) => setTimeout(r, 1000));
          continue;
        }
    
        /*
         * No stamp on a failure, so a later change gets another go.
         *
         * linked_unit_price_calculated_at is what keeps this from running
         * twice, and writing it here kept it from ever running again -
         * shouldRun demands the field be empty. An order that failed once was
         * frozen, even after somebody filled in the very price it said was
         * missing. Only a run that wrote a price is done.
         */
        await ctx.airtable.updateRecord("Unfulfilled Orders Log", order.id, {
          Notes:
            "❌ Could not calculate final price. Missing Target/Max/Ideal/Min/Purchase price.",
        });
    
        return;
      }
    
      const boughtByUs = boughtOnMainAccount(freshFields, uf);
      const min = lowestPrice(unitMin, {
        cost,
        maxPrice,
        vatType: getSelectName(uf["VAT Type"]),
        boughtByUs,
      });

      let candidate = null;
    
      if (targetPrice >= ideal) {
        candidate = Math.min(targetPrice, maxPrice);
      }
    
      if (candidate === null && targetPrice >= min) {
        let mid = (targetPrice + ideal) / 2;
    
        if (mid > maxPrice + EPS) {
          if (maxPrice >= ideal) {
            mid = (maxPrice + ideal) / 2;
          } else if (maxPrice >= min) {
            mid = (maxPrice + min) / 2;
          } else {
            mid = null;
          }
        }
    
        candidate = mid;
      }
    
      if (candidate === null) {
        if (maxPrice >= ideal) {
          candidate = (maxPrice + ideal) / 2;
        } else if (maxPrice >= min) {
          candidate = (maxPrice + min) / 2;
        }
      }
    
      candidate = withExtraMargin(candidate, {
        maxPrice,
        orderDate: freshFields["Order Date"] || freshOrder.createdTime,
        boughtByUs,
      });

      candidate = withMinimumMargin(candidate, {
        cost,
        maxPrice,
        vatType: getSelectName(uf["VAT Type"]),
        boughtByUs,
      });

      if (
        candidate != null &&
        candidate <= maxPrice + EPS &&
        candidate + EPS >= min
      ) {
        const finalPrice = round2(candidate);
    
        await updateAllocated(order, unitId, finalPrice, ctx, {
          notes: "Final price calculated from linked inventory unit",
        });
    
        console.log("✅ Records updated successfully.");
        success = true;
        break;
      }
    
      if (attempt < 3) {
        console.log("⚠️ Invalid candidate price, retrying...");
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    
    if (!success) {
      // Same reasoning as above: a price that does not add up today may add
      // up once somebody corrects it, and a stamp here would hide that.
      await ctx.airtable.updateRecord("Unfulfilled Orders Log", order.id, {
        Notes:
          "❌ Could not calculate a valid final price after 3 attempts. Check Target/Max vs Ideal/Min.",
      });
    
    console.log("❌ Failed after 3 attempts.");
    }
  },
};

/*
 * The price, and the status only if it has not already moved on.
 *
 * CHANGED - this always set "Allocated". Now that a late run is possible at
 * all (see shouldRun), writing that unconditionally would drag an order that
 * has already asked for a label back a step, and the label request would look
 * like it never happened.
 *
 * So the status is only advanced from the ones that come before it. The price
 * is written either way, because that is the whole reason for running.
 */
/*
  Every "<marketplace> Processing" belongs here as well, for the same reason
  shouldRun had to learn them: a sale parks there while the consignors are
  asked, and a dropshipped pair is dealt right on that status.

  ORD-034109 showed what the omission costs. The price was written, the
  status stayed on "Woovin Processing", and an order that never reaches
  Allocated never reaches Fulfilled either - so it never turns up in
  Earnings.

  Matched on the shape of the name, like the list in shouldRun. Nothing
  after Allocated can match it, so the protection above still holds: an
  order that has asked for a label is never dragged back a step.
*/
const STATUSES_BEFORE_ALLOCATED = [
  "Pending",
  "Outsource",
  "Confirmed",
];

const beforeAllocated = (status) =>
  STATUSES_BEFORE_ALLOCATED.includes(status) || /\sProcessing$/.test(status);

async function updateAllocated(order, unitId, finalPrice, ctx, { notes }) {
  const currentStatus = getSelectName(order.fields["Fulfillment Status"]);
  const mayAdvance = beforeAllocated(currentStatus);

  if (!mayAdvance) {
    console.log(
      `Order ${order.id} is already at "${currentStatus}", so only the price is written.`
    );
  }

  await ctx.airtable.updateRecord("Unfulfilled Orders Log", order.id, {
    ...(mayAdvance ? { "Fulfillment Status": "Allocated" } : {}),
    "Final Buying Price": finalPrice,
    Notes: notes,
    linked_unit_price_calculated_at: new Date().toISOString(),
  });

  await ctx.airtable.updateRecord("Inventory Units", unitId, {
    "Selling Price": finalPrice,
    "Selling Method": "Plug & Play",
  });
}

function toNumber(v) {
  if (typeof v === "number") return v;

  if (Array.isArray(v) && v.length) {
    return toNumber(v[0]);
  }

  if (typeof v === "string") {
    const n = Number(v.replace(/[^\d.,-]/g, "").replace(",", "."));
    return Number.isFinite(n) ? n : null;
  }

  return null;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function normCountry(v) {
  return String(v || "").trim().toLowerCase();
}

function normVatType(v) {
  return String(v || "")
    .trim()
    .replace(/\s+/g, "")
    .replace("%", "")
    .toUpperCase();
}
