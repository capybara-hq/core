#pragma once
#include <stdio.h>
#include <string.h>

struct admission {
  char debt[168], lane[37], reply[256];
};

static int equal_field(const char *data, size_t len, const char *expected) {
  return len == strlen(expected) && !memcmp(data, expected, len);
}
static int lower_hex(const char *value, size_t n) {
  return strlen(value) == n && strspn(value, "0123456789abcdef") == n;
}
static int uuid4(const char *lane) {
  if (strlen(lane) != 36 || lane[14] != '4' || !strchr("89ab", lane[19]))
    return 0;
  for (int i = 0; i < 36; i++) {
    if (i == 8 || i == 13 || i == 18 || i == 23) {
      if (lane[i] != '-')
        return 0;
    } else if (!strchr("0123456789abcdef", lane[i]))
      return 0;
  }
  return 1;
}

// Decode bounded tokens and compare every byte with the canonical form, including
// separators and the two supervisor-generated nonces. The input has a trailing NUL.
static int parse_start(const char *input, size_t len, const char *boot, const char *connection,
                       const char *last, struct admission *a) {
  char challenge[33], session[33], generation[65];
  const size_t lane_offset = 2 * (32 + 1);
  if (sscanf(input, "PS1 START %*32s %*32s %32s %32s %36s %64s", challenge, session, a->lane,
             generation) != 4 ||
      !lower_hex(challenge, 32) || !lower_hex(session, 32) || !uuid4(a->lane) ||
      !lower_hex(generation, 64) || !strncmp(last, challenge, 32) ||
      (strlen(last) > lane_offset && !strncmp(last + lane_offset, a->lane, 36)))
    return 0;
  snprintf(a->debt, sizeof a->debt, "%s %s %s %s", challenge, session, a->lane, generation);
  char canonical[256];
  snprintf(canonical, sizeof canonical, "PS1 START %s %s %s\n", boot, connection, a->debt);
  if (!equal_field(input, len, canonical))
    return 0;
  snprintf(a->reply, sizeof a->reply, "PS1 STARTED %s %s %s\n", boot, connection, a->debt);
  return 1;
}

// A terminal liveness exchange cannot construct an admission or touch its debt.
static int parse_ping(const char *input, size_t len, const char *slot, const char *boot,
                      const char *connection, char reply[256]) {
  char challenge[33], canonical[256];
  if (strcmp(slot, "control") ||
      sscanf(input, "PS1 PING %*32s %*32s %32s", challenge) != 1 || !lower_hex(challenge, 32))
    return 0;
  snprintf(canonical, sizeof canonical, "PS1 PING %s %s %s\n", boot, connection, challenge);
  if (!equal_field(input, len, canonical))
    return 0;
  snprintf(reply, 256, "PS1 PONG %s %s %s\n", boot, connection, challenge);
  return 1;
}
