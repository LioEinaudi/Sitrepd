"""Out-of-process sampler. stdout is a JSON stream without host or process names."""
import json
import sys
import time

import psutil

process = psutil.Process(int(sys.argv[1]))
try:
    while True:
        with process.oneshot():
            memory = process.memory_info()
            cpu = process.cpu_times()
        print(json.dumps([time.monotonic(), cpu.user + cpu.system,
                          memory.rss, getattr(memory, 'peak_wset', 0)]), flush=True)
        time.sleep(0.025)
except (BrokenPipeError, psutil.NoSuchProcess):
    pass
