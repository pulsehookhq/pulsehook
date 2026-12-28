import { createHash, createHmac, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  hashSha256,
  hashSha256Hex,
  signHmacSha256,
  signHmacSha256Hex,
  verifyHmacSha256,
  verifyHmacSha256Base64,
  verifyHmacSha256Hex,
} from "./index";

/** Runs against the compiled native addon (not a mock), cross-checked with node:crypto. */
const secret = randomBytes(32);
const payload = Buffer.from(JSON.stringify({ id: "evt_1", amount: 42 }));
const reference = createHmac("sha256", secret).update(payload).digest();

describe("verifyHmacSha256", () => {
  it("accepts a valid signature", async () => {
    expect(await verifyHmacSha256(secret, payload, reference)).toBe(true);
  });

  it("rejects a different payload and a different secret", async () => {
    expect(await verifyHmacSha256(secret, Buffer.from("other"), reference)).toBe(false);
    expect(await verifyHmacSha256(randomBytes(32), payload, reference)).toBe(false);
  });

  it("rejects malformed signatures without throwing", async () => {
    for (const bad of [
      Buffer.alloc(0),
      reference.subarray(0, 31),
      Buffer.concat([reference, Buffer.from([0])]),
      Buffer.alloc(32),
    ]) {
      await expect(verifyHmacSha256(secret, payload, bad)).resolves.toBe(false);
    }
  });

  it("does not mutate its inputs (borrowed, not copied)", async () => {
    const before = Buffer.from(payload);

    await verifyHmacSha256(secret, payload, reference);
    expect(payload.equals(before)).toBe(true);
  });
});

describe("hex and base64 wrappers", () => {
  it("verify hex/base64 encodings and reject non-canonical strings", async () => {
    expect(await verifyHmacSha256Hex(secret, payload, reference.toString("hex"))).toBe(true);
    expect(await verifyHmacSha256Hex(secret, payload, reference.toString("hex").toUpperCase())).toBe(true);
    expect(await verifyHmacSha256Base64(secret, payload, reference.toString("base64"))).toBe(true);

    for (const bad of [
      "",
      "zz",
      reference.toString("hex").slice(2),
      `${reference.toString("hex")}00`,
      `sha256=${reference.toString("hex")}`,
    ]) {
      expect(await verifyHmacSha256Hex(secret, payload, bad)).toBe(false);
    }

    for (const bad of ["", "not base64!", reference.toString("base64").slice(1), Buffer.alloc(16).toString("base64")]) {
      expect(await verifyHmacSha256Base64(secret, payload, bad)).toBe(false);
    }
  });
});

describe("sign and hash consistency with node:crypto", () => {
  it("signHmacSha256 matches node:crypto for random inputs", async () => {
    for (let i = 0; i < 50; i++) {
      const k = randomBytes(i);
      const m = randomBytes(i * 37);

      expect((await signHmacSha256(k, m)).equals(createHmac("sha256", k).update(m).digest())).toBe(true);
    }

    expect(await signHmacSha256Hex(secret, payload)).toBe(reference.toString("hex"));
  });

  it("hashSha256 matches node:crypto, including empty and 4 MiB inputs", async () => {
    for (const m of [Buffer.alloc(0), Buffer.from("abc"), randomBytes(4 << 20)]) {
      const expected = createHash("sha256").update(m).digest();

      expect((await hashSha256(m)).equals(expected)).toBe(true);
      expect(await hashSha256Hex(m)).toBe(expected.toString("hex"));
    }
  });

  it("runs off the event loop: timers keep firing during a large hash", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    const big = randomBytes(256 << 20);

    await hashSha256(big);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(0);
  });
});
