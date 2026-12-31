/**
 * Puts a frame the holder popped but could not send back at the head of the list, keeping the
 * list's TTL at least `ARGV[2]` ms (the list never exists without one).
 */
export const PUT_BACK = `
redis.call('LPUSH', KEYS[1], ARGV[1])
if redis.call('PTTL', KEYS[1]) < tonumber(ARGV[2]) then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 1
`;

/**
 * Pops the next frame of the request list (`KEYS[1]`) and, when it is a `req`, marks it taken in
 * the same step: `<ARGV[1]><id>` → the device id `ARGV[2]`, for the reconnect grace
 * `ARGV[3]` ms plus the request's deadline plus the margin `ARGV[4]` ms (ruling R20). Returns the
 * frame, or false when the list is empty. A frame that is not JSON is returned as is (the caller
 * drops it). The taken key cannot be declared in KEYS (its id is known only after the pop): like
 * the rest of the kernel, this assumes a single-node Valkey / Redis, not a cluster.
 */
export const TAKE = `
local raw = redis.call('LPOP', KEYS[1])
if not raw then return false end
local ok, f = pcall(cjson.decode, raw)
if ok and type(f) == 'table' and f.type == 'req' and type(f.id) == 'string'
  and type(f.deadlineMs) == 'number' and f.deadlineMs > 0 then
  local ttl = tonumber(ARGV[3]) + math.ceil(f.deadlineMs) + tonumber(ARGV[4])
  redis.call('SET', ARGV[1] .. f.id, ARGV[2], 'PX', ttl)
end
return raw
`;

/**
 * Accepts a result (ruling R20): only when its request is marked taken (`KEYS[1]`) for the
 * device `ARGV[1]`. Stores the frame `ARGV[2]` under `KEYS[2]` for what is left of the taken
 * mark's TTL (the caller's whole window, also after a reconnect) and clears the mark. Returns 1
 * when stored, 0 otherwise.
 */
export const ACCEPT = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
local ttl = redis.call('PTTL', KEYS[1])
if ttl <= 0 then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ttl)
redis.call('DEL', KEYS[1])
return 1
`;

/**
 * Writes the holder record `ARGV[2]` (`{ token, address }`) under `KEYS[2]` for `ARGV[3]` ms, only
 * while the lease `KEYS[1]` is held by the token `ARGV[1]` (a connection that lost its lease never
 * overwrites its successor's address). Returns 1 when written.
 */
export const WRITE_ADDR = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PX', ARGV[3])
return 1
`;

/**
 * Reads the lease `KEYS[1]` and the holder record `KEYS[2]` in one step: the record's address
 * only when its token is the current lease's (an expired lease or a takeover whose holder has not
 * written its address yet answers nothing, never a gone or replaced replica's address).
 */
const CHECK_HOLDER = `
local holder = redis.call('GET', KEYS[1])
if not holder then return false end
local raw = redis.call('GET', KEYS[2])
if not raw then return false end
local ok, rec = pcall(cjson.decode, raw)
if not ok or type(rec) ~= 'table' or rec.token ~= holder or type(rec.address) ~= 'string' then
  return false
end
`;
export const READ_ADDR = `${CHECK_HOLDER}return rec.address`;
export const READ_HOLDER = `${CHECK_HOLDER}return {rec.address, holder}`;

/**
 * Deletes the holder's address `KEYS[2]` once the lease `KEYS[1]` is free or still the token
 * `ARGV[1]`'s: a successor that already claimed the lease keeps the address it writes.
 */
export const DELETE_ADDR = `
local holder = redis.call('GET', KEYS[1])
if holder and holder ~= ARGV[1] then return 0 end
return redis.call('DEL', KEYS[2])
`;
