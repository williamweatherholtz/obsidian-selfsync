// ProjectDeliveryS19 — Sprint 19: close the two gaps the owner ticked, and the fault one of them exposed. EXECUTE. 5 pts.
package ProjectDeliveryS19 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    #CharteredBy dependency from mountAndFolderGapsStory to d0047;
    #Delivers dependency from mountAndFolderGapsStory to caseFolderCanonicalNewFiles;
    #Delivers dependency from mountAndFolderGapsStory to mountsRealObsidianE2e;
    #Delivers dependency from mountAndFolderGapsStory to mountRecordsSaved;

    part mountAndFolderGapsStory : Story {
        :>> id = "1a1a2643-881c-48b0-b43d-f89db8eba364";
        :>> title = "Sprint 19: combined folders and re-capitalised folders (5 pts)";
        :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> kind = WorkKind::code; :>> priority = WorkPriority::p0; :>> owner = "ai"; :>> estimatedPoints = 5;
    }

    action def DeliveryRunS19 {
        action storyMountAndFolderGaps;
        verification storyMountAndFolderGapsDoD : Test { :>> id = "c8a10ebb-eacf-452d-8a36-398438780a4d"; :>> method = VerificationMethod::test; :>> procedureText = "DELIVERED BACKLOG ITEMS: caseFolderCanonicalNewFiles, mountsRealObsidianE2e, mountRecordsSaved. Done means each task's DoD passes."; }
        // RAN: All three delivered tasks carry a pass.
        part storyMountAndFolderGapsDoDR1 : TestResult { :>> id = "2ba51648-16c5-4183-b3b5-542242cc419c"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "6a90f0b"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    }

    verification mountAndFolderGapsRefineGate : Test { :>> id = "8a6c66a6-877b-4425-b590-983bb012a6c3"; :>> title = "Sprint 19 refine gate (DoR)"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "DoR: 5 points, charter d0047. Two items ticked by the owner in st034; the third was found by the second one and added. Written 2027-01-02 after the implementation, not before it."; }
    // RAN: Set as stated. Written after the fact.
    part mountAndFolderGapsRefineGateR1 : TestResult { :>> id = "5fd19b7e-2cd0-4083-87b4-3ef8071a5aa9"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "6a90f0b"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    verification mountAndFolderGapsStandupGate : Test { :>> id = "793d03d2-ee43-457c-998f-1533ddc923e0"; :>> title = "Sprint 19 standup gate"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Standup: write the folder fix and its tests, then the real-Obsidian spec, then fix what the spec finds. Written 2027-01-02 after the implementation, not before it."; }
    // RAN: Order followed. Written after the fact.
    part mountAndFolderGapsStandupGateR1 : TestResult { :>> id = "f42e444f-f9c9-4987-b5ca-c7e6ee0f9380"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "6a90f0b"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    verification mountAndFolderGapsImplementGate : Test { :>> id = "34c8150b-64df-42a4-a4e3-0daa6aeef53b"; :>> title = "Sprint 19 implement gate"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::test; :>> procedureText = "Implement: the DoD of each of the three tasks holds."; }
    // RAN: 1794 client tests pass with the coverage floors unchanged. Each fix was removed and its tests failed. The spec was run against two planted faults and caught both.
    part mountAndFolderGapsImplementGateR1 : TestResult { :>> id = "530f6802-e906-41a0-a777-2e78cda27945"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "6a90f0b"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    verification mountAndFolderGapsReviewGate : Test { :>> id = "d8e86233-7a50-4700-994c-0d03cf7eaaf7"; :>> title = "Sprint 19 review gate — three passes per D0172"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Review: self-review for a case where a new file takes the wrong folder, a save is lost, or an idle poll writes."; }
    // RAN: Removing the exclusion in one place left the spec green, because a second place also applies it; the planted fault was moved to the shared rule. A folder renamed on the server is followed from the next full pass, not within the seconds before it. No independent reviewer.
    part mountAndFolderGapsReviewGateR1 : TestResult { :>> id = "985808fc-5481-4452-86a0-0c46348e98b2"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "6a90f0b"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    verification mountAndFolderGapsCloseOutGate : Test { :>> id = "5bb5adab-99d1-4c6b-9d3d-5a4117fef446"; :>> title = "Sprint 19 closeOut gate (autonomous, D0049)"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "CloseOut: the three task results are recorded."; }
    // RAN: Recorded at 6a90f0b. Not yet run: GitHub CI on this change.
    part mountAndFolderGapsCloseOutGateR1 : TestResult { :>> id = "00fe07ee-35ee-4b51-8e03-63cb4c2eca18"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "6a90f0b"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    verification mountAndFolderGapsRetroGate : Test { :>> id = "bd6e55b8-5d79-4a33-951a-8357e2b328d9"; :>> title = "Sprint 19 retro gate (autonomous, D0049)"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::analyze; :>> procedureText = "Retro: avoidable-issue scan found one item, issue039, resolved by mountRecordsSaved in this sprint."; }
    // RAN: Avoidable: a save that depends on the caller also setting a flag. persist() now sets it itself, and a test pins that. Combined folders had no real-Obsidian test, so this went unseen from 2026-09-16; mounts.pwspec.ts is that test, run locally and not in CI.
    part mountAndFolderGapsRetroGateR1 : TestResult { :>> id = "9ac0e0c5-c84d-4584-ab24-e104a8cdd27b"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "6a90f0b"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
}
