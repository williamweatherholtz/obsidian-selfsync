// ProjectDeliveryS15 — Sprint 15: close the defects left open by sprints 11 to 14. EXECUTE. 5 pts.
package ProjectDeliveryS15 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    #CharteredBy dependency from closeOpenDefectsStory to d0122;
    #Delivers dependency from closeOpenDefectsStory to serverFoldVersionSkew;
    #Delivers dependency from closeOpenDefectsStory to engineResyncPreservesProject;
    #Delivers dependency from closeOpenDefectsStory to logRotationConcurrentAppend;
    #Delivers dependency from closeOpenDefectsStory to dependencyUpdatesStayGreen;

    part closeOpenDefectsStory : Story {
        :>> id = "2b687f5d-5cf5-466a-a2fa-1522118e6b53";
        :>> title = "Sprint 15: close the remaining defects (5 pts)";
        :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> kind = WorkKind::code; :>> priority = WorkPriority::p0; :>> owner = "ai"; :>> estimatedPoints = 5;
    }

    action def DeliveryRunS15 {
        action storyCloseOpenDefects;
        verification storyCloseOpenDefectsDoD : Test { :>> id = "a49cebbc-fb42-410e-881b-b8a0e2f1d4eb"; :>> method = VerificationMethod::test; :>> procedureText = "DELIVERED BACKLOG ITEMS: serverFoldVersionSkew, engineResyncPreservesProject, logRotationConcurrentAppend, dependencyUpdatesStayGreen. Done means each task's DoD passes."; }
        // RAN: All four delivered tasks carry a pass.
        part storyCloseOpenDefectsDoDR1 : TestResult { :>> id = "112d8d78-f510-42a0-b862-e09b5418a3ad"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "0ede16d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    }

    verification closeOpenDefectsRefineGate : Test { :>> id = "110d1ccf-280b-4822-a627-cf68ad137abf"; :>> title = "Sprint 15 refine gate (DoR)"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "DoR: 5 points, charter d0122, four items, no blocker. Written 2027-01-01 after the implementation, not before it."; }
    // RAN: Set as stated. Written after the fact.
    part closeOpenDefectsRefineGateR1 : TestResult { :>> id = "c3eb823b-4f54-4b74-a194-e4a76a0a484f"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "0ede16d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification closeOpenDefectsStandupGate : Test { :>> id = "5e9f0f49-18c1-4651-b7d5-493ba9f5df09"; :>> title = "Sprint 15 standup gate"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Standup: fold, resync check, rotation race. No blocker. Written 2027-01-01 after the implementation, not before it."; }
    // RAN: Order followed. Written after the fact.
    part closeOpenDefectsStandupGateR1 : TestResult { :>> id = "72c8b05a-0bda-4bd0-b335-f7d0de90eb2b"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "0ede16d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification closeOpenDefectsImplementGate : Test { :>> id = "f65ee7ad-d26c-404f-afe5-15d3356bb777"; :>> title = "Sprint 15 implement gate"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::test; :>> procedureText = "Implement: the four task DoDs hold."; }
    // RAN: cargo test and clippy clean, 1734 client tests passed and 3 skipped.
    part closeOpenDefectsImplementGateR1 : TestResult { :>> id = "f528323d-372b-4cfd-a06d-7eb4f08f62eb"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "0ede16d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification closeOpenDefectsReviewGate : Test { :>> id = "ad357295-c088-48a3-ac9c-8c3b77afe4d5"; :>> title = "Sprint 15 review gate — three passes per D0172"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Review: checked for stored-identity change and residual risk."; }
    // RAN: Identity is unchanged for every path without a code point newer than Unicode 15. Residual: the resync check covers listed strings only.
    part closeOpenDefectsReviewGateR1 : TestResult { :>> id = "61fa2022-8243-416d-afba-5ad4c014c37a"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "0ede16d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification closeOpenDefectsCloseOutGate : Test { :>> id = "6a702f2b-2be5-4ce2-9abd-a1657abbc450"; :>> title = "Sprint 15 closeOut gate (autonomous, D0049)"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "CloseOut: implement and review pass and task results are recorded."; }
    // RAN: Recorded at 0ede16d. Not yet run: GitHub CI on this change.
    part closeOpenDefectsCloseOutGateR1 : TestResult { :>> id = "5ee1c934-2304-4ff2-a02a-326a2b1b4c6f"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "0ede16d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification closeOpenDefectsRetroGate : Test { :>> id = "2b62309c-cf2f-4a62-94f0-adacb7236ba2"; :>> title = "Sprint 15 retro gate (autonomous, D0049)"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::analyze; :>> procedureText = "Retro: avoidable-issue scan found no new item; the defects are already tracked as issue021, issue024 and issue028."; }
    // RAN: No new item: already tracked as issue021, issue024 and issue028.
    part closeOpenDefectsRetroGateR1 : TestResult { :>> id = "ffa4cad8-6506-4dd6-a968-29f0b90dd3f6"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "0ede16d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
}
