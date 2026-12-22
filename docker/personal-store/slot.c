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
#include <sys/statvfs.h>
#include "wire.h"
#include "relay.h"
#define OK(expr)                                                                                   \
  do {                                                                                             \
    if (!(expr)) {                                                                                 \
      dprintf(2, "slot check failed line %d errno %d\n", __LINE__, errno);                         \
      _exit(61);                                                                                   \
    }                                                                                              \
  } while (0)
static long now() {
  struct timespec t;
  OK(!clock_gettime(CLOCK_MONOTONIC, &t));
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
    match = equal_field(line, n, expected);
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
static volatile sig_atomic_t stopping;
static void shutdown_slot(int sig) { stopping = sig; }

static void private_path(const char *path, mode_t mode) {
  struct stat st;
  OK(!lstat(path, &st) && st.st_uid == 10001 && st.st_mode == mode);
}
static void readonly_mount(const char *path) {
  struct statvfs fs;
  OK(!statvfs(path, &fs) && (fs.f_flag & ST_RDONLY));
}
static void verify_slot(void) {
  struct rlimit lim;
  OK(getpid() == 1 && getuid() == 10001 && getgid() == 10001);
  OK(prctl(PR_GET_DUMPABLE) == 0);
  OK(prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) == 1 && prctl(PR_GET_SECCOMP) == 2);
  OK(matches("/proc/self/status", "CapEff:\t0000000000000000\n"));
  OK(matches("/sys/fs/cgroup/memory.max", "201326592\n"));
  OK(matches("/sys/fs/cgroup/memory.swap.max", "0\n"));
  OK(matches("/sys/fs/cgroup/cpu.max", "5000 10000\n"));
  OK(matches("/sys/fs/cgroup/pids.max", "32\n"));
  OK(!getrlimit(RLIMIT_NOFILE, &lim) && lim.rlim_cur == 128 && lim.rlim_max == 128);
  OK(!getrlimit(RLIMIT_CORE, &lim) && !lim.rlim_cur && !lim.rlim_max);
  private_path("/ipc", S_IFDIR | 0700);
  readonly_mount("/ipc");
  readonly_mount("/");
  readonly_mount("/app");
  readonly_mount("/app/extension");
}

static void empty(void) {
  DIR *d = opendir("/proc");
  OK(d);
  errno = 0;
  struct dirent *e;
  while ((e = readdir(d)))
    OK(atoi(e->d_name) <= 1);
  OK(!errno && !closedir(d));
  for (int i = 3; i < 128; i++)
    OK(fcntl(i, F_GETFD) < 0 && errno == EBADF);
}

static int dial(void) {
  struct sockaddr_un addr = {.sun_family = AF_UNIX, .sun_path = "/ipc/role"};
  struct stat st;
  if (lstat(addr.sun_path, &st)) {
    OK(errno == ENOENT);
    return -1;
  }
  // The role may still be between bind and chmod. Never connect until both match.
  OK(st.st_uid == 10001 && S_ISSOCK(st.st_mode));
  if (st.st_mode != (S_IFSOCK | 0600))
    return -1;
  int s = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC | SOCK_NONBLOCK, 0);
  OK(s >= 3);
  if (!connect(s, (void *)&addr, sizeof addr))
    return s;
  OK(errno == ECONNREFUSED || errno == ENOENT || errno == EAGAIN);
  OK(!close(s));
  return -1;
}

static void nonce(char token[33]) {
  unsigned char bytes[16];
  OK(getrandom(bytes, sizeof bytes, 0) == sizeof bytes);
  for (int i = 0; i < 16; i++)
    snprintf(token + 2 * i, 3, "%02x", bytes[i]);
}

// Each outbound frame fits a fresh Unix stream's send buffer. Short writes
// fail closed. Even the largest valid HELLO + START + STARTED fits in 1 KiB.
static int send_line(int s, const char *line, long deadline) {
  size_t n = strlen(line);
  return !stopping && now() < deadline && send(s, line, n, MSG_NOSIGNAL) == (ssize_t)n;
}

static int admit(int s, long deadline, char **argv, const char *tree, const char *boot,
                 const char *last, struct admission *a) {
  char conn[33], hello[512], line[256];
  nonce(conn);
  int n = snprintf(hello, sizeof hello, "PS1 HELLO %s %s %s %s %s %s %s\n", argv[1], argv[2],
                   argv[3], tree, boot, conn, last);
  OK(n > 0 && n < (int)sizeof hello);
  if (!send_line(s, hello, deadline))
    return 0;
  size_t used = 0;
  while (!stopping && used < sizeof line - 1) {
    struct pollfd p = {s, POLLIN | POLLRDHUP, 0};
    long remaining = deadline - now();
    if (remaining <= 0 || poll(&p, 1, remaining) != 1 ||
        (p.revents != POLLIN && p.revents != (POLLIN | POLLRDHUP)))
      return 0;
    ssize_t count = read(s, line + used, sizeof line - 1 - used);
    if (count <= 0)
      return 0;
    used += count;
    line[used] = 0;
    if (!memchr(line, '\n', used))
      continue;
    char reply[256];
    if (!parse_ping(line, used, argv[3], boot, conn, reply))
      return p.revents == POLLIN && now() < deadline &&
             parse_start(line, used, boot, conn, last, a);
    // Require the role's write EOF before answering, including for fragmented input.
    // Returning zero closes this stream without executing run() or publishing a receipt.
    remaining = deadline - now();
    char extra;
    if (remaining > 0 && poll(&p, 1, remaining) == 1 &&
        !(p.revents & (POLLERR | POLLHUP | POLLNVAL)) && read(s, &extra, 1) == 0)
      send_line(s, reply, deadline);
    return 0;
  }
  return 0;
}

static void run(int s, long deadline, char *slot, struct admission *a) {
  int pipes[3][2];
  for (int i = 0; i < 3; i++)
    OK(!pipe2(pipes[i], O_CLOEXEC));
  pid_t pid = fork();
  OK(pid >= 0);
  if (!pid) {
    for (int i = 0; i < 3; i++)
      OK(dup2(pipes[i][i != 0], i) == i);
    OK(!syscall(SYS_close_range, 3, ~0U, 0));
    lockfs();
    for (int i = 3; i < 128; i++)
      OK(fcntl(i, F_GETFD) < 0 && errno == EBADF);
    char *args[] = {"node", "--v8-pool-size=1", "/app/worker.mjs", slot, a->lane, NULL};
    execve("/usr/local/bin/node", args, (char *[]){NULL});
    _exit(64);
  }
  int fd[3];
  for (int i = 0; i < 3; i++) {
    OK(!close(pipes[i][i != 0]));
    fd[i] = pipes[i][i == 0];
    OK(!fcntl(fd[i], F_SETFL, O_NONBLOCK));
  }
  struct relay r = {0};
  struct pollfd pending = {s, POLLIN | POLLRDHUP, 0};
  if (!poll(&pending, 1, 0) && send_line(s, a->reply, deadline)) {
    while (!stopping) {
      int timeout = relay_timeout(&r, deadline, now());
      if (!timeout || !transfer(&r, s, fd[0], fd[1], fd[2], timeout))
        break;
    }
  }
  explicit_bzero(&r, sizeof r);
  OK(!close(s));
  for (int i = 0; i < 3; i++)
    OK(!close(fd[i]));
  OK(!kill(pid, SIGKILL) || errno == ESRCH);
  int status;
  pid_t reaped;
  do {
    reaped = waitpid(pid, &status, 0);
  } while (reaped < 0 && errno == EINTR);
  OK(reaped == pid && (WIFEXITED(status) || WIFSIGNALED(status)));
  empty();
}

int main(int argc, char **argv) {
  OK(argc == 4 && strlen(argv[1]) >= 1 && strlen(argv[1]) <= 64 &&
     strspn(argv[1], "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") ==
         strlen(argv[1]));
  OK(!strcmp(argv[2], "api") || !strcmp(argv[2], "worker") || !strcmp(argv[2], "gateway"));
  OK(!strcmp(argv[3], "control") || !strcmp(argv[3], "standard"));
  OK(!prctl(PR_SET_DUMPABLE, 0));
  OK(signal(SIGPIPE, SIG_IGN) != SIG_ERR && signal(SIGTERM, shutdown_slot) != SIG_ERR &&
     signal(SIGINT, shutdown_slot) != SIG_ERR);
  verify_slot();
  char boot[33], tree[65] = {0}, last[168] = "-";
  nonce(boot);
  int f = open("/app/treeDigest", O_RDONLY | O_NOFOLLOW);
  OK(f >= 3 && read(f, tree, sizeof tree) == 64 && lower_hex(tree, 64) && !close(f));
  empty();
  while (!stopping) {
    // The kernel listener exists only during a bounded launch, reconciliation or idle check.
    int s = dial();
    if (s < 0) {
      poll(NULL, 0, 50);
      continue;
    }
    long deadline = now() + 5000;
    struct admission a;
    if (!admit(s, deadline, argv, tree, boot, last, &a)) {
      OK(!close(s));
      poll(NULL, 0, 50);
      continue;
    }
    verify_slot();
    if (stopping || now() >= deadline) {
      OK(!close(s));
      continue;
    }
    run(s, deadline, argv[3], &a);
    // Only run's exact wait and empty check make a receipt publishable.
    strcpy(last, a.debt);
  }
  return 0;
}
