// D0119 (PROPOSED — NOT YET ACCEPTED) — Update the CI workflows and git hooks: latest actions, Node 26, executable hooks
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
        :>> status = DecisionStatus::proposed;
        :>> context = "The owner asked on 2027-01-01 (st022) to fix all CI failures and bring everything current, and then said no need to ask, do main (st023). The workflows pinned actions one to two majors old and Node 22, and both git hooks lacked the executable bit so neither ran on Linux.";
        :>> decision = "Pin every workflow action to the commit of its latest release, run Node 26, make both hooks executable, and add a CI step that fails when a hook is not executable.";
        :>> rationale = "Old action majors lose support, and a hook that git skips is a control that does not exist. The CI step turns the recurrence into a red run. Pinning by commit keeps the supply chain property the workflows already had.";
        :>> consequences = "The release and image workflows run on new action majors for the first time at the next release, so that run needs watching.";
    }
}
