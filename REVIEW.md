# Review guidance

Worst failures in this repo, in order: a leaked credential, token, access
code, or real device identifier; an unintended unlock; a lock state
reported confirmed without a fresh cloud read; tests or CI contacting the
Schlage cloud; unredacted logs; support claims that overstate what was
tested. Treat any of these as blocking, with file-and-line evidence.

Check that unlock stays refused in all four places (Node controller,
`allowUnlock` on the wire, helper pre-write policy, helper backend) and
that new code paths cannot bypass one. Check redaction on every new log
line and error path. Check that fixtures stay synthetic.

Skip lockfiles, generated output, and anything CI already proves. Cap
nits at five. One review round is usually enough; a fresh reviewer beats
the author re-reading their own diff.
