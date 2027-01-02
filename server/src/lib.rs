use axum::Router;

pub mod admin;
pub mod admin_ui;
pub mod admins;
pub mod atomicfile;
pub mod api;
pub mod audit;
pub mod auth;
pub mod chunker;
pub mod chunkstore;
pub mod config;
pub mod hash;
pub mod index_store;
pub mod error;
pub mod frame;
pub mod mfa;
pub mod protocol;
pub mod registration;
pub mod sharelinks;
pub mod shares;
pub mod state;
pub mod throttle;
pub mod wire_signature;
pub mod totp;
pub mod tokens;
pub mod users;
pub mod vault;
pub mod vaults;
pub mod ws;

pub use state::AppState;

// The merged router (public sync/login + admin) on one port — used in MERGE mode (D0021 opt-out).
pub fn app(state: AppState) -> Router { build(state, true, true) }

// PUBLIC-only router (D0021): sync + login + register + health. NO /admin, NO /api/admin/*, so an
// /api/admin/* request here 404s. This is what binds to the public port in the default split.
pub fn public_app(state: AppState) -> Router { build(state, true, false) }

// ADMIN-only router (D0021): /admin + /api/admin/* (+ /api/login so the admin page can authenticate,
// + /health for its own liveness). Binds to the private admin address in the default split.
pub fn admin_app(state: AppState) -> Router { build(state, false, true) }

// Shared route groups, composed per surface. No CORS layer: the plugin talks over a NATIVE HTTP
// client (Obsidian requestUrl / mobile), not subject to the browser same-origin policy, and the only
// browser consumer is the same-origin /admin page. `Access-Control-Allow-Origin: *` would needlessly
// let any web page script the API on a logged-in user's behalf. (SEC-LOW-2)
fn build(state: AppState, include_public: bool, include_admin: bool) -> Router {
    use axum::extract::DefaultBodyLimit;
    use axum::routing::{get, post, put};
    // Shared on every surface: unauthenticated liveness + version handshake (apiVersion is stable
    // camelCase wire contract) and /api/login (the admin page authenticates here too).
    let mut r = Router::new()
        .route("/health", get(|axum::extract::State(st): axum::extract::State<AppState>| async move {
            // AC.3.1.9: expose the pre-auth system-use banner (empty ⇒ none) so the client/admin page can
            // show it before credentials are entered. Unauthenticated, like the rest of /health.
            axum::Json(serde_json::json!({ "status": "ok", "apiVersion": crate::protocol::API_VERSION, "schemaHash": crate::wire_signature::signature_hash(), "banner": st.cfg.login_banner }))
        }))
        // D0042: the full canonical wire-contract signature — UNAUTHENTICATED + on every surface, so a
        // client can diff it field-by-field when its embedded hash disagrees with the server's schemaHash.
        // A server too old to expose this 404s, which the client reads as "no signature" -> fail closed.
        .route("/schema", get(|| async { axum::Json(crate::wire_signature::schema_response()) }))
        .route("/api/login", post(auth::login))
        // SEC-AUTH: server-side single-session logout (revokes the presented token). Token-gated by
        // its own body, safe on both surfaces.
        .route("/api/logout", post(auth::logout))
        // Authenticated self-service password change (revokes all sessions). Shared on both surfaces:
        // owner-scoped + AuthToken-gated, so it's safe on the public port and reachable in split mode. (R14 sec#2)
        .route("/api/password", post(auth::change_password))
        // Owner self-service vault delete is SHARED on both surfaces: its only UI trigger is the admin
        // page (which serves on the PRIVATE admin port in the default split), but it's owner-scoped +
        // authenticated so it's safe on the public surface too. (Was public-only → 404'd from the
        // admin page in split mode — critique R8 correctness.)
        .route("/api/vault", axum::routing::delete(api::delete_own_vault))
        // R14 sec#4: owner-scoped share management, SHARED on both surfaces. These are AuthToken-gated
        // + owner-scoped (NOT require_admin), but lived only on the admin router → unreachable in the
        // default split (admin binds to localhost), so a remote user could never manage their OWN
        // shares. Serving them on the public port fixes that; `usernames` (require_admin + an
        // enumeration surface) and all account-admin endpoints stay private below.
        .route("/api/admin/me", get(admin::me))
        .route("/api/admin/vaults", get(admin::my_vaults))
        // D0037: the grantee-username grant path (POST) was retired — sharing is link-based. Only the
        // grant REVOKE remains here (a redeemed link mints the same D0008 Grant, revoked the same way).
        .route("/api/admin/shares", axum::routing::delete(admin::share_delete))
        // D0023 capability share-links — owner-scoped create/list/revoke + an AuthToken-gated redeem.
        // On the shared surface (like the owner share ops above) so they're reachable on the public
        // port in the default split. Redeem is a distinct path (not /share-links/:id) to avoid a
        // matchit static-vs-param sibling conflict.
        .route("/api/share-links", post(admin::share_link_create).get(admin::share_link_list))
        .route("/api/share-links/{id}", axum::routing::delete(admin::share_link_revoke))
        .route("/api/share-redeem", post(admin::share_link_redeem))
        // D0037 onboarding: PUBLIC (no login) — redeem a vault share link AS a new account. The valid
        // single-use link authorizes account creation even under Closed registration (link-as-invite).
        .route("/api/share-redeem-register", post(admin::share_redeem_register));
    // D0038: MFA (TOTP) is DEPRECATED + off by default — mount the self-service /api/mfa/* routes ONLY
    // when MFA_ENABLED=1 re-enables the feature. The mfa module stays compiled (dormant) for reversal.
    if state.cfg.mfa_enabled {
        r = r
            .route("/api/mfa/status", get(mfa::status))
            .route("/api/mfa/enroll", post(mfa::enroll))
            .route("/api/mfa/confirm", post(mfa::confirm))
            .route("/api/mfa/disable", post(mfa::disable));
    }
    if include_public {
        r = r
            .route("/api/register", post(auth::register))
            .route("/api/vaults", get(vaults::list_vaults).post(vaults::create_vault))
            .route("/api/shared", get(api::shared_with_me).delete(api::leave_share)) // list / leave vaults shared WITH the caller
            // Own-vault sync routes: /api/v/{vault}/... (owner defaults to the caller).
            .route("/api/v/{vault}/changes", get(api::changes))
            .route("/api/v/{vault}/meta", get(api::file_meta))
            .route("/api/v/{vault}/chunks/missing", post(api::chunks_missing))
            .route("/api/v/{vault}/chunk/{hash}", put(api::put_chunk).get(api::get_chunk))
            .route("/api/v/{vault}/commit", post(api::commit))
            .route("/api/v/{vault}/status", get(api::status))
            .route("/api/v/{vault}/reindex", post(api::reindex))
            .route("/api/v/{vault}/file", axum::routing::delete(api::delete_file))
            // E2EE (D0102): the per-vault keyring the server stores but cannot open. Read grant; the one
            // route inside scoped() that is exempt from the x-selfsync-e2ee downgrade guard.
            .route("/api/v/{vault}/keyring", get(api::get_keyring))
            // Key rotation (D0125): own vault only, so a collaborator has no route to it.
            .route("/api/v/{vault}/rotate", post(api::rotate_key))
            // Owner-qualified sync routes: /api/u/{owner}/{vault}/... — reach a vault owned by
            // someone else, gated by the share ACL. A distinct `/api/u/` prefix (not
            // `/api/v/{owner}/...`) avoids a matchit param-name conflict.
            .route("/api/u/{owner}/{vault}/changes", get(api::changes))
            .route("/api/u/{owner}/{vault}/meta", get(api::file_meta))
            .route("/api/u/{owner}/{vault}/chunks/missing", post(api::chunks_missing))
            .route("/api/u/{owner}/{vault}/chunk/{hash}", put(api::put_chunk).get(api::get_chunk))
            .route("/api/u/{owner}/{vault}/commit", post(api::commit))
            .route("/api/u/{owner}/{vault}/status", get(api::status))
            .route("/api/u/{owner}/{vault}/file", axum::routing::delete(api::delete_file))
            .route("/api/u/{owner}/{vault}/keyring", get(api::get_keyring))
            .route("/api/ws", get(ws::ws_handler));
    }
    if include_admin {
        r = r
            .route("/admin", get(admin_ui::page)) // web management UI (wraps /api/admin/*)
            // Management API (authority behind the web admin UI). Account/registration/invite
            // management for the server-admin. (Owner-scoped me/vaults/shares moved to the shared
            // base above so they're reachable on the public port in split mode — R14 sec#4.)
            // D0037: /api/admin/usernames retired with the grantee-username share path (its only consumer).
            .route("/api/admin/reindex", post(admin::reindex))
            .route("/api/admin/vault", axum::routing::delete(admin::vault_delete)) // per-vault delete (RC-4)
            .route("/api/admin/prune-history", post(admin::prune_history)) // deliberate tombstone prune (tombstonePrune/D0019)
            .route("/api/admin/users", get(admin::users_list).post(admin::users_create))
            .route("/api/admin/users/{name}", axum::routing::delete(admin::users_delete))
            .route("/api/admin/users/{name}/admin", post(admin::admin_grant).delete(admin::admin_revoke)) // promote/demote (D0021)
            .route("/api/admin/users/{name}/password", post(admin::user_set_password)) // operator password reset (admin UX)
            .route("/api/admin/users/{name}/vaults", get(admin::owner_vaults))          // any account's vaults + health (folded repair)
            .route("/api/admin/registration", get(admin::registration_get).put(admin::registration_set))
            .route("/api/admin/invites", get(admin::invites_list).post(admin::invite_create))
            .route("/api/admin/invites/{id}", axum::routing::delete(admin::invite_delete));
    }
    // Requests are small: one CDC chunk (~64 KiB) or a JSON metadata body. Cap the buffered body at
    // 16 MiB so a client can't force the server to buffer a huge body in RAM.
    r.with_state(state).layer(DefaultBodyLimit::max(16 * 1024 * 1024))
}
