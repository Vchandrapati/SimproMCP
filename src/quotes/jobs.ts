import type { SimproClient } from "../simpro/client.ts";
import { customerName, readStructure, round, totalsFrom, type QuoteView, type Section } from "./read.ts";

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

export const JOB_LIST_COLUMNS = "ID,Name,Customer,Site,Stage,Status,Total,DateIssued,ConvertedFromQuote";

export type JobSummary = {
    jobId: number;
    name: string;
    customer: string | null;
    site: string | null;
    stage: string;
    status: string | null;
    sellExTax: number | null;
    dateIssued: string | null;
    fromQuoteId: number | null;
};

export type JobView = JobSummary & {
    type: string | null;
    orderNo: string | null;
    dueDate: string | null;
    completedDate: string | null;
    salesperson: string | null;
    projectManager: string | null;
    technicians: string[];
    isVariation: boolean;
    /** Estimates, the same figures get_quote reports for a quote. */
    totals: QuoteView["totals"];
    /** Costs booked against the job so far, and how much has been invoiced. */
    actual: { materialsCost: number; labourCost: number; labourHours: number; invoicedExTax: number; invoicedPercent: number };
    sections: Omit<Section, "costCentreOrder">[];
};

function text(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
}

export function summariseJob(raw: Raw): JobSummary {
    return {
        jobId: Number(raw.ID),
        name: text(raw.Name) ?? "",
        customer: customerName(raw),
        site: text(raw.Site?.Name),
        stage: raw.Stage ?? "",
        status: raw.Status?.Name ?? null,
        sellExTax: raw.Total?.ExTax ?? null,
        dateIssued: raw.DateIssued ?? null,
        fromQuoteId: raw.ConvertedFromQuote?.ID ?? null,
    };
}

/** Reads a job with full line detail, using the same reader as quotes. Contact details are left out. */
export async function readJob(client: SimproClient, jobId: number): Promise<JobView> {
    const { raw, sections } = await readStructure(client, "jobs", jobId);
    const t = raw.Totals ?? {};
    const technicians = [raw.Technician, ...(raw.Technicians ?? [])]
        .map((person: Raw | null) => text(person?.Name))
        .filter((name): name is string => name !== null);
    return {
        ...summariseJob({ ...raw, ID: jobId }),
        type: raw.Type ?? null,
        orderNo: text(raw.OrderNo),
        dueDate: raw.DueDate ?? null,
        completedDate: raw.CompletedDate ?? null,
        salesperson: text(raw.Salesperson?.Name),
        projectManager: text(raw.ProjectManager?.Name),
        technicians: [...new Set(technicians)],
        isVariation: Boolean(raw.IsVariation),
        totals: totalsFrom(raw),
        actual: {
            materialsCost: round(Number(t.MaterialsCost?.Actual ?? 0)),
            labourCost: round(Number(t.ResourcesCost?.Labor?.Actual ?? 0)),
            labourHours: round(Number(t.ResourcesCost?.LaborHours?.Actual ?? 0)),
            invoicedExTax: round(Number(t.InvoicedValue ?? 0)),
            invoicedPercent: round(Number(t.InvoicePercentage ?? 0)),
        },
        sections: sections.map(({ costCentreOrder: _order, ...section }) => section),
    };
}
