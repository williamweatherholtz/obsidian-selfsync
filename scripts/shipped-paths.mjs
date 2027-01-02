// Git pathspecs for what ships in the plugin (built from client/) or the server image. Used by the daily
// release check and the pre-push gate, which must agree. Tests and commit guards live under these trees but are in no artifact.
export const SHIPPED = ["client", "server", "manifest.json", "versions.json",
  ":(exclude)client/test", ":(exclude)client/scripts/check-*", ":(exclude)client/e2e-*", ":(exclude)client/perf",
  ":(exclude)client/vitest*", ":(exclude)client/playwright*", ":(exclude)server/tests"];
