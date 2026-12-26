"""Runs a command on a pseudo-terminal, closes the terminal once a file appears, and prints how
the command ended as JSON: {"exit": code}, {"signal": number}, or {"timeout": true}.

Usage: hangup.py <file-to-wait-for> <seconds> <command> [args...]

Closing the terminal is what a closed terminal window does: the command gets SIGHUP and every
later write to the terminal fails. On a timeout the command is killed by its process id."""
import json
import os
import pty
import sys
import time

wait_for, seconds, command = sys.argv[1], float(sys.argv[2]), sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(command[0], command)

deadline = time.time() + seconds
# Keep reading so the command never blocks on a full terminal.
os.set_blocking(fd, False)
while not (os.path.exists(wait_for) and open(wait_for).read().strip()):
    if time.time() > deadline:
        break
    try:
        os.read(fd, 65536)
    except (BlockingIOError, OSError):
        pass
    time.sleep(0.05)
os.close(fd)

while True:
    done, status = os.waitpid(pid, os.WNOHANG)
    if done:
        if os.WIFEXITED(status):
            print(json.dumps({"exit": os.WEXITSTATUS(status)}))
        else:
            print(json.dumps({"signal": os.WTERMSIG(status)}))
        break
    if time.time() > deadline:
        os.kill(pid, 9)
        os.waitpid(pid, 0)
        print(json.dumps({"timeout": True}))
        break
    time.sleep(0.05)
