export function getTunnelStats(tunnels) {
  const total = tunnels.length;
  const connected = tunnels.filter(tunnel => tunnel.tunnelStatus === 'Connected').length;

  return { total, connected, disconnected: total - connected };
}

export function getTunnelLiveStats({ tunnelStatusA, tunnelStatusB }) {
  const statuses = [tunnelStatusA, tunnelStatusB];
  const latency = statuses.map(status => status?.rtt)
    .find(rtt => Number.isFinite(rtt) && rtt > 0);
  const dropRate = statuses.map(status => status?.drop_rate)
    .find(rate => Number.isFinite(rate) && rate >= 0);

  return { latency, dropRate };
}
