import {
  type PermissionDecision,
  type PermissionHandler,
  type PermissionRequest,
  TransportError,
} from '@rocky-proxy/core';
import type {
  CommandExecutionApprovalDecision,
  CommandExecutionApprovalParams,
  FileChangeApprovalDecision,
  FileChangeApprovalParams,
  ToolRequestUserInputParams,
} from './protocol.js';
import type {
  GrantedPermissionProfile,
  McpServerElicitationRequestParams,
  McpServerElicitationRequestResponse,
  PermissionsRequestApprovalParams,
  PermissionsRequestApprovalResponse,
  ServerRequest,
} from './protocol/index.js';

/** Map a unified decision onto a Codex command/file approval decision. */
function toApprovalDecision(
  decision: PermissionDecision
): CommandExecutionApprovalDecision & FileChangeApprovalDecision {
  if (decision.behavior === 'deny') return decision.interrupt ? 'cancel' : 'decline';
  return decision.scope === 'always' ? 'acceptForSession' : 'accept';
}

/** Map a unified decision onto a legacy v1 ReviewDecision. */
function toReviewDecision(decision: PermissionDecision): string {
  if (decision.behavior === 'deny') return decision.interrupt ? 'abort' : 'denied';
  return decision.scope === 'always' ? 'approved_for_session' : 'approved';
}

/**
 * Route a Codex server-initiated request to the unified {@link PermissionHandler}
 * and return the JSON-RPC result the app-server expects.
 *
 * The switch is exhaustive over every `ServerRequest['method']` — the
 * `assertNever` default makes a Codex version bump that adds a server-request
 * fail to compile until it is handled here. Every branch returns a correctly
 * shaped reply so an unhandled request can never abort a turn with a `-32601`.
 * The sole exceptions are `attestation/generate` and
 * `account/chatgptAuthTokens/refresh`, which cannot be fulfilled without
 * fabricating tokens — those reply with a clear error (both are unreachable
 * under Rocky's declared capability posture / auth mode).
 */
export async function handleCodexServerRequest(
  method: string,
  params: unknown,
  handler: PermissionHandler
): Promise<unknown> {
  const m: ServerRequest['method'] = method as ServerRequest['method'];
  switch (m) {
    case 'item/commandExecution/requestApproval': {
      const p = params as CommandExecutionApprovalParams;
      const req: PermissionRequest = {
        id: p.itemId,
        kind: 'command',
        toolName: 'shell',
        input: { command: p.command },
        command: p.command ?? undefined,
        title: p.reason ?? undefined,
      };
      return { decision: toApprovalDecision(await handler(req)) };
    }

    case 'item/fileChange/requestApproval': {
      const p = params as FileChangeApprovalParams;
      const req: PermissionRequest = {
        id: p.itemId,
        kind: 'file_change',
        toolName: 'apply_patch',
        input: {},
        title: p.reason ?? undefined,
      };
      return { decision: toApprovalDecision(await handler(req)) };
    }

    // Legacy v1 approval methods, mapped for safety on older flows.
    case 'execCommandApproval':
    case 'applyPatchApproval': {
      const p = params as { command?: string; reason?: string };
      const req: PermissionRequest = {
        id: 'legacy',
        kind: method === 'execCommandApproval' ? 'command' : 'file_change',
        toolName: method === 'execCommandApproval' ? 'shell' : 'apply_patch',
        input: { command: p.command },
        command: p.command,
        title: p.reason,
      };
      return { decision: toReviewDecision(await handler(req)) };
    }

    case 'item/tool/requestUserInput': {
      const p = params as ToolRequestUserInputParams;
      const req: PermissionRequest = {
        id: p.itemId,
        kind: 'user_input',
        toolName: 'ask_user',
        input: { questions: p.questions },
        questions: p.questions,
      };
      const decision = await handler(req);
      const answers =
        decision.behavior === 'allow' && decision.updatedInput?.answers
          ? (decision.updatedInput.answers as Record<string, unknown>)
          : {};
      return { answers };
    }

    case 'item/permissions/requestApproval': {
      // A mid-turn privilege ESCALATION request (additional network/filesystem
      // access). Codex's model is grant-a-subset with denial-by-omission: the
      // reply carries a GrantedPermissionProfile where any omitted permission is
      // treated as DENIED. `escalation: true` forces an explicit user decision —
      // the policy layer never auto-approves it (even under full/auto-approve).
      const p = params as PermissionsRequestApprovalParams;
      const req: PermissionRequest = {
        id: p.itemId,
        kind: 'command',
        toolName: 'permissions',
        escalation: true,
        input: { permissions: p.permissions },
        title: p.reason ?? 'Grant additional network / filesystem access',
      };
      const decision = await handler(req);
      // Deny → grant nothing (empty profile = everything denied by omission),
      // scoped to the turn so nothing persists.
      if (decision.behavior === 'deny') {
        return { permissions: {}, scope: 'turn' } satisfies PermissionsRequestApprovalResponse;
      }
      // Allow → grant the permissions the user approved on the card (the requested
      // profile); omit anything not requested so it stays denied. Persist to the
      // session only when the user explicitly chose "always"; otherwise the grant
      // lasts just this turn.
      const granted: GrantedPermissionProfile = {
        network: p.permissions.network ?? undefined,
        fileSystem: p.permissions.fileSystem ?? undefined,
      };
      return {
        permissions: granted,
        scope: decision.scope === 'always' ? 'session' : 'turn',
      } satisfies PermissionsRequestApprovalResponse;
    }

    case 'mcpServer/elicitation/request': {
      // An MCP server asks the user for structured input. Route the message to
      // the same user-input surface; accept carries the structured content back,
      // decline/cancel carries none. Always a valid reply (never hangs).
      const p = params as McpServerElicitationRequestParams;
      const req: PermissionRequest = {
        id: `${p.serverName}:elicitation`,
        kind: 'user_input',
        toolName: p.serverName,
        input: { message: p.message },
        title: p.message,
        questions: [{ id: 'response', question: p.message, options: [] }],
      };
      const decision = await handler(req);
      if (decision.behavior !== 'allow') {
        return {
          action: 'decline',
          content: null,
          _meta: null,
        } satisfies McpServerElicitationRequestResponse;
      }
      return {
        action: 'accept',
        content: (decision.updatedInput?.content ??
          null) as McpServerElicitationRequestResponse['content'],
        _meta: null,
      } satisfies McpServerElicitationRequestResponse;
    }

    case 'item/tool/call': {
      // A client-side dynamic tool call. Rocky registers no client tools, so
      // reply with a structured failure rather than an error (which would abort
      // the turn). A future client-tool registry would populate contentItems.
      return {
        contentItems: [{ type: 'inputText', text: 'No client-side tool handler is registered.' }],
        success: false,
      };
    }

    case 'attestation/generate':
      // Unreachable: we declare requestAttestation:false at initialize. Defensive
      // branch — we cannot mint an attestation token, so surface a clear error.
      throw new TransportError(
        'Codex requested an attestation token, but rocky-proxy declares requestAttestation:false.'
      );

    case 'account/chatgptAuthTokens/refresh':
      // Only reachable under `chatgptAuthTokens` auth mode, which Rocky does not
      // use. We cannot fabricate tokens, so an error reply is correct here (a
      // bogus token would break auth worse). Out of scope by design.
      throw new TransportError(
        'Codex requested a ChatGPT auth-token refresh, which rocky-proxy cannot service (unsupported auth mode).'
      );

    default: {
      // Compile-time exhaustiveness: a new ServerRequest method makes `m` no
      // longer `never` here, failing the build until it is handled above.
      const _exhaustive: never = m;
      throw new TransportError(`Unhandled Codex server request: ${String(_exhaustive)}`);
    }
  }
}
