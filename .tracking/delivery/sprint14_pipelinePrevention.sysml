// ProjectDeliveryS14 — Sprint 14: prevent internally caused pipeline failures. EXECUTE. 5 pts.
package ProjectDeliveryS14 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    #CharteredBy dependency from pipelinePreventionStory to d0119;
    #Delivers dependency from pipelinePreventionStory to pipelinePrevention;

    part pipelinePreventionStory : Story {
        :>> id = "f60120c9-5fc7-43aa-9c0c-29ec15961bb5";
        :>> title = "Sprint 14: prevent internally caused pipeline failures (5 pts)";
        :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> kind = WorkKind::code; :>> priority = WorkPriority::p0; :>> owner = "ai"; :>> estimatedPoints = 5;
    }

    action def DeliveryRunS14 {
        action storyPipelinePrevention;
        verification storyPipelinePreventionDoD : Test { :>> id = "929b9558-4bb1-4978-a6b1-65047aeef27e"; :>> method = VerificationMethod::test; :>> procedureText = "DELIVERED BACKLOG ITEMS: pipelinePrevention. Done means that task's DoD passes, verified by running the hook."; }
        // RAN: pipelinePrevention carries a pass.
        part storyPipelinePreventionDoDR1 : TestResult { :>> id = "f1930a1c-9fc2-4e00-9100-4b3fd238f461"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "e362a1c"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    }

    verification pipelinePreventionRefineGate : Test { :>> id = "c72f3912-4461-42d1-af2f-57b7102a8980"; :>> title = "Sprint 14 refine gate (DoR)"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "DoR: 5 points, charter d0119, one item, no blocker. Written 2027-01-01 after the implementation, not before it."; }
    // RAN: Set as stated. Written after the fact.
    part pipelinePreventionRefineGateR1 : TestResult { :>> id = "f501933e-d0bc-4793-b4de-9eba21ae6236"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "e362a1c"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification pipelinePreventionStandupGate : Test { :>> id = "922abde7-c2ab-4643-8d6b-1edf3daa4d59"; :>> title = "Sprint 14 standup gate"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Standup: hook, release concurrency, runner image, update policy. No blocker. Written 2027-01-01 after the implementation, not before it."; }
    // RAN: Order followed. Written after the fact.
    part pipelinePreventionStandupGateR1 : TestResult { :>> id = "d7928789-22c6-49d2-b247-38fb6fc253bc"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "e362a1c"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification pipelinePreventionImplementGate : Test { :>> id = "9f68a253-7f3d-464f-b6a1-d654400317d6"; :>> title = "Sprint 14 implement gate"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::test; :>> procedureText = "Implement: the pipelinePrevention DoD holds."; }
    // RAN: Hook exercised on three refusal or skip cases and one full passing run.
    part pipelinePreventionImplementGateR1 : TestResult { :>> id = "ba7f646e-aa87-456c-ab64-3335723102fc"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "e362a1c"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification pipelinePreventionReviewGate : Test { :>> id = "8509d85b-5420-4032-8c93-4abab5e7e28c"; :>> title = "Sprint 14 review gate — three passes per D0172"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Review: the change is checked for gaps and side effects."; }
    // RAN: Pass 1, gaps: merges made on GitHub and SKIP_PREPUSH bypass the hook. Pass 2, side effects: a code push takes minutes longer. Pass 3, policy: dependencyUpdatesStayGreen stays open until the owner accepts the update policy.
    part pipelinePreventionReviewGateR1 : TestResult { :>> id = "a08e5213-fcc1-4fad-9801-3d89abf14c4a"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "e362a1c"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification pipelinePreventionCloseOutGate : Test { :>> id = "4a5c0051-0c2e-446a-8b56-51c811ce43b4"; :>> title = "Sprint 14 closeOut gate (autonomous, D0049)"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "CloseOut: implement and review pass and the task result is recorded."; }
    // RAN: Recorded at e362a1c. Not yet run: GitHub CI on this change.
    part pipelinePreventionCloseOutGateR1 : TestResult { :>> id = "83be0b3c-74c9-4263-9279-576bc23c10b3"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "e362a1c"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
    verification pipelinePreventionRetroGate : Test { :>> id = "0d3ae967-901b-4574-b44b-575461d6ebdd"; :>> title = "Sprint 14 retro gate (autonomous, D0049)"; :>> createdAt = "2027-01-01"; :>> createdBy = "ai"; :>> method = VerificationMethod::analyze; :>> procedureText = "Retro: avoidable problems are tracked as issue033 and issue034."; }
    // RAN: Earlier sprints pushed without running the CI checks first.
    part pipelinePreventionRetroGateR1 : TestResult { :>> id = "2958d3eb-6a2e-40ea-808d-b363e64e701e"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "e362a1c"; :>> judgedAt = "2027-01-01"; :>> judgedBy = "ai"; }
}
