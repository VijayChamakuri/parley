# Recording consent

**This is not legal advice.** Recording and transcription laws differ by country and by US state, and change over time. Each business using Parley should confirm its own obligations with a lawyer.

## What Parley does

- **Before the greeting:** every phone call starts with the tenant's disclosure (`tenants.disclosure_text`, by default "Hi, thanks for calling. This call may be recorded."), then the greeting.
- **Nothing captured early:** caller audio that arrives before the disclosure starts playing is not transcribed and not written to the recording.
- **Proof of disclosure:** `calls.disclosed_at` records when the disclosure finished playing, that is, when the caller had heard it.
- **Disclosure text:** each business can set its own wording. It cannot be empty.
- **Browser demo:** sessions at `/talk` have no disclosure. They are a signed-in user talking to their own agent, and no recording is written.

## Two-party (all-party) consent

Some US states require consent from every party to a call before it is recorded, for example California, Florida, Illinois, Maryland, Massachusetts, Montana, New Hampshire, Pennsylvania and Washington. Others need only one party's consent. Callers may be in a different state from the business.

A disclosure at the start of the call, with the caller continuing the call, is a common way to seek consent. Whether it is enough depends on the jurisdiction and the circumstances. A business that needs explicit consent (for example "press 1 to agree") must not rely on Parley's disclosure alone; Parley does not implement an explicit opt-in or opt-out yet.

## Related

- [ADR 0010](adr/0010-tenancy-and-compliance.md): consent, retention and redaction decisions.
- [docs/retention.md](retention.md): how long recordings and transcripts are kept.
