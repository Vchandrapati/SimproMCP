// Plans how one item is pushed into the Simpro catalogue: a supplier price-file
// item, or a one-off that isn't in the price files. Pure: push.ts fetches the
// Simpro records, this decides what to change, and apply sends the steps.
// Ported from CAVInternalTools (apps/web/src/lib/simpro-catalog-plan.ts), plus
// planVendorRemoval for taking a chosen supplier off an item.

export type PushProduct = {
    brand: string | null;
    mpn: string | null;
    sku: string | null;
    description: string | null;
    price: number | null;
    isActive: boolean;
    vendorId: number | null;
    vendorName: string;
    /** Duplicate Simpro vendors for this same supplier; their links are removed from the item. */
    vendorAliasIds?: number[];
    /** Other spellings of this brand (brand_alias keys mapped to it), e.g. "dante" for Audinate. */
    brandAliases?: string[];
    /**
     * Unit of measure by name (Each, Pair, Metre, Length). When given it is applied even to an
     * existing item; when not, new items and items with no unit get Each.
     */
    unit?: string | null;
};

export type SimproVendorLink = {
    Vendor: { ID: number; Name: string } | null;
    VendorPartNo: string | null;
    Default: boolean;
    NettPrice: number | null;
};

export type SimproCustomField = {
    CustomField: { ID: number; Name: string; Type: string };
    Value: string | null;
};

export type SimproGroupRef = { ID: number; Name: string; ParentGroup: { ID: number; Name: string } | null };

export type SimproItem = {
    ID: number;
    PartNo: string;
    Name: string;
    Manufacturer: string | null;
    Archived: boolean;
    IsInventory: boolean;
    IsFavorite?: boolean;
    TradePrice: number | null;
    Group: SimproGroupRef | null;
    Vendors: SimproVendorLink[];
    CustomFields?: SimproCustomField[];
    SearchTerm?: string | null;
    UOM?: { ID: number; Name: string } | null;
    DateModified?: string | null;
};

export type SimproUnit = { ID: number; Name: string };

/** The unit an item gets when none is asked for. */
export const DEFAULT_UNIT = "Each";

export type SimproGroup = { ID: number; Name: string; ParentGroup: { ID: number; Name: string } | null; Archived: boolean };

/** One change sent to Simpro. `before` holds the values it replaces, for the log and the preview. */
export type PushStep =
    | { kind: "create_group"; body: { Name: string }; label: string }
    | { kind: "create_item"; body: Record<string, unknown>; label: string }
    | { kind: "update_item"; catalogId: number; body: Record<string, unknown>; before: Record<string, unknown>; label: string }
    | { kind: "add_vendor"; body: Record<string, unknown>; label: string }
    | { kind: "update_vendor"; vendorId: number; body: Record<string, unknown>; before: Record<string, unknown>; label: string }
    | { kind: "archive_duplicate"; catalogId: number; body: { Archived: true }; before: Record<string, unknown>; label: string }
    | { kind: "set_custom_field"; fieldId: number; body: { Value: string }; before: { Value: string | null }; label: string }
    | { kind: "remove_vendor"; vendorId: number; before: Record<string, unknown>; label: string };

export type PushOutcome = "created" | "updated" | "vendor_added" | "unchanged";

export type PushPlan = {
    outcome: PushOutcome;
    matchedBy: "part_no" | "vendor_part_no" | "name_mpn" | null;
    catalogId: number | null;
    /** Name of the matched Simpro item as it is now (null when creating). */
    currentName: string | null;
    /** Unit of measure the matched item has now (null when creating or when it has none). */
    currentUnit: string | null;
    desired: { PartNo: string; Name: string; Manufacturer: string; GroupName: string; price: number | null; Unit: string };
    steps: PushStep[];
    warnings: string[];
};

export class PushBlocked extends Error {}

export const PRICE_VERIFIED_FIELD = "Price Verified";
/** Catalogue group one-off items (from the description formatter) are created in. */
export const TENDER_GROUP = "Tender Items";
/** Placeholder in a step body for the group ID a create_group step returns. */
export const NEW_GROUP_ID = "$newGroupId";

/** Search terms without the "***EOL***" / "EOL -" markers left when an item was retired. */
export function cleanSearchTerm(value: string | null | undefined): string {
    const text = String(value ?? "");
    if (!/eol|do-?not-?use/i.test(text)) return text;
    return text
        .replace(/\*+\s*(?:EOL|DO-?NOT-?USE)\s*\*+/gi, " ")
        .replace(/\bEOL\b\s*-?/gi, " ")
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * A code compared ignoring case and punctuation. "+" and "=" are kept: "+"
 * marks a different model (Allen & Heath SQ5+ is not SQ-5) and "=" a Cisco
 * spare sold as its own SKU (CS-T10-WM-L-K9= is priced apart from CS-T10-WM-L-K9).
 */
export function normKey(value: string | null | undefined): string {
    return String(value ?? "").toUpperCase().replace(/[^A-Z0-9+=]/g, "");
}

/** Codes that stand in for "no code" (N/A, TBA, ***EOL*** …); never used to match or as a part number. */
const PLACEHOLDER_CODES = new Set(["", "NA", "NONE", "NULL", "TBA", "TBC", "UNKNOWN", "0", "EOL", "ENDOFLIFE", "DONOTUSE",
    "COPYDONOTUSE", "DISCONTINUED", "OBSOLETE", "ARCHIVED", "DELETED", "NOTSPECIFIED", "POA"]);

/** A real product code, or null for a blank or placeholder code. */
export function realCode(value: string | null | undefined): string | null {
    const text = String(value ?? "").trim();
    return PLACEHOLDER_CODES.has(normKey(text).replace(/[+=]/g, "")) ? null : text;
}

/**
 * Simpro returns null for some fields on old records; treat those as empty so a
 * malformed record can't break planning.
 */
function clean(item: SimproItem): SimproItem {
    return { ...item, Name: item.Name ?? "", PartNo: item.PartNo ?? "", Vendors: item.Vendors ?? [] };
}

function cleanPart(value: string | null | undefined, uppercase = false): string {
    const cleaned = String(value ?? "").replace(/[•|]+/g, " ").replace(/\s+/g, " ").trim();
    return uppercase ? cleaned.toUpperCase() : cleaned;
}

/** The product's code: the MPN, or the supplier SKU when there is no real MPN. */
export function productCode(product: Pick<PushProduct, "mpn" | "sku">): string | null {
    return realCode(product.mpn) ?? realCode(product.sku);
}

/** The standard catalogue description: "Brand • MPN • DESCRIPTION" (SKU in place of a missing MPN). */
export function catalogueName(product: Pick<PushProduct, "brand" | "mpn" | "description"> & { sku?: string | null }): string {
    return [cleanPart(product.brand), cleanPart(productCode({ mpn: product.mpn, sku: product.sku ?? null })), cleanPart(product.description, true)]
        .filter(Boolean)
        .join(" • ");
}

export function samePrice(a: number | null | undefined, b: number | null | undefined): boolean {
    if (a == null || b == null) return a == b;
    return Math.abs(Number(a) - Number(b)) < 0.005;
}

/** The brand and every alias spelling of it (from brand_alias), as match keys. */
function brandKeys(product: Pick<PushProduct, "brand" | "brandAliases">): Set<string> {
    return new Set([product.brand, ...(product.brandAliases ?? [])].map((b) => normKey(b)).filter(Boolean));
}

/**
 * Whether a Simpro item carries this product's brand (Manufacturer, or the brand in a
 * "Brand • MPN • …" / "PARTNO - Brand • …" name), counting alias spellings.
 */
export function sameBrand(rawItem: SimproItem, product: Pick<PushProduct, "brand" | "brandAliases">): boolean {
    const item = clean(rawItem);
    const keys = brandKeys(product);
    if (!keys.size) return false;
    // "Brand • MPN • ..." names carry the brand even where Manufacturer is blank;
    // older items use "PARTNO - Brand • ...".
    const lead = item.Name.split("•")[0];
    return keys.has(normKey(item.Manufacturer)) || keys.has(normKey(lead))
        || (item.Name.includes("•") && lead.split(" - ").some((part) => keys.has(normKey(part))));
}

/**
 * Whether a candidate is the same product rather than another brand's item
 * sharing a code: same brand, already supplied by this vendor, or (for an exact
 * part number only) an item with no brand recorded at all.
 */
function trusted(item: SimproItem, product: PushProduct, exactPart: boolean): boolean {
    if (sameBrand(item, product)) return true;
    const skuKey = normKey(realCode(product.sku) ?? productCode(product));
    if (item.Vendors.some((v) => v.Vendor?.ID === product.vendorId && skuKey && normKey(v.VendorPartNo) === skuKey)) return true;
    return exactPart && !normKey(item.Manufacturer) && !item.Name.includes("•");
}

function score(item: SimproItem, product: PushProduct): number {
    let points = 0;
    if (!item.Archived) points += 4;
    if (sameBrand(item, product)) points += 2;
    if (item.Vendors.some((v) => v.Vendor?.ID === product.vendorId)) points += 1;
    return points;
}

function rank(items: SimproItem[], product: PushProduct): SimproItem[] {
    return [...items].sort((a, b) =>
        score(b, product) - score(a, product)
        || String(b.DateModified ?? "").localeCompare(String(a.DateModified ?? ""))
        || b.ID - a.ID);
}

function describe(item: SimproItem): string {
    return `#${item.ID} ${item.PartNo || "(no part no)"}${item.Archived ? " (archived)" : ""}`;
}

/**
 * The Simpro item this product should update. PartNo = MPN first (ignoring
 * case, spaces and punctuation); failing that, an item listing this supplier
 * part number against one of its vendors; failing that, an item whose
 * "Brand • MPN • …" name carries this brand and MPN (an item retired by
 * overwriting its part number, e.g. "***EOL***"). Another brand's item that
 * only shares the code is never used; it is reported as a warning instead.
 */
export function chooseMatch(product: PushProduct, rawByPartNo: SimproItem[], rawByVendorPart: SimproItem[], rawByName: SimproItem[] = []) {
    const byPartNo = rawByPartNo.map(clean), byVendorPart = rawByVendorPart.map(clean), byName = rawByName.map(clean);
    const warnings: string[] = [];
    const ignored = new Set<number>();
    const ignore = (item: SimproItem, why: string) => {
        if (ignored.has(item.ID)) return;
        ignored.add(item.ID);
        warnings.push(`${describe(item)} ${why} but is another brand (${item.Manufacturer || item.Name.split("•")[0].trim() || "unknown"}), so it was not used.`);
    };

    const code = productCode(product);
    const mpnKey = normKey(code);
    const partHits = byPartNo.filter((item) => mpnKey && normKey(item.PartNo) === mpnKey);
    const exact = (item: SimproItem) => item.PartNo.trim().toUpperCase() === String(code ?? "").trim().toUpperCase();
    const partTrusted = partHits.filter((item) => trusted(item, product, exact(item)));
    for (const item of partHits.filter((hit) => !partTrusted.includes(hit))) ignore(item, `has part number ${item.PartNo}`);
    if (partTrusted.length) {
        const [item, ...others] = rank(partTrusted, product);
        return { item, matchedBy: "part_no" as const, duplicates: others, warnings };
    }

    const skuKey = normKey(realCode(product.sku) ?? code);
    const vendorHits = byVendorPart.filter((item) =>
        skuKey && item.Vendors.some((v) => normKey(v.VendorPartNo) === skuKey));
    const vendorTrusted = vendorHits.filter((item) => trusted(item, product, false));
    for (const item of vendorHits.filter((hit) => !vendorTrusted.includes(hit))) ignore(item, `lists supplier part ${realCode(product.sku) ?? code}`);
    if (vendorTrusted.length) {
        const [item, ...others] = rank(vendorTrusted, product);
        return { item, matchedBy: "vendor_part_no" as const, duplicates: others, warnings };
    }

    const nameHits = byName.filter((item) => {
        const parts = item.Name.split("•");
        return mpnKey && parts.length >= 3 && normKey(parts[1]) === mpnKey && sameBrand(item, product);
    });
    if (nameHits.length) {
        const [item, ...others] = rank(nameHits, product);
        return { item, matchedBy: "name_mpn" as const, duplicates: others, warnings };
    }
    return { item: null, matchedBy: null, duplicates: [] as SimproItem[], warnings };
}

/**
 * A Simpro filter value that finds a code however it is punctuated: its
 * letter/digit runs joined by Simpro's % wildcard ("DS-2" -> "DS%2"), with a
 * wildcard kept at either end where punctuation was stripped ("SQ5+" -> "SQ5%",
 * "CS-T10-WM-L-K9=" -> "CS%T10%WM%L%K9%"), since Simpro patterns are anchored.
 * Callers then keep only exact normKey matches.
 */
export function codePattern(value: string | null | undefined): string | null {
    const text = String(value ?? "").trim();
    const runs = text.match(/[A-Za-z0-9]+/g);
    if (!runs) return null;
    const lead = /^[^A-Za-z0-9]/.test(text) ? "%" : "";
    const tail = /[^A-Za-z0-9]$/.test(text) ? "%" : "";
    return lead + runs.join("%") + tail;
}

/**
 * The group an item with this brand belongs in. An item already in the brand's
 * group, or in a subgroup under it, stays where it is.
 */
export function resolveGroup(brand: string, current: SimproGroupRef | null, groups: SimproGroup[]):
    { groupId: number | null; steps: PushStep[] } {
    const brandKey = normKey(brand);
    if (current && (normKey(current.Name) === brandKey || normKey(current.ParentGroup?.Name) === brandKey)) {
        const live = groups.find((g) => g.ID === current.ID);
        if (!live?.Archived) return { groupId: current.ID, steps: [] };
    }
    const named = groups
        .filter((g) => normKey(g.Name) === brandKey)
        .sort((a, b) => Number(a.Archived) - Number(b.Archived)
            || Number(Boolean(a.ParentGroup)) - Number(Boolean(b.ParentGroup))
            || Number(a.Name.trim() !== brand) - Number(b.Name.trim() !== brand)
            || a.ID - b.ID);
    const group = named[0];
    if (!group || group.Archived) {
        // Simpro's API can't unarchive a group, so an archived one is replaced by a new group of the same name.
        const label = group ? `Create catalogue group "${brand}" (the old "${group.Name}" group #${group.ID} is archived)` : `Create catalogue group "${brand}"`;
        return { groupId: null, steps: [{ kind: "create_group", body: { Name: brand }, label }] };
    }
    return { groupId: group.ID, steps: [] };
}

export function planPush(input: {
    product: PushProduct;
    byPartNo: SimproItem[];
    byVendorPart: SimproItem[];
    /** Items whose name contains the MPN; only consulted when nothing matched on part numbers. */
    byName?: SimproItem[];
    /** Catalogue groups named like the brand (any archived state). */
    groups: SimproGroup[];
    priceVerifiedFieldId?: number | null;
    /** Simpro's units of measure (setup/materials/uoms/). */
    units?: SimproUnit[];
    today: string;
    /**
     * A one-off from the description formatter rather than a price-file item: a new
     * item goes in the Tender Items group (`tenderGroup`, or a new one if it's
     * missing), an existing item keeps its group, and supplier and price are optional.
     */
    oneOff?: { tenderGroup: SimproGroup | null };
}): PushPlan {
    const { product, today, oneOff } = input;
    const unitName = cleanPart(product.unit) || DEFAULT_UNIT;
    const unit = (input.units ?? []).find((u) => normKey(u.Name) === normKey(unitName)) ?? null;
    if (!unit) {
        const known = (input.units ?? []).map((u) => u.Name).join(", ") || "none";
        throw new PushBlocked(`Simpro has no unit of measure called "${unitName}". Its units are: ${known}.`);
    }
    const brand = cleanPart(product.brand);
    const partNo = productCode(product) ?? "";
    if (!brand) throw new PushBlocked("This item has no brand, so its Simpro group and description can't be set.");
    if (!partNo) throw new PushBlocked("This item has no real MPN or supplier SKU (blank, N/A, TBA…) to use as the Simpro part number.");
    // $0 is how price files record POA or a missing price, and Simpro refuses vendor
    // prices while the cost is $0, so it never counts as a price.
    // Rounded to cents first, so a sub-cent price like 0.001 (which would be $0.00) doesn't count.
    const rounded = product.price == null || !Number.isFinite(product.price) ? null : Math.round(product.price * 100) / 100;
    const hasPrice = rounded != null && rounded > 0;
    if (!oneOff) {
        if (!hasPrice) throw new PushBlocked("This item has no price ex GST in the price file ($0 / POA).");
        if (!product.vendorId) throw new PushBlocked(`Supplier "${product.vendorName}" is not linked to a Simpro vendor yet. An admin can link it on the Uploads page.`);
    } else if (product.vendorId && !hasPrice) {
        throw new PushBlocked("Enter a price ex GST above $0 for the supplier you picked.");
    }
    const price = hasPrice ? rounded : null;
    // A supplier link (and its price) is only written when there is both a vendor and a price.
    const withVendor = Boolean(product.vendorId) && price != null;
    const vendorPartNo = realCode(product.sku) ?? partNo;

    const match = chooseMatch(product, input.byPartNo, input.byVendorPart, input.byName);
    const warnings = [...match.warnings];
    if (!product.isActive) warnings.push("This item is no longer in the supplier's current price file.");
    const item = match.item ? clean(match.item) : null;
    const name = catalogueName(product);
    // Price Verified only means something when a current supplier price is written.
    const stampsPrice = Boolean(input.priceVerifiedFieldId) && withVendor && product.isActive;

    let group: { groupId: number | null; steps: PushStep[] };
    if (!oneOff) {
        group = resolveGroup(brand, item?.Group ?? null, input.groups);
    } else if (item?.Group) {
        group = { groupId: item.Group.ID, steps: [] };
    } else if (oneOff.tenderGroup && !oneOff.tenderGroup.Archived) {
        group = { groupId: oneOff.tenderGroup.ID, steps: [] };
    } else {
        group = { groupId: null, steps: [{ kind: "create_group", body: { Name: TENDER_GROUP }, label: `Create catalogue group "${TENDER_GROUP}"` }] };
    }
    const groupName = oneOff ? (item?.Group?.Name ?? TENDER_GROUP) : brand;
    // The price shown in the preview is only one that will actually be written: a
    // one-off's typed price without a supplier only sets the cost of a new item.
    const desired = {
        PartNo: partNo, Name: name, Manufacturer: brand, GroupName: groupName, price: withVendor || !item ? price : null,
        Unit: item?.UOM && item.UOM.ID !== unit.ID && !cleanPart(product.unit) ? item.UOM.Name : unit.Name,
    };
    const steps: PushStep[] = [...group.steps];
    const groupValue = group.groupId ?? NEW_GROUP_ID;

    if (!item) {
        // Every item this tool adds is an inventory item.
        const createBody: Record<string, unknown> = { PartNo: partNo, Name: name, Manufacturer: brand, Group: groupValue, IsInventory: true, UOM: unit.ID };
        if (price != null) createBody.TradePrice = price;
        steps.push({ kind: "create_item", label: `Create catalogue item ${partNo}${oneOff ? ` in "${groupName}"` : ""}`, body: createBody });
        if (withVendor) {
            steps.push({
                kind: "add_vendor",
                label: `Add ${product.vendorName} as the default vendor at $${(price as number).toFixed(2)}`,
                body: { Vendor: product.vendorId, VendorPartNo: vendorPartNo, NettPrice: price, Default: true },
            });
        }
        if (stampsPrice) {
            steps.push({ kind: "set_custom_field", fieldId: input.priceVerifiedFieldId as number, body: { Value: today }, before: { Value: null }, label: `Set ${PRICE_VERIFIED_FIELD} to ${today}` });
        }
        return { outcome: "created", matchedBy: null, catalogId: null, currentName: null, currentUnit: null, desired, steps, warnings };
    }

    // Links under a duplicate Simpro vendor for this supplier are removed, so it is listed once.
    const aliasIds = new Set((product.vendorAliasIds ?? []).filter((id) => id !== product.vendorId));
    const strays = item.Vendors.filter((v) => v.Vendor && aliasIds.has(v.Vendor.ID));
    const kept = item.Vendors.filter((v) => !strays.includes(v));
    const link = kept.find((v) => v.Vendor?.ID === product.vendorId) ?? null;
    // The default vendor only changes hands when nothing else is default:
    // no vendors, none marked default, or the default was a stray duplicate.
    // A default priced at $0 (zeroed when the item was retired) doesn't count: Simpro
    // refuses vendor prices while the cost is 0, and it isn't a real price anyway.
    const otherDefault = kept.find((v) => v.Default && v.Vendor?.ID !== product.vendorId && Number(v.NettPrice) > 0) ?? null;
    const oursDefault = Boolean(link?.Default) || !otherDefault;
    // TradePrice always follows the default vendor's price. Without a supplier and
    // price (a one-off with neither), prices are left alone.
    const defaultPrice = !withVendor ? null : oursDefault ? price : otherDefault?.NettPrice ?? null;
    const archiving = match.duplicates.filter((d) => !d.Archived);

    const body: Record<string, unknown> = {};
    const before: Record<string, unknown> = {};
    const change = (field: string, from: unknown, to: unknown) => { body[field] = to; before[field] = from; };
    if (item.PartNo !== partNo) change("PartNo", item.PartNo, partNo);
    if (item.Name !== name) change("Name", item.Name, name);
    if ((item.Manufacturer ?? "") !== brand) change("Manufacturer", item.Manufacturer, brand);
    if (group.groupId == null || item.Group?.ID !== group.groupId) change("Group", item.Group ? `${item.Group.Name} (#${item.Group.ID})` : null, groupValue);
    if (item.Archived) change("Archived", true, false);
    if (!item.IsInventory) change("IsInventory", false, true);
    // A unit staff already chose is kept unless a unit was asked for.
    if (item.UOM?.ID !== unit.ID && (!item.UOM || cleanPart(product.unit))) change("UOM", item.UOM?.Name ?? null, unit.ID);
    // Favourites are never cleared; a favourite duplicate being archived passes it on.
    if (!item.IsFavorite && archiving.some((d) => d.IsFavorite)) change("IsFavorite", false, true);
    const searchTerm = cleanSearchTerm(item.SearchTerm);
    if (searchTerm !== (item.SearchTerm ?? "")) change("SearchTerm", item.SearchTerm, searchTerm);
    if (defaultPrice != null && !samePrice(item.TradePrice, defaultPrice)) change("TradePrice", item.TradePrice, defaultPrice);
    if (Object.keys(body).length) {
        const fields = Object.keys(body).map((f) => f === "Archived" ? "unarchive" : f).join(", ");
        steps.push({ kind: "update_item", catalogId: item.ID, body, before, label: `Update item #${item.ID}: ${fields}` });
    }

    // Simpro stores each vendor price as a discount off TradePrice, so changing
    // TradePrice rescales every vendor. When it changes, every vendor's price is
    // sent again straight after, so each keeps its exact amount.
    const tradeChanges = "TradePrice" in body;

    if (!withVendor) {
        // One-off without a supplier: no vendor links to add or update.
    } else if (link) {
        const vendorBody: Record<string, unknown> = {};
        const vendorBefore: Record<string, unknown> = {};
        if (tradeChanges || !samePrice(link.NettPrice, price)) { vendorBody.NettPrice = price; vendorBefore.NettPrice = link.NettPrice; }
        if ((link.VendorPartNo ?? "") !== vendorPartNo) { vendorBody.VendorPartNo = vendorPartNo; vendorBefore.VendorPartNo = link.VendorPartNo; }
        if (oursDefault && !link.Default) { vendorBody.Default = true; vendorBefore.Default = false; }
        if (Object.keys(vendorBody).length) {
            steps.push({
                kind: "update_vendor", vendorId: product.vendorId as number, body: vendorBody, before: vendorBefore,
                label: `Update ${product.vendorName} on item #${item.ID}: ${Object.keys(vendorBody).map((f) => f === "Default" ? "make default" : f).join(", ")}`,
            });
        }
    } else {
        steps.push({
            kind: "add_vendor",
            label: `Add ${product.vendorName} at $${(price as number).toFixed(2)}${oursDefault ? " as the default vendor" : ` (default vendor stays ${otherDefault?.Vendor?.Name ?? "unchanged"})`}`,
            body: { Vendor: product.vendorId, VendorPartNo: vendorPartNo, NettPrice: price, Default: oursDefault },
        });
    }
    if (tradeChanges) {
        for (const other of kept) {
            if (!other.Vendor || other.Vendor.ID === product.vendorId || other.NettPrice == null) continue;
            steps.push({
                kind: "update_vendor", vendorId: other.Vendor.ID, body: { NettPrice: other.NettPrice }, before: { NettPrice: other.NettPrice },
                label: `Keep ${other.Vendor.Name} at $${Number(other.NettPrice).toFixed(2)} (Simpro rescales vendor prices when the cost changes)`,
            });
        }
    }
    // Taken off after this supplier's own link is in place, so the item never loses its supplier.
    for (const stray of strays) {
        steps.push({
            kind: "remove_vendor", vendorId: stray.Vendor!.ID,
            before: { Vendor: stray.Vendor!.Name, VendorPartNo: stray.VendorPartNo, NettPrice: stray.NettPrice, Default: stray.Default },
            label: `Remove duplicate vendor "${stray.Vendor!.Name}" (same supplier as ${product.vendorName})`,
        });
    }

    for (const duplicate of archiving) {
        steps.push({
            kind: "archive_duplicate", catalogId: duplicate.ID, body: { Archived: true },
            before: { Archived: false, PartNo: duplicate.PartNo, Name: duplicate.Name },
            label: `Archive duplicate item #${duplicate.ID} ${duplicate.PartNo}`,
        });
    }

    const hasChanges = steps.length > 0;
    // Stamped only when this supplier's current price is actually written, not for
    // renames, inventory ticks or duplicate clean-up alone.
    const priceWritten = steps.some((s) => s.kind === "add_vendor"
        || (s.kind === "update_vendor" && s.vendorId === product.vendorId && "NettPrice" in s.body)
        || (s.kind === "update_item" && "TradePrice" in s.body));
    if (stampsPrice && priceWritten) {
        const current = item.CustomFields?.find((f) => f.CustomField.ID === input.priceVerifiedFieldId)?.Value ?? null;
        if (current !== today) {
            steps.push({ kind: "set_custom_field", fieldId: input.priceVerifiedFieldId as number, body: { Value: today }, before: { Value: current }, label: `Set ${PRICE_VERIFIED_FIELD} to ${today}` });
        }
    }

    const onlyAdded = steps.every((s) => s.kind === "add_vendor" || s.kind === "set_custom_field");
    const outcome: PushOutcome = !hasChanges ? "unchanged" : onlyAdded ? "vendor_added" : "updated";
    return { outcome, matchedBy: match.matchedBy, catalogId: item.ID, currentName: item.Name, currentUnit: item.UOM?.Name ?? null, desired, steps, warnings };
}

export type RemovalPlan = {
    catalogId: number;
    currentName: string;
    partNo: string;
    manufacturer: string | null;
    removing: { vendorId: number; name: string; partNo: string | null; price: number | null; wasDefault: boolean };
    /** The supplier that becomes the default, when the default is the one taken off. */
    newDefault: { vendorId: number; name: string; price: number } | null;
    steps: PushStep[];
    warnings: string[];
};

/**
 * Takes one supplier off a catalogue item. When it is the default, another supplier
 * becomes the default first (the only other one, or `newDefaultVendorId`), and the
 * item's cost follows that supplier's price. Taking the link off is the last step, so
 * a failure part way never leaves the item without a default.
 */
export function planVendorRemoval(rawItem: SimproItem, vendorId: number, newDefaultVendorId?: number | null): RemovalPlan {
    const item = clean(rawItem);
    const link = item.Vendors.find((v) => v.Vendor?.ID === vendorId);
    if (!link || !link.Vendor) {
        const listed = item.Vendors.filter((v) => v.Vendor).map((v) => `${v.Vendor!.Name} (#${v.Vendor!.ID})`).join(", ") || "none";
        throw new PushBlocked(`Vendor #${vendorId} isn't a supplier on item #${item.ID}. Its suppliers are: ${listed}.`);
    }
    const name = link.Vendor.Name;
    const others = item.Vendors.filter((v) => v !== link && v.Vendor);
    const warnings: string[] = [];
    const steps: PushStep[] = [];
    let newDefault: RemovalPlan["newDefault"] = null;

    if (newDefaultVendorId != null && !link.Default) {
        throw new PushBlocked(`${name} isn't the default supplier on item #${item.ID}, so there is no new default to choose. Leave newDefaultVendorId out.`);
    }
    if (link.Default && others.length) {
        const choice = newDefaultVendorId != null
            ? others.find((v) => v.Vendor!.ID === newDefaultVendorId)
            : others.length === 1 ? others[0] : undefined;
        if (!choice) {
            const listed = others.map((v) => `${v.Vendor!.Name} (#${v.Vendor!.ID}) at $${Number(v.NettPrice ?? 0).toFixed(2)}`).join(", ");
            throw new PushBlocked(newDefaultVendorId != null
                ? `Vendor #${newDefaultVendorId} isn't another supplier on item #${item.ID}. Choose one of: ${listed}.`
                : `${name} is the default supplier on item #${item.ID}. Choose which supplier becomes the default with newDefaultVendorId: ${listed}.`);
        }
        if (!(Number(choice.NettPrice) > 0)) {
            throw new PushBlocked(`${choice.Vendor!.Name} has no price on item #${item.ID}, so it can't become the default supplier. Set its price first.`);
        }
        const price = Number(choice.NettPrice);
        newDefault = { vendorId: choice.Vendor!.ID, name: choice.Vendor!.Name, price };
        // TradePrice follows the default supplier. Changing it rescales every vendor's
        // price, so each remaining supplier's price is sent again straight after.
        const tradeChanges = !samePrice(item.TradePrice, price);
        if (tradeChanges) {
            steps.push({ kind: "update_item", catalogId: item.ID, body: { TradePrice: price }, before: { TradePrice: item.TradePrice }, label: `Update item #${item.ID}: TradePrice` });
        }
        steps.push({
            kind: "update_vendor", vendorId: choice.Vendor!.ID,
            body: tradeChanges ? { NettPrice: price, Default: true } : { Default: true },
            before: tradeChanges ? { NettPrice: choice.NettPrice, Default: false } : { Default: false },
            label: `Make ${choice.Vendor!.Name} the default supplier at $${price.toFixed(2)}`,
        });
        if (tradeChanges) {
            for (const other of others) {
                if (other === choice || other.NettPrice == null) continue;
                steps.push({
                    kind: "update_vendor", vendorId: other.Vendor!.ID, body: { NettPrice: other.NettPrice }, before: { NettPrice: other.NettPrice },
                    label: `Keep ${other.Vendor!.Name} at $${Number(other.NettPrice).toFixed(2)} (Simpro rescales vendor prices when the cost changes)`,
                });
            }
        }
    }
    if (!others.length) warnings.push(`${name} is the only supplier on item #${item.ID}, so it will have no supplier. Its cost stays at $${Number(item.TradePrice ?? 0).toFixed(2)}.`);
    if (item.Archived) warnings.push(`Item #${item.ID} is archived.`);

    steps.push({
        kind: "remove_vendor", vendorId,
        before: { Vendor: name, VendorPartNo: link.VendorPartNo, NettPrice: link.NettPrice, Default: link.Default },
        label: `Remove ${name} from item #${item.ID}`,
    });
    return {
        catalogId: item.ID, currentName: item.Name, partNo: item.PartNo, manufacturer: item.Manufacturer,
        removing: { vendorId, name, partNo: link.VendorPartNo, price: link.NettPrice, wasDefault: link.Default },
        newDefault, steps, warnings,
    };
}
