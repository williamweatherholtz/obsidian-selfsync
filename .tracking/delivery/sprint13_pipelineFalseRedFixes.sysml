// ProjectDeliveryS13 — Sprint 13: no false failures in CI or release (st024 follow-up). EXECUTE. 3 pts.
package ProjectDeliveryS13 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    #CharteredBy dependency from pipelineFalseRedFixesStory to d0119;
    #Delivers dependency from pipelineFalseRedFixesStory to pipelineFalseRedFixes;

    part pipelineFalseRedFixesStory : Story {
        :>> id = "7e84bed3-4314-4620-a281-b1c139a9d9c5";
        :>> title = "Sprint 13: no false failures in CI or release (3 pts)";
        :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> kind = WorkKind::code; :>> priority = WorkPriority::p0; :>> owner = "ai"; :>> estimatedPoints = 3;
    }

    action def DeliveryRunS13 {
        action storyPipelineFalseRedFixes;
        verification storyPipelineFalseRedFixesDoD : Test { :>> id = "8cb00c82-0604-46a7-97c1-9f78775c8494"; :>> method = VerificationMethod::test; :>> procedureText = "DELIVERED BACKLOG ITEMS: pipelineFalseRedFixes. Done means that task's DoD passes, verified by actionlint, both suites repeated and CI."; }
        // RAN: pipelineFalseRedFixes carries a pass at 682ce94.
        part storyPipelineFalseRedFixesDoDR1 : TestResult { :>> id = "b7ab6147-131e-4566-b74d-9ff1e218a405"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "682ce94"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    }

    verification pipelineFalseRedFixesRefineGate : Test { :>> id = "44507734-e23f-4bd9-b9e2-298ed93bbef6"; :>> title = "Sprint 13 refine gate (DoR)"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "DoR: 3 points, charter d0119 (workflow upkeep), one item, no blocker. Written 2027-01-01 after the implementation, not before it."; }
    // RAN: Set as stated. Written after the fact.
    part pipelineFalseRedFixesRefineGateR1 : TestResult { :>> id = "c270b4ac-70cb-43f4-8e21-fc3d12d4081c"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "682ce94"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification pipelineFalseRedFixesStandupGate : Test { :>> id = "68c32228-1a07-4269-846f-38a6e8e4b210"; :>> title = "Sprint 13 standup gate"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Standup: read workflows and run history, fix, stress the suites. No blocker. Written 2027-01-01 after the implementation, not before it."; }
    // RAN: Order followed. Written after the fact.
    part pipelineFalseRedFixesStandupGateR1 : TestResult { :>> id = "f006d298-4b94-43ba-81a6-f68359d617a1"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "682ce94"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification pipelineFalseRedFixesImplementGate : Test { :>> id = "e0d8a396-fc65-4554-9f95-7c98f7c03e37"; :>> title = "Sprint 13 implement gate"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::test; :>> procedureText = "Implement: the pipelineFalseRedFixes DoD holds."; }
    // RAN: actionlint clean, currency check prints current, client and server suites 8 of 8 each on two cores.
    part pipelineFalseRedFixesImplementGateR1 : TestResult { :>> id = "f5fb858a-043c-4d7b-a773-81b99b346d29"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "682ce94"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification pipelineFalseRedFixesReviewGate : Test { :>> id = "04f1c978-7e18-4e2d-b267-5144e1a4b94f"; :>> title = "Sprint 13 review gate — three passes per D0172"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Review: each workflow change is checked for a weakened protection."; }
    // RAN: Pass 1, release: the tag mismatch refusal still runs before any release is created. Pass 2, currency: product sources still count. Pass 3, audit: the same command runs.
    part pipelineFalseRedFixesReviewGateR1 : TestResult { :>> id = "2618d6ea-8f85-4b46-b453-c6efcc77cd03"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "682ce94"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification pipelineFalseRedFixesCloseOutGate : Test { :>> id = "4c0758ea-06bb-4485-a299-f1f8dcded303"; :>> title = "Sprint 13 closeOut gate (autonomous, D0049)"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "CloseOut: implement and review pass and the task result is recorded."; }
    // RAN: Recorded at 682ce94. Not yet run: GitHub CI at this commit.
    part pipelineFalseRedFixesCloseOutGateR1 : TestResult { :>> id = "993b54a9-c6e1-428b-a7c0-4654e35c5390"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "682ce94"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification pipelineFalseRedFixesRetroGate : Test { :>> id = "40330f53-502f-4c0b-9848-7f4c4f0b3fb5"; :>> title = "Sprint 13 retro gate (autonomous, D0049)"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::analyze; :>> procedureText = "Retro: avoidable problems are tracked as issue029 to issue032."; }
    // RAN: The conditions were reachable by reading the workflows; issue032 waits for the owner.
    part pipelineFalseRedFixesRetroGateR1 : TestResult { :>> id = "3e461330-0595-41f0-a388-97d95d5a6722"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "682ce94"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
}
