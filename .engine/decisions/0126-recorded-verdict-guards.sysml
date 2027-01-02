// D0126 (status: the `status` field below is the truth) — Refuse a disposition nobody judged and a passed DoD reworded without a new verdict
// Recorded via `keel record decision` (D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, D0106): flip status + add the d0126Accept event on sign-off.
package Decision0126 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    // #ProspectiveChange (D0070) - this Decision governs a process/schema change; the co-committed
    // change rides the process-change guard's hard lock.
    #ProspectiveChange part d0126 : Decision {
        :>> id = "b97bea8d-f5d8-4e42-9f74-9fb9dfbf41de";
        :>> title = "Refuse a disposition nobody judged and a passed DoD reworded without a new verdict";
        :>> createdAt = "2027-01-02";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::accepted;
        :>> context = "keel closes a finding on the presence of a #Dispositions edge, judged or not (sysmlv2-ai-toolkit issue 62, still in 0.6.2), which hid an open issue from the owner. Ten passed tasks had their DoD text rewritten afterwards, so their passes vouched for text nobody judged. The owner asked for permanent solutions on 2027-01-02.";
        :>> decision = "CI and the pre-push hook run client/scripts/check-dispositions.mjs, which fails unless each #Dispositions edge comes from a Test whose latest result is a pass judged by a person. The pre-commit hook runs client/scripts/check-dod-edits.mjs, which refuses a commit that changes the text of a passed DoD without adding a verdict.";
        :>> rationale = "Both faults recur silently and no keel guard catches them. A check in this repository holds whichever keel version is installed, and it stays correct after the keel defect is fixed.";
        :>> consequences = "Evidence goes in RAN comments, not in the DoD text. The DoD check runs in the commit hook only, so SKIP_KEEL=1 bypasses it, and keel show suspect still reports what gets past it.";
    }

    // acceptance event (D0121 review-queue sign-off; D0066/D0106 — human-judged, not fabricated)
    verification d0126Accept : Test { :>> id = "dec702e8-d36b-45ad-9d43-a4d2716f6d39"; :>> method = VerificationMethod::confirmation; :>> procedureText = "recorded from chat - their words, verbatim: “Accept both, push the keel fix, prepare the summary. And our tests should be scoped sufficiently such that they're conclusive. If keel wasn't, raise an issue (right?)” WARN: read-back - the quoted words do not name d0126 (D0201 B); recorded as given (D0423)."; }
    part d0126AcceptR1 : TestResult { :>> id = "c05c9ad1-8229-4be4-b45c-eda7a1c419af"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "218446c"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "wweatherholtz"; :>> createdBy = "ai"; }
}
