import assert from "node:assert/strict";
import { test } from "node:test";
import { SimproClient } from "../simpro/client.ts";
import { verifyToken } from "../quotes/planToken.ts";
import type { CatalogueData, PriceFileRow, PushLogBatchEntry, SupplierInfo } from "./priceFiles.ts";
import { applyCatalogueItem } from "./push.ts";
import { EOL_PART_NO, PRICE_BATCH, codeStem, nameMpn, planReconcile, type ReconcileSupplier } from "./reconcile.ts";
import { findSupplier, planPriceListReconcile } from "./reconcilePush.ts";

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const SECRET = "test-secret-test-secret-test-secret-1234";
const NOW = Date.parse("2026-12-18T01:00:00Z");
const PERSON = "Vikil";
const ALTRONICS: ReconcileSupplier = { supplierId: 11, name: "Altronics", vendorId: 8, aliasIds: [] };

function row(overrides: Partial<PriceFileRow> = {}): PriceFileRow {
    return {
        supplierProductId: 1, supplierId: 11, supplierName: "Altronics", brand: "Altronics", mpn: "A4285C", sku: "A4285C",
        description: "PA mixer", priceExGst: 120, isActive: true, effectiveFrom: "2026-12-01",
        simproVendorId: 8, simproVendorAliasIds: [], ...overrides,
    };
}

function link(vendorId: number, price: number | null, isDefault = true, name = `vendor ${vendorId}`, part = "") {
    return { Vendor: { ID: vendorId, Name: name }, VendorPartNo: part, Default: isDefault, NettPrice: price };
}

function item(id: number, partNo: string, price: number, vendors = [link(8, price, true, "Altronics")], overrides: Raw = {}): Raw {
    return { ID: id, PartNo: partNo, Name: `Altronics • ${partNo} • THING`, Manufacturer: "Altronics", Archived: false, TradePrice: price, Vendors: vendors, ...overrides };
}

// ---- planner ----

test("nameMpn reads the middle of a pushed name", () => {
    assert.equal(nameMpn("Altronics • A4285C • PHASE5 MIXER"), "A4285C");
    assert.equal(nameMpn("AMX MA2102 faceplate"), null);
});

test("a changed price on the default supplier moves the cost and resends every supplier price", () => {
    const plan = planReconcile({
        supplier: ALTRONICS,
        items: [item(1, "A4285C", 100, [link(8, 100, true, "Altronics"), link(45, 95, false, "Madison")])] as never,
        rows: [row({ priceExGst: 120 })],
    });
    assert.equal(plan.prices.length, 1);
    const change = plan.prices[0];
    assert.deepEqual(change.itemBody, { TradePrice: 120 });
    assert.deepEqual(change.vendorBodies, [{ Vendor: 8, NettPrice: 120 }, { Vendor: 45, NettPrice: 95 }]);
    assert.equal(plan.eol.length, 0);
});

test("when another supplier is the default, only this supplier's price changes", () => {
    const plan = planReconcile({
        supplier: ALTRONICS,
        items: [item(1, "A4285C", 95, [link(45, 95, true, "Madison"), link(8, 100, false, "Altronics")])] as never,
        rows: [row({ priceExGst: 110 })],
    });
    assert.equal(plan.prices[0].itemBody, null);
    assert.deepEqual(plan.prices[0].vendorBodies, [{ Vendor: 8, NettPrice: 110 }]);
});

test("a matching price is unchanged, and codes match through supplier part, part number or name, ignoring punctuation", () => {
    const plan = planReconcile({
        supplier: ALTRONICS,
        items: [
            item(1, "A-4285C", 120),
            item(2, "OLD-CODE", 50, [link(8, 50, true, "Altronics", "P0405B")]),
            item(3, "CUSTOM", 30, undefined, { Name: "Altronics • H5380 • RACK" }),
        ] as never,
        rows: [row(), row({ supplierProductId: 2, mpn: "P0405B", sku: "P0405B", priceExGst: 55 }), row({ supplierProductId: 3, mpn: "H5380", sku: "H5380", priceExGst: 30 })],
    });
    assert.equal(plan.unchanged, 2);
    assert.deepEqual(plan.prices.map((p) => [p.catalogId, p.to]), [[2, 55]]);
    assert.equal(plan.eol.length, 0);
});

test("a part gone from the list (or marked inactive) is retired as ***EOL***, $0, archived, keeping the link", () => {
    const plan = planReconcile({
        supplier: ALTRONICS,
        items: [item(1, "GONE1", 40), item(2, "A4285C", 120)] as never,
        rows: [row({ isActive: false })],
    });
    assert.deepEqual(plan.eol.map((e) => [e.catalogId, e.reason]), [
        [1, "not in the supplier's current price list"],
        [2, "the price list marks it as no longer available"],
    ]);
    assert.deepEqual(plan.eol[0].itemBody, { PartNo: EOL_PART_NO, TradePrice: 0, Archived: true });
    assert.deepEqual(plan.eol[0].before, { PartNo: "GONE1", TradePrice: 40, vendorPrice: 40 });
});

test("a missing code whose stem is in the list is reviewed as possibly renamed, not retired", () => {
    const similar = [row({ supplierProductId: 5, mpn: "PC5970", sku: "PC5970", priceExGst: 33.3 }), row({ supplierProductId: 6, mpn: "PC5970B", sku: "PC5970B" })];
    const plan = planReconcile({
        supplier: ALTRONICS,
        items: [item(1, "PC5970CA", 19.32), item(2, "ZZ9999", 5)] as never,
        rows: [],
        similar,
    });
    assert.deepEqual(plan.review.map((r) => r.catalogId), [1]);
    assert.match(plan.review[0].reason, /may have been renamed: PC5970 \$33.3/);
    assert.deepEqual(plan.eol.map((e) => e.catalogId), [2]);
    assert.equal(codeStem("PC5970CA"), "PC5970");
    assert.equal(codeStem("AB1"), "AB1");
});

test("through plan: a renamed part found by its stem is not retired", async () => {
    const simpro = fakeSimpro([item(1, "PC5970CA", 19.32)]);
    const db = fakeData([row({ mpn: "PC5970", sku: "PC5970", priceExGst: 33.3 })]);
    const plan = await planPriceListReconcile(simpro.client, db.data, { reconcile: { supplierId: 11 } }, PERSON, SECRET, NOW);
    assert.equal(plan.eol.count, 0);
    assert.equal(plan.needsReview.length, 1);
    assert.equal(plan.planToken, null);
});

test("items with no part number, or of a brand the list never carries, are reviewed, not retired", () => {
    const plan = planReconcile({
        supplier: ALTRONICS,
        items: [
            item(1, "", 15, undefined, { Name: "Admin Charge", Manufacturer: null }),
            item(2, "PC7945CA", 10, undefined, { Manufacturer: "Complete AV" }),
            item(3, "GONE1", 40),
        ] as never,
        rows: [],
        listedBrands: new Set(["altronics"]),
    });
    assert.deepEqual(plan.review.map((r) => [r.catalogId, /no part number/.test(r.reason) || /no Complete AV items/.test(r.reason)]), [[1, true], [2, true]]);
    assert.deepEqual(plan.eol.map((e) => e.catalogId), [3]);
});

test("through plan: a charge item and another brand's item are not retired", async () => {
    const simpro = fakeSimpro([item(1, "", 15, undefined, { Name: "Admin Charge", Manufacturer: null }), item(2, "PC7945CA", 10, undefined, { Manufacturer: "Complete AV" }), item(3, "GONE1", 40)]);
    const db = fakeData([row()]);
    const plan = await planPriceListReconcile(simpro.client, db.data, { reconcile: { supplierId: 11 } }, PERSON, SECRET, NOW);
    assert.deepEqual(plan.eol.items.map((e) => e.catalogId), [3]);
    assert.deepEqual(plan.needsReview.map((r) => r.catalogId), [1, 2]);
});

test("a supplier listing the code without the brand prefix still matches, but an exact code wins", () => {
    const TAG: ReconcileSupplier = { supplierId: 15, name: "TAG", vendorId: 72, aliasIds: [] };
    const rf = (id: number, partNo: string, price: number) =>
        item(id, partNo, price, [link(40, price, true, "Jands"), link(72, price, false, "TAG")], { Manufacturer: "RF Venue", Name: `RF Venue • ${partNo} • ANTENNA` });
    const plan = planReconcile({
        supplier: TAG,
        items: [rf(1, "RFV-D-OMNI", 1027.73), rf(2, "RFV-DFIN-IPX", 1063.05), rf(3, "ABC-123", 10)] as never,
        rows: [
            row({ supplierProductId: 1, supplierId: 15, brand: "RF Venue", mpn: "D-OMNI", sku: "D-OMNI", priceExGst: 975 }),
            row({ supplierProductId: 2, supplierId: 15, brand: "RF Venue", mpn: "DFIN-IPX", sku: "DFIN-IPX", priceExGst: 1063.05 }),
            row({ supplierProductId: 3, supplierId: 15, brand: "RF Venue", mpn: "ABC-123", sku: "ABC-123", priceExGst: 10 }),
            row({ supplierProductId: 4, supplierId: 15, brand: "RF Venue", mpn: "123", sku: "123", priceExGst: 99 }),
        ],
    });
    assert.deepEqual(plan.prices.map((p) => [p.catalogId, p.to, p.itemBody]), [[1, 975, null]], "Jands stays the default, so only TAG's price moves");
    assert.equal(plan.unchanged, 2);
    assert.equal(plan.eol.length + plan.review.length, 0);
});

test("EOL with another supplier still selling it is only listed for review", () => {
    const plan = planReconcile({
        supplier: ALTRONICS,
        items: [item(1, "GONE1", 40, [link(8, 40, true, "Altronics"), link(45, 42, false, "Madison")])] as never,
        rows: [],
    });
    assert.equal(plan.eol.length, 0);
    assert.match(plan.review[0].reason, /Madison still supplies it/);
});

test("uncertain matches and POA prices are left alone", () => {
    const plan = planReconcile({
        supplier: ALTRONICS,
        items: [item(1, "A4285C", 100), item(2, "XYZ1", 10, undefined, { Manufacturer: "Yamaha" }), item(3, "POA1", 10)] as never,
        rows: [
            row(), row({ supplierProductId: 9, sku: "A4285C-B", mpn: "A4285C", priceExGst: 130 }),
            row({ supplierProductId: 10, mpn: "XYZ1", sku: "XYZ1", brand: "Sony" }),
            row({ supplierProductId: 11, mpn: "POA1", sku: "POA1", priceExGst: 0 }),
        ],
    });
    assert.deepEqual(plan.review.map((r) => r.catalogId), [1, 2]);
    assert.match(plan.review[0].reason, /2 price-list rows match/);
    assert.match(plan.review[1].reason, /under Sony/);
    assert.deepEqual(plan.noPrice.map((r) => r.catalogId), [3]);
    assert.equal(plan.prices.length + plan.eol.length, 0);
});

test("excluded items, items of other suppliers, archived and already-EOL items are skipped; prices or EOL can be left out", () => {
    const items = [
        item(1, "GONE1", 40), item(2, "A4285C", 100), item(3, "X", 1, [link(45, 1, true, "Madison")]),
        item(4, "GONE2", 1, undefined, { Archived: true }), item(5, EOL_PART_NO, 0),
    ] as never;
    const all = planReconcile({ supplier: ALTRONICS, items, rows: [row()], excludeCatalogIds: [1] });
    assert.equal(all.linkedItems, 3);
    assert.deepEqual(all.excluded, [1]);
    assert.deepEqual(all.prices.map((p) => p.catalogId), [2]);
    assert.equal(all.eol.length, 0);
    const pricesOnly = planReconcile({ supplier: ALTRONICS, items, rows: [row()], include: { prices: true, eol: false } });
    assert.equal(pricesOnly.eol.length, 0);
    const eolOnly = planReconcile({ supplier: ALTRONICS, items, rows: [row()], include: { prices: false, eol: true } });
    assert.deepEqual([eolOnly.prices.length, eolOnly.eol.length], [0, 1]);
});

test("price changes are applied in batches, lowest item ID first", () => {
    const items = Array.from({ length: PRICE_BATCH + 5 }, (_, i) => item(1000 - i, `P${i}`, 10));
    const rows = items.map((it, i) => row({ supplierProductId: i + 1, mpn: String(it.PartNo), sku: String(it.PartNo), priceExGst: 11 }));
    const plan = planReconcile({ supplier: ALTRONICS, items: items as never, rows });
    assert.equal(plan.prices.length, PRICE_BATCH);
    assert.equal(plan.pricesLater, 5);
    assert.equal(plan.prices[0].catalogId, 1000 - PRICE_BATCH - 4);
});

test("findSupplier matches an ID or name and refuses ambiguity", () => {
    const list = [{ supplierId: 11, name: "Altronics" }, { supplierId: 42, name: "Panasonic Australia" }, { supplierId: 43, name: "Panasonic Projector" }] as SupplierInfo[];
    assert.equal(findSupplier(list, "altronics").supplierId, 11);
    assert.equal(findSupplier(list, 42).supplierId, 42);
    assert.throws(() => findSupplier(list, "panasonic"), /several suppliers/);
    assert.throws(() => findSupplier(list, "nobody"), /No supplier/);
});

// ---- plan and apply through the fake Simpro ----

function fakeSimpro(start: Raw[]) {
    const items: Raw[] = structuredClone(start);
    const writes: string[] = [];
    const fail: { catalogId?: number; vendorsOf?: number } = {};
    const json = (body: unknown, status = 200) => new Response(body === undefined ? null : JSON.stringify(body), { status });
    const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = new URL(String(input));
        const path = url.pathname.replace(/^.*\/companies\/0\//, "");
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        const q = Object.fromEntries(url.searchParams);
        if (method !== "GET") writes.push(`${method} ${path}`);
        if (method === "GET" && path === "catalogs/") {
            if (Number(q.page ?? 1) > 1) return json([]);
            return json(items.filter((i) => q.Archived !== "false" || !i.Archived));
        }
        if (method === "GET" && path === "setup/customFields/catalogs/") return json(Number(q.page ?? 1) > 1 ? [] : [{ ID: 38, Name: "Price Verified" }]);
        if (method === "PATCH" && path === "catalogs/multiple/") {
            return json(body.map((entry: Raw, index: number) => {
                const found = items.find((i) => i.ID === entry.ID);
                if (!found || fail.catalogId === entry.ID) return { status: 404, headers: { "Batch-ID": index }, body: JSON.stringify({ errors: [{ message: "Catalog item not found." }] }) };
                const { ID, ...fields } = entry;
                // Simpro stores supplier prices as a discount off the cost, so a new cost rescales them.
                if ("TradePrice" in fields && found.TradePrice) {
                    for (const v of found.Vendors) v.NettPrice = Math.round((v.NettPrice * fields.TradePrice / found.TradePrice) * 100) / 100;
                }
                Object.assign(found, fields);
                return { status: 204, headers: { "Batch-ID": index, "Resource-ID": ID }, body: null };
            }));
        }
        const found = items.find((i) => i.ID === Number(path.split("/")[1]));
        if (method === "PATCH" && /^catalogs\/\d+\/vendors\/multiple\/$/.test(path) && found) {
            if (fail.vendorsOf === found.ID) return json({ errors: [{ message: "Rejected by the fake" }] }, 422);
            return json(body.map((entry: Raw, index: number) => {
                const v = found.Vendors.find((l: Raw) => l.Vendor.ID === entry.Vendor);
                if (!v) return { status: 404, headers: { "Batch-ID": index }, body: null };
                Object.assign(v, { NettPrice: entry.NettPrice }, entry.Default ? { Default: true } : {});
                return { status: 204, headers: { "Batch-ID": index, "Resource-ID": entry.Vendor }, body: null };
            }));
        }
        if (method === "PATCH" && /^catalogs\/\d+\/customFields\/38$/.test(path) && found) {
            found.PriceVerified = body.Value;
            return json(undefined, 204);
        }
        return json({ errors: [{ message: `fake has no ${method} ${path}` }] }, 404);
    }) as typeof fetch;
    const client = new SimproClient({ baseUrl: "https://fake.simprosuite.com", companyId: 0, token: "t" }, fetchImpl, async () => {});
    return { client, items, writes, fail };
}

function fakeData(rows: PriceFileRow[], supplier: Partial<SupplierInfo> = {}) {
    const logged: PushLogBatchEntry[] = [];
    const finished: { pushId: number; outcome: string; error: string | null }[] = [];
    const norm = (c: string | null) => String(c ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    const data = {
        async suppliers() {
            return [{ supplierId: 11, name: "Altronics", isActive: true, simproVendorId: 8, simproVendorAliasIds: [], products: rows.length, lastUpload: "2026-12-17T00:00:00Z", ...supplier }];
        },
        async productsForCodes(_id: number, codes: string[]) {
            const keys = new Set(codes.map(norm));
            return rows.filter((r) => keys.has(norm(r.mpn)) || keys.has(norm(r.sku)));
        },
        async brandsListed(_id: number, brands: string[]) {
            const keys = new Set(rows.map((r) => String(r.brand ?? "").toLowerCase().replace(/[^a-z0-9]/g, "")));
            return new Set(brands.map((b) => b.toLowerCase().replace(/[^a-z0-9]/g, "")).filter((k) => keys.has(k)));
        },
        async similarProducts(_id: number, stems: string[]) {
            return rows.filter((r) => stems.some((stem) => norm(r.mpn).startsWith(stem) || norm(r.sku).startsWith(stem)));
        },
        async logBatch(entries: PushLogBatchEntry[]) {
            logged.push(...entries);
            return entries.map((_, i) => 100 + i);
        },
        async finishBatch(results: typeof finished) {
            finished.push(...results);
        },
    } as unknown as CatalogueData;
    return { data, logged, finished };
}

const START = [
    item(1, "A4285C", 100, [link(8, 100, true, "Altronics"), link(45, 95, false, "Madison")]),
    item(2, "GONE1", 40),
    item(3, "P0405B", 20),
];
const ROWS = [row({ priceExGst: 120 }), row({ supplierProductId: 2, mpn: "P0405B", sku: "P0405B", priceExGst: 20 })];

test("plan writes nothing; apply sends bulk item and supplier PATCHes, stamps Price Verified and logs every item", async () => {
    const simpro = fakeSimpro(START);
    const db = fakeData(ROWS);
    const plan = await planPriceListReconcile(simpro.client, db.data, { reconcile: { supplierId: 11 } }, PERSON, SECRET, NOW);
    assert.deepEqual(simpro.writes, []);
    assert.equal(plan.priceChanges.count, 1);
    assert.equal(plan.eol.count, 1);
    assert.equal(plan.unchanged, 1);
    assert.equal(verifyToken(plan.planToken!, SECRET).kind, "catalogue");

    const applied = await applyCatalogueItem(simpro.client, db.data, plan.planToken!, PERSON, SECRET, NOW);
    assert.equal(applied.outcome, "applied");
    assert.deepEqual(simpro.writes, ["PATCH catalogs/multiple/", "PATCH catalogs/1/vendors/multiple/", "PATCH catalogs/1/customFields/38"]);
    const [one, two] = simpro.items;
    assert.equal(one.TradePrice, 120);
    assert.deepEqual(one.Vendors.map((v: Raw) => v.NettPrice), [120, 95], "Madison keeps its price after the rescale");
    assert.equal(one.PriceVerified, "2026-12-18");
    assert.deepEqual([two.PartNo, two.TradePrice, two.Archived, two.Vendors.length], [EOL_PART_NO, 0, true, 1]);
    assert.deepEqual(db.logged.map((e) => [e.simproCatalogId, e.matchedBy]), [[1, "price_list_reconcile"], [2, "price_list_reconcile"]]);
    assert.deepEqual(db.finished.map((f) => [f.pushId, f.outcome]), [[100, "updated"], [101, "eol"]]);
});

test("apply refuses when Simpro changed since the plan, writing nothing", async () => {
    const simpro = fakeSimpro(START);
    const db = fakeData(ROWS);
    const plan = await planPriceListReconcile(simpro.client, db.data, { reconcile: { supplierId: 11 } }, PERSON, SECRET, NOW);
    simpro.items[2].TradePrice = 25;
    simpro.items[2].Vendors[0].NettPrice = 25;
    await assert.rejects(applyCatalogueItem(simpro.client, db.data, plan.planToken!, PERSON, SECRET, NOW), /changed since this plan/);
    assert.deepEqual(simpro.writes, []);
    assert.equal(db.logged.length, 0);
});

test("a failed entry is reported and logged while the rest are written", async () => {
    const simpro = fakeSimpro(START);
    const db = fakeData(ROWS);
    const plan = await planPriceListReconcile(simpro.client, db.data, { reconcile: { supplierId: 11 } }, PERSON, SECRET, NOW);
    simpro.fail.vendorsOf = 1;
    const applied = await applyCatalogueItem(simpro.client, db.data, plan.planToken!, PERSON, SECRET, NOW);
    assert.equal(applied.outcome, "partly_failed");
    if (!("failures" in applied)) return assert.fail("expected a reconcile result");
    assert.deepEqual(applied.failures.map((f) => [f.catalogId, f.change]), [[1, "price"]]);
    assert.match(applied.failures[0].error, /Cost updated, but supplier prices failed/);
    assert.equal(simpro.items[1].Archived, true, "the EOL item was still retired");
    assert.deepEqual(db.finished.map((f) => f.outcome), ["failed", "eol"]);
});

test("a supplier without a loaded price list is refused, so nothing looks EOL", async () => {
    const simpro = fakeSimpro(START);
    const db = fakeData(ROWS, { products: 0, lastUpload: null });
    await assert.rejects(planPriceListReconcile(simpro.client, db.data, { reconcile: { supplierId: 11 } }, PERSON, SECRET, NOW), /no price list loaded/);
});
