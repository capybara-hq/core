// A silent role must never block retirement after pipe activity.
#include <assert.h>
#include <unistd.h>
#include "events.h"

int main(void) {
  alarm(3);
  int out[2], err[2], role[2];
  assert(!pipe(out) && !pipe(err) && !socketpair(AF_UNIX, SOCK_STREAM, 0, role));
  struct pollfd watch[] = {{out[0], POLLIN, 0}, {role[0], POLLIN, 0}, {err[0], POLLIN, 0}};
  assert(wait_event(watch, 0) == DEADLINE);
  assert(write(err[1], "!", 1) == 1);
  assert(wait_event(watch, 100) == WORKER_IO);
  char byte;
  assert(read(err[0], &byte, 1) == 1);
  assert(write(role[1], "x", 1) == 1);
  assert(write(out[1], "!", 1) == 1);
  assert(wait_event(watch, 100) == WORKER_IO);
  assert(read(out[0], &byte, 1) == 1);
  assert(wait_event(watch, 100) == CANCEL);
  close(role[1]);
  assert(wait_event(watch, 100) == ROLE_EOF);
  close(out[1]);
  assert(wait_event(watch, 100) == WORKER_IO);
}
