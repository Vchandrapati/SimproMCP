import { createHash } from "node:crypto";
import type { SimproClient } from "../simpro/client.ts";

export const LINE_TYPES = ["catalogs", "oneOffs", "labor", "serviceFees", "prebuilds"] as const;
export type LineType = (typeof LINE_TYPES)[number];

export type Line = {
    lineType: LineType;
    lineId: number;
    name: string;
    /** The exact name Simpro's quote log uses for this line. */
    logName: string;
    partNo: string | null;
    qty: number;
    /** Unit cost before markup. Null for service fees, which Simpro does not count as cost. */
    unitCost: number | null;
    /** A service fee's base price. It acts as a sell price, not a cost. */
    basePrice: number | null;
    markupPercent: number;
    unitSell: number;
    lineSell: number;
    displayOrder: number | null;
};

export type CostCentre = {
    costCentreId: number;
    name: string;
    typeId: number | null;
    typeName: string | null;
    itemsLocked: boolean;
    sellExTax: number;
    lines: Line[];
};

export type Section = {
    sectionId: number;
    name: string;
    displayOrder: number | null;
    costCentres: CostCentre[];
    /** Every cost centre in the section, top to bottom, even when a scoped read leaves some out of costCentres. */
    costCentreOrder: { costCentreId: number; name: string }[];
};

export type QuoteView = {
    quoteId: number;
    name: string;
    customer: string | null;
    stage: string;
    status: string | null;
    isClosed: boolean;
    jobNo: string | number | null;
    totals: {
        sellExTax: number;
        sellIncTax: number;
        materialsCost: number;
        labourCost: number;
        overhead: number;
        labourHours: number;
        grossProfit: number;
        grossMarginPercent: number;
        nettProfit: number;
        nettMarginPercent: number;
    };
    sections: Section[];
    /** Cost centre IDs read in detail, or null when the whole quote was read. */
    scope: number[] | null;
    /** Hash of the content, ignoring modified times, used to spot changes between plan and apply. */
    fingerprint: string;
};

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const ITEM_KEYS: Record<string, LineType> = {
    Catalogs: "catalogs",
    OneOffs: "oneOffs",
    Labors: "labor",
    ServiceFees: "serviceFees",
    Prebuilds: "prebuilds",
};

export function round(value: number, places = 2): number {
    const factor = 10 ** places;
    return Math.round((value + Number.EPSILON) * factor) / factor;
}

function stripModified(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(stripModified);
    if (value && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value as Raw)
                .filter(([key]) => key !== "DateModified")
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([key, inner]) => [key, stripModified(inner)]),
        );
    }
    return value;
}

export function fingerprint(rawQuote: unknown): string {
    return createHash("sha256").update(JSON.stringify(stripModified(rawQuote))).digest("hex");
}

export function normaliseLine(lineType: LineType, raw: Raw): Line {
    const qty = Number(raw.Total?.Qty ?? 0);
    const unitSell = Number(raw.SellPrice?.ExDiscountExTax ?? raw.SellPrice?.ExTax ?? 0);
    const lineSell = Number(raw.Total?.Amount?.ExTax ?? 0);
    const base = {
        lineType,
        lineId: Number(raw.ID),
        qty,
        unitSell: round(unitSell, 4),
        lineSell: round(lineSell),
        displayOrder: typeof raw.DisplayOrder === "number" ? raw.DisplayOrder : null,
    };
    switch (lineType) {
        case "catalogs":
        case "prebuilds": {
            const item = raw.Catalog ?? raw.Prebuild ?? {};
            const partNo = item.PartNo || null;
            return {
                ...base,
                name: item.Name ?? "",
                logName: partNo ? `${partNo} ${item.Name}` : item.Name ?? "",
                partNo,
                unitCost: Number(raw.BasePrice ?? 0),
                basePrice: null,
                markupPercent: Number(raw.Markup ?? 0),
            };
        }
        case "oneOffs":
            return {
                ...base,
                name: raw.Description ?? "",
                logName: raw.Description ?? "",
                partNo: raw.PartNo || null,
                unitCost: Number(raw.EstimatedCost ?? 0),
                basePrice: null,
                markupPercent: Number(raw.Markup ?? 0),
            };
        case "labor":
            return {
                ...base,
                name: raw.LaborType?.Name ?? "",
                logName: raw.LaborType?.Name ?? "",
                partNo: null,
                unitCost: Number(raw.LaborRate ?? 0),
                basePrice: null,
                markupPercent: Number(raw.LaborMarkup ?? 0),
            };
        case "serviceFees":
            return {
                ...base,
                name: raw.ServiceFee?.Name ?? "",
                logName: raw.ServiceFee?.Name ?? "",
                partNo: null,
                unitCost: null,
                basePrice: Number(raw.BasePrice ?? 0),
                markupPercent: Number(raw.Markup ?? 0),
            };
    }
}

/** Quotes and jobs share the same section, cost centre and line layout in Simpro. */
export type RecordKind = "quotes" | "jobs";

function recordLinePath(kind: RecordKind, recordId: number, sectionId: number, costCentreId: number, lineType: LineType, lineId?: number) {
    const base = `${kind}/${recordId}/sections/${sectionId}/costCenters/${costCentreId}/${lineType}/`;
    return lineId === undefined ? base : `${base}${lineId}`;
}

export function linePath(quoteId: number, sectionId: number, costCentreId: number, lineType: LineType, lineId?: number) {
    return recordLinePath("quotes", quoteId, sectionId, costCentreId, lineType, lineId);
}

export function totalsFrom(raw: Raw): QuoteView["totals"] {
    const t = raw.Totals ?? {};
    return {
        sellExTax: Number(raw.Total?.ExTax ?? 0),
        sellIncTax: Number(raw.Total?.IncTax ?? 0),
        materialsCost: Number(t.MaterialsCost?.Estimate ?? 0),
        labourCost: Number(t.ResourcesCost?.Labor?.Estimate ?? 0),
        overhead: Number(t.ResourcesCost?.Overhead?.Estimate ?? 0),
        labourHours: Number(t.ResourcesCost?.LaborHours?.Estimate ?? 0),
        grossProfit: Number(t.GrossProfitLoss?.Estimate ?? 0),
        grossMarginPercent: Number(t.GrossMargin?.Estimate ?? 0),
        nettProfit: Number(t.NettProfitLoss?.Estimate ?? 0),
        nettMarginPercent: Number(t.NettMargin?.Estimate ?? 0),
    };
}

/** The quote's totals only, from its header. One request, so it stays fast on large quotes. */
export async function readTotals(client: SimproClient, quoteId: number): Promise<QuoteView["totals"]> {
    return totalsFrom(await client.get<Raw>(`quotes/${quoteId}`));
}

/** Fields each line list must return. Confirmed against live Simpro to match the per-line detail. */
export const LINE_COLUMNS: Record<LineType, string> = {
    catalogs: "ID,Catalog,BasePrice,Markup,SellPrice,Total,DisplayOrder",
    prebuilds: "ID,Prebuild,BasePrice,Markup,SellPrice,Total,DisplayOrder",
    oneOffs: "ID,Description,PartNo,EstimatedCost,Markup,SellPrice,Total,DisplayOrder",
    labor: "ID,LaborType,LaborRate,LaborMarkup,SellPrice,Total",
    serviceFees: "ID,ServiceFee,BasePrice,Markup,SellPrice,Total,DisplayOrder",
};
const CENTRE_COLUMNS = "ID,Name,CostCenter,ItemsLocked,Total";

/** Requests in flight at once while reading. The client still caps the rate. */
const READ_CONCURRENCY = 6;

/** Runs work over items with limited concurrency, keeping results in input order. */
export async function mapLimit<T, R>(items: T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
    const results = new Array<R>(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await work(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return results;
}

/** Limits a read to some cost centres: those named, plus those holding the named lines. */
export type ReadScope = {
    costCentreIds?: number[];
    lines?: { lineType: LineType; lineId: number }[];
};

/**
 * Reads a quote with full line detail. display=all leaves out one-off costs, display
 * order and cost centre types, so cost centres and lines are read separately, using list
 * endpoints with explicit columns.
 *
 * With a scope, only the cost centres in it are read in detail and returned, so plans on a
 * large quote stay fast. Sections are always all returned. The fingerprint still covers the
 * whole overview, which includes every line's qty and price, so a change anywhere on the
 * quote is still noticed between plan and apply.
 */
export async function readQuote(client: SimproClient, quoteId: number, scope?: ReadScope): Promise<QuoteView> {
    const { raw, sections, wanted, detailed } = await readStructure(client, "quotes", quoteId, scope);
    return {
        quoteId,
        name: raw.Name ?? "",
        customer: customerName(raw),
        stage: raw.Stage ?? "",
        status: raw.Status?.Name ?? null,
        isClosed: Boolean(raw.IsClosed),
        jobNo: raw.JobNo ?? null,
        totals: totalsFrom(raw),
        sections,
        scope: wanted === null ? null : [...wanted].sort((x, y) => x - y),
        fingerprint: fingerprint({ raw, detailed }),
    };
}

export function customerName(raw: Raw): string | null {
    return raw.Customer?.CompanyName || [raw.Customer?.GivenName, raw.Customer?.FamilyName].filter(Boolean).join(" ") || null;
}

/** Reads a quote's or job's header and its sections, cost centres and lines. */
export async function readStructure(client: SimproClient, kind: RecordKind, recordId: number, scope?: ReadScope) {
    const raw = await client.get<Raw>(`${kind}/${recordId}`, { display: "all" });
    const rawSections = (raw.Sections ?? []) as Raw[];

    let wanted: Set<number> | null = null;
    if (scope) {
        wanted = new Set(scope.costCentreIds ?? []);
        const lineKeys = new Set((scope.lines ?? []).map((line) => `${line.lineType}:${line.lineId}`));
        for (const rawSection of rawSections) {
            for (const rawCentre of (rawSection.CostCenters ?? []) as Raw[]) {
                for (const [key, lineType] of Object.entries(ITEM_KEYS)) {
                    if (((rawCentre.Items?.[key] ?? []) as Raw[]).some((item) => lineKeys.has(`${lineType}:${item.ID}`))) wanted.add(Number(rawCentre.ID));
                }
            }
        }
    }
    const included = (rawCentre: Raw) => wanted === null || wanted.has(Number(rawCentre.ID));

    // A full read lists cost centres per section; a scoped one reads just the ones it needs.
    const centreDetail = new Map<number, Raw>();
    if (wanted === null) {
        const lists = await mapLimit(rawSections, READ_CONCURRENCY, (rawSection) =>
            client.getAll<Raw>(`${kind}/${recordId}/sections/${rawSection.ID}/costCenters/`, { columns: CENTRE_COLUMNS }));
        for (const row of lists.flat()) centreDetail.set(Number(row.ID), row);
    } else {
        const targets = rawSections.flatMap((rawSection) =>
            ((rawSection.CostCenters ?? []) as Raw[]).filter(included).map((rawCentre) => ({ sectionId: rawSection.ID, centreId: rawCentre.ID })));
        const rows = await mapLimit(targets, READ_CONCURRENCY, (target) =>
            client.get<Raw>(`${kind}/${recordId}/sections/${target.sectionId}/costCenters/${target.centreId}`));
        for (const row of rows) centreDetail.set(Number(row.ID), row);
    }

    type LineList = { sectionId: number; centreId: number; lineType: LineType; ids: number[] };
    const lineLists: LineList[] = [];
    for (const rawSection of rawSections) {
        for (const rawCentre of ((rawSection.CostCenters ?? []) as Raw[]).filter(included)) {
            for (const [key, lineType] of Object.entries(ITEM_KEYS)) {
                const ids = ((rawCentre.Items?.[key] ?? []) as Raw[]).map((item) => Number(item.ID));
                if (ids.length > 0) lineLists.push({ sectionId: rawSection.ID, centreId: rawCentre.ID, lineType, ids });
            }
        }
    }
    const rows = await mapLimit(lineLists, READ_CONCURRENCY, async (list) => {
        const listed = await client.getAll<Raw>(recordLinePath(kind, recordId, list.sectionId, list.centreId, list.lineType), { columns: LINE_COLUMNS[list.lineType] });
        const byId = new Map(listed.map((row) => [Number(row.ID), row]));
        // Keep the overview's order, and read any line the list missed on its own.
        return Promise.all(list.ids.map((id) => byId.get(id) ?? client.get<Raw>(recordLinePath(kind, recordId, list.sectionId, list.centreId, list.lineType, id))));
    });
    const linesFor = new Map(lineLists.map((list, index) => [`${list.centreId}:${list.lineType}`, rows[index]]));

    const sections: Section[] = [];
    const detailed: unknown[] = [];
    for (const rawSection of rawSections) {
        const costCentres: CostCentre[] = [];
        for (const rawCentre of ((rawSection.CostCenters ?? []) as Raw[]).filter(included)) {
            const centre = centreDetail.get(Number(rawCentre.ID));
            if (!centre) throw new Error(`Cost centre ${rawCentre.ID} is missing from section ${rawSection.ID}'s list.`);
            detailed.push({ ItemsLocked: centre.ItemsLocked, Type: centre.CostCenter, Id: centre.ID });
            const lines: Line[] = [];
            for (const lineType of Object.values(ITEM_KEYS)) {
                for (const full of linesFor.get(`${rawCentre.ID}:${lineType}`) ?? []) {
                    detailed.push(full);
                    lines.push(normaliseLine(lineType, full));
                }
            }
            lines.sort((a, b) => (a.displayOrder ?? Number.MAX_SAFE_INTEGER) - (b.displayOrder ?? Number.MAX_SAFE_INTEGER));
            costCentres.push({
                costCentreId: Number(rawCentre.ID),
                name: rawCentre.Name ?? "",
                typeId: centre.CostCenter?.ID ?? null,
                typeName: centre.CostCenter?.Name ?? null,
                itemsLocked: Boolean(centre.ItemsLocked),
                sellExTax: Number(centre.Total?.ExTax ?? 0),
                lines,
            });
        }
        const costCentreOrder = [...((rawSection.CostCenters ?? []) as Raw[])]
            .sort((a, b) => Number(a.DisplayOrder ?? 0) - Number(b.DisplayOrder ?? 0))
            .map((rawCentre) => ({ costCentreId: Number(rawCentre.ID), name: rawCentre.Name ?? "" }));
        sections.push({
            sectionId: Number(rawSection.ID),
            name: rawSection.Name ?? "",
            displayOrder: typeof rawSection.DisplayOrder === "number" ? rawSection.DisplayOrder : null,
            costCentres,
            costCentreOrder,
        });
    }

    return { raw, sections, wanted, detailed };
}

export function findLine(quote: QuoteView, lineType: LineType, lineId: number) {
    for (const section of quote.sections) {
        for (const centre of section.costCentres) {
            const line = centre.lines.find((candidate) => candidate.lineType === lineType && candidate.lineId === lineId);
            if (line) return { section, centre, line };
        }
    }
    return null;
}

export function findCostCentre(quote: QuoteView, costCentreId: number) {
    for (const section of quote.sections) {
        const centre = section.costCentres.find((candidate) => candidate.costCentreId === costCentreId);
        if (centre) return { section, centre };
    }
    return null;
}
