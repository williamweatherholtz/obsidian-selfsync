// D0096 (status: the `status` field below is the truth) — Build optional per-vault end-to-end encryption of content, chosen at vault creation
// Recorded via `keel record decision` (engine D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, engine D0106): flip status + add the d0096Accept event on sign-off.
package Decision0096 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    part d0096 : Decision {
        :>> id = "c5b56499-bbcc-4179-9de4-44555e19e664";
        :>> title = "Build optional per-vault end-to-end encryption of content, chosen at vault creation";
        :>> createdAt = "2026-11-10";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::accepted;
        :>> context = "D0007 adopted a trusted-server model and deferred client-side encryption. D0009 then declined it on 2026-07-05 for a single-operator self-host. On 2026-11-10 the owner directed the opposite (st009, us012). The direction: architect an end-to-end encryption feature, compare it to published practice, put it through a panel, and carry it out. The server today writes every committed file as plaintext to its mirror (server/src/vault.rs:687-690). It rebuilds the index from that mirror (vault.rs:464-473). It verifies the whole-file sha256 at commit (vault.rs:618). A Read grant on a share receives every chunk in the clear (server/src/api.rs:184-197). The design spec docs/design/specs/2026-11-10-e2ee-design.md grounds this Decision.";
        :>> decision = "Build an OPTIONAL, per-vault, end-to-end encryption mode. A user chooses it when the vault is created. Content of every synced file, including .obsidian config, is encrypted on the device before upload. Only devices that hold the vault key can decrypt it. Paths, sizes, mtimes, versions, device names and chunk equality within one vault stay visible to the server. The chunk-length sequence can fingerprint a known document. This is content-only encryption. Obsidian Sync encrypts paths, so the boundary is this project's own choice, not a precedent. Freshness (rollback by the server) is not protected. The local device stays trusted. The feature is off by default. A plaintext vault behaves exactly as today. D0009 is retired whole. D0007 keeps every clause except the one that defers client-side encryption.";
        :>> rationale = "The owner reversed the direction. The recorded basis for D0009 (single-operator self-host, cost over benefit) no longer governs. Content-only encryption keeps the three properties the product is built on. Those are a readable mirror tree on the server, real conflict copies by name, and share and mount semantics that work on paths. Path encryption would break all three and is separable. Opt-in at creation avoids a migration mechanism. An existing vault is encrypted in one order: delete the old vault from the plugin, create the encrypted vault under the same name, switch to it with the existing upload flow. The old server copy is deleted, not scrubbed, and earlier operator backups still hold it. ALTERNATIVES: (i) stay on D0009 - rejected by the owner's direction. (ii) full path and structure encryption - rejected for v1, it removes the readable mirror and changes conflict naming. (iii) mandatory encryption for every vault - rejected, it imposes a lose-the-password risk on users who trust their host.";
        :>> consequences = "A new Need (nE2eeContentPrivacy) and ten SystemRequirements enter the model. The D0099 to D0104 set records the construction and the protocol. The D0105 to D0112 set records custody, sharing, migration and the KDF cost policy. The trust model in docs/deployment.md and README.md changes from 'no E2EE' to 'optional E2EE, content only'. The CMMC posture note gains the at-rest option. Delivery is five sprints: E1 crypto core, E2 server, E3a client wiring, E3b client flows, E4 real-server e2e and release. Five follow-ups are tracked and out of v1: encrypted mount sources, password change, vault-key rotation, path encryption, recovery key.";
    }
    #Supersede dependency from d0096 to d0009;
    #SupersedeClause dependency from d0096 to d0007;
    #DerivedFrom dependency from d0096 to us012;

    // acceptance event (D0121 review-queue sign-off; D0066/D0106 — human-judged, not fabricated)
    verification d0096Accept : Test { :>> id = "fe8ad58e-c114-4281-a920-5bbeb4566656"; :>> method = VerificationMethod::confirmation; :>> procedureText = "recorded from chat - their words, verbatim: “Encryption design. Records: d0096, d0099, d0100, d0101, d0102, d0103, d0104, d0105, d0106, d0107, d0109, d0111, d0112. DECISION: Does the shipped encryption design stand as the record? [x] Accept the design as built”"; }
    part d0096AcceptR1 : TestResult { :>> id = "d8740ea1-2f37-4153-bf85-c309e4d5bc38"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "b895137"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "wweatherholtz"; :>> createdBy = "ai"; }
}
