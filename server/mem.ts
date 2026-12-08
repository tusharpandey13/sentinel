// Daemon memory pressure: working set (memory.current - inactive_file) / memory.max of this process's cgroup or the nearest
// ancestor with a limit. null when unknown (no cgroup v2, no limit).
import { readFileSync } from "node:fs";

export function cgroupMemRatio(root = "/sys/fs/cgroup"): number | null {
  try {
    const line = readFileSync("/proc/self/cgroup", "utf8").split("\n").find((l) => l.startsWith("0::"));
    if (!line) return null;
    let dir = line.slice(3).trim();
    for (let i = 0; i < 8 && dir; i++) {
      try {
        const max = readFileSync(`${root}${dir}/memory.max`, "utf8").trim();
        if (max !== "max") {
          // Working set, as the kubelet counts it: current minus inactive page cache (reclaimable).
          let inactive = 0;
          try { inactive = Number(/^inactive_file (\d+)$/m.exec(readFileSync(`${root}${dir}/memory.stat`, "utf8"))?.[1] ?? 0); } catch { inactive = 0; }
          const cur = Number(readFileSync(`${root}${dir}/memory.current`, "utf8").trim()) - inactive;
          const m = Number(max);
          return m > 0 && Number.isFinite(cur) ? cur / m : null;
        }
      } catch { /* not readable at this level */ }
      if (dir === "/") break;
      dir = dir.slice(0, dir.lastIndexOf("/")) || "/";
    }
  } catch { /* unknown */ }
  return null;
}
