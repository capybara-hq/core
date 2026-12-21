#include <assert.h>
#include <sys/socket.h>
#include <string.h>
#include <unistd.h>
#include <errno.h>

// Force partial writes and EAGAIN at exact boundaries, independent of OS pipe sizes.
static int limited_fd = -1;
static size_t allowance;
static ssize_t limited_write(int fd, const void *p, size_t n) {
  if (fd == limited_fd && n > allowance) {
    if (!allowance) {
      errno = EAGAIN;
      return -1;
    }
    n = allowance;
  }
  return write(fd, p, n);
}
#define write limited_write
#include "relay.h"
#undef write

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
  limited_fd = s[1];
  allowance = 7;
  assert(write(out[1], extra, 32) == 32);
  assert(transfer(&r, s[1], in[1], out[0], err[0], 0));
  for (int remaining = 32; remaining > 0; remaining -= 7) {
    assert(!authenticated(&r));
    assert(relay_timeout(&r, 5000, 5001) == 0);
    assert(transfer(&r, s[1], in[1], out[0], err[0], 0));
  }
  assert(authenticated(&r));
  assert(read(s[0], extra, 32) == 32);

  // A response is backpressured after the initial five seconds have elapsed.
  allowance = 0;
  assert(write(out[1], "worker", 6) == 6);
  assert(transfer(&r, s[1], in[1], out[0], err[0], 0));
  assert(relay_timeout(&r, 5000, 5001) == 250);
  assert(write(s[0], "role", 4) == 4);
  assert(transfer(&r, s[1], in[1], out[0], err[0], 0));
  assert(transfer(&r, s[1], in[1], out[0], err[0], 0));
  char data[6];
  assert(read(in[0], data, 4) == 4 && !memcmp(data, "role", 4));
  assert(r.response.pending == 6);
  allowance = 2;
  for (int i = 0; i < 3; i++) {
    assert(transfer(&r, s[1], in[1], out[0], err[0], 0));
    assert(authenticated(&r) && r.sent == 32 && r.echoed == 32);
  }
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
