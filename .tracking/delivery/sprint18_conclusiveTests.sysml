// ProjectDeliveryS18 — Sprint 18: make the guard and key-change tests conclusive. EXECUTE. 3 pts.
package ProjectDeliveryS18 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    #CharteredBy dependency from conclusiveTestsStory to d0047;
    #Delivers dependency from conclusiveTestsStory to conclusiveGuardTests;

    part conclusiveTestsStory : Story {
        :>> id = "decd1119-95c9-4bdc-9ca9-491024d89e97";
        :>> title = "Sprint 18: conclusive guard and key-change tests (3 pts)";
        :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> kind = WorkKind::code; :>> priority = WorkPriority::p0; :>> owner = "ai"; :>> estimatedPoints = 3;
    }

    action def DeliveryRunS18 {
        action storyConclusiveTests;
        verification storyConclusiveTestsDoD : Test { :>> id = "a4249d4f-3752-470c-b8bc-1274d408f437"; :>> method = VerificationMethod::test; :>> procedureText = "DELIVERED BACKLOG ITEMS: conclusiveGuardTests. Done means the task's DoD passes."; }
        // RAN: The delivered task carries a pass.
        part storyConclusiveTestsDoDR1 : TestResult { :>> id = "1c0e3224-8280-4ea7-a3d6-1eeb0d9ffaba"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "6b201f9"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    }

    verification conclusiveTestsRefineGate : Test { :>> id = "2ad1fbac-5cb3-4580-b827-9dcc5e83361e"; :>> title = "Sprint 18 refine gate (DoR)"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "DoR: 3 points, charter d0047, one item, asked for by the owner in st032. Written 2027-01-02 after the implementation, not before it."; }
    // RAN: Set as stated. Written after the fact.
    part conclusiveTestsRefineGateR1 : TestResult { :>> id = "07388231-47d9-41cb-af39-a85568485818"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "6b201f9"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    verification conclusiveTestsStandupGate : Test { :>> id = "13846013-dcda-4bff-b6b9-7d061f9eca18"; :>> title = "Sprint 18 standup gate"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Standup: inject faults, read every survivor, add the missing tests, inject again. Written 2027-01-02 after the implementation, not before it."; }
    // RAN: Order followed. Written after the fact.
    part conclusiveTestsStandupGateR1 : TestResult { :>> id = "7225f598-152f-4755-ab7d-cf33bac946cd"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "6b201f9"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    verification conclusiveTestsImplementGate : Test { :>> id = "6d252e93-43a4-46f7-a3da-561a7718095d"; :>> title = "Sprint 18 implement gate"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::test; :>> procedureText = "Implement: the task's DoD holds."; }
    // RAN: Client, Stryker 10.3: guards 48 to 84 percent of 239 faults caught, rotate.ts 89 to 94 percent of 94. Survivors are spacing, message text, retry delay, buffer size and equivalent changes. One spacing test was added after that run. Server, cargo-mutants 27.1 on the key-change functions: 56 of 57 that compile are caught, one by an assertion added after the run and confirmed by planting it; the miss answers 500 instead of 404 in a race. New tests pass.
    part conclusiveTestsImplementGateR1 : TestResult { :>> id = "4e1b075f-9dd8-4845-a3b2-e5141d57c83b"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "6b201f9"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    verification conclusiveTestsReviewGate : Test { :>> id = "dcf8ff5d-1d9f-4511-a28a-ad4916826fcc"; :>> title = "Sprint 18 review gate — three passes per D0172"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Review: self-review of each surviving fault for a case a guard would wrongly let through."; }
    // RAN: None found among the survivors. The review also found the guard scripts counted as shipped code, now excluded. No independent reviewer.
    part conclusiveTestsReviewGateR1 : TestResult { :>> id = "a9634dc0-0247-410f-ac74-f79aae6f9b77"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "6b201f9"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    verification conclusiveTestsCloseOutGate : Test { :>> id = "a3b9380e-c063-42a7-a481-86568346ee33"; :>> title = "Sprint 18 closeOut gate (autonomous, D0049)"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "CloseOut: the task result is recorded."; }
    // RAN: Recorded at 6b201f9. Not yet run: GitHub CI on this change.
    part conclusiveTestsCloseOutGateR1 : TestResult { :>> id = "13d738a8-4998-44da-b29d-515a221a2f38"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "6b201f9"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    verification conclusiveTestsRetroGate : Test { :>> id = "3a5e245f-23c1-4a6b-bb17-0c2864e621ee"; :>> title = "Sprint 18 retro gate (autonomous, D0049)"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::analyze; :>> procedureText = "Retro: avoidable-issue scan found one item, issue036, resolved by conclusiveGuardTests in this sprint."; }
    // RAN: Avoidable: the guards were tested as functions and never as the commands that run them. guard-commands.test.ts now runs each one in a real repository.
    part conclusiveTestsRetroGateR1 : TestResult { :>> id = "8c9ece8e-9523-4f77-a674-73ea32ad2368"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "6b201f9"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
}
