export function devicePopup(device, showConnection = false) {
  const popup = document.createElement('div');
  const name = document.createElement('strong');
  name.textContent = device.name || 'Unnamed device';
  const state = device.state === 'running' ? 'Running' : 'Stopped';
  popup.append(name, document.createElement('br'), state);
  if (showConnection) popup.append(device.isConnected ? ' · Connected' : ' · Not connected');
  return popup;
}
