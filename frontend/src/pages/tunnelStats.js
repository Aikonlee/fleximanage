export function getTunnelStats(tunnels) {
  const total = tunnels.length;
  const connected = tunnels.filter(tunnel => tunnel.tunnelStatus === 'Connected').length;

  return { total, connected, disconnected: total - connected };
}
