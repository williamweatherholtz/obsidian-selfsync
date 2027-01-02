// ProjectDeliveryS17 — Sprint 17: change an encrypted vault's key and guard recorded verdicts. EXECUTE. 8 pts.
package ProjectDeliveryS17 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    #CharteredBy dependency from keyRotationAndGuardsStory to d0047;
    #Delivers dependency from keyRotationAndGuardsStory to e2eeVaultKeyRotation;
    #Delivers dependency from keyRotationAndGuardsStory to stagedTestImportGuard;
    #Delivers dependency from keyRotationAndGuardsStory to dispositionAttestedCheck;
    #Delivers dependency from keyRotationAndGuardsStory to dodEditGuard;

    part keyRotationAndGuardsStory : Story {
        :>> id = "ccd9bc22-9b99-448e-8ace-e4106b19bfba";
        :>> title = "Sprint 17: vault key change and verdict guards (8 pts)";
        :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> kind = WorkKind::code; :>> priority = WorkPriority::p0; :>> owner = "ai"; :>> estimatedPoints = 8;
    }

    action def DeliveryRunS17 {
        action storyKeyRotationAndGuards;
        verification storyKeyRotationAndGuardsDoD : Test { :>> id = "13048119-8c90-4e01-a2a5-80b251085a3f"; :>> method = VerificationMethod::test; :>> procedureText = "DELIVERED BACKLOG ITEMS: e2eeVaultKeyRotation, stagedTestImportGuard, dispositionAttestedCheck, dodEditGuard. Done means each task's DoD passes."; }
        // RAN: All four delivered tasks carry a pass.
        part storyKeyRotationAndGuardsDoDR1 : TestResult { :>> id = "f9da5485-907c-43aa-816a-ef9b725f8312"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "1d7f6b6"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    }

    verification keyRotationAndGuardsRefineGate : Test { :>> id = "dd8489a6-447a-4e71-9036-4a58672629c2"; :>> title = "Sprint 17 refine gate (DoR)"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "DoR: 8 points, charter d0047, four items, d0113 accepted. Written 2027-01-02 after the implementation, not before it."; }
    // RAN: Set as stated. Written after the fact.
    part keyRotationAndGuardsRefineGateR1 : TestResult { :>> id = "5079032f-8b24-4845-bfdc-a477ad8f98d9"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "1d7f6b6"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    verification keyRotationAndGuardsStandupGate : Test { :>> id = "d265b52e-caa5-4b41-bd63-0bd0c7e328bc"; :>> title = "Sprint 17 standup gate"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Standup: server swap, client copy, then the two guards and the ten re-judgements. Written 2027-01-02 after the implementation, not before it."; }
    // RAN: Order followed. Written after the fact.
    part keyRotationAndGuardsStandupGateR1 : TestResult { :>> id = "bb3d9087-c2f1-4230-b2a4-20d2af221974"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "1d7f6b6"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    verification keyRotationAndGuardsImplementGate : Test { :>> id = "079bfaec-839d-4b19-8f08-cd88af33fb36"; :>> title = "Sprint 17 implement gate"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::test; :>> procedureText = "Implement: the four task DoDs hold."; }
    // RAN: Server tests and clippy clean. Client 1774 passed, 3 skipped, coverage above every floor. The key change ran in real Obsidian.
    part keyRotationAndGuardsImplementGateR1 : TestResult { :>> id = "4c628271-db9a-4022-b50c-9bd1744cfa52"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "1d7f6b6"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    verification keyRotationAndGuardsReviewGate : Test { :>> id = "62b0cf05-3603-4478-83ac-f384deda8c60"; :>> title = "Sprint 17 review gate — three passes per D0172"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "Review: self-review for lost edits, resurrected deletes and half-changed vaults."; }
    // RAN: The real-server test found that an edit made during the change lost its merge ancestor. The real-Obsidian test found a dropped reconnect. Both are fixed with tests. No independent reviewer.
    part keyRotationAndGuardsReviewGateR1 : TestResult { :>> id = "3811f75a-2ea2-41dd-8c5d-44e6d232ef00"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "1d7f6b6"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    verification keyRotationAndGuardsCloseOutGate : Test { :>> id = "75751fb6-3c55-4b04-bdba-41ba99decb32"; :>> title = "Sprint 17 closeOut gate (autonomous, D0049)"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::inspect; :>> procedureText = "CloseOut: implement and review pass and task results are recorded."; }
    // RAN: Recorded at 1d7f6b6. Not yet run: GitHub CI on this change.
    part keyRotationAndGuardsCloseOutGateR1 : TestResult { :>> id = "63519986-b3aa-4c06-8e70-a02e065da5c1"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "1d7f6b6"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
    verification keyRotationAndGuardsRetroGate : Test { :>> id = "c65a84b9-0d45-414b-bdce-1a218a0b2ec6"; :>> title = "Sprint 17 retro gate (autonomous, D0049)"; :>> createdAt = "2027-01-02"; :>> createdBy = "ai"; :>> method = VerificationMethod::analyze; :>> procedureText = "Retro: avoidable-issue scan found one new item, issue035: passed DoDs were reworded without a new verdict. Resolved by dodEditGuard in this sprint."; }
    // RAN: Avoidable: ten passed tasks turned suspect because their DoD text was reworded after the verdict. That is now issue035, resolved by dodEditGuard, added in this sprint. Avoidable: the reconnect defect was invisible to tests that stub the socket, and the real-Obsidian spec now covers the key change.
    part keyRotationAndGuardsRetroGateR1 : TestResult { :>> id = "9dd5f637-19d4-4937-b868-4f37071741f6"; :>> outcome = VerdictKind::proposed; :>> judgedAgainst = "1d7f6b6"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "ai"; }
}
