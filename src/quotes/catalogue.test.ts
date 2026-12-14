import assert from "node:assert/strict";
import { test } from "node:test";
import { SimproClient } from "../simpro/client.ts";
import { normaliseCatalogueItem, searchCatalogue } from "./catalogue.ts";

// Shaped like a live Simpro response, including its padded and blank text.
const ROW = {
    ID: 122352,
    PartNo: "HG50U800FAWXXY",
    Name: "Samsung • HG50U800FAWXXY • 50\" 4K UHD HOSPITALITY TV",
    Manufacturer: "Samsung",
    Group: { ID: 590, Name: "Samsung", ParentGroup: null },
    Notes: "",
    VendorDescription: "",
    TradePriceEx: 807.15,
    Archived: false,
    UOM: { ID: 1, Name: "Each" },
    Vendors: [
        { Vendor: { ID: 58, Name: "Quantum Sphere Pty Ltd" }, VendorPartNo: "HG50U800FAWXXY", Default: true, NettPriceEx: 807.15 },
        { Vendor: { ID: 117, Name: "Amazon Commercial Services Pty Ltd " }, VendorPartNo: "", Default: false, NettPriceEx: 754.35 },
    ],
};

test("catalogue items carry manufacturer, group and suppliers", () => {
    assert.deepEqual(normaliseCatalogueItem(ROW), {
        catalogId: 122352,
        partNo: "HG50U800FAWXXY",
        name: "Samsung • HG50U800FAWXXY • 50\" 4K UHD HOSPITALITY TV",
        manufacturer: "Samsung",
        group: "Samsung",
        subgroup: null,
        notes: null,
        supplierDescription: null,
        tradePriceEx: 807.15,
        unit: "Each",
        archived: false,
        suppliers: [
            { supplierId: 58, name: "Quantum Sphere Pty Ltd", partNo: "HG50U800FAWXXY", nettPriceEx: 807.15, default: true },
            { supplierId: 117, name: "Amazon Commercial Services Pty Ltd", partNo: null, nettPriceEx: 754.35, default: false },
        ],
    });
});

test("a group with a parent is reported as a subgroup", () => {
    const item = normaliseCatalogueItem({ ...ROW, Group: { ID: 2, Name: "HDMI", ParentGroup: { ID: 1, Name: "Cables" } } });
    assert.equal(item.group, "Cables");
    assert.equal(item.subgroup, "HDMI");
});

test("items with no group, manufacturer or suppliers still read", () => {
    const item = normaliseCatalogueItem({ ID: 1, Name: "Plate", Manufacturer: "", Group: null });
    assert.equal(item.manufacturer, null);
    assert.equal(item.group, null);
    assert.deepEqual(item.suppliers, []);
    assert.equal(item.unit, null);
});

test("active and archived searches ask Simpro for one or the other", async () => {
    const asked: (string | null)[] = [];
    const client = new SimproClient({ baseUrl: "https://x.simprosuite.com", companyId: 0, token: "t" }, (async (url: URL) => {
        asked.push(url.searchParams.get("Archived"));
        assert.match(url.searchParams.get("columns") ?? "", /Vendors/);
        return new Response(JSON.stringify([{ ...ROW, Archived: url.searchParams.get("Archived") === "true" }]));
    }) as unknown as typeof fetch);
    assert.equal((await searchCatalogue(client, "tv", 5, false))[0].archived, false);
    assert.equal((await searchCatalogue(client, "tv", 5, true))[0].archived, true);
    assert.deepEqual(asked, ["false", "true"]);
});
