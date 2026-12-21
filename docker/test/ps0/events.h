#include <poll.h>
#include <sys/socket.h>

enum event { INVALID, DEADLINE, WORKER_IO, CANCEL, ROLE_EOF };

// After registration neither worker pipe should produce more bytes. Even if the
// role sends a cancellation in the same poll, report the pipe violation first.
static enum event wait_event(struct pollfd watch[3], int timeout) {
  int n = poll(watch, 3, timeout);
  if (n < 0)
    return INVALID;
  if (!n)
    return DEADLINE;
  if (watch[0].revents || watch[2].revents)
    return WORKER_IO;
  short events = watch[1].revents;
  if ((events & (POLLERR | POLLNVAL)) || !(events & (POLLIN | POLLHUP)))
    return INVALID;
  char byte;
  ssize_t count = recv(watch[1].fd, &byte, 1, MSG_DONTWAIT);
  if (count == 0)
    return ROLE_EOF;
  return count == 1 && byte == 'x' ? CANCEL : INVALID;
}
