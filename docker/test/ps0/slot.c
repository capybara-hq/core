#define _GNU_SOURCE
#include <linux/landlock.h>
#include <sys/syscall.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <time.h>
#include <sys/random.h>
#include <unistd.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <fcntl.h>
#include <errno.h>
#include <dirent.h>
#include "events.h"
#define OK(expr)                                                                                   \
  do {                                                                                             \
    if (!(expr)) {                                                                                 \
      dprintf(2, "slot check failed line %d errno %d\n", __LINE__, errno);                         \
      _exit(61);                                                                                   \
    }                                                                                              \
  } while (0)
static long mem() {
  long n = 0;
  FILE *f = fopen("/sys/fs/cgroup/memory.current", "r");
  OK(f && fscanf(f, "%ld", &n) == 1);
  fclose(f);
  return n;
}
static long now() {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC, &t);
  return t.tv_sec * 1000 + t.tv_nsec / 1000000;
}
static int matches(const char *file, const char *expected) {
  FILE *f = fopen(file, "r");
  OK(f);
  char *line = NULL;
  size_t cap = 0;
  ssize_t n;
  int seen = 0, match = 0;
  while ((n = getline(&line, &cap, f)) >= 0) {
    if (!strcmp(file, "/proc/self/status") && strncmp(line, "CapEff:", 7))
      continue;
    ++seen;
    dprintf(1, "%s=%s", strrchr(file, '/') + 1, line);
    match = (size_t)n == strlen(expected) && memcmp(line, expected, n) == 0;
  }
  OK(feof(f) && !ferror(f));
  free(line);
  fclose(f);
  return seen == 1 && match;
}
// Restrict the child before exec. guard.node seals syscall access across Node threads before
// import.
static void lockfs() {
  OK(syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION) >= 5);
  struct landlock_ruleset_attr rules = {.handled_access_fs = (1ULL << 16) - 1};
  int fd = syscall(SYS_landlock_create_ruleset, &rules, sizeof(rules), 0);
  OK(fd >= 0);
  char *paths[] = {"/app", "/usr/lib", "/usr/local/bin/node",
#ifdef __aarch64__
                   "/lib/ld-linux-aarch64.so.1",
#else
                   "/lib64/ld-linux-x86-64.so.2",
#endif
                   NULL};
  for (int i = 0; paths[i]; i++) {
    struct landlock_path_beneath_attr path = {
        .allowed_access = LANDLOCK_ACCESS_FS_READ_FILE |
                          (i >= 2 ? LANDLOCK_ACCESS_FS_EXECUTE : LANDLOCK_ACCESS_FS_READ_DIR),
        .parent_fd = open(paths[i], O_PATH | O_CLOEXEC)};
    OK(path.parent_fd >= 0);
    OK(syscall(SYS_landlock_add_rule, fd, LANDLOCK_RULE_PATH_BENEATH, &path, 0) == 0);
    close(path.parent_fd);
  }
  OK(syscall(SYS_landlock_restrict_self, fd, 0) == 0);
  close(fd);
}
static int dial() {
  int s = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  OK(s >= 0);
  struct sockaddr_un a = {.sun_family = AF_UNIX, .sun_path = "/ipc/role"};
  for (int i = 0; i < 500; i++) {
    struct stat st;
    if (!lstat(a.sun_path, &st) && S_ISSOCK(st.st_mode) && st.st_uid == 10001 &&
        (st.st_mode & 0777) == 0600 && !connect(s, (void *)&a, sizeof(a)))
      return s;
    usleep(10000);
  }
  _exit(62);
}
static void empty() {
  DIR *d = opendir("/proc");
  OK(d);
  struct dirent *e;
  while ((e = readdir(d)))
    OK(atoi(e->d_name) <= 1);
  closedir(d);
  for (int i = 3; i < 128; i++)
    OK(fcntl(i, F_GETFD) < 0);
}
int main() {
  struct rlimit lim;
  OK(getpid() == 1 && getuid() == 10001 && getgid() == 10001);
  OK(!prctl(PR_SET_DUMPABLE, 0) && !prctl(PR_GET_DUMPABLE));
  OK(prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) == 1 && prctl(PR_GET_SECCOMP) == 2);
  OK(matches("/proc/self/status", "CapEff:\t0000000000000000\n"));
  OK(matches("/sys/fs/cgroup/memory.max", "201326592\n"));
  OK(matches("/sys/fs/cgroup/memory.swap.max", "0\n"));
  OK(matches("/sys/fs/cgroup/cpu.max", "5000 10000\n"));
  OK(matches("/sys/fs/cgroup/pids.max", "32\n"));
  OK(!getrlimit(RLIMIT_NOFILE, &lim) && lim.rlim_max == 128 && lim.rlim_cur == 128);
  dprintf(1, "nofile=%lu/%lu\n", lim.rlim_cur, lim.rlim_max);
  OK(!getrlimit(RLIMIT_CORE, &lim) && !lim.rlim_max);
  OK(open("/ipc/write", O_RDWR | O_CREAT, 0600) < 0 && errno == EROFS);
  OK(open("/app/write", O_RDWR | O_CREAT, 0600) < 0 && errno == EROFS);
  signal(SIGPIPE, SIG_IGN);
  unsigned last = 0;
  unsigned long boot, session = 0, lane = 0;
  OK(getrandom(&boot, sizeof boot, 0) == sizeof boot);
  for (;;) {
    empty();
    int s = dial();
    dprintf(s, "ready %lx %u %lx %lx %ld\n", boot, last, session, lane, mem());
    char op;
    while (read(s, &op, 1) == 1) {
      if (op == 'q')
        return 0;
      OK(op == 'r' || op == 's' || op == 'd' || op == 'o');
      unsigned long request[2];
      OK(recv(s, request, sizeof request, MSG_WAITALL) == sizeof request);
      session = request[0];
      lane = request[1];
      int p[3][2];
      for (int i = 0; i < 3; i++)
        OK(!pipe2(p[i], O_CLOEXEC));
      long start = now();
      pid_t pid = fork();
      OK(pid >= 0);
      if (!pid) {
        for (int i = 0; i < 3; i++)
          OK(dup2(p[i][i != 0], i) == i);
        OK(!syscall(SYS_close_range, 3, ~0U, 0));
        lockfs();
        for (int i = 3; i < 128; i++)
          OK(fcntl(i, F_GETFD) < 0);
        char *args[] = {"node", "--v8-pool-size=1", "/app/worker.mjs", op == 'o' ? "output" : NULL,
                        NULL};
        execve("/usr/local/bin/node", args, (char *[]){NULL});
        perror("node");
        _exit(64);
      }
      for (int i = 0; i < 3; i++)
        close(p[i][i != 0]);
      struct pollfd watch[] = {{p[1][0], POLLIN, 0}, {s, POLLIN, 0}, {p[2][0], POLLIN, 0}};
      int n = poll(watch, 3, 2000);
      char b[128] = {0};
      int pass = n == 1 && watch[0].revents == POLLIN && read(p[1][0], b, sizeof(b)) == 3 &&
                 !memcmp(b, "OK\n", 3);
      enum event event = INVALID;
      if (pass) {
        dprintf(s, "registered %u %d %ld %ld\n", last + 1, pid, now() - start, mem());
        // Only the output fixture waits on stdin. Release it after registration.
        if (op != 'o' || write(p[0][1], "!", 1) == 1)
          event = wait_event(watch, op == 's' ? 150 : 30000);
      }
      long stop = now();
      OK(!kill(pid, SIGKILL));
      int st;
      OK(waitpid(pid, &st, 0) == pid);
      // After waitpid no writer survives. Forward only numeric guard diagnostics.
      if (!pass) {
        char diagnostic[96] = {0};
        int line, error;
        if (fcntl(p[2][0], F_SETFL, O_NONBLOCK) == 0 &&
            read(p[2][0], diagnostic, sizeof(diagnostic) - 1) > 0 &&
            sscanf(diagnostic, "check failed line %5d errno %4d", &line, &error) == 2)
          dprintf(2, "guard check failed line %d errno %d\n", line, error);
      }
      close(p[0][1]);
      close(p[1][0]);
      close(p[2][0]);
      // A retirement requires the exact wait above and an empty slot below.
      close(s);
      empty();
      OK(pass && event != INVALID);
      OK(WIFSIGNALED(st) && WTERMSIG(st) == SIGKILL);
      last++;
      static const char *reasons[] = {"invalid", "deadline", "pipe", "cancel", "eof"};
      s = dial();
      if (op == 'd' && event == CANCEL) {
        break;
      }
      dprintf(s, "retired %lx %u %lx %lx %d %ld %ld %s\n", boot, last, session, lane, pid,
              now() - stop, now() - start, reasons[event]);
    }
    close(s);
  }
}
