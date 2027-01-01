// D0117 (PROPOSED — NOT YET ACCEPTED) — Move the engine to keel 0.6.2 and bring toolchain dependencies and actions to latest
// Recorded via `keel record decision` (D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, D0106): flip status + add the d0117Accept event on sign-off.
package Decision0117 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    part d0117 : Decision {
        :>> id = "51af0981-e7db-4be7-9f00-9460b9eecb65";
        :>> title = "Move the engine to keel 0.6.2 and bring toolchain dependencies and actions to latest";
        :>> createdAt = "2027-01-01";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::proposed;
        :>> context = "The owner asked on 2027-01-01 (st022) to fix all CI failures and make everything as up to date as possible. The engine was pinned to keel 0.4.1 while 0.6.2 is released, and main CI was red.";
        :>> decision = "Migrate the engine to keel 0.6.2. Keep the project-local code-audit schema and project relationship markers over the upstream versions. Backfill the Delivers edge on sprints 1 to 10 from the task each refine gate names as its scope. Update server, client and workflow dependencies to their latest releases.";
        :>> rationale = "The owner asked for currency. The upstream code-audit module renames members that existing architecture records use, so adopting it would rewrite historical assessments; keeping the local schema preserves them. Each Delivers target is named in the sprint's own record, so the backfill fabricates nothing.";
        :>> consequences = "Binaries other than 0.6.2 now refuse writes on this tree. The local schema must be re-applied after each engine resync until upstream supports extending the module.";
    }
}
