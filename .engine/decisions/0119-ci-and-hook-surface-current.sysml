// D0119 (status: the `status` field below is the truth) — Update the CI workflows and git hooks: latest actions, Node 26, executable hooks
// Recorded via `keel record decision` (D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, D0106): flip status + add the d0119Accept event on sign-off.
package Decision0119 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    // #ProspectiveChange (D0070) - this Decision governs a process/schema change; the co-committed
    // change rides the process-change guard's hard lock.
    #ProspectiveChange part d0119 : Decision {
        :>> id = "d7aedb99-2726-4439-9207-eb725b4c6526";
        :>> title = "Update the CI workflows and git hooks: latest actions, Node 26, executable hooks";
        :>> createdAt = "2027-01-01";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::accepted;
        :>> context = "The owner asked on 2027-01-01 (st022) to fix all CI failures and bring everything current, and then said no need to ask, do main (st023). The workflows pinned actions one to two majors old and Node 22, and both git hooks lacked the executable bit so neither ran on Linux.";
        :>> decision = "Pin every workflow action to the commit of its latest release, run Node 26, make both hooks executable, and add a CI step that fails when a hook is not executable.";
        :>> rationale = "Old action majors lose support, and a hook that git skips is a control that does not exist. The CI step turns the recurrence into a red run. Pinning by commit keeps the supply chain property the workflows already had.";
        :>> consequences = "The release and image workflows run on new action majors for the first time at the next release, so that run needs watching.";
    }

    // acceptance event (D0121 review-queue sign-off; D0066/D0106 — human-judged, not fabricated)
    verification d0119Accept : Test { :>> id = "65cc917b-3a9f-45a4-9da2-dbfeb35183e9"; :>> method = VerificationMethod::confirmation; :>> procedureText = "recorded from chat - their words, verbatim: “Don't lower the floor, accept all others. Proceed” WARN: read-back - the quoted words do not name d0119 (D0201 B); recorded as given (D0423)."; }
    part d0119AcceptR1 : TestResult { :>> id = "e9baf80c-533f-4cf3-bb67-70753bccb741"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "d1ae7c7"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "wweatherholtz"; :>> createdBy = "ai"; }
}
