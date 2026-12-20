// What one bulk change in the Agent Bridge matrix does to each selected
// server, worked out before anything is sent and checked again after.
import { ACCESS_COLUMNS, ALL_OFF, accessCaps, effectiveAccess, grantsAny, type AccessColumn } from "./agentAccess";
import type { AccessLevel, BridgeStatus, ConnectionProfile, ProfileAccess } from "./types";

export type BulkAction = { kind: "set"; column: AccessColumn; level: AccessLevel } | { kind: "revoke" };

export interface BulkChange {
  profileId: string;
  name: string;
  from: ProfileAccess;
  to: ProfileAccess;
}
export interface BulkSkip {
  profileId: string;
  name: string;
  /** Finishes "Skipped: …". */
  why: string;
}
export interface BulkPlan {
  changes: BulkChange[];
  skipped: BulkSkip[];
}

type Server = Pick<ConnectionProfile, "id" | "name" | "protocol">;

const same = (a: ProfileAccess, b: ProfileAccess) =>
  a.read === b.read && a.write === b.write && a.exec === b.exec && a.sudo === b.sudo;

export const levelName = (l: AccessLevel) => l[0].toUpperCase() + l.slice(1);

/** "Run commands: Ask", or "Revoke all access". */
export function bulkTitle(action: BulkAction): string {
  if (action.kind === "revoke") return "Revoke all access";
  return `${ACCESS_COLUMNS.find((c) => c.key === action.column)!.label}: ${levelName(action.level)}`;
}

export function planBulk(servers: Server[], status: BridgeStatus, action: BulkAction): BulkPlan {
  const plan: BulkPlan = { changes: [], skipped: [] };
  for (const p of servers) {
    const from = effectiveAccess(status, p.id);
    const skip = (why: string) => plan.skipped.push({ profileId: p.id, name: p.name, why });
    if (action.kind === "revoke") {
      if (grantsAny(from)) plan.changes.push({ profileId: p.id, name: p.name, from, to: ALL_OFF });
      else skip("no access to revoke");
      continue;
    }
    const caps = accessCaps(p.protocol);
    if ((action.column === "exec" && !caps.exec) || (action.column === "sudo" && !caps.sudo)) {
      skip(action.column === "exec" ? "can't run commands" : "has no sudo");
      continue;
    }
    const to = { ...from, [action.column]: action.level };
    if (!caps.exec) to.exec = "off";
    if (!caps.sudo) to.sudo = "off";
    if (action.column === "sudo" && action.level !== "off" && !grantsAny(to)) skip("has no access for sudo to add to");
    else if (same(from, to)) skip(`already ${levelName(action.level)}`);
    // Turning off the last level ends the grant, sudo included.
    else plan.changes.push({ profileId: p.id, name: p.name, from, to: grantsAny(to) ? to : ALL_OFF });
  }
  return plan;
}

export interface BulkOutcome {
  changed: string[];
  failed: { profileId: string; error: string }[];
}

/** Send the changes one by one and count what the bridge says it stored. */
export async function runBulk(
  changes: BulkChange[],
  send: (profileId: string, access: ProfileAccess) => Promise<BridgeStatus>
): Promise<BulkOutcome> {
  const outcome: BulkOutcome = { changed: [], failed: [] };
  for (const c of changes) {
    try {
      const status = await send(c.profileId, c.to);
      if (same(effectiveAccess(status, c.profileId), c.to)) outcome.changed.push(c.profileId);
      else outcome.failed.push({ profileId: c.profileId, error: "the bridge kept the access it had" });
    } catch (e) {
      const message = e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
      outcome.failed.push({ profileId: c.profileId, error: message || "the bridge gave no reason" });
    }
  }
  return outcome;
}

/** "2 changed · 1 skipped · 1 failed", leaving out what didn't happen. */
export function bulkCounts(changed: number, skipped: number, failed: number): string {
  return [`${changed} changed`, skipped && `${skipped} skipped`, failed && `${failed} failed`].filter(Boolean).join(" · ");
}
