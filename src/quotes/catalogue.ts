import type { SimproClient } from "../simpro/client.ts";

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const COLUMNS = "ID,PartNo,Name,Manufacturer,Group,Notes,VendorDescription,TradePriceEx,Vendors,Archived,UOM";

export type CatalogueItem = {
    catalogId: number;
    partNo: string | null;
    /** Simpro has no separate description field: the name holds the full description. */
    name: string;
    manufacturer: string | null;
    group: string | null;
    subgroup: string | null;
    notes: string | null;
    supplierDescription: string | null;
    tradePriceEx: number | null;
    /** Unit of measure (Each, Pair, Metre, Length), or null when none is set. */
    unit: string | null;
    archived: boolean;
    suppliers: {
        supplierId: number;
        name: string;
        partNo: string | null;
        nettPriceEx: number | null;
        default: boolean;
    }[];
};

/** Trims Simpro's padded text and turns blanks into null. */
function text(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
}

export function normaliseCatalogueItem(row: Raw): CatalogueItem {
    // A group with a parent is a subgroup. None are set up yet, but the shape allows it.
    const group = row.Group ?? null;
    const parent = group?.ParentGroup ?? null;
    return {
        catalogId: row.ID,
        partNo: text(row.PartNo),
        name: text(row.Name) ?? "",
        manufacturer: text(row.Manufacturer),
        group: text(parent ? parent.Name : group?.Name),
        subgroup: parent ? text(group.Name) : null,
        notes: text(row.Notes),
        supplierDescription: text(row.VendorDescription),
        tradePriceEx: row.TradePriceEx ?? null,
        unit: text(row.UOM?.Name),
        archived: row.Archived === true,
        suppliers: (row.Vendors ?? []).map((vendor: Raw) => ({
            supplierId: vendor.Vendor?.ID,
            name: text(vendor.Vendor?.Name) ?? "",
            partNo: text(vendor.VendorPartNo),
            nettPriceEx: vendor.NettPriceEx ?? null,
            default: vendor.Default === true,
        })),
    };
}

/** Searches either active or archived items, never both, so the two stay separate tools. */
export async function searchCatalogue(client: SimproClient, search: string, limit: number, archived: boolean): Promise<CatalogueItem[]> {
    const rows = await client.get<Raw[]>("catalogs/", {
        searchText: search,
        Archived: archived ? "true" : "false",
        columns: COLUMNS,
        pageSize: limit,
    });
    return rows.map(normaliseCatalogueItem);
}
