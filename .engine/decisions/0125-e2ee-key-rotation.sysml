// D0125 (status: the `status` field below is the truth) — Change an encrypted vault's key by re-encrypting a staging copy and swapping it in
// Recorded via `keel record decision` (D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, D0106): flip status + add the d0125Accept event on sign-off.
package Decision0125 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    part d0125 : Decision {
        :>> id = "7597e4ce-c9d3-4ac3-9bfa-a8162ee3991e";
        :>> title = "Change an encrypted vault's key by re-encrypting a staging copy and swapping it in";
        :>> createdAt = "2027-01-02";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::accepted;
        :>> context = "D0108 left cryptographic revocation as a follow-up, so a removed collaborator kept a working key. The owner said on 2027-01-02 to stop deferring and to solve these problems permanently.";
        :>> decision = "The owner's device re-encrypts the server's content under a new vault key, vault_id and password into a hidden staging vault. POST /api/v/:vault/rotate swaps it in only if the key id and version are still the ones copied. Every encrypted-vault request names its key in x-selfsync-e2ee-key, and after a change the server answers 503 to any other key or none. Pending share links are revoked and grants stay. This replaces, for rotation only, the D0108 rule that the key record is never replaced. The password is changed by the same action, so the separate re-wrap task e2eePasswordChange is not built.";
        :>> rationale = "An in-place rewrite would leave a half-converted vault after any interruption. A staging copy leaves the old key fully in force until one atomic swap. Re-wrapping the same key under a new password would evict nobody, and a second way to change a password would invite the owner to pick the one that does not lock anyone out.";
        :>> consequences = "The change downloads and uploads the whole vault and needs disk space for a second copy. Every other device re-enrols and merges as on first contact, so a note deleted elsewhere while it was offline can come back. Content a removed person already downloaded stays readable to them. D0102's rule that the server does not parse the key record narrows: it now reads the public vault_id.";
    }

    // acceptance event (D0121 review-queue sign-off; D0066/D0106 — human-judged, not fabricated)
    verification d0125Accept : Test { :>> id = "14d0fcdb-be2e-480d-a630-842cea8f4e43"; :>> method = VerificationMethod::confirmation; :>> procedureText = "recorded from chat - their words, verbatim: “Accept both, push the keel fix, prepare the summary. And our tests should be scoped sufficiently such that they're conclusive. If keel wasn't, raise an issue (right?)” WARN: read-back - the quoted words do not name d0125 (D0201 B); recorded as given (D0423)."; }
    part d0125AcceptR1 : TestResult { :>> id = "40a2ed95-2cc1-4cf5-a99f-5427ca2f4b79"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "218446c"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "wweatherholtz"; :>> createdBy = "ai"; }
    // The decision text drops this task: the key change also changes the password.
    #Supersede dependency from d0125 to e2eePasswordChange;
}
