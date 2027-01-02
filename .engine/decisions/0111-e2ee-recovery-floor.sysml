// D0111 (status: the `status` field below is the truth) — E2EE recovery - lose the password, lose the data, with a 12-character floor
// Recorded via `keel record decision` (engine D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, engine D0106): flip status + add the d0111Accept event on sign-off.
package Decision0111 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    part d0111 : Decision {
        :>> id = "900deb7a-8f3c-42d0-8d0d-6f9ca8a42df6";
        :>> title = "E2EE recovery - lose the password, lose the data, with a 12-character floor";
        :>> createdAt = "2026-11-10";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::accepted;
        :>> context = "Clause 7 of 7 of D0098. Anyone with the keyring can run Argon2id against the wrapped key offline. A weak password makes that cheap. Obsidian Sync states that a lost password is unrecoverable.";
        :>> decision = "The creation dialog refuses an encryption password under 12 characters and refuses a password equal to the login password. It asks for the password twice and states that a lost password loses the data. There is no recovery in v1. A recovery key is the tracked task e2eeRecoveryKey. The dialog shows progress during derivation. The KDF cost policy is D0112. The floor is a length, not an entropy bound.";
        :>> rationale = "The password floor and Argon2id cost are the only brakes on offline guessing. Double entry prevents a typo from locking the user out at creation. A recovery key is a second wrap and is small, but it is scope the owner did not ask for. ALTERNATIVES: (i) a recovery key in v1 - deferred. (ii) no floor - rejected, the keyring is served to every grant.";
        :>> consequences = "The create dialog gains the floor, the equality check and the warning. The KDF measurement and the release policy are D0112.";
    }
    #DerivedFrom dependency from d0111 to us013;
    #DependsOn dependency from d0111 to d0107;

    // acceptance event (D0121 review-queue sign-off; D0066/D0106 — human-judged, not fabricated)
    verification d0111Accept : Test { :>> id = "0c921c48-a5e9-4cd5-b69a-3dd4c299b7ca"; :>> method = VerificationMethod::confirmation; :>> procedureText = "recorded from chat - their words, verbatim: “Encryption design. Records: d0096, d0099, d0100, d0101, d0102, d0103, d0104, d0105, d0106, d0107, d0109, d0111, d0112. DECISION: Does the shipped encryption design stand as the record? [x] Accept the design as built”"; }
    part d0111AcceptR1 : TestResult { :>> id = "6a0bd098-42a7-4bd6-8062-6692a4c5344c"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "b895137"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "wweatherholtz"; :>> createdBy = "ai"; }
}
