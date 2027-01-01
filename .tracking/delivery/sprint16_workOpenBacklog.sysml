// ProjectDeliveryS16 — Sprint 16: work the nine older open issues and set up cloud sessions. EXECUTE. 8 pts.
package ProjectDeliveryS16 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    #CharteredBy dependency from workOpenBacklogStory to d0047;
    #Delivers dependency from workOpenBacklogStory to standingClaimSettleTry;
    #Delivers dependency from workOpenBacklogStory to configSectionRenderStorm;
    #Delivers dependency from workOpenBacklogStory to e2eeMirrorScanCap;
    #Delivers dependency from workOpenBacklogStory to e2eeKdfMeasureCommand;
    #Delivers dependency from workOpenBacklogStory to scopedEventDrivenSettings;
    #Delivers dependency from workOpenBacklogStory to shareRevokeKeyNotice;
    #Delivers dependency from workOpenBacklogStory to cloudSessionSetup;

    part workOpenBacklogStory : Story {
        :>> id = "e58251b5-0fd0-4c9f-89cc-8db6178025de";
        :>> title = "Sprint 16: older open issues and cloud session set-up (8 pts)";
        :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> kind = WorkKind::code; :>> priority = WorkPriority::p0; :>> owner = "ai"; :>> estimatedPoints = 8;
    }

    action def DeliveryRunS16 {
        action storyWorkOpenBacklog;
        verification storyWorkOpenBacklogDoD : Test { :>> id = "f0e2f481-3d78-4c64-925e-29a322eba7a7"; :>> method = VerificationMethod::test; :>> procedureText = "DELIVERED BACKLOG ITEMS: standingClaimSettleTry, configSectionRenderStorm, e2eeMirrorScanCap, e2eeKdfMeasureCommand, scopedEventDrivenSettings, shareRevokeKeyNotice, cloudSessionSetup. Done means each task's DoD passes."; }
        // RAN: All seven delivered tasks carry a pass.
        part storyWorkOpenBacklogDoDR1 : TestResult { :>> id = "5a9c6ecd-2c03-4f6b-b228-a05d9bbaeacf"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "fc4567d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    }

    verification workOpenBacklogRefineGate : Test { :>> id = "d1425869-4bc5-47d4-a37f-7d935087f091"; :>> title = "Sprint 16 refine gate (DoR)"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "DoR: 8 points, charter d0047, seven items. issue013 and issue016 wait for d0113 and d0114. Written 2027-01-01 after the implementation, not before it."; }
    // RAN: Set as stated. Written after the fact.
    part workOpenBacklogRefineGateR1 : TestResult { :>> id = "e7c1da0c-1158-4975-9e70-e3bb2ff744eb"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "fc4567d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification workOpenBacklogStandupGate : Test { :>> id = "3daf6cb5-3364-4ab8-873d-cd9416890460"; :>> title = "Sprint 16 standup gate"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Standup: session hook, then the small issues, then the two that need Obsidian. Written 2027-01-01 after the implementation, not before it."; }
    // RAN: Order followed in substance. Written after the fact.
    part workOpenBacklogStandupGateR1 : TestResult { :>> id = "c4599dba-3da7-4779-a36a-779584bbed8a"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "fc4567d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification workOpenBacklogImplementGate : Test { :>> id = "a9f9a574-133d-469c-aaac-1a86772b5ebe"; :>> title = "Sprint 16 implement gate"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::test; :>> procedureText = "Implement: the seven task DoDs hold."; }
    // RAN: Server tests and clippy clean. Client 1746 passed, 3 skipped, coverage above every floor. Two new real-Obsidian arms passed.
    part workOpenBacklogImplementGateR1 : TestResult { :>> id = "9131892b-9074-4707-b4b7-71fc778979fb"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "fc4567d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification workOpenBacklogReviewGate : Test { :>> id = "ea871f7d-58d9-4acc-a173-56c1868333df"; :>> title = "Sprint 16 review gate — three passes per D0172"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Review: self-review for wrong remedies, lost claims and session impact."; }
    // RAN: A sampled mirror verdict says it is a sample. A settle try is not spent on a down link. The session hook never blocks a start. No independent reviewer.
    part workOpenBacklogReviewGateR1 : TestResult { :>> id = "1170a129-9c3d-4227-858a-113938173062"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "fc4567d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification workOpenBacklogCloseOutGate : Test { :>> id = "eec8319d-b671-42df-87a9-7d0749319dfb"; :>> title = "Sprint 16 closeOut gate (autonomous, D0049)"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "CloseOut: implement and review pass and task results are recorded."; }
    // RAN: Recorded at fc4567d. Not yet run: GitHub CI on this change.
    part workOpenBacklogCloseOutGateR1 : TestResult { :>> id = "12d0a2cc-2eb4-4a2c-9c87-8b78e2873f8d"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "fc4567d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification workOpenBacklogRetroGate : Test { :>> id = "08d39aa8-8202-478b-9c8e-f291f4f202aa"; :>> title = "Sprint 16 retro gate (autonomous, D0049)"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::analyze; :>> procedureText = "Retro: avoidable-issue scan found no new item. The one avoidable delay, real-Obsidian tests thought to need a desktop, is fixed in this sprint by the headless command in playwright.obsidian.config.ts; the wait it caused was tracked as issue008 and issue009, and the keel defect is already tracked as issueUnattestedDispositionClosesFinding."; }
    // RAN: Avoidable: the two issues that needed real Obsidian waited because it was thought to need a desktop. It runs headless; the command is now in playwright.obsidian.config.ts. No new item: the wait it caused was tracked as issue008 and issue009, and the keel defect is already tracked as issueUnattestedDispositionClosesFinding.
    part workOpenBacklogRetroGateR1 : TestResult { :>> id = "203419eb-a0b3-43c6-b9ac-3ef99747f63c"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "fc4567d"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
}
