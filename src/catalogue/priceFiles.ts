// Supplier price files, suppliers and brand aliases, read from the CAVInternalTools
// Supabase project (the same project that holds simpro_mcp_audit). These decide what
// a pushed item is: a part in the price files goes into its brand's group with the
// supplier's price, and anything else is a one-off for the Tender Items group.
// Pushes are logged to simpro_catalog_push, the same log the website's Items page writes.

import type { SupabaseClient } from "@supabase/supabase-js";
import { codePattern, normKey } from "./plan.ts";

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export type PriceFileRow = {
    supplierProductId: number;
    supplierId: number;
    supplierName: string;
    brand: string | null;
    mpn: string | null;
    sku: string | null;
    description: string | null;
    priceExGst: number | null;
    isActive: boolean;
    effectiveFrom: string | null;
    /** The Simpro vendor this supplier is linked to, or null if nobody has linked it yet. */
    simproVendorId: number | null;
    simproVendorAliasIds: number[];
};

export type PushLogStart = {
    supplierProductId: number | null;
    supplierId: number | null;
    simproVendorId: number | null;
    brand: string | null;
    mpn: string | null;
    supplierSku: string | null;
    priceExGst: number | null;
    matchedBy: string | null;
    simproCatalogId: number | null;
    warnings: string[];
    pushedBy: string;
};

export type PushLogFinish = {
    outcome: string;
    simproCatalogId: number | null;
    changes: unknown[];
    error: string | null;
};

export interface CatalogueData {
    /** The brand's stored spelling (via brand_alias) and every alias key mapped to it. */
    canonicalBrand(brand: string): Promise<{ brand: string; aliases: string[] }>;
    product(supplierProductId: number): Promise<PriceFileRow | null>;
    /** Price-file rows whose MPN or supplier SKU is this code, ignoring case and punctuation. */
    byCode(code: string): Promise<PriceFileRow[]>;
    search(text: string, limit: number, includeInactive: boolean): Promise<PriceFileRow[]>;
    /** Writes the log row before anything is sent to Simpro; throws if it can't. */
    logStart(entry: PushLogStart): Promise<number>;
    logFinish(pushId: number, outcome: PushLogFinish): Promise<void>;
}

const PRODUCT_COLUMNS = "supplier_product_id, supplier_id, brand, mpn, supplier_sku, supplier_description, price_ex_gst, is_active, effective_from, "
    + "supplier:supplier(name, simpro_vendor_id, simpro_vendor_alias_ids)";
const CODE_MATCH_LIMIT = 200;

/** The key brand_alias uses: lowercase letters and digits only (public.brand_key). */
export function brandKey(brand: string | null | undefined): string {
    return String(brand ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function priceFileRow(row: Raw): PriceFileRow {
    const supplier = Array.isArray(row.supplier) ? row.supplier[0] : row.supplier;
    return {
        supplierProductId: Number(row.supplier_product_id),
        supplierId: Number(row.supplier_id),
        supplierName: String(supplier?.name ?? "").trim() || `supplier #${row.supplier_id}`,
        brand: row.brand ?? null,
        mpn: row.mpn ?? null,
        sku: row.supplier_sku ?? null,
        description: row.supplier_description ?? null,
        priceExGst: row.price_ex_gst == null ? null : Number(row.price_ex_gst),
        isActive: row.is_active === true,
        effectiveFrom: row.effective_from ?? null,
        simproVendorId: supplier?.simpro_vendor_id ?? null,
        simproVendorAliasIds: supplier?.simpro_vendor_alias_ids ?? [],
    };
}

/** Text for a PostgREST or() filter: its separators and ilike's own wildcards are removed. */
function filterText(text: string): string {
    return text.replace(/[,()%_*\\"]/g, " ").replace(/\s+/g, " ").trim();
}

export function supabaseCatalogueData(db: SupabaseClient): CatalogueData {
    return {
        async canonicalBrand(brand) {
            const { data: rule, error } = await db.from("brand_alias").select("brand").eq("alias_key", brandKey(brand)).maybeSingle();
            if (error) throw new Error(`Brand aliases couldn't be read: ${error.message}`);
            const canonical = rule?.brand ? String(rule.brand) : brand;
            const { data, error: aliasError } = await db.from("brand_alias").select("alias_key").eq("brand", canonical);
            if (aliasError) throw new Error(`Brand aliases couldn't be read: ${aliasError.message}`);
            return { brand: canonical, aliases: (data ?? []).map((a) => String(a.alias_key)) };
        },

        async product(supplierProductId) {
            const { data, error } = await db.from("supplier_product").select(PRODUCT_COLUMNS).eq("supplier_product_id", supplierProductId).maybeSingle();
            if (error) throw new Error(`The price file couldn't be read: ${error.message}`);
            return data ? priceFileRow(data) : null;
        },

        async byCode(code) {
            // codePattern only holds letters, digits and %, so it is safe inside or().
            const pattern = codePattern(code);
            if (!pattern) return [];
            const { data, error } = await db.from("supplier_product").select(PRODUCT_COLUMNS)
                .or(`mpn.ilike.${pattern},supplier_sku.ilike.${pattern}`)
                .limit(CODE_MATCH_LIMIT);
            if (error) throw new Error(`The price files couldn't be searched: ${error.message}`);
            const key = normKey(code);
            return (data ?? []).map(priceFileRow).filter((row) => normKey(row.mpn) === key || normKey(row.sku) === key);
        },

        async search(text, limit, includeInactive) {
            const safe = filterText(text);
            if (!safe) return [];
            const terms = [`mpn.ilike.%${safe}%`, `supplier_sku.ilike.%${safe}%`, `supplier_description.ilike.%${safe}%`, `brand.ilike.%${safe}%`];
            // "DS-2CD" also finds "DS2CD", as the Items page does.
            const compact = safe.replace(/[^A-Za-z0-9]/g, "");
            if (compact && compact.toLowerCase() !== safe.toLowerCase()) terms.push(`mpn.ilike.%${compact}%`, `supplier_sku.ilike.%${compact}%`);
            let query = db.from("supplier_product").select(PRODUCT_COLUMNS).or(terms.join(","));
            if (!includeInactive) query = query.eq("is_active", true);
            const { data, error } = await query
                .order("is_active", { ascending: false })
                .order("brand", { ascending: true, nullsFirst: false })
                .order("supplier_product_id", { ascending: true })
                .limit(limit);
            if (error) throw new Error(`The price files couldn't be searched: ${error.message}`);
            return (data ?? []).map(priceFileRow);
        },

        async logStart(entry) {
            const { data, error } = await db.from("simpro_catalog_push").insert({
                supplier_product_id: entry.supplierProductId,
                supplier_id: entry.supplierId,
                simpro_vendor_id: entry.simproVendorId,
                brand: entry.brand,
                mpn: entry.mpn,
                supplier_sku: entry.supplierSku,
                price_ex_gst: entry.priceExGst,
                outcome: "started",
                matched_by: entry.matchedBy,
                simpro_catalog_id: entry.simproCatalogId,
                warnings: entry.warnings,
                pushed_by_name: `${entry.pushedBy} (Simpro MCP)`,
            }).select("push_id").single();
            if (error) throw new Error(`The catalogue push log couldn't be written, so nothing was changed: ${error.message}`);
            return Number(data.push_id);
        },

        async logFinish(pushId, outcome) {
            const { error } = await db.from("simpro_catalog_push").update({
                outcome: outcome.outcome,
                simpro_catalog_id: outcome.simproCatalogId,
                changes: outcome.changes,
                error: outcome.error,
            }).eq("push_id", pushId);
            if (error) console.error("simpro_catalog_push finish failed", pushId, error.message);
        },
    };
}
