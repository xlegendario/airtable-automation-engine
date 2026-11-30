import {
  getFirstValue,
  getSelectName,
  getNumber,
  getLinkedId,
  hasLinkedRecord,
  parseVatFraction,
} from "../lib/helpers.js";
import { isMarketplaceConsignment } from "../lib/storeInvoicing.js";

const RETURN_SERVICE_WEBHOOK_URL = "https://hook.eu2.make.com/nnrdb2gn605shmf7yvc56sl0wnr1np2d";
const CONSIGNMENT_WEBHOOK_URL = "https://hook.eu2.make.com/3eu7vi2nfgngstc98sclpul3r1gskiyy";
const PARTNER_STOCK_WEBHOOK_URL = "https://kickzcaviar.com/api/consignment/offers/create";
const KICKZ_CAVIAR_PORTAL_BASE_URL =
  process.env.KICKZ_CAVIAR_PORTAL_BASE_URL || "https://kickzcaviar.com";

export const autoAllocateBestUnit = {
  name: "autoAllocateBestUnit",
  tableName: "Unfulfilled Orders Log",
  eventTypes: ["created", "changed"],
  watchFields: [
    "Fulfillment Status",
    "Match Risk Level",
    "Linked Inventory Unit",
    "SKU",
    "SKU (Soft)",
    "Size",
    "Client",
    "Target Buying Price",
    "Maximum Buying Price",
  ],

  async shouldRun(record) {
    const f = record.fields;

    // Some stores hold no stock of their own and want time to check an
    // order against their shelves before we act on it. Until that window
    // has passed this automation does nothing at all: it does not allocate
    // in-house stock, and it does not move the order to Outsource - the
    // one status that puts it in front of sellers, in both card lists and
    // in the Make embeds.
    //
    // Nothing is stamped either. auto_allocate_attempted_at is what stops
    // this from running twice, so writing it here would mean the order is
    // never picked up again.
    //
    // WHAT WAKES IT UP AGAIN, and why that lives somewhere else:
    //
    // This engine has no clock. It only ever reacts to what Airtable pushes
    // to /webhook, so an order that is waiting has nothing to wait FOR. The
    // clock is a cron job in the other repo -
    // lojiq-automation-engine/src/jobs/releaseHeldOrders.js - which already
    // had a scheduler, a health endpoint and a shadow mode. Building a
    // second one here would have meant maintaining that twice.
    //
    // It does one thing: set Fulfillment Status to "Outsource" once the
    // window is over. That write goes through the API, Airtable sends a
    // change event for it like any other, and because "Fulfillment Status"
    // is in watchFields above the order lands right back here - by then
    // past its window, so it runs for real.
    //
    // So the two are not wired together. They meet in Airtable, the same
    // way everything else in this engine does.
    const holdHours = getNumber(f["Client Order Hold Hours"]);
    const createdAt = Date.parse(f["Created Time"]);

    if (
      holdHours > 0 &&
      Number.isFinite(createdAt) &&
      Date.now() < createdAt + holdHours * 60 * 60 * 1000
    ) {
      console.log("autoAllocateBestUnit held", {
        recordId: record.id,
        holdHours,
        releasesAt: new Date(createdAt + holdHours * 60 * 60 * 1000).toISOString(),
      });

      return false;
    }

    const linkedInventoryUnit = f["Linked Inventory Unit"];
    const fulfillmentStatus = getSelectName(f["Fulfillment Status"]);
    const riskLevel = getSelectName(f["Match Risk Level"]);

    console.log("autoAllocateBestUnit debug", {
      recordId: record.id,
      fulfillmentStatus,
      linkedInventoryUnit,
      hasLinked: hasLinkedRecord(linkedInventoryUnit),
      riskLevel,
      attempted: f["auto_allocate_attempted_at"],
    });

    return (
      !hasLinkedRecord(linkedInventoryUnit) &&
      ["Pending", "Outsource"].includes(fulfillmentStatus) &&
      riskLevel === "Low" &&
      !f["auto_allocate_attempted_at"]
    );
  },

  async run(order, ctx) {
    const orderRecordId = getRecordId(order);
  
    if (!orderRecordId) {
      throw new Error("Invalid order id");
    }
  
    const f = order.fields;

    const orderSKU = getFirstValue(f["SKU"]).toUpperCase();
    const orderSoftSKU = getFirstValue(f["SKU (Soft)"]).toUpperCase();
    const orderSize = getFirstValue(f["Size"]);

    const targetPrice = getNumber(f["Target Buying Price"]);
    const maxPrice = getNumber(f["Maximum Buying Price"]);

    const clientRef = f["Client"];
    const clientId = getLinkedId(clientRef);

    const storeName = getFirstValue(f["Store Name"]);
    const autoOfferAccept = getFirstValue(f["Auto Offer Accept?"]);
    const isAutoOfferAccept = autoOfferAccept === "Yes";

    /*
     * Who may simply be handed one of our pairs.
     *
     * A store on Auto Offer Accept takes the best price without being
     * asked, and a marketplace order ("... Consignment") came in from a
     * listing of that very stock. Every other store decides for itself
     * which offer it takes: allocating our pair there put it on Allocated
     * at a price the store never saw or agreed to. SOSU KICKS and
     * Mentastore got nine Miharas that way in November 2026 that they did
     * not want from us, and the pairs sat Reserved instead of being sold.
     *
     * Such a store gets an offer instead. Our own pairs are listed as
     * SE-00001 own_stock rows in consignment_inventory, so the fallback
     * below finds them like any consignor's stock and makes a Seller Offer
     * the store can take or leave; taking it links the existing unit.
     */
    const mayAllocateDirectly =
      isAutoOfferAccept || isMarketplaceConsignment(getSelectName(f["Order Source"]));

    const clientVatRateFraction = parseVatFraction(getFirstValue(f["Client VAT Rate"]));
    const clientVatRatePercent =
      clientVatRateFraction == null ? null : clientVatRateFraction * 100;

    const clientCountry = getFirstValue(f["Client Country"]);
    const clientSellerId = getFirstValue(f["Client Seller ID"]);
    const orderIdField = getFirstValue(f["Order ID"]);
    
    if ((!orderSKU && !orderSoftSKU) || !orderSize || !clientId) {
      console.log("⚠️ Auto allocate skipped: missing data", {
        recordId: order.id,
        orderSKU,
        orderSoftSKU,
        orderSize,
        clientId,
      });
    
      return;
    }

    const inventoryFormula = buildInventoryMatchFormula(
      orderSKU,
      orderSoftSKU,
      orderSize
    );
    
    console.log("Inventory match formula", inventoryFormula);
    
    const foundUnits = await ctx.airtable.listRecords("Inventory Units", {
      filterByFormula: inventoryFormula,
    });

    // "Available" is a field anyone can set by hand. A pair still linked to
    // an order that is not over yet is promised there, whatever it says:
    // CS-008188 went back to Available while it sat on ORD-032872 and was
    // handed out three more times (November 2026).
    const matchingUnits = foundUnits.filter((unit) => {
      const busy = openOrdersOf(unit);
      if (busy.length) {
        console.log(
          `⚠️ ${getFirstValue(unit.fields["Item ID"]) || getRecordId(unit)} says Available but is still on ` +
            `${busy.join(", ")}; skipped.`
        );
      }
      return !busy.length;
    });

    const returnServiceMatches = matchingUnits.filter(
      (unit) => getSelectName(unit.fields["Type"]) === "Return Service"
    );

    const sameSellerReturnMatch = returnServiceMatches.find((unit) => {
      const unitSellerId = getFirstValue(unit.fields["Seller ID"]);
      return clientSellerId && unitSellerId && clientSellerId === unitSellerId;
    });

    if (sameSellerReturnMatch) {
      const purchasePrice = getNumber(sameSellerReturnMatch.fields["Purchase Price"]);
      const vatType = getSelectName(sameSellerReturnMatch.fields["VAT Type"]);
      const offer = calcReturnServiceOffer(purchasePrice, vatType, maxPrice);

      const sameSellerReturnMatchId = getRecordId(sameSellerReturnMatch);
      
      if (!sameSellerReturnMatchId) {
        throw new Error("Invalid sameSellerReturnMatch id");
      }
      
      await ctx.airtable.updateRecord(this.tableName, orderRecordId, {
        "Linked Inventory Unit": [sameSellerReturnMatchId],
        "Fulfillment Status": "Allocated",
        "Final Buying Price": offer,
        Notes: "Allocated directly to matching Return Service seller item",
        auto_allocate_attempted_at: new Date().toISOString(),
      });

      await ctx.airtable.updateRecord("Inventory Units", sameSellerReturnMatchId, {
        "Availability Status": "Reserved",
        "Selling Price": offer,
        "Selling Method": "Plug & Play",
      });
      
      await requestLabelForAutoAllocatedInventory(orderRecordId);
      
      return;
    }

    // Not allowed to hand this store a pair: nothing is picked, and the
    // fallback offers our stock the way it offers anyone's.
    const standardMatchingUnits = mayAllocateDirectly
      ? matchingUnits.filter((unit) => getSelectName(unit.fields["Type"]) !== "Return Service")
      : [];

    if (!mayAllocateDirectly && matchingUnits.length) {
      console.log(
        `ℹ️ ${orderIdField || orderRecordId}: ${storeName || "this store"} is not on Auto Offer Accept, ` +
          `so ${matchingUnits.length} matching unit(s) are offered, not allocated.`
      );
    }

    let bestUnit = null;
    let bestFinalPrice = null;
    let bestProfit = -Infinity;

    for (const unit of standardMatchingUnits) {
      const uf = unit.fields;

      // Held back by hand in Lojiq Admin: kept off every channel and off
      // store orders too, until the tick comes off.
      if (uf["Hold Back?"] === true) continue;

      // A unit we put "on sale" (dump stock) is listed on every channel at
      // its Custom Selling Price, which sits below its Minimum Selling Price.
      // An order that comes in from that listing is priced from the sale
      // ask, so measured against the normal ideal/min it would never match
      // and the order would go to Outsource while the pair sits on our shelf.
      // For such a unit the sale ask is both the ideal and the floor; the
      // price logic below is otherwise unchanged.
      const dumpAsk = getDumpAsk(uf);

      const ideal = dumpAsk ?? getNumber(uf["Ideal Selling Price"]);
      const min = dumpAsk ?? getNumber(uf["Minimum Selling Price"]);
      const cost = getNumber(uf["Purchase Price"]);
      const vatType = getSelectName(uf["VAT Type"]);
      const type = getSelectName(uf["Type"]);

      if (ideal == null || min == null) continue;

      const isConsignmentLike =
        type === "Consignment" || type === "Partner Consignment";

      if (cost == null && !isConsignmentLike) continue;
      if (isConsignmentLike && !(typeof cost === "number" && cost > 0)) continue;

      const isVAT0 = /vat\s*0|0%\s*vat|vat0/i.test(vatType || "");
      const isVAT21 = /vat\s*21|21%\s*vat|vat21/i.test(vatType || "");
      const needsNet = isVAT0 || isVAT21;
      const grossFactor = needsNet ? 1.21 : 1;

      const adjustedIdealGross = ideal * grossFactor;
      const adjustedMinGross = min * grossFactor;

      let finalPriceGross = null;

      if (targetPrice != null) {
        if (targetPrice >= adjustedIdealGross) {
          finalPriceGross = targetPrice;
        } else if (targetPrice >= adjustedMinGross) {
          finalPriceGross = (targetPrice + adjustedIdealGross) / 2;
        }
      }

      if (finalPriceGross === null && maxPrice != null) {
        if (maxPrice >= adjustedIdealGross) {
          finalPriceGross = (maxPrice + adjustedIdealGross) / 2;
        } else if (maxPrice >= adjustedMinGross) {
          finalPriceGross = (maxPrice + adjustedMinGross) / 2;
        }
      }

      if (finalPriceGross === null) continue;
      if (maxPrice != null && finalPriceGross > maxPrice) continue;

      const finalPriceNet = needsNet
        ? finalPriceGross / grossFactor
        : finalPriceGross;

      const profit = finalPriceNet - cost;

      if (profit > bestProfit) {
        bestUnit = unit;
        bestFinalPrice = finalPriceNet;
        bestProfit = profit;
      }
    }

    if (bestUnit) {
      bestFinalPrice = Math.round(bestFinalPrice * 100) / 100;
    
      const bestUnitId = getRecordId(bestUnit);
    
      if (!bestUnitId) {
        throw new Error("Invalid bestUnit id");
      }
    
      await ctx.airtable.updateRecord(this.tableName, orderRecordId, {
        "Linked Inventory Unit": [bestUnitId],
        "Fulfillment Status": "Allocated",
        "Final Buying Price": bestFinalPrice,
        Notes: "Allocated from inventory based on best profit (stored net)",
        auto_allocate_attempted_at: new Date().toISOString(),
      });

      const typeName = getSelectName(bestUnit.fields["Type"]);

      const invUpdate = {
        "Availability Status": "Reserved",
        "Selling Price": bestFinalPrice,
        "Selling Method": "Plug & Play",
      };

      /*
       * Our own pair is not bought a second time.
       *
       * A consignment unit is stamped with a payable here because allocating
       * it IS the purchase from its consignor. That stops being true once
       * the pair is ours: a buyer sent it back, we kept it, and the unit went
       * to Available while it still carries the consignor's Seller ID -
       * which is the origin, not someone to pay again. Stamping it put a
       * fresh "To Pay" and a new Purchase Date over a payable that was
       * already settled, and asked him on Discord for a pair on our own
       * shelf (SE-00879, November 2026).
       *
       * "Own Stock?" on the unit is the answer. The pair is still allocated
       * and priced as before; only the purchase is left alone, and the label
       * goes through the portal, which sends an own pair's to our own channel.
       */
      if (typeName === "Consignment" || typeName === "Partner Consignment") {
        const isOwnStock = bestUnit.fields["Own Stock?"] === true;

        if (isOwnStock) {
          console.log(
            `ℹ️ ${getFirstValue(bestUnit.fields["Item ID"])} is our own stock: ` +
              "allocated, but no purchase is booked and its seller is not asked."
          );
        }

        const hardCost = isOwnStock ? null : getNumber(bestUnit.fields["Purchase Price"]);

        if (!isOwnStock) {
          invUpdate["Payment Note"] =
            typeof hardCost === "number" ? `€${hardCost.toFixed(2)}` : "(unknown)";
          invUpdate["Payment Status"] = "To Pay";
          invUpdate["Purchase Date"] = new Date().toISOString();
        }

        if (typeName === "Consignment" && !isOwnStock) {
          const itemId = getFirstValue(bestUnit.fields["Item ID"]);

          if (itemId.startsWith("CS") && isAutoOfferAccept) {
            await postWebhook(CONSIGNMENT_WEBHOOK_URL, {
              orderId: orderRecordId,
              orderCustomId: orderIdField,
              inventoryUnitId: bestUnitId,
              itemId,
              sku: orderSKU || orderSoftSKU || null,
              size: orderSize || null,
              sellerId: getFirstValue(bestUnit.fields["Seller ID"]),
              finalBuyingPrice: bestFinalPrice,
              clientVatRate: clientVatRateFraction,
              clientVatRatePercent,
              clientCountry,
              storeName,
              created_at_iso: new Date().toISOString(),
            });
          }
        }
      }

      await ctx.airtable.updateRecord("Inventory Units", bestUnitId, invUpdate);

      await requestLabelForAutoAllocatedInventory(orderRecordId);
      
      return;
    }

    /*
     * Our own pair that the price above left on the shelf.
     *
     * An Own Stock unit whose Minimum Selling Price sits above the store's
     * Maximum Buying Price is not linked - that could sell at a loss - but it
     * is not forgotten either: KC gets an offer in its offer channel with the
     * store's price, our floor, cost and profit, and decides. The order goes
     * on to consignors below in the meantime; KC's Accept refuses once the
     * order has a unit (ORD-036161, CS-008814).
     */
    if (mayAllocateDirectly && maxPrice != null) {
      const ownBelowFloor = standardMatchingUnits
        .filter((unit) => unit.fields["Own Stock?"] === true && unit.fields["Hold Back?"] !== true)
        .map((unit) => {
          const vat = getSelectName(unit.fields["VAT Type"]) || "";
          const factor = /vat\s*0|0%\s*vat|vat0|vat\s*21|21%\s*vat|vat21/i.test(vat) ? 1.21 : 1;
          const cost = getNumber(unit.fields["Purchase Price"]);
          return { unit, profit: maxPrice / factor - (cost ?? 0) };
        })
        .sort((a, b) => b.profit - a.profit)[0];

      if (ownBelowFloor) {
        const unitId = getRecordId(ownBelowFloor.unit);

        await fetch(
          `${KICKZ_CAVIAR_PORTAL_BASE_URL.replace(/\/$/, "")}/api/internal/own-stock-store-offer`,
          {
            method: "POST",
            headers: kcPortalHeaders(),
            body: JSON.stringify({ order_record_id: orderRecordId, unit_record_id: unitId }),
          }
        )
          .then(async (res) => {
            if (!res.ok) throw new Error(`${res.status} ${await res.text().catch(() => "")}`);
            console.log(
              `ℹ️ ${orderIdField || orderRecordId}: own pair ` +
                `${getFirstValue(ownBelowFloor.unit.fields["Item ID"])} is below its floor; offered to KC.`
            );
          })
          .catch((err) =>
            console.error(`${orderIdField || orderRecordId}: own stock offer to KC failed:`, err.message)
          );
      }
    }

    await handleOutsourceFallback({
      order,
      ctx,
      skuCandidate: orderSKU || orderSoftSKU,
      orderSize,
      targetPrice,
      maxPrice,
      clientRef,
      clientVatRateFraction,
      clientVatRatePercent,
      clientCountry,
      storeName,
      orderIdField,
      isAutoOfferAccept,
    });
  },
};

async function handleOutsourceFallback({
  order,
  ctx,
  skuCandidate,
  orderSize,
  targetPrice,
  maxPrice,
  clientRef,
  clientVatRateFraction,
  clientVatRatePercent,
  clientCountry,
  storeName,
  orderIdField,
  isAutoOfferAccept,
}) {
  let partnerHasStock = false;

  if (skuCandidate && orderSize) {
    const stockKeyToFind = `${String(skuCandidate).trim()}-${String(orderSize).trim()}`;
    const stockFormula = `{Stock Counter Key} = "${escapeFormulaString(stockKeyToFind)}"`;

    console.log("Stock Levels match formula", stockFormula);
    
    const stockLevels = await ctx.airtable.listRecords("Stock Levels", {
      filterByFormula: stockFormula,
    });
    
    const match = stockLevels[0];

    if (match) {
      const partnerLevel = getNumber(match.fields["Partner Stock Level"]);
      partnerHasStock = typeof partnerLevel === "number" && partnerLevel > 0;
    }

    /*
     * And when that counter knows nothing, ask the stock itself.
     *
     * "Partner Stock Level" is kept up to date as soon as stock changes
     * through our own routes. A supplier's stock comes straight from their
     * catalogue in Supabase and never passes those routes, so that counter
     * sits at zero while the pair is very much on the shelf - and this order
     * then went to Outsource as if nobody had it.
     *
     * The portal reads that same stock and answers in one question. An
     * unreachable portal changes nothing: the answer then stays whatever the
     * counter said.
     */
    if (!partnerHasStock) {
      partnerHasStock = await anyConsignmentStock(skuCandidate, String(orderSize));
    }

    if (partnerHasStock) {
      if (isAutoOfferAccept) {
        // CHANGED — Route B now creates a real Seller Offer too, but
        // HELD: excluded from the Lowest Seller Offer rollups, so this
        // auto-accepting store neither sees it nor closes on it while
        // the consignor has not yet confirmed he still has the pair.
        //
        // Creating it up front rather than on his reply is deliberate:
        // the bot's undercut check reads Seller Offer records directly,
        // so a held offer still forces the next seller to come in lower.
        // Without it a seller could bid ABOVE the consignment price and
        // hand the store a worse number than what is already in stock.
        //
        // CHANGED — the status is set first here too, and the old note
        // saying it did not have to be is now wrong.
        //
        // It said there was no ordering hazard because a held offer changes
        // no rollup. That stopped being true: the portal now lets an offer
        // through to the store when the consignor is a supplier who answers
        // through an API and sits above the ceiling — there is nothing to
        // counter him with, so the store is asked instead. Such an offer
        // DOES land in the rollup, and the same trap as Route A then
        // applies: computeAndPushLowestOffer only runs on an order already
        // on Outsource, and Fulfillment Status is not among its watchFields,
        // so a rollup change that arrives first is dropped and never comes
        // back.
        //
        // Setting it first costs nothing — the update at the end of this
        // function sets the same value again — and means the offer cannot
        // arrive too early.
        await ctx.airtable.updateRecord("Unfulfilled Orders Log", order.id, {
          "Fulfillment Status": "Outsource",
        });

        await createConsignmentAutoOffer({
          orderRecordId: order.id,
          sku: skuCandidate,
          size: String(orderSize),
          hold: true,
          maximumBuyingPrice: maxPrice ?? null
        });
      } else {
        // CHANGED — the consignment pre-offer is now a real Seller
        // Offer. Everything this branch used to write onto the order
        // by hand ("Lowest Offer", "Offer VAT Type", "Estimated
        // Time", "Offer Sent?") is written by computeAndPushLowestOffer
        // once that offer lands in the rollup — the same path every
        // regular seller takes. The store therefore sees the same
        // amount: "Offer To Store" applies the margin and
        // computeQualifyingOffer applies the country/VAT relabeling,
        // both from "Lowest Offer", exactly as before.
        //
        // ORDER MATTERS, and not obviously. computeAndPushLowestOffer
        // only runs when the order is already on "Outsource" (its
        // shouldRun), and "Fulfillment Status" is NOT among its
        // watchFields — so if the Seller Offer landed while this
        // order was still "Pending", that rollup event would be
        // dropped and setting "Outsource" afterwards would never
        // re-fire it. Status first means the rollup change always
        // arrives on an order that qualifies.
        await ctx.airtable.updateRecord("Unfulfilled Orders Log", order.id, {
          "Fulfillment Status": "Outsource",
        });

        // auto_allocate_attempted_at is stamped AFTER the offer
        // exists, deliberately. If the call below throws, the order
        // stays on Outsource without the stamp, so shouldRun still
        // passes and the next event retries it. The portal endpoint
        // carries a duplicate guard, so a retry cannot produce a
        // second Seller Offer for the same stock.
        const autoOffer = await createConsignmentAutoOffer({
          orderRecordId: order.id,
          sku: skuCandidate,
          size: String(orderSize)
        });

        // FIXED - this always claimed the offer had just been created,
        // whatever came back. Two other things can happen: the endpoint
        // finds an offer for this stock already there, or it creates one
        // and holds it because the consignor's price sits above what the
        // store will pay. Both left a note saying an offer was created
        // and, because the skip answer carried no seller fields,
        // "Seller: - / - / EUR 0.00" over a real EUR 175 offer.
        //
        // The note now says which of the three happened. That sentence is
        // the first thing anyone reads when they wonder where the offer
        // went, so it has to be the true one.
        const outcome = autoOffer?.skipped === "already_offered"
          ? "Consignment auto-offer already existed for this stock"
          : autoOffer?.held
            ? "Consignment auto-offer created but HELD from the store: the consignor's price is above what this store pays. It stays as the benchmark other sellers must undercut"
            : "Consignment auto-offer created as a Seller Offer";

        await ctx.airtable.updateRecord("Unfulfilled Orders Log", order.id, {
          Notes:
            `Partner stock found. ${outcome}. ` +
            `Seller: ${autoOffer?.seller_id || "-"} / ` +
            `${autoOffer?.vat_type || "-"} / ` +
            `€${Number(autoOffer?.seller_price || 0).toFixed(2)}.`,
          auto_allocate_attempted_at: new Date().toISOString(),
        });

        return;
      }
    }
  }

  await ctx.airtable.updateRecord("Unfulfilled Orders Log", order.id, {
    "Fulfillment Status": "Outsource",
    Notes: partnerHasStock
      ? "No in-house match. Partner stock > 0 found."
      : "No in-house match and no partner stock available or Partner Stock Level ≤ 0.",
    auto_allocate_attempted_at: new Date().toISOString(),
  });
}

function calcReturnServiceOffer(purchasePrice, vatType, maxPrice) {
  if (typeof purchasePrice !== "number") return null;
  if (typeof maxPrice !== "number") return null;

  const isVAT0 = /vat\s*0|0%\s*vat|vat0/i.test(String(vatType || ""));

  let comparisonPrice = purchasePrice;

  if (isVAT0) {
    comparisonPrice = purchasePrice * 1.21;
  }

  const maxCap = Math.max(0, maxPrice - 5);
  const internalOffer = Math.min(comparisonPrice, maxCap);

  const sellerOffer = isVAT0 ? internalOffer / 1.21 : internalOffer;

  return Math.round(sellerOffer * 100) / 100;
}

// Who we are, to the Kickz Caviar portal.
//
// Its consignment routes took anything that arrived: this service reaches
// them over the public hostname and sent no header at all, so anyone who
// knew the path could create consignment offers. The portal now logs a call
// without this and will refuse one once AUTH_ENFORCE is turned to strict, so
// the variable has to be set here before that happens.
const KC_PORTAL_SECRET = process.env.KC_PORTAL_SECRET || "";

function kcPortalHeaders() {
  return {
    "Content-Type": "application/json",
    ...(KC_PORTAL_SECRET ? { "x-kc-secret": KC_PORTAL_SECRET } : {}),
  };
}

async function postWebhook(url, payload) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    throw new Error(`Webhook failed: ${res.status} ${await res.text()}`);
  }
}

async function calculateConsignmentPreOffer({
  orderRecordId,
  sku,
  size
}) {
  const res = await fetch(
    `${KICKZ_CAVIAR_PORTAL_BASE_URL.replace(/\/$/, "")}/api/consignment/pre-offer/calculate`,
    {
      method: "POST",
      headers: kcPortalHeaders(),
      body: JSON.stringify({
        order_record_id: orderRecordId,
        sku,
        size
      })
    }
  );

  const data = await res.json().catch(() => null);

  if (!res.ok) {
    throw new Error(
      data?.details ||
      data?.error ||
      `Consignment pre-offer failed: ${res.status}`
    );
  }

  return data;
}

// NEW — sibling of calculateConsignmentPreOffer above. Creates the
// Seller Offer in the portal, where the Supabase client lives; this
// engine has none. calculateConsignmentPreOffer is left in place until
// the cleanup step so reverting is a one-line change.
/*
 * Does anyone have this pair on the shelf, according to the stock itself?
 *
 * Only asked when the counter in Airtable says no, because that is the cheap
 * question. A wrong answer here must never hold an order up, so anything that
 * goes wrong reads as "no" and the order runs its usual course.
 */
async function anyConsignmentStock(sku, size) {
  if (!sku || !size) return false;

  try {
    const url =
      `${KICKZ_CAVIAR_PORTAL_BASE_URL.replace(/\/$/, "")}/api/consignment/stock/has?` +
      new URLSearchParams({ sku, size }).toString();

    // The same secret this service already talks to the portal with. A
    // second variable for the same key is a second place that can expire.
    const res = await fetch(url, { headers: kcPortalHeaders() });

    if (!res.ok) return false;

    const data = await res.json();

    if (data?.has) {
      console.log(
        `Consignment stock found outside the counter: ${sku} ${size} ` +
          `(${data.seller_id}, ${data.lead_time_days || 2} days)`
      );
    }

    return !!data?.has;
  } catch (err) {
    console.error(`Could not ask the portal about ${sku} ${size}:`, err.message);

    return false;
  }
}

async function createConsignmentAutoOffer({
  orderRecordId,
  sku,
  size,
  hold = false,
  maximumBuyingPrice = null
}) {
  const res = await fetch(
    `${KICKZ_CAVIAR_PORTAL_BASE_URL.replace(/\/$/, "")}/api/consignment/auto-offer/create`,
    {
      method: "POST",
      headers: kcPortalHeaders(),
      body: JSON.stringify({
        order_record_id: orderRecordId,
        sku,
        size,
        hold,
        maximum_buying_price: maximumBuyingPrice
      })
    }
  );

  const data = await res.json().catch(() => null);

  if (!res.ok) {
    throw new Error(
      data?.details ||
      data?.error ||
      `Consignment auto-offer failed: ${res.status}`
    );
  }

  return data;
}

// The sale ask of one of our own pairs, or null when it has none.
// Own stock is listed by default (18-11-2026); a Custom Selling Price above
// zero is the price it is listed at instead of Ideal, as long as its Dump
// Until is empty (no end) or today or later. "Today" is the
// Amsterdam date, since Dump Until is a plain Airtable date (YYYY-MM-DD)
// and those compare correctly as strings.
export function getDumpAsk(fields, now = new Date()) {
  const customPrice = getNumber(fields["Custom Selling Price"]);
  if (!(typeof customPrice === "number" && customPrice > 0)) return null;

  const dumpUntil = getFirstValue(fields["Dump Until"]);
  if (dumpUntil) {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Amsterdam" }).format(now);
    if (String(dumpUntil).slice(0, 10) < today) return null;
  }

  return customPrice;
}

function getRecordId(recordOrId) {
  if (!recordOrId) return null;
  if (typeof recordOrId === "string") return recordOrId;
  if (typeof recordOrId.id === "string") return recordOrId.id;
  return null;
}

function escapeFormulaString(value) {
  return String(value || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildInventoryMatchFormula(orderSKU, orderSoftSKU, orderSize) {
  const skuConditions = [];

  if (orderSKU) {
    skuConditions.push(`{SKU} = "${escapeFormulaString(orderSKU)}"`);
  }

  if (orderSoftSKU) {
    skuConditions.push(`{SKU} = "${escapeFormulaString(orderSoftSKU)}"`);
  }

  const skuFormula =
    skuConditions.length === 1
      ? skuConditions[0]
      : `OR(${skuConditions.join(", ")})`;

  return `AND(
    ${skuFormula},
    {Size} = "${escapeFormulaString(orderSize)}",
    {Availability Status} = "Available"
  )`;
}

/*
 * The orders a unit is still promised to. An order that ended without it -
 * Cancelled, Returned, or fulfilled by the store itself - lets it go; any
 * other status holds it, Fulfilled included (that pair is gone).
 */
const RELEASED_ORDER_STATUSES = new Set(["Cancelled", "Returned", "Store Fulfilled"]);

export function openOrdersOf(unit) {
  const statuses = unit?.fields?.["Fulfillment Status (UOL)"] || [];
  const orderIds = unit?.fields?.["Order ID (UOL)"] || [];
  return statuses
    .map((status, i) => ({ status: getSelectName(status) || String(status || ""), order: orderIds[i] || "an order" }))
    .filter(({ status }) => status && !RELEASED_ORDER_STATUSES.has(status))
    .map(({ status, order }) => `${order} (${status})`);
}

/*
 * The label for a pair we just allocated from our own shelf.
 *
 * FIXED - this asked the WMS directly with source "auto_allocate_inventory",
 * a source the WMS has never accepted: it answered 400 "Unsupported source",
 * the allocation stood and the order sat without a label until someone
 * requested one by hand. The portal's Request Label road knows every channel
 * (marketplace labels, or asking the store), so the label is asked there.
 */
async function requestLabelForAutoAllocatedInventory(recordId) {
  const res = await fetch(
    `${KICKZ_CAVIAR_PORTAL_BASE_URL.replace(/\/$/, "")}/api/consignment/request-label`,
    {
      method: "POST",
      headers: kcPortalHeaders(),
      body: JSON.stringify({ order_record_id: recordId }),
    }
  );

  const text = await res.text().catch(() => "");

  if (!res.ok) {
    throw new Error(`Auto allocated label request failed: ${res.status} ${text}`);
  }
}
