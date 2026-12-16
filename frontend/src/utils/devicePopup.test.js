import { devicePopup } from './devicePopup';

test.each([false, true])('popup keeps device markup literal (connection shown: %s)', showConnection => {
  const name = '</strong><img src=x onerror=alert(1)> & "edge"';
  const popup = devicePopup({ name, state: 'running', isConnected: true }, showConnection);
  expect(popup.querySelector('strong').textContent).toBe(name);
  expect(popup.querySelector('img')).toBeNull();
  expect(popup.textContent).toBe(name + (showConnection ? 'Running · Connected' : 'Running'));
});
