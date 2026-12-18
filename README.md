# Simpro quote MCP server

An MCP server that lets an AI client read and edit Simpro quotes, add items to the Simpro catalogue, and read jobs. It doesn't change jobs, and it never deletes catalogue items. It can take a supplier off an item, through an approved plan.

## Tools

| Tool | What it does |
|---|---|
| `search_quotes` | Finds quotes by name or customer |
| `get_quote` | Reads sections, cost centres, lines, costs, sell prices and totals |
| `get_quote_history` | Reads Simpro's change log for a quote |
| `search_jobs` | Finds jobs by name, customer or site. Read only |
| `get_job` | Reads a job's details, lines, estimate, actual costs and amount invoiced. Read only |
| `search_catalogue` | Finds active catalogue items, with manufacturer, group, suppliers and supplier prices |
| `search_archived_catalogue` | Finds archived catalogue items only, with the same fields |
| `search_price_files` | Finds items in the supplier price files, with supplier, price and whether the supplier is linked to Simpro |
| `list_vendors` | Lists active Simpro vendors, for a one-off's supplier |
| `plan_catalogue_item` | Shows how an item would be added to the catalogue, or its record updated, without writing anything |
| `plan_supplier_removal` | Shows how a supplier would be taken off a catalogue item, without writing anything |
| `plan_price_list_reconcile` | Compares a supplier's current price list with every Simpro item linked to that supplier: price changes and EOL items, without writing anything |
| `apply_catalogue_item` | Writes an approved catalogue plan (an item, a supplier removal or a price-list reconcile) to Simpro |
| `list_lookups` | Lists cost centre types, labour types and service fees |
| `plan_quote_changes` | Shows the effect of changes without writing anything |
| `apply_quote_plan` | Writes an approved plan to Simpro |
| `release_quote_lock` | Releases a lock this server left on a quote, so staff can open it again |

`plan_quote_changes` accepts these operations:

- `add_section`, `add_cost_centre`
- `add_catalogue_item`, `add_one_off`, `add_labour`, `add_service_fee`
- `update_line` for qty, cost, markup, margin, sell price or a service fee's price
- `remove_line`, which sets qty to 0, and `restore_line`, which reads the old qty from Simpro's log
- `set_cost_centre_type`
- `move_line`, except for labour
- `move_section` and `move_cost_centre`, which can't be in the same plan as new sections or cost centres
- `rename_section` and `rename_cost_centre`

## Adding catalogue items

This is the Items page "Add to Simpro" from CAVInternalTools. The planner in [`src/catalogue/plan.ts`](src/catalogue/plan.ts) is ported from `apps/web/src/lib/simpro-catalog-plan.ts`, so fixes should be made in both. The supplier price files, suppliers and brand aliases are read from the CAVInternalTools Supabase project.

- **Price-file items** are planned by `supplierProductId`. They go into the brand's group, which is created if it's missing or archived, with the supplier's linked Simpro vendor at the price-file price.
- **One-offs** are a brand and MPN that aren't in the price files, after brand aliases are applied. A new one goes into the Tender Items group. A supplier and price are optional. A one-off whose part is in the price files is refused and its `supplierProductId` listed.
- Names use the website's description formatter: `Brand • MPN • DESCRIPTION`.
- The model chooses the unit of measure (`unit`: Each, Pair, Metre or Length, required) and is told to ask the user when it isn't sure. The unit is applied even to an existing item, so the plan shows `currentUnit` and `search_catalogue` returns each item's unit. On the website, staff pick the unit in the push dialog, which defaults to keeping the current unit, or Each for new items and items with none.
- An existing item with the same part number (or supplier part number, or a retired "Brand • MPN •" name) is updated and unarchived instead of duplicated. Other copies are archived, and favourites carry over.
- Duplicate vendor links for the same supplier (`supplier.simpro_vendor_alias_ids`) are taken off after the supplier's own link is in place, as on the website.
- `plan_price_list_reconcile` runs after a supplier's new price list is uploaded. It reads every active Simpro item (Simpro can't filter by supplier), keeps those linked to the supplier, and finds each one's price-list row by supplier part number, part number or the MPN in its name, ignoring case and punctuation, and failing that by the code without a short distributor prefix (Simpro's `RFV-D-OMNI` is TAG's `D-OMNI`). A changed price updates the supplier's price, and the item's cost when that supplier is the default, re-sending the other suppliers' prices. A part gone from the list, or marked inactive, is retired as staff already do by hand: part number `***EOL***`, cost $0, archived, supplier link kept so `plan_catalogue_item` can bring it back by name. Only listed for review, never retired: items another supplier still sells, ambiguous or other-brand matches, $0 / POA prices, items with no part number (charges, labour), items whose code has a similar one in the list so the part may have been renamed (`PC5970CA` vs `PC5970`), and items of a brand the supplier's list doesn't carry at all. A supplier with no price list loaded is refused, so nothing looks EOL by accident. Writes use the bulk endpoints: `PATCH catalogs/multiple/` (50 items a request) for costs and EOL, then one `PATCH catalogs/{id}/vendors/multiple/` per item, because Simpro has no cross-item supplier price endpoint. Each apply does at most 100 price changes and 400 EOL items; plan again for the rest. Each item is logged to `simpro_catalog_push` (`matched_by` `price_list_reconcile`, outcome `updated`, `eol` or `failed`), and a failed item doesn't stop the others.
- `plan_supplier_removal` takes any supplier off an item. If it is the default, another supplier becomes the default first and the item's cost follows that supplier's price, with the other suppliers' prices re-sent so they keep their amounts. With one other supplier it's chosen automatically; with several, `newDefaultVendorId` is required. Taking the link off is always the last step. Apply plans it again and refuses if the item's suppliers changed, and it's logged to `simpro_catalog_push` as `vendor_removed`.
- Apply plans again and refuses if anything differs from the approved plan. It also checks that the item wasn't created in the meantime.
- Each apply is logged to `simpro_catalog_push`, with the person in `pushed_by_name`. The row is written as `started` before anything is sent, and nothing is sent if that fails.

## How changes are kept safe

- **Endpoint allowlist:** Simpro tokens can't be limited, so [`allowlist.ts`](src/simpro/allowlist.ts) is the real permission boundary. Real deletes and `PUT` are blocked before anything is sent. Catalogue items, groups, vendor links and the Price Verified field can be created and updated. The only deletes allowed are releasing a quote lock and taking a supplier off a catalogue item (`catalogs/{id}/vendors/{id}`). The catalogue bulk endpoints are allowed for `PATCH` only (`catalogs/multiple/`, `catalogs/{id}/vendors/multiple/`), so nothing is created in bulk.
- **Plan, then apply:** a plan is a signed token that expires after 15 minutes and only works for the person who made it.
- **Only quotes being built can be edited:** a quote must have the status `Quote: To Be Completed`, be at stage `InProgress`, be open and have no job. Quotes that are sent, in follow up, won or closed are refused at both plan and apply.
- **Stale plans are refused:** apply stops without writing if the quote's content changed after planning.
- **Locking:** the lock is taken before each write, because each write drops it, and it's held only for that write.
- **Checked writes:** each write is read back. If someone opens the quote or the result differs from the plan, apply stops and reports what was written.
- **Audit log:** apply records who asked in `simpro_mcp_audit`, and writes nothing if that fails. Simpro's log shows no staff name for API writes.
- **Off by default:** nothing can be planned or applied unless `SIMPRO_MCP_WRITES_ENABLED` is `true`.

## Simpro behaviour this relies on

These were confirmed against live quotes in November 2026:

- Staff with a quote open block API writes with a `422`, and the API can't override them.
- While the API holds the lock, staff can't open the quote.
- Changing a cost keeps the markup, so the sell price moves.
- Setting a one-off's cost to 0 changes its markup, so a cost of 0 isn't allowed. Use `remove_line`.
- Service fees have no cost. Their base price acts as the sell price.
- Deleting a section or cost centre removes its contents without warning, so deletes aren't offered.
- Every one-off also creates an archived catalogue record, which stays after the line is removed.
- Labour lines have no display order.

These were confirmed on 16 November 2026:

- Every line type has a `/multiple/` endpoint that takes an array: POST adds lines and PATCH updates them. Apply sends consecutive changes to the same cost centre and line type together, up to 50 per request.
- A bulk request takes about as long as a single write (about 2–3 s), whether it carries 1 line or 30.
- The response has one result per line, in the order sent. Each line is applied on its own, so a bad line fails while the others are written. Apply reports each line and stops after any failure.
- Lines are added in the order sent, and a bulk write drops the lock like a single write.
- A lock belongs to the Simpro login, not the request that took it, so a lock left by a request that was cut off can be released later. Releasing when nothing is held returns 422 "Must acquire the lock". `release_quote_lock` relies on this, and is recorded in the audit log.
- Renaming a section or cost centre works and appears in the quote log, unlike moves. Section renames go through `sections/multiple/`, so a single section's PATCH stays blocked.
- Moving a cost centre to a position makes Simpro renumber the others in its section.
- Setting one section's position is accepted with a 204 but ignored. Sections only move when every section's position is sent together to `sections/multiple/`, so `move_section` does that and checks the order afterwards.
- Simpro recalculates the markup from the rounded sell price when a line is saved. For example, a 0.75 cost at 50% markup became 50.67% when its qty was set to 0.

These haven't been run against live Simpro yet:

- Setting a cost and sell price in the same edit
- Setting a markup or sell price on its own
- How qty 0 lines appear on printed quotes
- Whether qty 0 lines carry over when a quote becomes a job
- How long an abandoned lock lasts

## Setup

1. Apply the migrations in `supabase/migrations/` to the CAVInternalTools Supabase project. It holds the audit log, the price files and `simpro_catalog_push`.
2. Create a dedicated Simpro API login and token for this server.
3. Create an access token for each person. Give them the token and add the hash to `SIMPRO_MCP_TOKENS`:

   ```bash
   pnpm new-token "Person Name"
   ```

4. Set the variables listed in [`.env.example`](.env.example).
5. Deploy to Vercel.
6. Connect a client to `https://<host>/mcp` using the header `Authorization: Bearer <token>`.

## Development

```bash
pnpm install
```

```bash
pnpm dev
```

```bash
pnpm test
```

```bash
pnpm typecheck
```
