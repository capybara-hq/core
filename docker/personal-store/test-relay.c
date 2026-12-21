#include <assert.h>
#include <sys/socket.h>
#include <string.h>
#include "relay.h"

int main(void) {
  int s[2], in[2], out[2], err[2];
  assert(!socketpair(AF_UNIX, SOCK_STREAM, 0, s) && !pipe(in) && !pipe(out) && !pipe(err));
  struct relay r = {0};
  // A second START (or any pipelined request) cannot become an RPC credential.
  char extra[33] = {0};
  assert(write(s[0], extra, sizeof extra) == sizeof extra);
  assert(!transfer(&r, s[1], in[1], out[0], err[0], 0));
  memset(&r, 0, sizeof r);
  assert(write(s[0], extra, 32) == 32);
  assert(transfer(&r, s[1], in[1], out[0], err[0], 0));
  assert(transfer(&r, s[1], in[1], out[0], err[0], 0));
  assert(read(in[0], extra, 32) == 32);
  assert(write(out[1], extra, 32) == 32);
  assert(transfer(&r, s[1], in[1], out[0], err[0], 0));
  assert(transfer(&r, s[1], in[1], out[0], err[0], 0));
  assert(read(s[0], extra, 32) == 32);
  assert(write(s[0], "role", 4) == 4 && write(out[1], "worker", 6) == 6);
  assert(transfer(&r, s[1], in[1], out[0], err[0], 0));
  assert(transfer(&r, s[1], in[1], out[0], err[0], 0));
  char data[6];
  assert(read(in[0], data, 4) == 4 && !memcmp(data, "role", 4));
  assert(read(s[0], data, 6) == 6 && !memcmp(data, "worker", 6));
  assert(write(err[1], "x", 1) == 1);
  r.diagnostics = 16384;
  assert(!transfer(&r, s[1], in[1], out[0], err[0], 0));
  r.diagnostics = 0;
  close(out[1]);
  assert(!transfer(&r, s[1], in[1], out[0], err[0], 0));
  close(s[0]);
  assert(!transfer(&r, s[1], in[1], err[0], err[0], 0));
}
