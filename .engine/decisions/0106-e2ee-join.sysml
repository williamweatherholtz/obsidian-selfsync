// D0106 (status: the `status` field below is the truth) — E2EE custody clause 2 of 7 - a device or collaborator joins by typing the password once
// Recorded via `keel record decision` (engine D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, engine D0106): flip status + add the d0106Accept event on sign-off.
package Decision0106 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    part d0106 : Decision {
        :>> id = "4ffedc32-1525-4a6c-babc-d96773c5da37";
        :>> title = "E2EE custody clause 2 of 7 - a device or collaborator joins by typing the password once";
        :>> createdAt = "2026-11-10";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::accepted;
        :>> context = "Clause 2 of 7 of D0098. A device setup link carries server and username only. A share link carries server and a single-use token (client/src/sharelink.ts:11-29). A joining device has no key material and must get the vault key without the server learning it.";
        :>> decision = "A second device, or a collaborator who redeemed a share, is asked for the encryption password once. The client fetches the keyring, derives the KEK, checks the verifier, unwraps VK and pins it. Three outcomes are told apart before any content is read, by the table of D0099: corrupt keyring, unsupported KDF parameters and wrong password. A keyring whose vault_id differs from the link's vid, or from the pin, is changed keyring and blocks the link. The setup link and the share link gain e2ee=1 and the vault id, and never carry VK or the password. A joining device that sees the flag and receives 404, or a keyring with a different id, fails closed with a named reason.";
        :>> rationale = "Typing the password once is the simplest join that needs no asymmetric crypto. Asymmetric wrapping would need X25519 in WebCrypto on every supported runtime, a matrix that is unverified for Obsidian's Electron and the mobile WebViews. The link flag gives a fresh device an expectation it can hold the server to, which closes the lying-server join case. ALTERNATIVES: (i) carry VK in the link - rejected, a link pasted in chat would grant decryption. (ii) per-recipient wrapped keys with public-key crypto - deferred to a later design with key rotation.";
        :>> consequences = "The join prompt distinguishes the outcomes. The setup link in connstr.ts (client/src/connstr.ts:50) and the share link in sharelink.ts gain the flag and the id. The wizard fails closed when the flag and a 404 disagree.";
    }
    #DerivedFrom dependency from d0106 to us013;
    #DependsOn dependency from d0106 to d0105;
    #DependsOn dependency from d0106 to d0102;

    // acceptance event (D0121 review-queue sign-off; D0066/D0106 — human-judged, not fabricated)
    verification d0106Accept : Test { :>> id = "16be020e-3ce7-4f83-828e-219b34d81db3"; :>> method = VerificationMethod::confirmation; :>> procedureText = "recorded from chat - their words, verbatim: “Encryption design. Records: d0096, d0099, d0100, d0101, d0102, d0103, d0104, d0105, d0106, d0107, d0109, d0111, d0112. DECISION: Does the shipped encryption design stand as the record? [x] Accept the design as built”"; }
    part d0106AcceptR1 : TestResult { :>> id = "aa9d4a3e-27a0-41bf-bb20-aecc88ece6e4"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "b895137"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "wweatherholtz"; :>> createdBy = "ai"; }
}
