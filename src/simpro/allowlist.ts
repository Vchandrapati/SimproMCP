// The only Simpro requests this server may send. Simpro tokens cannot be scoped
// (its API team confirms a token has full access to the company), so this list is
// the real permission boundary. Real deletes are deliberately absent: removing a
// line sets its qty to 0, and the one DELETE allowed releases a lock. Jobs are read only. PUT on a line
// list is absent too, because it can replace every line in a cost centre. Catalogue items can be
// created and updated (and duplicates archived), but never deleted. The only other DELETE removes a
// supplier from a catalogue item, and only through an approved plan. Catalogue items and their
// supplier prices can also be updated in bulk (PATCH only) for price-list reconciles.

const ID = "\\d+";
const QUOTE = `quotes/${ID}`;
const SECTION = `${QUOTE}/sections/${ID}`;
const COST_CENTRE = `${SECTION}/costCenters/${ID}`;
const WRITABLE_LINES = "(catalogs|oneOffs|labor|serviceFees)";
const READABLE_LINES = "(catalogs|oneOffs|labor|serviceFees|prebuilds)";
// Jobs are read-only: they appear under GET and nowhere else.
const JOB = `jobs/${ID}`;
const JOB_SECTION = `${JOB}/sections/${ID}`;
const JOB_COST_CENTRE = `${JOB_SECTION}/costCenters/${ID}`;
const CATALOG = `catalogs/${ID}`;

type Method = "GET" | "POST" | "PATCH" | "DELETE";

const RULES: Record<Method, string[]> = {
    GET: [
        "quotes/",
        QUOTE,
        `${QUOTE}/sections/`,
        SECTION,
        `${SECTION}/costCenters/`,
        COST_CENTRE,
        `${COST_CENTRE}/${READABLE_LINES}/`,
        `${COST_CENTRE}/${READABLE_LINES}/${ID}`,
        "logs/quotes/",
        "jobs/",
        JOB,
        `${JOB}/sections/`,
        JOB_SECTION,
        `${JOB_SECTION}/costCenters/`,
        JOB_COST_CENTRE,
        `${JOB_COST_CENTRE}/${READABLE_LINES}/`,
        `${JOB_COST_CENTRE}/${READABLE_LINES}/${ID}`,
        "catalogs/",
        CATALOG,
        "catalogGroups/",
        "setup/customFields/catalogs/",
        "setup/materials/uoms/",
        "vendors/",
        `vendors/${ID}`,
        "setup/accounts/costCenters/",
        "setup/labor/serviceFees/",
        "setup/labor/laborRates/",
        "setup/accounts/taxCodes/",
    ],
    POST: [
        `${QUOTE}/lock/`,
        `${QUOTE}/sections/`,
        `${SECTION}/costCenters/`,
        `${COST_CENTRE}/${WRITABLE_LINES}/`,
        `${COST_CENTRE}/${WRITABLE_LINES}/multiple/`,
        "catalogs/",
        "catalogGroups/",
        `${CATALOG}/vendors/`,
    ],
    PATCH: [
        `${QUOTE}/sections/multiple/`,
        COST_CENTRE,
        `${COST_CENTRE}/${WRITABLE_LINES}/${ID}`,
        `${COST_CENTRE}/${WRITABLE_LINES}/multiple/`,
        CATALOG,
        `${CATALOG}/vendors/${ID}`,
        `${CATALOG}/customFields/${ID}`,
        // Bulk updates for price-list reconciles. PATCH only: nothing is created in bulk.
        "catalogs/multiple/",
        `${CATALOG}/vendors/multiple/`,
    ],
    DELETE: [
        `${QUOTE}/lock/`,
        `${CATALOG}/vendors/${ID}`,
    ],
};

const COMPILED = Object.fromEntries(
    Object.entries(RULES).map(([method, patterns]) => [
        method,
        patterns.map((pattern) => new RegExp(`^${pattern}$`)),
    ]),
) as Record<Method, RegExp[]>;

export function isAllowed(method: string, path: string): boolean {
    const rules = COMPILED[method as Method];
    return Boolean(rules) && rules.some((rule) => rule.test(path));
}
