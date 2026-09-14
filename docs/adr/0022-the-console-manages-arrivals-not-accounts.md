# The console manages arrivals, not accounts

The Operators screen lists the `Roster` — the people the company has actually seen — and offers the two things
CompanAI owns about them: deactivating one, and rebinding the sign-in name a record of theirs hangs off. It does not
create a person, it does not set a password, and it does not promote anyone to `Admin`. Creating an account is
editing the proxy's user file on the machine, so the screen renders the block to paste and the command that hashes a
password, generates a throwaway password in the browser to go with them, and says plainly where they go. An Operator
appears in the list the first time they sign in and not before.

This follows from ADR 0017 but is not obvious from it, and the gap is the kind a person walks into: an admin opens
the console looking for user management, finds a roster with no way to add anyone, and concludes the feature is
half-built. It is not — the accounts are somewhere else on purpose. What was actually missing was any acknowledgement
of that in the place people look. A screen that renders the snippet and the command turns an undocumented file edit
on another machine into a two-minute job, without CompanAI gaining write access to the proxy's configuration, which
is the thing we declined in the first place and decline again here.

`Admin` is the sharpest case. The level is re-read from the proxy's group header on every single request, so a button
that promoted someone in CompanAI's own store would be overwritten the next time they clicked anything — a control
that appears to work and silently does not. Authority over the company therefore comes from one place, the same place
the password does, and the console's job is to say which group name to write.

Deactivation exists twice on purpose, and the two are not a duplicate. `Deactivated` is the company's answer — this
Operator's requests are refused, while every decision they made stays attributable, which is why deactivation and not
deletion is the only lifecycle operation (ADR 0018). `Locked out` is the door's answer, set where the accounts are,
and it stops the person reaching the harness at all rather than only the console. An admin who must stop a colleague
acting *now* has the first one, from their own screen, with no shell; an admin ending someone's access altogether
needs the second, and only the machine can give it. They can disagree, and the screen says so rather than pretending
one implies the other. Reading the door's state into the console would need CompanAI to parse the proxy's user file,
which is the coupling this decision exists to avoid.

The cost is that the roster is incomplete by construction and looks broken for exactly one moment: between adding
someone to the user file and their first sign-in, they are nowhere in the console. We take that over the alternative,
which is a second list of people maintained in CompanAI that would immediately disagree with the first.
