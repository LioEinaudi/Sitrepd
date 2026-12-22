"""Real POSIX terminal regression tests. The parent keeps the slave for tcgetattr."""
import fcntl
import os
import pty
import select
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import termios
import time

ENTER, LEAVE = b"\x1b[?1049h", b"\x1b[?1049l"
HIDE, SHOW = b"\x1b[?25l", b"\x1b[?25h"
PASTE, UNPASTE = b"\x1b[?2004h", b"\x1b[?2004l"


def run(args, *, redirect=None, key=None, panic=False, refuse=False):
    with tempfile.TemporaryDirectory(prefix="sitrepd-pty-") as tmp:
        cwd = os.path.realpath(tmp)
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = str(probe.getsockname()[1])
            assert port != "4317"
        env = dict(HOME=cwd, TMPDIR=cwd, PATH=os.environ["PATH"], TERM="xterm-256color",
                   SITREPD_PORT=port, SITREPD_DATA_DIR=os.path.join(cwd, "data"))
        if panic:
            env["SITREPD_TEST_PTY_PANIC"] = "1"
        master, slave = pty.openpty()
        try:
            fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 80, 0, 0))
            cooked = termios.tcgetattr(slave)
            assert cooked[3] & termios.ICANON
            command = [sys.argv[1], *(port if arg == "PORT" else arg for arg in args)]
            child = subprocess.Popen(command, env=env, cwd=cwd, start_new_session=True,
                                     stdin=subprocess.DEVNULL if redirect == "stdin" else slave,
                                     stdout=subprocess.PIPE if redirect == "stdout" else slave,
                                     stderr=subprocess.STDOUT)
            fd = child.stdout.fileno() if child.stdout else master
            output = bytearray()

            def until(marker):
                deadline = time.monotonic() + 10
                while marker not in output:
                    assert time.monotonic() < deadline, (args, marker, output)
                    if select.select([fd], [], [], 0.1)[0]:
                        data = os.read(fd, 65536)
                        assert data, (args, marker, output)
                        output.extend(data)
                    elif child.poll() is not None:
                        raise AssertionError((args, marker, output))

            def wait_and_drain():
                # The parent holds the slave for tcgetattr, so the master
                # won't reach EOF. Drain all queued bytes after observing exit.
                deadline = time.monotonic() + 5
                while True:
                    assert time.monotonic() < deadline, (args, output)
                    status = child.poll()
                    if select.select([fd], [], [], 0.05 if status is None else 0)[0]:
                        data = os.read(fd, 65536)
                        if not data:
                            return child.wait(max(0, deadline - time.monotonic()))
                        output.extend(data)
                    elif status is not None:
                        return status

            try:
                if refuse:
                    until(b"\n")
                    assert wait_and_drain() == 1 and b"\x1b" not in output, output
                elif key or panic:
                    if panic:
                        until(b"panic after terminal setup")
                        assert wait_and_drain() != 0
                        assert LEAVE in output.split(b"panic after terminal setup")[0]
                    else:
                        until(PASTE)
                        assert not termios.tcgetattr(slave)[3] & termios.ICANON
                        if key in ("signal", "incomplete"):
                            # Bracketed paste must not activate hotkeys. Wait for a
                            # keyboard response before injecting an external signal.
                            os.write(master, b"\x1b[200~q\x1b[201~?")
                            # 'Service' and 'Keyboard' share a cell ('e') which
                            # the renderer can omit from an incremental frame.
                            until(b"yboard")
                            if key == "incomplete":
                                os.write(master, b"\x1b[200~unfinished")
                                time.sleep(0.1)
                                child.send_signal(signal.SIGTERM)
                            else:
                                child.send_signal(signal.SIGINT)
                        else:
                            os.write(master, key)
                        until(LEAVE)
                        assert wait_and_drain() == 0, output
                    for on, off in [(ENTER, LEAVE), (HIDE, SHOW), (PASTE, UNPASTE)]:
                        assert 0 <= output.find(on) < output.rfind(off), output
                    assert output.count(LEAVE) == 1
                else:
                    until(("http://127.0.0.1:" + port + "/").encode())
                    assert ENTER not in output
            finally:
                child.kill()
                child.wait(5)
            assert termios.tcgetattr(slave) == cooked, args
        finally:
            os.close(master)
            os.close(slave)


if sys.argv[2:] == ["--panic"]:
    run(["--exact", "tui_pty::panic_restores_terminal_before_diagnostics", "--nocapture"], panic=True)
else:
    run([], key=b"q")
    run([], key=b"\x03")
    run(["tui"], key="signal")
    run(["tui"], key="incomplete")
    for stream in ["stdin", "stdout"]:
        run([], redirect=stream)
        run(["tui"], redirect=stream, refuse=True)
    run(["--port", "PORT"])
    run(["--temp", "--demo", "--seed"])
    run(["serve"])
    run(["tui", "--unknown"], refuse=True)
    run(["tui", "unexpected"], refuse=True)
