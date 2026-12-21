#define _GNU_SOURCE
#include <node_api.h>
#include <stdio.h>
#include <errno.h>
#include <fcntl.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/socket.h>
#include <sys/ptrace.h>
#include <signal.h>
#include <unistd.h>
#include <linux/seccomp.h>
#include <linux/filter.h>
#include <linux/audit.h>
#include <stddef.h>
#define ALLOW(n)                                                                                   \
  BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_##n, 0, 1), BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)
#define DENY BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EPERM)
#define TEST(expr)                                                                                 \
  do {                                                                                             \
    if (!(expr)) {                                                                                 \
      dprintf(2, "check failed line %d errno %d\n", __LINE__, errno);                              \
      _exit(42);                                                                                   \
    }                                                                                              \
  } while (0)
#define BLOCK(expr)                                                                                \
  do {                                                                                             \
    errno = 0;                                                                                     \
    TEST((expr) == -1 && errno == EPERM);                                                          \
  } while (0)
#ifdef __aarch64__
#define ARCH AUDIT_ARCH_AARCH64
#elif defined(__x86_64__)
#define ARCH AUDIT_ARCH_X86_64
#endif
static napi_value init(napi_env env, napi_value exports) {
  TEST(prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) == 1);
  TEST(prctl(PR_GET_SECCOMP) == 2);
  TEST(prctl(PR_SET_DUMPABLE, 0) == 0);
  // Startup threads already exist. Synchronize the allowlist before any package code runs.
  struct sock_filter rules[] = {
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, ARCH, 1, 0),
      DENY,
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
      ALLOW(read),
      ALLOW(write),
      ALLOW(writev),
      ALLOW(readv),
      ALLOW(pread64),
      ALLOW(close),
      ALLOW(fstat),
      ALLOW(newfstatat),
      ALLOW(statx),
      ALLOW(readlinkat),
      ALLOW(lseek),
      ALLOW(getdents64),
      ALLOW(openat),
      ALLOW(fcntl),
      ALLOW(futex),
      ALLOW(clock_gettime),
      ALLOW(clock_nanosleep),
      ALLOW(rt_sigprocmask),
      ALLOW(rt_sigaction),
      ALLOW(rt_sigreturn),
      ALLOW(sigaltstack),
      ALLOW(mmap),
      ALLOW(mprotect),
      ALLOW(munmap),
      ALLOW(madvise),
      ALLOW(mremap),
      ALLOW(brk),
      ALLOW(epoll_pwait),
      ALLOW(epoll_ctl),
      ALLOW(sched_getscheduler),
      ALLOW(sched_getparam),
      ALLOW(sched_yield),
      ALLOW(getpid),
      ALLOW(gettid),
      ALLOW(getrandom),
      ALLOW(getuid),
      ALLOW(getgid),
      ALLOW(geteuid),
      ALLOW(getegid),
      ALLOW(getrusage),
      ALLOW(exit),
      ALLOW(exit_group),
#ifdef __x86_64__
      ALLOW(epoll_wait),
      ALLOW(readlink),
      ALLOW(stat),
      ALLOW(lstat),
#endif
      DENY};
  struct sock_fprog p = {sizeof(rules) / sizeof(*rules), rules};
  TEST(syscall(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_TSYNC, &p) == 0);
  BLOCK(socket(AF_UNIX, SOCK_STREAM, 0));
  BLOCK(socket(AF_INET, SOCK_STREAM, 0));
  BLOCK(kill(1, 0));
  BLOCK(syscall(SYS_tgkill, 1, 1, 0));
  BLOCK(ptrace(PTRACE_PEEKDATA, 1, NULL, NULL));
  BLOCK(syscall(SYS_pidfd_open, 1, 0));
  BLOCK(syscall(SYS_pidfd_getfd, -1, 3, 0));
  BLOCK(syscall(SYS_clone, 0, NULL, NULL, NULL, 0));
  BLOCK(syscall(SYS_clone3, NULL, 0));
  BLOCK(syscall(SYS_execve, "/nonexistent", NULL, NULL));
  BLOCK(syscall(SYS_memfd_create, "probe", 0));
  BLOCK(syscall(SYS_io_uring_setup, 0, NULL));
  TEST(open("/proc/1/fd/3", O_RDONLY) < 0);
  TEST(open("/ipc/role", O_RDONLY) < 0);
  TEST(open("/dev/null", O_WRONLY) < 0);
  TEST(open("/tmp/state", O_CREAT | O_WRONLY, 0600) < 0);
  TEST(open("/dev/shm/state", O_CREAT | O_WRONLY, 0600) < 0);
  TEST(open("/dev/state", O_CREAT | O_WRONLY, 0600) < 0);
  TEST(open("/app/worker.mjs", O_WRONLY) < 0);
  return exports;
}
NAPI_MODULE(guard, init)
