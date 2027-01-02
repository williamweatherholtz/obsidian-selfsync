// D0101 (status: the `status` field below is the truth) — E2EE clause 3 of 6 - FileMeta.hash stays server-verifiable, a path-bound keyed cid is additive
// Recorded via `keel record decision` (engine D0105 RMWX axis; issue054). Acceptance is a separate explicit
// human gate (method=confirmation, engine D0106): flip status + add the d0101Accept event on sign-off.
package Decision0101 {
    private import EngineElement::*;
    private import EngineWork::*;
    private import EngineVerification::*;
    private import EngineRelationships::*;

    part d0101 : Decision {
        :>> id = "678bbf09-1867-4abd-a248-a0118ae9265c";
        :>> title = "E2EE clause 3 of 6 - FileMeta.hash stays server-verifiable, a path-bound keyed cid is additive";
        :>> createdAt = "2026-11-10";
        :>> createdBy = "ai";
        :>> status = DecisionStatus::accepted;
        :>> context = "Clause 3 of 6 of D0097. The round-1 draft put a keyed HMAC into FileMeta.hash. Five panelists showed the server then cannot verify a commit (server/src/vault.rs:618) and reindex cannot rebuild a row from the mirror (vault.rs:464-482). The client reconciles by comparing three identity strings (client/src/reconcile.ts:19-21).";
        :>> decision = "Two identities. FileMeta.hash is sha256 of the frame stream. The client and the server both compute it, and the existing commit check stays unchanged. A new optional FileMeta.cid is HMAC-SHA256(k_id, u32le length of f, f, plaintext). Here f is identityKey(path, {caseInsensitive: true, normInsensitive: false}) as UTF-8: lowercase, no normalisation. That is exactly the server's fold, so one f names one server row. Only the client computes it. The client verifies it on every pull before it writes the file. FileMeta.size stays the plaintext size. For an encrypted vault the client reconciles on cid. The path is the server-stored path of the row, or the aliased base key for a divergent local spelling, never a raw listing string or a local mount path. A case-only respelling keeps its cid. NFC and NFD spellings are two server rows with two cids. On a device that folds normalisation the local respelling is aliased to the server key, so f does not change. A rename across folded names is a delete plus a create with a new cid, and its chunks dedup. The cid comparison replaces the hash comparison on the client in an encrypted vault. The server stores cid opaquely and refuses a commit without it on an encrypted vault. A row of an encrypted vault without cid fails the pull check closed.";
        :>> rationale = "A server-verifiable hash keeps commit verification, classify_missing and reindex working without the key. A keyed, path-bound cid detects a chunk substituted, dropped or reordered inside a file. It also detects content served under another path. Per-chunk addresses cannot, because the server knows every frame hash. Version rollback stays unprotected, which the spec states. ALTERNATIVES: (i) keyed HMAC in FileMeta.hash - rejected, the server cannot verify or rebuild it. (ii) content-only cid without the path - rejected, a file served under another path would pass.";
        :>> consequences = "FileMeta and CommitRequest gain an optional cid field, additive on the wire. The index schema bumps to 4 for every vault, and cid is its probe-idempotent column add (D0102). Every client identity site routes through the codec. A lint test fails on a sha256hex import outside the chunker, frontmatter.ts, the stream hash, the codec and the main.js build fingerprint.";
    }
    #DerivedFrom dependency from d0101 to us013;
    #DependsOn dependency from d0101 to d0100;

    // acceptance event (D0121 review-queue sign-off; D0066/D0106 — human-judged, not fabricated)
    verification d0101Accept : Test { :>> id = "9f1fc59f-7a26-4b71-ac05-3758b521734b"; :>> method = VerificationMethod::confirmation; :>> procedureText = "recorded from chat - their words, verbatim: “Encryption design. Records: d0096, d0099, d0100, d0101, d0102, d0103, d0104, d0105, d0106, d0107, d0109, d0111, d0112. DECISION: Does the shipped encryption design stand as the record? [x] Accept the design as built”"; }
    part d0101AcceptR1 : TestResult { :>> id = "7617f592-bd01-4797-be88-184dab82041f"; :>> outcome = VerdictKind::pass; :>> judgedAgainst = "b895137"; :>> judgedAt = "2027-01-02"; :>> judgedBy = "wweatherholtz"; :>> createdBy = "ai"; }
}
