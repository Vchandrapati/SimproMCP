import { createHmac, timingSafeEqual } from "node:crypto";
import type { PlanStep } from "./plan.ts";

/**
 * A plan travels as a signed token, so the server stores nothing between planning
 * and applying, and a caller can't alter what was shown before it runs.
 */
export type SignedPlan = {
    version: 2;
    planId: string;
    quoteId: number;
    /** Cost centres read in detail at planning, so apply reads the same ones to compare. */
    costCentreIds: number[];
    fingerprint: string;
    createdBy: string;
    expiresAt: number;
    steps: PlanStep[];
};

export const PLAN_LIFETIME_MS = 15 * 60 * 1000;

function signature(body: string, secret: string) {
    return createHmac("sha256", secret).update(body).digest();
}

/** Signs any payload. The payload's own fields say what kind of plan it is. */
export function signToken(payload: unknown, secret: string): string {
    const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
    return `${body}.${signature(body, secret).toString("base64url")}`;
}

/** Checks the signature and returns the payload, which the caller still has to check. */
export function verifyToken(token: string, secret: string): Record<string, unknown> {
    const [body, supplied, extra] = token.split(".");
    if (!body || !supplied || extra !== undefined) throw new Error("This plan token is malformed.");
    const expected = signature(body, secret);
    const given = Buffer.from(supplied, "base64url");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        throw new Error("This plan token's signature is invalid, so it was not created by this server or has been altered.");
    }
    return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Record<string, unknown>;
}

export function signPlan(plan: SignedPlan, secret: string): string {
    return signToken(plan, secret);
}

export function verifyPlan(token: string, secret: string, now = Date.now()): SignedPlan {
    const payload = verifyToken(token, secret);
    if (payload.kind === "catalogue") throw new Error("This is a catalogue plan. Apply it with apply_catalogue_item.");
    const plan = payload as unknown as SignedPlan;
    if (plan.version !== 2) throw new Error("This plan was made by an older version of this server. Create a new one with plan_quote_changes.");
    if (now > plan.expiresAt) throw new Error("This plan has expired. Create a new one with plan_quote_changes.");
    return plan;
}
