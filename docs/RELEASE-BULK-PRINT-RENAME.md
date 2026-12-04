# Production release: bulk statement printing (reviewers) and statement rename (owner)

## What changes

| Area | Change | Existing data |
|---|---|---|
| Reviewer portal → Statements | New **Print statements in bulk** panel: one carrier's **rolling 12 months** (or all carriers, all months, or chosen months), optionally posted only. Builds one PDF in the browser: index (carrier, month, status, carrier total, posted, page), a separator page per statement, each carrier PDF **unchanged**; Excel/CSV statements printed from their lines; anything not included is listed on the index with the reason. Per-carrier table shows months with no statement. **Print** / **Download PDF**. | Untouched (read-only) |
| `getReviewerData` (statements view) | Also returns the snapshot settings (agency name, snapshot start, months) — already returned by the book and transactions views — so the panel offers the agency's 12-month window. Without the redeploy the panel falls back to the 12 complete months before today. | Untouched |
| New callable `renameStatement` (owner only) | Renames a statement in the agency's lists (queue **Rename** button, statement page **Rename…**). Label only: original file, fingerprint, lines, matching, approval and posting unchanged; allowed in every status except while reading. The extension always stays the stored file's. First uploaded name kept as `originalFileName`; every rename is in the audit log. Reviewers never see file names. | Only the renamed statement's `fileName` |
| Firestore / Storage rules, indexes | Unchanged | — |
| Data migrations | None | — |

Reviewer access is unchanged: bulk print uses the same audited callables as **View original** and the statement detail (each original fetched is logged as a reviewer view). External roles cannot call `renameStatement` (covered by the external-access emulator test, which tries every internal callable).

## Release steps

1. **Preflight + backup + restore test** (Cloud Shell, new release directory — never delete `~/pioneer-release`):
   ```bash
   cd ~ && git clone -q https://github.com/njdeso/2001-Pioneer.git pioneer-release-bulkprint && cd pioneer-release-bulkprint && bash scripts/prod-preflight.sh before && bash scripts/prod-backup.sh && bash scripts/prod-backup-restore-test.sh
   ```
   Continue only on **`BACKUP: VERIFIED BY RESTORE`**.
2. **Merge the PR** (merge commit). CI must pass on `main`.
3. **Deploy functions** (same folder):
   ```bash
   git checkout main && git pull --ff-only && npm install && cp -n functions/.env.pioneer-285cf.example functions/.env.pioneer-285cf && CONFIRM_PRODUCTION_DEPLOY=pioneer-285cf npm run deploy:prod && sleep 180 && bash scripts/prod-preflight.sh after
   ```
   Answer **No** to any delete prompt. Expect `RESULT: OK`; `renameStatement` must show **204** (if **403**: `gcloud run services add-iam-policy-binding renamestatement --project pioneer-285cf --region us-central1 --member=allUsers --role=roles/run.invoker`).
4. **Publish** the `main` deploy in Netlify.
5. **Verify (5 minutes):**
   1. AI Processing Queue → **Rename** a statement → the new name shows; open it: subtitle shows “uploaded as …”. Rename it back if you like.
   2. Administration → External Reviewer Access → **Preview what reviewers see** → Statements → **Print statements in bulk**: pick a carrier → **Print PDF**. Check the index, a separator, and that the carrier pages look exactly like **View original**. Try **All carriers — one PDF**.

**Rollback:** redeploy functions from the previous `main` and re-publish the previous Netlify deploy (answer **Yes** only to deleting `renameStatement`). Renamed statements keep their new names (harmless; `originalFileName` holds the uploaded name).
