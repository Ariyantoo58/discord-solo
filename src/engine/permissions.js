// NEW: Discord's channel permission algorithm (base = @everyone | member roles, ADMINISTRATOR / owner = all, then the
// channel's @everyone overwrite, the aggregated role overwrites, the member overwrite). Used so the export only reads
// channels the official client would show; unknown inputs answer "unknown" and the channel is tried (403 = skipped).

export const PERMS = Object.freeze({
  ADMINISTRATOR: 1n << 3n,
  VIEW_CHANNEL: 1n << 10n,
  READ_MESSAGE_HISTORY: 1n << 16n,
});

const big = (v) => {
  try {
    return BigInt(v ?? 0);
  } catch {
    return 0n;
  }
};

/**
 * @returns {"yes" | "no" | "unknown"} whether the account can view the channel AND read its history.
 */
export function canReadHistory({ guild, channel, memberRoleIds, userId }) {
  if (!guild || !channel) return "unknown";
  if (guild.owner_id && userId && String(guild.owner_id) === String(userId)) return "yes";
  const roles = Array.isArray(guild.roles) ? guild.roles : null;
  if (!roles || !Array.isArray(memberRoleIds)) return "unknown";
  const byId = new Map(roles.map((r) => [String(r.id), r]));
  const everyone = byId.get(String(guild.id));
  if (!everyone) return "unknown";
  let perms = big(everyone.permissions);
  for (const roleId of memberRoleIds) perms |= big(byId.get(String(roleId))?.permissions);
  if (perms & PERMS.ADMINISTRATOR) return "yes";

  const overwrites = Array.isArray(channel.permission_overwrites) ? channel.permission_overwrites : [];
  const everyoneOw = overwrites.find((o) => String(o.id) === String(guild.id));
  if (everyoneOw) {
    perms &= ~big(everyoneOw.deny);
    perms |= big(everyoneOw.allow);
  }
  let allow = 0n;
  let deny = 0n;
  const memberSet = new Set(memberRoleIds.map(String));
  for (const o of overwrites) {
    if (Number(o.type) === 0 && memberSet.has(String(o.id))) {
      allow |= big(o.allow);
      deny |= big(o.deny);
    }
  }
  perms &= ~deny;
  perms |= allow;
  const memberOw = overwrites.find((o) => Number(o.type) === 1 && String(o.id) === String(userId));
  if (memberOw) {
    perms &= ~big(memberOw.deny);
    perms |= big(memberOw.allow);
  }
  const view = (perms & PERMS.VIEW_CHANNEL) !== 0n;
  const history = (perms & PERMS.READ_MESSAGE_HISTORY) !== 0n;
  return view && history ? "yes" : "no";
}
