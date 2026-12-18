import assert from "node:assert/strict";
import test from "node:test";
import { NEW_GROUP_ID, PushBlocked, catalogueName, planVendorRemoval, chooseMatch, cleanSearchTerm, codePattern, planPush, realCode, sameBrand, type PushProduct, type SimproGroup, type SimproItem } from "./plan.ts";

const TODAY = "2026-12-10";
const UNITS = [{ ID: 1, Name: "Each" }, { ID: 35, Name: "Length" }, { ID: 3, Name: "Metre" }, { ID: 2, Name: "Pair" }];
const product: PushProduct = {
    brand: "Netgear", mpn: "AXM761", sku: "AXM761", description: "Netgear 10GBASE-SR SFP+ transceiver",
    price: 175.5, isActive: true, vendorId: 12, vendorName: "Audio Brands",
};
const NAME = "Netgear • AXM761 • NETGEAR 10GBASE-SR SFP+ TRANSCEIVER";
const group: SimproGroup = { ID: 760, Name: "Netgear", ParentGroup: null, Archived: false };

function item(overrides: Partial<SimproItem> = {}): SimproItem {
    return {
        ID: 128665, PartNo: "AXM761", Name: NAME, Manufacturer: "Netgear", Archived: false, IsInventory: true,
        TradePrice: 175.5, Group: { ID: 760, Name: "Netgear", ParentGroup: null },
        Vendors: [{ Vendor: { ID: 12, Name: "Audio Brands Australia" }, VendorPartNo: "AXM761", Default: true, NettPrice: 175.5 }],
        CustomFields: [{ CustomField: { ID: 38, Name: "Price Verified", Type: "Date" }, Value: null }],
        UOM: { ID: 1, Name: "Each" },
        ...overrides,
    };
}

function plan(byPartNo: SimproItem[], byVendorPart: SimproItem[] = [], groups = [group], p = product) {
    return planPush({ product: p, byPartNo, byVendorPart, groups, priceVerifiedFieldId: 38, today: TODAY, units: UNITS });
}

test("formats the catalogue name", () => {
    assert.equal(catalogueName({ brand: " Netgear ", mpn: "AXM761", description: "a • b | c" }), "Netgear • AXM761 • A B C");
});

test("creates a missing item with group, default vendor and price verified", () => {
    const result = plan([], [], []);
    assert.equal(result.outcome, "created");
    assert.deepEqual(result.steps.map((s) => s.kind), ["create_group", "create_item", "add_vendor", "set_custom_field"]);
    const create = result.steps[1];
    assert.equal(create.kind === "create_item" && create.body.Group, NEW_GROUP_ID);
    assert.equal(create.kind === "create_item" && create.body.Name, NAME);
    const vendor = result.steps[2];
    assert.deepEqual(vendor.kind === "add_vendor" && vendor.body, { Vendor: 12, VendorPartNo: "AXM761", NettPrice: 175.5, Default: true });
});

test("an up-to-date item needs nothing", () => {
    const result = plan([item()]);
    assert.equal(result.outcome, "unchanged");
    assert.equal(result.steps.length, 0);
});

test("a new price on the default vendor updates TradePrice, vendor price and price verified", () => {
    const result = plan([item({ TradePrice: 150, Vendors: [{ Vendor: { ID: 12, Name: "ABA" }, VendorPartNo: "AXM761", Default: true, NettPrice: 150 }] })]);
    assert.equal(result.outcome, "updated");
    assert.deepEqual(result.steps.map((s) => s.kind), ["update_item", "update_vendor", "set_custom_field"]);
    const update = result.steps[0];
    assert.deepEqual(update.kind === "update_item" && update.body, { TradePrice: 175.5 });
});

test("an archived item is unarchived and its details restored", () => {
    const result = plan([item({ Archived: true, PartNo: "AXM761", Name: "old name", Manufacturer: "NETGEAR" })]);
    const update = result.steps.find((s) => s.kind === "update_item");
    assert.ok(update && update.kind === "update_item");
    assert.deepEqual(update.body, { Name: NAME, Manufacturer: "Netgear", Archived: false });
});

test("another supplier's item gets this vendor added without changing default or TradePrice", () => {
    const other = item({ TradePrice: 200, Vendors: [{ Vendor: { ID: 72, Name: "TAG" }, VendorPartNo: "AXM761", Default: true, NettPrice: 200 }] });
    const result = plan([other]);
    assert.equal(result.outcome, "vendor_added");
    assert.deepEqual(result.steps.map((s) => s.kind), ["add_vendor", "set_custom_field"]);
    const add = result.steps[0];
    assert.deepEqual(add.kind === "add_vendor" && add.body, { Vendor: 12, VendorPartNo: "AXM761", NettPrice: 175.5, Default: false });
});

test("TradePrice is corrected to the default vendor's price even when another supplier is default", () => {
    const other = item({ TradePrice: 150, Vendors: [{ Vendor: { ID: 72, Name: "TAG" }, VendorPartNo: "AXM761", Default: true, NettPrice: 200 }] });
    const update = plan([other]).steps.find((s) => s.kind === "update_item");
    assert.deepEqual(update && update.kind === "update_item" && update.body, { TradePrice: 200 });
});

test("with vendors but no default, this supplier becomes the default", () => {
    const noDefault = item({ TradePrice: 200, Vendors: [{ Vendor: { ID: 72, Name: "TAG" }, VendorPartNo: "AXM761", Default: false, NettPrice: 200 }] });
    const result = plan([noDefault]);
    const add = result.steps.find((s) => s.kind === "add_vendor");
    assert.equal(add && add.kind === "add_vendor" && add.body.Default, true);
    const update = result.steps.find((s) => s.kind === "update_item");
    assert.deepEqual(update && update.kind === "update_item" && update.body, { TradePrice: 175.5 });
});

test("removes a duplicate vendor for the same supplier after adding the real one", () => {
    const nas = { ...product, vendorId: 50, vendorName: "NAS", vendorAliasIds: [210] };
    const stray = item({ Vendors: [{ Vendor: { ID: 210, Name: "NAS Australia" }, VendorPartNo: "AXM761", Default: true, NettPrice: 175.5 }] });
    const result = plan([stray], [], [group], nas);
    assert.deepEqual(result.steps.map((s) => s.kind), ["add_vendor", "remove_vendor", "set_custom_field"]);
    const add = result.steps[0];
    assert.equal(add.kind === "add_vendor" && add.body.Default, true);
    const remove = result.steps[1];
    assert.equal(remove.kind === "remove_vendor" && remove.vendorId, 210);
});

test("a duplicate vendor being removed doesn't get its price re-sent", () => {
    const nas = { ...product, vendorId: 50, vendorName: "NAS", vendorAliasIds: [210] };
    const stray = item({ TradePrice: 150, Vendors: [{ Vendor: { ID: 210, Name: "NAS Australia" }, VendorPartNo: "AXM761", Default: true, NettPrice: 150 }] });
    const result = plan([stray], [], [group], nas);
    assert.equal(result.steps.some((s) => s.kind === "update_vendor" && s.vendorId === 210), false);
    assert.ok(result.steps.some((s) => s.kind === "remove_vendor" && s.vendorId === 210));
});

test("a non-default vendor's price is updated without touching TradePrice", () => {
    const both = item({
        TradePrice: 200,
        Vendors: [
            { Vendor: { ID: 72, Name: "TAG" }, VendorPartNo: "AXM761", Default: true, NettPrice: 200 },
            { Vendor: { ID: 12, Name: "ABA" }, VendorPartNo: "AXM761", Default: false, NettPrice: 160 },
        ],
    });
    const result = plan([both]);
    assert.equal(result.steps.some((s) => s.kind === "update_item"), false);
    const vendor = result.steps.find((s) => s.kind === "update_vendor");
    assert.deepEqual(vendor && vendor.kind === "update_vendor" && vendor.body, { NettPrice: 175.5 });
});

test("falls back to the supplier part number when the part number doesn't match", () => {
    const eol = item({ ID: 40575, PartNo: "***DO-NOT-USE***", Archived: true });
    const result = plan([], [eol]);
    assert.equal(result.matchedBy, "vendor_part_no");
    assert.equal(result.catalogId, 40575);
    const update = result.steps.find((s) => s.kind === "update_item");
    assert.ok(update && update.kind === "update_item");
    assert.equal(update.body.PartNo, "AXM761");
    assert.equal(update.body.Archived, false);
});

test("ignores another brand's item that only shares a supplier part number under another vendor", () => {
    const stranger = item({ ID: 1, PartNo: "X1", Name: "Shure • X1 • MIC", Manufacturer: "Shure", Vendors: [{ Vendor: { ID: 99, Name: "Other" }, VendorPartNo: "AXM761", Default: true, NettPrice: 1 }] });
    const result = plan([], [stranger]);
    assert.equal(result.outcome, "created");
    assert.equal(result.warnings.length, 1);
});

test("prefers the active item when a part number is duplicated and archives other active copies", () => {
    const archived = item({ ID: 5, Archived: true });
    const active = item({ ID: 6, DateModified: "2026-12-01" });
    const copy = item({ ID: 7, DateModified: "2026-01-01" });
    const result = plan([archived, active, copy]);
    assert.equal(result.catalogId, 6);
    const archives = result.steps.filter((s) => s.kind === "archive_duplicate");
    assert.deepEqual(archives.map((s) => s.kind === "archive_duplicate" && s.catalogId), [7]);
    assert.equal(result.outcome, "updated");
});

test("moves an item into the brand group", () => {
    const update = plan([item({ Group: { ID: 1, Name: "Misc", ParentGroup: null } })]).steps.find((s) => s.kind === "update_item");
    assert.ok(update && update.kind === "update_item");
    assert.equal(update.body.Group, 760);
});

test("creates a new group when the brand's only group is archived", () => {
    const result = plan([item({ Group: { ID: 1, Name: "Misc", ParentGroup: null } })], [], [{ ...group, Archived: true }]);
    assert.equal(result.steps[0].kind, "create_group");
    const update = result.steps.find((s) => s.kind === "update_item");
    assert.ok(update && update.kind === "update_item");
    assert.equal(update.body.Group, NEW_GROUP_ID);
});

test("keeps an item in a subgroup under its brand group", () => {
    const result = plan([item({ Group: { ID: 42, Name: "Switches", ParentGroup: { ID: 760, Name: "Netgear" } } })], [], [group]);
    assert.equal(result.outcome, "unchanged");
});

test("blocks items without a price, brand or linked vendor", () => {
    assert.throws(() => plan([], [], [], { ...product, price: null }), PushBlocked);
    assert.throws(() => plan([], [], [], { ...product, brand: " " }), PushBlocked);
    assert.throws(() => plan([], [], [], { ...product, vendorId: null }), PushBlocked);
});

test("never updates another brand's item that shares a part number", () => {
    const rode = item({ ID: 97959, PartNo: "DS2", Name: "RODE • DS2 • DESKTOP ARM", Manufacturer: "RODE", Vendors: [{ Vendor: { ID: 263, Name: "RODE" }, VendorPartNo: "DS2", Default: true, NettPrice: 107 }] });
    const result = plan([rode], [rode], [], { ...product, brand: "dB Technologies", mpn: "DS-2", sku: "DS-2", vendorId: 50 });
    assert.equal(result.outcome, "created");
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0], /another brand \(RODE\)/);
});

test("matches a part number written with different punctuation for the same brand", () => {
    const result = plan([item({ PartNo: "AXM-761" })]);
    assert.equal(result.catalogId, 128665);
    const update = result.steps.find((s) => s.kind === "update_item");
    assert.ok(update && update.kind === "update_item");
    assert.equal(update.body.PartNo, "AXM761");
});

test("accepts an exact part number on an item with no brand recorded", () => {
    const bare = item({ Manufacturer: "", Name: "Conferencing audio bar", Vendors: [] });
    assert.equal(plan([bare]).catalogId, 128665);
});

test("re-sends every vendor price after a cost change, since Simpro rescales them", () => {
    const two = item({
        TradePrice: 42,
        Vendors: [
            { Vendor: { ID: 12, Name: "ABA" }, VendorPartNo: "AXM761", Default: false, NettPrice: 40 },
            { Vendor: { ID: 33, Name: "Dicker Data" }, VendorPartNo: "AXM761", Default: true, NettPrice: 45 },
        ],
    });
    const result = plan([two]);
    assert.deepEqual(result.steps.map((s) => s.kind), ["update_item", "update_vendor", "update_vendor", "set_custom_field"]);
    const [update, ours, keep] = result.steps;
    assert.deepEqual(update.kind === "update_item" && update.body, { TradePrice: 45 });
    assert.deepEqual(ours.kind === "update_vendor" && [ours.vendorId, ours.body], [12, { NettPrice: 175.5 }]);
    assert.deepEqual(keep.kind === "update_vendor" && [keep.vendorId, keep.body], [33, { NettPrice: 45 }]);
});

test("restores an item whose part number was overwritten with ***EOL***, found by the MPN in its name", () => {
    const eol = item({ ID: 15926, PartNo: "***EOL***", Archived: true, Vendors: [] });
    const result = planPush({ product, byPartNo: [], byVendorPart: [], byName: [eol], groups: [group], priceVerifiedFieldId: 38, today: TODAY, units: UNITS });
    assert.equal(result.matchedBy, "name_mpn");
    assert.equal(result.catalogId, 15926);
    const update = result.steps.find((s) => s.kind === "update_item");
    assert.ok(update && update.kind === "update_item");
    assert.equal(update.body.PartNo, "AXM761");
    assert.equal(update.body.Archived, false);
});

test("a name match needs the same brand", () => {
    const other = item({ ID: 1, PartNo: "***EOL***", Name: "Shure • AXM761 • SOMETHING", Manufacturer: "Shure", Archived: true });
    const result = planPush({ product, byPartNo: [], byVendorPart: [], byName: [other], groups: [group], today: TODAY, units: UNITS });
    assert.equal(result.outcome, "created");
});

test("matches brand groups ignoring punctuation", () => {
    const qsys = { ...product, brand: "Q-SYS" };
    const result = plan([item({ Name: "Q-SYS • AXM761 • NETGEAR 10GBASE-SR SFP+ TRANSCEIVER", Manufacturer: "Q-SYS", Group: { ID: 1, Name: "Misc", ParentGroup: null } })], [],
        [{ ID: 593, Name: "QSYS", ParentGroup: null, Archived: false }], qsys);
    const update = result.steps.find((s) => s.kind === "update_item");
    assert.equal(update && update.kind === "update_item" && update.body.Group, 593);
});

test("reads the brand from older 'PARTNO - Brand • desc' names", () => {
    const old = item({ ID: 97235, PartNo: "AXM761", Manufacturer: "", Name: "AXM761 - Netgear • OLD STYLE NAME", Archived: true, Vendors: [] });
    assert.equal(plan([old]).catalogId, 97235);
});

test("a $0 default vendor (zeroed at EOL) hands default and cost to this supplier", () => {
    const zeroed = item({ TradePrice: 0, Archived: true, Vendors: [{ Vendor: { ID: 72, Name: "TAG" }, VendorPartNo: "AXM761", Default: true, NettPrice: 0 }] });
    const result = plan([zeroed]);
    const update = result.steps.find((s) => s.kind === "update_item");
    assert.ok(update && update.kind === "update_item");
    assert.equal(update.body.TradePrice, 175.5);
    const add = result.steps.find((s) => s.kind === "add_vendor");
    assert.equal(add && add.kind === "add_vendor" && add.body.Default, true);
});

test("clears EOL markers from search terms", () => {
    assert.equal(cleanSearchTerm(" U120:1 ***EOL***  U120-1"), "U120:1 U120-1");
    assert.equal(cleanSearchTerm(" VM-214DT EOL - VM-214DT "), "VM-214DT VM-214DT");
    assert.equal(cleanSearchTerm("***EOL***"), "");
    assert.equal(cleanSearchTerm("bracket"), "bracket");
    const update = plan([item({ SearchTerm: "AXM761 ***EOL***" })]).steps.find((s) => s.kind === "update_item");
    assert.deepEqual(update && update.kind === "update_item" && update.body, { SearchTerm: "AXM761" });
});

test("matches items named with an alias spelling of the brand", () => {
    const old = item({ ID: 127327, PartNo: "AXM761", Manufacturer: "", Name: "Racktech • AXM761 • RACK", Archived: true, Vendors: [] });
    const rack = { ...product, brand: "Rack Technology" };
    assert.equal(plan([old], [], [], rack).outcome, "created");
    assert.equal(plan([old], [], [], { ...rack, brandAliases: ["racktech", "racktechnology"] }).catalogId, 127327);
});

test("a '+' model is a different product", () => {
    const sq5 = item({ ID: 35043, PartNo: "SQ-5", Name: "Netgear • SQ-5 • OLD MIXER" });
    assert.equal(plan([sq5], [], [group], { ...product, mpn: "SQ5+", sku: "SQ5+" }).outcome, "created");
});

test("builds wildcard patterns from code runs", () => {
    assert.equal(codePattern("DS-2"), "DS%2");
    assert.equal(codePattern("AXM761"), "AXM761");
    assert.equal(codePattern("920-00131-00004"), "920%00131%00004");
    assert.equal(codePattern(" , "), null);
});

// ---------- one-offs from the description formatter, favourites, inventory ----------

const tender: SimproGroup = { ID: 2208, Name: "Tender Items", ParentGroup: null, Archived: false };
const oneOffProduct: PushProduct = { brand: "Amphenol", mpn: "AC3FDZB", sku: null, description: "3 pin XLR female chassis mount black",
    price: null, isActive: true, vendorId: null, vendorName: "" };
function planOneOff(existing: SimproItem[] = [], p: PushProduct = oneOffProduct, tenderGroup: SimproGroup | null = tender) {
    return planPush({ product: p, byPartNo: existing, byVendorPart: [], groups: [], priceVerifiedFieldId: 38, today: TODAY, units: UNITS, oneOff: { tenderGroup } });
}

test("a one-off is created in Tender Items as an inventory item, with no supplier or price needed", () => {
    const result = planOneOff();
    assert.equal(result.outcome, "created");
    assert.deepEqual(result.steps.map((s) => s.kind), ["create_item"]);
    const create = result.steps[0];
    assert.deepEqual(create.kind === "create_item" && create.body, {
        PartNo: "AC3FDZB", Name: "Amphenol • AC3FDZB • 3 PIN XLR FEMALE CHASSIS MOUNT BLACK", Manufacturer: "Amphenol", Group: 2208, IsInventory: true, UOM: 1,
    });
    assert.equal(result.desired.Unit, "Each");
    assert.equal(result.desired.GroupName, "Tender Items");
});

test("a one-off creates the Tender Items group when it doesn't exist", () => {
    const result = planOneOff([], oneOffProduct, null);
    assert.deepEqual(result.steps.map((s) => s.kind), ["create_group", "create_item"]);
    const create = result.steps[1];
    assert.equal(create.kind === "create_item" && create.body.Group, NEW_GROUP_ID);
});

test("a one-off with a supplier and price adds the supplier, cost and price verified", () => {
    const result = planOneOff([], { ...oneOffProduct, vendorId: 8, vendorName: "Altronics", price: 12.5 });
    assert.deepEqual(result.steps.map((s) => s.kind), ["create_item", "add_vendor", "set_custom_field"]);
    const create = result.steps[0];
    assert.equal(create.kind === "create_item" && create.body.TradePrice, 12.5);
});

test("a one-off with a supplier but no price is blocked", () => {
    assert.throws(() => planOneOff([], { ...oneOffProduct, vendorId: 8, vendorName: "Altronics" }), PushBlocked);
});

test("a one-off matching an existing item keeps its group and prices, and unarchives it", () => {
    const old = item({ ID: 500, PartNo: "AC3FDZB", Name: "old", Manufacturer: "Amphenol", Archived: true, IsInventory: false,
        Group: { ID: 77, Name: "Connectors", ParentGroup: null }, TradePrice: 9 });
    const result = planOneOff([old]);
    assert.equal(result.catalogId, 500);
    assert.deepEqual(result.steps.map((s) => s.kind), ["update_item"]);
    const update = result.steps[0];
    assert.deepEqual(update.kind === "update_item" && update.body, {
        Name: "Amphenol • AC3FDZB • 3 PIN XLR FEMALE CHASSIS MOUNT BLACK", Archived: false, IsInventory: true,
    });
});

test("updates never clear a favourite, and a favourite duplicate passes it to the kept item", () => {
    const keep = item({ ID: 6, DateModified: "2026-12-01", IsFavorite: false });
    const favCopy = item({ ID: 7, DateModified: "2026-01-01", IsFavorite: true });
    const update = plan([keep, favCopy]).steps.find((s) => s.kind === "update_item");
    assert.equal(update && update.kind === "update_item" && update.body.IsFavorite, true);
    for (const r of [plan([item({ IsFavorite: true, TradePrice: 1 })]), planOneOff([item({ PartNo: "AC3FDZB", IsFavorite: true })])]) {
        for (const s of r.steps) assert.ok(!("body" in s) || (s.body as Record<string, unknown>).IsFavorite !== false);
    }
});

test("every created item is an inventory item and existing items get it ticked", () => {
    const created = plan([], [], []).steps.find((s) => s.kind === "create_item");
    assert.equal(created && created.kind === "create_item" && created.body.IsInventory, true);
    const update = plan([item({ IsInventory: false })]).steps.find((s) => s.kind === "update_item");
    assert.equal(update && update.kind === "update_item" && update.body.IsInventory, true);
});

// ---------- review fixes ----------

test("code patterns keep a wildcard where punctuation was stripped at either end", () => {
    assert.equal(codePattern("SQ5+"), "SQ5%");
    assert.equal(codePattern("CS-T10-WM-L-K9="), "CS%T10%WM%L%K9%");
    assert.equal(codePattern("(W)PRG"), "%W%PRG");
    assert.equal(codePattern("AXM761"), "AXM761");
});

test("$0 / POA prices are not prices: blocked for supplier pushes and never zero the cost", () => {
    assert.throws(() => plan([item()], [], [group], { ...product, price: 0 }), PushBlocked);
    assert.throws(() => planOneOff([], { ...oneOffProduct, vendorId: 8, vendorName: "Altronics", price: 0 }), PushBlocked);
    const create = planOneOff([], { ...oneOffProduct, price: 0 }).steps.find((s) => s.kind === "create_item");
    assert.equal(create && create.kind === "create_item" && "TradePrice" in create.body, false);
});

test("with no MPN the supplier SKU is matched and used in the name", () => {
    const skuOnly = { ...product, mpn: null, sku: "AXM761" };
    assert.equal(plan([item()], [], [group], skuOnly).catalogId, 128665);
    assert.equal(catalogueName({ brand: "Netgear", mpn: null, sku: "AXM761", description: "x" }), "Netgear • AXM761 • X");
});

test("placeholder MPNs (N/A, TBA, NONE) are not codes", () => {
    assert.equal(realCode("N/A"), null);
    assert.equal(realCode(" tba "), null);
    assert.equal(realCode("AXM761"), "AXM761");
    const placeholder = item({ ID: 9, PartNo: "N/A" });
    const result = plan([placeholder], [], [group], { ...product, mpn: "N/A", sku: "AXM761" });
    assert.equal(result.desired.PartNo, "AXM761");
    assert.throws(() => plan([], [], [group], { ...product, mpn: "TBA", sku: "none" }), PushBlocked);
});

test("Price Verified is only stamped when a current price is written", () => {
    const renameOnly = plan([item({ Name: "old name" })]);
    assert.equal(renameOnly.steps.some((s) => s.kind === "set_custom_field"), false);
    const inactive = plan([item({ TradePrice: 1, Vendors: [{ Vendor: { ID: 12, Name: "ABA" }, VendorPartNo: "AXM761", Default: true, NettPrice: 1 }] })], [], [group], { ...product, isActive: false });
    assert.equal(inactive.steps.some((s) => s.kind === "set_custom_field"), false);
    const priced = plan([item({ TradePrice: 1, Vendors: [{ Vendor: { ID: 12, Name: "ABA" }, VendorPartNo: "AXM761", Default: true, NettPrice: 1 }] })]);
    assert.equal(priced.steps.some((s) => s.kind === "set_custom_field"), true);
});

test("records with null name, part number or vendors don't break planning", () => {
    const broken = { ...item(), Name: null, PartNo: null, Vendors: null } as unknown as SimproItem;
    assert.doesNotThrow(() => plan([broken], [broken], [group]));
});

test("a one-off's typed price isn't shown as applied when it won't be", () => {
    const existing = item({ PartNo: "AC3FDZB", Manufacturer: "Amphenol", Name: "Amphenol • AC3FDZB • X" });
    assert.equal(planOneOff([existing], { ...oneOffProduct, price: 12 }).desired.price, null);
    assert.equal(planOneOff([], { ...oneOffProduct, price: 12 }).desired.price, 12);
});

test("an item in an archived subgroup of its brand is moved to the brand group", () => {
    const groups: SimproGroup[] = [group, { ID: 42, Name: "Switches", ParentGroup: { ID: 760, Name: "Netgear" }, Archived: true }];
    const update = plan([item({ Group: { ID: 42, Name: "Switches", ParentGroup: { ID: 760, Name: "Netgear" } } })], [], groups).steps.find((s) => s.kind === "update_item");
    assert.equal(update && update.kind === "update_item" && update.body.Group, 760);
});

test("the pre-create re-check doesn't count another brand's item sharing the code", () => {
    const rode = item({ ID: 97959, PartNo: "DS2", Name: "RODE • DS2 • DESKTOP ARM", Manufacturer: "RODE", Vendors: [] });
    const dbTech = { ...product, brand: "dB Technologies", mpn: "DS-2", sku: "DS-2", vendorId: 50 };
    assert.equal(chooseMatch(dbTech, [rode], []).item, null);
    assert.equal(sameBrand(rode, dbTech), false);
    const sameMaker = item({ ID: 1, PartNo: "DS2", Name: "dB Technologies • DS2 • POLE MOUNT", Manufacturer: "dB Technologies" });
    assert.equal(chooseMatch(dbTech, [rode, sameMaker], []).item?.ID, 1);
});

test("warnings name a one-off's code, never 'null'", () => {
    const other = item({ ID: 3, PartNo: "X", Name: "Shure • X • MIC", Manufacturer: "Shure",
        Vendors: [{ Vendor: { ID: 99, Name: "Other" }, VendorPartNo: "AC3FDZB", Default: true, NettPrice: 1 }] });
    const { warnings } = chooseMatch(oneOffProduct, [], [other]);
    assert.ok(warnings.length && warnings.every((w) => !w.includes("null")));
    assert.match(warnings[0], /AC3FDZB/);
});

test("a sub-cent price that rounds to $0.00 is not a price", () => {
    assert.throws(() => plan([item()], [], [group], { ...product, price: 0.001 }), PushBlocked);
    assert.throws(() => planOneOff([], { ...oneOffProduct, vendorId: 8, vendorName: "Altronics", price: 0.004 }), PushBlocked);
    assert.equal(plan([], [], [group], { ...product, price: 0.005 }).desired.price, 0.01);
});

test("new items get the Each unit unless another is asked for", () => {
    const created = plan([], [], [group]).steps.find((s) => s.kind === "create_item");
    assert.equal(created && created.kind === "create_item" && created.body.UOM, 1);
    const metre = plan([], [], [group], { ...product, unit: "metre" }).steps.find((s) => s.kind === "create_item");
    assert.equal(metre && metre.kind === "create_item" && metre.body.UOM, 3);
});

test("an existing item with no unit gets Each, but a unit staff chose is kept", () => {
    const blank = plan([item({ UOM: null })]);
    const update = blank.steps.find((s) => s.kind === "update_item");
    assert.deepEqual(update && update.kind === "update_item" && update.body, { UOM: 1 });
    const pair = plan([item({ UOM: { ID: 2, Name: "Pair" } })]);
    assert.equal(pair.outcome, "unchanged");
    assert.equal(pair.desired.Unit, "Pair");
});

test("an asked-for unit replaces the existing one", () => {
    const result = plan([item({ UOM: { ID: 2, Name: "Pair" } })], [], [group], { ...product, unit: "Each" });
    const update = result.steps.find((s) => s.kind === "update_item");
    assert.deepEqual(update && update.kind === "update_item" && update.body, { UOM: 1 });
    assert.deepEqual(update && update.kind === "update_item" && update.before, { UOM: "Pair" });
});

test("an unknown unit is refused with the units Simpro has", () => {
    assert.throws(() => plan([], [], [group], { ...product, unit: "Box" }), /no unit of measure called "Box".*Each, Length, Metre, Pair/);
});

const ABA = { Vendor: { ID: 12, Name: "Audio Brands" }, VendorPartNo: "AXM761", Default: true, NettPrice: 175.5 };
const TAG = { Vendor: { ID: 72, Name: "TAG" }, VendorPartNo: "AXM-761", Default: false, NettPrice: 160 };
const JANDS = { Vendor: { ID: 40, Name: "Jands" }, VendorPartNo: "AXM761", Default: false, NettPrice: 190 };

test("taking off a supplier that isn't the default only takes it off", () => {
    const result = planVendorRemoval(item({ Vendors: [ABA, TAG] }), 72);
    assert.deepEqual(result.steps.map((s) => s.kind), ["remove_vendor"]);
    assert.equal(result.newDefault, null);
    assert.deepEqual(result.removing, { vendorId: 72, name: "TAG", partNo: "AXM-761", price: 160, wasDefault: false });
});

test("taking off the default makes the only other supplier default, moves the cost and keeps prices", () => {
    const result = planVendorRemoval(item({ Vendors: [ABA, TAG] }), 12);
    assert.deepEqual(result.steps.map((s) => s.kind), ["update_item", "update_vendor", "remove_vendor"]);
    const update = result.steps[0];
    assert.deepEqual(update.kind === "update_item" && update.body, { TradePrice: 160 });
    const vendor = result.steps[1];
    assert.deepEqual(vendor.kind === "update_vendor" && [vendor.vendorId, vendor.body], [72, { NettPrice: 160, Default: true }]);
    assert.equal(result.newDefault?.name, "TAG");
});

test("taking off the default with several others needs a new default chosen", () => {
    const many = item({ Vendors: [ABA, TAG, JANDS] });
    assert.throws(() => planVendorRemoval(many, 12), /Choose which supplier becomes the default.*TAG \(#72\).*Jands \(#40\)/);
    const result = planVendorRemoval(many, 12, 40);
    assert.deepEqual(result.steps.map((s) => s.kind), ["update_item", "update_vendor", "update_vendor", "remove_vendor"]);
    const keep = result.steps[2];
    assert.deepEqual(keep.kind === "update_vendor" && [keep.vendorId, keep.body], [72, { NettPrice: 160 }]);
});

test("the new default must be another priced supplier, and only when the default is taken off", () => {
    assert.throws(() => planVendorRemoval(item({ Vendors: [ABA, TAG] }), 12, 99), /isn't another supplier/);
    assert.throws(() => planVendorRemoval(item({ Vendors: [ABA, { ...TAG, NettPrice: 0 }] }), 12), /has no price/);
    assert.throws(() => planVendorRemoval(item({ Vendors: [ABA, TAG] }), 72, 12), /isn't the default supplier/);
});

test("taking off the only supplier warns that the item will have none", () => {
    const result = planVendorRemoval(item({ Vendors: [ABA] }), 12);
    assert.deepEqual(result.steps.map((s) => s.kind), ["remove_vendor"]);
    assert.ok(result.warnings.some((w) => w.includes("no supplier")));
});

test("a vendor that isn't on the item is refused with the item's suppliers", () => {
    assert.throws(() => planVendorRemoval(item({ Vendors: [ABA, TAG] }), 5), /isn't a supplier.*Audio Brands \(#12\), TAG \(#72\)/);
});
