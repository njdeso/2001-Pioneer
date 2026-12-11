# Broker Commission Reconciliation report

**Where:** Broker Buyout → **Commission report** tab (owners only). Never part of any Pioneer or
due-diligence export; the CSV files are named `…-INTERNAL-…`.

## What it shows

For each broker, every customer with a policy currently assigned to that broker (plus any customer
with ledger commission or payments allocated to the broker), with a per-policy breakdown:

| Column | Source |
|---|---|
| Commission received | Posted ledger entries (statement, retained and manual) for the customer's policies. Reversals are included, so a reversed posting nets to $0. |
| Should have been paid | The broker share stored on those ledger entries when posted (per-policy % override, else the broker's standard %). Same figure as the Ledger report and Dashboard. Older entries without a stored allocation use the policy's current broker %. |
| Actually paid | Active (not voided) broker advance-payment records. |
| Difference | Actually paid − should have been paid. Positive = paid more than the commission received supports; negative = the broker is owed. |

**Every policy status is included:** active, pending, cancelled and expired policies in the book
(each policy row shows its status), plus *past policies* — cancelled or expired policies never imported
into the book — that were recorded in Statement Matching ("Record it as a past policy…") and
attributed to a broker. Past policies post to suspense with no stored broker allocation, so the report
uses the attributed broker's standard % for "should have been paid". A past policy linked to an
existing customer appears under that customer; otherwise it appears under the insured name, marked
"not in customer list". Past-policy lines with no broker attributed are counted below the table so
they can be attributed. The **Policy status** filter limits the report (and its totals and CSV) to
active/pending or to cancelled & expired. This never affects the buyout engine.

Carrier-level entries (bonuses, profit sharing) and unassigned policies belong to the agency and are
left out; the report shows how many.

## Period

Blank months (default) compares everything on record. With a period, ledger entries are filtered by
statement month and payments by payment month (term effective month when no payment date was
recorded). Brokers are paid the full-term share upfront while some carriers pay over the term, so a
partial period can show timing differences.

## Exports

- CSV by customer, with a subtotal per broker and a grand total
- CSV with policy rows
- Print (browser)

Logic: `packages/shared/src/brokerPay/commissionReport.ts`; tests:
`packages/shared/test/broker-commission-report.test.ts`.
