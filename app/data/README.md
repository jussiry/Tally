# IOU Data Model

Runtime user data is persisted in IndexedDB. Seed person fixtures used for tests live under `tests/people/`.

## Conventions
- Amounts are whole numbers of a currency's smallest unit (cents for EUR), with the currency named next to them (`js/money.ts`, TIP-11).
- A friend's tally and records are not stored: they are derived from the ledger (`getFriendBalances` in `js/ledger.ts`), per currency, from the owner's side. Positive means the other person owes the owner.
- `trust_limits` maps a currency to the most the owner lets that person owe them; `pending_trust_limits` holds a limit suggested by either side and not yet agreed.

## Logs
`client/data/logs.json` can store seed log fixtures. Runtime logs are persisted in IndexedDB. Each log entry includes:
- `id`
- `transaction_id`
- `timestamp` (ISO)
- `text` (single-line summary)
- `message` (optional detail)

## Example fields
- `id`: stable identifier for the person. Runtime records use the Nostr `npub` public key as the canonical ID.
- `name`: display name.
- `connections`: array of connected people and the current debt/trust limits between them.
- Only the local user record stores private key material. Contact records keep public identity data only.
