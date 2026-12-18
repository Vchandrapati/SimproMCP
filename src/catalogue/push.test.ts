import assert from "node:assert/strict";
import { test } from "node:test";
import { SimproClient } from "../simpro/client.ts";
import { signPlan } from "../quotes/planToken.ts";
import type { CatalogueData, PriceFileRow, PushLogFinish, PushLogStart } from "./priceFiles.ts";
import { applyCatalogueItem, planCatalogueItem, planSupplierRemoval } from "./push.ts";

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const SECRET = "test-secret-test-secret-test-secret-1234";
const NOW = Date.parse("2026-12-15T01:00:00Z");
const TENDER = { ID: 900, Name: "Tender Items", ParentGroup: null, Archived: false };
const NETGEAR = { ID: 760, Name: "Netgear", ParentGroup: null, Archived: false };

/** Simpro's anchored % patterns as a regex. */
function matches(pattern: string, value: unknown): boolean {
    const source = pattern.split("%").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    return new RegExp(`^${source}$`, "i").test(String(value ?? ""));
}

function fakeSimpro(start: { items?: Raw[]; groups?: Raw[]; vendors?: Raw[] } = {}) {
    const items: Raw[] = structuredClone(start.items ?? []);
    const groups: Raw[] = structuredClone(start.groups ?? [NETGEAR, TENDER]);
    const vendors: Raw[] = start.vendors ?? [{ ID: 12, Name: "Audio Brands Australia", Archived: false }];
    const writes: string[] = [];
    const fail: { path?: RegExp } = {};
    let nextId = 5000;
    const json = (body: unknown, status = 200) => new Response(body === undefined ? null : JSON.stringify(body), { status });
    const fetchImpl = (async (input: URL | RequestInfo, init?: RequestInit) => {
        const url = new URL(String(input));
        const path = url.pathname.replace(/^.*\/companies\/0\//, "");
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        const q = Object.fromEntries(url.searchParams);
        if (method !== "GET") {
            writes.push(`${method} ${path}`);
            if (fail.path?.test(path)) return json({ errors: [{ message: "Rejected by the fake" }] }, 422);
        }
        if (method === "GET" && path === "catalogs/") {
            if (Number(q.page ?? 1) > 1) return json([]);
            return json(items.filter((item) =>
                (!q.PartNo || matches(q.PartNo, item.PartNo))
                && (!q["Vendors.VendorPartNo"] || item.Vendors.some((v: Raw) => matches(q["Vendors.VendorPartNo"], v.VendorPartNo)))
                && (!q.Name || matches(q.Name, item.Name))));
        }
        if (method === "GET" && path === "catalogGroups/") return json(Number(q.page ?? 1) > 1 ? [] : groups);
        if (method === "GET" && path === "setup/customFields/catalogs/") return json(Number(q.page ?? 1) > 1 ? [] : [{ ID: 38, Name: "Price Verified" }]);
        if (method === "GET" && path === "setup/materials/uoms/") return json(Number(q.page ?? 1) > 1 ? [] : [{ ID: 1, Name: "Each" }, { ID: 3, Name: "Metre" }]);
        if (method === "GET" && /^vendors\/\d+$/.test(path)) {
            const vendor = vendors.find((v) => v.ID === Number(path.split("/")[1]));
            return vendor ? json(vendor) : json({ errors: [{ message: "Not found" }] }, 404);
        }
        if (method === "POST" && path === "catalogGroups/") {
            const group = { ID: nextId++, Name: body.Name, ParentGroup: null, Archived: false };
            groups.push(group);
            return json({ ID: group.ID }, 201);
        }
        if (method === "POST" && path === "catalogs/") {
            const group = groups.find((g) => g.ID === body.Group);
            const item = { ID: nextId++, Archived: false, IsFavorite: false, SearchTerm: "", CustomFields: [], Vendors: [], ...body, Group: group ?? null };
            items.push(item);
            return json({ ID: item.ID }, 201);
        }
        const item = items.find((i) => i.ID === Number(path.split("/")[1]));
        if (method === "POST" && /^catalogs\/\d+\/vendors\/$/.test(path) && item) {
            item.Vendors.push({ Vendor: { ID: body.Vendor, Name: "vendor" }, VendorPartNo: body.VendorPartNo, NettPrice: body.NettPrice, Default: body.Default });
            return json({}, 201);
        }
        if (method === "GET" && /^catalogs\/\d+$/.test(path)) return item ? json(item) : json({ errors: [{ message: "Catalog item not found." }] }, 404);
        if (method === "PATCH" && /^catalogs\/\d+\/vendors\/\d+$/.test(path) && item) {
            const link = item.Vendors.find((v: Raw) => v.Vendor?.ID === Number(path.split("/")[3]));
            if (link) Object.assign(link, body);
            if (body.Default === true) for (const v of item.Vendors) if (v !== link) v.Default = false;
            return json(undefined, 204);
        }
        if (method === "PATCH" && item) {
            if (path.split("/").length === 2) Object.assign(item, body);
            return json(undefined, 204);
        }
        if (method === "DELETE" && /^catalogs\/\d+\/vendors\/\d+$/.test(path) && item) {
            item.Vendors = item.Vendors.filter((v: Raw) => v.Vendor?.ID !== Number(path.split("/")[3]));
            return json(undefined, 204);
        }
        return json({ errors: [{ message: `fake has no ${method} ${path}` }] }, 404);
    }) as typeof fetch;
    const client = new SimproClient({ baseUrl: "https://fake.simprosuite.com", companyId: 0, token: "t" }, fetchImpl, async () => {});
    return { client, items, writes, fail };
}

function row(overrides: Partial<PriceFileRow> = {}): PriceFileRow {
    return {
        supplierProductId: 77, supplierId: 7, supplierName: "Audio Brands", brand: "Netgear", mpn: "AXM761", sku: "AXM761",
        description: "10GBASE-SR SFP+ transceiver", priceExGst: 175.5, isActive: true, effectiveFrom: "2026-11-01",
        simproVendorId: 12, simproVendorAliasIds: [], ...overrides,
    };
}

function fakeData(rows: PriceFileRow[] = [row()], aliases: Record<string, string> = {}) {
    const started: PushLogStart[] = [];
    const finished: PushLogFinish[] = [];
    const state = { logFails: false };
    const key = (b: string | null) => String(b ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
    const norm = (c: string | null) => String(c ?? "").toUpperCase().replace(/[^A-Z0-9+=]/g, "");
    const data: CatalogueData = {
        async canonicalBrand(brand) {
            const canonical = aliases[key(brand)] ?? brand;
            return { brand: canonical, aliases: Object.entries(aliases).filter(([, b]) => b === canonical).map(([k]) => k) };
        },
        async product(id) {
            return rows.find((r) => r.supplierProductId === id) ?? null;
        },
        async byCode(code) {
            return rows.filter((r) => norm(r.mpn) === norm(code) || norm(r.sku) === norm(code));
        },
        async search() {
            return rows;
        },
        async logStart(entry) {
            if (state.logFails) throw new Error("The catalogue push log couldn't be written, so nothing was changed: down");
            started.push(entry);
            return started.length;
        },
        async logFinish(_id, outcome) {
            finished.push(outcome);
        },
        async suppliers() {
            return [];
        },
        async productsForCodes() {
            return [];
        },
        async similarProducts() {
            return [];
        },
        async brandsListed() {
            return new Set<string>();
        },
        async logBatch() {
            return [];
        },
        async finishBatch() {},
    };
    return { data, started, finished, state };
}

const PERSON = "Pat";

test("a price-file item missing from Simpro is planned into its brand group, then created on apply", async () => {
    const simpro = fakeSimpro();
    const db = fakeData();
    const plan = await planCatalogueItem(simpro.client, db.data, { supplierProductId: 77 }, PERSON, SECRET, NOW);
    assert.equal(plan.mode, "price_file");
    assert.equal(plan.outcome, "created");
    assert.equal(plan.result.GroupName, "Netgear");
    assert.equal(plan.result.Name, "Netgear • AXM761 • 10GBASE-SR SFP+ TRANSCEIVER");
    assert.deepEqual(simpro.writes, [], "planning writes nothing");
    assert.ok(plan.planToken);

    const applied = await applyCatalogueItem(simpro.client, db.data, plan.planToken!, PERSON, SECRET, NOW + 1000);
    assert.equal(applied.outcome, "created");
    assert.deepEqual(simpro.writes, ["POST catalogs/", "POST catalogs/5000/vendors/", "PATCH catalogs/5000/customFields/38"]);
    const created = simpro.items[0];
    assert.equal(created.Group.ID, NETGEAR.ID);
    assert.equal(created.IsInventory, true);
    assert.equal(created.UOM, 1);
    assert.equal(db.started[0].pushedBy, PERSON);
    assert.equal(db.started[0].supplierProductId, 77);
    assert.deepEqual(db.finished.map((f) => [f.outcome, f.simproCatalogId]), [["created", 5000]]);
});

test("a one-off not in the price files goes into Tender Items", async () => {
    const simpro = fakeSimpro();
    const db = fakeData([]);
    const plan = await planCatalogueItem(simpro.client, db.data,
        { oneOff: { brand: "Acme", mpn: "WIDGET-9", description: "rack widget | 2RU" } }, PERSON, SECRET, NOW);
    assert.equal(plan.mode, "one_off");
    assert.equal(plan.result.GroupName, "Tender Items");
    assert.equal(plan.result.Name, "Acme • WIDGET-9 • RACK WIDGET 2RU");
    await applyCatalogueItem(simpro.client, db.data, plan.planToken!, PERSON, SECRET, NOW);
    assert.deepEqual(simpro.writes, ["POST catalogs/"]);
    assert.equal(simpro.items[0].Group.ID, TENDER.ID);
    assert.equal(db.started[0].warnings[0], "One-off from the Simpro MCP");
});

test("a one-off with a supplier gets the vendor and price", async () => {
    const simpro = fakeSimpro();
    const plan = await planCatalogueItem(simpro.client, fakeData([]).data,
        { oneOff: { brand: "Acme", mpn: "WIDGET-9", description: "widget", priceExGst: 40, vendorId: 12 } }, PERSON, SECRET, NOW);
    assert.deepEqual(plan.steps.map((s) => s.step), [
        'Create catalogue item WIDGET-9 in "Tender Items"',
        "Add Audio Brands Australia as the default vendor at $40.00",
        "Set Price Verified to 2026-12-15",
    ]);
});

test("a one-off whose part is in the price files is refused with its supplierProductId", async () => {
    const simpro = fakeSimpro();
    const db = fakeData([row()], { netgearinc: "Netgear", netgear: "Netgear" });
    await assert.rejects(
        planCatalogueItem(simpro.client, db.data, { oneOff: { brand: "Netgear Inc.", mpn: "axm-761", description: "sfp" } }, PERSON, SECRET, NOW),
        /in the supplier price files.*supplierProductId.*#77/,
    );
});

test("a one-off sharing a code with another brand's price-file item is allowed, with a warning", async () => {
    const plan = await planCatalogueItem(fakeSimpro().client, fakeData([row({ brand: "Other" })]).data,
        { oneOff: { brand: "Acme", mpn: "AXM761", description: "thing" } }, PERSON, SECRET, NOW);
    assert.equal(plan.mode, "one_off");
    assert.ok(plan.warnings.some((w) => w.includes("under another brand") && w.includes("#77")));
});

test("a one-off with an unknown vendor is refused", async () => {
    await assert.rejects(
        planCatalogueItem(fakeSimpro().client, fakeData([]).data,
            { oneOff: { brand: "Acme", mpn: "WIDGET-9", description: "w", priceExGst: 5, vendorId: 404 } }, PERSON, SECRET, NOW),
        /doesn't exist/,
    );
});

test("a price-file item whose supplier isn't linked to a Simpro vendor is refused", async () => {
    await assert.rejects(
        planCatalogueItem(fakeSimpro().client, fakeData([row({ simproVendorId: null })]).data, { supplierProductId: 77 }, PERSON, SECRET, NOW),
        /not linked to a Simpro vendor/,
    );
});

test("an item already up to date needs no token", async () => {
    const existing = {
        ID: 128665, PartNo: "AXM761", Name: "Netgear • AXM761 • 10GBASE-SR SFP+ TRANSCEIVER", Manufacturer: "Netgear", Archived: false,
        IsInventory: true, TradePrice: 175.5, Group: { ID: 760, Name: "Netgear", ParentGroup: null }, SearchTerm: "", UOM: { ID: 1, Name: "Each" },
        Vendors: [{ Vendor: { ID: 12, Name: "ABA" }, VendorPartNo: "AXM761", Default: true, NettPrice: 175.5 }],
        CustomFields: [{ CustomField: { ID: 38, Name: "Price Verified", Type: "Date" }, Value: "2026-12-01" }],
    };
    const plan = await planCatalogueItem(fakeSimpro({ items: [existing] }).client, fakeData().data, { supplierProductId: 77 }, PERSON, SECRET, NOW);
    assert.equal(plan.outcome, "unchanged");
    assert.equal(plan.planToken, null);
});

test("apply refuses without writing when Simpro changed after planning", async () => {
    const simpro = fakeSimpro();
    const db = fakeData();
    const plan = await planCatalogueItem(simpro.client, db.data, { supplierProductId: 77 }, PERSON, SECRET, NOW);
    simpro.items.push({ ID: 1, PartNo: "AXM761", Name: "Netgear • AXM761 • X", Manufacturer: "Netgear", Archived: false, IsInventory: true,
        TradePrice: 100, Group: { ID: 760, Name: "Netgear", ParentGroup: null }, Vendors: [] });
    await assert.rejects(applyCatalogueItem(simpro.client, db.data, plan.planToken!, PERSON, SECRET, NOW), /changed since this plan/);
    assert.deepEqual(simpro.writes, []);
    assert.equal(db.started.length, 0);
});

test("apply refuses when the price file changed after planning", async () => {
    const simpro = fakeSimpro();
    const rows = [row()];
    const db = fakeData(rows);
    const plan = await planCatalogueItem(simpro.client, db.data, { supplierProductId: 77 }, PERSON, SECRET, NOW);
    rows[0].priceExGst = 180;
    await assert.rejects(applyCatalogueItem(simpro.client, db.data, plan.planToken!, PERSON, SECRET, NOW), /changed since this plan/);
    assert.deepEqual(simpro.writes, []);
});

test("apply refuses another person's, an expired, or a quote plan token", async () => {
    const simpro = fakeSimpro();
    const db = fakeData();
    const plan = await planCatalogueItem(simpro.client, db.data, { supplierProductId: 77 }, PERSON, SECRET, NOW);
    await assert.rejects(applyCatalogueItem(simpro.client, db.data, plan.planToken!, "Sam", SECRET, NOW), /different user/);
    await assert.rejects(applyCatalogueItem(simpro.client, db.data, plan.planToken!, PERSON, SECRET, NOW + 16 * 60_000), /expired/);
    const quoteToken = signPlan({ version: 2, planId: "x", quoteId: 1, costCentreIds: [], fingerprint: "f", createdBy: PERSON, expiresAt: NOW + 60_000, steps: [] }, SECRET);
    await assert.rejects(applyCatalogueItem(simpro.client, db.data, quoteToken, PERSON, SECRET, NOW), /quote plan/);
    assert.deepEqual(simpro.writes, []);
});

test("nothing is written when the push log can't be started", async () => {
    const simpro = fakeSimpro();
    const db = fakeData();
    const plan = await planCatalogueItem(simpro.client, db.data, { supplierProductId: 77 }, PERSON, SECRET, NOW);
    db.state.logFails = true;
    await assert.rejects(applyCatalogueItem(simpro.client, db.data, plan.planToken!, PERSON, SECRET, NOW), /log couldn't be written/);
    assert.deepEqual(simpro.writes, []);
});

test("a failed step stops the push, reports what was written and logs the failure", async () => {
    const simpro = fakeSimpro();
    const db = fakeData();
    const plan = await planCatalogueItem(simpro.client, db.data, { supplierProductId: 77 }, PERSON, SECRET, NOW);
    simpro.fail.path = /vendors\/$/;
    const applied = await applyCatalogueItem(simpro.client, db.data, plan.planToken!, PERSON, SECRET, NOW);
    assert.equal(applied.outcome, "failed");
    if (!("notWritten" in applied)) return assert.fail("expected a failed push result");
    assert.deepEqual(applied.written, ["Create catalogue item AXM761"]);
    assert.equal(applied.notWritten?.length, 2);
    assert.equal(db.finished[0].outcome, "failed");
    assert.match(db.finished[0].error ?? "", /Rejected by the fake/);
});

test("a duplicate vendor link is taken off after the real supplier is added", async () => {
    const existing = {
        ID: 128665, PartNo: "AXM761", Name: "Netgear • AXM761 • 10GBASE-SR SFP+ TRANSCEIVER", Manufacturer: "Netgear", Archived: false,
        IsInventory: true, TradePrice: 175.5, Group: { ID: 760, Name: "Netgear", ParentGroup: null }, SearchTerm: "", UOM: { ID: 1, Name: "Each" },
        Vendors: [{ Vendor: { ID: 210, Name: "NAS Australia" }, VendorPartNo: "AXM761", Default: true, NettPrice: 175.5 }], CustomFields: [],
    };
    const simpro = fakeSimpro({ items: [existing] });
    const db = fakeData([row({ simproVendorId: 50, simproVendorAliasIds: [210], supplierName: "NAS" })]);
    const plan = await planCatalogueItem(simpro.client, db.data, { supplierProductId: 77 }, PERSON, SECRET, NOW);
    assert.ok(plan.steps.some((s) => s.step.includes('Remove duplicate vendor "NAS Australia"')));
    await applyCatalogueItem(simpro.client, db.data, plan.planToken!, PERSON, SECRET, NOW);
    assert.deepEqual(simpro.writes, ["POST catalogs/128665/vendors/", "DELETE catalogs/128665/vendors/210", "PATCH catalogs/128665/customFields/38"]);
    assert.deepEqual(simpro.items[0].Vendors.map((v: Raw) => v.Vendor.ID), [50]);
});

function supplied(vendors: Raw[]) {
    return {
        ID: 300, PartNo: "WR-1", Name: "Williams AV • WR-1 • RECEIVER", Manufacturer: "Williams AV", Archived: false, IsInventory: true,
        TradePrice: 100, Group: { ID: 1, Name: "Williams AV", ParentGroup: null }, SearchTerm: "", UOM: { ID: 1, Name: "Each" }, CustomFields: [], Vendors: vendors,
    };
}
const AMBER = { Vendor: { ID: 9, Name: "Amber Technology" }, VendorPartNo: "WR-1", Default: true, NettPrice: 100 };
const OTHER = { Vendor: { ID: 19, Name: "AVA Distribution" }, VendorPartNo: "WR1", Default: false, NettPrice: 110 };

test("taking off the default supplier hands default and cost to the other, then takes it off and logs it", async () => {
    const simpro = fakeSimpro({ items: [supplied([AMBER, OTHER])] });
    const db = fakeData([]);
    const plan = await planSupplierRemoval(simpro.client, { removeVendor: { catalogId: 300, vendorId: 9 } }, PERSON, SECRET, NOW);
    assert.equal(plan.newDefault?.name, "AVA Distribution");
    assert.deepEqual(simpro.writes, [], "planning writes nothing");
    const applied = await applyCatalogueItem(simpro.client, db.data, plan.planToken, PERSON, SECRET, NOW);
    assert.equal(applied.outcome, "vendor_removed");
    assert.deepEqual(simpro.writes, ["PATCH catalogs/300", "PATCH catalogs/300/vendors/19", "DELETE catalogs/300/vendors/9"]);
    const after = simpro.items[0];
    assert.equal(after.TradePrice, 110);
    assert.deepEqual(after.Vendors.map((v: Raw) => [v.Vendor.ID, v.Default]), [[19, true]]);
    assert.equal(db.started[0].simproVendorId, 9);
    assert.equal(db.finished[0].outcome, "vendor_removed");
});

test("supplier removal refuses without writing when the item's suppliers changed after planning", async () => {
    const simpro = fakeSimpro({ items: [supplied([AMBER, OTHER])] });
    const db = fakeData([]);
    const plan = await planSupplierRemoval(simpro.client, { removeVendor: { catalogId: 300, vendorId: 19 } }, PERSON, SECRET, NOW);
    simpro.items[0].Vendors[1].NettPrice = 120;
    await assert.rejects(applyCatalogueItem(simpro.client, db.data, plan.planToken, PERSON, SECRET, NOW), /suppliers changed/);
    assert.deepEqual(simpro.writes, []);
    assert.equal(db.started.length, 0);
});

test("supplier removal is refused for a missing item or a supplier not on it", async () => {
    const simpro = fakeSimpro({ items: [supplied([AMBER])] });
    await assert.rejects(planSupplierRemoval(simpro.client, { removeVendor: { catalogId: 999, vendorId: 9 } }, PERSON, SECRET, NOW), /doesn't exist/);
    await assert.rejects(planSupplierRemoval(simpro.client, { removeVendor: { catalogId: 300, vendorId: 19 } }, PERSON, SECRET, NOW), /isn't a supplier/);
});

test("a one-off can be given a unit, which is sent on create", async () => {
    const simpro = fakeSimpro();
    const db = fakeData([]);
    const plan = await planCatalogueItem(simpro.client, db.data,
        { oneOff: { brand: "Acme", mpn: "CABLE-1", description: "speaker cable" }, unit: "Metre" }, PERSON, SECRET, NOW);
    assert.equal(plan.result.Unit, "Metre");
    await applyCatalogueItem(simpro.client, db.data, plan.planToken!, PERSON, SECRET, NOW);
    assert.equal(simpro.items[0].UOM, 3);
});

test("the plan shows an existing item's unit, and a chosen unit replaces it", async () => {
    const existing = {
        ID: 128665, PartNo: "AXM761", Name: "Netgear • AXM761 • 10GBASE-SR SFP+ TRANSCEIVER", Manufacturer: "Netgear", Archived: false,
        IsInventory: true, TradePrice: 175.5, Group: { ID: 760, Name: "Netgear", ParentGroup: null }, SearchTerm: "", UOM: { ID: 3, Name: "Metre" },
        Vendors: [{ Vendor: { ID: 12, Name: "ABA" }, VendorPartNo: "AXM761", Default: true, NettPrice: 175.5 }],
        CustomFields: [{ CustomField: { ID: 38, Name: "Price Verified", Type: "Date" }, Value: "2026-12-01" }],
    };
    const plan = await planCatalogueItem(fakeSimpro({ items: [existing] }).client, fakeData().data, { supplierProductId: 77, unit: "Each" }, PERSON, SECRET, NOW);
    assert.equal(plan.currentUnit, "Metre");
    assert.equal(plan.result.Unit, "Each");
    assert.deepEqual(plan.steps.map((s) => s.step), ["Update item #128665: UOM"]);
});
