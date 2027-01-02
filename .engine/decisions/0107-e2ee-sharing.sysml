// D0107 (status: the `status` field below is the truth) — E2EE sharing - one vault key per grant, the ACL decides access
// Recorded via `keel record decision` (engine D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, engine D0106): flip status + add the d0107Accept event on sign-off.
package Decision0107 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    part d0107 : Decision {
        :>> id = "67726809-11c0-467b-9d09-04a4bcd7c55a";
        :>> title = "E2EE sharing - one vault key per grant, the ACL decides access";
        :>> createdAt = "2026-11-10";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::accepted;
        :>> context = "Clause 3 of 7 of D0098. A Read grant today receives every chunk (server/src/api.rs:184-197, server/src/shares.rs:67-88). A collaborator's transport is bound to the owner-qualified route family. Serving the keyring to a Read grant gives that guest an offline guessing target.";
        :>> decision = "Guests with a Read or ReadWrite grant get the same keyring and unwrap the same VK with the password. The server ACL decides who may read or write. The password decides who can decrypt. The offline guessing exposure is stated in the threat model, and the password floor of clause 7 is the brake.";
        :>> rationale = "One VK per vault for all collaborators is the simplest model that works without asymmetric crypto. The exposure is the same as Obsidian Sync's: anyone with the wrapped key can guess offline. Argon2id cost and the password floor bound it. Hiding the keyring from Read grants would stop collaborators from joining at all. ALTERNATIVES: (i) per-recipient wrapped keys - deferred with clause 2. (ii) keyring for owners only - rejected, a read-only collaborator could never decrypt.";
        :>> consequences = "GET keyring needs a Read grant. The threat model names offline password guessing as not protected. Vault key rotation stays a tracked follow-up.";
    }
    #DerivedFrom dependency from d0107 to us013;
    #DependsOn dependency from d0107 to d0106;

    // acceptance event (D0121 review-queue sign-off; D0066/D0106 — human-judged, not fabricated)
    verification d0107Accept : Test { :>> id = "50bf0edd-3e9b-4730-bdb2-e7d5bd418785"; :>> method = VerificationMethod::confirmation; :>> procedureText = "recorded from chat - their words, verbatim: “Encryption design. Records: d0096, d0099, d0100, d0101, d0102, d0103, d0104, d0105, d0106, d0107, d0109, d0111, d0112. DECISION: Does the shipped encryption design stand as the record? [x] Accept the design as built”"; }
    part d0107AcceptR1 : TestResult { :>> id = "5b8ba8c9-1b67-4177-a873-533fb304620b"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "b895137"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "wweatherholtz"; :>> createdBy = "ai"; }
}
