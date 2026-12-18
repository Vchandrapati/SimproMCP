// Plans, then applies, adding one item to the Simpro catalogue (or bringing an existing
// one up to date). Ported from the CAVInternalTools Items page "Add to Simpro" route.
//
// What an item is comes from the supplier price files in Supabase:
// - a price-file item (by supplierProductId) goes into its brand's group, with the
//   supplier as a vendor at the price-file price;
// - a one-off is a brand and part that aren't in the price files. A new one is created
//   in the Tender Items group. Typing a part that is in the price files is refused, so
//   it is pushed from its price-file row instead.
// It also takes a supplier off an item (planSupplierRemoval), and applies price-list
// reconcile plans (reconcilePush.ts), the same way.
// Nothing is written until the user has seen the plan and it is applied with its token.

import { createHash, randomUUID } from "node:crypto";
import { SimproError, TooManyResults, type SimproClient } from "../simpro/client.ts";
import { PlanRefused } from "../quotes/plan.ts";
import { PLAN_LIFETIME_MS, signToken, verifyToken } from "../quotes/planToken.ts";
import {
    NEW_GROUP_ID, PRICE_VERIFIED_FIELD, PushBlocked, TENDER_GROUP, catalogueName, chooseMatch, codePattern, normKey, planPush, planVendorRemoval, productCode, realCode,
    type PushPlan, type PushProduct, type PushStep, type SimproGroup, type SimproItem, type SimproUnit,
} from "./plan.ts";
import { brandKey, type CatalogueData, type PriceFileRow } from "./priceFiles.ts";
import { applyPriceListReconcile, type ReconcileSource } from "./reconcilePush.ts";

export type OneOffInput = { brand: string; mpn: string; description: string; priceExGst?: number | null; vendorId?: number | null };
/**
 * unit: Each, Pair, Metre or Length, chosen by the caller and applied even to an existing item.
 * The planner still copes without one (Each for new items and items with none), for old tokens.
 */
export type PushSource = ({ supplierProductId: number } | { oneOff: OneOffInput }) & { unit?: string };
export type PushMode = "price_file" | "one_off";
/** Take one supplier off an item; newDefaultVendorId picks the new default when the default is taken off. */
export type RemovalSource = { removeVendor: { catalogId: number; vendorId: number; newDefaultVendorId?: number | null } };

type SignedCataloguePlan = {
    kind: "catalogue";
    version: 1;
    planId: string;
    source: PushSource | RemovalSource | ReconcileSource;
    planHash: string;
    createdBy: string;
    expiresAt: number;
};

const ITEM_COLUMNS = "ID,PartNo,Name,Manufacturer,Archived,IsInventory,IsFavorite,TradePrice,Group,Vendors,DateModified,CustomFields,SearchTerm,UOM";
const BOTH = "in(true,false)";
/** The description search is a last resort; short codes match too much to be useful. */
const NAME_SEARCH_MIN_CODE = 4;
const NAME_SEARCH_MAX_PAGES = 4;
const LISTED_MATCHES = 10;

type Resolved = { mode: PushMode; product: PushProduct; row: PriceFileRow | null; notes: string[] };

export function sydneyToday(now = new Date()): string {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(now);
}

/** A fingerprint of exactly what a plan will do, so apply only writes what was shown. */
export function planHash(plan: { catalogId: number | null; steps: PushStep[] }): string {
    return createHash("sha256").update(JSON.stringify({ catalogId: plan.catalogId, steps: plan.steps })).digest("hex");
}

function money(value: number | null): string {
    return value == null ? "no price" : `$${value.toFixed(2)} ex GST`;
}

function describeRow(row: PriceFileRow): string {
    return `#${row.supplierProductId} ${row.brand ?? "(no brand)"} ${row.mpn ?? row.sku ?? ""} from ${row.supplierName} at ${money(row.priceExGst)}`
        + (row.isActive ? "" : " (no longer in the current price file)");
}

/** Every key the brand goes by: its stored spelling and each brand_alias key mapped to it. */
function brandKeys(brand: string, aliases: string[]): Set<string> {
    return new Set([brandKey(brand), ...aliases.map(brandKey)].filter(Boolean));
}

async function priceFileProduct(data: CatalogueData, supplierProductId: number): Promise<Resolved> {
    const row = await data.product(supplierProductId);
    if (!row) throw new PlanRefused(`Price-file item #${supplierProductId} wasn't found. Find it with search_price_files.`);
    const { aliases } = row.brand ? await data.canonicalBrand(row.brand) : { aliases: [] };
    return {
        mode: "price_file",
        row,
        notes: [],
        product: {
            brand: row.brand, mpn: row.mpn, sku: row.sku, description: row.description, price: row.priceExGst,
            isActive: row.isActive, vendorId: row.simproVendorId, vendorName: row.supplierName,
            vendorAliasIds: row.simproVendorAliasIds, brandAliases: aliases,
        },
    };
}

async function oneOffProduct(client: SimproClient, data: CatalogueData, input: OneOffInput): Promise<Resolved> {
    const typedBrand = input.brand.trim();
    const mpn = input.mpn.trim();
    const description = input.description.trim();
    if (!typedBrand || !mpn || !description) throw new PlanRefused("A one-off needs a brand, MPN and description.");
    if (!realCode(mpn)) throw new PlanRefused(`"${mpn}" isn't a real part number. Use the manufacturer's part number.`);

    const { brand, aliases } = await data.canonicalBrand(typedBrand);
    const keys = brandKeys(brand, aliases);
    const rows = await data.byCode(mpn);
    const same = rows.filter((row) => keys.has(brandKey(row.brand)));
    if (same.length) {
        const listed = same.slice(0, LISTED_MATCHES).map(describeRow).join("; ");
        throw new PlanRefused(`${brand} ${mpn} is in the supplier price files, so it isn't a one-off. `
            + `Plan it with supplierProductId instead, so it goes into the ${brand} group with the supplier's price. `
            + `Matches: ${listed}${same.length > LISTED_MATCHES ? ` and ${same.length - LISTED_MATCHES} more` : ""}.`);
    }
    const notes: string[] = [];
    if (rows.length) {
        // Same code under another brand: usually a different product, but it may be the
        // same one under a spelling brand_alias doesn't know yet.
        notes.push(`The price files have ${mpn} under another brand: ${rows.slice(0, LISTED_MATCHES).map(describeRow).join("; ")}. `
            + "If that's the same product, plan it with its supplierProductId instead of as a one-off.");
    }

    let vendorId: number | null = input.vendorId ?? null;
    let vendorName = "";
    if (vendorId != null) {
        let vendor: { Name?: string; Archived?: boolean } | null;
        try {
            vendor = await client.get<{ Name?: string; Archived?: boolean }>(`vendors/${vendorId}`, { columns: "ID,Name,Archived" });
        } catch (error) {
            if (error instanceof SimproError && error.status === 404) throw new PlanRefused(`Simpro vendor #${vendorId} doesn't exist. Pick one from list_vendors.`);
            throw error;
        }
        if (!vendor || vendor.Archived) throw new PlanRefused(`Simpro vendor #${vendorId} is archived. Pick another from list_vendors.`);
        vendorName = String(vendor.Name ?? `vendor #${vendorId}`).trim();
    } else {
        vendorId = null;
    }
    return {
        mode: "one_off",
        row: null,
        notes,
        product: {
            brand, mpn, sku: null, description, price: input.priceExGst ?? null, isActive: true,
            vendorId, vendorName, vendorAliasIds: [], brandAliases: aliases,
        },
    };
}

async function resolve(client: SimproClient, data: CatalogueData, source: PushSource): Promise<Resolved> {
    const resolved = "supplierProductId" in source
        ? await priceFileProduct(data, source.supplierProductId)
        : await oneOffProduct(client, data, source.oneOff);
    resolved.product.unit = source.unit ?? null;
    return resolved;
}

/** Reads what the planner needs from Simpro and plans the push. */
export async function buildPlan(client: SimproClient, product: PushProduct, isOneOff: boolean, today = sydneyToday()): Promise<PushPlan> {
    // Wildcard patterns so "DS-2" also finds "DS2"; the planner keeps only exact code matches.
    const code = productCode(product);
    const mpn = codePattern(code);
    const sku = codePattern(realCode(product.sku) ?? code);
    // Every group is loaded (a few hundred), so brand groups match however they are
    // punctuated and archived subgroups are recognised; one-offs use Tender Items.
    const [byPartNo, byVendorPart, groups, fields, units] = await Promise.all([
        mpn ? client.getAll<SimproItem>("catalogs/", { PartNo: mpn, Archived: BOTH, columns: ITEM_COLUMNS }) : [],
        sku ? client.getAll<SimproItem>("catalogs/", { "Vendors.VendorPartNo": sku, Archived: BOTH, columns: ITEM_COLUMNS }) : [],
        client.getAll<SimproGroup>("catalogGroups/", { Archived: BOTH, columns: "ID,Name,ParentGroup,Archived" }),
        client.getAll<{ ID: number; Name: string }>("setup/customFields/catalogs/", {}),
        client.getAll<SimproUnit>("setup/materials/uoms/", {}),
    ]);
    const priceVerified = fields.find((f) => String(f.Name ?? "").trim().toLowerCase() === PRICE_VERIFIED_FIELD.toLowerCase());
    const tenderGroup = isOneOff
        ? groups.filter((g) => normKey(g.Name) === normKey(TENDER_GROUP))
            .sort((a, b) => Number(a.Archived) - Number(b.Archived) || Number(Boolean(a.ParentGroup)) - Number(Boolean(b.ParentGroup)) || a.ID - b.ID)[0] ?? null
        : null;
    const input = {
        product, byPartNo, byVendorPart, groups: isOneOff ? [] : groups, priceVerifiedFieldId: priceVerified?.ID ?? null, today, units,
        ...(isOneOff ? { oneOff: { tenderGroup } } : {}),
    };
    const plan = planPush(input);
    // Nothing matched on part numbers: look for an item retired by overwriting its part number
    // (e.g. "***EOL***") whose "Brand • MPN • …" name still identifies it, before creating a new one.
    if (plan.outcome === "created" && mpn && normKey(code).length >= NAME_SEARCH_MIN_CODE) {
        const core = mpn.replace(/^%|%$/g, "");
        try {
            const byName = await client.getAll<SimproItem>("catalogs/", { Name: `%•%${core}%•%`, Archived: BOTH, columns: ITEM_COLUMNS }, NAME_SEARCH_MAX_PAGES);
            if (byName.length) return planPush({ ...input, byName });
        } catch (error) {
            if (!(error instanceof TooManyResults)) throw error;
            plan.warnings.push("Too many Simpro descriptions contain this code to check them for an old retired copy.");
        }
    }
    return plan;
}

async function planFor(client: SimproClient, data: CatalogueData, source: PushSource, today: string) {
    const resolved = await resolve(client, data, source);
    let plan: PushPlan;
    try {
        plan = await buildPlan(client, resolved.product, resolved.mode === "one_off", today);
    } catch (error) {
        if (error instanceof PushBlocked) throw new PlanRefused(error.message);
        throw error;
    }
    plan.warnings.push(...resolved.notes);
    return { resolved, plan };
}

function stepView(step: PushStep) {
    return {
        step: step.label,
        ...("before" in step ? { before: step.before } : {}),
        ...("body" in step ? { after: step.body } : {}),
    };
}

function summary(resolved: Resolved, plan: PushPlan) {
    const { product, row } = resolved;
    return {
        mode: resolved.mode,
        source: row
            ? { supplierProductId: row.supplierProductId, supplier: row.supplierName, priceExGst: row.priceExGst, inCurrentPriceFile: row.isActive, effectiveFrom: row.effectiveFrom }
            : { oneOff: true, supplier: product.vendorId ? product.vendorName : null, priceExGst: product.price },
        outcome: plan.outcome,
        matchedBy: plan.matchedBy,
        catalogId: plan.catalogId,
        currentName: plan.currentName,
        currentUnit: plan.currentUnit,
        result: plan.desired,
        steps: plan.steps.map(stepView),
        warnings: plan.warnings,
    };
}

export async function planCatalogueItem(client: SimproClient, data: CatalogueData, source: PushSource, person: string, secret: string,
    now = Date.now()) {
    const { resolved, plan } = await planFor(client, data, source, sydneyToday(new Date(now)));
    if (!plan.steps.length) return { ...summary(resolved, plan), planToken: null, note: "The Simpro item already matches, so there is nothing to apply." };
    const signed: SignedCataloguePlan = {
        kind: "catalogue", version: 1, planId: randomUUID(), source, planHash: planHash(plan), createdBy: person, expiresAt: now + PLAN_LIFETIME_MS,
    };
    return {
        ...summary(resolved, plan),
        planToken: signToken(signed, secret),
        expiresAt: new Date(signed.expiresAt).toISOString(),
        note: "Nothing has been written. Show the user these steps and warnings, and call apply_catalogue_item only after they approve.",
    };
}

type DoneStep = { kind: PushStep["kind"]; label: string; body: unknown; before?: unknown; result?: unknown };

/** The ID Simpro returns for a created record; anything else stops the push before IDs like "NaN" are used. */
function createdId(created: { ID?: unknown } | null | undefined, what: string): number {
    const id = Number(created?.ID);
    if (!Number.isInteger(id) || id <= 0) throw new Error(`Simpro didn't return a valid ID for ${what}: ${JSON.stringify(created ?? null).slice(0, 200)}`);
    return id;
}

/**
 * Before creating anything: re-check Simpro for the part number, so two applies close
 * together can't both create the item. Uses the planner's own matching, so another
 * brand's item sharing the code isn't a clash.
 */
async function createdSincePlan(client: SimproClient, plan: PushPlan, product: PushProduct): Promise<string | null> {
    if (!plan.steps.some((s) => s.kind === "create_item")) return null;
    const pattern = codePattern(plan.desired.PartNo);
    if (!pattern) return null;
    const fresh = await client.getAll<SimproItem>("catalogs/", { PartNo: pattern, Archived: BOTH, columns: ITEM_COLUMNS });
    const { item } = chooseMatch(product, fresh, []);
    return item ? `Item #${item.ID} with part number ${item.PartNo} was added since the plan. Nothing was changed; plan it again.` : null;
}

/** Sends the steps in order. Returns what was done; on failure, what was done before it too. */
async function sendSteps(client: SimproClient, plan: { catalogId: number | null; steps: PushStep[] }) {
    const done: DoneStep[] = [];
    let catalogId = plan.catalogId;
    let newGroupId: number | null = null;
    const withGroup = (body: Record<string, unknown>) =>
        Object.fromEntries(Object.entries(body).map(([k, v]) => [k, v === NEW_GROUP_ID ? newGroupId : v]));
    try {
        for (const step of plan.steps) {
            let result: unknown = null;
            let body: unknown = "body" in step ? step.body : null;
            switch (step.kind) {
                case "create_group": {
                    newGroupId = createdId(await client.post<{ ID: number }>("catalogGroups/", step.body), "the catalogue group");
                    result = { ID: newGroupId };
                    break;
                }
                case "create_item": {
                    body = withGroup(step.body);
                    catalogId = createdId(await client.post<{ ID: number }>("catalogs/", body), "the catalogue item");
                    result = { ID: catalogId };
                    break;
                }
                case "update_item":
                    body = withGroup(step.body);
                    await client.patch(`catalogs/${step.catalogId}`, body);
                    break;
                case "add_vendor":
                    await client.post(`catalogs/${catalogId}/vendors/`, step.body);
                    break;
                case "update_vendor":
                    await client.patch(`catalogs/${catalogId}/vendors/${step.vendorId}`, step.body);
                    break;
                case "archive_duplicate":
                    await client.patch(`catalogs/${step.catalogId}`, step.body);
                    break;
                case "set_custom_field":
                    await client.patch(`catalogs/${catalogId}/customFields/${step.fieldId}`, step.body);
                    break;
                case "remove_vendor":
                    await client.delete(`catalogs/${catalogId}/vendors/${step.vendorId}`);
                    break;
            }
            done.push({ kind: step.kind, label: step.label, body, before: "before" in step ? step.before : undefined, result });
        }
        return { ok: true as const, done, catalogId };
    } catch (error) {
        return { ok: false as const, done, catalogId, error: error instanceof Error ? error.message : String(error) };
    }
}

export async function applyCatalogueItem(client: SimproClient, data: CatalogueData, token: string, person: string, secret: string,
    now = Date.now()) {
    const payload = verifyToken(token, secret);
    if (payload.kind !== "catalogue") throw new PlanRefused("This is a quote plan. Apply it with apply_quote_plan.");
    const signed = payload as unknown as SignedCataloguePlan;
    if (signed.version !== 1) throw new PlanRefused("This plan was made by an older version of this server. Plan it again with plan_catalogue_item.");
    if (now > signed.expiresAt) throw new PlanRefused("This plan has expired. Plan it again with plan_catalogue_item.");
    if (signed.createdBy !== person) throw new PlanRefused("This plan was created by a different user.");

    if ("removeVendor" in signed.source) return applyRemoval(client, data, signed.source, signed.planHash, person);
    if ("reconcile" in signed.source) return applyPriceListReconcile(client, data, signed.source, signed.planHash, person, now);

    // Planned again from scratch: anything different from what the user approved stops it.
    const { resolved, plan } = await planFor(client, data, signed.source, sydneyToday(new Date(now)));
    if (planHash(plan) !== signed.planHash) {
        throw new PlanRefused("The price file or Simpro changed since this plan was made, so nothing was changed. "
            + "Plan it again with plan_catalogue_item and show the user the new plan.");
    }
    if (!plan.steps.length) return { outcome: "unchanged", catalogId: plan.catalogId, written: [] };

    const clash = await createdSincePlan(client, plan, resolved.product);
    if (clash) throw new PlanRefused(clash);

    const { product, row } = resolved;
    const pushId = await data.logStart({
        supplierProductId: row?.supplierProductId ?? null,
        supplierId: row?.supplierId ?? null,
        simproVendorId: product.vendorId,
        brand: product.brand,
        mpn: product.mpn,
        supplierSku: product.sku,
        priceExGst: product.price,
        matchedBy: plan.matchedBy,
        simproCatalogId: plan.catalogId,
        warnings: resolved.mode === "one_off" ? ["One-off from the Simpro MCP", ...plan.warnings] : plan.warnings,
        pushedBy: person,
    });
    const result = await sendSteps(client, plan);
    await data.logFinish(pushId, {
        outcome: result.ok ? plan.outcome : "failed",
        simproCatalogId: result.catalogId,
        changes: result.done,
        error: result.ok ? null : result.error,
    });

    const written = result.done.map((step) => step.label);
    if (!result.ok) {
        return {
            outcome: "failed",
            catalogId: result.catalogId,
            error: result.error,
            written,
            notWritten: plan.steps.slice(result.done.length).map((step) => step.label),
            note: `${result.done.length} of ${plan.steps.length} changes were made before it stopped. Planning again shows what is left.`,
        };
    }
    return { outcome: plan.outcome, catalogId: result.catalogId, name: catalogueName(product), written, warnings: plan.warnings };
}

async function readItem(client: SimproClient, catalogId: number): Promise<SimproItem> {
    try {
        return await client.get<SimproItem>(`catalogs/${catalogId}`, { columns: ITEM_COLUMNS });
    } catch (error) {
        if (error instanceof SimproError && error.status === 404) throw new PlanRefused(`Catalogue item #${catalogId} doesn't exist. Find it with search_catalogue.`);
        throw error;
    }
}

async function removalPlan(client: SimproClient, source: RemovalSource) {
    const { catalogId, vendorId, newDefaultVendorId } = source.removeVendor;
    const item = await readItem(client, catalogId);
    try {
        return planVendorRemoval(item, vendorId, newDefaultVendorId ?? null);
    } catch (error) {
        if (error instanceof PushBlocked) throw new PlanRefused(error.message);
        throw error;
    }
}

export async function planSupplierRemoval(client: SimproClient, source: RemovalSource, person: string, secret: string, now = Date.now()) {
    const plan = await removalPlan(client, source);
    const signed: SignedCataloguePlan = {
        kind: "catalogue", version: 1, planId: randomUUID(), source, planHash: planHash(plan), createdBy: person, expiresAt: now + PLAN_LIFETIME_MS,
    };
    return {
        catalogId: plan.catalogId,
        currentName: plan.currentName,
        removing: plan.removing,
        newDefault: plan.newDefault,
        steps: plan.steps.map(stepView),
        warnings: plan.warnings,
        planToken: signToken(signed, secret),
        expiresAt: new Date(signed.expiresAt).toISOString(),
        note: "Nothing has been written. Show the user these steps and warnings, and call apply_catalogue_item only after they approve.",
    };
}

async function applyRemoval(client: SimproClient, data: CatalogueData, source: RemovalSource, expectedHash: string, person: string) {
    // Planned again from the item as it is now: anything different from what was approved stops it.
    const plan = await removalPlan(client, source);
    if (planHash(plan) !== expectedHash) {
        throw new PlanRefused("The item's suppliers changed since this plan was made, so nothing was changed. "
            + "Plan it again with plan_supplier_removal and show the user the new plan.");
    }
    const pushId = await data.logStart({
        supplierProductId: null,
        supplierId: null,
        simproVendorId: plan.removing.vendorId,
        brand: plan.manufacturer,
        mpn: plan.partNo,
        supplierSku: plan.removing.partNo,
        priceExGst: plan.removing.price,
        matchedBy: null,
        simproCatalogId: plan.catalogId,
        warnings: [`Remove supplier ${plan.removing.name} from the Simpro MCP`, ...plan.warnings],
        pushedBy: person,
    });
    const result = await sendSteps(client, plan);
    await data.logFinish(pushId, {
        outcome: result.ok ? "vendor_removed" : "failed",
        simproCatalogId: plan.catalogId,
        changes: result.done,
        error: result.ok ? null : result.error,
    });
    const written = result.done.map((step) => step.label);
    if (!result.ok) {
        return {
            outcome: "failed",
            catalogId: plan.catalogId,
            error: result.error,
            written,
            notWritten: plan.steps.slice(result.done.length).map((step) => step.label),
            note: `${result.done.length} of ${plan.steps.length} changes were made before it stopped. Planning again shows what is left.`,
        };
    }
    return { outcome: "vendor_removed", catalogId: plan.catalogId, removed: plan.removing.name, newDefault: plan.newDefault?.name ?? null, written, warnings: plan.warnings };
}
