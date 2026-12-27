#!/usr/bin/env python3
"""循环 60 次：每次打印当前进度，然后休眠 5 秒。"""

import time

TOTAL = 60
INTERVAL = 5


def main() -> None:
    for i in range(1, TOTAL + 1):
        print(f"[{i}/{TOTAL}] 处理中 ...", flush=True)
        time.sleep(INTERVAL)
    print(f"完成：共执行 {TOTAL} 次，耗时约 {TOTAL * INTERVAL} 秒。", flush=True)


if __name__ == "__main__":
    main()
