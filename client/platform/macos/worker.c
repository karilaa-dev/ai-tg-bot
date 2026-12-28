#include "worker.h"
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

pid_t ka_launch(const char *binary, int disable_auto) {
    posix_spawnattr_t attrs;
    posix_spawn_file_actions_t files;
    if (posix_spawnattr_init(&attrs)) return -1;
    if (posix_spawn_file_actions_init(&files)) {
        posix_spawnattr_destroy(&attrs);
        return -1;
    }
    pid_t pid = -1;
    char *args[] = {(char *)binary, "run", disable_auto ? "--disable-auto" : NULL, NULL};
    if (posix_spawnattr_setflags(&attrs, POSIX_SPAWN_SETPGROUP) ||
        posix_spawnattr_setpgroup(&attrs, 0) ||
        posix_spawn_file_actions_addopen(&files, STDIN_FILENO, "/dev/null", O_RDONLY, 0) ||
        posix_spawn_file_actions_addopen(&files, STDOUT_FILENO, "/dev/null", O_WRONLY, 0) ||
        posix_spawn_file_actions_addopen(&files, STDERR_FILENO, "/dev/null", O_WRONLY, 0) ||
        posix_spawn(&pid, binary, &files, &attrs, args, environ)) pid = -1;
    posix_spawn_file_actions_destroy(&files);
    posix_spawnattr_destroy(&attrs);
    return pid;
}

int ka_poll(pid_t pid) {
    if (pid <= 0) return 1;
    int status;
    pid_t result = waitpid(pid, &status, WNOHANG);
    if (result == 0 || (result < 0 && errno == EINTR)) return -1;
    if (result < 0) return 1;
    kill(-pid, SIGKILL);
    return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}

void ka_stop(pid_t pid) {
    if (pid <= 0) return;
    kill(-pid, SIGKILL);
    while (waitpid(pid, NULL, 0) == -1 && errno == EINTR) {}
}
