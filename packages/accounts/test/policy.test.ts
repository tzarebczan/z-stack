import assert from "node:assert/strict";
import { test } from "node:test";
import { analyze, holders, independence, presets, type Policy } from "../src/index.ts";

const codes = (policy: Policy) => analyze(policy).warnings.map((w) => w.code).sort();
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;

test("the standard preset survives any single loss and has nothing to warn about", () => {
  const report = analyze(presets.standard("PQ Wallet"));
  assert.equal(report.ok, true);
  assert.deepEqual(report.warnings, []);
  const loss = (...lost: string[]) => report.losses.find((l) => l.lost.join() === lost.join())?.opensWith;
  assert.deepEqual(loss("device"), ["server", "paper"]);
  assert.deepEqual(loss("paper"), ["device", "server"]);
  assert.deepEqual(loss("server"), ["device", "paper"]);
  assert.equal(loss("device", "paper"), null);
  assert.deepEqual(report.openingSets[0], ["device", "server"]);
});

test("the passkey and no-server presets are valid", () => {
  assert.deepEqual(codes(presets.passkey("PQ Wallet", "iCloud Keychain")), []);
  assert.deepEqual(codes(presets.noServer()), []);
});

test("two passkeys from one sync provider count as one place", () => {
  const policy: Policy = {
    threshold: 2,
    holders: [
      holders.passkey("iPhone", { id: "a", place: "icloud" }),
      holders.passkey("MacBook", { id: "b", place: "icloud" }),
      holders.server("PQ Wallet", { id: "s" }),
      holders.paper("Words", { id: "p" }),
    ],
  };
  assert.deepEqual(codes(policy), ["same-place"]);
  assert.equal(analyze(policy).ok, false);
  // With a threshold of 4 the iCloud account (plus the server it is signed in to) still falls one short.
  assert.deepEqual(codes({ ...policy, threshold: 4 }), ["no-spare", "server-required"]);
});

test("a 2-of-2 with the server warns about every way it can lock the user out", () => {
  const policy: Policy = { threshold: 2, holders: [holders.device("Phone", { id: "d" }), holders.server("PQ Wallet", { id: "s" })] };
  assert.deepEqual(codes(policy), ["all-online", "no-spare", "server-required"]);
  assert.equal(analyze(policy).ok, true);
});

test("one holder opening alone, or two server shares, is an error", () => {
  assert.deepEqual(codes({ threshold: 1, holders: presets.standard().holders }), ["single-holder-opens"]);
  const twoServers: Policy = {
    threshold: 2,
    holders: [holders.server("A", { id: "s1" }), holders.server("B", { id: "s2" }), holders.paper("Words", { id: "p" })],
  };
  assert.ok(codes(twoServers).includes("two-server-shares"));
});

test("a large custom set lists every pair it can't survive", () => {
  const policy: Policy = {
    threshold: 3,
    holders: [
      holders.device("Laptop", { id: "laptop" }),
      holders.securityKey("YubiKey", { id: "yubikey" }),
      holders.paper("Home safe", { id: "home" }),
      holders.paper("Parents' house", { id: "parents" }),
    ],
  };
  const report = analyze(policy);
  assert.deepEqual(report.warnings.map((w) => w.code), []);
  assert.ok(report.losses.filter((l) => l.lost.length === 1).every((l) => l.opensWith !== null));
  assert.ok(report.losses.filter((l) => l.lost.length === 2).every((l) => l.opensWith === null));
  assert.equal(report.openingSets.length, 4);
});

test("invalid policies are refused", () => {
  assert.throws(() => analyze({ threshold: 3, holders: presets.standard().holders.slice(0, 2) }), code("invalid-policy"));
  const dup = holders.paper("Words", { id: "p" });
  assert.throws(() => analyze({ threshold: 2, holders: [dup, dup] }), code("invalid-policy"));
});

const onDevice = (place: string): Policy => ({
  threshold: 2,
  holders: [holders.device(place, { id: `${place}-device`, place }), holders.server("PQ Wallet", { id: "server" }), holders.paper(`${place} words`, { id: `${place}-words` })],
});

test("a 2-of-3 whose keys live on a phone, a laptop and a Ledger needs two places to pay", () => {
  const keys = [
    { id: "A", label: "Phone key", protectedBy: onDevice("Phone") },
    { id: "B", label: "Laptop key", protectedBy: onDevice("Laptop") },
    { id: "C", label: "Ledger", protectedBy: { hardware: "Ledger" } },
  ];
  assert.deepEqual(independence({ threshold: 2, keys }), []);
});

test("a 2-of-3 with two keys on one phone is caught: that phone can pay alone", () => {
  const keys = [
    { id: "A", label: "Phone key", protectedBy: onDevice("Phone") },
    { id: "B", label: "Second key", protectedBy: onDevice("Phone") },
    { id: "C", label: "Ledger", protectedBy: { hardware: "Ledger" } },
  ];
  const errors = independence({ threshold: 2, keys });
  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.place, "Phone");
  assert.deepEqual(errors[0]!.keys, ["A", "B"]);
  assert.match(errors[0]!.message, /Phone can open Phone key and Second key, so it can pay alone/);
});

test("recovery words found in a drawer don't count the server's share: no Google session there", () => {
  const sharedWords = (place: string): Policy => ({
    threshold: 2,
    holders: [holders.device(place, { id: `${place}-device`, place }), holders.server("PQ Wallet", { id: "server" }), holders.paper("Drawer", { id: "drawer" })],
  });
  const keys = [
    { id: "A", label: "Phone key", protectedBy: sharedWords("Phone") },
    { id: "B", label: "Laptop key", protectedBy: sharedWords("Laptop") },
    { id: "C", label: "Ledger", protectedBy: { hardware: "Ledger" } },
  ];
  assert.deepEqual(independence({ threshold: 2, keys }), []);
});
