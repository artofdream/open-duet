import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import * as LocalAuthentication from 'expo-local-authentication';
import { AppState, type AppStateStatus, Text } from 'react-native';

import { AppLockGate, AppLockSetting } from '@/components/app-lock';
import { isLockOn, RELOCK_AFTER_MS, saveLock } from '@/lib/app-lock';

jest.mock('expo-local-authentication', () => ({
  SecurityLevel: { NONE: 0, SECRET: 1 },
  getEnrolledLevelAsync: jest.fn(async () => 1),
  authenticateAsync: jest.fn(async () => ({ success: true })),
}));
jest.mock('@/lib/auth-context', () => ({ useAuth: () => ({ signOut: jest.fn() }) }));

const auth = LocalAuthentication.authenticateAsync as jest.Mock;
const level = LocalAuthentication.getEnrolledLevelAsync as jest.Mock;

beforeEach(async () => {
  jest.clearAllMocks();
  await saveLock(false);
});

const gate = () =>
  render(
    <AppLockGate active>
      <Text>private chats</Text>
    </AppLockGate>,
  );

describe('app lock', () => {
  it('shows the app without asking when the lock is off', async () => {
    await gate();
    expect(await screen.findByText('private chats')).toBeTruthy();
    expect(auth).not.toHaveBeenCalled();
  });

  it('does not show the app until the phone is unlocked', async () => {
    await saveLock(true);
    auth.mockResolvedValueOnce({ success: false });
    await gate();
    await screen.findByText('Suparagent is locked');
    expect(screen.queryByText('private chats')).toBeNull();
    await fireEvent.press(screen.getByText('Unlock'));
    expect(await screen.findByText('private chats')).toBeTruthy();
    expect(screen.queryByText('Suparagent is locked')).toBeNull();
  });

  it('locks again only after a long time away', async () => {
    let change: (state: AppStateStatus) => void = () => undefined;
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_, handler) => {
      change = handler;
      return { remove: jest.fn() };
    });
    let now = 1_000;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    await saveLock(true);
    await gate();
    await screen.findByText('private chats');
    await act(async () => change('background'));
    await act(async () => change('active'));
    expect(auth).toHaveBeenCalledTimes(1);
    await act(async () => change('background'));
    now += RELOCK_AFTER_MS;
    await act(async () => change('active'));
    await waitFor(() => expect(auth).toHaveBeenCalledTimes(2));
    clock.mockRestore();
  });

  it('turns on only when the phone has a screen lock and the person passes it', async () => {
    level.mockResolvedValueOnce(0);
    await render(<AppLockSetting />);
    await fireEvent(screen.getByLabelText('App lock'), 'valueChange', true);
    expect(await screen.findByText('Set up a screen lock on this phone first.')).toBeTruthy();
    expect(await isLockOn()).toBe(false);
    await fireEvent(screen.getByLabelText('App lock'), 'valueChange', true);
    await waitFor(async () => expect(await isLockOn()).toBe(true));
  });
});
