/*
Unit tests for unwrapping peer envelopes (peer/envelope.js), run against the
built modules in app/dist (the dev server's watcher, or `npm run build`).

The bug this guards: an app from before TIP-11 got a newer app's
`currencies_shared` message, which is sent unsigned. Not knowing the type, the
older app treated it as a signed (durable) message, its authorship check
failed, and the user saw "Couldn't decrypt a message". Now a type the app
doesn't know is refused with its own error code, which the client drops
quietly, while known types keep their rules: unsigned ones pass, signed ones
must verify.

Decryption is stubbed (the key provider hands back the inner message as
plaintext): what is tested is what happens after decryption.

Usage: node tests/peer-envelope/run.mjs   (or: npm run test:peer-envelope)
*/

// The crypto modules reach Web Crypto through `window`.
globalThis.window = globalThis;

const { unwrapPeerEnvelope, UNKNOWN_MESSAGE_TYPE, PEER_ENVELOPE_TYPE } = await import(
  "../../app/dist/js/peer/envelope.js"
);
const { MessageType } = await import("../../app/dist/js/peer/messages.js");
const { signTallyMessage } = await import("../../app/dist/js/peer/authorship.js");
const { createLocalKeyProvider } = await import("../../app/dist/js/crypto/key-provider.js");
const { generatePrivateKeyHex, derivePublicKeyHex } = await import("../../app/dist/js/crypto/secp256k1.js");
const { encodeNpubFromPublicKeyHex } = await import("../../app/dist/js/utils/nostr-keys.js");

let failures = 0;
const check = (label, actual, ...rest) => {
  const expected = rest.length ? rest[0] : true;
  const ok = actual === expected;
  if (!ok) failures += 1;
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok ? "" : ` (got ${actual}, want ${expected})`}`);
};

const person = () => {
  const privateKeyHex = generatePrivateKeyHex();
  return {
    id: encodeNpubFromPublicKeyHex(derivePublicKeyHex(privateKeyHex)),
    keyProvider: createLocalKeyProvider({ privateKeyHex }),
  };
};
const alice = person();
const bob = person();

let counter = 0;
const message = (type, payload = {}) => ({
  id: `peer_test_${(counter += 1)}`,
  type,
  from_user_id: alice.id,
  to_user_id: bob.id,
  created_at: new Date().toISOString(),
  payload,
});

// Bob unwraps an envelope from Alice whose decrypted content is `inner`.
const unwrap = (inner) =>
  unwrapPeerEnvelope(
    {
      type: PEER_ENVELOPE_TYPE,
      id: inner.id,
      from_user_id: inner.from_user_id,
      to_user_id: inner.to_user_id,
      envelope_version: 3,
      ciphertext: "stub",
    },
    {
      keyProvider: { nip44Decrypt: async () => JSON.stringify(inner) },
      expectedRecipientId: bob.id,
    }
  );

const outcome = async (inner) => {
  try {
    return { inner: await unwrap(inner) };
  } catch (error) {
    return { error };
  }
};

// 1. A type from a newer app, unsigned: refused with the unknown-type code.
{
  const { inner, error } = await outcome(message("a_type_from_the_future", { x: 1 }));
  check("unknown type is not returned", inner, undefined);
  check("unknown type has its own error code", error?.code, UNKNOWN_MESSAGE_TYPE);
  check("the error names the type", error?.messageType, "a_type_from_the_future");
}

// 2. currencies_shared, which is sent unsigned: accepted.
{
  const { inner, error } = await outcome(message(MessageType.CURRENCIES_SHARED, { currencies: { EUR: 1 } }));
  check("unsigned currencies_shared is accepted", inner?.type, MessageType.CURRENCIES_SHARED);
  check("no error for currencies_shared", error, undefined);
}

// 3. A durable type without a signature: still rejected, naming the type.
{
  const { inner, error } = await outcome(message(MessageType.TRANSACTION_CREATED, { amount: 5, currency: "EUR", v: 2 }));
  check("unsigned transaction is rejected", inner, undefined);
  check("rejection is not the unknown-type one", error?.code === UNKNOWN_MESSAGE_TYPE, false);
  check("rejection names the type", String(error?.message).includes(MessageType.TRANSACTION_CREATED));
}

// 4. A durable type signed by its author: accepted. Tampered after signing: rejected.
{
  const signed = message(MessageType.TRANSACTION_CREATED, { amount: 5, currency: "EUR", v: 2 });
  signed.authorship = await signTallyMessage(signed, alice.keyProvider);
  const good = await outcome(signed);
  check("signed transaction is accepted", good.inner?.id, signed.id);

  const tampered = { ...signed, payload: { ...signed.payload, amount: 500 } };
  const bad = await outcome(tampered);
  check("tampered transaction is rejected", bad.inner, undefined);
}

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exitCode = failures ? 1 : 0;
