// Plans, then applies, a price-list reconcile for one supplier: price changes and EOL
// items found by comparing the supplier's current price list with the Simpro catalogue.
// The planning lives in reconcile.ts; this reads Simpro and Supabase and writes with the
// bulk endpoints:
// - PATCH catalogs/multiple/ (many items per request) for costs and EOL retirement;
// - PATCH catalogs/{id}/vendors/multiple/ (one request per item, all its suppliers),
//   because Simpro has no cross-item endpoint for supplier prices.
// Both were confirmed live on 2026-12-18: one result per entry with Batch-ID, and a bad
// entry fails alone. Supplier entries are keyed { Vendor: id } ({ ID } gives a 500).

import { randomUUID, createHash } from "node:crypto";
import type { SimproClient } from "../simpro/client.ts";
import { PlanRefused } from "../quotes/plan.ts";
import { PLAN_LIFETIME_MS, signToken } from "../quotes/planToken.ts";
import { PRICE_VERIFIED_FIELD, normKey, type SimproItem } from "./plan.ts";
import { brandKey, mapLimit, type CatalogueData, type PushLogBatchEntry, type SupplierInfo } from "./priceFiles.ts";
import { EOL_BATCH, PRICE_BATCH, codeStem, lookupCodes, planReconcile, reconcileFingerprint, type ReconcilePlan } from "./reconcile.ts";

export type ReconcileSource = { reconcile: { supplierId: number; excludeCatalogIds?: number[]; prices?: boolean; eol?: boolean } };

const SCAN_COLUMNS = "ID,PartNo,Name,Manufacturer,Archived,TradePrice,Vendors";
/** The active catalogue is ~6,500 items; Simpro can't filter by supplier, so all of it is read. */
const SCAN_MAX_PAGES = 120;
const BULK_SIZE = 50;
/** Concurrent per-item supplier requests; the client also holds Simpro's rate limit. */
const ITEM_CONCURRENCY = 4;

type BatchItem = { status: number; headers?: Record<string, unknown>; body?: string | null };

function sydneyToday(now = new Date()): string {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(now);
}

export function findSupplier(suppliers: SupplierInfo[], supplier: number | string): SupplierInfo {
    const wanted = typeof supplier === "number" ? null : brandKey(supplier);
    const matches = typeof supplier === "number"
        ? suppliers.filter((s) => s.supplierId === supplier)
        : suppliers.filter((s) => brandKey(s.name) === wanted).length
            ? suppliers.filter((s) => brandKey(s.name) === wanted)
            : suppliers.filter((s) => brandKey(s.name).includes(wanted!));
    if (matches.length !== 1) {
        const list = (matches.length ? matches : suppliers).map((s) => `${s.name} (#${s.supplierId})`).join(", ");
        throw new PlanRefused(matches.length ? `"${supplier}" matches several suppliers: ${list}. Pass the supplierId.` : `No supplier "${supplier}". Suppliers: ${list}.`);
    }
    return matches[0];
}

async function buildReconcile(client: SimproClient, data: CatalogueData, source: ReconcileSource) {
    const { supplierId, excludeCatalogIds, prices = true, eol = true } = source.reconcile;
    const info = findSupplier(await data.suppliers(), supplierId);
    if (!info.simproVendorId) throw new PlanRefused(`${info.name} isn't linked to a Simpro vendor yet. An admin can link it on the Uploads page.`);
    if (!info.products || !info.lastUpload) {
        // An empty list would make every item look EOL.
        throw new PlanRefused(`${info.name} has no price list loaded, so there is nothing to compare against.`);
    }
    const supplier = { supplierId: info.supplierId, name: info.name, vendorId: info.simproVendorId, aliasIds: info.simproVendorAliasIds };
    const items = await client.getAllParallel<SimproItem>("catalogs/", { Archived: "false", columns: SCAN_COLUMNS }, SCAN_MAX_PAGES);
    const ids = new Set([supplier.vendorId, ...supplier.aliasIds]);
    const linked = items.filter((item) => (item.Vendors ?? []).some((v) => v.Vendor && ids.has(v.Vendor.ID)));
    const codesOf = (item: SimproItem) => lookupCodes(item, (item.Vendors ?? []).find((v) => v.Vendor && ids.has(v.Vendor.ID)) ?? null);
    const rows = await data.productsForCodes(info.supplierId, linked.flatMap(codesOf));
    const input = { supplier, items: linked, rows, excludeCatalogIds, include: { prices, eol } };
    const first = planReconcile(input);
    // Before anything is retired: does the list have a similar code (a renamed part)?
    const missing = new Set(first.eol.filter((e) => !e.row).map((e) => e.catalogId));
    if (!missing.size) return { info, plan: first };
    const missingItems = linked.filter((item) => missing.has(item.ID));
    const stems = missingItems.flatMap(codesOf).map(codeStem).filter((stem) => stem.length >= 4);
    const brands = missingItems.map((item) => item.Manufacturer).filter((brand): brand is string => Boolean(brand));
    const [similar, listedBrands] = await Promise.all([data.similarProducts(info.supplierId, stems), data.brandsListed(info.supplierId, brands)]);
    return { info, plan: planReconcile({ ...input, similar, listedBrands }) };
}

export function reconcileHash(plan: ReconcilePlan): string {
    return createHash("sha256").update(JSON.stringify(reconcileFingerprint(plan))).digest("hex");
}

function money(value: number | null | undefined): string {
    return value == null ? "none" : `$${Number(value).toFixed(2)}`;
}

function view(info: SupplierInfo, plan: ReconcilePlan) {
    return {
        supplier: { supplierId: info.supplierId, name: info.name, simproVendorId: info.simproVendorId, priceListLoaded: info.lastUpload, priceListRows: info.products },
        linkedActiveItems: plan.linkedItems,
        unchanged: plan.unchanged,
        priceChanges: {
            count: plan.prices.length,
            moreAfterThisRun: plan.pricesLater,
            items: plan.prices.map((p) => ({
                catalogId: p.catalogId, partNo: p.partNo, name: p.name,
                supplierPrice: `${money(p.from)} → ${money(p.to)}`,
                ...(p.itemBody ? { cost: `${money(p.tradeFrom)} → ${money(p.itemBody.TradePrice)}` } : { cost: "unchanged (another supplier is the default)" }),
                ...(p.from ? { changePercent: Math.round(((p.to - p.from) / p.from) * 1000) / 10 } : {}),
            })),
        },
        eol: {
            count: plan.eol.length,
            moreAfterThisRun: plan.eolLater,
            change: `Part number set to ***EOL***, cost $0, item archived; the ${info.name} link is kept so it can be brought back.`,
            items: plan.eol.map((e) => ({ catalogId: e.catalogId, partNo: e.partNo, name: e.name, cost: money(e.before.TradePrice), reason: e.reason })),
        },
        needsReview: plan.review,
        noPriceInList: plan.noPrice,
        excluded: plan.excluded,
    };
}

export async function planPriceListReconcile(client: SimproClient, data: CatalogueData, source: ReconcileSource, person: string, secret: string, now = Date.now()) {
    const { info, plan } = await buildReconcile(client, data, source);
    const shown = view(info, plan);
    if (!plan.prices.length && !plan.eol.length) {
        return { ...shown, planToken: null, note: "Nothing to change. Items listed under needsReview or noPriceInList are left alone." };
    }
    const signed = {
        kind: "catalogue", version: 1, planId: randomUUID(), source, planHash: reconcileHash(plan), createdBy: person, expiresAt: now + PLAN_LIFETIME_MS,
    };
    return {
        ...shown,
        planToken: signToken(signed, secret),
        expiresAt: new Date(signed.expiresAt).toISOString(),
        note: "Nothing has been written. Show the user the counts, every price change and EOL item, and the needsReview list. "
            + "To leave items out, plan again with excludeCatalogIds. Call apply_catalogue_item only after they approve. "
            + (plan.pricesLater || plan.eolLater ? `Each run applies at most ${PRICE_BATCH} price changes and ${EOL_BATCH} EOL items; plan again afterwards for the rest.` : ""),
    };
}

function failed(item: BatchItem | undefined): string | null {
    if (!item) return "Simpro returned no result for it";
    if (item.status >= 200 && item.status < 300) return null;
    let detail = "no detail";
    try { detail = JSON.parse(String(item.body)).errors?.map((e: { message: string }) => e.message).join("; ") ?? detail; } catch { /* keep default */ }
    return `Simpro returned ${item.status}: ${detail}`;
}

/** One PATCH catalogs/multiple/ per BULK_SIZE entries. Returns an error (or null) per entry, in order. */
async function bulkItems(client: SimproClient, entries: { ID: number; [field: string]: unknown }[]): Promise<(string | null)[]> {
    const errors: (string | null)[] = [];
    for (let at = 0; at < entries.length; at += BULK_SIZE) {
        const chunk = entries.slice(at, at + BULK_SIZE);
        let results: BatchItem[];
        try {
            results = await client.patch<BatchItem[]>("catalogs/multiple/", chunk);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            errors.push(...chunk.map(() => message));
            continue;
        }
        chunk.forEach((_, index) => {
            const result = Array.isArray(results) ? results.find((r) => Number(r.headers?.["Batch-ID"]) === index) ?? results[index] : undefined;
            errors.push(failed(result));
        });
    }
    return errors;
}

export async function applyPriceListReconcile(client: SimproClient, data: CatalogueData, source: ReconcileSource, expectedHash: string, person: string, now = Date.now()) {
    // Planned again from scratch: anything different from what the user approved stops it.
    const { info, plan } = await buildReconcile(client, data, source);
    if (reconcileHash(plan) !== expectedHash) {
        throw new PlanRefused("The price list or Simpro changed since this plan was made, so nothing was changed. "
            + "Plan it again with plan_price_list_reconcile and show the user the new plan.");
    }
    const fields = await client.getAll<{ ID: number; Name: string }>("setup/customFields/catalogs/", {});
    const priceVerified = fields.find((f) => normKey(f.Name) === normKey(PRICE_VERIFIED_FIELD))?.ID ?? null;
    const today = sydneyToday(new Date(now));

    const base = (row: { supplierProductId: number; brand: string | null; mpn: string | null; sku: string | null; priceExGst: number | null } | null) => ({
        supplierProductId: row?.supplierProductId ?? null, supplierId: info.supplierId, simproVendorId: info.simproVendorId,
        brand: row?.brand ?? null, mpn: row?.mpn ?? null, supplierSku: row?.sku ?? null, priceExGst: row?.priceExGst ?? null,
        matchedBy: "price_list_reconcile", pushedBy: person,
    });
    const entries: PushLogBatchEntry[] = [
        ...plan.prices.map((p) => ({
            ...base(p.row), simproCatalogId: p.catalogId, warnings: [`Price list reconcile for ${info.name}`],
            changes: [{ supplierPrice: { from: p.from, to: p.to }, item: p.itemBody, vendors: p.vendorBodies }],
        })),
        ...plan.eol.map((e) => ({
            ...base(e.row), simproCatalogId: e.catalogId, warnings: [`Price list reconcile for ${info.name}: EOL (${e.reason})`],
            changes: [{ before: e.before, item: e.itemBody }],
        })),
    ];
    const pushIds = await data.logBatch(entries);
    const priceLog = pushIds.slice(0, plan.prices.length);
    const eolLog = pushIds.slice(plan.prices.length);

    // 1. Costs and EOL retirements, in bulk across items.
    const costs = plan.prices.filter((p) => p.itemBody);
    const itemErrors = await bulkItems(client, [
        ...costs.map((p) => ({ ID: p.catalogId, ...p.itemBody! })),
        ...plan.eol.map((e) => ({ ID: e.catalogId, ...e.itemBody })),
    ]);
    const costError = new Map(costs.map((p, index) => [p.catalogId, itemErrors[index]]));
    const eolErrors = itemErrors.slice(costs.length);

    // 2. Supplier prices, one bulk request per item (after its cost, which rescales them).
    const priceErrors = await mapLimit(plan.prices, ITEM_CONCURRENCY, async (p) => {
        const before = costError.get(p.catalogId);
        if (before) return before;
        try {
            const results = await client.patch<BatchItem[]>(`catalogs/${p.catalogId}/vendors/multiple/`, p.vendorBodies);
            const problems = p.vendorBodies.map((_, index) => failed(Array.isArray(results) ? results.find((r) => Number(r.headers?.["Batch-ID"]) === index) ?? results[index] : undefined))
                .filter(Boolean);
            if (problems.length) return `${p.itemBody ? "Cost updated, but s" : "S"}upplier prices failed: ${problems.join("; ")}`;
        } catch (error) {
            return `${p.itemBody ? "Cost updated, but s" : "S"}upplier prices failed: ${error instanceof Error ? error.message : String(error)}`;
        }
        if (!priceVerified) return null;
        try {
            await client.patch(`catalogs/${p.catalogId}/customFields/${priceVerified}`, { Value: today });
            return null;
        } catch (error) {
            return `Prices written, but ${PRICE_VERIFIED_FIELD} couldn't be set: ${error instanceof Error ? error.message : String(error)}`;
        }
    });

    await data.finishBatch([
        ...plan.prices.map((p, index) => ({ pushId: priceLog[index], outcome: priceErrors[index] ? "failed" : "updated", error: priceErrors[index] })),
        ...plan.eol.map((e, index) => ({ pushId: eolLog[index], outcome: eolErrors[index] ? "failed" : "eol", error: eolErrors[index] })),
    ].filter((r) => r.pushId));

    const failures = [
        ...plan.prices.flatMap((p, index) => priceErrors[index] ? [{ catalogId: p.catalogId, partNo: p.partNo, change: "price", error: priceErrors[index] }] : []),
        ...plan.eol.flatMap((e, index) => eolErrors[index] ? [{ catalogId: e.catalogId, partNo: e.partNo, change: "EOL", error: eolErrors[index] }] : []),
    ];
    return {
        outcome: failures.length ? "partly_failed" : "applied",
        supplier: info.name,
        pricesUpdated: plan.prices.length - priceErrors.filter(Boolean).length,
        eolRetired: plan.eol.length - eolErrors.filter(Boolean).length,
        failures,
        remaining: { priceChanges: plan.pricesLater, eol: plan.eolLater },
        needsReview: plan.review.length,
        note: failures.length || plan.pricesLater || plan.eolLater
            ? "Plan again with plan_price_list_reconcile to see what is left (failed items show up again)."
            : "Every price change and EOL item in this plan was written.",
    };
}
