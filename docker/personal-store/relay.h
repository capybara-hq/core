#pragma once
#include <poll.h>
#include <errno.h>
#include <unistd.h>

struct buffer {
  char bytes[16384];
  size_t offset, pending;
};
struct relay {
  struct buffer request, response;
  size_t diagnostics, sent, echoed;
  int established;
};

// The role sends one RPC credential and waits for the echo before initialization.
enum { CREDENTIAL_BYTES = 32 };
static int authenticated(const struct relay *r) {
  return r->established;
}

static int relay_timeout(const struct relay *r, long deadline, long now) {
  if (authenticated(r))
    return 250;
  long remaining = deadline - now;
  return remaining <= 0 ? 0 : remaining > 250 ? 250 : (int)remaining;
}

static int move_bytes(struct buffer *b, struct pollfd source, struct pollfd destination) {
  if (source.revents & POLLIN) {
    ssize_t n = read(source.fd, b->bytes, sizeof b->bytes);
    if (n <= 0)
      return n < 0 && errno == EAGAIN;
    b->offset = 0;
    b->pending = n;
  } else if (destination.revents & POLLOUT) {
    ssize_t n = write(destination.fd, b->bytes + b->offset, b->pending);
    if (n <= 0)
      return n < 0 && errno == EAGAIN;
    b->offset += n;
    b->pending -= n;
  }
  return 1;
}

// Stop reading each direction until its bounded buffer drains. Keep watching
// for disconnects even under backpressure. All four descriptors are nonblocking.
static int transfer(struct relay *r, int s, int in, int out, int err, int timeout) {
  short events = (r->request.pending ? 0 : POLLIN) | (r->response.pending ? POLLOUT : 0);
#ifdef POLLRDHUP
  events |= POLLRDHUP;
#endif
  struct pollfd watch[] = {{s, events, 0},
                           {in, r->request.pending ? POLLOUT : 0, 0},
                           {out, r->response.pending ? 0 : POLLIN, 0},
                           {err, POLLIN, 0}};
  int n = poll(watch, 4, timeout);
  if (n <= 0)
    return n == 0;
  for (int i = 0; i < 4; i++)
    if (watch[i].revents & ~(POLLIN | POLLOUT))
      return 0;
  if (watch[3].revents & POLLIN) {
    char discard[1024];
    ssize_t count = read(err, discard, sizeof discard);
    if (count <= 0 || (r->diagnostics += count) > 16384)
      return 0;
  }
  if (!move_bytes(&r->request, watch[0], watch[1]) ||
      !move_bytes(&r->response, watch[2], watch[0]))
    return 0;
  if (!authenticated(r)) {
    if (watch[0].revents & POLLIN)
      r->sent += r->request.pending;
    if (watch[2].revents & POLLIN)
      r->echoed += r->response.pending;
    if (r->sent > CREDENTIAL_BYTES || r->echoed > CREDENTIAL_BYTES ||
        (r->echoed && r->sent != CREDENTIAL_BYTES))
      return 0;
    // Latch once the final echo byte has left the relay. Ordinary RPC data
    // subsequently reuses both buffers, even after the admission deadline.
    if (r->echoed == CREDENTIAL_BYTES && !r->response.pending)
      r->established = 1;
  }
  return 1;
}
