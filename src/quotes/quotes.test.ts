import assert from "node:assert/strict";
import { test } from "node:test";
import { applyQuotePlan, BULK_SIZE, groupSteps } from "./apply.ts";
import { latestQtyChange, restorableQty, type LogEntry } from "./history.ts";
import { readJob, summariseJob } from "./jobs.ts";
import { OperationList } from "./operations.ts";
import { marginToMarkup, PlanRefused, planQuoteChanges } from "./plan.ts";
import { signPlan, verifyPlan } from "./planToken.ts";
import { releaseQuoteLock } from "../simpro/locks.ts";
import { mapLimit, normaliseLine, readQuote, type Line } from "./read.ts";
import { BAD_CATALOG, CC, NEW_CC, NEW_S, Q, S, SECRET, catalogueLine, fakeSimpro, feeLine, labourLine, memoryAudit, oneOffLine } from "./testing.ts";

const standard = () => ({
    catalogs: [catalogueLine(1, 2)],
    oneOffs: [oneOffLine(2, 3)],
    serviceFees: [feeLine(3, 2)],
    labor: [labourLine(4, 4)],
});

function entry(id: number, message: string): LogEntry {
    return { id, message, staff: null, loggedAt: "" };
}

const CENTRE = `Cost Centre test (#${Q}-${CC})`;

async function plan(fake: ReturnType<typeof fakeSimpro>, operations: unknown[]) {
    return planQuoteChanges(fake.client, Q, OperationList.parse(operations), "Vikil", SECRET);
}

async function apply(fake: ReturnType<typeof fakeSimpro>, token: string, audit = memoryAudit().audit, person = "Vikil") {
    return applyQuotePlan(fake.client, audit as never, token, person, SECRET);
}

test("marginToMarkup converts 30% margin to about 42.86% markup", () => {
    assert.equal(Math.round(marginToMarkup(30) * 100) / 100, 42.86);
});

test("service fees report a price and no cost", () => {
    const line = normaliseLine("serviceFees", feeLine(3, 2));
    assert.equal(line.unitCost, null);
    assert.equal(line.basePrice, 120);
    assert.equal(line.lineSell, 240);
});

test("catalogue lines use the part number and name that the log uses", () => {
    assert.equal(normaliseLine("catalogs", catalogueLine(1, 2)).logName, "C-HM/HM-6 Kramer HDMI cable");
});

test("reads qty changes in live log wording", () => {
    const entries = [
        entry(1, `Added "C-HM/HM-6 Kramer HDMI cable" to ${CENTRE}`),
        entry(2, `Updated "C-HM/HM-6 Kramer HDMI cable" Qty from "2.00" to "0.00" for ${CENTRE}`),
    ];
    assert.deepEqual(latestQtyChange(entries, { logName: "C-HM/HM-6 Kramer HDMI cable", lineType: "catalogs" }, Q, CC), { entryId: 2, from: 2, to: 0 });
});

test("reads labour's different wording", () => {
    const entries = [entry(1, `Updated "AV Installer" Labour Estimated Time from "4 hrs" to "0 hrs" for ${CENTRE}`)];
    assert.deepEqual(latestQtyChange(entries, { logName: "AV Installer", lineType: "labor" }, Q, CC), { entryId: 1, from: 4, to: 0 });
});

test("ignores log entries from another cost centre", () => {
    const entries = [entry(1, `Updated "AV Installer" Labour Estimated Time from "4 hrs" to "0 hrs" for Cost Centre x (#${Q}-999)`)];
    assert.equal(latestQtyChange(entries, { logName: "AV Installer", lineType: "labor" }, Q, CC), null);
});

test("doesn't confuse a similar name with the same prefix", () => {
    const entries = [entry(1, `Updated "AV Installer 2" Labour Estimated Time from "9 hrs" to "0 hrs" for ${CENTRE}`)];
    assert.equal(latestQtyChange(entries, { logName: "AV Installer", lineType: "labor" }, Q, CC), null);
});

test("restore refuses when the same item is twice in a cost centre", () => {
    const line = normaliseLine("catalogs", catalogueLine(1, 0));
    const twin = normaliseLine("catalogs", catalogueLine(5, 1));
    const result = restorableQty([entry(1, `Updated "${line.logName}" Qty from "2.00" to "0.00" for ${CENTRE}`)], line, [line, twin], Q, CC);
    assert.equal(result.ok, false);
});

test("restore refuses when the newest change didn't go to 0", () => {
    const line: Line = normaliseLine("catalogs", catalogueLine(1, 0));
    const entries = [
        entry(1, `Updated "${line.logName}" Qty from "2.00" to "0.00" for ${CENTRE}`),
        entry(2, `Updated "${line.logName}" Qty from "0.00" to "3.00" for ${CENTRE}`),
    ];
    assert.equal(restorableQty(entries, line, [line], Q, CC).ok, false);
});

test("the schema refuses cost 0, qty 0 on update, real deletes and moving labour", () => {
    assert.equal(OperationList.safeParse([{ op: "update_line", lineType: "oneOffs", lineId: 1, cost: 0 }]).success, false);
    assert.equal(OperationList.safeParse([{ op: "update_line", lineType: "oneOffs", lineId: 1, qty: 0 }]).success, false);
    assert.equal(OperationList.safeParse([{ op: "delete_line", lineType: "oneOffs", lineId: 1 }]).success, false);
    assert.equal(OperationList.safeParse([{ op: "move_line", lineType: "labor", lineId: 1, position: 1 }]).success, false);
});

test("planning writes nothing to Simpro", async () => {
    const fake = fakeSimpro(standard());
    await plan(fake, [{ op: "remove_line", lineType: "catalogs", lineId: 1 }]);
    assert.deepEqual(fake.calls.filter((call) => !call.startsWith("GET")), []);
});

test("a cost change predicts the sell price moving and warns about it", async () => {
    const fake = fakeSimpro(standard());
    const result = await plan(fake, [{ op: "update_line", lineType: "catalogs", lineId: 1, cost: 20 }]);
    assert.deepEqual(result.changes[0].after, { qty: 2, unitSell: 40, lineSell: 80 });
    assert.match(result.changes[0].warnings[0], /moves from 25.2 to 40/);
    assert.equal(Math.round((result.totals.predictedSellExTax - result.totals.currentSellExTax) * 100) / 100, 29.6);
});

test("a service fee can't take a cost", async () => {
    const fake = fakeSimpro(standard());
    await assert.rejects(plan(fake, [{ op: "update_line", lineType: "serviceFees", lineId: 3, cost: 50 }]), PlanRefused);
});

test("only one pricing input is allowed per line", async () => {
    const fake = fakeSimpro(standard());
    await assert.rejects(plan(fake, [{ op: "update_line", lineType: "catalogs", lineId: 1, markupPercent: 50, sellPrice: 40 }]), /only one/);
});

test("new lines with Simpro default pricing are flagged as unknown", async () => {
    const fake = fakeSimpro(standard());
    const result = await plan(fake, [{ op: "add_catalogue_item", costCentreId: CC, catalogId: 40020, qty: 1 }]);
    assert.equal(result.totals.includesUnknownPricing, true);
});

test("plans refuse quotes that aren't in progress, unknown lines and archived types", async () => {
    const complete = fakeSimpro(standard());
    complete.state.stage = "Complete";
    await assert.rejects(plan(complete, [{ op: "remove_line", lineType: "catalogs", lineId: 1 }]), /stage Complete/);
    const sent = fakeSimpro(standard());
    sent.state.status = "Quote: Sent to Client";
    await assert.rejects(plan(sent, [{ op: "remove_line", lineType: "catalogs", lineId: 1 }]), /Sent to Client/);
    const fake = fakeSimpro(standard());
    await assert.rejects(plan(fake, [{ op: "remove_line", lineType: "catalogs", lineId: 999 }]), /isn't on quote/);
    await assert.rejects(plan(fake, [{ op: "set_cost_centre_type", costCentreId: CC, typeId: 99 }]), /archived/);
});

test("refs must be declared before use", async () => {
    const fake = fakeSimpro(standard());
    await assert.rejects(plan(fake, [{ op: "add_cost_centre", sectionRef: "s", typeId: 44, name: "x" }]), /earlier in the plan/);
});

test("applying takes the lock before each write and treats the dropped lock as normal", async () => {
    const fake = fakeSimpro(standard());
    const { planToken } = await plan(fake, [
        { op: "update_line", lineType: "catalogs", lineId: 1, qty: 5 },
        { op: "remove_line", lineType: "oneOffs", lineId: 2 },
    ]);
    fake.calls.length = 0;
    const result = await apply(fake, planToken);
    assert.equal(result.status, "complete");
    const writes = fake.calls.filter((call) => !call.startsWith("GET"));
    assert.deepEqual(writes.map((call) => call.split(" ")[0]), ["POST", "PATCH", "POST", "PATCH"]);
    assert.equal(fake.state.lines.catalogs[0].Total.Qty, 5);
    assert.equal(fake.state.lines.oneOffs[0].Total.Qty, 0);
    assert.equal(fake.state.lines.oneOffs[0].EstimatedCost, 100, "remove keeps the cost");
});

test("remove and restore round trip through the log", async () => {
    const fake = fakeSimpro(standard());
    await apply(fake, (await plan(fake, [{ op: "remove_line", lineType: "labor", lineId: 4 }])).planToken);
    assert.equal(fake.state.lines.labor[0].Total.Qty, 0);
    fake.state.logs.push({ ID: 1, Message: `Updated "AV Installer" Labour Estimated Time from "4 hrs" to "0 hrs" for ${CENTRE}` });
    const restore = await plan(fake, [{ op: "restore_line", lineType: "labor", lineId: 4 }]);
    assert.equal((await apply(fake, restore.planToken)).status, "complete");
    assert.equal(fake.state.lines.labor[0].Total.Qty, 4);
});

test("a plan can build a section, cost centre and lines using refs", async () => {
    const fake = fakeSimpro({});
    const { planToken } = await plan(fake, [
        { op: "add_section", ref: "s", name: "test" },
        { op: "add_cost_centre", ref: "c", sectionRef: "s", typeId: 44, name: "new centre" },
        { op: "add_one_off", costCentreRef: "c", description: "Thing", qty: 2, cost: 100, markupPercent: 25 },
        { op: "add_service_fee", costCentreRef: "c", serviceFeeId: 2, qty: 1, price: 120 },
    ]);
    const result = await apply(fake, planToken);
    assert.equal(result.status, "complete");
    assert.ok(fake.calls.includes(`POST quotes/${Q}/sections/${NEW_S}/costCenters/`));
    assert.ok(fake.calls.includes(`POST quotes/${Q}/sections/${NEW_S}/costCenters/${NEW_CC}/oneOffs/`));
    assert.equal(fake.state.lines[`${NEW_CC}:oneOffs`][0].Total.Amount.ExTax, 250);
});

test("apply refuses if the quote changed after planning, and writes nothing", async () => {
    const fake = fakeSimpro(standard());
    const { planToken } = await plan(fake, [{ op: "remove_line", lineType: "catalogs", lineId: 1 }]);
    fake.state.lines.oneOffs[0].Total.Qty = 9;
    fake.calls.length = 0;
    await assert.rejects(apply(fake, planToken), /has changed since/);
    assert.deepEqual(fake.calls.filter((call) => !call.startsWith("GET")), []);
});

test("a modified time alone doesn't invalidate a plan", async () => {
    const fake = fakeSimpro(standard());
    const { planToken } = await plan(fake, [{ op: "remove_line", lineType: "catalogs", lineId: 1 }]);
    fake.state.lines.catalogs[0].DateModified = "2030-01-01T00:00:00+11:00";
    assert.equal((await apply(fake, planToken)).status, "complete");
});

test("if someone opens the quote partway, it stops and reports what was written", async () => {
    const fake = fakeSimpro(standard());
    const { planToken } = await plan(fake, [
        { op: "update_line", lineType: "catalogs", lineId: 1, qty: 5 },
        { op: "update_line", lineType: "oneOffs", lineId: 2, qty: 7 },
        { op: "update_line", lineType: "labor", lineId: 4, qty: 8 },
    ]);
    fake.state.lockedAfterWrites = 1;
    const { audit, entries } = memoryAudit();
    const result = await apply(fake, planToken, audit);
    assert.equal(result.status, "stopped_quote_busy");
    assert.match(result.message, /locked by Shaun Peffer/);
    assert.deepEqual(result.results.map((step) => step.status), ["done", "not_written"]);
    assert.equal(result.notAttempted.length, 1);
    assert.equal(fake.state.lines.oneOffs[0].Total.Qty, 3);
    assert.equal(entries[0].finished?.status, "stopped_quote_busy");
});

test("if Simpro's result differs from the plan, it stops", async () => {
    const fake = fakeSimpro(standard());
    const { planToken } = await plan(fake, [
        { op: "update_line", lineType: "catalogs", lineId: 1, qty: 5 },
        { op: "update_line", lineType: "oneOffs", lineId: 2, qty: 7 },
    ]);
    fake.state.corruptWrites = true;
    const result = await apply(fake, planToken);
    assert.equal(result.status, "stopped_mismatch");
    assert.equal(result.results.length, 1);
    assert.equal(result.notAttempted.length, 1);
});

test("nothing is written if the audit log can't start", async () => {
    const fake = fakeSimpro(standard());
    const { planToken } = await plan(fake, [{ op: "remove_line", lineType: "catalogs", lineId: 1 }]);
    fake.calls.length = 0;
    const audit = { start: async () => { throw new Error("audit down"); }, finish: async () => {} };
    await assert.rejects(apply(fake, planToken, audit as never), /audit down/);
    assert.deepEqual(fake.calls.filter((call) => !call.startsWith("GET")), []);
});

test("a plan can't be applied by another person", async () => {
    const fake = fakeSimpro(standard());
    const { planToken } = await plan(fake, [{ op: "remove_line", lineType: "catalogs", lineId: 1 }]);
    await assert.rejects(apply(fake, planToken, memoryAudit().audit, "Someone Else"), /different user/);
});

test("plan tokens reject tampering, the wrong secret and expiry", () => {
    const plan1 = { version: 2 as const, planId: "p", quoteId: Q, costCentreIds: [], fingerprint: "f", createdBy: "V", expiresAt: 1000, steps: [] };
    const token = signPlan(plan1, SECRET);
    assert.equal(verifyPlan(token, SECRET, 500).quoteId, Q);
    assert.throws(() => verifyPlan(token, "other-secret-other-secret-other-secret", 500), /signature/);
    assert.throws(() => verifyPlan(token, SECRET, 2000), /expired/);
    const altered = `${Buffer.from(JSON.stringify({ ...plan1, quoteId: 1 })).toString("base64url")}.${token.split(".")[1]}`;
    assert.throws(() => verifyPlan(altered, SECRET, 500), /signature/);
});

test("the section constant matches the fake's existing cost centre", () => {
    assert.equal(fakeSimpro({}).state.costCentres[0].SectionID, S);
});

test("apply refuses a quote whose status moved on after planning", async () => {
    const fake = fakeSimpro(standard());
    const planned = await plan(fake, [{ op: "update_line", lineType: "catalogs", lineId: 1, qty: 5 }]);
    fake.state.status = "Quote: Sent to Client";
    await assert.rejects(apply(fake, planned.planToken), /Sent to Client/);
    assert.ok(!fake.calls.some((call) => call.startsWith("PATCH")));
});

test("reading a quote lists lines per cost centre instead of fetching each line", async () => {
    const fake = fakeSimpro(standard());
    const quote = await readQuote(fake.client, Q);
    assert.equal(quote.sections[0].costCentres[0].lines.length, 4);
    assert.ok(!fake.calls.some((call) => /\/costCenters\/\d+\/\w+\/\d+$/.test(call)), "no per-line GETs");
    assert.ok(!fake.calls.some((call) => /\/costCenters\/\d+$/.test(call)), "no per-cost-centre GETs");
});

test("mapLimit keeps input order and caps concurrency", async () => {
    let running = 0;
    let peak = 0;
    const out = await mapLimit([5, 1, 3, 2, 4], 2, async (n) => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((done) => setTimeout(done, n));
        running--;
        return n * 10;
    });
    assert.deepEqual(out, [50, 10, 30, 20, 40]);
    assert.equal(peak, 2);
});

test("a failed write releases the lock, and apply reads only the totals afterwards", async () => {
    const fake = fakeSimpro(standard());
    const { planToken } = await plan(fake, [{ op: "update_line", lineType: "catalogs", lineId: 1, qty: 5 }]);
    // Send the PATCH to a line that doesn't exist, so the write fails after the lock is taken.
    const patch = fake.client.patch.bind(fake.client);
    fake.client.patch = (path: string, body: unknown) => patch(path.replace(/\/\d+$/, "/999"), body);
    fake.calls.length = 0;
    const result = await apply(fake, planToken);
    assert.equal(result.status, "stopped_error");
    const writes = fake.calls.filter((call) => !call.startsWith("GET")).map((call) => call.split(" ")[0]);
    assert.deepEqual(writes, ["POST", "PATCH", "DELETE"]);
    assert.equal(fake.calls.at(-1), `GET quotes/${Q}`, "only the quote header is read afterwards");
});

/** A second cost centre in the same section, with one catalogue line, that plans below don't touch. */
function withOtherCentre() {
    const fake = fakeSimpro(standard());
    const OTHER = CC + 1;
    fake.state.costCentres.push({ ID: OTHER, SectionID: S, Name: "Other", CostCenter: { ID: 44, Name: "Corporate" }, ItemsLocked: false });
    fake.state.lines[`${OTHER}:catalogs`] = [catalogueLine(50, 1)];
    return { fake, OTHER };
}

test("plans and applies read only the cost centres they touch", async () => {
    const { fake, OTHER } = withOtherCentre();
    const { planToken } = await plan(fake, [{ op: "update_line", lineType: "catalogs", lineId: 1, qty: 5 }]);
    assert.ok(!fake.calls.some((call) => call.includes(`costCenters/${OTHER}`)), "planning doesn't read the other cost centre");
    fake.calls.length = 0;
    const result = await apply(fake, planToken);
    assert.equal(result.status, "complete");
    assert.ok(!fake.calls.some((call) => call.includes(`costCenters/${OTHER}`)), "applying doesn't read the other cost centre");
});

test("a change in a cost centre the plan doesn't touch still blocks apply", async () => {
    const { fake, OTHER } = withOtherCentre();
    const { planToken } = await plan(fake, [{ op: "update_line", lineType: "catalogs", lineId: 1, qty: 5 }]);
    fake.state.lines[`${OTHER}:catalogs`][0].Total.Qty = 9;
    await assert.rejects(apply(fake, planToken), /changed since/);
    assert.ok(!fake.calls.some((call) => call.startsWith("PATCH")));
});

test("a plan can hold up to 60 operations", () => {
    const op = { op: "remove_line", lineType: "catalogs", lineId: 1 };
    assert.equal(OperationList.parse(Array(60).fill(op)).length, 60);
    assert.throws(() => OperationList.parse(Array(61).fill(op)));
});

test("consecutive adds to one cost centre share a bulk request, and a lone change uses the single path", async () => {
    const fake = fakeSimpro(standard());
    const adds = [40020, 40021, 40022].map((catalogId, i) => ({ op: "add_catalogue_item", costCentreId: CC, catalogId, qty: i + 1, cost: 10, markupPercent: 50 }));
    const { planToken } = await plan(fake, [
        ...adds,
        { op: "update_line", lineType: "catalogs", lineId: 1, qty: 5 },
        { op: "update_line", lineType: "oneOffs", lineId: 2, qty: 4 },
    ]);
    fake.calls.length = 0;
    const result = await apply(fake, planToken);
    assert.equal(result.status, "complete", result.message);
    assert.equal(result.results.length, 5);
    assert.ok(result.results.every((step) => step.status === "done"));
    const writes = fake.calls.filter((call) => !call.startsWith("GET") && !call.includes("/lock/"));
    assert.deepEqual(writes, [
        `POST quotes/${Q}/sections/${S}/costCenters/${CC}/catalogs/multiple/`,
        `PATCH quotes/${Q}/sections/${S}/costCenters/${CC}/catalogs/1`,
        `PATCH quotes/${Q}/sections/${S}/costCenters/${CC}/oneOffs/2`,
    ]);
    const added = fake.state.lines.catalogs.slice(-3);
    assert.deepEqual(added.map((line) => line.Total.Qty), [1, 2, 3], "lines land in plan order");
});

test("a bad line in a bulk write is reported, the rest stay written, and later steps don't run", async () => {
    const fake = fakeSimpro(standard());
    const { planToken } = await plan(fake, [
        { op: "add_catalogue_item", costCentreId: CC, catalogId: 40020, qty: 1, cost: 10, markupPercent: 50 },
        { op: "add_catalogue_item", costCentreId: CC, catalogId: BAD_CATALOG, qty: 2, cost: 10, markupPercent: 50 },
        { op: "add_catalogue_item", costCentreId: CC, catalogId: 40022, qty: 3, cost: 10, markupPercent: 50 },
        { op: "update_line", lineType: "oneOffs", lineId: 2, qty: 4 },
    ]);
    const result = await apply(fake, planToken);
    assert.equal(result.status, "stopped_mismatch");
    assert.deepEqual(result.results.map((step) => step.status), ["done", "not_written", "done"]);
    assert.match(result.results[1].problem ?? "", /Catalog item not found/);
    assert.deepEqual(result.notAttempted.length, 1);
    assert.match(result.message, /Steps 1-3 were sent together/);
});

test("steps are grouped by cost centre and type, up to the bulk size, and repeated lines split groups", () => {
    const line = (lineId: number, costCentreId = CC) => ({ label: "", body: {}, expect: {}, target: { kind: "line" as const, lineType: "catalogs" as const, sectionId: S, costCentreId, lineId } });
    const sizes = (steps: ReturnType<typeof line>[]) => groupSteps(steps).map((group) => group.length);
    assert.deepEqual(sizes([line(1), line(2), line(3, CC + 1), line(4)]), [2, 1, 1]);
    assert.deepEqual(sizes([line(1), line(2), line(1)]), [2, 1]);
    assert.deepEqual(sizes(Array.from({ length: BULK_SIZE + 5 }, (_, i) => line(i + 1))), [BULK_SIZE, 5]);
});

test("consecutive removes in one cost centre are one bulk PATCH, checked line by line", async () => {
    const fake = fakeSimpro({ catalogs: [catalogueLine(1, 2), catalogueLine(5, 3, 12.6, 100, 2)] });
    const { planToken } = await plan(fake, [
        { op: "remove_line", lineType: "catalogs", lineId: 1 },
        { op: "remove_line", lineType: "catalogs", lineId: 5 },
    ]);
    fake.calls.length = 0;
    const result = await apply(fake, planToken);
    assert.equal(result.status, "complete", result.message);
    assert.deepEqual(fake.calls.filter((call) => call.startsWith("PATCH")), [`PATCH quotes/${Q}/sections/${S}/costCenters/${CC}/catalogs/multiple/`]);
    assert.deepEqual(fake.state.lines.catalogs.map((line) => line.Total.Qty), [0, 0]);
});

test("a bulk write whose result differs from the plan stops with a mismatch", async () => {
    const fake = fakeSimpro({ catalogs: [catalogueLine(1, 2), catalogueLine(5, 3, 12.6, 100, 2)] });
    const { planToken } = await plan(fake, [
        { op: "update_line", lineType: "catalogs", lineId: 1, qty: 4 },
        { op: "update_line", lineType: "catalogs", lineId: 5, qty: 6 },
    ]);
    fake.state.corruptWrites = true;
    const result = await apply(fake, planToken);
    assert.equal(result.status, "stopped_mismatch");
    assert.deepEqual(result.results.map((step) => step.status), ["mismatch", "mismatch"]);
});

/** Three sections, and three cost centres in the first section. */
function withOrder() {
    const fake = fakeSimpro(standard());
    fake.state.sections.push({ ID: S + 100, Name: "Second", DisplayOrder: 2 }, { ID: S + 200, Name: "Third", DisplayOrder: 3 });
    fake.state.costCentres.push(
        { ID: CC + 1, SectionID: S, Name: "Cables", CostCenter: { ID: 44, Name: "Corporate" }, ItemsLocked: false, DisplayOrder: 2 },
        { ID: CC + 2, SectionID: S, Name: "Labour", CostCenter: { ID: 44, Name: "Corporate" }, ItemsLocked: false, DisplayOrder: 3 },
    );
    const sectionOrder = () => [...fake.state.sections].sort((a, b) => a.DisplayOrder - b.DisplayOrder).map((row) => row.ID);
    const centreOrder = () => fake.state.costCentres.filter((row) => row.SectionID === S).sort((a, b) => a.DisplayOrder - b.DisplayOrder).map((row) => row.ID);
    return { fake, sectionOrder, centreOrder };
}

test("move_cost_centre moves one cost centre and checks the whole order", async () => {
    const { fake, centreOrder } = withOrder();
    const planned = await plan(fake, [{ op: "move_cost_centre", costCentreId: CC + 2, position: 1 }]);
    assert.deepEqual(planned.changes[0].after, { order: ["Labour", "Equipment", "Cables"] });
    const result = await apply(fake, planned.planToken);
    assert.equal(result.status, "complete", result.message);
    assert.deepEqual(centreOrder(), [CC + 2, CC, CC + 1]);
});

test("move_section sends every section's position in one bulk request", async () => {
    const { fake, sectionOrder } = withOrder();
    const planned = await plan(fake, [{ op: "move_section", sectionId: S + 200, position: 1 }]);
    fake.calls.length = 0;
    const result = await apply(fake, planned.planToken);
    assert.equal(result.status, "complete", result.message);
    assert.deepEqual(sectionOrder(), [S + 200, S, S + 100]);
    assert.deepEqual(fake.calls.filter((call) => call.startsWith("PATCH")), [`PATCH quotes/${Q}/sections/multiple/`]);
});

test("later moves in a plan build on earlier ones", async () => {
    const { fake, sectionOrder } = withOrder();
    const planned = await plan(fake, [
        { op: "move_section", sectionId: S + 200, position: 1 },
        { op: "move_section", sectionId: S + 100, position: 1 },
    ]);
    const result = await apply(fake, planned.planToken);
    assert.equal(result.status, "complete", result.message);
    assert.deepEqual(sectionOrder(), [S + 100, S + 200, S]);
});

test("a section move that Simpro silently ignores is reported as a mismatch", async () => {
    const { fake } = withOrder();
    const planned = await plan(fake, [{ op: "move_section", sectionId: S + 200, position: 1 }]);
    const patch = fake.client.patch.bind(fake.client);
    // Simpro answers 204 for each section but keeps the order, as it does for a lone position.
    fake.client.patch = (async (path: string, body: unknown) => path.endsWith("sections/multiple/")
        ? (body as unknown[]).map((_, index) => ({ status: 204, headers: { "Batch-ID": index } }))
        : patch(path, body)) as typeof fake.client.patch;
    const result = await apply(fake, planned.planToken);
    assert.equal(result.status, "stopped_mismatch");
    assert.match(result.results[0].problem ?? "", /order is/);
});

test("moves are refused when nothing changes, out of range, or mixed with new sections", async () => {
    const { fake } = withOrder();
    await assert.rejects(plan(fake, [{ op: "move_section", sectionId: S, position: 1 }]), /already at position 1/);
    await assert.rejects(plan(fake, [{ op: "move_cost_centre", costCentreId: CC, position: 9 }]), /only has 3 cost centres/);
    await assert.rejects(plan(fake, [{ op: "move_section", sectionId: 999, position: 1 }]), /isn't on quote/);
    await assert.rejects(plan(fake, [
        { op: "add_section", name: "New" },
        { op: "move_section", sectionId: S + 200, position: 1 },
    ]), /separately/);
});

test("release_quote_lock frees a lock this server left behind", async () => {
    const fake = fakeSimpro(standard());
    await fake.client.post(`quotes/${Q}/lock/`); // a request that died after taking the lock
    const result = await releaseQuoteLock(fake.client, Q);
    assert.equal(result.status, "released");
    assert.equal((await releaseQuoteLock(fake.client, Q)).status, "not_locked", "a second call finds nothing to release");
});

test("release_quote_lock reports a quote with nothing locked, and leaves no lock behind", async () => {
    const fake = fakeSimpro(standard());
    const result = await releaseQuoteLock(fake.client, Q);
    assert.equal(result.status, "not_locked");
    const lockCalls = fake.calls.filter((call) => call.includes("/lock/")).map((call) => call.split(" ")[0]);
    assert.deepEqual(lockCalls, ["DELETE", "POST", "DELETE"]);
    await fake.client.post(`quotes/${Q}/lock/`);
    await fake.client.delete(`quotes/${Q}/lock/`); // the lock is free again
});

test("release_quote_lock never releases a lock a person holds", async () => {
    const fake = fakeSimpro(standard());
    fake.state.lockedBy = "Shaun Peffer";
    const result = await releaseQuoteLock(fake.client, Q);
    assert.equal(result.status, "held_by_someone_else");
    assert.match(result.message, /Shaun Peffer/);
    assert.equal(fake.state.lockedBy, "Shaun Peffer");
});

test("rename_cost_centre renames one cost centre and checks the new name", async () => {
    const { fake } = withOrder();
    const planned = await plan(fake, [{ op: "rename_cost_centre", costCentreId: CC + 2, name: "Installation Labour" }]);
    assert.deepEqual(planned.changes[0].before, { name: "Labour" });
    const result = await apply(fake, planned.planToken);
    assert.equal(result.status, "complete", result.message);
    assert.equal(fake.state.costCentres.find((row) => row.ID === CC + 2)?.Name, "Installation Labour");
    assert.equal(fake.state.costCentres.find((row) => row.ID === CC + 2)?.CostCenter.ID, 44, "the type is unchanged");
});

test("rename_section uses the bulk section endpoint and checks the new name", async () => {
    const { fake } = withOrder();
    const planned = await plan(fake, [{ op: "rename_section", sectionId: S + 100, name: "Boardroom" }]);
    fake.calls.length = 0;
    const result = await apply(fake, planned.planToken);
    assert.equal(result.status, "complete", result.message);
    assert.deepEqual(fake.calls.filter((call) => call.startsWith("PATCH")), [`PATCH quotes/${Q}/sections/multiple/`]);
    assert.equal(fake.state.sections.find((row) => row.ID === S + 100)?.Name, "Boardroom");
});

test("renames are refused for unknown IDs, the same name, or a blank name", async () => {
    const { fake } = withOrder();
    await assert.rejects(plan(fake, [{ op: "rename_section", sectionId: S + 100, name: "Second" }]), /already called/);
    await assert.rejects(plan(fake, [{ op: "rename_cost_centre", costCentreId: 999, name: "X" }]), /isn't on quote/);
    assert.throws(() => OperationList.parse([{ op: "rename_section", sectionId: S, name: "   " }]));
});

test("jobs read through job paths with the same layout as quotes", async () => {
    const fake = fakeSimpro(standard());
    const job = await readJob(fake.client, Q);
    assert.equal(job.jobId, Q);
    assert.equal(job.customer, "Test customer");
    assert.deepEqual(job.sections[0].costCentres[0].lines.map((line) => line.lineType).sort(), ["catalogs", "labor", "oneOffs", "serviceFees"]);
    assert.equal("costCentreOrder" in job.sections[0], false);
    assert.ok(fake.calls.every((call) => call.startsWith(`GET jobs/${Q}`)));
});

test("job summaries carry the site and the quote they came from", () => {
    const job = summariseJob({ ID: 7, Name: " Hub ", Customer: { CompanyName: "UNSW" }, Site: { Name: "Hub" }, Stage: "Pending", Status: { Name: "Project Review" }, Total: { ExTax: 10 }, ConvertedFromQuote: { ID: 12445 } });
    assert.deepEqual(job, { jobId: 7, name: "Hub", customer: "UNSW", site: "Hub", stage: "Pending", status: "Project Review", sellExTax: 10, dateIssued: null, fromQuoteId: 12445 });
});
