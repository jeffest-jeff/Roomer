# Security Audit: Roomer

| | |
|---|---|
| **Scope** | Roomer v1.4.1, commit `588a092` (local `main` = `origin/main`) |
| **Date** | 2026-11-25 |
| **Method** | Static code review only. Nothing was modified, and nothing was tested against a running instance. |
| **Deployment assumed** | Internet-facing, behind Nginx Proxy Manager (NPM). SAML via OneLogin is the main login. LDAP is enabled for AD sync (and so for LDAP login). Local login is kept for one emergency admin. The login provider selector is hidden and SAML is the default. Access should be limited to one AD group. |

---

## TL;DR

1. **The login-screen URL overrides are not the problem; the API endpoint is.** `?login_provider=local`, `?login_provider=ldap` and `?local=true` only change what the browser shows. Local and LDAP login both go to one backend endpoint, **`POST /api/v1/auth/login`**. It tries the local password first, then falls back to LDAP. Anyone can call it directly. **Restrict that path to admin IPs at NPM.**
2. **The default `docker-compose.yml` publishes Postgres (password `roomer`), Mailpit and the web port on all interfaces.** Docker port publishing bypasses ufw/firewalld. Port `8999` also bypasses NPM entirely, so any NPM IP restriction is useless until that port is closed. **Fix this before anything else.**
3. **Roomer does not enforce AD group membership.** SAML and LDAP logins create accounts automatically. For SAML, the only gate is OneLogin app assignment. For LDAP, the only gate is `searchFilter`, which is separate from the sync filter and by default matches *any* AD user.
4. **Behind NPM, every user looks like the same IP.** The web container doesn't trust NPM's `X-Forwarded-For`, so the whole company shares one rate-limit bucket. About 20 SSO logins per 15 minutes then breaks login for everyone, and an attacker can trigger that on purpose. Set `TRUSTED_PROXY_CIDRS` on the web container to NPM's IP.
5. **LDAP has no StartTLS.** The "Use TLS (ldaps://)" toggle does nothing on an `ldap://` URL. Use `ldaps://` with certificate verification on.
6. **The SAML implementation itself is solid.** Both signatures are required, the certificate is pinned in config, audience is checked, replay is blocked with one-time `InResponseTo`, and the library versions include the signature-wrapping fixes. Gaps:
   - Destination and Recipient are not enforced.
   - The audience defaults to the generic `roomer`; set a unique entity ID.
   - IdP-initiated (tile) logins are rejected by design.
7. **Authorization looks good.** Every API route has an auth guard, admin routes check roles, and resource routes check ownership. No IDOR or unauthenticated sensitive endpoint was found.
8. **The SAML/LDAP customizations you mentioned are not in this checkout.** They must be in database config, in OneLogin, or in a different image. Verify the items in [What could not be verified](#what-could-not-be-verified).

### Do these first

| Priority | Action |
|---|---|
| 1 | Remove the published `postgres` and `mailpit` ports. Bind web to `127.0.0.1:8999:80` or put it on NPM's network only. Set a strong `POSTGRES_PASSWORD`. Use real SMTP. |
| 2 | Restrict `/api/v1/auth/login` and the other paths in [NPM block list](#nginx-proxy-manager-block-list) to admin IPs. |
| 3 | Add the AD group (nested match) to the LDAP **`searchFilter`**. Assign the OneLogin app only via a rule on that AD group. |
| 4 | Set `TRUSTED_PROXY_CIDRS=<NPM IP>` on the web container. |
| 5 | Switch LDAP to `ldaps://` with `tlsRejectUnauthorized: true`. |
| 6 | Confirm `NODE_ENV=production`. Confirm both SAML signing flags are not `false`, and set a unique SAML entity ID (`issuer`). |
| 7 | Run LDAP sync regularly, and know that SAML-created users are never deactivated by it. |

---

## Summary table

"Exploitable" means in the deployment described above.

| # | Finding | Severity | File and line | Exploitable |
|---|---|---|---|---|
| 1 | Compose publishes Postgres (default credentials), Mailpit and the web port on all interfaces; Docker bypasses the host firewall | **Critical** | `docker-compose.yml:9-13, 25-27, 105-106` | Depends (if you used this compose file) |
| 2 | LDAP login is an internet-reachable AD password check with no MFA and can't be turned off | **High** | `apps/api/src/routes/auth.ts:53-54` | Yes |
| 3 | AD group membership not enforced in Roomer; SAML and LDAP auto-create users | **High** | `apps/api/src/routes/auth-enterprise.ts:53-69`, `apps/api/src/routes/auth.ts:84-97`, `apps/api/src/lib/ldap.ts:352` | Yes (LDAP, unless `searchFilter` checks the group); depends (SAML) |
| 4 | All clients collapse to NPM's IP, so one shared rate-limit bucket (login DoS) and useless audit-log IPs | **High** | `apps/web/Dockerfile:69`, `apps/web/nginx.conf:25,45` | Yes |
| 5 | LDAP: no StartTLS; TLS toggle has no effect on `ldap://`; certificate checking can be turned off | **High / Medium** | `apps/api/src/lib/ldap.ts:57-65`, `apps/web/src/components/settings/LdapConfigForm.tsx:252` | Depends (URL scheme) |
| 6 | SAML signing guard and several other protections depend on `NODE_ENV=production` | Medium | `apps/api/src/env.ts:10,64-66,112-119`, `apps/api/src/routes/settings.ts:195-204`, `apps/api/src/app.ts:113,138` | Depends |
| 7 | Per-account throttle lets anyone lock out the emergency admin; LDAP attempts also count toward AD lockout | Medium | `apps/api/src/lib/login-throttle.ts:24-48`, `apps/api/src/routes/auth.ts:39-43` | Yes |
| 8 | Removing access: LDAP sync is manual only; SAML users never deactivated; sync re-activates users an admin blocked | Medium | `apps/api/src/lib/ldap.ts:212-220, 252-257` | Yes |
| 9 | SAML: Destination/Recipient not enforced; audience defaults to `roomer`; IdP issuer not pinned | Low / Medium | `apps/api/src/lib/saml.ts:86-104` | Depends (entity ID) |
| 10 | SAML and LDAP identity linking conflict (`externalId` = NameID vs. AD DN) | Medium (functional; could tempt an unsafe "fix") | `apps/api/src/routes/auth-enterprise.ts:49-51`, `apps/api/src/lib/ldap.ts:209-211`, `apps/api/src/routes/auth.ts:79-83` | Depends |
| 11 | SAML request-ID cache: in memory, not tied to the browser session, non-atomic consume | Low | `apps/api/src/lib/saml.ts:16-53` | Yes (low impact) |
| 12 | Seed script recreates a SUPER_ADMIN on restart if the seeded email no longer exists | Low | `apps/api/Dockerfile:99`, `apps/api/prisma/seed.ts:35-55` | Depends |
| 13 | Web app HTML is served without CSP or HSTS | Low | `apps/web/nginx.conf:8-12` | Yes |
| 14 | Any user can make Roomer email an arbitrary outside address with a guest name they choose | Low | `apps/api/src/routes/bookings.ts:332,448-451` | Yes |
| 15 | LDAP: email falls back to the typed username; sync lowercases emails while SSO doesn't (duplicate accounts) | Low | `apps/api/src/lib/ldap.ts:183,195,379` | Depends |
| 16 | Cross-site login (login CSRF) is possible through form-encoded `/auth/login` and SAML response injection | Low | `apps/api/src/app.ts:148`, `apps/api/src/routes/auth.ts:26` | Yes (low impact) |
| 17 | `apps/api/.env.example` placeholder `SESSION_SECRET` passes validation | Low | `apps/api/.env.example`, `apps/api/src/env.ts:34-36` | No (the root `.env.example` placeholder is rejected) |
| 18 | Images use floating tags; ldapjs is archived; 3 dependency audit hits | Low | `docker-compose.yml:32,97`, `charts/roomer/values.yaml:7,34`, `apps/api/package.json:42` | No (audit hits not reachable at runtime) |

---

## 1. Alternate login paths

### Every endpoint that accepts credentials or authentication tokens

| Method | Path | What it accepts | Needed by SAML users? |
|---|---|---|---|
| POST | `/api/v1/auth/login` | **Local password, then LDAP bind** (one endpoint) | No |
| POST | `/api/v1/auth/refresh` | Existing JWT cookie | **Yes**, keep open |
| POST | `/api/v1/auth/logout` | JWT cookie | **Yes**, keep open |
| GET | `/api/v1/auth/me` | JWT cookie | **Yes**, keep open |
| GET | `/api/v1/auth/providers` | Nothing (public; says which providers are enabled) | **Yes**, keep open |
| GET | `/api/v1/auth/saml/authorize` | Nothing; starts the SAML login | **Yes**, keep open |
| POST | `/api/v1/auth/saml/callback` | SAML response | **Yes**, keep open |
| GET | `/api/v1/auth/oidc/authorize` and `/api/v1/auth/oidc/callback` | OIDC (not configured) | No; block |
| POST | `/api/v1/users/me/password` | Current local password (needs a session) | No |
| POST | `/api/v1/users/:id/password/reset` | Admin sets a password (needs a SUPER_ADMIN session) | No |
| PUT/GET | `/api/v1/settings/auth-config[/:provider]` | LDAP bind credentials, SAML certificate (SUPER_ADMIN) | No |
| POST | `/api/v1/settings/auth-config/ldap/sync`, `/api/v1/settings/auth-config/:provider/test-mapping` | SUPER_ADMIN | No |
| GET/PATCH/POST/DELETE | `/api/v1/settings/scim`, `/api/v1/settings/scim/token` | Generates the SCIM token (SUPER_ADMIN) | No |
| * | `/scim/v2/*` | SCIM bearer token | No; block unless used |
| POST | `/api/v1/queue/claim-by-token` | Emailed claim token (UUIDv4, one use) | **Yes**, keep open (email links) |
| POST | `/api/v1/bookings/guest-check-in-by-token` | Emailed guest token (UUIDv4) | **Yes**, keep open (email links) |

### Login-page URL overrides (browser only)

| URL | Effect |
|---|---|
| `/login?login_provider=local` | Shows the email/password form |
| `/login?login_provider=ldap` | Shows the username/password form |
| `/login?local=true` | Legacy form of `login_provider=local` |
| `/login?login_provider=saml` or `oidc` | Shows that button and skips auto-redirect |
| `/login` with the selector hidden | Always shows a "Sign in with a local account" link (`apps/web/src/pages/LoginPage.tsx:279-284`) |

Both credential forms post to `/api/v1/auth/login`. The backend doesn't know or care which form was used (`apps/web/src/pages/LoginPage.tsx:41-46`, `apps/api/src/routes/auth.ts:53`). Blocking these URLs does nothing, and NPM `location` blocks can't match query strings anyway.

Local login can't be turned off in code: `/auth/providers` hard-codes `local: { enabled: true }` (`apps/api/src/routes/auth-enterprise.ts:136`). Any account with a `passwordHash` can use it.

### Not reachable through NPM

`/health`, `/health/live`, `/health/ready`, `/metrics` (if enabled) and `/docs` (Swagger, if enabled) are served at the API root. The web container's nginx only forwards `/api/` and `/scim/`, so through NPM these paths return the web app's `index.html`. They are reachable if the API port is exposed some other way.

---

## 2. SAML handling

**Library versions** (from `pnpm-lock.yaml`): `@node-saml/node-saml` 5.2.0, `xml-crypto` 6.4.0, `@xmldom/xmldom` 0.9.12 (forced via override). Library behaviour below was checked against the node-saml 5.2.0 published source.

| Check | Status | Detail |
|---|---|---|
| Response signature | ✅ Required by default | `wantAuthnResponseSigned ?? true` (`saml.ts:91`). Can only be turned off when `NODE_ENV` isn't `production` (`settings.ts:195-199`). |
| Assertion signature | ✅ Required by default | `wantAssertionsSigned ?? true` (`saml.ts:92`). Same production-only guard (`settings.ts:200-204`). OneLogin must be set to sign **Both**. |
| Allowed algorithms | ✅ | Config allows only `sha256` or `sha512` (`settings.ts:184`). |
| Certificate pinning | ✅ | `idpCert` comes from the saved config. No metadata is fetched. Only SUPER_ADMIN can change it. |
| IdP issuer check | ⚠️ Not configured | `idpIssuer` isn't set, so the assertion's Issuer isn't checked. The signature check against the pinned cert covers this, unless the cert is shared (see below). |
| Audience | ⚠️ Checked against SP `issuer`, default `'roomer'` | node-saml uses `audience ?? issuer`. A missing `AudienceRestriction` is rejected. **Set a unique entity ID.** OneLogin's default signing certificate is shared across all apps in a tenant, so the audience is what ties an assertion to Roomer. |
| Destination (response) | ❌ Not enforced | node-saml 5.2.0 only logs a debug message (`warnIfDestinationIsNot`). |
| Recipient (SubjectConfirmationData) | ❌ Not enforced | Debug log only (`warnIfNoBearerConfirmationNames`). The audience check plus `InResponseTo` (below) make this hard to exploit in practice. |
| InResponseTo | ✅ `ValidateInResponseTo.always` | Each request ID is used once. Responses with no InResponseTo, or an unsigned one, are rejected. |
| NotBefore / NotOnOrAfter | ✅ | Enforced by the library. Clock skew defaults to 0; config allows up to 300,000 ms (`settings.ts:205`). |
| Replay | ✅ mostly | A captured response can't be reused because its request ID is gone. The cache does a get and then a remove rather than one atomic step, so two simultaneous posts of the same response could both succeed (tiny window). |
| XML signature wrapping | ✅ | node-saml 5.x only processes signed references, and these versions include the 2024–2025 wrapping fixes (e.g. node-saml ≥ 5.1.0, xml-crypto ≥ 6.0.1). `pnpm audit` shows no advisories for them. |
| Open redirect | ✅ | RelayState is ignored; callbacks always redirect to `APP_URL`. |
| IdP-initiated (OneLogin tile) | ⚠️ Rejected by design | `always` rejects responses that don't answer a Roomer request. A tile only works if the OneLogin app is **SP-initiated**, with its login URL set to `https://<host>/api/v1/auth/saml/authorize`. If a tile currently works IdP-initiated, the running code isn't this code. |
| Identity source | ⚠️ | Email comes from the `email` attribute, the `…/claims/emailaddress` attribute, or the NameID if it looks like an email (`saml.ts:126-138`). Accounts are matched by email. Make sure users can't edit these attributes in OneLogin. |
| Admin via group mapping | ⚠️ | A group mapping with `targetGlobalRole: SUPER_ADMIN`, or one pointing at a SUPER_ADMIN group, grants admin on every login (`group-mapping.ts:137-182`). The groups attribute must come from AD, not from a field users can edit. |

### Finding 9: Destination/Recipient not enforced, generic audience (Low / Medium)
- **What's wrong:** Roomer only binds an assertion to itself through the audience, which defaults to `roomer`, plus the one-time request ID.
- **How it could be exploited:** If another app in your OneLogin tenant used the same audience string and the same signing certificate, its assertions would meet Roomer's audience check. The request-ID check still has to pass, which makes this hard but not impossible.
- **Fix:** Set the SAML `issuer` to a unique URL, such as `https://roomer.example.com/saml`, and use the same value as the Audience in OneLogin. Use a per-app signing certificate in OneLogin if available. Upgrade node-saml when the next major version enforces Destination and Recipient.

### Finding 11: SAML request-ID cache (Low)
- **What's wrong:** The cache is a process-local `Map` (`saml.ts:16-53`) that isn't linked to the browser session that started the login.
- **How it could be exploited:**
  - An attacker can start a login for their own account and make the victim's browser post the resulting response. The victim ends up signed in as the attacker (login CSRF).
  - Restarting the container drops logins that are in progress.
  - With more than one API replica, logins fail randomly.
- **Fix:** Run one API replica. Long term, store the request ID in the `@fastify/session` cookie (as the OIDC flow already does) and check it on callback.

---

## 3. User provisioning

| Question | Answer |
|---|---|
| Does a successful SAML login create users? | **Yes.** `findOrCreateSsoUser` creates a `provider: SAML` user for any valid assertion with an email (`auth-enterprise.ts:61-69`). |
| Does a successful LDAP login create users? | **Yes** (`auth.ts:89-97`). |
| Does LDAP sync create users? | Yes, for every entry matching `syncFilter` under `syncBase` (`ldap.ts:221-228`). |
| Is AD group membership enforced in Roomer? | **No.** `applyGroupMappings` only grants roles and group memberships. It never denies a login when no group matches (`group-mapping.ts:110-215`). |
| What actually enforces the group? | **SAML:** only OneLogin app assignment. **LDAP login:** only `searchFilter` (default `(mail={{email}})`, `ldap.ts:352`). **Sync:** only `syncFilter`. **The login filter and the sync filter are separate settings.** |
| Who is deactivated when they leave the group? | Only `provider: LDAP` users, only when `deactivateMissing` is on, and only when someone runs the sync by hand (`ldap.ts:252-257`). Nothing schedules it (`lib/queue.ts:2067-2115`). |

### Finding 3: No group enforcement (High)
- **What's wrong:** See the table above.
- **How it could be exploited:** Any AD user under `searchBase` with a valid password can sign in through `/api/v1/auth/login` from the internet and get an account. With SAML, anyone OneLogin issues an assertion for gets in. An over-broad OneLogin assignment, such as "all users", lets in the whole directory.
- **Fix:**
  1. LDAP `searchFilter` (nested group membership, excluding disabled accounts):
     ```
     (&(objectCategory=person)(objectClass=user)(mail={{email}})(memberOf:1.2.840.113556.1.4.1941:=CN=Roomer Users,OU=Groups,DC=corp,DC=example)(!(userAccountControl:1.2.840.113556.1.4.803:=2)))
     ```
     Use the same group clause in `syncFilter`.
  2. OneLogin: assign the app only via a role or rule tied to that AD group.
  3. Restrict `/api/v1/auth/login` at NPM (removes most of the LDAP exposure).
  4. Code change, if you maintain a fork: add a "required group" setting. Reject the login in `findOrCreateSsoUser` and the LDAP path when none of the user's groups match, *before* creating the user.

### Finding 8: Removing access (Medium)
- **What's wrong:**
  - LDAP sync only runs when an admin clicks it.
  - `deactivateMissing` ignores users whose provider is SAML.
  - The sync update sets `accountStatus: 'ACTIVE'` on every entry it finds (`ldap.ts:216`), which undoes a manual block.
- **How it could be exploited:** A leaver who is still assigned in OneLogin, or whose account was created through SAML, keeps access. A user an admin blocked comes back after the next sync if they still match `syncFilter`.
- **Fix:** Rely on OneLogin unassignment for SAML. Run the sync regularly, by schedule or runbook. Remove blocked users from the AD group rather than only blocking them in Roomer. Existing sessions last up to 8 hours, or 24 hours with refresh, after access is removed upstream. Blocking in Roomer ends a session immediately.

### Finding 10: SAML and LDAP identity linking conflict (Medium)
- **What's wrong:** A SAML login stores the NameID as the user's `externalId` (`auth-enterprise.ts:310`). LDAP sync and LDAP login store the AD DN (`ldap.ts:216`, `auth.ts:87`). Each path refuses to link when `externalId` differs.
- **Effect:**
  - A user synced from LDAP gets `saml_identity_mismatch` at SAML login.
  - A user created through SAML is skipped by sync ("already linked to a different directory identity"), so sync never deactivates them.
- **Why it matters:** If SAML login works for synced users today, either OneLogin sends the AD DN as NameID, or the running code differs from this checkout. Find out which. The tempting "fix", removing the `externalId` check, would reopen account takeover through reused email addresses.
- **Fix:** Send the AD DN as NameID (and keep it out of the email extraction), or pick one source of truth for `externalId`.

---

## 4. LDAP

| Question | Answer |
|---|---|
| LDAPS | ✅ Supported if the URL is `ldaps://`. Certificate checking is on unless `tlsRejectUnauthorized: false`. |
| StartTLS | ❌ **Not supported.** No `starttls()` call exists. |
| Filter injection | ✅ The login filter escapes `\ * ( ) NUL` (plus `[ ] /`, harmlessly) as `\xx` and replaces every `{{email}}` (`ldap.ts:347-352`). This is RFC 4515-compliant. `searchFilter` and `syncFilter` are set by admins only. |
| Bind account rights | **Read-only is enough.** The code only binds and searches (`ldap.ts:165-175, 343-367`). Nothing writes to the directory. It needs read on `mail`, `displayName`, `memberOf`, and the department/manager attributes if used, under `searchBase` and `syncBase`. Use a dedicated account with no other rights, a long password, and "deny interactive logon". |
| Bind password storage | ✅ Encrypted at rest with AES-256-GCM using `ROOMER_ENCRYPTION_KEY` (`encryption.ts`), and redacted in API responses and the audit log. |
| Library | ⚠️ `ldapjs` 3.0.7. The project was archived and isn't maintained. |

### Finding 5: LDAP transport (High if `ldap://`, otherwise Medium)
- **What's wrong:** `createLdapClient` only passes `tlsOptions` (`ldap.ts:57-65`). With an `ldap://` URL, the "Use TLS (ldaps://)" toggle (`LdapConfigForm.tsx:252`) changes nothing and the connection is plaintext.
- **How it could be exploited:** Anyone on the network path between Roomer and the domain controller sees the bind account password and the password of every user who signs in through LDAP.
- **Fix:** URL `ldaps://dc.corp.example:636`, `tlsRejectUnauthorized: true`, and the DC's CA trusted in the container (for example with `NODE_EXTRA_CA_CERTS`).

### Finding 2: LDAP login exposed to the internet (High)
- **What's wrong:** `/api/v1/auth/login` falls back to an LDAP bind for any identifier without a local password (`auth.ts:53-54`). There's no MFA. LDAP login and sync are one module, so LDAP login can't be turned off.
- **How it could be exploited:**
  - **Password spraying:** the per-IP limit is 10 per 15 minutes per route plus 20 per 15 minutes for the auth group, and the per-account limit is 10 per 15 minutes. Trying one password across many accounts from rotating IPs is effectively unlimited.
  - **AD lockout attacks:** every failed bind counts toward the AD account lockout policy.
  - **A confirmed AD credential is useful elsewhere** (VPN, mail).
- **Fix:** Restrict the path at NPM ([below](#nginx-proxy-manager-block-list)), and fix the group filter (finding 3).

### Finding 15: LDAP email handling (Low)
- `userEmail = getAttr(emailAttr)?.values[0] ?? email` (`ldap.ts:379`): if the directory entry has no mail attribute, the text the user typed (for example `jsmith`) becomes the Roomer email.
- Sync lowercases emails and looks them up exactly (`ldap.ts:183,195`). SAML and LDAP login store the IdP's casing. `John@corp.com` from SAML and `john@corp.com` from sync can become two accounts.
- **Fix:** Make sure every user in the AD group has `mail`. Keep `{{email}}` matching on `mail` or `userPrincipalName` only.

---

## 5. Authorization

**Unauthenticated endpoints** (all reviewed; none exposes sensitive data):

| Path | Returns or does |
|---|---|
| `GET /api/v1/auth/providers` | Enabled providers and labels, default provider |
| `GET /api/v1/settings/public` | Date format, booking-window limits |
| `GET /api/v1/settings/branding`, `/branding/logo/image`, `/branding/favicon/image` | Branding |
| `GET /api/v1/push/vapid-public-key` | Public push key |
| `POST /api/v1/queue/claim-by-token`, `POST /api/v1/bookings/guest-check-in-by-token` | UUIDv4 tokens, rate-limited at 10 per minute. Checks blocked status and claim deadline. |
| SAML/OIDC authorize and callback, `/auth/login`, `/auth/refresh` | Login flows |
| `/scim/v2/*` | SCIM token, stored hashed and compared in constant time; returns 401 when SCIM is disabled |

**Role checks:** every route handler was checked.
- All admin configuration (settings, users list/create/import, password reset, groups write, departments, webhooks, audit log, org chart, asset categories, building create/delete) is guarded by `requireGlobalRole(SUPER_ADMIN)`.
- Building/floor-scoped routes (analytics, reports, leases, floors, zones, assets, building/floor managers) check SUPER_ADMIN or `isBuildingManagerForBuilding` / `isFloorManagerForFloor` inside the handler.
- `PATCH /users/:id` lets users edit only themselves, and only admins can change `globalRole` or `accountStatus` (`users.ts:301-323`). The schema doesn't allow changing email.

**IDOR:** ownership checks confirmed on:
- bookings (get, `.ics`, check-in, cancel, approve, reject)
- notifications, floor subscriptions, queue entries, recurring rules
- availability windows, users `/:id`, `/:id/bookings`, `/:id/effective-access`
- transfers and swaps (listed for the current user only)

No IDOR was found. Guards were checked on every route; business logic was read in full only on the higher-risk routes.

**JWT checks:** HS256 with issuer, audience and `jti` checked (`jwt.ts:70-82`). Every request loads the live user record, so role changes and blocks apply immediately (`requireAuth.ts:65-91`).

---

## 6. Sessions and secrets

| Item | Status |
|---|---|
| `access_token` cookie | `HttpOnly`, `SameSite=Strict`, `Path=/`; `Secure` when `COOKIE_SECURE=true` (default true in production) (`jwt.ts:13-18`) |
| OIDC state cookie (`sessionId`) | `HttpOnly`, `SameSite=Lax`, 10 minutes, stored in Postgres. Used only for OIDC state, never for identity (`plugins/auth.ts`). |
| Expiry | 8-hour token. Refresh is allowed up to 24 hours from the original login (`jwt.ts:21-32`, `auth.ts:259-268`). |
| Revocation | `jti` blocklist on logout and refresh. Tokens issued before a password change are rejected. Other instances keep a 30-second "not revoked" cache (`token-blocklist.ts`). |
| CSRF | Effectively prevented: `SameSite=Strict`, CORS limited to one origin with credentials, bearer auth off in production. See finding 16 for login CSRF. |
| Secrets | `SESSION_SECRET` must be ≥ 32 characters and not a single repeated character. `ROOMER_ENCRYPTION_KEY` must be 64 hex characters and not repeated. Compose requires both (`:?`). No hard-coded secrets were found in the code. |
| Sample config | The root `.env.example` placeholders are rejected at startup. `apps/api/.env.example`'s `SESSION_SECRET` placeholder (`replace-me-with-a-random-32-char-string-or-longer`) **passes validation** (finding 17); its encryption-key placeholder fails, so the app won't start from that file unchanged. |
| SCIM token | 32 random bytes, stored hashed. |
| Admin seed | Random password printed once to the logs if `SEED_ADMIN_PASSWORD` isn't set. |

### Finding 6: `NODE_ENV` controls security settings (Medium)
- **What's wrong:** With any value other than `production`:
  - SAML signing checks can be turned off.
  - `COOKIE_SECURE` defaults to false.
  - `TRUST_PROXY` defaults to false.
  - `ALLOW_BEARER_AUTH` and `SWAGGER_ENABLED` default to true.
  - CSP and HSTS are off (`env.ts:10,64-66,97-119`, `app.ts:113,138`).
- **Fix:** Confirm `NODE_ENV=production` in the running container. Check the saved SAML config for `"wantAuthnResponseSigned": false` or `"wantAssertionsSigned": false`. The guard only blocks *new* saves.

### Finding 7: Lockout of the emergency admin (Medium)
- **What's wrong:** 10 failures against an identifier within a rolling 15 minutes throttles it (`login-throttle.ts:24-40`). The throttle runs before any password check, for every identifier.
- **How it could be exploited:** Anyone on the internet who knows the emergency admin's email can keep it locked out by sending one bad attempt about every 90 seconds. LDAP identifiers are affected the same way, on top of AD's own lockout policy.
- **Fix:** Restrict `/api/v1/auth/login` at NPM. Give the emergency admin an email that isn't guessable.

### Finding 12: Seed recreates an admin (Low)
- **What's wrong:** The container runs `seed.js` on every start (`Dockerfile:99`). If no user has exactly `SEED_ADMIN_EMAIL` (default `admin@roomer.local`), it creates a new SUPER_ADMIN (`seed.ts:35-55`).
- **How it could be exploited:** If the emergency admin's email is renamed or the account deleted, the next restart creates a new admin. Its password is the old `ROOMER_SEED_ADMIN_PASSWORD` if that's still in `.env`, or is printed to the logs.
- **Fix:** Keep the seeded account, or set `ROOMER_SEED_ADMIN_EMAIL` to the emergency admin's real email and remove `ROOMER_SEED_ADMIN_PASSWORD` after first start.

### Finding 16: Cross-site login (Low)
- **What's wrong:** `@fastify/formbody` is registered for every route (`app.ts:148`), so `/auth/login` accepts a cross-site HTML form post. Separately, SAML responses aren't linked to the browser session (finding 11).
- **How it could be exploited:** An attacker can sign a victim into the *attacker's* account, depending on how the browser handles cookies set by a cross-site POST. The impact is limited to confusing the victim.
- **Fix:** IP-restricting `/auth/login` removes the form vector. Only accept JSON on `/auth/login` if you maintain a fork.

---

## 7. General

| Area | Status |
|---|---|
| SQL injection | ✅ Prisma only. No `$queryRawUnsafe` / `$executeRawUnsafe`. Raw queries are limited to tagged-template `SELECT 1` and advisory locks. |
| Command and template injection | ✅ No `child_process`, `eval`, `new Function` or `vm`. Email templates use `{{var}}` replacement with HTML escaping; only fixed URL variables are left unescaped (`mailer-template.ts:18-23`). Templates are editable by SUPER_ADMIN only. |
| XSS | ✅ React handles escaping. No `dangerouslySetInnerHTML`. The one `document.write` (QR print sheet) escapes its input (`BulkQrDialog.tsx:14-23`). |
| File uploads | ✅ 20 MB limit, one file per request. MIME type must be on an allow-list **and** pass a magic-byte check that fails closed (`storage.ts:338-362`). Filenames are sanitised with a timestamp and random suffix. SVGs generated from DXF are served with `Content-Security-Policy: default-src 'none'` and `nosniff`. Lease documents are served as `attachment` with `nosniff`. |
| SSRF (webhooks) | ✅ SUPER_ADMIN only. Private and loopback targets are blocked unless `WEBHOOK_ALLOW_PRIVATE` is set (`lib/url-safety.ts`). |
| Rate limiting | ⚠️ 300 per minute globally per IP. Auth routes: 20 per 15 minutes per IP plus per-route limits (login and refresh 10 per 15 minutes). In-memory, per process. Broken behind NPM until finding 4 is fixed. |
| Brute-force protection | ⚠️ bcrypt cost 12 with a dummy hash to equalise timing, the per-account throttle and the per-IP limits. No MFA, no CAPTCHA. See findings 2 and 7. |
| Security headers (API) | ✅ helmet: strict CSP in production, `frame-ancestors 'none'`, referrer policy, HSTS in production. |
| Security headers (web app) | ⚠️ The web container's nginx sends `X-Frame-Options: DENY`, `nosniff`, `Referrer-Policy` and `Permissions-Policy`, but **no CSP and no HSTS** (finding 13). |
| Proxy trust (API) | ✅ `TRUST_PROXY` refuses `true` and hop counts. The production default `loopback,uniquelocal` trusts the web container. |
| Proxy trust (web container nginx) | ⚠️ It overwrites `X-Forwarded-For` with its own `$remote_addr`, which is safe against spoofing. Behind NPM, though, `$remote_addr` is NPM's address unless `TRUSTED_PROXY_CIDRS` is set (finding 4). |

### Finding 4: All clients collapse to NPM's IP (High, availability)
- **What's wrong:** `TRUSTED_PROXY_CIDRS` defaults to empty (`apps/web/Dockerfile:69`), so the web container's nginx ignores NPM's `X-Forwarded-For`. It forwards NPM's IP as the client address (`nginx.conf:45`), and every rate limiter and audit-log entry uses that.
- **How it could be exploited:**
  - Normal use alone hits the auth limit: about 20 `/saml/authorize` calls per 15 minutes for the whole company, and 10 `/auth/refresh` calls.
  - An attacker can send about 20 requests and block everyone's SSO login for 15 minutes.
  - Audit-log IPs are useless for investigations.
- **Fix:** Set `TRUSTED_PROXY_CIDRS=<NPM container IP or Docker subnet>` on the web container. NPM sets `X-Forwarded-For` to the real client. If Cloudflare or another proxy sits in front of NPM, configure `real_ip` in NPM too.

### Finding 13: No CSP or HSTS on the web app (Low)
- **Fix:** Add these in NPM (Advanced tab, server level) or in `apps/web/nginx.conf`:
  ```nginx
  add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
  add_header Content-Security-Policy "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; worker-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'" always;
  ```
  Test the CSP in report-only mode first. The SPA may need adjustments, for example for the PDF.js worker.

### Finding 14: Outbound guest emails (Low)
- **What's wrong:** Any authenticated user can create a booking with any `guestName` and `guestEmail`. Roomer then emails that address a check-in invitation from your mail domain (`bookings.ts:332,448-451`). The name is HTML-escaped but is still text the user chooses.
- **How it could be exploited:** Phishing or spam sent through your company's mail relay, limited only by the booking quota.
- **Fix:** Watch outbound mail volume. In a fork, restrict guest emails to allowed domains or require approval.

---

## 8. Dependencies and images

`pnpm audit --prod` (run 2026-11-25):

| Package | Severity | Advisory | Path | Reachable at runtime? |
|---|---|---|---|---|
| `effect` ≤ 3.22.0 | High | GHSA-7589-6fvf-x4pw (ReDoS) | `prisma > @prisma/config > effect` | No (Prisma CLI config only) |
| `glob` 9.0.0–14.0.1 | Moderate | GHSA-3g3m-2fjr-6pw4 | `@fastify/swagger-ui > @fastify/static > glob` | No (Swagger off in production; no user input to glob) |
| `minimatch` < 11.0.1 | Moderate | GHSA-g3hv-75wg-m249 | same | No |

Security-relevant versions (all current as of the lockfile): fastify 5.12.7, @fastify/helmet 13.2.0, @fastify/rate-limit 11.2.1, @fastify/session 11.1.6, jsonwebtoken 9.0.3, openid-client 6.8.8, @node-saml/node-saml 5.2.0, xml-crypto 6.4.0, @xmldom/xmldom 0.9.12, bcryptjs 3.0.3, sharp 0.35.5, nodemailer 10.2.1.

### Finding 18: Images and maintenance (Low)
- `c0dewhacker/roomer-api:latest` and `roomer-web:latest` (compose and the Helm chart's `tag: "latest"`), and base images `node:26-alpine` and `nginx:1.31-alpine`, use floating tags. Builds aren't reproducible, and a compromised upstream tag would be pulled automatically. **Fix:** pin by digest, or build the images yourself from a reviewed commit.
- `ldapjs` is archived and won't receive fixes. Watch for advisories, or plan a move to a maintained client.
- Good practices already in place: the API runs as non-root user `roomer`, the build is multi-stage, `.dockerignore` excludes `.env`, and installs use `--frozen-lockfile`.
- Not done: image-level CVE scanning. Run `trivy image` on both images.

### Finding 1: Exposed ports in compose (Critical, if used)

| Service | Published | Risk |
|---|---|---|
| postgres | `5435:5432` on all interfaces | Default `roomer`/`roomer` unless `POSTGRES_PASSWORD` is set. Full control of the database: users, roles, saved auth config. The config secrets are encrypted, but anyone with database access can still make themselves SUPER_ADMIN. |
| mailpit | `1025`, `8025` on all interfaces | `:8025` is an **unauthenticated** web inbox showing every email Roomer sends, including queue-claim and guest check-in links that work without login. Emails are captured here and never reach users. |
| web | `${WEB_PORT:-8999}:80` on all interfaces | Bypasses NPM: no TLS, and no NPM IP restrictions. |

Docker writes its own iptables rules, so **ufw/firewalld rules don't protect published ports**.

**Fix:**
```yaml
  postgres:
    # remove `ports:` entirely
    environment:
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:?set a strong password}
  # remove the mailpit service; set ROOMER_SMTP_HOST/PORT/SECURE/USER/PASS to real SMTP
  web:
    ports:
      - "127.0.0.1:8999:80"   # or no ports, and join NPM's docker network
    environment:
      TRUSTED_PROXY_CIDRS: "172.18.0.0/16"   # NPM's address or network
```

---

## Nginx Proxy Manager block list

### Restrict to admin IPs

| Location | Reason |
|---|---|
| `^~ /api/v1/auth/login` | Local + LDAP login (findings 2, 3, 7) |
| `^~ /api/v1/users/me/password` | Local password check |
| `~ ^/api/v1/users/[^/]+/password/reset$` | Admin password reset |
| `^~ /api/v1/settings/auth-config` | SAML/LDAP config, LDAP sync, mapping test |
| `^~ /api/v1/settings/scim` | SCIM token generation |

### Block entirely

| Location | Reason |
|---|---|
| `^~ /api/v1/auth/oidc/` | OIDC not used |
| `^~ /scim/` | SCIM not used (remove this rule if you start using SCIM) |

### Must stay open
- `/api/v1/auth/saml/authorize` and `/api/v1/auth/saml/callback`
- `/api/v1/auth/refresh`, `/api/v1/auth/logout`, `/api/v1/auth/me` and `/api/v1/auth/providers`
- `/api/v1/queue/claim-by-token` and `/api/v1/bookings/guest-check-in-by-token`
- `/api/v1/settings/public` and `/api/v1/settings/branding*`
- everything else under `/api/` and `/`

### Sample config (proxy host, Advanced tab)

```nginx
# ── Local + LDAP login (one endpoint) — admin networks only ───────────────
location ^~ /api/v1/auth/login {
    allow 203.0.113.10;     # admin jump host   (replace)
    allow 10.20.0.0/16;     # corporate LAN     (replace)
    deny  all;
    include conf.d/include/proxy.conf;
}

location ^~ /api/v1/users/me/password {
    allow 203.0.113.10;
    allow 10.20.0.0/16;
    deny  all;
    include conf.d/include/proxy.conf;
}

location ~ ^/api/v1/users/[^/]+/password/reset$ {
    allow 203.0.113.10;
    allow 10.20.0.0/16;
    deny  all;
    include conf.d/include/proxy.conf;
}

location ^~ /api/v1/settings/auth-config {
    allow 203.0.113.10;
    allow 10.20.0.0/16;
    deny  all;
    include conf.d/include/proxy.conf;
}

location ^~ /api/v1/settings/scim {
    allow 203.0.113.10;
    allow 10.20.0.0/16;
    deny  all;
    include conf.d/include/proxy.conf;
}

# ── Unused credential endpoints — hard block ──────────────────────────────
location ^~ /api/v1/auth/oidc/ { return 404; }
location ^~ /scim/             { return 404; }

# ── Headers for the web app (finding 13) ──────────────────────────────────
add_header Strict-Transport-Security "max-age=31536000; includeSubDomains" always;
```

Notes:
- `conf.d/include/proxy.conf` is NPM's standard include. It sets the forwarding headers and `proxy_pass $forward_scheme://$server:$port$request_uri`. If your NPM version doesn't have it, copy the `proxy_set_header` and `proxy_pass` lines from the generated `location /` in `/data/nginx/proxy_host/<id>.conf`.
- `^~` prefix matching also catches trailing-slash and suffix variants. nginx decodes percent-encoding and merges duplicate slashes before matching. Fastify matching is case-sensitive, and `/API/...` misses the web container's `/api/` block and returns `index.html`, so case changes don't get around these rules.
- `allow`/`deny` use NPM's `$remote_addr`. If a CDN or load balancer sits in front of NPM, configure `set_real_ip_from` first.
- **None of this works until port 8999 stops bypassing NPM (finding 1).**
- After applying, test from an IP that isn't allowed: `curl -i -X POST https://<host>/api/v1/auth/login -H 'content-type: application/json' -d '{"email":"x","password":"y"}'` should return `403` from NPM, not `401` from Roomer.

---

## What could not be verified

1. **Deployed code vs. this checkout.** All auth commits in this repo are from the upstream maintainer, and local `main` matches `origin/main`. Compare the running image (`docker inspect` the digest) with commit `588a092`. If the other AI tool's changes were applied to the code, get the diff and review it separately.
2. **Saved `AuthConfig` (database):**
   - SAML: `wantAuthnResponseSigned`, `wantAssertionsSigned`, `issuer`, `cert`, `callbackUrl`, `allowClockSkewMs`, `groupAttribute`, `groupMappings` (especially any SUPER_ADMIN mapping).
   - LDAP: `url` (`ldap://` vs `ldaps://`), `tlsRejectUnauthorized`, `searchFilter`, `syncFilter`, `searchBase`/`syncBase`, `deactivateMissing`, `groupMappings`.
3. **OneLogin configuration:**
   - App assignment rule (tied to the AD group?)
   - SAML signature element set to Both
   - SP- vs IdP-initiated login
   - NameID format and value (email or DN; see finding 10)
   - Audience/entity ID
   - Whether email or groups attributes can be edited by users
   - Per-app vs tenant-wide signing certificate
4. **Runtime environment:** `NODE_ENV`, `COOKIE_SECURE`, `ALLOW_BEARER_AUTH`, `SWAGGER_ENABLED`, `METRICS_ENABLED`/`METRICS_TOKEN`, `TRUST_PROXY`, `TRUSTED_PROXY_CIDRS`, `CORS_ORIGIN`/`APP_URL`, how strong the secrets are, `POSTGRES_PASSWORD`, `ROOMER_SEED_ADMIN_*`, and which SMTP server is used.
5. **Network exposure:** which ports are actually published (`docker ps`, `ss -tlnp`) and reachable from outside, and whether anything sits in front of NPM.
6. **Other local-password accounts besides the emergency admin:**
   ```sql
   SELECT email, "globalRole", "accountStatus" FROM "User" WHERE "passwordHash" IS NOT NULL;
   ```
   Also check for the demo user `user@roomer.local` if `SEED_DEMO_DATA` was ever `true`.
7. **Users with admin rights and where they came from:**
   ```sql
   SELECT email, provider, "globalRoleSource" FROM "User" WHERE "globalRole" = 'SUPER_ADMIN';
   ```
8. **AD side:** lockout policy (threshold and duration), the bind account's actual rights, and whether every member of the group has `mail`.
9. **Image-level CVEs** in `node:26-alpine` and `nginx:1.31-alpine` (no Trivy or Grype scan was run).
10. **Dynamic testing.** This was a static review only. Login flows, rate limits, NPM rules and headers were not tested against a running instance.
