// For synchronous algorithms, time spent descheduled should not consume the CPU budget.
// Prefer the test thread so background V8 work is excluded; older Node versions expose only process CPU time.
export function cpuMilliseconds(): number {
  const { user, system } = process.threadCpuUsage?.() ?? process.cpuUsage();
  return (user + system) / 1000;
}
