/**
 * Share-set policies and what they mean for the user, as data a UI can render.
 * Pure: no I/O, no randomness.
 */
import { AccountsError } from "./errors";
import { MAX_SHARES } from "./shares";

export type HolderKind = "device" | "passkey" | "security-key" | "server" | "paper";

export type Holder = {
  readonly id: string;
  readonly kind: HolderKind;
  readonly label: string;
  /**
   * Holders in one place are lost or stolen together. Defaults to the holder's own id.
   * Give two passkeys from one sync provider the same place, e.g. "icloud-keychain".
   */
  readonly place?: string;
};

export type Policy = { readonly threshold: number; readonly holders: readonly Holder[] };

const placeOf = (holder: Holder) => (holder.kind === "server" ? "server" : holder.place ?? holder.id);

/** Cheapest first: the order `open()` tries holders in, and the order the "what if" lines suggest. */
const EFFORT: ReadonlyMap<HolderKind, number> = new Map([["device", 0], ["passkey", 1], ["server", 2], ["security-key", 3], ["paper", 4]]);
const byEffort = (holders: readonly Holder[]) => [...holders].sort((a, b) => EFFORT.get(a.kind)! - EFFORT.get(b.kind)!);

let counter = 0;
const holder = (kind: HolderKind) => (label: string, options: { id?: string; place?: string } = {}): Holder => ({
  id: options.id ?? `${kind}-${++counter}`,
  kind,
  label,
  ...(options.place === undefined ? {} : { place: options.place }),
});

export const holders = {
  device: holder("device"),
  passkey: holder("passkey"),
  securityKey: holder("security-key"),
  server: holder("server"),
  paper: holder("paper"),
};

export const presets = {
  /** 2 of: this device, the app's server, recovery words. Coffer's model and the default. */
  standard: (appName = "the app"): Policy => ({
    threshold: 2,
    holders: [holders.device("This device", { id: "device" }), holders.server(appName, { id: "server" }), holders.paper("Recovery words", { id: "paper" })],
  }),
  /** 2 of: a synced passkey, the app's server, recovery words. No setup step on a new device. */
  passkey: (appName = "the app", provider = "Passkey"): Policy => ({
    threshold: 2,
    holders: [holders.passkey(provider, { id: "passkey" }), holders.server(appName, { id: "server" }), holders.paper("Recovery words", { id: "paper" })],
  }),
  /** 2 of: this device, a security key, recovery words. The app can't help recover. */
  noServer: (): Policy => ({
    threshold: 2,
    holders: [holders.device("This device", { id: "device" }), holders.securityKey("Security key", { id: "security-key" }), holders.paper("Recovery words", { id: "paper" })],
  }),
};

export type WarningCode =
  | "single-holder-opens"
  | "two-server-shares"
  | "same-place"
  | "no-spare"
  | "server-required"
  | "all-online"
  | "large-threshold";

export type Warning = {
  readonly code: WarningCode;
  readonly level: "error" | "warning";
  readonly message: string;
  readonly holders: readonly string[];
};

export type Loss = {
  /** Holder ids that are gone. */
  readonly lost: readonly string[];
  /** The cheapest holders that still open the wallet, or null if it no longer opens. */
  readonly opensWith: readonly string[] | null;
};

export type Analysis = {
  readonly ok: boolean;
  readonly warnings: readonly Warning[];
  /** Every single loss and every pair of losses. */
  readonly losses: readonly Loss[];
  /** Every smallest set of holders that opens the wallet, cheapest first. */
  readonly openingSets: readonly (readonly string[])[];
};

const subsets = <T>(items: readonly T[], size: number): T[][] =>
  size === 0 ? [[]] : items.flatMap((item, i) => subsets(items.slice(i + 1), size - 1).map((rest) => [item, ...rest]));

export const checkPolicy = (policy: Policy): void => {
  const { threshold, holders: list } = policy;
  const ids = new Set(list.map((h) => h.id));
  if (ids.size !== list.length) throw new AccountsError("invalid-policy", "Two holders share an id.");
  if (!Number.isInteger(threshold) || threshold < 1 || threshold > list.length || list.length > MAX_SHARES) {
    throw new AccountsError("invalid-policy", `Need 1 ≤ threshold ≤ holders ≤ ${MAX_SHARES}.`);
  }
};

/** What a share set means: which losses it survives, and what is wrong with it. */
export const analyze = (policy: Policy): Analysis => {
  checkPolicy(policy);
  const { threshold: k, holders: list } = policy;
  const name = (ids: readonly string[]) => ids.map((id) => list.find((h) => h.id === id)!.label).join(", ");
  const warnings: Warning[] = [];
  const warn = (code: WarningCode, level: Warning["level"], ids: readonly string[], message: string) =>
    warnings.push({ code, level, holders: ids, message });

  if (k < 2) warn("single-holder-opens", "error", list.map((h) => h.id), "Any one holder opens the wallet on its own. Use at least 2.");
  const servers = list.filter((h) => h.kind === "server");
  if (servers.length > 1) warn("two-server-shares", "error", servers.map((h) => h.id), "Only one share may sit with the server.");
  const places = new Map<string, Holder[]>();
  for (const h of list) places.set(placeOf(h), [...(places.get(placeOf(h)) ?? []), h]);
  for (const [place, group] of places) {
    // One device plus the server opening the wallet is the design (Coffer's model). Two holders in one
    // place are not: together, with the server if that place is signed in, they act as one holder.
    const signedIn = group.some((h) => h.kind === "device" || h.kind === "passkey") && servers.length > 0;
    if (place !== "server" && group.length > 1 && group.length + (signedIn ? 1 : 0) >= k) {
      const ids = group.map((h) => h.id);
      warn("same-place", "error", ids, `${name(ids)} live in one place, so losing or leaking that place opens the wallet.`);
    }
  }
  if (list.length === k && k >= 2) warn("no-spare", "warning", list.map((h) => h.id), "Losing any one holder locks you out. Add a spare.");
  if (servers.length === 1 && list.length - 1 < k) {
    warn("server-required", "warning", [servers[0]!.id], `Every way in needs ${servers[0]!.label}. If it goes offline, the wallet can't be opened.`);
  }
  if (!list.some((h) => h.kind === "paper" || h.kind === "security-key")) {
    warn("all-online", "warning", [], "Add recovery words or a security key, so the wallet survives losing your online accounts.");
  }
  if (k > 4) warn("large-threshold", "warning", [], `Every opening needs ${k} holders present.`);

  const cheapest = (available: readonly Holder[]) => (available.length >= k ? byEffort(available).slice(0, k).map((h) => h.id) : null);
  const losses: Loss[] = [1, 2].flatMap((size) =>
    subsets(list, size).map((lost) => ({
      lost: lost.map((h) => h.id),
      opensWith: cheapest(list.filter((h) => !lost.includes(h))),
    })),
  );
  const effort = (set: readonly Holder[]) => set.reduce((sum, h) => sum + EFFORT.get(h.kind)!, 0);
  const openingSets = subsets(list, k)
    .sort((a, b) => effort(a) - effort(b))
    .map((set) => byEffort(set).map((h) => h.id));

  return { ok: !warnings.some((w) => w.level === "error"), warnings, losses, openingSets };
};

/** A spending key (one cosigner of a multisig wallet) and what protects it. */
export type SpendingKey = {
  readonly id: string;
  readonly label: string;
  /** A share set, or the place a hardware signer is kept. */
  readonly protectedBy: Policy | { readonly hardware: string };
};

export type IndependenceError = {
  readonly code: "one-place-can-pay";
  /** The place that can pay alone. */
  readonly place: string;
  /** The keys someone holding that place can open. */
  readonly keys: readonly string[];
  readonly message: string;
};

/**
 * Checks that a k-of-n spending policy really needs k separate places.
 *
 * For each place, it counts the keys someone holding that place could open. A place with a device
 * or passkey is assumed to be signed in, so the server's share counts for it too: a stolen phone
 * usually still has its Google session. If a place opens `threshold` keys, it can pay alone.
 */
export const independence = (policy: { readonly threshold: number; readonly keys: readonly SpendingKey[] }): IndependenceError[] => {
  const all = new Map<string, { label: string; signedIn: boolean }>();
  for (const key of policy.keys) {
    if ("hardware" in key.protectedBy) {
      if (!all.has(key.protectedBy.hardware)) all.set(key.protectedBy.hardware, { label: key.protectedBy.hardware, signedIn: false });
      continue;
    }
    checkPolicy(key.protectedBy);
    for (const h of key.protectedBy.holders) {
      const place = placeOf(h);
      const signedIn = h.kind === "device" || h.kind === "passkey";
      const known = all.get(place);
      all.set(place, { label: known?.label ?? h.label, signedIn: (known?.signedIn ?? false) || signedIn });
    }
  }
  const errors: IndependenceError[] = [];
  for (const [place, { label, signedIn }] of all) {
    const opened = policy.keys.filter((key) => {
      if ("hardware" in key.protectedBy) return key.protectedBy.hardware === place;
      const held = key.protectedBy.holders.filter((h) => placeOf(h) === place || (signedIn && h.kind === "server"));
      return held.length >= key.protectedBy.threshold;
    });
    if (opened.length >= policy.threshold) {
      errors.push({
        code: "one-place-can-pay",
        place,
        keys: opened.map((key) => key.id),
        message: `${label} can open ${opened.map((key) => key.label).join(" and ")}, so it can pay alone.`,
      });
    }
  }
  return errors;
};
