"use strict";

/**
 * Runs against the *built* native binary (binding.js / binding.node), not
 * against TS source — this is a real end-to-end check that the compiled
 * addon loads and behaves correctly from Node, independent of `cargo test`
 * (which only exercises the Rust code directly, never through N-API).
 */
const assert = require("node:assert/strict");
const path = require("node:path");

async function main() {
  const native = require(path.join(__dirname, "..", "binding.js"));

  const key = Buffer.from("0b".repeat(20), "hex");
  const message = Buffer.from("Hi There", "utf8");
  const expectedHex = "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7";

  const signature = await native.signHmacSha256(key, message);

  assert.equal(signature.toString("hex"), expectedHex, "HMAC-SHA256 sign mismatch vs RFC4231 vector");

  const validSignature = Buffer.from(expectedHex, "hex");

  assert.equal(
    await native.verifyHmacSha256(key, message, validSignature),
    true,
    "verify should accept correct signature",
  );

  const tamperedMessage = Buffer.from("Hi There!", "utf8");

  assert.equal(
    await native.verifyHmacSha256(key, tamperedMessage, validSignature),
    false,
    "verify should reject tampered message",
  );

  const tamperedSignature = Buffer.from(validSignature);

  tamperedSignature[0] ^= 0xff;
  assert.equal(
    await native.verifyHmacSha256(key, message, tamperedSignature),
    false,
    "verify should reject tampered signature",
  );

  const hash = await native.hashSha256(Buffer.from("abc", "utf8"));

  assert.equal(
    hash.toString("hex"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    "SHA-256 hash mismatch vs known vector for 'abc'",
  );

  console.log("crypto-rust smoke test: all assertions passed");
}

main().catch((err) => {
  console.error("crypto-rust smoke test FAILED:", err);
  process.exit(1);
});
