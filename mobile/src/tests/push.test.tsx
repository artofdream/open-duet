import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { PushSettings } from '@/components/push-settings';
import { AuthContext } from '@/lib/auth-context';
import { alertTarget } from '@/lib/push';

jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { executionEnvironment: 'bare', expoConfig: { extra: { eas: { projectId: 'project-1' } } } },
}));

const mockNotifications = {
  AndroidImportance: { HIGH: 4 },
  setNotificationChannelAsync: jest.fn(),
  getPermissionsAsync: jest.fn(),
  requestPermissionsAsync: jest.fn(),
  getExpoPushTokenAsync: jest.fn(),
};
jest.mock('expo-notifications', () => mockNotifications);

const fetchMock = jest.fn();

function reply(body: unknown, status = 200) {
  return { ok: status < 300, status, url: 'https://dots.example.com/api/v1/push/device', json: async () => body };
}

async function show() {
  const state = { status: 'paired', server: 'https://dots.example.com', token: 'ods_x', label: 'Phone', scopes: ['chat'] };
  await render(
    <AuthContext.Provider value={{ state } as never}>
      <PushSettings />
    </AuthContext.Provider>,
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  globalThis.fetch = fetchMock as never;
  fetchMock.mockImplementation(async (_url: string, options: { method: string }) => (options.method === 'GET' ? reply({ enabled: false }) : reply(null, 204)));
  mockNotifications.getPermissionsAsync.mockResolvedValue({ granted: false });
  mockNotifications.requestPermissionsAsync.mockResolvedValue({ granted: true });
  mockNotifications.getExpoPushTokenAsync.mockResolvedValue({ data: 'ExponentPushToken[abc]' });
});

test('alerts stay off until the person turns them on, then the token goes to their server', async () => {
  await show();
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(mockNotifications.requestPermissionsAsync).not.toHaveBeenCalled();
  await fireEvent(screen.getByLabelText('Alerts'), 'valueChange', true);
  await waitFor(() => expect(screen.getByLabelText('Alerts').props.value).toBe(true));
  const [url, options] = fetchMock.mock.calls[1];
  expect(url).toBe('https://dots.example.com/api/v1/push/device');
  expect(options.method).toBe('PUT');
  expect(JSON.parse(options.body)).toEqual({ token: 'ExponentPushToken[abc]' });
});

test('a refused permission is explained and nothing is sent', async () => {
  mockNotifications.requestPermissionsAsync.mockResolvedValue({ granted: false });
  await show();
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await fireEvent(screen.getByLabelText('Alerts'), 'valueChange', true);
  expect(await screen.findByText(/Notifications are off/)).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test('an alert leads to its room or conversation and junk leads nowhere', () => {
  expect(alertTarget({ threadId: 4 })).toEqual({ kind: 'thread', id: '4' });
  expect(alertTarget({ threadId: 4, roomId: 2 })).toEqual({ kind: 'room', id: '2' });
  expect(alertTarget({ threadId: '../settings' })).toBeNull();
  expect(alertTarget(null)).toBeNull();
});
