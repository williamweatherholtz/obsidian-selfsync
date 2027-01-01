// D0120 (status: the `status` field below is the truth) — Restore the project gate commands and the disposition-ledger skill section after the engine resync
// Recorded via `keel record decision` (D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, D0106): flip status + add the d0120Accept event on sign-off.
package Decision0120 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    // #ProspectiveChange (D0070) - this Decision governs a process/schema change; the co-committed
    // change rides the process-change guard's hard lock.
    #ProspectiveChange part d0120 : Decision {
        :>> id = "8c07522a-0aa1-4350-af5f-51c4780a5365";
        :>> title = "Restore the project gate commands and the disposition-ledger skill section after the engine resync";
        :>> createdAt = "2027-01-01";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::accepted;
        :>> context = "The 0.6.2 resync replaced .engine/contracts/reverify.toml with a default that fails in this tree, which has no root Cargo workspace, and dropped the project-written disposition section of the decision-surfacing skill.";
        :>> decision = "Restore both from the commit before the migration, keeping the new demo table of the gate contract. Keep the newer upstream asi-templates skill.";
        :>> rationale = "Both were project-authored and in use. The gate contract is what reverify runs, so the default left drift unverifiable.";
        :>> consequences = "Both files differ from the shipped engine again, and the next resync will need the same restore until issue024 is closed.";
    }

    // acceptance event (D0121 review-queue sign-off; D0066/D0106 — human-judged, not fabricated)
    verification d0120Accept : Test { :>> id = "4fefb7c4-f180-4eab-a2db-942370175531"; :>> method = VerificationMethod::confirmation; :>> procedureText = "recorded from chat - their words, verbatim: “Don't lower the floor, accept all others. Proceed” WARN: read-back - the quoted words do not name d0120 (D0201 B); recorded as given (D0423)."; }
    part d0120AcceptR1 : TestResult { :>> id = "06c16b8f-8f9c-4cad-99cc-cccfbefd5204"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "d1ae7c7"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "wweatherholtz"; :>> createdBy = "ai"; }
}
