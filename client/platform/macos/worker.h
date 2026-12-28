#include <sys/types.h>

// Each client gets a new process group so the tray can close its entire session.
pid_t ka_launch(const char *binary, int disable_auto);
int ka_poll(pid_t pid);
void ka_stop(pid_t pid);
