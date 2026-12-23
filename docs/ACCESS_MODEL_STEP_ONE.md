# Permissions, custom roles and outlets: step one (additive)

Design note: `AZM-Planning/design-notes/2026-12-13_permissions-and-outlets.md`.
Status: nothing here is enforced by default. The stored
`BusinessEmployee.permissions[]` is still the only thing that decides a request.

## What exists after step one

| Piece | Where | Switched on by |
|---|---|---|
| Tables `BusinessRole`, `EmployeeRoleAssignment`, `BusinessCollaborator`, `AccessChangeLog`; columns `BusinessProfile.accessEpoch`, `BusinessLocation.vertical`, `DevicePairing.locationId`; GPS optional on `BusinessLocation` | `prisma/schema.prisma`, `prisma/migrations/20261213120000_access_model_foundation` | The owner applies the migration by hand (see the pull request). Not part of `npm run release`. |
| Built-in roles, identical keys to today's seeds, plus `DESIGNER` | `config/builtInRoles.js` | Always (read-only data) |
| New keys (`studio.*`, `roles.*`, `access.audit.view`) and the implication map | `config/accessCatalog.js` | Not grantable yet: they are not in `config/permissionTemplates.js` |
| Effective-rights resolver and `GET /api/access/me` | `services/access/effectiveRights.js`, `routes/accessRoutes.js` | Read-only, always available |
| Rights change log writer (same transaction as the change) | `services/access/accessAuditService.js` | Nothing calls it yet; the next steps' write routes will |
| Outlet scope resolver and default-deny | `services/access/outletScope.js`, `middleware/requirePermission.js` | `ACCESS_OUTLET_SCOPING=on` (default off) |
| Business selection (`x-azaman-business`) | `services/businessSelection.js` | Only when a client sends the header |
| Old-versus-new comparison (read-only) | `scripts/access-parity-report.js` | The owner runs it, pointed at a database |

## Designer and approval keys

A Designer's changes must be approved before they reach customers (owner
decision, 13 Dec 2026). Step one only models the keys and the role template.

- `DESIGNER` holds draft keys only: `studio.design.edit`, `studio.design.submit`,
  `studio.theme.preview`, `studio.posts.draft`, `studio.analytics.view` (totals only).
- Approvers hold `studio.design.approve`; publishing holds `studio.design.publish`.
  `storefront.manage` implies every `studio.*` key, so owners and managers (who
  hold `storefront.manage` today) are approvers without any change.
- A Designer has no publish, approve, rollback, apply, send or umbrella key and
  nothing about customers, orders, money, staff or settings (a test checks this).
- The submit / approve flow itself is not built here.

## Outlet scope

`requirePermission(key)` is unchanged. `requirePermission(key, { outlet })` names the
outlet a route acts in (`'param:x'`, `'query:x'`, `'body:x'`, `'optional'`, a
function, or `'business'`). With `ACCESS_OUTLET_SCOPING=on`, a person whose
in-force assignments are all tied to outlets is refused with `OUTLET_FORBIDDEN` on
every route that does not name its outlet. Everyone else (owners, everyone with no
assignments, anyone with a whole-business assignment) is unchanged. `req.access`
carries `can(key, outletId?)`, `outletFilter()` (`null` = all outlets, else
`{ in: [...] }`), `outletId` and `limits` on routes that opt in.

## One person, several businesses

The refusal "User is already employed at another business" is gone. Each employment
is its own `BusinessEmployee` row (own pay, wage advance, PIN, rights); the rule of
one employment per person per business stays. Every place that asked for "the"
employment of a user by user id alone now goes through `services/businessSelection`
(ordered oldest first, then id, and honouring `x-azaman-business`). With no header
nothing changes for a person with one business.

## Optional GPS

`BusinessLocation.latitude` and `longitude` are nullable (both or neither). Nearby
search and presence skip outlets without them; public location reads return `null`.
