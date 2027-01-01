// ProjectDeliveryS12 — Sprint 12: meet the coverage floors and fix what that exposed (d0117, st024). EXECUTE. 8 pts.
package ProjectDeliveryS12 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    #CharteredBy dependency from coverageFloorAndDefectsStory to d0117;
    #Delivers dependency from coverageFloorAndDefectsStory to coverageFloorAndDefects;

    part coverageFloorAndDefectsStory : Story {
        :>> id = "ad36d677-e126-45d7-b9ca-326da04f6a66";
        :>> title = "Sprint 12: coverage floors met and the exposed defects fixed (8 pts)";
        :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> kind = WorkKind::code; :>> priority = WorkPriority::p0; :>> owner = "ai"; :>> estimatedPoints = 8;
    }

    action def DeliveryRunS12 {
        action storyCoverageFloorAndDefects;
        verification storyCoverageFloorAndDefectsDoD : Test { :>> id = "13a2548e-4dc5-417c-80f9-c3fd8be92d5e"; :>> method = VerificationMethod::test; :>> procedureText = "DELIVERED BACKLOG ITEMS: coverageFloorAndDefects. Done means that task's DoD passes, verified by the client suite with coverage, tsc and the builds."; }
        // RAN: coverageFloorAndDefects carries a pass at 91a5fc5. Not run: GitHub CI, real-Obsidian e2e, a device.
        part storyCoverageFloorAndDefectsDoDR1 : TestResult { :>> id = "da0f0bf3-0608-4bdd-8c68-263e1463ce15"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "91a5fc5"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    }

    verification coverageFloorAndDefectsRefineGate : Test { :>> id = "8d06c2ff-8d88-429e-a68e-3358f8cd156e"; :>> title = "Sprint 12 refine gate (DoR)"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "DoR: estimatedPoints 8 is set, the charter is d0117, the scope is the coverageFloorAndDefects task and nothing blocks it. Written 2027-01-01 after the implementation, not before it."; }
    // RAN: Points 8 set, charter d0117, one delivered item, no blocking dependency. Written after the fact.
    part coverageFloorAndDefectsRefineGateR1 : TestResult { :>> id = "e80219fc-2c78-47ce-9070-e40aa08c868c"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "91a5fc5"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification coverageFloorAndDefectsStandupGate : Test { :>> id = "27707598-bef2-40e3-a50b-d1711dbd4dca"; :>> title = "Sprint 12 standup gate"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Standup: tests for the uncovered branches, then the defects they expose, then the floors. No blocker. Written 2027-01-01 after the implementation, not before it."; }
    // RAN: Order followed: coverage tests, defect fixes, floors. No blocker. Written after the fact.
    part coverageFloorAndDefectsStandupGateR1 : TestResult { :>> id = "94a2e092-bbe5-4286-812c-f3f44076cc75"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "91a5fc5"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification coverageFloorAndDefectsImplementGate : Test { :>> id = "327e272c-5161-408a-af9a-c6fa5f839be9"; :>> title = "Sprint 12 implement gate"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::test; :>> procedureText = "Implement: the coverageFloorAndDefects DoD holds on the committed tree."; }
    // RAN: At 91a5fc5: 97 test files passed and 2 skipped, 1733 tests passed and 3 skipped with the real server required. Lines 97.45, statements 96.13, branches 94.81, functions 93.70 percent, same under Node 26. The two tests for the stale sign-in and the synchronous rotation failed with src unchanged and pass with the fix. tsc, tsc e2e and build clean.
    part coverageFloorAndDefectsImplementGateR1 : TestResult { :>> id = "9a9c4a2d-549c-4021-8e21-c82b68103df0"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "91a5fc5"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification coverageFloorAndDefectsReviewGate : Test { :>> id = "03314f12-242b-4053-a0e6-dd494fba9c4d"; :>> title = "Sprint 12 review gate — three passes per D0172"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Review: the source diff is checked for behavior change, stored data, security and residual risk."; }
    // RAN: Pass 1, stored data: no format or wire change; only the debug log rotation writes differently. Pass 2, security: a sign-in is dropped when the server changes. Pass 3, residual: issue028, and some older tests that asserted the defective behaviour were rewritten. Not run: real-Obsidian e2e and a real device.
    part coverageFloorAndDefectsReviewGateR1 : TestResult { :>> id = "dd2f094e-906b-423f-9710-b50fd93cf8bd"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "91a5fc5"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification coverageFloorAndDefectsCloseOutGate : Test { :>> id = "7bb95352-96cd-437b-92fd-472b1f21fd6a"; :>> title = "Sprint 12 closeOut gate (autonomous, D0049)"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "CloseOut: implement and review pass, the task result is recorded, issue025 to issue027 have a done resolver."; }
    // RAN: Implement and review gates and the task result are recorded at 91a5fc5. Not run: GitHub CI at this commit.
    part coverageFloorAndDefectsCloseOutGateR1 : TestResult { :>> id = "a44d0f3e-e72d-4f07-a6be-31339ea0b252"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "91a5fc5"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification coverageFloorAndDefectsRetroGate : Test { :>> id = "68195532-d23a-48b6-b631-e6b8888e1141"; :>> title = "Sprint 12 retro gate (autonomous, D0049)"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::analyze; :>> procedureText = "Retro: the avoidable problems of this sprint are tracked as issue025, issue026, issue027 and issue028."; }
    // RAN: Avoidable problems: branches that no test reached held real defects (issue025, issue026, issue027); the rotation redesign leaves one race (issue028).
    part coverageFloorAndDefectsRetroGateR1 : TestResult { :>> id = "a70bf4d3-30d5-4d45-bde9-b583edd445fd"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "91a5fc5"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
}
