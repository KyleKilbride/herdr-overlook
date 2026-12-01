"""Runs herdr in a pseudo-terminal and answers JSON commands on stdin: dump the screen grid, click a cell, quit."""

import os, sys, pty, select, struct, fcntl, termios, json, re, threading

class Screen:
    def __init__(self, rows, cols):
        self.rows = rows
        self.cols = cols
        self.grid = [[" "] * cols for _ in range(rows)]
        self.r = 0
        self.c = 0
        self.buf = ""
        self.lock = threading.Lock()

    def feed(self, data: bytes):
        with self.lock:
            self.buf += data.decode("utf-8", errors="replace")
            i = 0
            s = self.buf
            n = len(s)
            while i < n:
                ch = s[i]
                if ch == "\x1b":
                    if i + 1 >= n: break
                    nxt = s[i + 1]
                    if nxt == "[":
                        m = re.match(r"\x1b\[([0-9;?<>!]*)([A-Za-z@])", s[i:])
                        if not m:
                            if n - i < 32: break
                            i += 2; continue
                        params, cmd = m.group(1), m.group(2)
                        i += m.end()
                        nums = [int(x) if x.isdigit() else 0 for x in params.split(";")] if params else [0]
                        if cmd in ("H", "f"):
                            self.r = max(0, min(self.rows - 1, (nums[0] or 1) - 1))
                            self.c = max(0, min(self.cols - 1, ((nums[1] if len(nums) > 1 else 1) or 1) - 1))
                        elif cmd == "J":
                            if nums[0] in (2, 3): self.grid = [[" "] * self.cols for _ in range(self.rows)]
                        elif cmd == "K":
                            if nums[0] == 0:
                                for cc in range(self.c, self.cols): self.grid[self.r][cc] = " "
                        elif cmd == "A": self.r = max(0, self.r - (nums[0] or 1))
                        elif cmd == "B": self.r = min(self.rows - 1, self.r + (nums[0] or 1))
                        elif cmd == "C": self.c = min(self.cols - 1, (nums[0] or 1) + self.c)
                        elif cmd == "D": self.c = max(0, self.c - (nums[0] or 1))
                        elif cmd == "G": self.c = max(0, min(self.cols - 1, (nums[0] or 1) - 1))
                        elif cmd == "d": self.r = max(0, min(self.rows - 1, (nums[0] or 1) - 1))
                        elif cmd == "X":
                            cnt = nums[0] or 1
                            for cc in range(self.c, min(self.cols, self.c + cnt)): self.grid[self.r][cc] = " "
                    elif nxt == "]":
                        end_bel = s.find("\x07", i + 2)
                        end_st = s.find("\x1b\\", i + 2)
                        ends = [x for x in (end_bel, end_st) if x != -1]
                        if not ends:
                            if n - i < 256: break
                            i += 2; continue
                        e = min(ends)
                        i = e + (2 if e == end_st else 1)
                    else:
                        i += 2
                elif ch == "\r": self.c = 0; i += 1
                elif ch == "\n": self.r = min(self.rows - 1, self.r + 1); i += 1
                elif ch == "\x08": self.c = max(0, self.c - 1); i += 1
                elif ord(ch) == 0x200b: i += 1
                elif ord(ch) < 32: i += 1
                else:
                    if 0 <= self.r < self.rows and 0 <= self.c < self.cols:
                        self.grid[self.r][self.c] = ch
                    self.c += 1; i += 1
            self.buf = s[i:]

    def snapshot_lines(self, width=38):
        with self.lock:
            return ["".join(row[:width]).rstrip() for row in self.grid]

rows, cols = 48, 120
scr = Screen(rows, cols)
master, slave = pty.openpty()
fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
pid = os.fork()
if pid == 0:
    os.close(master)
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    os.dup2(slave, 0)
    os.dup2(slave, 1)
    os.dup2(slave, 2)
    if slave > 2:
        os.close(slave)
    os.execvp("herdr", ["herdr"])
os.close(slave)

stop_flag = False
def reader():
    while not stop_flag:
        r, _, _ = select.select([master], [], [], 0.05)
        if not r: continue
        try:
            chunk = os.read(master, 65536)
            if not chunk: break
            scr.feed(chunk)
        except OSError:
            break

t = threading.Thread(target=reader, daemon=True)
t.start()
sys.stdout.write(json.dumps({"ready": True}) + "\n")
sys.stdout.flush()

for raw in sys.stdin:
    cmd = json.loads(raw)
    op = cmd.get("op")
    if op == "dump":
        sys.stdout.write(json.dumps({"lines": scr.snapshot_lines(cmd.get("width", 38))}) + "\n")
        sys.stdout.flush()
    elif op == "click":
        r1 = int(cmd["row"])
        c1 = int(cmd["col"])
        seq = f"\x1b[<0;{c1};{r1}M\x1b[<0;{c1};{r1}m".encode()
        os.write(master, seq)
        sys.stdout.write(json.dumps({"ok": True}) + "\n")
        sys.stdout.flush()
    elif op == "quit":
        stop_flag = True
        try: os.kill(pid, 15)
        except Exception: pass
        try: os.close(master)
        except Exception: pass
        sys.stdout.write(json.dumps({"ok": True}) + "\n")
        sys.stdout.flush()
        break
