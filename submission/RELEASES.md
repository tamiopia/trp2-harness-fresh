# Releases

| Product | Version | Run | Time (UTC) | Commit | Notes |
|---|---|---|---|---|---|
| Halden Trail desk | v1 | local practice `run-exam` | 2026-12-15 | `d5af8b40a7c86cbf373db795542c5f81b75be117` | First release. Rules R1-R12. Policy numbers read from the people's answers. |
| Halden Trail desk | v2 | local practice `run-exam` | 2026-12-15 | `d5af8b40a7c86cbf373db795542c5f81b75be117` | Holiday policy. 45-day window for Nov 15-Dec 31 delivery orders. +10% late credit after label fee. Approval limit $150. Reported live with report_change_live. |

The product repository is this folder (git). The commit above is in it.

Evidence: `data/ledger.jsonl` carries one `release` row per release with
order_id, product_id, version, change flag, repo_url and commit_sha.
`submission/RESULTS.md` carries the check list that gated each release
(smoke gate in `harness/server.mjs`, full exam in
`local-sim/simhours-self.mjs`).

Still to do on your side: create the remote product repository, push this
repo, and start the harness with `REPO_URL=<remote https url>`. Until then
`describe.repo_url` shows the git remote if set, else the placeholder.
The harness reads `commit_sha` from `RELEASE_COMMIT` or from `git rev-parse HEAD`.
