import { errorDetail, type SimproClient } from "../simpro/client.ts";
import { QuoteBusyError, withQuoteLock } from "../simpro/locks.ts";
import { PlanRefused, refuseUneditable, type Expected, type PlanStep } from "./plan.ts";
import { verifyPlan } from "./planToken.ts";
import { LINE_COLUMNS, linePath, normaliseLine, readQuote, readTotals, round, type LineType, type QuoteView } from "./read.ts";

export type AuditLog = {
    /** Must succeed before anything is written. */
    start(entry: { planId: string; quoteId: number; requestedBy: string; steps: PlanStep[] }): Promise<string>;
    finish(auditId: string, outcome: { status: string; results: StepResult[]; totals: unknown }): Promise<void>;
};

export type StepResult = {
    step: number;
    action: string;
    status: "done" | "mismatch" | "not_written";
    createdId?: number;
    actual?: unknown;
    problem?: string;
};

export type ApplyResult = {
    status: "complete" | "stopped_quote_busy" | "stopped_error" | "stopped_mismatch";
    quoteId: number;
    results: StepResult[];
    notAttempted: string[];
    message: string;
    totals?: QuoteView["totals"];
};

type Raw = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Created = { sections: Map<string, number>; costCentres: Map<string, { sectionId: number; costCentreId: number }> };

const TOLERANCE = 0.011;

function mismatches(expect: Expected, actual: Record<string, unknown>): string[] {
    const problems: string[] = [];
    for (const [key, wanted] of Object.entries(expect)) {
        const got = actual[key];
        if (Array.isArray(wanted) || typeof wanted === "string") {
            if (JSON.stringify(got) !== JSON.stringify(wanted)) problems.push(`${key} is ${JSON.stringify(got)}, expected ${JSON.stringify(wanted)}`);
            continue;
        }
        if (typeof got !== "number" || Math.abs(got - (wanted as number)) > TOLERANCE) {
            problems.push(`${key} is ${String(got)}, expected ${round(wanted as number, 4)}`);
        }
    }
    return problems;
}

function requirePath(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
}

/** Runs one write and reads the record back, returning what's now in Simpro. */
async function runStep(client: SimproClient, quoteId: number, step: PlanStep, created: Created) {
    const { target } = step;
    const write = <T>(work: () => Promise<T>) => withQuoteLock(client, quoteId, work);

    switch (target.kind) {
        case "new_section": {
            const made = await write(() => client.post<Raw>(`quotes/${quoteId}/sections/`, step.body));
            if (step.ref) created.sections.set(step.ref, made.ID);
            return { createdId: made.ID as number, actual: { name: made.Name } };
        }
        case "new_cost_centre": {
            const sectionId = target.sectionId ?? created.sections.get(target.sectionRef ?? "");
            requirePath(sectionId, `Section ref "${target.sectionRef}" wasn't created.`);
            const base = `quotes/${quoteId}/sections/${sectionId}/costCenters/`;
            const made = await write(() => client.post<Raw>(base, step.body));
            if (step.ref) created.costCentres.set(step.ref, { sectionId, costCentreId: made.ID });
            const after = await client.get<Raw>(`${base}${made.ID}`);
            return { createdId: made.ID as number, actual: { typeId: after.CostCenter?.ID, name: after.Name } };
        }
        case "new_line": {
            const owner = target.costCentreRef
                ? created.costCentres.get(target.costCentreRef)
                : { sectionId: target.sectionId, costCentreId: target.costCentreId };
            requirePath(owner?.sectionId && owner.costCentreId, `Cost centre ref "${target.costCentreRef}" wasn't created.`);
            const made = await write(() => client.post<Raw>(linePath(quoteId, owner.sectionId as number, owner.costCentreId as number, target.lineType), step.body));
            const after = await client.get<Raw>(linePath(quoteId, owner.sectionId as number, owner.costCentreId as number, target.lineType, made.ID));
            return { createdId: made.ID as number, actual: normaliseLine(target.lineType, after) };
        }
        case "line": {
            const path = linePath(quoteId, target.sectionId, target.costCentreId, target.lineType, target.lineId);
            await write(() => client.patch(path, step.body));
            return { actual: normaliseLine(target.lineType as LineType, await client.get<Raw>(path)) };
        }
        case "cost_centre": {
            const path = `quotes/${quoteId}/sections/${target.sectionId}/costCenters/${target.costCentreId}`;
            await write(() => client.patch(path, step.body));
            const after = await client.get<Raw>(path);
            return { actual: { typeId: after.CostCenter?.ID, name: after.Name } };
        }
        case "cost_centre_order": {
            const base = `quotes/${quoteId}/sections/${target.sectionId}/costCenters/`;
            await write(() => client.patch(`${base}${target.costCentreId}`, step.body));
            return { actual: { order: await orderOf(client, base) } };
        }
        case "section_name": {
            // The bulk section endpoint is already allowed for moves, so renames use it too.
            const results = await write(() => client.patch<{ status: number }[]>(`quotes/${quoteId}/sections/multiple/`, [{ ID: target.sectionId, ...step.body }]));
            const failed = (Array.isArray(results) ? results : []).filter((item) => item.status < 200 || item.status >= 300);
            if (failed.length > 0) throw new Error("Simpro refused the new section name.");
            const rows = await client.getAll<{ ID: number; Name?: string }>(`quotes/${quoteId}/sections/`, { columns: "ID,Name" });
            return { actual: { name: rows.find((row) => Number(row.ID) === target.sectionId)?.Name } };
        }
        case "section_order": {
            const results = await write(() => client.patch<{ status: number }[]>(`quotes/${quoteId}/sections/multiple/`, step.body.order));
            const failed = (Array.isArray(results) ? results : []).filter((item) => item.status < 200 || item.status >= 300);
            if (failed.length > 0) throw new Error(`Simpro refused ${failed.length} of the section positions.`);
            return { actual: { order: await orderOf(client, `quotes/${quoteId}/sections/`) } };
        }
    }
}

/** IDs in a section or cost centre list, top to bottom. */
async function orderOf(client: SimproClient, listPath: string): Promise<number[]> {
    const rows = await client.getAll<{ ID: number; DisplayOrder?: number }>(listPath, { columns: "ID,DisplayOrder" });
    return rows.sort((a, b) => (a.DisplayOrder ?? 0) - (b.DisplayOrder ?? 0)).map((row) => Number(row.ID));
}

/** Most lines sent in one /multiple/ request. Simpro staff suggest batches of 50 to 100. */
export const BULK_SIZE = 50;

/** Consecutive steps that write to the same cost centre and line type can share one request. */
function bulkKey(step: PlanStep): string | null {
    const t = step.target;
    if (t.kind === "new_line") return `new:${t.lineType}:${t.costCentreRef ?? `${t.sectionId}/${t.costCentreId}`}`;
    if (t.kind === "line") return `line:${t.lineType}:${t.sectionId}/${t.costCentreId}`;
    return null;
}

/** Splits steps into runs sent as one request each. A line changed twice starts a new run, so every write is checked. */
export function groupSteps(steps: PlanStep[]): PlanStep[][] {
    const groups: PlanStep[][] = [];
    let lineIds = new Set<number>();
    for (const step of steps) {
        const key = bulkKey(step);
        const current = groups.at(-1);
        const lineId = step.target.kind === "line" ? step.target.lineId : undefined;
        const joins = key !== null && current !== undefined && current.length < BULK_SIZE
            && bulkKey(current[0]) === key && (lineId === undefined || !lineIds.has(lineId));
        if (joins) {
            current.push(step);
        } else {
            groups.push([step]);
            lineIds = new Set();
        }
        if (lineId !== undefined) lineIds.add(lineId);
    }
    return groups;
}

type BatchItem = { status: number; headers?: Record<string, unknown>; body?: string | null };
type BulkOutcome = { createdId?: number; actual?: Record<string, unknown>; problem?: string };

/**
 * Writes a run of line steps with one /multiple/ request, then reads them back with one
 * list request. Confirmed live on 2026-11-16: Simpro answers with one result per line, in
 * order, applies each line on its own (a bad line doesn't stop the others), keeps the
 * order sent, and drops the lock afterwards like a single write.
 */
async function runBulk(client: SimproClient, quoteId: number, group: PlanStep[], created: Created): Promise<BulkOutcome[]> {
    const first = group[0].target;
    if (first.kind !== "new_line" && first.kind !== "line") throw new Error("Only line steps can be written in bulk.");
    const lineType = first.lineType as LineType;
    let sectionId = first.sectionId;
    let costCentreId = first.costCentreId;
    if (first.kind === "new_line" && first.costCentreRef) {
        const owner = created.costCentres.get(first.costCentreRef);
        requirePath(owner, `Cost centre ref "${first.costCentreRef}" wasn't created.`);
        ({ sectionId, costCentreId } = owner);
    }
    requirePath(sectionId && costCentreId, "The cost centre for these lines is unknown.");
    const listPath = linePath(quoteId, sectionId, costCentreId, lineType);
    const bulkPath = `${listPath}multiple/`;

    const items = await withQuoteLock(client, quoteId, () => first.kind === "new_line"
        ? client.post<BatchItem[]>(bulkPath, group.map((step) => step.body))
        : client.patch<BatchItem[]>(bulkPath, group.map((step) => ({ ID: (step.target as { lineId: number }).lineId, ...step.body }))));
    if (!Array.isArray(items) || items.length !== group.length) {
        throw new Error(`Simpro answered the bulk write with ${Array.isArray(items) ? items.length : "no"} results for ${group.length} lines, so check the quote before planning again.`);
    }

    const rows = await client.getAll<Record<string, unknown>>(listPath, { columns: LINE_COLUMNS[lineType] });
    const byId = new Map(rows.map((row) => [Number(row.ID), row]));
    return group.map((step, index) => {
        const item = items.find((candidate) => Number(candidate.headers?.["Batch-ID"]) === index) ?? items[index];
        if (item.status < 200 || item.status >= 300) {
            return { problem: `Simpro returned ${item.status}: ${item.body ? errorDetail(String(item.body)) : "no detail"}` };
        }
        const isNew = step.target.kind === "new_line";
        const id = step.target.kind === "line" ? step.target.lineId : Number(item.headers?.["Resource-ID"]);
        const row = byId.get(id);
        if (!row) return { createdId: isNew ? id : undefined, problem: `Line ${id} wasn't found when read back.` };
        return { createdId: isNew ? id : undefined, actual: normaliseLine(lineType, row) as unknown as Record<string, unknown> };
    });
}

export async function applyQuotePlan(
    client: SimproClient,
    audit: AuditLog,
    planToken: string,
    requestedBy: string,
    secret: string,
    now = Date.now(),
): Promise<ApplyResult> {
    const plan = verifyPlan(planToken, secret, now);
    if (plan.createdBy !== requestedBy) throw new PlanRefused("This plan was created by a different user.");

    const current = await readQuote(client, plan.quoteId, { costCentreIds: plan.costCentreIds });
    refuseUneditable(current);
    if (current.fingerprint !== plan.fingerprint) {
        throw new PlanRefused(`Quote ${plan.quoteId} has changed since this plan was made, so nothing was written. Read it again and create a new plan.`);
    }

    const auditId = await audit.start({ planId: plan.planId, quoteId: plan.quoteId, requestedBy, steps: plan.steps });
    const created: Created = { sections: new Map(), costCentres: new Map() };
    const results: StepResult[] = [];
    let status: ApplyResult["status"] = "complete";
    let message = `All ${plan.steps.length} changes were applied and checked.`;

    for (const group of groupSteps(plan.steps)) {
        const first = results.length + 1;
        const last = results.length + group.length;
        const range = group.length === 1 ? `Step ${first}` : `Steps ${first}-${last}`;
        try {
            const outcomes = group.length === 1
                ? [await runStep(client, plan.quoteId, group[0], created)]
                : await runBulk(client, plan.quoteId, group, created);
            const problems: string[] = [];
            for (const [index, step] of group.entries()) {
                const number = first + index;
                const outcome: BulkOutcome = outcomes[index];
                if (outcome.actual === undefined) {
                    results.push({ step: number, action: step.label, status: outcome.createdId ? "mismatch" : "not_written", createdId: outcome.createdId, problem: outcome.problem });
                    problems.push(`step ${number}: ${outcome.problem}`);
                    continue;
                }
                const differences = mismatches(step.expect, outcome.actual);
                if (differences.length > 0) {
                    results.push({ step: number, action: step.label, status: "mismatch", ...outcome, problem: differences.join("; ") });
                    problems.push(`step ${number}: ${differences.join("; ")}`);
                } else {
                    results.push({ step: number, action: step.label, status: "done", ...outcome });
                }
            }
            if (problems.length > 0) {
                status = "stopped_mismatch";
                message = group.length === 1
                    ? `Step ${first} was written, but Simpro's result differs from the plan: ${problems[0].replace(/^step \d+: /, "")}. Later steps were not run.`
                    : `${range} were sent together, and Simpro applies each line on its own. The rest of that group was written, but ${problems.join("; ")}. Later steps were not run. Read the quote again before planning the rest.`;
                break;
            }
        } catch (error) {
            const text = error instanceof Error ? error.message : String(error);
            for (const step of group.slice(results.length - (first - 1))) {
                results.push({ step: results.length + 1, action: step.label, status: "not_written", problem: text });
            }
            if (error instanceof QuoteBusyError) {
                status = "stopped_quote_busy";
                message = `${text} ${range} ${group.length === 1 ? "wasn't" : "weren't"} written.`;
            } else {
                status = "stopped_error";
                message = `${range} failed: ${text}`;
            }
            if (first > 1) message += " Earlier steps remain on the quote, so read it again before planning the rest.";
            break;
        }
    }

    const totals = await readTotals(client, plan.quoteId).catch(() => undefined);
    await audit.finish(auditId, { status, results, totals });
    return {
        status,
        quoteId: plan.quoteId,
        results,
        notAttempted: plan.steps.slice(results.length).map((step) => step.label),
        message,
        totals,
    };
}
