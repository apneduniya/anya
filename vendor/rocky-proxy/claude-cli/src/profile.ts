// Profile resolution lives in @rocky-proxy/core so both claude and claude-cli
// providers can use it without a cross-package dependency.
export { resolveClaudeConfigDir, withClaudeProfile } from '@rocky-proxy/core';
