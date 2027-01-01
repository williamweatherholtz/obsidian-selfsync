// D0123 (status: the `status` field below is the truth) — Freeze path case folding at Unicode 15 and check project engine edits
// Recorded via `keel record decision` (D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, D0106): flip status + add the d0123Accept event on sign-off.
package Decision0123 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    // #ProspectiveChange (D0070) - this Decision governs a process/schema change; the co-committed
    // change rides the process-change guard's hard lock.
    #ProspectiveChange part d0123 : Decision {
        :>> id = "05519e2a-e761-4bab-a44c-92e66dc51626";
        :>> title = "Freeze path case folding at Unicode 15 and check project engine edits";
        :>> createdAt = "2027-01-01";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::accepted;
        :>> context = "The owner said on 2027-01-01 to fix everything going forward as possible. Server and devices run different Unicode versions, and an engine resync silently dropped project text.";
        :>> decision = "Server and client never lower-case code points that gained a mapping after Unicode 15, and CI and pre-push fail when a listed project edit under .engine is missing.";
        :>> rationale = "A fixed rule gives the same identity on every device whatever its engine, which refusing names cannot do for encrypted vaults where the server sees no path.";
        :>> consequences = "Names that differ only by case in those 75 newer code points are distinct files. An encrypted file with such a letter written by 1.34.3 or 1.34.4 would fail its identity check. The edit check covers only the listed strings.";
    }

    // acceptance event (D0121 review-queue sign-off; D0066/D0106 — human-judged, not fabricated)
    verification d0123Accept : Test { :>> id = "8912fa8c-021c-46ce-953d-344ce2a4388f"; :>> method = VerificationMethod::confirmation; :>> procedureText = "recorded from chat - their words, verbatim: “Accepted. Proceed” WARN: read-back - the quoted words do not name d0123 (D0201 B); recorded as given (D0423)."; }
    part d0123AcceptR1 : TestResult { :>> id = "c3ad6135-145d-44d5-ac76-c106e302314d"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "8f42451"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "wweatherholtz"; :>> createdBy = "ai"; }
}
