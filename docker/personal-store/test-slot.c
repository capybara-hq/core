// Run with the same frames used by the role adapter.
// cc -Wall -Werror test-slot.c -o /tmp/test-slot && node -p
// 'Object.values(require("./frames.json")).join("")' | /tmp/test-slot
#include <assert.h>
#include "wire.h"

int main(void) {
  char hello[512], start[512], started[512], retired[512];
  assert(fgets(hello, sizeof hello, stdin) && fgets(start, sizeof start, stdin) &&
         fgets(started, sizeof started, stdin) && fgets(retired, sizeof retired, stdin));
  char boot[33], conn[33], next[33], digest[65];
  assert(sscanf(hello, "PS1 HELLO trial api control %64s %32s %32s", digest, boot, conn) == 3);
  assert(sscanf(retired, "PS1 HELLO trial api control %*s %*s %32s", next) == 1);
  char ping[256], pong[256], reply[256];
  assert(fgets(ping, sizeof ping, stdin) && fgets(pong, sizeof pong, stdin));
  size_t size = strlen(ping);
  assert(parse_ping(ping, size, "control", boot, next, reply));
  assert(!strcmp(reply, pong));
  assert(!parse_ping(ping, size, "standard", boot, next, reply));
  assert(!parse_ping(ping, size, "control", boot, conn, reply));
  assert(!parse_ping(ping, size, "control", conn, next, reply));
  for (size_t i = 0; i < size; ++i) {
    assert(!parse_ping(ping, i, "control", boot, next, reply));
    char saved = ping[i];
    ping[i] = 0;
    assert(!parse_ping(ping, size, "control", boot, next, reply));
    ping[i] = saved;
  }
  memcpy(ping + size, ping, size);
  assert(!parse_ping(ping, 2 * size, "control", boot, next, reply));
  struct admission a;
  assert(parse_start(start, strlen(start), boot, conn, "-", &a));
  assert(!strcmp(a.reply, started));
  assert(!strcmp(a.lane, "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee"));
  char receipt[512];
  snprintf(receipt, sizeof receipt, "PS1 HELLO trial api control %s %s %s %s\n", digest, boot, next,
           a.debt);
  assert(!strcmp(receipt, retired));
  assert(!parse_start(start, strlen(start), conn, boot, "-", &a));
  assert(!parse_start(start, strlen(start), boot, next, "-", &a));
  struct admission duplicate;
  assert(!parse_start(start, strlen(start), boot, conn, a.debt, &duplicate));
  size_t n = strlen(start);
  for (size_t i = 0; i < n; i++) {
    assert(!parse_start(start, i, boot, conn, "-", &a));
    char saved = start[i];
    start[i] = 0;
    assert(!parse_start(start, n, boot, conn, "-", &a));
    start[i] = saved;
  }
  memcpy(start + n, start, n);
  assert(!parse_start(start, 2 * n, boot, conn, "-", &a));
  assert(!equal_field("10485760\n", 9, "0\n"));
  assert(equal_field("0\n", 2, "0\n"));
  assert(!equal_field("0\n\0", 3, "0\n"));
  assert(!equal_field("50000 10000\n", 12, "5000 10000\n"));
  assert(!equal_field("CapEff:\t1000000000000000\n", 25, "CapEff:\t0000000000000000\n"));
  return 0;
}
