# Administration — users and access

Admin only. Reach it from the account menu (top right) → **Users**.

## How sign-in works

Email **or username**, plus a password. No third party is involved — the
platform may run with no outbound internet, so there is no external identity
provider and no self-service password reset.

| | |
|---|---|
| Passwords | bcrypt, 12 rounds, individually salted |
| Session | Random token; only its hash is stored. A stolen database backup yields no usable sessions. |
| Cookie | `httpOnly` — page scripts cannot read it. Expires after 12 hours. |
| Lockout | 8 failed attempts locks that address for 15 minutes |
| Enumeration | Wrong password and unknown account return the **same** error, so the login page cannot be used to discover who has an account |

## First run

On a brand-new site the login page offers **Create the first administrator**
instead of a sign-in form. That path closes permanently once an account
exists; it cannot be used to add a second admin later.

## Adding someone

**Users → Invite user.** Choose a role, send it. The system emails a link if a
mail relay is configured, and **always shows the link once** in the interface
so you can deliver it another way if mail is down.

That link:
- expires (7 days by default)
- works exactly once
- lets the person set their own password, which no administrator ever sees

## Roles

| Role | Grants |
|---|---|
| **Viewer** | Read only |
| **Manager** | Day-to-day operations on permitted properties; test vends, acknowledge alerts |
| **Admin** | Everything, including users, platform settings, certificates and services |

Change a role from the dropdown in the user list; it applies immediately.

### Property scoping

Managers and viewers can be limited to specific properties. **Admins always
see everything** — there is no way to scope an admin, by design.

## Resetting a password

The key icon next to a user. This:
- generates a temporary password, shown **once**
- emails it if mail is configured
- forces a change at next sign-in
- **ends all that user's existing sessions immediately**

That last point matters: a password reset is usually a response to a suspected
compromise, and leaving old sessions alive would defeat it.

## Suspending vs deleting

**Suspend** keeps the account and its history but blocks access immediately,
killing live sessions. Reversible. Use this for someone who has left.

**Delete** removes the account. Audit history is retained — the log records
what they did even after the account is gone.

You cannot suspend or delete your own account, and the system refuses to
remove the **last active administrator**. Promote someone else first.

## Keep two administrators

The production readiness check warns if there is only one. With a single admin
account, losing it means nobody can get in through the interface at all. There
is a command-line recovery path (below), but it requires server access.

## If everyone is locked out

On the server:

```bash
cd backend
npm run user:create -- --id recovery --password '<a long passphrase>' --role admin
```

Add `--update` to reset an existing account instead. This is the only route
back in, which is why server access should be controlled as carefully as the
admin password.

## The audit log

*Platform → Audit log* records every administrative action, and **every failed
sign-in attempt**. A run of failures is what an intrusion looks like; a lone
one is usually someone's caps lock.

It is append-only. Entries cannot be edited or removed from the interface.
