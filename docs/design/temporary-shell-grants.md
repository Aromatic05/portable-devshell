# Temporary Shell Grants (Design RFC)

> Status: **Design only — not implemented.** This document proposes the security contract and implementation plan. It does not enable temporary Shell authorization.

## Problem

OAuth authentication and tool approval are not equivalent to a bounded Shell capability. An OAuth token may remain valid after an approval decision, and the existing Worker `OperationLease` supports renewal. Neither property alone expresses a one-time grant with a fixed, non-extendable lifetime.

The terminal path also needs end-to-end propagation: the current Worker terminal open model has optional `operationLeaseId` and `leaseTtlMs` fields, while the Core terminal open interfaces and route parsing currently omit them. Adding fields only at the Worker boundary would therefore not enforce a grant.

## Security contract

A temporary Shell grant MUST satisfy all of the following:

1. **Single redemption:** a grant can transition from `issued` to `redeemed` at most once. Concurrent redemption attempts must have exactly one winner.
2. **Fixed deadline:** the lifetime starts at the successful redemption transaction. The resulting absolute deadline is immutable; renewal, reconnect, reattach, and worker restart must not extend it.
3. **Server-derived identity:** the subject comes from the authenticated server-side principal, never from a caller-supplied `userId`. The grant is bound to that subject, one Instance, and one Workspace.
4. **Explicit revocation:** an authorized administrator can revoke an issued or redeemed grant. Revocation must take effect at the Worker enforcement boundary.
5. **Worker enforcement:** every terminal open, attach, resume, input, resize, and recovery path must reject a revoked or expired grant. Expiry/revocation must terminate the shell and its entire descendant process tree.
6. **Fail closed:** if the authoritative grant state cannot be checked during redemption or session recovery, no new Shell access is granted. A recovered process must not become usable before its grant is revalidated.

## Proposed lifecycle

```text
administrator issues grant
          |
          v
     ISSUED (one-time token stored hashed)
          |
          | atomic compare-and-set redemption
          v
 REDEEMED (subject + instance + workspace + redeemed_at + expires_at)
          |                         |
          | admin revoke            | fixed deadline reached
          v                         v
       REVOKED                    EXPIRED
          \                         /
           \                       /
            v                     v
          Worker kills process tree
```

The bearer token should be high entropy and stored only as a hash. Redemption must atomically verify the token, state, authenticated subject, Instance, and Workspace, then persist the redemption timestamp and absolute expiry. A transaction/unique constraint or equivalent compare-and-set is required to prevent concurrent double redemption.

## Separation from OperationLease

Do not use a renewable `OperationLease` as the grant's source of truth. A grant may create or constrain a Worker lease, but it must carry an immutable absolute deadline that lease renewal cannot move. Worker-side checks must compare the current time against that deadline independently of OAuth token validity and ordinary lease renewal.

## End-to-end integration points

Implementation must trace and update the complete path rather than only the Worker model:

- Control-side grant issuance, administrator authorization, revocation, and durable grant state.
- Authenticated principal resolution and binding to Instance and Workspace.
- Terminal request parsing in `packages/core/src/terminal/Route.ts`.
- Terminal interfaces and forwarding in `packages/core/src/terminal/Api.ts` and `Backend.ts`.
- Instance runtime terminal construction and session lifecycle.
- Worker terminal open/attach/recovery enforcement and process supervision.
- Persistent terminal recovery and stream reconnection, including Worker restart.

Client-provided identity fields are context selectors at most; they are not proof of identity. The server must derive the principal from its authenticated request context and verify ownership/authorization before forwarding a grant to the Worker.

## Process termination requirements

The Worker must retain an enforceable process-tree handle for each granted Shell. Expiry and revocation must terminate descendants, not merely close the PTY or signal the immediate shell process. The implementation should use platform-appropriate process-group/job-object supervision and verify that descendants cannot outlive the grant. Cleanup must be idempotent and race-safe with normal exit and explicit kill.

## Persistence and recovery

Persist the grant state and absolute deadline in an authoritative store whose durability matches the Control deployment model. Do not reconstruct a fresh TTL from a surviving terminal descriptor. On Worker reconnect/restart, the Control side must revalidate each recovered terminal against the original grant ID and deadline before making it attachable. If the grant is expired, revoked, missing, or cannot be verified, kill the recovered process tree and refuse attachment.

Clock handling must be explicit. The persisted deadline is an absolute timestamp; Worker enforcement should use a monotonic timer derived from the verified remaining duration while also rechecking authoritative state at reconnect/recovery boundaries. Clock rollback must not extend an already established in-process deadline.

## Required tests before enabling the feature

- One successful redemption; replay of the same token is rejected.
- Two concurrent redemptions yield exactly one success.
- Wrong authenticated subject, Instance, or Workspace is rejected.
- Expired and revoked grants reject open, attach, input, resize, and resume.
- Renewal of an ordinary Worker lease does not change the grant deadline.
- Disconnect/reconnect and persistent-session recovery preserve the original deadline.
- Worker restart cannot revive an expired or revoked Shell.
- Expiry/revocation kills a shell with a running descendant; assert no descendant remains.
- Revocation racing with attach/write/renew is fail-closed and leaves no usable process.
- Missing/unavailable grant state during recovery does not restore access.

## Rollout criteria

This feature must remain unavailable by default until the end-to-end enforcement and tests above are implemented. Documentation or API fields alone must not be presented as a security boundary. The implementation PR should include migration/compatibility behavior for existing non-granted terminals and platform-specific process-tree tests.
