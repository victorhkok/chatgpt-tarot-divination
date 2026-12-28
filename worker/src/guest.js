// Guest free mode limits: no invite code and no BYOK key.
// Per-IP daily cap plus a site-wide daily cap, both reset at midnight
// Asia/Shanghai (the date string is supplied by the caller).
export const GUEST_DAILY_LIMIT = 3; // per IP per day
export const GUEST_GLOBAL_LIMIT = 300; // whole site per day

export const GUEST_LIMIT_MESSAGE =
  '今日免费次数已用完，可在设置页填内测邀请码或自己的 API Key 继续';

// Counter keys: the IP only ever appears as its SHA-256 digest.
export function guestCounterKeys(ipHash, date) {
  return {
    ipKey: `guest/ip/${ipHash}/${date}`,
    globalKey: `guest/global/${date}`,
  };
}

// Pure decision so the boundary can be unit-tested without touching the
// live counters: allowed only while both counts are below their caps.
export function guestAllowed(ipCount, globalCount) {
  return ipCount < GUEST_DAILY_LIMIT && globalCount < GUEST_GLOBAL_LIMIT;
}
