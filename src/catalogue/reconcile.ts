// Plans bringing every active Simpro item linked to one supplier in line with that
// supplier's current price list (supplier_product in Supabase). Pure: reconcilePush.ts
// reads Simpro and the price list, this decides what changes, and apply sends it with
// Simpro's bulk endpoints.
//
// - Price changed: the supplier's price on the item is updated. When the supplier is the
//   item's default, the item's cost (TradePrice) follows, and every supplier price is sent
//   again because Simpro rescales them when the cost changes.
// - EOL (the part is gone from the list, or the list marks it inactive): the item is
//   retired the way staff already do it by hand: part number "***EOL***", cost $0, archived,
//   with the supplier link kept, so the item can be brought back. Its "Brand • MPN • …"
//   name still identifies it, and plan_catalogue_item finds and revives it by that name.
// - Anything uncertain (another supplier still sells it, several price-list rows match,
//   the brand differs, no price in the list, or the list has a similar code so the part may
//   just have been renamed, e.g. Simpro "PC5970CA" vs the list's "PC5970") is listed for
//   review and left alone. So are items with no part number at all (charges, labour) and
//   items whose brand the supplier's list doesn't carry at all (house brands, relabels): a
//   list can only show a part is discontinued if it would have listed it.

import { normKey, realCode, samePrice, type SimproItem, type SimproVendorLink } from "./plan.ts";
import { brandKey, type PriceFileRow } from "./priceFiles.ts";

export const EOL_PART_NO = "***EOL***";
/** Items with a price change per apply: each needs its own supplier request, so runs stay well inside the time limit. */
export const PRICE_BATCH = 100;
/** Items retired per apply: one bulk entry each. */
export const EOL_BATCH = 400;

export type ReconcileSupplier = { supplierId: number; name: string; vendorId: number; aliasIds: number[] };

export type PriceChange = {
    catalogId: number;
    partNo: string;
    name: string;
    row: PriceFileRow;
    vendorId: number;
    from: number | null;
    to: number;
    isDefault: boolean;
    /** Sent with the bulk item PATCH; only when the cost follows this supplier's price. */
    itemBody: { TradePrice: number } | null;
    tradeFrom: number | null;
    /** Sent with the item's bulk supplier PATCH, in this order. */
    vendorBodies: { Vendor: number; NettPrice: number; Default?: true }[];
};

export type EolChange = {
    catalogId: number;
    partNo: string;
    name: string;
    vendorId: number;
    reason: string;
    row: PriceFileRow | null;
    itemBody: { PartNo: string; TradePrice: 0; Archived: true };
    before: { PartNo: string; TradePrice: number | null; vendorPrice: number | null };
};

export type ReviewItem = { catalogId: number; partNo: string; name: string; reason: string };

export type ReconcilePlan = {
    supplier: ReconcileSupplier;
    linkedItems: number;
    unchanged: number;
    excluded: number[];
    /** Applied by this plan (the first PRICE_BATCH by item ID). */
    prices: PriceChange[];
    /** Applied by this plan (the first EOL_BATCH by item ID). */
    eol: EolChange[];
    /** Found but left for a later run because of the batch sizes. */
    pricesLater: number;
    eolLater: number;
    review: ReviewItem[];
    noPrice: ReviewItem[];
};

/** The MPN in a "Brand • MPN • DESCRIPTION" name, the format pushes write. */
export function nameMpn(name: string | null | undefined): string | null {
    const parts = String(name ?? "").split("•").map((part) => part.trim());
    return parts.length >= 3 ? realCode(parts[1]) : null;
}

/**
 * The code without its trailing letters ("PC5970CA" -> "PC5970"), when at least four characters
 * with a digit are left; otherwise the whole code. Price-list codes starting with it are "similar".
 */
export function codeStem(code: string | null | undefined): string {
    const key = normKey(code);
    const stem = key.replace(/[A-Z]+$/, "");
    return stem.length >= 4 && /\d/.test(stem) ? stem : key;
}

/** Listed for a missing item: active rows whose code starts with one of its code stems. */
function similarRows(codes: string[], rows: PriceFileRow[]): PriceFileRow[] {
    const stems = codes.map(codeStem).filter((stem) => stem.length >= 4);
    return rows.filter((row) => row.isActive && [normKey(row.mpn), normKey(row.sku)].some((key) => key && stems.some((stem) => key.startsWith(stem))));
}

/** The codes an item can be found by in a price list: its supplier part number, part number and name MPN. */
export function itemCodes(item: SimproItem, link: SimproVendorLink | null): string[] {
    const codes = [realCode(link?.VendorPartNo), realCode(item.PartNo), nameMpn(item.Name)].filter((code): code is string => Boolean(code));
    return [...new Set(codes)];
}

/**
 * The codes without a short brand prefix some distributors add ("RFV-D-OMNI" -> "D-OMNI",
 * "SHR-95A23001" -> "95A23001"), for suppliers that list the manufacturer's own code. Only
 * tried when nothing matches the codes as they are.
 */
export function unprefixedCodes(codes: string[]): string[] {
    const stripped = codes.map((code) => code.match(/^[A-Za-z]{2,4}-(.+)$/)?.[1] ?? null)
        .filter((code): code is string => Boolean(code && realCode(code) && normKey(code).length >= 3));
    return [...new Set(stripped)].filter((code) => !codes.includes(code));
}

/** Every code an item is looked up by: as it is, then without a brand prefix. */
export function lookupCodes(item: SimproItem, link: SimproVendorLink | null): string[] {
    const codes = itemCodes(item, link);
    return [...codes, ...unprefixedCodes(codes)];
}

function rounded(price: number | null): number | null {
    return price == null || !Number.isFinite(price) ? null : Math.round(price * 100) / 100;
}

function linkFor(item: SimproItem, supplier: ReconcileSupplier): SimproVendorLink | null {
    const ids = new Set([supplier.vendorId, ...supplier.aliasIds]);
    const links = (item.Vendors ?? []).filter((v) => v.Vendor && ids.has(v.Vendor.ID));
    return links.find((v) => v.Vendor!.ID === supplier.vendorId) ?? links[0] ?? null;
}

/** The price-list row for an item, or why it can't be decided. */
function matchRow(item: SimproItem, link: SimproVendorLink, rows: PriceFileRow[]): { row: PriceFileRow | null; problem?: string } {
    const codes = itemCodes(item, link);
    const lookup = (keys: string[]) => {
        const hits = new Map<number, PriceFileRow>();
        for (const key of keys.map(normKey).filter(Boolean)) {
            for (const row of rows) {
                if (normKey(row.sku) === key || normKey(row.mpn) === key) hits.set(row.supplierProductId, row);
            }
        }
        return hits;
    };
    let found = lookup(codes);
    if (!found.size) found = lookup(unprefixedCodes(codes));
    let candidates = [...found.values()];
    if (candidates.length > 1 && item.Manufacturer) {
        const sameBrand = candidates.filter((row) => brandKey(row.brand) === brandKey(item.Manufacturer));
        if (sameBrand.length) candidates = sameBrand;
    }
    if (candidates.length > 1) {
        const prices = new Set(candidates.map((row) => `${rounded(row.priceExGst)}|${row.isActive}`));
        if (prices.size > 1) {
            return { row: null, problem: `${candidates.length} price-list rows match (${candidates.map((row) => `${row.brand ?? "?"} ${row.mpn ?? row.sku} $${row.priceExGst}`).join("; ")})` };
        }
    }
    const row = candidates[0] ?? null;
    if (row && item.Manufacturer && row.brand && brandKey(row.brand) !== brandKey(item.Manufacturer)) {
        return { row: null, problem: `the price list has this code under ${row.brand}, but the item's brand is ${item.Manufacturer}` };
    }
    return { row };
}

export function planReconcile(input: {
    supplier: ReconcileSupplier;
    /** Active Simpro catalogue items (all of them; the ones linked to this supplier are picked here). */
    items: SimproItem[];
    /** Price-list rows of this supplier that match any linked item's codes. */
    rows: PriceFileRow[];
    /** Rows whose codes start with a missing item's code stem; such an item is reviewed, not retired. */
    similar?: PriceFileRow[];
    /** brandKeys of the brands the supplier's list carries, checked for items that would be retired. */
    listedBrands?: Set<string>;
    excludeCatalogIds?: number[];
    include?: { prices: boolean; eol: boolean };
}): ReconcilePlan {
    const { supplier } = input;
    const include = input.include ?? { prices: true, eol: true };
    const excluded = new Set(input.excludeCatalogIds ?? []);
    const prices: PriceChange[] = [];
    const eol: EolChange[] = [];
    const review: ReviewItem[] = [];
    const noPrice: ReviewItem[] = [];
    let linkedItems = 0;
    let unchanged = 0;
    const skipped: number[] = [];

    const linked = input.items
        .filter((item) => !item.Archived && linkFor(item, supplier))
        .sort((a, b) => a.ID - b.ID);
    for (const item of linked) {
        linkedItems++;
        const link = linkFor(item, supplier)!;
        const vendorId = link.Vendor!.ID;
        const label = { catalogId: item.ID, partNo: item.PartNo ?? "", name: item.Name ?? "" };
        if (excluded.has(item.ID)) { skipped.push(item.ID); continue; }
        if (normKey(item.PartNo) === normKey(EOL_PART_NO)) { unchanged++; continue; }

        const { row, problem } = matchRow(item, link, input.rows);
        if (problem) { review.push({ ...label, reason: problem }); continue; }

        if (!row || !row.isActive) {
            const reason = row ? "the price list marks it as no longer available" : "not in the supplier's current price list";
            if (!row && !itemCodes(item, link).length) {
                review.push({ ...label, reason: "it has no part number to look up in the price list (a charge, labour or custom item?)" });
                continue;
            }
            const near = row ? [] : similarRows(lookupCodes(item, link), input.similar ?? []);
            if (near.length) {
                const listed = near.slice(0, 5).map((r) => `${r.mpn ?? r.sku} $${r.priceExGst} (${(r.description ?? "").slice(0, 50)})`).join("; ");
                review.push({ ...label, reason: `not in the price list under its own code, but the list has similar codes, so it may have been renamed: ${listed}${near.length > 5 ? ` and ${near.length - 5} more` : ""}` });
                continue;
            }
            const others = (item.Vendors ?? []).filter((v) => v.Vendor && v !== link && v.Vendor.ID !== vendorId
                && !supplier.aliasIds.includes(v.Vendor.ID) && Number(v.NettPrice) > 0);
            if (others.length) {
                review.push({ ...label, reason: `${reason}, but ${others.map((v) => v.Vendor!.Name).join(", ")} still supplies it: take ${supplier.name} off with plan_supplier_removal instead` });
                continue;
            }
            if (!row && input.listedBrands && item.Manufacturer && !input.listedBrands.has(brandKey(item.Manufacturer))) {
                review.push({ ...label, reason: `${reason}, but the list has no ${item.Manufacturer} items at all, so it can't show whether this is discontinued` });
                continue;
            }
            if (!include.eol) { unchanged++; continue; }
            eol.push({
                ...label, vendorId, reason, row,
                itemBody: { PartNo: EOL_PART_NO, TradePrice: 0, Archived: true },
                before: { PartNo: item.PartNo, TradePrice: item.TradePrice, vendorPrice: link.NettPrice },
            });
            continue;
        }

        const price = rounded(row.priceExGst);
        if (price == null || price <= 0) { noPrice.push({ ...label, reason: "no price in the price list ($0 / POA), so its price was left alone" }); continue; }
        if (!include.prices) { unchanged++; continue; }

        // A default priced at $0 (left by an earlier retirement) doesn't count as another default.
        const otherDefault = (item.Vendors ?? []).find((v) => v.Default && v !== link && Number(v.NettPrice) > 0) ?? null;
        const isDefault = link.Default || !otherDefault;
        const tradeChanges = isDefault && !samePrice(item.TradePrice, price);
        const vendorBodies: PriceChange["vendorBodies"] = [];
        if (tradeChanges) {
            // The new cost rescales every supplier price, so all are sent again.
            vendorBodies.push({ Vendor: vendorId, NettPrice: price, ...(isDefault && !link.Default ? { Default: true as const } : {}) });
            for (const other of item.Vendors ?? []) {
                if (other === link || !other.Vendor || other.NettPrice == null) continue;
                vendorBodies.push({ Vendor: other.Vendor.ID, NettPrice: Number(other.NettPrice) });
            }
        } else if (!samePrice(link.NettPrice, price) || (isDefault && !link.Default)) {
            vendorBodies.push({ Vendor: vendorId, NettPrice: price, ...(isDefault && !link.Default ? { Default: true as const } : {}) });
        }
        if (!vendorBodies.length && !tradeChanges) { unchanged++; continue; }
        prices.push({
            ...label, row, vendorId, from: link.NettPrice, to: price, isDefault,
            itemBody: tradeChanges ? { TradePrice: price } : null, tradeFrom: item.TradePrice, vendorBodies,
        });
    }

    return {
        supplier, linkedItems, unchanged, excluded: skipped,
        prices: prices.slice(0, PRICE_BATCH), pricesLater: Math.max(0, prices.length - PRICE_BATCH),
        eol: eol.slice(0, EOL_BATCH), eolLater: Math.max(0, eol.length - EOL_BATCH),
        review, noPrice,
    };
}

/** Exactly what the plan writes, so apply only writes what was approved. */
export function reconcileFingerprint(plan: ReconcilePlan): unknown {
    return {
        supplier: plan.supplier.supplierId,
        prices: plan.prices.map((p) => [p.catalogId, p.itemBody, p.vendorBodies]),
        eol: plan.eol.map((e) => [e.catalogId, e.before]),
    };
}
