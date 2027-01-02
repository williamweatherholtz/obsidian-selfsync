// D0124 (status: the `status` field below is the truth) — Set up cloud sessions with the git hooks and the pinned keel
// Recorded via `keel record decision` (D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, D0106): flip status + add the d0124Accept event on sign-off.
package Decision0124 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    // #ProspectiveChange (D0070) - this Decision governs a process/schema change; the co-committed
    // change rides the process-change guard's hard lock.
    #ProspectiveChange part d0124 : Decision {
        :>> id = "dcbcbbd9-527a-4c5d-9744-bf4c5478ef35";
        :>> title = "Set up cloud sessions with the git hooks and the pinned keel";
        :>> createdAt = "2027-01-01";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::accepted;
        :>> context = "The owner agreed on 2027-01-01 to add a SessionStart hook. A new cloud session starts with no keel and with the git hooks inactive, so the pre-commit and pre-push gates do not run there.";
        :>> decision = "A committed SessionStart hook enables .githooks, downloads the pinned keel and checks it against the release SHA256SUMS, binds the ai actor when none is bound, and installs the client packages. It acts only in a cloud session.";
        :>> rationale = "The environment's own setup script would run for every other project on the shared Default environment. A committed hook travels with this repository and uses its version pin.";
        :>> consequences = "A new cloud session starts a few seconds later. A failed step prints a warning and does not stop the session, so the gate can still be absent when the download fails. The checksum comes from the same release as the binary, so it catches a damaged download and not a tampered release.";
    }

    // acceptance event (D0121 review-queue sign-off; D0066/D0106 — human-judged, not fabricated)
    verification d0124Accept : Test { :>> id = "edd87b4f-1e4d-47bb-9599-417d0f8afc9a"; :>> method = VerificationMethod::confirmation; :>> procedureText = "recorded from chat - their words, verbatim: “Yes accept all. Proceed” WARN: read-back - the quoted words do not name d0124 (D0201 B); recorded as given (D0423)."; }
    part d0124AcceptR1 : TestResult { :>> id = "18622cc7-eb4c-4f14-8c4e-eaaf69e0db02"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "55f1a0e"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "wweatherholtz"; :>> createdBy = "ai"; }
}
